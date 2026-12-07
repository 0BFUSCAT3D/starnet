/* node test/perf-style-recalc-chat.test.js — COMMS elapsed clock + presence card stop re-dirtying style (perf/style-recalc, 2026-12-06).

   Measured: the live WebContent process sat at 48-101% CPU, almost all WebCore style recalc. The COMMS elapsed clock
   ticked every 250 ms for the life of every run, and each tick ran renderPresence, which re-set the verb's
   textContent and re-ran classList.add/remove on the tool line whether or not anything had changed — four DOM
   mutations a second for nothing. Now: one wake per displayed second (aimed just past the next whole second, so the
   digits still roll on time), no paint while the page is hidden, and every presence write is compare-first.

   chat.js is browser-flow, so the REAL functions are sliced out with A.fnBody and run against a fake DOM that counts
   every write (test/_domcount.js) and a manual clock. */
'use strict';
const A = require('./_assert.js');
const fs = require('fs');
const path = require('path');
const { makeCounter, fakeEl, fakeClock } = require('./_domcount.js');

const src = fs.readFileSync(path.join(__dirname, '../frontend/app/chat.js'), 'utf8');
const heads = ['function fmtElapsed(', 'function renderElapsed(', 'function renderPresence(', 'function setClass(',
  'function ensureElapsedTimer(', 'function elapsedDelay(', 'function armElapsedVisibility(', 'function stopElapsedTimer('];
const parts = heads.map(h => {
  const b = A.fnBody(src, h);
  A.ok(b.length < 4000, h + ' slices to its own body (' + b.length + ' chars)');
  return b;
}).filter(Boolean).join('\n');

function build(env) {
  // eslint-disable-next-line no-new-func
  const f = new Function('env', `
    const { el, Channels, isBusy, presenceCard, runPendingOf, presenceVerb, shortName, waitNoteText, presenceWaitNote,
            paintToolLine, glance, actionPhrase, setTimeout, setInterval, clearTimeout, clearInterval, Date, document } = env;
    let log = env.log, activeWs = env.activeWs, presenceCurTool = env.tool || null, elapsedTimer = 0, elapsedVisArmed = false;
    ${parts}
    return { renderElapsed, renderPresence, ensureElapsedTimer, stopElapsedTimer };
  `);
  return f(env);
}

function world(o) {
  const counter = makeCounter(), clock = fakeClock(10000);
  const runStart = clock.t - (o.elapsedAtStart || 300);
  const num = fakeEl(counter, { name: 'ce-num', text: '0s' });
  const ce = fakeEl(counter, { name: 'chat-elapsed', text: '0s', kids: { '.ce-num': num } });
  const verb = fakeEl(counter, { name: 'cp-verb', text: 'WORKING' });
  const tool = fakeEl(counter, { name: 'cp-tool', text: 'fs.read', className: 'cp-tool has' });
  const time = fakeEl(counter, { name: 'cp-time', text: '0s' });
  const card = fakeEl(counter, { name: 'card', kids: { '.cp-verb': verb, '.cp-tool': tool, '.cp-time': time } });
  const doc = { hidden: false, listeners: {}, addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); } };
  const pend = o.paused ? { tool: 'fs.write' } : null;
  const env = {
    el: id => (id === 'chat-elapsed' ? ce : null), log: {}, activeWs: { id: 'ws1' },
    Channels: { startedAtOf: () => runStart, elapsedOf: (_, now) => now - runStart },
    isBusy: () => true, presenceCard: () => card, runPendingOf: () => pend, presenceVerb: () => (o.paused ? 'AWAITING APPROVAL' : 'WORKING'),
    shortName: s => s, waitNoteText: () => '', presenceWaitNote: () => null, paintToolLine: (n, t) => { n.textContent = t; },
    glance: s => s, actionPhrase: () => 'change notes.md', tool: o.paused ? null : 'fs.read',
    setTimeout: clock.setTimeout, setInterval: clock.setInterval, clearTimeout: clock.clearTimeout, clearInterval: clock.clearInterval,
    Date: { now: () => clock.t }, document: doc,
  };
  return { api: build(env), counter, clock, num, verb, tool, time, card, doc };
}

/* 1. an unchanged presence card costs ZERO DOM writes (working and paused) */
for (const paused of [false, true]) {
  const w = world({ paused });
  w.api.renderPresence();                       // settle to the current truth
  w.counter.writes = 0; w.counter.log = [];
  w.api.renderPresence(); w.api.renderPresence();
  A.eq(w.counter.writes, 0, (paused ? 'paused' : 'working') + ' presence card: no DOM write when nothing changed (got ' + w.counter.log.join(' ') + ')');
}

/* 2. one wake per displayed second, and the digits still roll on time */
{
  const w = world({ elapsedAtStart: 300 });
  w.api.ensureElapsedTimer();
  w.clock.wakes = 0;
  w.clock.advance(10000);
  A.ok(w.clock.wakes <= 11, 'elapsed clock wakes at most once per displayed second (' + w.clock.wakes + ' wakes in 10 s)');
  A.ok(w.clock.minDelay >= 600, 'no sub-second polling interval is armed (shortest delay ' + w.clock.minDelay + ' ms)');
  // run is now 10.3 s old; the 10 s digit must already be showing
  A.eq(w.num.textContent, '10s', 'the header digits are on time after 10 s');
  // land exactly 30 ms past the 11 s boundary: the aligned wake has already painted it
  w.clock.advance(730);
  A.eq(w.num.textContent, '11s', 'a second boundary paints within ~20 ms, not up to a full tick late');
  w.api.stopElapsedTimer();
}

/* 3. a hidden page paints nothing; returning to it repaints at once */
{
  const w = world({ elapsedAtStart: 300 });
  w.api.ensureElapsedTimer();
  w.doc.hidden = true;
  w.counter.writes = 0; w.counter.log = [];
  w.clock.advance(5000);
  A.eq(w.counter.writes, 0, 'hidden page: the elapsed clock writes nothing (got ' + w.counter.log.join(' ') + ')');
  w.doc.hidden = false;
  (w.doc.listeners.visibilitychange || []).forEach(fn => fn());
  A.eq(w.num.textContent, '5s', 'on return the clock snaps straight to the true elapsed');
  w.api.stopElapsedTimer();
}

A.report('perf-style-recalc-chat');
