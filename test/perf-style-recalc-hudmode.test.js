/* node test/perf-style-recalc-hudmode.test.js — the HUD's 1 s re-render touches only what moved (perf/style-recalc, 2026-12-06).

   hudmode.js re-renders every second (S.tickT) for the clocks. patchCard and renderWidget re-wrote every card's
   data-state, colour, hidden/disabled flags, aria-label and title on every tick whether or not anything changed —
   attribute writes the engine treats as reasons to re-run style on those nodes. The REAL patchCard / renderWidget /
   widgetTiles / fmtClock and the file's own write helpers are sliced from hudmode.js and run against a fake DOM that
   counts writes (test/_domcount.js):
   1. an unchanged card costs zero writes;
   2. a widget tick that only moves the run clock writes ONLY the clock digits and the row's spoken label;
   3. an unchanged widget tick costs zero writes;
   4. the 1 s tick skips a hidden page. */
'use strict';
const A = require('./_assert.js');
const fs = require('fs');
const path = require('path');
const { makeCounter, fakeEl } = require('./_domcount.js');

const src = fs.readFileSync(path.join(__dirname, '../frontend/app/hudmode.js'), 'utf8');
const hStart = src.indexOf('const setText = '), hEnd = src.indexOf('function roster()');
A.ok(hStart > 0 && hEnd > hStart && hEnd - hStart < 3000, 'the write helpers sit together before roster()');
const helpers = src.slice(hStart, hEnd);
const grab = h => { const b = A.fnBody(src, h); A.ok(b.length > 0 && b.length < 6000, h + ' slices (' + b.length + ' chars)'); return b; };
const code = [helpers, grab('function patchCard('), grab('function widgetTiles('), grab('function fmtClock('), grab('function renderWidget(')].join('\n');

function build(env) {
  // eslint-disable-next-line no-new-func
  return new Function('env', `
    const { S, now, roster, onLineId, follow, fitWidget, noResultWords } = env;
    const arr = v => (Array.isArray(v) ? v : []);
    const el = (tag, cls) => env.make(cls);
    const ROW_MAX = 3;
    ${code}
    return { patchCard, renderWidget };`)(env);
}

/* ---- 1. patchCard ---- */
{
  const c = makeCounter();
  const mk = name => fakeEl(c, { name });
  const card = { node: mk('card'), agent: mk('agent'), status: mk('status'), task: mk('task'), result: mk('result'), tools: mk('tools'),
    outputs: mk('outputs'), directions: mk('directions'), controls: mk('controls'), input: mk('input'), send: mk('send'), stop: mk('stop'), pending: false };
  const api = build({ S: {}, now: () => 0, roster: () => [], onLineId: () => '', follow: () => {}, fitWidget: () => {}, noResultWords: () => '', make: mk });
  const it = { state: 'live', name: 'DEAN', color: '#ffb23e', status: 'Working', time: '2m', task: 'Fix the timers', result: 'x', tools: ['fs.read'],
    outputs: [], directions: [], canSteer: true, canStop: true };
  api.patchCard(card, it);
  c.writes = 0; c.log = [];
  api.patchCard(card, Object.assign({}, it)); api.patchCard(card, Object.assign({}, it));
  A.eq(c.writes, 0, 'an unchanged card: zero writes over two ticks (got ' + c.log.join(' ') + ')');
  api.patchCard(card, Object.assign({}, it, { time: '3m' }));
  A.ok(c.log.length > 0 && c.log.every(x => /^status:text$|^card:attr aria-label$/.test(x)), 'a tick that moves the time writes only the status line and the spoken label (' + c.log.join(' ') + ')');
}

/* ---- 2/3. renderWidget ---- */
{
  const c = makeCounter();
  const made = [];
  const make = cls => {
    const n = fakeEl(c, { name: cls || 'node', className: cls });
    n.append = () => {}; n.type = ''; n.remove = () => {};
    made.push(n); return n;
  };
  const rows = fakeEl(c, { name: 'rows' });
  let first = null;
  Object.defineProperty(rows, 'firstChild', { get: () => first });
  rows.insertBefore = (node) => { if (!first) first = node; node.nextSibling = null; };
  const more = fakeEl(c, { name: 'more', hidden: true });
  let t = 100000;
  const S = { view: 'widget', widget: { map: new Map(), rows, more }, lastItems: [
    { agentId: 'dean', name: 'DEAN', color: '#ffb23e', state: 'live', sortAt: 40000, status: 'Fixing timers' }], feed: { snapOk: true }, followPinned: '' };
  const api = build({ S, now: () => t, roster: () => [], onLineId: () => '', follow: () => {}, fitWidget: () => {}, noResultWords: () => '', make });
  api.renderWidget();
  c.writes = 0; c.log = [];
  t += 400; api.renderWidget();             // same displayed second (1:00.4)
  A.eq(c.writes, 0, 'a widget tick inside the same displayed second: zero writes (got ' + c.log.join(' ') + ')');
  c.writes = 0; c.log = [];
  t += 1000; api.renderWidget();            // the run clock moves 1:00 -> 1:01
  A.ok(c.log.length > 0 && c.log.every(x => /^hud-wclock:text$|^hud-wrow:attr aria-label$/.test(x)),
    'a tick that moves the run clock writes only the clock and the row\'s spoken label (' + c.log.join(' ') + ')');
}

/* ---- 4. the 1 s tick rests on a hidden page ---- */
A.ok(/S\.tickT = root\.setInterval\(\(\) => \{ if \(!doc\.hidden\) render\(\); \}, 1000\)/.test(src), 'the 1 s render tick skips a hidden page');

A.report('perf-style-recalc-hudmode');
