// Effect sheets: each card's effects, read once from its text by a strong model. They live in the database, where
// the compiler, players' reports and the admin change them, with every version kept (see docs/effects.md). A duel
// copies its cards' sheets into its first event, and a change during the duel joins its log as `sheetUpdated`.
//
//   npm run sheets:compile                    sheets for pool cards that have none or whose text changed
//   npm run sheets:compile -- --force [names] recompile all of them, or only the named cards
//   npm run sheets:import [-- --force]        load server/effect-sheets/*.json into the database (changed ones only)
//   npm run sheets:export                     write every sheet in the database to server/effect-sheets/
//   npm run sheets:todo -- <dir>              write the pool cards that need a sheet, and how to write one, to <dir>
//   npm run sheets:check                      check every pool card's sheet file against the schema and the card
//
// `todo` and `check` are for writing sheets by hand or in a Claude Code session instead of the API compile
// (docs/card-pool.md): the files go straight into server/effect-sheets/ and are loaded like any other.
//
// A sheet with a verified effect is never recompiled.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import Anthropic from '@anthropic-ai/sdk';
import { eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { COUNTERS, DESTINATIONS, FORBIDDEN, SHIELDS, FUSION_PLACES, LOCK_UNTIL, RESTRICTIONS, UNTIL, type CardData, type Condition, type Continuous, type ModelUsage, type EffectSheet, type Materials, type Script, type Selection, type SheetEffect, type StatValue, type Step, type When } from '@yugioh/engine';
import type { Db } from './db/client.ts';
import { cards, effectSheets, sheetRevisions } from './db/schema.ts';
import { costOf, usageOf } from './judge/pricing.ts';
import { strictSchema } from './judge/tools.ts';
import { cardFilter } from './judge/cardFilter.ts';
import { poolCardIds } from './cards.ts';
import { simpleSheet } from './simple-sheets.ts';

export const SHEET_DIR = fileURLToPath(new URL('../effect-sheets', import.meta.url));
export const COMPILE_MODEL = 'claude-opus-5-5';

export const textHash = (text: string) => createHash('sha256').update(text).digest('hex');


const selection = z.union([
  z.object({ from: z.literal('self') }),
  z.object({ from: z.literal('targets') }),
  z.object({
    from: z.literal('choose'),
    filter: cardFilter,
    min: z.number().int(),
    max: z.union([z.number().int(), z.literal('cost')]),
    rank: z.object({ stat: z.enum(['atk', 'def', 'level']), order: z.enum(['lowest', 'highest']) }).nullable(),
    distinct: z.boolean(),
    includeSelf: z.boolean(),
  }),
  z.object({ from: z.literal('all'), filter: cardFilter, includeSelf: z.boolean() }),
  z.object({ from: z.literal('battling'), filter: cardFilter }),
  z.object({ from: z.literal('event') }),
  z.object({ from: z.literal('moved') }),
  z.object({ from: z.literal('paid') }),
  z.object({ from: z.literal('deck_top'), player: z.enum(['you', 'opponent']), count: z.number().int().min(1) }),
  z.object({ from: z.literal('random'), filter: cardFilter, min: z.number().int().min(0), count: z.number().int().min(1) }),
  z.object({ from: z.literal('their_choice'), filter: cardFilter, count: z.number().int().min(1) }),
]) satisfies z.ZodType<Selection>;

const player = z.enum(['you', 'opponent']);
const per = z.union([cardFilter, z.literal('moved'), z.literal('materials')]);
const statValue = z.object({ of: z.enum(['self', 'targets', 'cost', 'moved', 'sum', 'each', 'moved_total']), stat: z.enum(['atk', 'def', 'level']), filter: cardFilter.nullable(), original: z.boolean(), times: z.number() }) satisfies z.ZodType<StatValue>;
/** A value a stat becomes: read from a card, or a number ("its ATK becomes 3300"). */
const setValue = z.union([statValue, z.number().int()]).nullable();
const summonKind = z.enum(['normal', 'flip', 'special', 'fusion', 'synchro', 'xyz']);
const phase = z.enum(['draw', 'standby', 'main1', 'battle', 'main2', 'end']);
const step = z.union([
  z.object({ do: z.literal('destroy'), cards: selection }),
  z.object({ do: z.literal('move'), cards: selection, to: z.enum(DESTINATIONS) }),
  z.object({ do: z.literal('special_summon'), cards: selection, position: z.enum(['attack', 'defense', 'choice', 'face_down']), banishWhenLeaves: z.boolean() }),
  z.object({ do: z.literal('arrange_top'), count: z.number().int().min(1), bottom: z.boolean() }),
  z.object({
    do: z.literal('modify_stats'),
    cards: selection,
    atk: z.number().int(),
    def: z.number().int(),
    per: per.nullable(),
    levelDelta: z.number().int(),
    levelSet: z.number().int().nullable(),
    until: z.enum(UNTIL),
  }),
  z.object({ do: z.literal('set_stats'), cards: selection, atk: setValue, def: setValue, level: setValue, until: z.enum(UNTIL) }),
  z.object({ do: z.literal('gain_stats'), cards: selection, atk: statValue.nullable(), def: statValue.nullable(), until: z.enum(UNTIL) }),
  z.object({ do: z.literal('change_lp'), player, amount: z.union([z.number().int(), statValue, z.object({ of: z.literal('lp'), times: z.number() })]), per: per.nullable(), kind: z.enum(['cost', 'damage', 'gain']) }),
  z.object({ do: z.literal('draw'), player, count: z.number().int(), per: per.nullable() }),
  z.object({ do: z.literal('extra_normal_summon') }),
  z.object({ do: z.literal('negate_attack') }),
  z.object({ do: z.literal('detach'), cards: selection, count: z.number().int() }),
  z.object({ do: z.literal('take_control'), cards: selection, until: z.literal('end_phase').nullable() }),
  z.object({ do: z.literal('change_position'), cards: selection, position: z.enum(['attack', 'defense', 'switch', 'face_down']) }),
  z.object({
    do: z.literal('summon_token'),
    player,
    token: z.object({ name: z.string(), attribute: z.string(), race: z.string(), level: z.number().int(), atk: z.number().int(), def: z.number().int() }),
    count: z.number().int().min(1),
    position: z.enum(['attack', 'defense', 'choice']),
  }),
  z.object({ do: z.literal('forbid'), player, what: z.enum(FORBIDDEN), filter: cardFilter.nullable(), wholeTurn: z.boolean(), others: z.boolean() }),
  z.object({ do: z.literal('pledge_normal_summon'), damage: z.number().int().min(1) }),
  z.object({ do: z.literal('lock'), player: z.enum(['you', 'opponent', 'both']), filter: cardFilter.nullable(), until: z.enum(LOCK_UNTIL), whileFaceUp: z.boolean() }),
  z.object({ do: z.literal('link'), cards: selection }),
  z.object({ do: z.literal('negate_activation'), destroy: z.boolean() }),
  z.object({ do: z.literal('negate_summon') }),
  z.object({ do: z.literal('negate_effects'), cards: selection }),
  z.object({ do: z.literal('set_again') }),
  z.object({ do: z.literal('fusion_summon'), from: z.array(z.enum(FUSION_PLACES)).min(1) }),
  z.object({ do: z.literal('add_counters'), cards: selection, counter: z.enum(COUNTERS), count: z.number().int().min(1), max: z.number().int().min(1).nullable() }),
  z.object({ do: z.literal('remove_counters'), cards: selection, counter: z.enum(COUNTERS), count: z.union([z.number().int().min(1), z.literal('all')]) }),
  z.object({ do: z.literal('reveal'), cards: selection }),
  z.object({ do: z.literal('set_from_hand'), player: z.enum(['you', 'targets_controller']) }),
  z.object({
    do: z.literal('grant'),
    cards: selection,
    effect: z.discriminatedUnion('apply', [
      z.object({ apply: z.literal('restrict'), cannot: z.array(z.enum(RESTRICTIONS)).min(1) }),
      z.object({ apply: z.literal('battle'), attacks: z.number().int().min(1).max(3), piercing: z.boolean(), direct: z.boolean() }),
    ]),
  }),
  z.object({ do: z.literal('no_battle_damage') }),
  z.object({ do: z.literal('shield'), what: z.array(z.enum(SHIELDS)).min(1) }),
  z.object({ do: z.literal('reverse_stat_changes') }),
  z.object({ do: z.literal('allow_tribute'), cards: selection }),
  z.object({ do: z.literal('normal_summon') }),
  z.object({ do: z.literal('look'), cards: selection }),
  z.object({ do: z.literal('give_control'), cards: selection }),
  z.object({ do: z.literal('shuffle_deck') }),
  z.object({ do: z.literal('lock_names'), cards: selection }),
  z.object({ do: z.literal('equip_self'), cards: selection }),
  z.object({ do: z.literal('toss_coins'), count: z.number().int().min(1) }),
  z.object({ do: z.literal('if_done') }),
  z.object({ do: z.literal('only_if'), get conditions() { return z.array(condition); } }),
]) satisfies z.ZodType<Step>;

const condition = z.union([
      z.object({ if: z.literal('count'), filter: cardFilter, min: z.number().int(), max: z.number().int().nullable(), distinct: z.boolean() }),
      z.object({ if: z.literal('turn'), whose: z.enum(['you', 'opponent']) }),
      z.object({ if: z.literal('position'), position: z.enum(['attack', 'defense']) }),
      z.object({ if: z.literal('before_battle_phase') }),
      z.object({ if: z.literal('phase'), phases: z.array(phase) }),
      z.object({ if: z.literal('summoned_this_turn'), how: z.array(summonKind) }),
      z.object({ if: z.literal('materials'), min: z.number().int().nullable(), max: z.number().int().nullable() }),
      z.object({ if: z.literal('outnumbered'), by: z.number().int().min(1) }),
      z.object({ if: z.literal('battling'), as: z.enum(['attacker', 'target']), damageStep: z.boolean() }),
      z.object({ if: z.literal('battle_opponent'), filter: cardFilter }),
      z.object({ if: z.literal('counters'), filter: cardFilter, counter: z.enum(COUNTERS), min: z.number().int().min(1) }),
      z.object({ if: z.literal('last_attack'), on: z.enum(['attack', 'defense']) }),
      z.object({ if: z.literal('not_sent_this_turn') }),
      z.object({ if: z.literal('damage_calculation') }),
      z.object({ if: z.literal('monster_sent_this_turn') }),
      z.object({ if: z.literal('targets'), filter: cardFilter }),
      z.object({ if: z.literal('coins'), min: z.number().int().nullable(), max: z.number().int().nullable() }),
]) satisfies z.ZodType<Condition>;

const script = z.object({
  conditions: z.array(condition),
  cost: z.array(step),
  targets: z.object({ filter: cardFilter, min: z.number().int(), max: z.union([z.number().int(), z.literal('non_tuner_materials'), z.literal('cost')]), others: z.boolean(), event: z.boolean() }).nullable(),
  options: z.array(z.object({ label: z.string(), cost: z.array(step), steps: z.array(step) })),
  unapplied: z.string().nullable(),
}) satisfies z.ZodType<Script>;

const affected = z.union([z.literal('self'), z.literal('linked'), cardFilter]);
const continuous = z.union([
  z.object({
    apply: z.literal('stats'),
    to: affected,
    atk: z.number().int(),
    def: z.number().int(),
    per: z.union([cardFilter, z.literal('materials'), z.literal('counters')]).nullable(),
    levelDelta: z.number().int(),
    levelSet: z.number().int().nullable(),
    while: z.array(condition),
  }),
  z.object({
    apply: z.literal('restrict'),
    to: affected,
    others: z.boolean(),
    cannot: z.array(z.enum(RESTRICTIONS)),
    by: cardFilter.nullable(),
    compare: z.object({ stat: z.enum(['atk', 'def']), self: z.enum(['atk', 'def']) }).nullable(),
    once: z.boolean(),
    while: z.array(condition),
  }),
  z.object({ apply: z.literal('battle'), to: affected, attacks: z.number().int().min(1).max(3), piercing: z.boolean(), noDamageToYou: z.boolean(), direct: z.boolean(), while: z.array(condition) }),
  z.object({ apply: z.literal('force_position'), to: affected, position: z.enum(['attack', 'defense']), while: z.array(condition) }),
  z.object({
    apply: z.literal('lock'),
    player: z.enum(['you', 'opponent', 'both']),
    cannot: z.enum(['activate', 'tribute_summon', 'special_summon']),
    filter: cardFilter.nullable(),
    perTurn: z.number().int().min(1).nullable(),
    setFirst: z.boolean(),
    while: z.array(condition),
  }),
  z.object({ apply: z.literal('negate_linked') }),
  z.object({ apply: z.literal('negate_battled_flips'), while: z.array(condition) }),
  z.object({ apply: z.literal('banish_instead'), filter: cardFilter }),
  z.object({ apply: z.literal('extra_normal_summon'), filter: cardFilter, while: z.array(condition) }),
  z.object({ apply: z.literal('discard_or_negate'), while: z.array(condition) }),
  z.object({ apply: z.literal('forbid_on_leaving'), what: z.enum(FORBIDDEN) }),
  z.object({ apply: z.literal('cost_substitute'), for: cardFilter }),
  z.object({ apply: z.literal('name'), name: z.string().min(1) }),
  z.object({ apply: z.literal('synchro_material'), substitutes: z.string().nullable(), never: z.boolean(), onlyFor: cardFilter.nullable(), onlyForTuner: z.string().nullable() }),
  z.object({ apply: z.literal('self_destruct'), opponentTurns: z.number().int().min(1) }),
  z.object({ apply: z.literal('tie'), destroyLinked: z.boolean(), defenseBreaks: z.boolean() }),
  z.object({ apply: z.literal('replace_destruction'), detach: z.number().int().min(1) }),
  z.object({ apply: z.literal('win_with_hand'), names: z.array(z.string().min(1)).min(2) }),
  z.object({ apply: z.literal('attack_cost'), lp: z.number().int().min(1) }),
  z.object({ apply: z.literal('lure'), to: z.enum(['self', 'linked']) }),
  z.object({ apply: z.literal('mark_attackers'), filter: cardFilter, mark: z.enum(['no_attack', 'destroy']), turns: z.number().int().min(1) }),
  z.object({ apply: z.literal('destroyed_after_targeted') }),
  z.object({ apply: z.literal('cannot_special_summon') }),
]) satisfies z.ZodType<Continuous>;

const when = z.object({
  event: z.enum(['summoned', 'attack_declared', 'attacked', 'destroyed_by_battle', 'destroyed_by_effect', 'destroyed', 'battle_destroying', 'battle_damage', 'direct_attack_damage', 'activated', 'damage_step_start', 'damage_step_end', 'end_phase', 'sent_to_graveyard', 'position_changed', 'standby_phase', 'summoning']),
  self: z.boolean(),
  filter: cardFilter.nullable(),
  how: z.array(summonKind),
  canMiss: z.boolean(),
  by: z.enum(['you', 'opponent']).nullable(),
  targeting: cardFilter.nullable(),
}) satisfies z.ZodType<When>;

const materials = z.union([
  z.object({ summon: z.literal('fusion'), materials: z.array(z.union([z.string().min(1), cardFilter])).min(2) }),
  z.object({
    summon: z.literal('synchro'),
    tuner: z.string().nullable(),
    tunerFilter: cardFilter.nullable(),
    nonTuners: z.object({ min: z.number().int().min(1), max: z.number().int().min(1).nullable(), filter: cardFilter.nullable() }),
  }),
  z.object({ summon: z.literal('xyz'), level: z.number().int().min(1), count: z.number().int().min(2) }),
]) satisfies z.ZodType<Materials>;

const sheetEffect = z.object({
  kind: z.enum(['activation', 'ignition', 'trigger', 'quick', 'continuous', 'flip', 'condition']),
  speed: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  mandatory: z.boolean(),
  from: z.enum(['field', 'hand', 'graveyard']),
  opt: z.enum(['none', 'soft', 'hard', 'face_up']),
  window: z.string(),
  cost: z.string(),
  effect: z.string(),
  targets: z.string().nullable(),
  when: when.nullable(),
  script: script.nullable(),
  continuous: continuous.nullable(),
  status: z.enum(['unverified', 'verified', 'flagged']),
}) satisfies z.ZodType<SheetEffect>;

/**
 * What the compiling model returns for one card. Each `when` and script comes back as JSON text and is checked here:
 * their schemas have more unions than structured outputs accept.
 */
const compiled = z.object({
  effects: z.array(sheetEffect.omit({ speed: true, status: true }).extend({ when: z.string().nullable(), script: z.string().nullable(), continuous: z.string().nullable() })),
  materials: z.string().nullable(),
  normalSummon: z.boolean(),
});

/** The kinds of effect a script can run: everything that goes on the chain (FLIP effects too), and Summoning procedures. */
const SCRIPTED_KINDS: SheetEffect['kind'][] = ['activation', 'ignition', 'quick', 'trigger', 'flip', 'condition'];

/**
 * What is wrong with a sheet for this card beyond its schema, which the API compile also rules out: text it wasn't
 * written from, a spell speed its kind and card type don't give, a script or continuous part on the wrong kind of
 * effect, or a monster without materials it needs.
 */
export function sheetProblems(sheet: EffectSheet, card: { type: string; race: string; frameType: string; textHash: string }): string[] {
  const problems: string[] = [];
  if (sheet.textHash !== card.textHash) problems.push('its textHash is not the card text\'s');
  for (const [i, e] of sheet.effects.entries()) {
    if (e.speed !== speedOf(e.kind, card)) problems.push(`effect ${i}: speed is ${e.speed}, but a ${e.kind} effect of this card is ${speedOf(e.kind, card)}`);
    if (e.script && !SCRIPTED_KINDS.includes(e.kind)) problems.push(`effect ${i}: a ${e.kind} effect can't have a script`);
    if (e.continuous && e.kind !== 'continuous') problems.push(`effect ${i}: a ${e.kind} effect can't have a continuous part`);
    if (e.kind === 'trigger' && !e.when) problems.push(`effect ${i}: a trigger needs a when, or it never fires`);
  }
  const extra = /^(fusion|synchro|xyz)/.exec(card.frameType)?.[1];
  if (extra && sheet.materials?.summon !== extra) problems.push(`a ${extra} monster needs ${extra} materials`);
  if (!extra && sheet.materials) problems.push('only a Fusion, Synchro or Xyz Monster has materials');
  return problems;
}

/** An effect's spell speed follows from its kind and the card's type, so code sets it rather than the model. */
export function speedOf(kind: SheetEffect['kind'], card: { type: string; race: string }): SheetEffect['speed'] {
  if (kind === 'quick') return 2;
  if (kind !== 'activation') return 1;
  return card.race === 'Counter' ? 3 : card.type.includes('Trap') || card.race === 'Quick-Play' ? 2 : 1;
}

/** A whole sheet, as stored and as the admin edits it. */
export const sheetSchema = z.object({
  code: z.number().int(),
  textHash: z.string(),
  model: z.string(),
  effects: z.array(sheetEffect),
  materials: materials.nullable(),
  normalSummon: z.boolean(),
}) satisfies z.ZodType<EffectSheet>;

/** Sheets for the given cards, keyed by passcode. A card without a current sheet acts as if it had no effects. */
export async function loadSheets(db: Db, cardData: Record<number, CardData>): Promise<Record<number, EffectSheet>> {
  const codes = Object.keys(cardData).map(Number);
  const rows = codes.length ? await db.select().from(effectSheets).where(inArray(effectSheets.code, codes)) : [];
  return current(cardData, rows.flatMap((r) => stored(r.sheet) ?? []));
}

/**
 * A stored sheet as the current schema reads it, or null if it was written in an older shape (one from before a
 * field like `when` existed). Such a sheet is never played: the next card sync replaces it from the files.
 */
function stored(sheet: unknown): EffectSheet | null {
  const parsed = sheetSchema.safeParse(sheet);
  if (parsed.success) return parsed.data;
  console.warn(`Effect sheet ${(sheet as { code?: unknown }).code} is in an old format; the next card sync replaces it from server/effect-sheets/.`);
  return null;
}

/** The sheets that match their card's text. */
function current(cardData: Record<number, CardData>, sheets: EffectSheet[]): Record<number, EffectSheet> {
  const result: Record<number, EffectSheet> = {};
  for (const sheet of sheets) {
    const card = cardData[sheet.code];
    if (!card) continue;
    if (sheet.textHash !== textHash(card.text)) {
      console.warn(`Effect sheet for ${card.name} (${card.code}) is out of date; run npm run sheets:compile.`);
      continue;
    }
    result[sheet.code] = sheet;
  }
  return result;
}

/** Stores a new version of a sheet and keeps the old ones. */
export async function saveSheet(db: Db, sheet: EffectSheet, reason: string, fileHash?: string): Promise<void> {
  const checked = sheetSchema.parse(sheet);
  await db.transaction(async (tx) => {
    await tx
      .insert(effectSheets)
      .values({ code: checked.code, sheet: checked, fileHash: fileHash ?? null })
      .onConflictDoUpdate({ target: effectSheets.code, set: { sheet: checked, updatedAt: new Date(), ...(fileHash ? { fileHash } : {}) } });
    await tx.insert(sheetRevisions).values({ code: checked.code, sheet: checked, reason });
  });
}

/** A card's sheet now, if it has one. */
export async function sheetOf(db: Db, code: number): Promise<EffectSheet | null> {
  const row = await db.query.effectSheets.findFirst({ where: eq(effectSheets.code, code) });
  return row ? stored(row.sheet) : null;
}

/** Sets aside every script on a card's sheet, so the judge rules on it from now on. Returns the new sheet, or null if it had no script to set aside. */
export async function flagScripts(db: Db, code: number, reason: string): Promise<EffectSheet | null> {
  const sheet = await sheetOf(db, code);
  if (!sheet?.effects.some((e) => e.script && e.status !== 'flagged')) return null;
  const flagged = { ...sheet, effects: sheet.effects.map((e) => (e.script ? { ...e, status: 'flagged' as const } : e)) };
  await saveSheet(db, flagged, reason);
  return flagged;
}

const sheetPath = (code: number, dir: string) => join(dir, `${code}.json`);

/** The sheet files in `dir` that match the given cards' text, for tests and `sheets:import`. */
export async function readSheetFiles(cardData: Record<number, CardData>, dir = SHEET_DIR): Promise<Record<number, EffectSheet>> {
  const sheets: EffectSheet[] = [];
  for (const code of Object.keys(cardData).map(Number)) {
    if (existsSync(sheetPath(code, dir))) sheets.push(sheetSchema.parse(JSON.parse(await readFile(sheetPath(code, dir), 'utf8'))));
  }
  return current(cardData, sheets);
}

/** The hash of a repository sheet file's content, recorded with each import so the next start knows if it changed. */
const fileHash = (sheet: EffectSheet) => createHash('sha256').update(JSON.stringify(sheetSchema.parse(sheet))).digest('hex');

/**
 * Loads the sheet files into the database: each one the database lacks, holds only in an older format, or last
 * imported from a different version of the file (a fix merged into the repository). A sheet changed in the database
 * since (a report, an appeal, the admin) stays until its file changes. `force` loads every file. Returns how many.
 */
export async function importSheetFiles(db: Db, options: { dir?: string; force?: boolean } = {}): Promise<number> {
  const { dir = SHEET_DIR, force = false } = options;
  const codes = await listSheetCodes(dir);
  const rows = codes.length ? await db.select().from(cards).where(inArray(cards.id, codes)) : [];
  const files = await readSheetFiles(Object.fromEntries(rows.map((r) => [r.id, { code: r.id, name: r.name, text: r.text } as CardData])), dir);
  const imported = new Map((await db.select().from(effectSheets)).filter((r) => sheetSchema.safeParse(r.sheet).success).map((r) => [r.code, r.fileHash]));
  let n = 0;
  for (const sheet of Object.values(files)) {
    const hash = fileHash(sheet);
    if (!force && imported.get(sheet.code) === hash) continue;
    await saveSheet(db, sheet, 'imported from the repository', hash);
    n++;
  }
  return n;
}

/** Writes every sheet in the database to `dir`, one file per card. */
export async function exportSheetFiles(db: Db, dir = SHEET_DIR): Promise<number> {
  const rows = await db.select().from(effectSheets);
  // Parsed, so the keys come out in the schema's order rather than the database's.
  for (const { sheet } of rows) await writeFile(sheetPath(sheet.code, dir), `${JSON.stringify(sheetSchema.parse(sheet), null, 2)}\n`);
  return rows.length;
}

const compilePrompt = () => `You turn one Yu-Gi-Oh! card's official text into an effect sheet for a duel engine. Code runs the generic rules (phases, summons, battle, chain, once-per-turn counting); a runtime judge reads your sheet and the card text to apply each effect. Be exact about the card's own wording.

List the card's effects in the order they appear in the text. For each:
- kind: "activation" for activating a Spell/Trap card itself (every Spell/Trap has exactly one, even a Continuous one whose activation does nothing by itself; "effect" then says so); "ignition", "trigger", "quick" or "flip" for activated monster effects; "continuous" for effects that are always on and never activated (including a Spell/Trap's ongoing effect and "this card remains on the field"); "condition" for summoning conditions or procedures. A trigger effect of a Spell/Trap ("When this card leaves the field: destroy ...") is "trigger".
- mandatory: for triggers and FLIP effects, true unless the text says "you can". false for everything else.
- from: for a monster's trigger, ignition or quick effect, where this card is when it is used: "field" (face-up on the field), "hand" ("If you control an "Ice Barrier" monster: You can Special Summon this card from your hand" is an ignition effect from "hand") or "graveyard" ("You can banish this card from your GY; ...", "When this card is destroyed by battle and sent to the GY"). "field" for everything else.
- opt: "soft" for "once per turn" (or "once per Battle Phase") on this copy, "hard" for "you can only use this effect of <name> once per turn", "face_up" for "This effect can only be used once while this card is face-up on the field", else "none".
- window: when it can be activated or applies, in plain words, including activation conditions such as "if you control a Synchro Monster". Add no timing the text doesn't state: a Set Normal Trap can be activated on either player's turn.
- cost: the cost exactly as worded (the part before the colon or semicolon that is paid to activate), or "".
- effect: what the effect does, as worded on the card.
- targets: what it targets, as worded, or null if it doesn't target.
- when: a JSON string naming the event the effect needs, as data code checks (see "When" below), or null. Every trigger has one: it is what makes the trigger fire ("When this card is Normal Summoned", "If this card is destroyed by battle"). A Spell/Trap or quick effect that is activated in response to an event has one too ("When an opponent's monster declares an attack", "When your opponent Normal Summons a monster"). Effects that need no event have null, and so do FLIP effects: code fires them when the card is flipped face-up, even if it then left the field.
- continuous: for a "continuous" effect, a JSON string with what it does as data code applies at all times (see "Continuous effects" below), or null when it doesn't fit that vocabulary exactly (a judge can't apply an always-on effect, so it then does nothing until someone writes it). null for every other kind.
- script: a JSON string holding the effect as structured data that code runs exactly, with no judge. Write one only when the whole effect, its activation conditions, cost and targets fit the vocabulary below exactly; otherwise null, and a judge applies the text. A script that is almost right is worse than none: code trusts it completely. Only "activation", "ignition", "quick" and "trigger" effects get scripts, and "condition" effects that are Summoning procedures from the hand (see "Summoning procedures" below); others null.
normalSummon: false when the text says the card "cannot be Normal Summoned/Set" (in any wording), else true.
materials: a JSON string with an Extra Deck monster's materials as data code checks, else null. A Synchro Monster: {"summon": "synchro", "tuner": null, "tunerFilter": null, "nonTuners": {"min": 1, "max": null, "filter": null}} for "1 Tuner + 1 or more non-Tuner monsters"; "tuner" is the Tuner's name when the text names one ("Junk Synchron" + ...); "tunerFilter" is a card filter (side "either", places []) when the text describes it ("1 "Blackwing" Tuner": named "Blackwing"; "1 EARTH Tuner": attributes ["EARTH"]), else null; nonTuners gives how many ("1 or more" is min 1, max null; "2 non-Tuner monsters" is min 2, max 2) and their filter when the text describes them ("non-Tuner DARK monsters": attributes ["DARK"]), else null. An Xyz Monster: {"summon": "xyz", "level": 4, "count": 2} for "2 Level 4 monsters". A Fusion Monster: {"summon": "fusion", "materials": [...]} with one entry per material: the card's exact name as a string for a named one (""Dark Magician" + "Buster Blader"" is ["Dark Magician", "Buster Blader"]; ""Thunder Dragon" + "Thunder Dragon"" names it twice), or a card filter for a described one ("1 Dragon monster": places [], kinds ["monster"], races ["Dragon"]). Normal Monsters (flavour text) have no effects: return an empty list.

# Scripts

"You" is the player activating the effect. Code already handles phases, once-per-turn clauses, spell speed and the event in "when", so a script says only what the card itself adds.

- conditions: what the board must have for the activation, beyond what the cost, targets and steps need. {"if": "count", "filter": ..., "min": n, "max": n | null, "distinct": bool} needs at least min and at most max cards that fit (distinct true counts cards with the same name once: "the number of "Ice Barrier" Synchro Monsters you control with different names"; else false) ("While there are 5 or more monsters in your GY": min 5, max null; "If you control a Synchro Monster": min 1; "while you have 1 or less cards in your hand": min 0, max 1). This card itself is never counted, so "If you control another "Ice Barrier" monster" is min 1, in a script and in a continuous effect's "while" alike. {"if": "turn", "whose": "you" | "opponent"} for "during your turn" ("during your Battle Phase" is this plus a phase condition). {"if": "position", "position": "attack" | "defense"} for "while this card is in face-up Defense Position". {"if": "before_battle_phase"} for "you cannot conduct your Battle Phase the turn you activate this card" (the restriction itself still goes in unapplied). {"if": "phase", "phases": [...]} when the text names the phases it is used in ("during the Battle Phase": ["battle"]); an ignition effect with this condition is used in those phases instead of the Main Phase. {"if": "summoned_this_turn", "how": [...]} for "if this card was Normal Summoned this turn" (how: any of "normal", "flip", "special", "fusion", "synchro", "xyz"; "special" also covers Fusion, Synchro and Xyz Summons; [] for any Summon). {"if": "materials", "min": n | null, "max": n | null} needs this Xyz Monster to have that many Xyz Materials ("while this card has no Xyz Material": min null, max 0). {"if": "outnumbered", "by": n} for "If your opponent controls n or more cards than you do" (cards on the field). {"if": "battling", "as": "attacker" | "target", "damageStep": bool} while this card is attacking an opponent's monster ("attacker") or is the attack's target ("target"), only in the Damage Step if damageStep ("during the Damage Step only"). {"if": "counters", "filter", "counter", "min"}: a card that fits filter has at least min counters of that kind ("during your 2nd turn after "Petit Moth" has been equipped with "Cocoon of Evolution"": a "Cocoon of Evolution" you control with 2 "standby" counters, which its own standby_phase trigger adds). {"if": "battle_opponent", "filter"}: the monster this card is battling fits filter ("If this card attacks a WIND monster, it gains 1000 ATK during the Damage Step only": a stats effect while [battling attacker damageStep true, battle_opponent with attributes ["WIND"]]). {"if": "last_attack", "on": "attack" | "defense"} if this card's last attack this turn was on a monster in that position. {"if": "not_sent_this_turn"} for an effect from the GY used "except the turn this card was sent to the GY". {"if": "damage_calculation"} for "at damage calculation": an attack is in its Damage Step, before damage is calculated. {"if": "monster_sent_this_turn"} for "If a monster on your side of the field was sent to your Graveyard this turn". {"if": "coins", "min": n | null, "max": n | null}, only in an only_if step after toss_coins: the coins came up heads at least min and at most max times. {"if": "targets", "filter"}, only in an only_if step: every target still there fits filter, a Set card by what it really is ("destroy it if it is a Spell Card": kinds ["spell"]; "destroy it if its DEF is 2000 or less": def {"min": null, "max": 2000}).
- cost: steps paid on activation, in order ("Discard 1 card" is a move to graveyard of 1 card chosen from your hand; "Pay 500 LP" is change_lp kind cost; "Tribute this card" is a move of self to graveyard).
- targets: {"filter", "min", "max", "others", "event"} for "target 1 ..." ("up to 3" is min 1 max 3; "up to the number of non-Tuner monsters used for the Synchro Summon of this card" is max "non_tuner_materials"; "the same number of cards as you discarded" is max "cost", with a cost that discards 1 or more), or null. others true when this card can't target itself: always for a Spell/Trap, and for a monster whose text says "other" or can't reach its own place; false when a monster's target could be itself ("target 1 monster on the field"). The player picks them on activation, after paying the cost; resolution steps reach them with {"from": "targets"}, and a target that no longer fits the filter isn't affected. event true for "target that monster", where the target is the card the "when" event happened to (Trap Hole); else false.
- options: what the effect does. One option (label "") unless the text says "activate 1 of these effects", then one per bullet with the bullet's wording as label; the player picks one on activation. Each option has its own cost, paid after the script's cost once the option is picked: a cost only one bullet has ("● Tribute 1 monster, then target ...") goes there; else [].
- unapplied: a part of the text no step can express, typically a lingering restriction ("You cannot conduct your Battle Phase this turn", "your opponent cannot declare an attack this turn"), in the card's words; the effect resolves without it and says so. Use it only for such a side clause. If the main thing the effect does can't be expressed, the script is null.

# Summoning procedures

"You can Special Summon this card (from your hand) by ...", "If you control ..., you can Special Summon this card (from your hand)", "Must be Special Summoned (from your hand) by ...": a "condition" effect whose script code runs as a Summoning procedure. It is used in its controller's Main Phase while the card is in the hand, and doesn't start a chain or use the once-per-turn of other effects. conditions: what must hold ("If you control a WATER monster": a count condition; "by having exactly 5 WATER monsters in your GY": count min 5, max 5). cost: what the Summon is made "by" ("by sending 1 monster from your hand to the GY": a move to graveyard of 1 monster chosen from your hand; "by Tributing 1 Warrior monster": a move to graveyard of 1 face-up Warrior monster you control; "by banishing 1 WATER monster from your GY": a move to banished). targets null. options: one option whose first step is {"do": "special_summon", "cards": {"from": "self"}, "position": "choice"}, followed by what else the text says comes with it ("and if you do, it gains ATK equal to the Tributed monster's original ATK": gain_stats with {"of": "cost", ...}; "but you cannot Special Summon monsters from your hand for the rest of this turn": forbid special_summon). "Cannot be Normal Summoned/Set" alone is a condition effect with no script (and normalSummon false); when it shares a sentence with the procedure, one condition effect has both. A procedure from anywhere but the hand, or one this vocabulary can't express, has no script.

# Continuous effects

{"apply": "stats", "to", "atk", "def", "per", "levelDelta", "levelSet", "while"}: while this card is face-up on the field and every "while" condition holds (the conditions above, with "you" as this card's controller), the monsters in "to" gain atk and def (negative for a loss) and their Level changes by levelDelta, or becomes levelSet (else null). "to" is "self", "linked" (the monster this card is equipped or tied to: "the equipped monster", a Continuous Trap's "that monster"), or a filter of the face-up monsters it applies to. "per" multiplies atk and def: null for a flat amount, a filter to count cards ("for each face-up Level 2 monster you control", counting this card too if it fits), "materials" for "for each Xyz Material attached to this card", or "counters" for each counter on this card (with a standby_phase trigger that adds a "standby" counter, an effect that grows each Standby Phase: "During each of your Standby Phases, the equipped monster loses 200 ATK" is a stats effect to linked, atk -200, per "counters", and a trigger that adds 1 "standby" counter to this card). Examples: "All monsters you control gain 200 ATK during your Battle Phase only": to {"side": "you", "places": ["monsters"], "faceUp": true, ...}, atk 200, while [{"if": "turn", "whose": "you"}, {"if": "phase", "phases": ["battle"]}]. "This card is Level 4 while in face-up Defense Position": to "self", levelSet 4, while [{"if": "position", "position": "defense"}].

{"apply": "restrict", "to", "others", "cannot", "by", "compare", "once", "while"}: the cards in "to" can't do what "cannot" lists: "attack" (declare an attack), "change_position", "be_attacked" (be targeted for an attack), "be_destroyed_by_battle", "be_destroyed_by_effect" (by a card effect), "be_affected" (unaffected by activated card effects), "activate_effects" (its effects can't be activated: "it cannot activate effects"), "be_targeted" (by card effects: "Neither player can target Dragon monsters on the field with card effects"). others true leaves this card itself out ("except this one"). by: for be_destroyed_by_battle, a filter the monster it battles must fit ("with a monster that has 1900 or more ATK": atk {"min": 1900, "max": null}); for be_destroyed_by_effect and be_affected, a filter the card whose effect it is must fit ("cannot be destroyed by Spell or Trap Card effects": kinds ["spell", "trap"], places []; "unaffected by the activated effects of your opponent's monsters that were Special Summoned from the Extra Deck": side "opponent", places [], kinds ["monster"], extraDeck true); else null. compare {"stat", "self"}: only cards in "to" whose stat is at least this card's ("monsters your opponent controls cannot declare an attack if their ATK is greater than or equal to this card's DEF": stat "atk", self "def"), else null. once true for "Once per turn, this card cannot be destroyed by battle" (the first time each turn only). Monster conditions like "Level 4 or higher monsters cannot declare an attack" go in the "to" filter (side "either", level {"min": 4, "max": null}). "Your opponent's monsters cannot declare an attack": to {"side": "opponent", "places": ["monsters"], ...}, cannot ["attack"]. "Your opponent cannot target Warrior monsters for attacks, except this one": to {"side": "you", "places": ["monsters"], "faceUp": true, "races": ["Warrior"], ...}, others true, cannot ["be_attacked"].

{"apply": "battle", "to", "attacks", "piercing", "noDamageToYou", "direct", "while"}: the monsters in "to" can make "attacks" attacks each Battle Phase (2 for "can make a second attack during each Battle Phase", else 1), inflict piercing battle damage when attacking a Defense Position monster (piercing), their controller takes no battle damage from attacks involving them ("You take no battle damage from attacks involving this card": noDamageToYou), and they can attack directly even while the opponent controls monsters ("This card can attack your opponent directly": direct). "Once per Battle Phase, if this card attacks a Defense Position monster, it can make a second attack in a row": to "self", attacks 2, while [{"if": "last_attack", "on": "defense"}].

{"apply": "force_position", "to", "position", "while"}: the face-up monsters in "to" are kept in this battle position; code changes any that aren't ("Change all face-up Dragon-Type monsters on the field to Defense Position" on a Continuous card: to face-up Dragons on the field, position "defense"). "They cannot change their battle positions" is a separate restrict.

{"apply": "lock", "player", "cannot", "filter", "perTurn", "setFirst", "while"}: a player-wide lock. player "you", "opponent" or "both". cannot "activate": that player can't activate the cards that fit filter (null for any card; "you" in it is this card's controller): "Effects of monsters in the hand cannot be activated": player "both", filter side "either", places ["hand"], kinds ["monster"]. perTurn n: they can activate at most n such cards each turn instead ("Your opponent can only activate 1 Spell/Trap Card each turn": player "opponent", kinds ["spell", "trap"], places [], perTurn 1). setFirst true: they can activate such cards only once Set on an earlier turn ("both players must Set Spell Cards before activating them, and cannot activate them until their next turn": player "both", kinds ["spell"], places [], setFirst true). cannot "tribute_summon" ("your opponent cannot Tribute Summon"): filter null, perTurn null, setFirst false. cannot "special_summon": that player can't Special Summon the monsters that fit filter, null for any ("Neither player can Special Summon monsters": player "both", filter null), perTurn null, setFirst false.

{"apply": "negate_linked"}: "negate the effects of that face-up monster" for a card linked to a monster (Fiendish Chain).
{"apply": "negate_battled_flips", "while"}: "the effects of Flip monsters destroyed by battle with this card are negated" (Blade Knight; "If you control no other monsters" is a count condition with max 0).
{"apply": "banish_instead", "filter"}: cards that fit the filter (checked while still on the field) are banished instead of being sent from the field to the GY ("Spells and Traps sent from the field to your opponent's GY are banished instead": kinds ["spell", "trap"], side "opponent", places ["field"]).
{"apply": "extra_normal_summon", "filter", "while"}: "You can Normal Summon 1 "Ice Barrier" monster in addition to your Normal Summon or Set": once the turn's Normal Summon is used, its controller can still Normal Summon (not Set) a monster from the hand that fits the filter (places ["hand"], side "you"). The effect's opt says how often ("This effect can only be used once per turn": soft).
{"apply": "discard_or_negate", "while"}: "When an effect resolves that was activated by an Effect Monster that was on your opponent's side of the field, they must discard 1 card or the effect is negated (their choice)" (General Raiho of the Ice Barrier).
{"apply": "cost_substitute", "for"}: an effect that works from the GY (from "graveyard"): "If you would discard, or send a card(s) from your hand to the GY, to activate an "Ice Barrier" monster's effect, you can banish this card from your GY instead of 1 of those cards" is for {kinds ["monster"], named "Ice Barrier", places []}; opt limits how often.
{"apply": "forbid_on_leaving", "what"}: "If this face-up card leaves the field, skip the Battle Phase of your next turn" is what "battle_phase": its controller can't do that during their next turn.

{"apply": "name", "name"}: "This card's name becomes "Des Frog" while it is on the field" (name "Des Frog").

{"apply": "synchro_material", "substitutes", "never", "onlyFor", "onlyForTuner"}: this card as Synchro Material. substitutes: "For a Synchro Summon, you can substitute this card for any 1 "Synchron" Tuner" is "Synchron", else null. never true for "Cannot be used as a Synchro Material". onlyFor: a filter the Synchro Monster must fit ("cannot be used as a Synchro Material Monster, except for the Synchro Summon of a WATER monster": side "either", places [], attributes ["WATER"]), else null. onlyForTuner: "except for the Synchro Summon of a monster that lists a "Synchron" Tuner as material" is "Synchron", else null.

{"apply": "tie", "destroyLinked", "defenseBreaks"}: for an Equip Spell or Continuous Trap linked to a monster (see the link step). Code always destroys a linked card when its monster leaves the field, so "When that monster is destroyed, destroy this card" needs only this entry with both false. destroyLinked true for "When this card leaves the field, destroy that monster"; defenseBreaks true for "If the target is changed to Defense Position, destroy it and this card". Write these as kind "continuous" even when worded "When ...".
{"apply": "replace_destruction", "detach"}: "If this face-up card would be destroyed, you can detach 1 Xyz Material from this card instead" (detach 1). Code asks its controller each time it would be destroyed, by battle or by an effect.

{"apply": "win_with_hand", "names"}: "If you have [cards] in addition to this card in your hand, you win the Duel": names lists every card needed, this card's own name included. Code checks it whenever a card reaches a hand.

{"apply": "attack_cost", "lp"}: "This card requires a cost of 1000 of your own Life Points to attack" (lp 1000): paid each time it declares an attack.

{"apply": "lure", "to": "self" | "linked"}: "all the monsters on your opponent's side of the field can only attack the monster equipped with this card, if they attack" (to "linked"): your opponent's monsters can attack only that monster, and not directly.

{"apply": "mark_attackers", "filter", "mark", "turns"}: a monster that fits filter and attacks this card is marked once the battle is fought. mark "no_attack": "A non Zombie-Type monster attacking this card cannot attack on its following turn" (filter: every other race, turns 1). mark "destroy": "A non Machine-Type monster attacking this card will be destroyed at the End Phase of your opponent's 2nd turn after the attack" (turns 2: the attacker's controller's turns).

{"apply": "destroyed_after_targeted"}: "After resolving a card effect that targets this face-up card, destroy this card" (Spirit Reaper): code destroys it once such an effect resolves, if it is still face-up.
{"apply": "cannot_special_summon"}: "Cannot be Special Summoned": write this as kind "continuous" (not "condition"); code then refuses every Special Summon of the card, from anywhere.

{"apply": "self_destruct", "opponentTurns": n}: "this card remains on the field, but destroy it during the End Phase of your opponent's nth turn" (a Normal Spell/Trap with this stays on the field after it resolves).

Steps (each "cards" is a selection):
- {"do": "destroy", "cards"}: destroy cards on the field.
- {"do": "move", "cards", "to"}: to "hand", "graveyard", "banished", "deck_top", "deck_bottom" or "deck_shuffled". Add to hand, send, discard, banish, return to the Deck.
- {"do": "special_summon", "cards", "position", "banishWhenLeaves"}: "attack", "defense", "face_down" for "in face-down Defense Position", or "choice" when the text names no position (the player picks). banishWhenLeaves true for "but banish it when it leaves the field" / "If you do, banish it when it leaves the field".
- {"do": "arrange_top", "count", "bottom"}: the activating player looks at the top count cards of their own Deck and puts each back on top, or on the bottom if bottom is true ("look at the top card of your Deck. Return that card to either the top or the bottom of the Deck": count 1, bottom true). Looking at the opponent's Deck can't be scripted.
- {"do": "modify_stats", "cards", "atk", "def", "per", "levelDelta", "levelSet", "until"}: ATK/DEF deltas (multiplied by per, else null), Level delta, or levelSet to make it that Level (else null). until: "end_of_turn" (also "until the End Phase"), "end_of_battle_phase", "end_of_damage_step" ("during damage calculation only": the attack's Damage Step), "next_standby_phase" ("until your next Standby Phase") or "while_on_field" (no end given).
- {"do": "set_stats", "cards", "atk", "def", "level", "until"}: ATK, DEF and/or Level "become" a value (null leaves that stat alone). Each value is a number ("its ATK becomes 3300": 3300) or {"of": "self" | "targets" | "cost" | "moved" | "sum" | "each", "stat": "atk" | "def" | "level", "filter", "original": bool, "times": n}: a stat read when the effect resolves from this card, its first target, the first card paid as its cost, or the first card the last move step moved, the printed ("original") or current value, multiplied by times; "moved_total", the total over every card the last move or destroy step took (as it was on the field); or "sum", the total of the stat over the face-up cards that fit filter ("It gains ATK equal to the total ATK of all Level 2 or lower monsters you control"). filter is null except for "sum". "Send 1 Level 3 or lower monster from your Deck to the GY, and if you do, this card's Level becomes the same as that monster's, until the end of this turn": a move of 1 chosen from your Deck to the graveyard, then if_done, then set_stats on self with level {"of": "moved", "stat": "level", "original": true, "times": 1}, until "end_of_turn". "Make its ATK become double its original ATK": {"of": "self", "stat": "atk", "original": true, "times": 2}. "This card's ATK/DEF become equal to that monster's original ATK/DEF": atk {"of": "targets", "stat": "atk", "original": true, "times": 1}, def likewise. "each" reads each affected card's own stat, also in gain_stats ("halve the ATK of all face-up monsters your opponent controls": gain_stats on all of them, atk {"of": "each", "stat": "atk", "original": false, "times": -0.5}).
- {"do": "gain_stats", "cards", "atk", "def", "until"}: ATK and/or DEF gain a value read when the step resolves (each a value as in set_stats, or null). "It gains ATK equal to the Tributed monster's original ATK" (in a procedure whose cost Tributed it): atk {"of": "cost", "stat": "atk", "original": true, "times": 1}, def null, until "while_on_field".
- {"do": "change_lp", "player", "amount", "per", "kind"}: kind "cost", "damage" or "gain"; amount positive: a number, a stat value as in set_stats ("inflict damage equal to half the Tributed monster's ATK": {"of": "cost", "stat": "atk", "filter": null, "original": false, "times": 0.5}; "half the total ATK those destroyed monsters had": of "moved_total" after the destroy step), or {"of": "lp", "times": 0.5} for half that player's LP ("Pay half your LP": kind "cost"). per multiplies the amount, else null (see "per" below): "Inflict 200 damage to your opponent for each card in their hand and for each card they control" is amount 200, per {"side": "opponent", "places": ["hand", "field"], ...}.
- {"do": "draw", "player", "count", "per"}: per as for change_lp; "moved" counts only the moved cards the drawing player owns ("Both players discard their hands, then each draws the same number": a move of all cards in either hand to the graveyard, then a draw for each player with count 1, per "moved").
- per: what an amount is multiplied by, counted as the step resolves: a filter (the cards that fit, this card included), "moved" (the cards the last move step moved: "for each card returned"), or for modify_stats "materials" (each monster's own Xyz Materials: "gains 300 ATK for each Xyz Material attached to it"); null for a fixed amount.
- {"do": "extra_normal_summon"}: you may conduct one more Normal Summon/Set this turn.
- {"do": "negate_attack"}: "negate the attack"; the attack ends with no damage.
- {"do": "negate_summon"}: "negate the Summon, and if you do, destroy that monster(s)" for an effect whose when is "summoning". The monster goes to the GY without having been on the field, so nothing its Summon or its leaving the field would set off happens.
- {"do": "negate_activation", "destroy"}: "negate the activation" of what this effect answers (its when is "activated"); destroy true for "and if you do, destroy it" or "destroy that monster".
- {"do": "negate_effects", "cards"}: "but it has its effects negated" / "their effects are negated" on the monsters selected (after a special_summon of the targets, {"from": "targets"} still reaches them).
- {"do": "set_again"}: "Set this card face-down instead of sending it to the GY".
- {"do": "fusion_summon", "from"}: "Fusion Summon 1 Fusion Monster from your Extra Deck, using monsters from your hand or field as Fusion Material": from ["hand", "field"] (also "deck" or "graveyard" when the text says so). The player picks the Fusion Monster and its materials, which go to the GY.
- {"do": "add_counters", "cards", "counter", "count", "max"}: "place 1 Spell Counter on it (max. 1)": counter "spell", max 1 (null for no limit). Counter "wedge" for Wedge Counters. Counter "standby" counts Standby Phases for a stats effect per "counters" (it is never shown as a counter on the card).
- {"do": "remove_counters", "cards", "counter", "count"}: "remove 1 Spell Counter from this card", usually in cost. count "all" removes every such counter from each selected card that has any ("remove all Wedge Counters from your opponent's monsters": an all selection of the opponent's monsters); in cost, the cards it took them from are paid.
- {"do": "link", "cards"}: equip this card to the monster the selection picks ("Equip this card to 1 face-up monster": targets that monster, then link {"from": "targets"}), or tie a Continuous Trap to its target or to the monster it Special Summoned (special_summon {"from": "targets"}, then link {"from": "targets"}). An Equip Spell or a Continuous Trap that works through its monster goes to the GY if it resolves without being linked.
- {"do": "change_position", "cards", "position"}: change the battle position of the monsters selected to "attack" or "defense", or "switch" for "change its battle position". A face-down monster turns face-up. "face_down" turns a face-up monster to face-down Defense Position ("return it face-down").
- {"do": "take_control", "cards", "until"}: you take control of the monsters selected (usually {"from": "targets"}): until "end_phase" for "until the End Phase", null for good ("take control of that monster"). It needs a free Monster Zone of yours.
- {"do": "summon_token", "player", "token", "count", "position"}: Special Summon count Tokens to that player's field. token {"name", "attribute", "race", "level", "atk", "def"} from the text: "1 "Ice Barrier Token" (Aqua/WATER/Level 1/ATK 0/DEF 0)" is {"name": "Ice Barrier Token", "attribute": "WATER", "race": "Aqua", "level": 1, "atk": 0, "def": 0}.
- {"do": "forbid", "player", "what", "filter", "wholeTurn"}: for the rest of this turn that player can't "declare_attack" ("your opponent cannot declare an attack this turn"), can't conduct their "battle_phase" ("you cannot conduct your Battle Phase the turn you activate this card"; pair it with the before_battle_phase condition), or can't "special_summon" the monsters that fit filter ("you cannot Special Summon monsters from your hand for the rest of this turn": side "you", places ["hand"], kinds ["monster"]; "You cannot Special Summon any Level 5 or higher monsters the turn you use this effect": places [], level min 5; null for any monster; "except WATER monsters": attributes lists every other Attribute, DARK, DIVINE, EARTH, FIRE, LIGHT and WIND). filter is null for the other two. others true exempts this card itself ("Other monsters cannot attack during the turn you activate this effect": declare_attack, wholeTurn true, others true), else false. wholeTurn is true when the ban covers the whole turn ("the turn you activate this card", "the turn you use this effect"): the effect then can't be used once the player already did that this turn. It is false for "for the rest of this turn" and "this turn" after the effect. Such a restriction is a step, not unapplied.
- {"do": "pledge_normal_summon", "damage"}: "During the End Phase of this turn, take 2000 damage if you did not Normal Summon the added monster, or a card with the same name": about the cards the step before it moved (put it right after that move).
- {"do": "lock", "player", "filter", "until", "whileFaceUp"}: a lock the effect leaves behind: player ("you", "opponent" or "both") can't activate cards that fit filter until "this_end_phase" or "your_next_end_phase" (the End Phase of this card's controller's next turn), and with whileFaceUp only while this card stays face-up on the field ("Spell Cards cannot be activated until the End Phase of your next turn, as long as this card remains face-up on the field": both, kinds ["spell"], places [], your_next_end_phase, whileFaceUp true).
- {"do": "reveal", "cards"}: show cards from your hand, or Set cards on the field, to both players; they stay where they are ("If the target is Set, reveal it": reveal on targets). "Reveal 3 "Ice Barrier" monsters with different names in your hand" (usually a cost): a choose selection of place hand, min 3, max 3, distinct true. "reveal any number of ... to select an equal number of ...": targets max "cost", which counts the revealed cards.
- {"do": "set_from_hand", "player"}: "then you can Set 1 Spell/Trap from your hand": the player may Set one. player "you", or "targets_controller" for "then, its controller can Set 1 Spell/Trap from their hand" (the controller of the destroyed target).
- {"do": "grant", "cards", "effect"}: for the rest of this turn the monsters selected gain an ability, while they stay face-up on the field. effect {"apply": "restrict", "cannot": [...]} with the restrict effect's words ("it cannot be destroyed by battle this turn": ["be_destroyed_by_battle"]), or {"apply": "battle", "attacks", "piercing", "direct"} as for the battle effect ("it can attack your opponent directly this turn": attacks 1, piercing false, direct true).
- {"do": "no_battle_damage"}: "Make the battle damage you take from this battle 0": you take no battle damage from the attack being made. Pair it with the damage_calculation condition for "at damage calculation".
- {"do": "shield", "what": [...]}: for the rest of this turn, you take no battle damage ("battle_damage"), your monsters can't be destroyed by battle ("battle_destruction"), and/or your Traps can't be destroyed by card effects ("trap_destruction"), whichever monsters you control then ("You take no battle damage this turn. Your monsters cannot be destroyed by battle this turn": both).
- {"do": "reverse_stat_changes"}: until the End Phase, every effect that adds to or subtracts from ATK or DEF does the opposite (Reverse Trap).
- {"do": "allow_tribute", "cards": selection}: this turn you can Tribute the selected monster your opponent controls as if you controlled it, and if you Tribute you must Tribute it (Soul Exchange; its Battle Phase ban is a forbid step).
- {"do": "look", "cards": selection}: you look at the selected cards, which only you see; they stay where they are ("See the top 5 cards of your opponent's Deck", "Select and see 1 card in your opponent's hand": a choose of their hand, which they see face-down).
- {"do": "give_control", "cards"}: you give control of the selected monsters you control to your opponent ("Control of this card is shifted to your opponent").
- {"do": "shuffle_deck"}: you shuffle your Deck.
- {"do": "equip_self", "cards"}: "equip this card from your hand to that target": this monster, in your hand, goes face-up to a Spell & Trap Zone linked to the selected monster, as an Equip Card (its continuous effects then apply with to "linked").
- {"do": "lock_names", "cards"}: "but you cannot activate cards, or the effects of cards, with that name for the rest of this turn": after the move that added it, on {"from": "moved"}.
- {"do": "toss_coins", "count"}: you toss count coins; only_if steps with a coins condition then read the result. Calling a coin is the same as needing heads ("Toss a coin and call it. If you call it right, ...; if you call it wrong, ...": toss_coins count 1, only_if [coins min 1, max null], the right steps, only_if [coins min null, max 0], the wrong steps; "toss a coin 3 times and destroy it if at least 2 of the results are heads": count 3, only_if [coins min 2]).
- {"do": "normal_summon"}: you Normal Summon or Set 1 monster from your hand now, on top of your usual Normal Summon ("immediately after this effect resolves, Normal Summon/Set 1 monster").
- {"do": "if_done"}: "and if you do" / "If you do": the steps after it happen only if the step right before it did something (moved, summoned or changed a card). "Reduce its Level by 2, and if you do, Special Summon this card": modify_stats on the target, if_done, special_summon self.
- {"do": "only_if", "conditions"}: the steps after it, up to the next only_if, happen only if every condition (as in the script's conditions) holds as the effect resolves. "You must control a Tuner monster to activate and to resolve this effect": the count condition in conditions, then only_if with it as the first step. "Apply these effects in sequence, depending on ...": each later part after an only_if.
- {"do": "detach", "cards", "count"}: detach count Xyz Materials from an Xyz Monster the selection picks. "Detach 1 Xyz Material from this card" (usually a cost): cards {"from": "self"}, count 1. "Detach 1 Xyz Material from a monster you control": a choose selection of face-up Xyz monsters you control.

Selections:
- {"from": "self"}: the card being activated.
- {"from": "targets"}: the declared targets.
- {"from": "choose", "filter", "min", "max", "rank", "distinct"}: the activating player picks min to max cards that fit, when the effect resolves (or when the cost is paid). max "cost" is "that many": exactly as many as the cards paid as the cost ("Tribute any number of "Ice Barrier" monsters; Special Summon from your Deck that many ...": min 1, max "cost"). Use min 0 for "you can". distinct true for "with different names from each other", else false. includeSelf true when this card itself may be picked ("FLIP: Select 1 monster on the field and return it to its owner's hand" can pick itself), else false. rank {"stat": "atk" | "def" | "level", "order": "lowest" | "highest"} restricts the pick to those tied for that extreme ("the monster with the lowest ATK (your choice, if tied)"), else null. Every choose with min 1 or more must have enough cards that fit for the activation to be legal, which is how "Special Summon 1 ... from your Deck" needs a match in the Deck. A choose may pick cards the player can't see, in the opponent's hand or face-down on the field: they are offered face-down ("Select and see 1 card in your opponent's hand": a look step on a choose of the opponent's hand, min 1, max 1).
- {"from": "battling", "filter"}: the monster battling this card, if it fits ("if this card attacks a face-up Defense Position monster: destroy that monster" is a destroy step on {"from": "battling"} with faceUp true, position "defense"; the effect doesn't fire without one).
- {"from": "random", "filter", "min", "count"}: count cards that fit, picked at random by code, or all of them if fewer fit ("Discard 2 random cards from your opponent's hand (or their entire hand, if less than 2)": filter side "opponent", places ["hand"], count 2; "place 1 random card from their hand on top of their Deck": a move of count 1 to deck_top). The effect needs at least min to fit: 1 usually, 0 for "up to" ("banish up to 1 card each from your opponent's hand, field, and GY (the card in the hand is chosen at random)": a random move of min 0, count 1, then choose moves of min 0, max 1).
- {"from": "their_choice", "filter", "count"}: count of your opponent's cards that fit, picked by your opponent ("make your opponent Tribute 1 monster": a move to graveyard of filter side "opponent", places ["monsters"], count 1); the activation needs that many.
- {"from": "deck_top", "player": "you" | "opponent", "count": n}: the top n cards of that player's Deck ("See the top 5 cards of your opponent's Deck": a look step on these).
- {"from": "paid"}: the cards paid as the cost ("those monsters that had Wedge Counters", after a cost that removed them).
- {"from": "moved"}: the cards the last move or special_summon step of the effect moved or Summoned ("Special Summon 1 "X" from your Extra Deck, its ATK becomes 3300": set_stats on moved).
- {"from": "event"}: the card the effect's "when" event happened to, without targeting it ("If a non-WATER monster is Summoned: change that Summoned monster to Defense Position").
- {"from": "all", "filter", "includeSelf"}: every card that fits ("destroy all face-up monsters your opponent controls"); the activation needs at least one. includeSelf true when this card is one of them ("destroy as many monsters you control as possible" on a monster), else false.

Filters ({"side", "places", "kinds", "types", "races", "attributes", "named", "except", "extraDeck", "faceUp", "position", "level", "atk", "def", "original"}; empty lists and nulls don't restrict):
- side: "you", "opponent" or "either": who controls a card on the field, or whose hand, Deck, GY or banished cards it is in.
- places: any of "field", "monsters", "spellTraps", "hand", "deck", "extra" (the Extra Deck), "graveyard", "banished" ("from your Deck or GY" is ["deck", "graveyard"]), or [] for wherever it is ("When a monster effect is activated" matches one activated from the hand or GY too).
- kinds: any of "monster", "spell", "trap". "Spell/Trap" is ["spell", "trap"]; "card" is [].
- types: words that must all appear in the card's type line, such as "Synchro", "Xyz", "Tuner", "Normal" (a "non-Effect Monster" is ["Normal"]), "Effect".
- races: any of these monster types ("Warrior", "Spellcaster") or Spell/Trap properties ("Quick-Play", "Continuous").
- attributes: any of "LIGHT", "DARK", "EARTH", "WATER", "FIRE", "WIND", "DIVINE".
- named: text the card's name must contain, for an archetype or a named card: "Ice Barrier" for an "Ice Barrier" monster, "Synchron" for a "Synchron" monster; else null.
- except: a card's exact name the text excludes ("except \"Prior of the Ice Barrier\"" is "Prior of the Ice Barrier"); else null.
- extraDeck: true for a monster that belongs in the Extra Deck (Fusion, Synchro, Xyz; "Special Summoned from the Extra Deck" for one on the field), false for a Main Deck monster, else null.
- faceUp: true for "face-up", false for "face-down", else null. A face-down card never fits a filter on its type, race, attribute or stats, and fits kinds ["spell", "trap"] only as a pair.
- position: "attack" or "defense", or null.
- level, atk, def: {"min", "max"} with nulls for open ends. Xyz and Link Monsters have no Level, so a filter for cards whose Level an effect changes needs level {"min": 1, "max": null}. "Level 2 or lower" is {"min": null, "max": 2}; "1500 or less ATK" is {"min": null, "max": 1500}.
- original: true when level, atk and def are the printed values even on the field ("with more than 1000 original ATK": atk {"min": 1001, "max": null}); else false.

# When

{"event", "self", "filter", "how", "canMiss", "by", "targeting"}, every property required:
- event: "summoned" (a monster is Summoned), "attack_declared" (a monster declares an attack; the event's card is the attacker), "attacked" (a monster is targeted for an attack: "When this card is targeted for an attack"; the event's card is the target), "destroyed_by_battle", "battle_destroying" (a monster destroys another by battle: "When this card destroys a monster by battle"; the event's card is the destroyer, so self is true), "battle_damage" (a monster inflicts battle damage to its controller's opponent), "direct_attack_damage" (the same, only by a direct attack: "When this card inflicts battle damage to your opponent by a direct attack"), "activated" (a card or effect is activated: "When a Trap Card is activated", "When a monster effect is activated"; the event's card is the one whose activation it is, and the filter says which: kinds ["trap"], or kinds ["monster"] with places []), "destroyed" (destroyed by battle or by a card effect: "If this card is destroyed by an opponent's card" is self true, by "opponent"), "destroyed_by_effect" (a card on the field is destroyed by a card effect: "If this face-up card is destroyed by your opponent's card effect"; the filter is checked as the card was on the field, only its side and faceUp), "damage_step_start" (the start of the Damage Step; the event's card is the attacker, so "if this card attacks" is self true), "damage_step_end" (the end of the Damage Step: "At the end of the Damage Step, if this card attacked or was attacked" is self true, which matches either monster in the battle), "end_phase" (the End Phase starts: "During the End Phase"; self false, filter null; "of the turn this card was Summoned" is a summoned_this_turn condition), "standby_phase" (a Standby Phase starts: "During each of your Standby Phases" is this with a turn condition whose "you"; self false, filter null), "summoning" (a monster "would be Summoned", by a player and not by an effect: "When a monster would be Summoned: ... negate the Summon, and if you do, destroy that monster" is a negate_summon step; only such effects can be activated then, before the Summon's triggers; how as for summoned), "position_changed" (a face-up monster changes its battle position, by its controller or an effect; the filter's position is the new one: "When this card is changed from Defense Position to Attack Position" is self true, filter position "attack"; "from Attack Position to face-up Defense Position" is position "defense", faceUp true) or "sent_to_graveyard" (a card goes from the field to the GY by any means: "When this card you control is sent to the Graveyard", "When this card is sent from the field to the Graveyard"; the effect's from is "graveyard"). An event outside this list (sent to the GY from the hand or Deck, flipped, targeted, leaves the field): when null, and the effect never fires; say so in its window.
- self: true when it must happen to this card ("When this card is Normal Summoned", "If this card inflicts battle damage").
- filter: the card it happens to must fit this filter (with self, for "When this face-up Attack Position card is targeted for an attack": faceUp true, position "attack") as it is after the event ("When your opponent Normal Summons a monster with 1000 or more ATK": side "opponent", places ["monsters"], atk {"min": 1000, "max": null}; "When an opponent's monster declares an attack": side "opponent", places ["monsters"]); null for any card. "you" and "opponent" are from this card's controller's view.
- how: for "summoned", which Summons count: any of "normal" (a Tribute Summon is one), "flip", "special" (any Special Summon, Fusion, Synchro and Xyz Summons included), "fusion", "synchro", "xyz"; [] for "Summoned" with no kind. "If this card is Synchro Summoned" is ["synchro"].
- by: for "destroyed_by_effect", whose card effect it must be: "you", "opponent" ("by your opponent's card effect"), or null for anyone's; for "destroyed", whose card destroyed it, by battle or by an effect. null for other events.
- targeting: for "activated", a filter one of the activation's targets must fit ("When your opponent activates a card or effect that targets an "Ice Barrier" Synchro Monster(s) you control": side "you", places ["monsters"], types ["Synchro"], named "Ice Barrier", faceUp true); null for any activation, and for other events.
- canMiss: true only for an optional trigger worded "When ...: You can" (it misses the timing unless its event was the last thing to happen); false for "If ..." and for mandatory triggers.

Examples:
- "Target 1 Warrior-Type monster in your Graveyard; add that target to your hand." conditions [], cost [], targets {"filter": {"side": "you", "places": ["graveyard"], "kinds": ["monster"], "races": ["Warrior"], ...}, "min": 1, "max": 1, "others": true, "event": false}, options [{"label": "", "steps": [{"do": "move", "cards": {"from": "targets"}, "to": "hand"}]}].
- Magna Drago, "If this card inflicts battle damage to your opponent: It gains 200 ATK.": kind "trigger", mandatory true, when {"event": "battle_damage", "self": true, "filter": null, "how": [], "canMiss": false}, script options [{"label": "", "steps": [{"do": "modify_stats", "cards": {"from": "self"}, "atk": 200, "def": 0, "levelDelta": 0, "levelSet": null, "until": "while_on_field"}]}].
- "Discard 1 card; destroy all face-up monsters your opponent controls." cost [{"do": "move", "cards": {"from": "choose", "filter": {"side": "you", "places": ["hand"], "kinds": [], ...}, "min": 1, "max": 1, "rank": null}, "to": "graveyard"}], options [{"label": "", "steps": [{"do": "destroy", "cards": {"from": "all", "filter": {"side": "opponent", "places": ["monsters"], "faceUp": true, ...}}}]}].

The script's JSON Schema (every property is required; use null or [] where the text says nothing):
${JSON.stringify(strictSchema(script))}

The "when" JSON Schema:
${JSON.stringify(strictSchema(when))}`;

/** Pool cards with text that need a new sheet, or only those named in `names` if any. */
async function cardsToCompile(db: Db, force: boolean, names: string[]) {
  const ids = await poolCardIds(db);
  const rows = ids.length ? await db.select().from(cards).where(inArray(cards.id, ids)) : [];
  const todo = [];
  for (const row of rows) {
    if (row.frameType === 'normal' || simpleSheet(row)) continue;
    if (names.length && !names.includes(row.name)) continue;
    const sheet = await sheetOf(db, row.id);
    if (sheet?.effects.some((e) => e.status === 'verified')) continue;
    if (!force && sheet?.textHash === row.textHash) continue;
    todo.push(row);
  }
  return todo;
}

export async function compileSheets(db: Db, options: { force?: boolean; names?: string[]; log?: (m: string) => void; client?: Anthropic }) {
  const { force = false, names = [], log = () => {} } = options;
  const todo = await cardsToCompile(db, force, names);
  if (todo.length === 0) return log('Every sheet is up to date.');
  log(`Compiling ${todo.length} effect sheets with ${COMPILE_MODEL}…`);
  const client = options.client ?? new Anthropic();
  const schema = strictSchema(compiled);
  const batch = await client.messages.batches.create({
    requests: todo.map((row) => ({
      custom_id: String(row.id),
      params: {
        model: COMPILE_MODEL,
        max_tokens: 16000,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'high', format: { type: 'json_schema', schema } },
        system: compilePrompt(),
        messages: [{ role: 'user', content: `Name: ${row.name}\nType: ${row.type}\nProperty/Race: ${row.race}\n\n${row.text}` }],
      },
    })),
  });
  let status = batch;
  while (status.processing_status !== 'ended') {
    await sleep(30_000);
    status = await client.messages.batches.retrieve(batch.id);
    log(`Batch ${batch.id}: ${status.request_counts.succeeded} done, ${status.request_counts.processing} processing`);
  }
  const byId = new Map(todo.map((row) => [String(row.id), row]));
  const usage: ModelUsage[] = [];
  for await (const result of await client.messages.batches.results(batch.id)) {
    const row = byId.get(result.custom_id)!;
    if (result.result.type !== 'succeeded') {
      log(`${row.name}: ${result.result.type}${result.result.type === 'errored' ? ` (${JSON.stringify(result.result.error)})` : ''}`);
      continue;
    }
    usage.push(usageOf(COMPILE_MODEL, result.result.message));
    const text = result.result.message.content.find((b) => b.type === 'text');
    const parsed = text ? compiled.safeParse(JSON.parse(text.text)) : null;
    if (!parsed?.success) {
      log(`${row.name}: the model's sheet didn't parse`);
      continue;
    }
    const effects = parsed.data.effects.map((e, i): SheetEffect => {
      const speed = speedOf(e.kind, row);
      // A trigger without a readable event would never fire, so its whole sheet entry is kept but logged.
      const whenChecked = e.when === null ? null : when.safeParse(parseJson(e.when));
      if (whenChecked && !whenChecked.success) log(`${row.name}: effect ${i}'s when is invalid (${z.prettifyError(whenChecked.error)})`);
      const continuousChecked = e.continuous === null ? null : continuous.safeParse(parseJson(e.continuous));
      const continuousProblem = !continuousChecked ? null : !continuousChecked.success ? z.prettifyError(continuousChecked.error) : e.kind !== 'continuous' ? `a ${e.kind} effect can't have a continuous part` : null;
      if (continuousProblem) log(`${row.name}: effect ${i}'s continuous part is invalid, so it does nothing (${continuousProblem})`);
      const base = {
        ...e,
        speed,
        when: whenChecked?.success ? whenChecked.data : null,
        continuous: continuousChecked?.success && !continuousProblem ? continuousChecked.data : null,
        status: 'unverified' as const,
      };
      if (e.script === null) return { ...base, script: null };
      const checked = script.safeParse(parseJson(e.script));
      const problem = !checked.success
        ? z.prettifyError(checked.error)
        : !SCRIPTED_KINDS.includes(e.kind)
          ? `a ${e.kind} effect can't have a script`
          : null;
      if (problem) log(`${row.name}: effect ${i}'s script is invalid, so the judge will apply it (${problem})`);
      return { ...base, script: checked.success && !problem ? checked.data : null };
    });
    const materialsChecked = parsed.data.materials === null ? null : materials.safeParse(parseJson(parsed.data.materials));
    if (materialsChecked && !materialsChecked.success) log(`${row.name}: its materials are invalid, so it can't be Summoned (${z.prettifyError(materialsChecked.error)})`);
    const sheet: EffectSheet = {
      code: row.id,
      textHash: row.textHash,
      model: COMPILE_MODEL,
      effects,
      materials: materialsChecked?.success ? materialsChecked.data : null,
      normalSummon: parsed.data.normalSummon,
    };
    await saveSheet(db, sheet, 'compiled');
    log(`${row.name}: written`);
  }
  // The Batches API charges half the listed prices.
  log(`About $${(costOf(usage) / 2).toFixed(2)}.`);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Writes what writing sheets in a session needs to `dir`: `instructions.md` (the compile prompt, and how a sheet file
 * differs from the compiler's answer) and `cards.json` (each pool card that needs a sheet: its passcode, text hash and
 * text). Returns how many cards.
 */
export async function writeTodo(db: Db, dir: string): Promise<number> {
  const todo = await cardsToCompile(db, false, []);
  await mkdir(dir, { recursive: true });
  const fileFormat = `# Writing a sheet file

Write each sheet to server/effect-sheets/<code>.json as the whole stored sheet, not the compiler's answer below:
{"code", "textHash", "model", "effects", "materials", "normalSummon"}. code and textHash come from cards.json; model
is "claude-code". Each effect has every property of the compiler's effects plus "speed" and "status" ("unverified"),
and its "when", "script", "continuous" and the sheet's "materials" are JSON objects (or null), not JSON strings. Keys
go in the order this file lists them, as \`npm run sheets:export\` writes them. Speed: an activation of a Counter Trap
is 3, of another Trap or a Quick-Play Spell 2; a quick effect 2; everything else 1. Normal Monsters need no sheet.
Then run \`npm run sheets:check\` and fix whatever it lists.

The compiler's instructions follow.

`;
  await writeFile(join(dir, 'instructions.md'), fileFormat + compilePrompt());
  const rows = todo.map((r) => ({ code: r.id, textHash: r.textHash, name: r.name, type: r.type, race: r.race, text: r.text }));
  await writeFile(join(dir, 'cards.json'), `${JSON.stringify(rows, null, 2)}\n`);
  return rows.length;
}

/**
 * Writes the sheet file of each pool card whose sheet code writes (`simpleSheet`) and that has no current file yet.
 * A current file, written by hand or by a model, is kept. Returns how many files it wrote.
 */
export async function generateSheetFiles(db: Db, dir = SHEET_DIR): Promise<number> {
  const ids = await poolCardIds(db);
  const rows = ids.length ? await db.select().from(cards).where(inArray(cards.id, ids)) : [];
  let written = 0;
  for (const row of rows) {
    const sheet = simpleSheet(row);
    if (!sheet) continue;
    const path = sheetPath(row.id, dir);
    if (existsSync(path) && (JSON.parse(await readFile(path, 'utf8')) as { textHash?: string }).textHash === row.textHash) continue;
    await writeFile(path, `${JSON.stringify(sheetSchema.parse(sheet), null, 2)}\n`);
    written++;
  }
  return written;
}

/** Every problem with the pool's sheet files, by card name: a card with an effect and no file, a file that doesn't parse, or `sheetProblems`. */
export async function checkSheetFiles(db: Db, dir = SHEET_DIR): Promise<Record<string, string[]>> {
  const ids = await poolCardIds(db);
  const rows = ids.length ? await db.select().from(cards).where(inArray(cards.id, ids)) : [];
  const found: Record<string, string[]> = {};
  for (const row of rows) {
    if (row.frameType === 'normal') continue;
    const path = sheetPath(row.id, dir);
    if (!existsSync(path)) {
      found[row.name] = ['no sheet file'];
      continue;
    }
    const parsed = sheetSchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
    const problems = parsed.success ? sheetProblems(parsed.data, row) : [z.prettifyError(parsed.error)];
    if (problems.length) found[row.name] = problems;
  }
  return found;
}

/** The passcodes of all sheet files. */
export async function listSheetCodes(dir = SHEET_DIR): Promise<number[]> {
  return (await readdir(dir)).filter((f) => f.endsWith('.json')).map((f) => Number(f.slice(0, -5)));
}

if (import.meta.main) {
  const { connect } = await import('./db/client.ts');
  const db = connect(process.env.DATABASE_URL ?? '');
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { force: { type: 'boolean', default: false } } });
  const [command, ...names] = positionals;
  if (command === 'generate') console.log(`Wrote ${await generateSheetFiles(db)} sheets that code writes.`);
  else if (command === 'compile') await compileSheets(db, { force: values.force, names, log: console.log });
  else if (command === 'import') console.log(`Imported ${await importSheetFiles(db, { force: values.force })} sheets.`);
  else if (command === 'export') console.log(`Exported ${await exportSheetFiles(db)} sheets to ${SHEET_DIR}.`);
  else if (command === 'todo' && names[0]) console.log(`${await writeTodo(db, names[0])} cards need a sheet; see ${names[0]}.`);
  else if (command === 'check') {
    const found = Object.entries(await checkSheetFiles(db));
    for (const [name, problems] of found) console.log(`${name}:\n  ${problems.join('\n  ')}`);
    console.log(found.length ? `${found.length} cards have problems.` : 'Every pool card has a valid, current sheet.');
    process.exitCode = found.length ? 1 : 0;
  }
  else console.error('Usage: node src/sheets.ts generate | compile|import|export [--force] [card names] | todo <dir> | check');
  await db.$client.end();
}
