'use strict';
/* node test/perf-style-recalc-dockglow.test.js — the BUILD-dock glow poll stops forcing a layout twice a second (perf/style-recalc, 2026-12-06).

   The 2026-12-06 WebContent sample (perf/raw/webcontent-2026-12-06b.txt): 59% of all samples sit inside JS timer callbacks,
   and the biggest single entry under them is Element.getClientRects() -> Document::updateLayout -> resolveStyle (1592 of
   7825 samples). DockGlow polls every 500 ms for the app's lifetime and every tick ran getClientRects() on the BUILD toggle
   (inGame) and on #bb-build (dockOpen) — a forced synchronous style + layout, twice a second, hidden or not, glow or not.
   GENUINE (executed): the real dockglow.js ticks over a fake page that COUNTS getClientRects() calls:
   1. steady state (gaps open but all seen, nothing glowing): zero layout probes;
   2. a hidden page: zero probes;
   3. a NEW gap still lights BUILD, the glow still follows into the open dock and closing it still marks the gap seen. */
const A = require('./_assert.js');
const path = require('path');

const store = {};
global.localStorage = { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };
let probes = 0;
const mkEl = name => {
  const cls = new Set();
  return { name, laidOut: true, getClientRects() { probes++; return this.laidOut ? [{}] : []; }, classList: { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) } };
};
const toggle = mkEl('BUILD toggle'), item = mkEl('BUILD MODE item');
item.laidOut = false;
global.document = { hidden: false, querySelector: sel => sel === '#bb-build' ? item : (/data-group="build"/.test(sel) ? toggle : null) };
let gaps = [], now = 10000;
global.StationQuestStore = { quests: () => gaps.slice() };
global.Tutorial = { isCoaching: () => false };
global.Build = { isOpen: () => false };
Date.now = () => now;
const glowing = () => toggle.classList.contains('dock-glow') ? 'toggle' : item.classList.contains('dock-glow') ? 'item' : 'none';
delete require.cache[path.resolve(__dirname, '../frontend/app/dockglow.js')];
const DG = require('../frontend/app/dockglow.js').DockGlow;

/* first tick stamps SINCE (in-game), as before */
gaps = [{ id: 'sq:old', status: 'open', firstSeenAt: 5000 }];   // predates SINCE: counts as seen
DG.tick();
A.eq(glowing(), 'none', 'a gap from before the rule never lights BUILD');

/* 1. steady state: a station whose open gaps are all seen — 20 ticks (10 s of polling) */
probes = 0;
for (let i = 0; i < 20; i++) DG.tick();
A.eq(probes, 0, 'steady state (every open gap seen, no glow): 10 s of polling forces no layout (was 2 getClientRects per tick)');

/* 2. a hidden page does nothing at all, even with an unseen gap waiting */
now = 20000;
gaps.push({ id: 'sq:new', status: 'open', firstSeenAt: 15000 });
global.document.hidden = true; probes = 0;
for (let i = 0; i < 10; i++) DG.tick();
A.eq(probes, 0, 'a hidden page probes nothing');
A.eq(glowing(), 'none', '…and paints nothing');
global.document.hidden = false;

/* 3. behaviour unchanged where it matters */
DG.tick();
A.eq(glowing(), 'toggle', 'a new gap still lights the BUILD toggle on the next visible tick');
A.ok(probes > 0, 'while a glow can show, the real layout probes still run');
item.laidOut = true; DG.tick();
A.eq(glowing(), 'item', 'the glow still follows into the open dock');
item.laidOut = false; DG.tick();
A.eq(glowing(), 'none', 'closing the dock still marks the gap seen');
probes = 0;
for (let i = 0; i < 20; i++) DG.tick();
A.eq(probes, 0, 'and once seen, polling goes quiet again (no layout reads)');

A.report('perf-style-recalc-dockglow');
