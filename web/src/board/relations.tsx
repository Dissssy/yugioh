// Arrows between cards the engine ties together: each Equip Spell, or Continuous Trap tied to a monster, points at that
// monster. They show for the card under the pointer (or focused), and all at once while the player asks for them.
// While a response window is open, another arrow points from what is being responded to at what it did it to.
import type { PlayerSideView, Spot, Waiting } from '@yugioh/engine';
import { useEffect, useLayoutEffect, useState } from 'react';
import { Arrows, dropCentre, type Point } from './aim.tsx';
import { dropKey } from './Field.tsx';

/** A tie between two zones, by their drop keys: `from` the Spell/Trap, `to` the monster it is linked to. */
interface Tie {
  from: string;
  to: string;
}

/** Every Spell/Trap on either field that is linked to a monster. */
function tiesOf(players: readonly PlayerSideView[]): Tie[] {
  return players.flatMap((side, seat) =>
    side.spellTraps.flatMap((c, i) => (c?.linked ? [{ from: dropKey(seat as 0 | 1, 's', i), to: dropKey(c.linked.seat, 'm', c.linked.zone) }] : [])),
  );
}

/** Moves both ends of an arrow in toward each other, so it starts and stops at a card's edge rather than over its art. */
function trimmed(from: Point, to: Point, by: number) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  const cut = Math.min(by, length / 4) / (length || 1);
  return { from: { x: from.x + dx * cut, y: from.y + dy * cut }, to: { x: to.x - dx * cut, y: to.y - dy * cut } };
}

/**
 * The relationship arrows. `root` is where hovering and focus are watched; `all` shows every arrow. Only this component
 * re-renders as the pointer moves, so hovering never makes the board's animated cards measure their layout again.
 * Zones are measured where they are drawn, so the tilted table needs nothing extra. `layout` changes whenever the
 * zones may have moved (their size, the tilt).
 */
export function RelationArrows({ players, root, all, zone, layout }: { players: readonly PlayerSideView[]; root: HTMLElement | null; all: boolean; zone: number; layout: unknown }) {
  const [hovered, setHovered] = useState<string | null>(null);
  useEffect(() => {
    if (!root) return;
    const enter = (e: Event) => setHovered((e.target as Element).closest<HTMLElement>('[data-drop]')?.dataset.drop ?? null);
    const leave = () => setHovered(null);
    root.addEventListener('pointerover', enter);
    root.addEventListener('focusin', enter);
    root.addEventListener('pointerleave', leave);
    return () => {
      root.removeEventListener('pointerover', enter);
      root.removeEventListener('focusin', enter);
      root.removeEventListener('pointerleave', leave);
    };
  }, [root]);

  const ties = tiesOf(players);
  const shown = all ? ties : ties.filter((t) => t.from === hovered || t.to === hovered);
  const [arrows, setArrows] = useState<{ from: Point; to: Point }[]>([]);
  const key = JSON.stringify(shown);
  useLayoutEffect(() => {
    setArrows(
      shown.flatMap((t) => {
        const from = dropCentre(t.from);
        const to = dropCentre(t.to);
        return from && to ? [trimmed(from, to, zone * 0.3)] : [];
      }),
    );
    // `shown` is new each render; its contents are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, zone, layout]);

  return arrows.length > 0 ? <Arrows kind="link" arrows={arrows} /> : null;
}

/** The element a spot names on the board, if it is drawn. */
function elementOf(spot: Spot): HTMLElement | null {
  const selector =
    'card' in spot
      ? `[data-card-id="${spot.card}"]`
      : 'lp' in spot
        ? `[data-drop="lp:${spot.lp}"]`
        : `[data-drop="${dropKey(spot.seat, spot.row === 'monsters' ? 'm' : 's', spot.zone)}"]`;
  return document.querySelector<HTMLElement>(selector);
}

const centre = (r: DOMRect): Point => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });

/**
 * What a response window answers (`Waiting.about`): a ring around the card that did it (an activation, an attacker, a
 * Summoned monster) and an arrow from it to each thing it did it to (its targets, the attacked monster, the player hit).
 */
export function ReactionArrows({ about, zone, layout }: { about: NonNullable<Waiting['about']>; zone: number; layout: unknown }) {
  const [drawn, setDrawn] = useState<{ ring: DOMRect | null; arrows: { from: Point; to: Point }[] }>({ ring: null, arrows: [] });
  const key = JSON.stringify(about);
  useLayoutEffect(() => {
    const ring = elementOf(about.from)?.getBoundingClientRect() ?? null;
    const arrows = ring
      ? about.to.flatMap((spot) => {
          const to = elementOf(spot)?.getBoundingClientRect();
          return to ? [trimmed(centre(ring), centre(to), zone * 0.3)] : [];
        })
      : [];
    setDrawn({ ring, arrows });
    // `about` is new each update; its contents are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, zone, layout]);
  if (!drawn.ring) return null;
  const { left, top, width, height } = drawn.ring;
  return (
    <>
      <svg className="arrows react-ring" aria-hidden="true">
        <rect x={left - 4} y={top - 4} width={width + 8} height={height + 8} rx={10} />
      </svg>
      {drawn.arrows.length > 0 && <Arrows kind="react" arrows={drawn.arrows} />}
    </>
  );
}
