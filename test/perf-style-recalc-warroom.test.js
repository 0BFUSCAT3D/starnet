/* node test/perf-style-recalc-warroom.test.js — the war-room lamp tick stops running 3x a second forever (perf/style-recalc, 2026-12-06).

   warroom.js armed setInterval(tick, 300) at boot for the app's lifetime, hidden or not: a querySelectorAll over the
   crew list, a per-row querySelector and a read of the hero status 3.3 times a second, always. A status lamp needs one
   look a second while someone can see it. The REAL warroom.js is loaded in a vm with a fake document and clock:
   1. with PollGate present the tick is handed to PollGate.every at >= 1 s (its away floor + wake beat come with it);
   2. without PollGate, the fallback runs at most once a second and not at all while the page is hidden;
   3. an unchanged crew costs zero DOM writes per tick; a run starting still lights its dot. */
'use strict';
const A = require('./_assert.js');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { makeCounter, fakeEl, fakeClock } = require('./_domcount.js');

const code = fs.readFileSync(path.join(__dirname, '../frontend/app/warroom.js'), 'utf8');

function boot(withPollGate) {
  const c = makeCounter(), clock = fakeClock(0);
  let scans = 0;
  const running = new Set();
  const dots = ['dean', 'harry'].map(id => fakeEl(c, { name: 'dot-' + id, className: 'dot on wr-idle' }));
  const rowsList = ['dean', 'harry'].map((id, i) => fakeEl(c, { name: 'row-' + id, dataset: { agentId: id }, kids: { '.dot': dots[i] } }));
  const camMode = fakeEl(c, { name: 'cam-mode', style: { display: 'none' } });
  const hud = fakeEl(c, { name: 'hud', kids: { '.cam-cine': {}, '.cam-mode': camMode } });
  const status = fakeEl(c, { name: 'chat-status', text: 'working' });
  const doc = {
    readyState: 'complete', hidden: false,
    querySelector: s => (s === '#stage-wrap .cam-hud' ? hud : s === '#stage-wrap .cam-mode' ? camMode : s === '#wr-cine-hint' ? {} : s === '#chat-status' ? status : null),
    querySelectorAll: s => { if (s === '#crew .crew-row') { scans++; return rowsList; } return []; },
    addEventListener: () => {}, createElement: () => fakeEl(c, {}), body: { appendChild: () => {} },
  };
  const every = [];
  const sandbox = {
    document: doc, window: { addEventListener: () => {} },
    setInterval: clock.setInterval, setTimeout: clock.setTimeout, clearInterval: clock.clearInterval,
    StationUI: { isAgentRunning: id => running.has(id) },
    Channels: { pendingIds: () => [], pendingOf: () => null },
  };
  if (withPollGate) sandbox.PollGate = { every: (fn, opts) => { every.push({ fn, opts }); return { stop() {} }; } };
  vm.runInNewContext(code, sandbox, { filename: 'warroom.js' });
  return { c, clock, doc, dots, running, every, scans: () => scans };
}

/* 1. through PollGate, at one look a second */
{
  const w = boot(true);
  A.eq(w.every.length, 1, 'the lamp tick is handed to PollGate.every');
  A.ok(w.every[0] && w.every[0].opts.ms >= 1000, 'at one look a second or slower (ms ' + (w.every[0] && w.every[0].opts.ms) + ')');
  A.eq(w.clock.timers.size, 0, 'and no raw setInterval of its own is left running');
}

/* 2. fallback: <= 1/s, nothing while hidden */
{
  const w = boot(false);
  const s0 = w.scans();
  w.clock.advance(10000);
  A.ok(w.scans() - s0 <= 10, 'without PollGate the tick runs at most once a second (' + (w.scans() - s0) + ' scans in 10 s)');
  w.doc.hidden = true;
  const s1 = w.scans();
  w.clock.advance(10000);
  A.eq(w.scans() - s1, 0, 'a hidden page is not scanned at all');
  w.doc.hidden = false;

  /* 3. unchanged crew: zero writes; a run starting still lights the dot */
  w.c.writes = 0; w.c.log = [];
  w.clock.advance(5000);
  A.eq(w.c.writes, 0, 'an unchanged crew costs zero DOM writes per tick (got ' + w.c.log.join(' ') + ')');
  w.running.add('dean');
  w.clock.advance(1000);
  A.eq(w.dots[0].className, 'dot on wr-work', 'a run starting lights its own dot within a second');
  A.eq(w.dots[1].className, 'dot on wr-idle', 'and only its own');
}

A.report('perf-style-recalc-warroom');
