/* node test/perf-style-recalc-motion.test.js — MOTION REST stops flushing style every second while the window rests
   (perf/style-recalc, 2026-12-06).

   stationui.js motionSweep runs on a 1 s clock and, while the window is visible but unfocused and untouched, called
   document.getAnimations() on every tick — a call that flushes pending style before it answers. It now scans once on
   entering rest and then at most every REST_RESCAN_MS; waking stays immediate. The REAL motionAtRest / motionWake /
   motionSweep are sliced from stationui.js and run against a fake document + clock that count getAnimations() calls. */
'use strict';
const A = require('./_assert.js');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../frontend/app/stationui.js'), 'utf8');
const grab = h => { const b = A.fnBody(src, h); A.ok(b.length > 0 && b.length < 3000, h + ' slices (' + b.length + ' chars)'); return b; };
const code = [grab('function motionAtRest()'), grab('function motionWake()'), grab('function motionSweep()')].join('\n');
const restConst = /const REST_RESCAN_MS = (\d+);/.exec(src);

let t = 0, scans = 0, focused = false;
const anim = () => { const a = { playState: 'running', effect: { target: { isConnected: true }, getTiming: () => ({ iterations: Infinity }) } };
  a.pause = () => { a.playState = 'paused'; }; a.play = () => { a.playState = 'running'; }; return a; };
const anims = [anim(), anim()];
const document = { hidden: false, hasFocus: () => focused, getAnimations: () => { scans++; return anims; } };
const performance = { now: () => t };
// eslint-disable-next-line no-new-func
const api = new Function('document', 'performance', `
  const REST_RESCAN_MS = ${restConst ? restConst[1] : 0};
  let lastRestScan = -Infinity, motionEngagedUntil = 0;
  const restingAnims = new Set();
  ${code}
  return { motionSweep, resting: () => restingAnims.size };`)(document, performance);

/* at rest for 10 s, one sweep a second */
t = 5000;
for (let i = 0; i < 10; i++) { api.motionSweep(); t += 1000; }
A.ok(scans <= 2, 'at rest for 10 s the sweep scans the page at most twice, not every second (' + scans + ' getAnimations calls)');
A.eq(api.resting(), 2, 'and the decorative loops are held still, as before');

/* focus wakes them at once */
focused = true; api.motionSweep();
A.ok(anims.every(a => a.playState === 'running'), 'focus resumes every held loop immediately');

/* re-entering rest scans again at once */
focused = false; const before = scans; api.motionSweep();
A.eq(scans - before, 1, 're-entering rest scans straight away (a loop started meanwhile is caught)');

A.report('perf-style-recalc-motion');
