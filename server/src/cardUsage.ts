// How often each card is played, counted from the decks stored on duels that started (see CardUsage).

import { sql } from 'drizzle-orm';
import type { CardUsage } from '@yugioh/shared';
import type { Db } from './db/client.ts';
import { matches } from './db/schema.ts';

/**
 * Counts read each duel's own copy of the decks as it started, so a card swapped in from the Side Deck counts where it
 * was played: a series must keep giving each of its duels its own deck copies (as rematches do), not change an earlier
 * duel's copy. Each seat's deck of every duel that started between two people. A duel with Claude in it is left out: those are
 * admins testing, and Claude's decks would count too.
 */
const startedDecks = sql`
  select deck from (
    select ${matches.deck0} as deck, ${matches.seat0} as seat, ${matches.seat1} as other from ${matches} where ${matches.status} in ('active', 'finished')
    union all
    select ${matches.deck1}, ${matches.seat1}, ${matches.seat0} from ${matches} where ${matches.status} in ('active', 'finished')
  ) seats
  where seat not like 'ai:%' and other not like 'ai:%'`;

export async function cardUsage(db: Db): Promise<CardUsage> {
  const result = await db.execute<{ code: number | null; decks: number }>(sql`
    with started as (${startedDecks})
    select null::int as code, count(*)::int as decks from started
    union all
    select code, count(*)::int from started,
      lateral (select distinct value::int as code from jsonb_array_elements_text((deck->'main') || (deck->'extra'))) cards
    group by code`);
  const usage: CardUsage = { decks: 0, cards: {} };
  for (const row of result.rows) {
    if (row.code === null) usage.decks = row.decks;
    else usage.cards[row.code] = row.decks;
  }
  return usage;
}
