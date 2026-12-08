// A rematch at the end of a duel (docs/ux-niceties.md): the same players, decks and banlist. Asking and accepting are
// the same button; the rematch starts once both have pressed it, and both boards move to it. Either player may change
// their deck first, on the rematch's pre-duel page. In a best of three still going (docs/matches.md) it is the next
// game instead, and that page is where players Side Deck; once the match is over, it is a new match.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DuelSummary } from '@yugioh/shared';
import { useEffect } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, errorText } from '../api.ts';
import { matchText } from '../DuelCard.tsx';

export function Rematch({ duelId }: { duelId: string }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // Both kept up to date by the player's duel feed.
  const duel = useQuery({ queryKey: ['duel', duelId], queryFn: () => api<DuelSummary>(`/duels/${duelId}`) });
  const rematchId = duel.data?.rematch ?? null;
  const rematch = useQuery({ queryKey: ['duel', rematchId], queryFn: () => api<DuelSummary>(`/duels/${rematchId}`), enabled: rematchId !== null });
  const ask = useMutation({
    mutationFn: (ready: boolean) => api<DuelSummary>(`/duels/${duelId}/rematch`, { method: 'POST', body: JSON.stringify({ ready }) }),
    onSuccess: (next, ready) => {
      queryClient.setQueryData(['duel', next.id], next);
      queryClient.setQueryData<DuelSummary>(['duel', duelId], (d) => d && { ...d, rematch: next.id });
      void queryClient.invalidateQueries({ queryKey: ['duels'] });
      if (!ready) void navigate(`/duel/${next.id}`);
    },
  });

  const next = rematch.data;
  useEffect(() => {
    if (next?.status === 'active') void navigate(`/duel/${next.id}`);
  }, [next?.status, next?.id, navigate]);

  if (!duel.data || duel.data.yourSeat === null) return null;
  const mine = duel.data.yourSeat;
  const opponent = duel.data.players[mine === 0 ? 1 : 0]?.name ?? 'Your opponent';
  const youReady = next?.players[mine]?.ready ?? false;
  const theyReady = next?.players[mine === 0 ? 1 : 0]?.ready ?? false;
  const match = duel.data.match;
  const nextGame = match !== null && match.winner === null ? match.game + 1 : null;
  const what = nextGame !== null ? `game ${nextGame}` : match ? 'a new match' : 'a rematch';
  return (
    <span className="rematch">
      {match && <span>{matchText(match, duel.data.players, mine)}</span>}
      {next && !youReady && theyReady && <span>{opponent} is ready for {what}.</span>}
      {youReady ? (
        <span className="muted">Waiting for {opponent}…</span>
      ) : (
        <button className="primary" onClick={() => ask.mutate(true)} disabled={ask.isPending}>
          {nextGame !== null ? `Play game ${nextGame}` : theyReady ? `Accept ${what}` : match ? 'New match' : 'Rematch'}
        </button>
      )}
      {next && (
        <Link className="small" to={`/duel/${next.id}`}>
          {nextGame !== null ? 'Side Deck first' : 'Change your deck first'}
        </Link>
      )}
      {!next && nextGame !== null && (
        <button className="link small" onClick={() => ask.mutate(false)} disabled={ask.isPending}>
          Side Deck first
        </button>
      )}
      {ask.isError && <span className="error small">{errorText(ask.error)}</span>}
    </span>
  );
}
