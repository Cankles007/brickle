# Brickle — architecture

Brickle is an original block-placement puzzle for phones: drag pieces from a tray of three onto an
8×8 grid, complete rows and columns to clear them, chain clears for combos. It has its own name,
art, sound and rules. It is a static web app: plain ES modules, no
framework, no bundler, no runtime dependencies, no requests to any other host.

## Layout

```
index.html, css/, fonts/     shell, styles, self-hosted fonts (SIL OFL, see fonts/OFL.txt)
js/main.js                   wires every module together; owns the game lifecycle and saving
js/core/                     rules engine: board, shapes, scoring, piece dealing, Game class
js/render/                   one canvas for board + tray + effects
js/input/                    pointer and keyboard dragging
js/audio/                    synthesised sound, haptics, generative music
js/ui/                       HUD, sheets (menu, results, trophies, backup, install), coach, toasts
js/meta/                     storage, settings, records, trophies, daily seed, backup codes
js/pwa/, sw.js, manifest.webmanifest, icons/     install and offline support
tools/                       dev server, precache build, site assembly, simulator (with its move
                             search in tools/ai/), icon rendering
tests/                       unit tests (node:test) plus Playwright browser suites
dev/                         harness pages for individual modules (never published)
```

## Rules in brief

- A placement scores one point per cell. Clearing `n` lines scores `10 × n² × combo`. The combo
  grows by one with each clearing placement, has no maximum, and ends after three placements
  without a clear. Emptying the board adds 300.
- Every dealt tray can be placed completely in some order. Difficulty follows the number of
  placements, not the score: unchanged for the first 40, then bigger and more awkward shapes over
  several hundred placements. The game ends when no tray piece fits.
- Dealing is deterministic for a seed and a sequence of actions; Daily uses a seed derived from
  the local date. `Game.serialize()` / `Game.deserialize()` round-trip exactly.

## Flow

`js/main.js` creates the modules and passes each action's events to all of them. The rules engine
has already applied a move by the time its events are returned, so nothing ever waits for an
animation: a placement commits in the same task as the pointer release.

For every move, in order: record a finished game, write the save, then let the renderer, audio,
HUD and trophies react. A failure in any of those cannot cost a move.

Launch goes straight to the board: the most recent unfinished game, otherwise a new Classic game.
The pause button opens the one menu.

A Classic game given up from the menu (New game) counts like a finished one: its score and stats
are recorded and its save removed, so starting over never loses a best score. At launch, a best
score that the trophy counters hold but the records lack is restored (older versions dropped the
score of a game ended from the menu).

## Saving

Every move is written synchronously to `localStorage` and mirrored to IndexedDB. On load the
newest valid copy wins and repairs the other. Values are versioned, checksummed and validated;
a copy that cannot be read is parked, never overwritten. A board nobody has played on is not
written, so it cannot replace a real game that slow storage has yet to deliver. When two copies of
a game disagree, the one played further is kept and the other set aside. A second window that
falls behind adopts the newer game instead of overwriting it. Records only ever go up.

A backup code (menu → Back up progress) carries everything to another device.

## Rendering and input

The canvas covers the whole game column; the HUD is DOM laid over it, and the renderer keeps the
board and tray inside the insets the UI reports. The best score (left) and the pause/menu button
(right) sit at the top of the screen with the score right under them. The board sits high, directly
under the score, and the tray pieces are centred in the space between the board and the bottom of
the screen; the whole of that space is the tray's touch area.

Tiles fill their whole grid cell. Touching squares never show the board between them: a corner is
rounded only where both of its sides face empty board, and touching squares of one colour are
drawn as one slab with a lip along its bottom edge and fine seams inside. Settled tiles and resting
tray pieces live in cached layers; each frame repaints only the regions that changed, and no frames are
requested while nothing moves. A drag shows a ghost only once the press is deliberate (moved, or
held briefly), and a release places the piece exactly where a valid ghost is showing.

## Offline and updates

`sw.js` precaches the complete app as one versioned set and only installs a version whose every
file matches the build's hashes, so old and new modules are never mixed. Each open page keeps the
version it loaded; a new version takes over at a moment when no game has been touched.

## Commands

```
npm start        dev server on http://127.0.0.1:4300/
npm test         unit tests
npm run site     rebuild the precache list, run tests, assemble and verify the public site in _site/
node tools/simulate.mjs --games 300 --policy bot     difficulty and fairness numbers
```

Publish the contents of `_site/` only. The service worker is off on localhost unless the URL has
`?sw=1`.
