# Best of three

A challenge can be a single duel or a **best of three** match (the challenge form's *Match* option). The rules follow
the Yu-Gi-Oh! TCG's match rules, which Edison play uses too.

## Rules

- A match is won by the first player to win two games. A drawn game counts for no one, and the match goes on.
- Rock-paper-scissors decides who goes first in game 1. In each later game the **loser of the game before** chooses to
  go first or second; after a draw, whoever chose in the drawn game chooses again.
- Between games, each player may **Side Deck**: swap cards between the Side Deck and the Main or Extra Deck, one for
  one, so each section keeps its size. Nothing else about the deck may change, in either kind of challenge. A game's
  deck starts as it was last game, so swapping back to the deck the match began with is a swap too.
- Surrendering loses the game, not the whole match.

## How it's built

- Each game is a duel of its own (`matches` row), so replays, sharing and card usage work per game. Card usage counts
  each game's own deck copy, so a card Sided in counts as used.
- `matches.series` is the ID of the match's first game, carried by every game of it (null for a single duel), and
  `matches.game` is the game's number. Games follow each other through `rematch_of`, as rematches do.
- The next game comes from the end-of-duel button: `POST /api/duels/:id/rematch` makes (or joins) it with each deck
  as it was. `{ "ready": false }` makes it without readying the asker, who goes to Side Deck first ("Side Deck first").
  Once a match is over, the same call starts a new match, with the decks as they were in its first game.
- `PUT /api/duels/:id/deck` refuses any change but a one-for-one swap in games after the first.
- The engine's `duelStarted` event takes an optional `chooser`: the duel starts at the `order` step with no
  rock-paper-scissors (`hands` null). The server sets it from the game before when it starts a later game.
- `DuelSummary.match` gives the game number, the games each seat had won once it ended, and the match's winner.
  Duel cards, the pre-duel page and the end-of-duel panel show it.
