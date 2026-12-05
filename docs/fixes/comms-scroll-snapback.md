# COMMS scroll snap-back while the crew works

Branch `fix/comms-scroll-snapback`, from tag `v0.15.5`.

## Report

The Commander, 2026-12-05: "I can't scroll down to the bottom of your chat. It's flickering up. Whenever I try to scroll
down to see the bottom of your message, it automatically scrolls up periodically."

## Reproduction

Live, headless, against the dev seed (real sidecar + frontend + mock provider, scratch workspace; not the installed app):

1. `SKYNET_PORT=8931 SKYNET_MOCK_FIRST_MS=1500 SKYNET_MOCK_DONE_MS=1500 SKYNET_MOCK_REPLY="<30 long paragraphs>" node dev/seed-mock-comms.js`
   (NODE_PATH pointed at an existing node_modules; the worktree has none).
2. A temporary page probe (not committed) set `overflow-anchor: none` on `#chat-log` (WebKit has no scroll anchoring;
   the station's test browser is Chromium), traced every `scrollTop` write with its stack, every scroll event, and every
   transcript mutation, then:
   - sent one message, so the lead's long final reply (about 3,000 px, far taller than the view) landed;
   - filed three real worker threads under the conversation (`Workstreams.adopt`), with the ledger snapshot saying they
     run, and emitted real `agent.tool_call` events every 2.3 s whose step text alternates short / long (a long step wraps
     to a second line), followed by `Delegated.repaint()` as the overseer poll does;
   - played a reader: from the top of the reply, a wheel event and a 90 px step, a 1.5 s pause (longer than the 1.2 s
     gesture window), to the bottom; then 20 s at the bottom.
3. A plain long reply with no crew (same reader, run live and after it ended) produced no upward movement at all.

Result before the fix (recorded baseline): with no gesture and no `scrollTop` write, the text on screen slid down 89 px
four times and up 46 px and 57 px, and a card collapse dropped the view by 377 px. Each followed a `.dg-line`
`innerHTML` rebuild by `Delegated.repaint`, one every few seconds. The reader scrolled back down; the next redraw pulled
them up again.

## Root cause

`frontend/app/delegated.js` `repaint()` (v0.15.5 lines 457-488) redraws the lead's DELEGATED card inside the transcript
on every worker step (`card.innerHTML = html`, line 475; the overseer poll and a 1 s clock re-run it while any worker is
live, lines 495-503). Each step rewrites the worker's "doing" line, and a long one wraps, so the card grows and shrinks
every few seconds. The card files right under the lead's reply (`anchorFor`, lines 442-448), so it is usually the
transcript's last row, directly under the long final message.

That redraw never went through STEADY VIEW (`frontend/app/steadyview.js`), the resolver that keeps a self-made
transcript change from moving the reader. Under a reader at the bottom, a shrink of the last row leaves nothing to
scroll to, so the browser clamps `scrollTop` and every row on screen slides down: the view "scrolls up". When the card
sits above the reader, any height change slides the text they are reading, because WebKit has no scroll anchoring
(Chromium hides that case, which is why Chromium-only checks never caught it). The chat scroll handler's follow
(`chat.js` 1437-1443) cannot undo a shrink: there is no transcript under the last line.

## Fix

- `frontend/app/steadyview.js`: new `reshape(node, apply)` for a live row that is redrawn in place and cannot wait. It
  applies the redraw now, holds the first row on screen where it was, and holds as bottom room on the transcript's last
  row only the part of a shrink that the room under the view cannot take (the existing HELD ROOM mechanism: later rows
  absorb it, and it goes when the run compacts or the next turn starts). A growth gives held room back first, so
  alternating steps never pile up a blank strip. The margin is written once per step: reading a margin back resolves its
  used value (a layout), which clamped the view for an instant in an earlier draft.
- `frontend/app/chat.js`: `reshapeRow(node, apply)` routes a redraw through `steady.reshape`; a follower at the bottom
  stays on the newest line when the row grows. Exported on `Chat`.
- `frontend/app/delegated.js`: `repaint()` redraws a card already in the transcript (move under the reply, html,
  answers, inspectors, clocks) inside `Chat.reshapeRow`. A brand-new card is appended as before.

Result after the fix, same probe: with the reader at the bottom the card alternated 469 / 391 px eight times while
`scrollTop` stayed at 3693.9, `scrollHeight` at 4114 and the gap at 0, with no upward scroll event. The only write left
is the intended follow when the card grew under a follower (down 77 px). While reading mid-reply the card's changes were
absorbed by the room under the view and nothing moved.

## Tests

Regression test: `test/comms-crew-card-scroll.test.js` (a scroll box that clamps on every layout read and anchors
nothing, as WebKit; the real SteadyView).
