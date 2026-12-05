/* node test/crew-delegation.test.js — CREW-LEVEL DELEGATION (2026-12-05): a delegated worker, not only the lead, may
   send a piece of its job to another crew member. Proves, against the pure projection and the real team.dispatch
   handler driven by a FAKE runOnce (no key, no network):
     • a Full Access worker started with a delegation record receives team.dispatch + team.subagents and NOTHING else
       of the orchestrator kit (no summon, spawn, configure, routines, sessions, tasks, station.*);
     • an ASK-mode worker, a worker with no delegation record, and a worker at the depth limit receive none of it;
     • a lent builder survives the narrowing;
     • team.dispatch refuses at depth 3, caps a nested call at 3 workers, refuses self and any agent in the chain,
       carves the nested worker's cap from the dispatcher's remaining cap, and hands each worker depth + 1 and chain. */
'use strict';
const A = require('./_assert.js');
const CrewDelegation = require('../sidecar/capability/crew-delegation.js');
const ProjectTools = require('../sidecar/capability/project-tools.js');
const { CAP_REGISTRY } = require('../sidecar/capability/registry.js');
const { makeOrchestrationTools } = require('../sidecar/tools/builtin/orchestration.js');

const ORCH = (CAP_REGISTRY.orchestrator || []).map(g => g.tool);
// every tool known and every tool projected by the run authority, so these checks isolate the crew-delegation gate
const registry = { get: name => ({ name, capability: 'test' }), wireFormat: defs => defs.map(() => ({})) };
const authority = { project: () => true };
const project = (role, fullPower, origin) => ProjectTools.projectTools({ id: 'ic1' },
  Object.assign({ surface: 'autonomous', isTask: true }, origin || {}), role,
  { registry, authority, connectorIds: [], fullPower, unrestrictedHost: false, deferralOff: true });
const orchHeld = p => p.resolved.tools.filter(n => ORCH.indexOf(n) >= 0).sort();

function fakeRunOnce() {
  const calls = [];
  const fn = async (o) => { calls.push(o); return { reason: 'done', messages: [{ role: 'assistant', content: 'out:' + o.agentId }], usd: 0.01 }; };
  fn.calls = calls;
  return fn;
}
const counter = () => { let n = 0; return () => 'child_' + (++n); };

