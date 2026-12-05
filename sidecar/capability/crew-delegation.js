/* sidecar/capability/crew-delegation.js — CREW-LEVEL DELEGATION (2026-12-05): the limits that let a delegated worker,
   not only the lead, hand a piece of its job to another crew member (an IC sends finished code to QA), and the gate
   that decides when a worker may.

   OWNERSHIP STAYS WITH THE ASSIGNED AGENT: a worker that dispatches is still answerable for its own deliverable; the
   kit it receives is the narrow pair that lets it send a piece out and look at what came back (team.dispatch,
   team.subagents) and nothing that changes the station (no team.summon, team.spawn, builder, routines, sessions,
   tasks, team.configure or station.*).

   THE GATE (projectStation / projectTools): a delegated run gets that pair only when ALL hold —
     • it is a delegated worker (role.delegatedBy) and not a lead or owner-trusted run;
     • its own approval is Full Access (facts.fullPower / unrestrictedHost: the worker's live approval or the station
       bypass) — an ASK-mode worker never receives it;
     • the run host handed it an explicit delegation record (o.delegation) whose depth is below MAX_DEPTH. A worker
       started without one (team.spawn clones, team.resume, older callers) fails closed: no kit.

   THE LIMITS (team.dispatch, enforced in code at the call, not in the prompt):
     • DEPTH: the Commander-driven lead run is depth 0; each dispatch hands its workers depth + 1. A run at MAX_DEPTH
       cannot dispatch, so at most MAX_DEPTH levels of delegation hang below the lead.
     • FAN-OUT: a nested dispatch (depth >= 1) carries at most MAX_NESTED_FANOUT workers per call; the overflow comes
       back as explicit not-dispatched rows exactly like the lead's own cap.
     • CYCLES: a worker can never dispatch to itself or to any agent already in its delegation chain.
     • COST: a nested worker's cap is carved from its parent's REMAINING cap (cap - spent so far), split across the
       workers of that call, and never above the station's per-worker ceiling. A parent with nothing left cannot
       dispatch. The run's shared spend pool (run-spend-pool.js) still bounds the whole family on top of this.

   PURE: no IO, no clock. */
