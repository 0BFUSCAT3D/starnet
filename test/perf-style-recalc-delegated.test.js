/* node test/perf-style-recalc-delegated.test.js — a delegated-work card that did not change is not re-measured every second
   (perf/style-recalc, 2026-12-06).

   The 2026-12-06 WebContent sample (perf/raw/webcontent-2026-12-06b.txt): Element.getClientRects() -> updateLayout ->
   resolveStyle under ~74% of main-thread samples, from JS timers AND event listeners, through one small helper two frames up.
   Delegated.repaint runs on a 1 s ticker while ANY worker is live (and on permission/run events), repaints EVERY batch card in
   the conversation, and sent each existing card through Chat.reshapeRow -> SteadyView.reshape: several forced synchronous
   style + layout flushes per card (anchorRow walks the log calling getClientRects; a provisional margin write; a read; a
   write; remeasure). A finished batch never changes, so a conversation with N past dispatches paid ~3N forced flushes a second.

   GENUINE (executed): the REAL repaint / cardWillChange / answerOf are sliced from delegated.js and run against fakes that count
   Chat.reshapeRow calls:
   1. a card whose repaint would write nothing: no reshape, across 10 ticks;
   2. every change settle() can make still goes through reshape (the 2026-12-05 held-view fix): new html, a moved clock,
      an answer that arrived, an inspector to fill, a card that must move under its anchor;
   3. the change is still applied. */
'use strict';
const A = require('./_assert.js');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../frontend/app/delegated.js'), 'utf8');
const grab = h => { const b = A.fnBody(src, h); A.ok(b.length > 0 && b.length < 8000, h + ' slices (' + b.length + ' chars)'); return b; };
const code = [grab('function repaint()'), grab('function cardWillChange('), grab('function answerOf(')].join('\n');

function world() {
  const S = { reshapes: 0, html: 'L1-v1', clock: ' · 3m', answer: '', anchorMoved: false, inspectorAsk: false, innerHTMLWrites: 0 };
  const clockNode = { dataset: { dgClock: 'w1' }, _t: ' · 3m', get textContent() { return this._t; }, set textContent(v) { this._t = v; } };
  const answerEl = { dataset: { dgAnswer: 'w1' }, __proseSource: '', __dgScope: 'delegated:w1::agent:', textContent: '' };
  const inspectHost = { dataset: { dgInspect: 'w1', dgPrompt: 'p1' }, childNodes: [] };
  const card = {
    dataset: { dgBatch: 'L1', dgParent: 'home', dgHtml: 'L1-v1' },
    set innerHTML(v) { S.innerHTMLWrites++; },
    querySelectorAll: sel => sel === '[data-dg-clock]' ? [clockNode] : sel === '[data-dg-answer]' ? [answerEl] : sel === '[data-dg-inspect]' ? [inspectHost] : [],
    contains: () => false,
  };
  const anchor = { nextElementSibling: card, after: () => {} };
  const otherAnchor = { nextElementSibling: null, after: () => { S.moved = true; } };
  const log = { querySelectorAll: sel => (sel === ':scope > .dg-line' ? [card] : []) };
  const env = {
    $log: () => log,
    Workstreams: { activeId: () => 'home', get: () => ({ agentId: 'agent', projectRoot: '' }) },
    batches: () => [{ lead: 'L1', at: 1000, rows: [{ ws: { id: 'w1' }, worker: { status: 'done' } }] }],
    lineHtml: () => S.html,
    anchorFor: () => (S.anchorMoved ? otherAnchor : anchor),
    stateOf: () => ({ cls: 'done', t: S.clock.replace(' · ', '') }),
    hydrate: () => {}, hydrateInspectors: () => {},
    receipts: new Map(), seen: new Set(), loadReceipt: () => {}, workerRunOf: () => '',
    findRow: () => ({ lead: 'L1' }), askOf: () => (S.inspectorAsk ? { promptId: 'p1', tool: 'fs.write' } : null),
    keyOf: () => '', linkSavedFiles: () => {},
    Chat: { reshapeRow: (node, apply) => { S.reshapes++; apply(); }, renderProse: () => {}, appendConsentDetails: () => {} },
    document: { activeElement: null, createElement: () => ({}) },
  };
  // eslint-disable-next-line no-new-func
  const api = new Function('env', `
    const { $log, Workstreams, batches, lineHtml, anchorFor, stateOf, hydrate, hydrateInspectors, receipts, seen, loadReceipt,
            workerRunOf, findRow, askOf, keyOf, linkSavedFiles, Chat, document } = env;
    let ticker = 0, tickGen = 0;
    const Channels = undefined, CrewClock = undefined;
    ${code}
    return { repaint };`)(env);
  return { S, api, env, answerEl, clockNode };
}

/* 1. nothing changed: 10 ticks, zero reshapes */
{
  const w = world();
  for (let i = 0; i < 10; i++) w.api.repaint();
  A.eq(w.S.reshapes, 0, 'a card whose repaint writes nothing is never re-measured (10 ticks, ' + w.S.reshapes + ' reshapes; was 10)');
  A.eq(w.S.innerHTMLWrites, 0, '…and its html is not rewritten');
}

/* 2/3. every change settle() can make still goes through reshape, and is applied */
{
  const w = world(); w.S.html = 'L1-v2'; w.api.repaint();
  A.eq(w.S.reshapes, 1, 'new html: reshaped (the held view still holds)');
  A.eq(w.S.innerHTMLWrites, 1, '…and the new html is painted');
  w.api.repaint();
  A.eq(w.S.reshapes, 1, '…and the next unchanged tick is quiet again');
}
{
  const w = world(); w.S.clock = ' · 4m'; w.api.repaint();
  A.eq(w.S.reshapes, 1, 'a moved clock: reshaped (a longer clock can wrap the line)');
  A.eq(w.clockNode.textContent, ' · 4m', '…and the clock shows the new time');
}
{
  const w = world();
  w.env.receipts.set('w1', { status: 'ok', runId: '', data: { answer: 'Done: 3 files', agentId: 'agent', projectRoot: '' } });
  w.api.repaint();
  A.eq(w.S.reshapes, 1, 'an answer that just arrived: reshaped');
}
{
  const w = world(); w.S.inspectorAsk = true; w.api.repaint();
  A.eq(w.S.reshapes, 1, 'an inspector that now has an ask to show: reshaped');
}
{
  const w = world(); w.S.anchorMoved = true; w.api.repaint();
  A.eq(w.S.reshapes, 1, 'a card that must settle under its lead\'s reply: reshaped');
  A.ok(w.S.moved, '…and it is moved');
}

A.report('perf-style-recalc-delegated');
