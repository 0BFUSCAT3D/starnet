// SFX idle suspend (perf/render-loop, 2026-12-04): the shared AudioContext is suspended once the last cue (plus the
// reverb tail) has rung out, resumed by the next cue, a cue landing while a suspend is still pending resumes too,
// and a webview that will not resume without a gesture turns idle suspend off for the session.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const util = fs.readFileSync(require.resolve('../frontend/js/util.js'), 'utf8');
const start = util.indexOf('const SFX = {');

// a fake clock: Date.now and setTimeout/clearTimeout both read it, advance() fires due timers in order
let now = 1000000, timers = [], nextId = 1;
const clock = {
  now: () => now,
  setTimeout(fn, ms) { const id = nextId++; timers.push({ id, at: now + Math.max(0, ms | 0), fn }); return id; },
  clearTimeout(id) { timers = timers.filter(t => t.id !== id); },
  advance(ms) {
    const end = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const t = timers[0]; if (!t || t.at > end) break;
      timers.shift(); now = t.at; t.fn();
    }
    now = end;
  }
};
const FakeDate = { now: clock.now };
const ctx = vm.createContext({ Date: FakeDate, console, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
vm.runInContext(util.slice(start, util.indexOf('\n};', start) + 3) + '\nthis.SFX = SFX;', ctx);
const { SFX } = ctx;

// a fake AudioContext whose suspend/resume land asynchronously, like the real one; resumeWorks:false models a
// webview that refuses a resume without a user gesture
function fakeContext({ resumeWorks = true } = {}) {
  const c = {
    state: 'running', calls: [], pending: [],
    suspend() { c.calls.push('suspend'); return { then(ok) { c.pending.push(() => { c.state = 'suspended'; ok(); }); } }; },
    resume() {
      c.calls.push('resume'); c.pending.push(() => { if (resumeWorks) c.state = 'running'; });
      return { then() {}, catch() {} };
    },
    land() { const p = c.pending; c.pending = []; p.forEach(f => f()); }   // control messages complete in call order
  };
  return c;
}

// 1) a cue keeps the context awake for its length plus the tail, then it suspends
let c = fakeContext(); SFX.ctx = c; SFX._noSuspend = false; SFX._busyUntil = 0;
SFX._wake(0.5);
clock.advance((0.5 + SFX.IDLE_TAIL_S) * 1000 - 10);
assert.deepEqual(c.calls, [], 'still awake while the cue and its tail ring');
clock.advance(20);
assert.deepEqual(c.calls, ['suspend'], 'suspends once the tail has rung out');
c.land(); assert.equal(c.state, 'suspended');

// 2) the next cue resumes it
SFX._wake(0.2); c.land();
assert.deepEqual(c.calls, ['suspend', 'resume'], 'the next cue resumes a suspended context');
assert.equal(c.state, 'running');

// 3) a cue that lands while a suspend is still pending (state still reads running) resumes too
clock.advance((0.2 + SFX.IDLE_TAIL_S) * 1000 + 10);
assert.equal(c.calls.at(-1), 'suspend', 'idle again');
assert.equal(c.state, 'running', 'the suspend has not landed yet');
SFX._wake(0.1);
assert.equal(c.calls.at(-1), 'resume', 'a cue in the pending-suspend window issues a resume');
c.land();
assert.equal(c.state, 'running', 'the resume lands after the suspend: the cue is heard');

// 4) a webview that will not resume without a gesture: idle suspend turns itself off for the session
c = fakeContext({ resumeWorks: false }); SFX.ctx = c; SFX._noSuspend = false; SFX._suspending = false; SFX._busyUntil = 0;
timers = [];   // a fresh session: drop the first context's pending idle timers
SFX._wake(0); clock.advance(SFX.IDLE_TAIL_S * 1000 + 10); c.land();
assert.equal(c.state, 'suspended');
SFX._wake(0.1); c.land(); clock.advance(1001);
assert.equal(SFX._noSuspend, true, 'a resume that did not land within a second disables idle suspend');
const before = c.calls.filter(x => x === 'suspend').length;
c.state = 'running';   // the next real gesture (boot) brings it back
SFX._wake(0.1); clock.advance(60000);
assert.equal(c.calls.filter(x => x === 'suspend').length, before, 'never suspended again this session');

console.log('sfx-idle-suspend: suspend after tail, resume on cue, pending-suspend race, no-resume fail-safe PASS');
