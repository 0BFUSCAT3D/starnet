/* node test/perf-style-recalc-workflows.test.js — the workflow "where is the job now" lines stop rewriting themselves every second
   (perf/style-recalc, 2026-12-06).

   windows/workflows.js and workflowpanel.js each run a 1 s tickLive while a job rides the line, and each re-set the live
   line's textContent on every tick whether or not the words changed (a text-node replacement = a style re-dirty of that
   node, every second, for the life of the job). The REAL tickLive of each file is sliced with A.fnBody and run against a
   fake DOM that counts writes (test/_domcount.js): an unchanged line costs zero writes, a changed line is still painted,
   and a hidden page / detached panel paints nothing. */
'use strict';
const A = require('./_assert.js');
const fs = require('fs');
const path = require('path');
const { makeCounter, fakeEl } = require('./_domcount.js');

const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const slice = (src, h) => { const b = A.fnBody(src, h); A.ok(b.length > 0 && b.length < 4000, h + ' slices (' + b.length + ' chars)'); return b; };

/* ---------- windows/workflows.js ---------- */
{
  const body = slice(read('frontend/app/windows/workflows.js'), 'function tickLive()');
  const counter = makeCounter();
  const live = fakeEl(counter, { name: 'wfw-live', text: '' });
  const nodes = ['s1', 's2'].map(s => fakeEl(counter, { name: 'node-' + s, dataset: { step: s } }));
  const root = fakeEl(counter, { name: 'body', kids: { '#wfw-live': live }, lists: { '.wfw-map .wf-node[data-step]': nodes } });
  const state = { text: 'Now: step 1 of 2 · DRAFT · AGENT is working', id: 's1' };
  const doc = { hidden: false };
  // eslint-disable-next-line no-new-func
  const tick = new Function('env', `
    const { alive, S, runningJob, floor, lineOf, liveNow, document } = env; const body = env.root; let liveTimer = 1;
    const clearInterval = () => {};
    ${body}
    return tickLive;`)({ alive: () => true, S: { out: {}, line: 'l1' }, runningJob: () => true, floor: () => ({}), lineOf: () => ({ steps: [] }),
    liveNow: () => ({ text: state.text, id: state.id }), document: doc, root });

  tick();                                   // first paint
  A.eq(live.textContent, state.text, 'workflows: the live line paints the job\'s position');
  counter.writes = 0; counter.log = [];
  for (let i = 0; i < 5; i++) tick();
  A.eq(counter.writes, 0, 'workflows: 5 unchanged ticks write nothing (got ' + counter.log.join(' ') + ')');
  state.text = 'Now: step 2 of 2 · REVIEW · AGENT is working'; state.id = 's2';
  tick();
  A.eq(live.textContent, state.text, 'workflows: a real change still paints');
  A.ok(nodes[1].classList.contains('working') && !nodes[0].classList.contains('working'), 'workflows: the working edge follows the step');
  doc.hidden = true; state.text = 'Next: step 2 of 2 · waiting'; counter.writes = 0; counter.log = [];
  tick();
  A.eq(counter.writes, 0, 'workflows: a hidden page paints nothing (got ' + counter.log.join(' ') + ')');
}

/* ---------- workflowpanel.js ---------- */
{
  const body = slice(read('frontend/app/workflowpanel.js'), 'function tickLive()');
  const counter = makeCounter();
  const live = fakeEl(counter, { name: 'wf-send-live', text: '' });
  const panel = fakeEl(counter, { name: 'panel', kids: { '#wf-send-live': live } });
  const state = { text: 'Now: step 1 of 3 · RESEARCH · AGENT is working' };
  const doc = { hidden: false };
  let marks = 0;
  // eslint-disable-next-line no-new-func
  const tick = new Function('env', `
    const { H, liveNow, flow, markWorking, document } = env; const el = env.panel; let liveTimer = 1;
    const clearInterval = () => {};
    ${body}
    return tickLive;`)({ H: { sampleState: () => ({ pending: true }) }, liveNow: () => ({ text: state.text, id: 'n1' }), flow: () => ({}),
    markWorking: () => { marks++; }, document: doc, panel });

  tick();
  A.eq(live.textContent, state.text, 'workflowpanel: the send box\'s live line paints');
  counter.writes = 0; counter.log = [];
  for (let i = 0; i < 5; i++) tick();
  A.eq(counter.writes, 0, 'workflowpanel: 5 unchanged ticks write nothing (got ' + counter.log.join(' ') + ')');
  state.text = 'Now: step 2 of 3 · DRAFT · AGENT is working';
  tick();
  A.eq(live.textContent, state.text, 'workflowpanel: a real change still paints');
  doc.hidden = true; state.text = 'changed while hidden'; counter.writes = 0; marks = 0;
  tick();
  A.ok(counter.writes === 0 && marks === 0, 'workflowpanel: a hidden page paints nothing');
  doc.hidden = false; panel.isConnected = false; marks = 0;
  tick();
  A.ok(counter.writes === 0 && marks === 0, 'workflowpanel: a detached panel paints nothing');
}

A.report('perf-style-recalc-workflows');
