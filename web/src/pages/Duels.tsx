import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { DeckSummary, DuelStatus, DuelSummary, OpenGames } from '@yugioh/shared';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, errorText, useBanlists, useDecks, useDuels } from '../api.ts';
import { inActivity } from '../discord.ts';
import { DuelCard } from '../DuelCard.tsx';

const statusOrder: Record<DuelStatus, number> = { active: 0, preparing: 1, waiting: 2, finished: 3 };

/** The viewer's duels, live ones first. */
export function Duels() {
  const duels = useDuels();
  const sorted = [...(duels.data ?? [])].sort((a, b) => statusOrder[a.status] - statusOrder[b.status]);
  return (
    <section className="box duels">
      <h2>Your duels</h2>
      {duels.isError && <p className="error">Couldn't load your duels.</p>}
      {duels.data && sorted.length === 0 && (
        <div className="empty">
          <div className="card back" aria-hidden />
          <p className="muted">No duels yet. Challenges you create or accept show up here.</p>
        </div>
      )}
      {sorted.length > 0 && (
        <ul className="duel-list">
          {sorted.map((d) => (
            <li key={d.id}>
              <DuelCard duel={d} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const gameGroups: { title: string; statuses: DuelStatus[] }[] = [
  { title: 'Open seats', statuses: ['waiting'] },
  { title: 'Playing now', statuses: ['preparing', 'active'] },
  { title: 'Finished today', statuses: ['finished'] },
];

/** In the Discord Activity: every duel started where it was opened, to sit down at, watch, or replay. */
export function OpenGamesList({ games, previews, title = 'Open games' }: { games: DuelSummary[]; previews: OpenGames['previews']; title?: string }) {
  return (
    <section className="box duels">
      <h2>{title}</h2>
      {games.length === 0 ? (
        <div className="empty">
          <div className="card back" aria-hidden />
          <p className="muted">No games yet. Start one and it shows up here for everyone.</p>
        </div>
      ) : (
        <div className="duel-list">
          {gameGroups.map(({ title, statuses }) => {
            const group = games.filter((d) => statuses.includes(d.status));
            if (group.length === 0) return null;
            return (
              <section key={title} className="game-group">
                <h3 className="small muted">{title}</h3>
                <ul className="duel-list">
                  {group.map((d) => (
                    <li key={d.id}>
                      <DuelCard duel={d} preview={previews[d.id]} />
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      )}
    </section>
  );
}

const DECK_RULES: [boolean, string, string][] = [
  [false, 'Any legal deck', 'Your own decks, uploads or premade ones'],
  [true, 'Premade decks only', 'Changed only by Side Deck swaps'],
];

const MATCH_RULES: [boolean, string, string][] = [
  [false, 'Single duel', 'One game'],
  [true, 'Best of 3', 'First to two wins, Side Decking between games'],
];

/** A new challenge. In the Discord Activity it is an open game there; in a DM, the DM's game. */
export function NewChallenge({ dm = false }: { dm?: boolean }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const banlists = useBanlists();
  const [banlistId, setBanlistId] = useState<number | null>(null);
  const [premadeOnly, setPremadeOnly] = useState(false);
  const [bestOf3, setBestOf3] = useState(false);
  const banlist = banlistId ?? banlists.data?.find((b) => b.isDefault)?.id;
  const create = useMutation({
    mutationFn: () => api<DuelSummary>('/duels', { method: 'POST', body: JSON.stringify({ banlistId: banlist, premadeOnly, bestOf3 }) }),
    onSuccess: (duel) => {
      void queryClient.invalidateQueries({ queryKey: ['duels'] });
      void queryClient.invalidateQueries({ queryKey: ['open-games'] });
      void navigate(`/duel/${duel.id}`);
    },
  });
  return (
    <section className="box">
      <h2>{dm ? 'Start a game' : inActivity ? 'New open game' : 'New challenge'}</h2>
      <p className="muted small">
        {dm
          ? 'Whoever opens the Activity in this DM next takes the other seat.'
          : inActivity
            ? 'It shows up among the open games for everyone here.'
            : 'You get a link to send your opponent.'}{' '}
        You choose your deck straight away. <Link to="/decks">Build a deck</Link>
      </p>
      <label className="field">
        <span className="small">Banlist both decks follow</span>
        <select value={banlist ?? ''} onChange={(e) => setBanlistId(Number(e.target.value))}>
          {banlists.data?.map((b) => (
            <option key={b.id} value={b.id}>{b.name}</option>
          ))}
        </select>
      </label>
      <div className="field">
        <span className="small">Decks</span>
        <div className="options" role="radiogroup" aria-label="Decks">
          {DECK_RULES.map(([premade, title, detail]) => (
            <button key={title} role="radio" aria-checked={premadeOnly === premade} className={`option${premadeOnly === premade ? ' on' : ''}`} onClick={() => setPremadeOnly(premade)}>
              <strong>{title}</strong>
              <span className="small muted">{detail}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="field">
        <span className="small">Match</span>
        <div className="options" role="radiogroup" aria-label="Match">
          {MATCH_RULES.map(([three, title, detail]) => (
            <button key={title} role="radio" aria-checked={bestOf3 === three} className={`option${bestOf3 === three ? ' on' : ''}`} onClick={() => setBestOf3(three)}>
              <strong>{title}</strong>
              <span className="small muted">{detail}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="actions">
        <button className="primary" onClick={() => create.mutate()} disabled={create.isPending || banlist === undefined}>
          {dm ? 'Start the game' : inActivity ? 'Start an open game' : 'Create challenge'}
        </button>
        {create.isError && <span className="error">{errorText(create.error)}</span>}
      </div>
    </section>
  );
}

/** The admin's duel against Claude (docs/ai-opponent.md): their deck and Claude's, and it starts at once. */
export function PlayClaude() {
  const banlists = useBanlists();
  // Duels against Claude follow no banlist.
  const decks = useDecks({ banlist: banlists.data?.find((b) => b.slug === 'none')?.id });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [deckId, setDeckId] = useState<number | null>(null);
  const [aiDeckId, setAiDeckId] = useState<number | null>(null);
  const create = useMutation({
    mutationFn: (body: { deckId: number; aiDeckId: number }) => api<DuelSummary>('/admin/duels/ai', { method: 'POST', body: JSON.stringify(body) }),
    onSuccess: (duel) => {
      void queryClient.invalidateQueries({ queryKey: ['duels'] });
      void queryClient.invalidateQueries({ queryKey: ['open-games'] });
      void navigate(`/duel/${duel.id}`);
    },
  });
  const first = firstLegal(decks.data);
  const mine = deckId ?? first;
  // Claude plays premade decks only.
  const claude = aiDeckId ?? firstLegal(decks.data?.filter((d) => d.premade));
  if (!first) return null;
  return (
    <section className="box">
      <h2>Play against Claude</h2>
      <p className="muted small">Admin only. Claude plays its seat from what that seat can see, one move at a time.</p>
      <h3 className="small">Your deck</h3>
      <DeckPicker decks={decks.data} name="deck-you" value={mine} onChange={setDeckId} />
      <h3 className="small">Claude's deck</h3>
      <DeckPicker decks={decks.data?.filter((d) => d.premade)} name="deck-claude" value={claude} onChange={setAiDeckId} />
      <div className="actions">
        <button
          className="primary"
          onClick={() => mine !== null && claude !== null && create.mutate({ deckId: mine, aiDeckId: claude })}
          disabled={create.isPending || mine === null || claude === null}
        >
          Start the duel
        </button>
        {create.isError && <span className="error">{errorText(create.error)}</span>}
      </div>
    </section>
  );
}

export const firstLegal = (decks: DeckSummary[] | undefined) => decks?.find((d) => d.problems.length === 0)?.id ?? null;

/**
 * The decks as a set of tiles; the chosen one is lit. A deck that breaks the rules says why, and can't be picked unless
 * `pickIllegal`. `name` groups the radio buttons when a page has two pickers.
 */
export function DeckPicker({
  decks,
  value,
  onChange,
  name = 'deck',
  pickIllegal = false,
}: {
  decks: DeckSummary[] | undefined;
  value: number | null;
  onChange: (id: number) => void;
  name?: string;
  pickIllegal?: boolean;
}) {
  return (
    <div className="deck-picker" role="radiogroup" aria-label="Deck">
      {decks?.map((d) => {
          const illegal = d.problems.length > 0;
          return (
            <label key={d.id} className={`deck-choice${d.id === value ? ' chosen' : ''}${illegal ? ' illegal' : ''}`}>
              <input type="radio" name={name} checked={d.id === value} disabled={illegal && !pickIllegal} onChange={() => onChange(d.id)} />
              <span className="deck-stack" aria-hidden>
                <span className="card back" />
                <span className="card back" />
                <span className="card back" />
              </span>
              <span className="deck-name">
                <strong>{d.name}</strong>
                <span className="muted small">
                  {d.mainCount} cards · {d.extraCount} Extra{d.premade ? '' : ' · yours'}
                </span>
                {illegal && <span className="error small">{d.problems[0]}</span>}
              </span>
              <Link to={`/decks/${d.id}`} className="small">{d.premade ? 'See cards' : 'Edit'}</Link>
            </label>
          );
        })}
    </div>
  );
}