(async () => {

// ---- 1. the pure limits ----
{
  A.eq(CrewDelegation.MAX_DEPTH, 3, 'max delegation depth is 3');
  A.eq(CrewDelegation.MAX_NESTED_FANOUT, 3, 'max 3 workers per nested dispatch');
  A.eq(CrewDelegation.CREW_TOOLS.slice().sort(), ['team.dispatch', 'team.subagents'], 'the crew kit is exactly dispatch + subagents');
  A.eq(CrewDelegation.contextOf({}), { depth: 0, chain: [] }, 'a top-level run is depth 0');
  A.eq(CrewDelegation.contextOf({ delegatedBy: 'lead' }).depth, 3, 'a delegated run with no record is pinned at the limit (fail closed)');
  A.eq(CrewDelegation.contextOf({ delegatedBy: 'lead', delegation: { depth: 'x' } }).depth, 3, 'a malformed record fails closed');
  A.eq(CrewDelegation.childDelegation({ depth: 1, chain: ['lead'] }, 'ic1'), { depth: 2, chain: ['lead', 'ic1'] }, 'a child is depth + 1 with the dispatcher appended');
  A.eq(CrewDelegation.limitsFor({ depth: 0, chain: [] }, 0).fanOut, 0, 'the lead keeps the station fan-out (0 = none)');
  A.eq(CrewDelegation.limitsFor({ depth: 0, chain: [] }, 6).fanOut, 6, 'the lead keeps its own station cap');
  A.eq(CrewDelegation.limitsFor({ depth: 1, chain: ['lead'] }, 0).fanOut, 3, 'a nested dispatch is capped at 3');
  A.eq(CrewDelegation.limitsFor({ depth: 1, chain: ['lead'] }, 2).fanOut, 2, 'a lower station cap still wins');
  A.ok(!CrewDelegation.limitsFor({ depth: 2, chain: ['a', 'b'] }, 0).refuse, 'depth 2 may dispatch (its workers are depth 3)');
  A.ok(/depth limit/.test(CrewDelegation.limitsFor({ depth: 3, chain: ['a', 'b', 'c'] }, 0).refuse), 'depth 3 may not dispatch');
  A.ok(/cycle/.test(CrewDelegation.cycleError('lead', 'ic1', ['lead'])), 'a target in the chain is a cycle');
  A.eq(CrewDelegation.cycleError('ic1', 'ic1', []), 'cannot delegate to yourself', 'self is refused');
  A.eq(CrewDelegation.cycleError('qa1', 'ic1', ['lead']), '', 'a fresh target is clear');
  A.eq(CrewDelegation.childCap({ nested: false, perWorker: 1 }).capUsd, 1, 'a top-level dispatch keeps perWorker exactly');
  A.eq(CrewDelegation.childCap({ nested: true, perWorker: 1, parentCapUsd: 0.5, parentSpentUsd: 0.2, jobs: 2 }).capUsd, 0.15, 'nested cap = parent remaining split across workers');
  A.eq(CrewDelegation.childCap({ nested: true, perWorker: 0.1, parentCapUsd: 5, parentSpentUsd: 0, jobs: 1 }).capUsd, 0.1, 'nested cap never exceeds perWorker');
  A.ok(/no budget left/.test(CrewDelegation.childCap({ nested: true, perWorker: 1, parentCapUsd: 0.5, parentSpentUsd: 0.5, jobs: 1 }).refuse), 'a parent with nothing left cannot dispatch');
  const anyCap = CrewDelegation.childCap({ nested: true, perWorker: 0, parentCapUsd: 0.3, parentSpentUsd: 0.1, jobs: 1 }).capUsd;
  A.ok(anyCap > 0 && anyCap <= 0.2 + 1e-12, 'with no per-worker ceiling the nested cap is still bounded by the parent remaining: ' + anyCap);
  const crew = [{ id: 'lead', name: 'LEAD' }, { id: 'ic1', name: 'IC1' }, { id: 'qa1', name: 'QA1', role: 'QA' }];
  const note = CrewDelegation.workerNote({ selfId: 'ic1', delegation: { depth: 1, chain: ['lead'] }, crew });
  A.ok(/\[CREW DELEGATION\]/.test(note) && /own its result/.test(note), 'the worker note states ownership');
  A.ok(/- qa1 \(QA1\) — QA/.test(note) && !/- lead/.test(note) && !/- ic1/.test(note), 'the note lists the crew minus self and chain');
  A.ok(!/team\.summon|routine/.test(note), 'the note never offers tools the worker does not hold');
  A.eq(CrewDelegation.workerNote({ selfId: 'ic1', delegation: { depth: 3, chain: ['a', 'b', 'c'] }, crew }), '', 'no note at the depth limit');
  A.eq(CrewDelegation.workerNote({ selfId: 'ic1', delegation: { depth: 1, chain: ['lead'] }, crew: crew.slice(0, 2) }), '', 'no note with no one to dispatch to');
}

// ---- 2. the projection gate ----
{
  const worker = { lead: false, delegatedBy: 'lead', delegation: { depth: 1, chain: ['lead'] } };
  const full = project(worker, true);
  A.eq(orchHeld(full), ['team.dispatch', 'team.subagents'], 'a Full Access delegated worker gets exactly team.dispatch + team.subagents');
  for (const banned of ['team.summon', 'team.spawn', 'team.configure', 'routine.create', 'routine.manage', 'station.build', 'session.create', 'task.manage', 'station.control', 'station.power'])
    A.ok(full.resolved.tools.indexOf(banned) < 0, 'the crew kit never carries ' + banned);
  A.ok(full.resolved.approvalRules['team.dispatch'] && full.resolved.approvalRules['team.dispatch'].requiresConsent === true, 'team.dispatch keeps its consent rule');
  A.ok(!full.resolved.approvalRules['team.summon'], 'a dropped tool leaves no approval rule behind');

  A.eq(orchHeld(project(worker, false)), [], 'an ASK-mode delegated worker gets no orchestration tool');
  A.eq(orchHeld(project({ lead: false, delegatedBy: 'lead' }, true)), [], 'a Full Access worker without a delegation record gets none (team.spawn clones, resume)');
  A.eq(orchHeld(project({ lead: false, delegatedBy: 'lead', delegation: { depth: 3, chain: ['a', 'b', 'c'] } }, true)), [], 'a worker at depth 3 gets none');
  A.eq(orchHeld(project({ lead: false, delegatedBy: 'lead', delegation: { depth: 2, chain: ['a', 'b'] } }, true)), ['team.dispatch', 'team.subagents'], 'a worker at depth 2 still gets the pair');
  A.eq(orchHeld(project({ lead: false, delegatedBy: '' }, true)), [], 'a non-delegated non-lead full-power run is unchanged (no orchestrator)');

  const lead = project({ lead: true, delegatedBy: '' }, true);
  A.ok(lead.resolved.tools.indexOf('team.summon') >= 0 && lead.resolved.tools.indexOf('routine.create') >= 0, 'the lead keeps its whole orchestrator kit');

  const lent = project(worker, true, { extraObjects: [{ instanceId: 'builder_lent', objectType: 'builder' }] });
  A.ok(lent.resolved.tools.indexOf('station.build') >= 0 && lent.resolved.tools.indexOf('station.plan') >= 0, 'a LENT builder survives the narrowing');
  A.ok(lent.resolved.tools.indexOf('team.summon') < 0, '...while the rest of the orchestrator kit stays off');

  const bay = { agents: { ic1: { id: 'ic1', room: 'bay' } }, rooms: { bay: { id: 'bay', objects: [{ instanceId: 'pc', objectType: 'computer' }, { instanceId: 'o', objectType: 'orchestrator' }] } } };
  A.eq(orchHeld(project({ lead: false, delegatedBy: 'lead' }, false, { station: bay })), [], 'a bay-placed orchestrator never gives an ASK worker the kit');
  A.eq(orchHeld(project(worker, true, { station: bay })), ['team.dispatch', 'team.subagents'], 'a bay-placed orchestrator on a qualifying worker is still only the pair');
}

// ---- 3. the live team.dispatch handler ----
const roster = new Map([['lead', { name: 'LEAD' }], ['ic1', { name: 'IC1' }], ['qa1', { name: 'QA1' }], ['qa2', { name: 'QA2' }], ['qa3', { name: 'QA3' }], ['qa4', { name: 'QA4' }]]);
const ctxFor = (agentId, delegation) => ({ agentId, signal: { aborted: false }, emit: () => {}, consent: {}, delegation });

// 3a. the lead: depth 0, workers get depth 1 + chain [lead], perWorker exactly
{
  const ro = fakeRunOnce();
  const { dispatchTool } = makeOrchestrationTools({ runOnce: ro, roster: () => roster, key: 'k', model: 'm', perWorker: 1, newId: counter() });
  await dispatchTool.run({ workers: [{ agentId: 'ic1', prompt: 'build it' }] }, ctxFor('lead', { depth: 0, chain: [], capUsd: () => 5, spentUsd: () => 0 }));
  A.eq(ro.calls.length, 1, 'the lead dispatches');
  A.eq(ro.calls[0].delegation, { depth: 1, chain: ['lead'] }, 'the worker is started depth 1 with the lead in its chain');
  A.eq(ro.calls[0].maxCostUsd, 1, 'a top-level dispatch keeps perWorker');
  // a ctx with no delegation facts (older host, tests) behaves as the lead did before
  const ro2 = fakeRunOnce();
  const t2 = makeOrchestrationTools({ runOnce: ro2, roster: () => roster, key: 'k', model: 'm', perWorker: 1, maxWorkers: 5, newId: counter() }).dispatchTool;
  await t2.run({ workers: ['ic1', 'qa1', 'qa2', 'qa3', 'qa4'].map(a => ({ agentId: a, prompt: 'p' })) }, ctxFor('lead', undefined));
  A.eq(ro2.calls.length, 5, 'a top-level dispatch keeps the station cap (5), not the nested cap');
}

// 3b. an IC at depth 1 sends finished code to QA: allowed, carved cap, depth 2
{
  const ro = fakeRunOnce();
  const { dispatchTool } = makeOrchestrationTools({ runOnce: ro, roster: () => roster, key: 'k', model: 'm', perWorker: 1, newId: counter() });
  const out = await dispatchTool.run({ workers: [{ agentId: 'qa1', prompt: 'review my diff' }] }, ctxFor('ic1', { depth: 1, chain: ['lead'], capUsd: () => 0.4, spentUsd: () => 0.1 }));
  A.eq(ro.calls.length, 1, 'an IC at depth 1 can dispatch to QA');
  A.eq(ro.calls[0].agentId, 'qa1', 'the QA worker runs');
  A.eq(ro.calls[0].delegation, { depth: 2, chain: ['lead', 'ic1'] }, 'QA is started depth 2 with the IC appended');
  A.ok(Math.abs(ro.calls[0].maxCostUsd - 0.3) < 1e-9, 'QA cap is carved from the IC remaining cap (0.4 - 0.1): ' + ro.calls[0].maxCostUsd);
  A.ok(/out:qa1/.test(out.content), 'the result comes back to the IC for review');
}

// 3c. fan-out cap: a nested call carries at most 3 workers, the rest come back not-dispatched
{
  const ro = fakeRunOnce();
  const { dispatchTool } = makeOrchestrationTools({ runOnce: ro, roster: () => roster, key: 'k', model: 'm', perWorker: 1, newId: counter() });
  const out = await dispatchTool.run({ workers: ['qa1', 'qa2', 'qa3', 'qa4'].map(a => ({ agentId: a, prompt: 'p' })) }, ctxFor('ic1', { depth: 1, chain: ['lead'], capUsd: () => 0.9, spentUsd: () => 0 }));
  A.eq(ro.calls.length, 3, 'a nested dispatch starts at most 3 workers');
  A.ok(/qa4/.test(out.content) && /not-dispatched/.test(out.content), 'the fourth comes back as an explicit not-dispatched row');
  for (const c of ro.calls) A.ok(Math.abs(c.maxCostUsd - 0.3) < 1e-9, 'each of 3 nested workers gets a third of the remaining 0.9: ' + c.maxCostUsd);
}

// 3d. depth cap: a run at depth 3 is refused before any worker runs
{
  const ro = fakeRunOnce();
  const { dispatchTool } = makeOrchestrationTools({ runOnce: ro, roster: () => roster, key: 'k', model: 'm', perWorker: 1, newId: counter() });
  const out = await dispatchTool.run({ workers: [{ agentId: 'qa1', prompt: 'p' }] }, ctxFor('qa2', { depth: 3, chain: ['lead', 'ic1', 'qa3'], capUsd: () => 1, spentUsd: () => 0 }));
  A.eq(ro.calls.length, 0, 'no worker runs from depth 3');
  A.ok(/depth limit/.test(out.content) && out.summary === 'refused', 'the refusal names the depth limit');
  const bad = await dispatchTool.run({ workers: [{ agentId: 'qa1', prompt: 'p' }] }, ctxFor('qa2', { depth: 'nope' }));
  A.eq(ro.calls.length, 0, 'a malformed delegation record on ctx fails closed');
  A.ok(/depth limit/.test(bad.content), 'and says so');
}

// 3e. cycle refusal: an agent already in the chain (and self) never runs
{
  const ro = fakeRunOnce();
  const { dispatchTool } = makeOrchestrationTools({ runOnce: ro, roster: () => roster, key: 'k', model: 'm', perWorker: 1, newId: counter() });
  const out = await dispatchTool.run({ workers: [{ agentId: 'lead', prompt: 'take it back' }, { agentId: 'ic1', prompt: 'me' }, { agentId: 'qa1', prompt: 'review' }] },
    ctxFor('ic1', { depth: 1, chain: ['lead'], capUsd: () => 1, spentUsd: () => 0 }));
  A.eq(ro.calls.map(c => c.agentId), ['qa1'], 'only the non-cyclic target runs');
  const rows = JSON.parse(out.content);
  const leadRow = rows.find(r => r.agentId === 'lead'), selfRow = rows.find(r => r.agentId === 'ic1');
  A.ok(leadRow && /cycle/.test(leadRow.result), 'dispatching back up the chain is refused as a cycle');
  A.ok(selfRow && /yourself/.test(selfRow.result), 'dispatching to yourself is refused');
}

// 3f. no budget left: a nested dispatch whose parent has spent its cap is refused
{
  const ro = fakeRunOnce();
  const { dispatchTool } = makeOrchestrationTools({ runOnce: ro, roster: () => roster, key: 'k', model: 'm', perWorker: 1, newId: counter() });
  const out = await dispatchTool.run({ workers: [{ agentId: 'qa1', prompt: 'p' }] }, ctxFor('ic1', { depth: 1, chain: ['lead'], capUsd: () => 0.2, spentUsd: () => 0.2 }));
  A.eq(ro.calls.length, 0, 'no worker runs when the parent cap is spent');
  A.ok(/no budget left/.test(out.content), 'the refusal says why');
}

A.report('crew-delegation.test');
})().catch(e => { console.log('FAIL: crashed: ' + (e && e.stack || e)); process.exit(1); });