'use strict';
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { root.SK = root.SK || {}; (root.SK.capability = root.SK.capability || {}).crewDelegation = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_DEPTH = 3;
  const MAX_NESTED_FANOUT = 3;
  const CREW_TOOLS = Object.freeze(['team.dispatch', 'team.subagents']);
  const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

  /* normalize — a host-minted delegation record, or null when absent or malformed (a malformed record is treated
     exactly like an absent one: fail closed). */
  function normalize(d) {
    if (!d || typeof d !== 'object') return null;
    const depth = Number(d.depth);
    if (!Number.isInteger(depth) || depth < 0 || depth > 64) return null;
    const chain = Array.isArray(d.chain) ? d.chain.map(x => String(x || '')).filter(x => ID_RE.test(x)) : [];
    return { depth, chain };
  }

  /* contextOf — the delegation facts a run carries on its tool ctx. A top-level run (no delegatedBy) is depth 0 with
     an empty chain. A delegated run WITHOUT a valid record is pinned at MAX_DEPTH so it can never dispatch. */
  function contextOf(o) {
    o = o || {};
    const d = normalize(o.delegation);
    if (d) return d;
    if (o.delegatedBy) return { depth: MAX_DEPTH, chain: ID_RE.test(String(o.delegatedBy)) ? [String(o.delegatedBy)] : [] };
    return { depth: 0, chain: [] };
  }

  // grantable — may this run's projection carry the crew delegation pair?
  function grantable(role, unrestricted, ownerTrusted) {
    role = role || {};
    if (role.lead || ownerTrusted) return false;
    if (!role.delegatedBy) return false;
    if (unrestricted !== true) return false;
    const d = normalize(role.delegation);
    return !!(d && d.depth >= 1 && d.depth < MAX_DEPTH);
  }

  // isCrewWorker — a delegated run that is not a lead or owner-trusted: the run whose orchestrator kit is narrowed.
  function isCrewWorker(role, ownerTrusted) {
    role = role || {};
    return !!role.delegatedBy && !role.lead && !ownerTrusted;
  }

  /* limitsFor — what one team.dispatch call from this run may do. maxWorkers is the station's own per-call cap
     (0 = none). Returns { refuse, depth, chain, nested, fanOut }. */
  function limitsFor(deleg, maxWorkers) {
    const d = deleg && typeof deleg === 'object' ? deleg : { depth: 0, chain: [] };
    const depth = Number.isInteger(d.depth) ? d.depth : MAX_DEPTH;
    const chain = Array.isArray(d.chain) ? d.chain.slice() : [];
    const nested = depth >= 1;
    const station = (typeof maxWorkers === 'number' && isFinite(maxWorkers) && maxWorkers > 0) ? Math.floor(maxWorkers) : 0;
    const fanOut = nested ? (station ? Math.min(station, MAX_NESTED_FANOUT) : MAX_NESTED_FANOUT) : station;
    const refuse = depth >= MAX_DEPTH
      ? 'delegation depth limit reached: this run is ' + depth + ' level' + (depth === 1 ? '' : 's') + ' below the Commander\'s lead run (max ' + MAX_DEPTH + '). Do this part yourself, or return it to the agent that assigned it to you.'
      : '';
    return { refuse, depth, chain, nested, fanOut };
  }

  // cycleError — the refusal for a target already in the chain (or the caller itself), or '' when it is clear.
  function cycleError(targetId, selfId, chain) {
    const t = String(targetId || '');
    if (t && t === String(selfId || '')) return 'cannot delegate to yourself';
    if (Array.isArray(chain) && chain.indexOf(t) >= 0) return 'delegation cycle refused: ' + t + ' is already in this delegation chain (' + chain.concat([String(selfId || '')]).join(' -> ') + '). Do this part yourself, or report back to the agent that assigned it.';
    return '';
  }

  /* childCap — the maxCostUsd each worker of one nested dispatch runs under. perWorker: the station's per-worker
     ceiling (0 = none). parentCapUsd / parentSpentUsd: the dispatching run's own cap and spend so far (cap 0 or
     non-finite = ungoverned). jobs: how many workers this call starts. A top-level dispatch keeps perWorker exactly.
     Returns { capUsd, refuse }. */
  function childCap(opts) {
    const o = opts || {};
    const per = (typeof o.perWorker === 'number' && isFinite(o.perWorker) && o.perWorker > 0) ? o.perWorker : 0;
    if (!o.nested) return { capUsd: per, refuse: '' };
    const cap = Number(o.parentCapUsd);
    const governed = isFinite(cap) && cap > 0;
    if (!governed) return { capUsd: per, refuse: '' };
    const spent = Math.max(0, Number(o.parentSpentUsd) || 0);
    const remaining = cap - spent;
    if (!(remaining > 0)) return { capUsd: 0, refuse: 'no budget left to delegate: this run has spent $' + spent.toFixed(4) + ' of its $' + cap.toFixed(4) + ' cap' };
    const n = Math.max(1, Math.floor(Number(o.jobs) || 1));
    const share = remaining / n;
    return { capUsd: per > 0 ? Math.min(per, share) : share, refuse: '' };
  }

  // childDelegation — the record a dispatched worker run is started with.
  function childDelegation(parent, selfId) {
    const p = parent && typeof parent === 'object' ? parent : { depth: 0, chain: [] };
    const chain = (Array.isArray(p.chain) ? p.chain : []).concat(ID_RE.test(String(selfId || '')) ? [String(selfId)] : []);
    return { depth: (Number.isInteger(p.depth) ? p.depth : MAX_DEPTH) + 1, chain };
  }

  /* workerNote — the system note a crew worker holding team.dispatch reads INSTEAD of the lead's [ORCHESTRATION] note
     (which offers team.summon, routines and sessions it does not hold). It states the ownership rule and the limits, and
     lists the crew it may dispatch to: the roster minus itself and everyone already in its chain. crew: [{ id, name,
     role }]; idsOnly: list ids only (a granted run, GHSA-2hpj NEW-1). '' when there is no one to dispatch to. */
  function workerNote(opts) {
    const o = opts || {};
    const self = String(o.selfId || '');
    const d = normalize(o.delegation) || { depth: MAX_DEPTH, chain: [] };
    if (d.depth >= MAX_DEPTH) return '';
    const skip = new Set(d.chain.concat([self]));
    const lines = [];
    for (const c of (Array.isArray(o.crew) ? o.crew : [])) {
      const id = String((c && c.id) || '');
      if (!ID_RE.test(id) || skip.has(id)) continue;
      lines.push('  - ' + id + (o.idsOnly ? '' : ' (' + String(c.name || id) + ')' + (c.role ? ' — ' + String(c.role) : '')));
    }
    if (!lines.length) return '';
    const chain = d.chain.concat([self]).filter(Boolean).join(' -> ');
    return '\n\n[CREW DELEGATION] You were assigned this job and you own its result. You may hand a piece of it to a crew member '
      + 'with team.dispatch (workers:[{agentId, prompt}]) only when it is outside your specialty, a QA or review pass, or work '
      + 'another team owns; never hand off your core job. Review what comes back before you use it; team.subagents shows workers you started. '
      + 'Enforced limits: you are ' + d.depth + ' of ' + MAX_DEPTH + ' levels below the Commander\'s lead run; at most '
      + MAX_NESTED_FANOUT + ' workers per call; never yourself or anyone already in this chain (' + chain + '); '
      + 'their cost comes out of your own remaining budget.\n• CREW you may dispatch to:\n' + lines.join('\n');
  }

  return { MAX_DEPTH, MAX_NESTED_FANOUT, CREW_TOOLS, normalize, contextOf, grantable, isCrewWorker, limitsFor, cycleError, childCap, childDelegation, workerNote };
});
