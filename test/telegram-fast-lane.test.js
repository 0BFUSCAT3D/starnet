/* node test/telegram-fast-lane.test.js — the Telegram fast lane (docs/TELEGRAM_FAST_LANE.md).

   An opt-in per-channel agent binding: makeChannelHub({ fastLaneAgent }) addresses every inbound turn to a named agent
   (index.js wires STARNET_TELEGRAM_FAST_LANE_AGENT / SKYNET_TELEGRAM_FAST_LANE_AGENT / the saved fastLaneAgent key). The
   bound agent has its own workspace lease, so a long routine of the default agent ('agent') can no longer hold a chat turn.

   (1) ON: a Telegram turn goes to the fast-lane agent and completes while a routine run holds 'agent''s lease (the REAL
       workspace-lease module; the fake runOnce takes the lease exactly as index.js's dispatch does). The same turn without
       the fast lane is shown waiting out the lease, so the test proves the lane is what unblocks it.
   (2) UNSET: routing is exactly as before (saved binding, channel agentId, per-chat fallback), null/malformed values are
       off, the saved chat binding is never rewritten by the lane, and a routine's lease acquire is unaffected (plain FIFO,
       no priority) when there is no channel traffic; cron passes no leasePriority (source check).
   (3) OUTBOUND: with the lane on, a routine's approval send to chat 6178411907 and a channel.send to it still go out through
       the one outbound contract (real store + ledger, real hub as the lane's sender, fake transport). */
'use strict';
const A = require('./_assert.js');
const fs = require('fs');
const path = require('path');
const { makeChannelHub } = require('../sidecar/channels/hub.js');
const { makeWorkspaceLease } = require('../sidecar/workspace-lease.js');
const { makeChannelStore } = require('../sidecar/channels/store.js');
const { makeChannelRegistry } = require('../sidecar/channels/registry.js');
const { makeChannelReach } = require('../sidecar/channels/reach.js');
const Outbound = require('../sidecar/channels/outbound.js');
const RoutineDelivery = require('../sidecar/routine-delivery.js');
const HostPathScrub = require('../sidecar/host-path-scrub.js');

const COMMANDER_CHAT = '6178411907';
const FAST = 'tg-fast';
const dm = (text, chatId, mid) => ({ channel: 'telegram', chatId: chatId || COMMANDER_CHAT, chatType: 'dm', userId: 'owner', text, messageId: mid || '1', ts: 1 });
const idGen = (p) => { let i = 0; return () => (p || 'run') + (++i); };

function fakeStore(recs) {
  const hist = new Map(), records = new Map(Object.entries(recs || {})), saves = [];
  return {
    hist, records, saves,
    loadHistory(a) { return (hist.get(a) || []).slice(); },
    appendTurn(a, role, content) { const arr = hist.get(a) || []; arr.push({ role, content }); hist.set(a, arr); return arr; },
    getChatRecord(c) { return records.get(String(c)); },
    saveChatRecord(c, patch) { saves.push({ chatId: String(c), patch }); const next = Object.assign({}, records.get(String(c)) || {}, patch); records.set(String(c), next); return next; }
  };
}

/* A runOnce that does what index.js's dispatch does at the first mutating tool: take the agent's workspace lease, with
   {priority:'interactive'} only when the run carries leasePriority:'interactive'; release in finally. */
function leasedRunOnce(lease, runs) {
  return async (o) => {
    const rec = { agentId: o.agentId, runId: o.runId, leasePriority: o.leasePriority, lease: null };
    runs.push(rec);
    o.emit('agent.run.start', { agentId: o.agentId, runId: o.runId, trigger: 'event', model: o.model });
    try {
      rec.lease = await lease.acquire(o.agentId, o.runId, o.leasePriority === 'interactive' ? { priority: 'interactive' } : undefined);
      o.emit('agent.token', { agentId: o.agentId, runId: o.runId, delta: rec.lease.ok ? 'done from ' + o.agentId : 'workspace busy' });
      o.emit('agent.run.end', { agentId: o.agentId, runId: o.runId, reason: 'done', turns: 1, usd: 0 });
    } finally { lease.release(o.agentId, o.runId); }
  };
}
function hubWith(extra) {
  return makeChannelHub(Object.assign({
    channel: 'telegram', classify: () => false, newId: idGen('tg-'),
    secrets: () => ({ key: 'k', model: 'm', configured: true, agentId: 'agent' })   // the channel's default agent: Dumbledore
  }, extra));
}

(async () => {
  /* ===================== (1) ON: dispatched to the fast-lane agent, completes past a routine's lease ===================== */
  {
    const lease = makeWorkspaceLease({ waitMs: 80 });
    // a long Dumbledore routine holds Dumbledore's workspace lease for the whole test (never released here)
    A.eq((await lease.acquire('agent', 'cron-long')).ok, true, '(1) the routine run holds agent\'s lease');

    // the Commander's chat is already saved as bound to 'agent' (the hub writes every resolution back to the record)
    const store = fakeStore({ [COMMANDER_CHAT]: { agentId: 'agent', channel: 'telegram' } });
    const runs = [], sends = [];
    const hub = hubWith({ runOnce: leasedRunOnce(lease, runs), store, fastLaneAgent: () => FAST,
      send: (c, t) => { sends.push({ chatId: String(c), text: t }); return Promise.resolve({ ok: true, messageId: 'm' + sends.length }); } });
    const t0 = Date.now();
    await hub.onInbound(dm('status?'));
    const took = Date.now() - t0;
    A.eq(runs.length, 1, '(1) exactly one run');
    A.eq(runs[0].agentId, FAST, '(1) the turn is dispatched to the fast-lane agent, not agent');
    A.eq(runs[0].lease && runs[0].lease.ok, true, '(1) it takes its OWN workspace lease while the routine still holds agent\'s');
    A.eq(lease.holderOf('agent').runId, 'cron-long', '(1) the routine keeps its lease (no preemption)');
    A.eq(runs[0].leasePriority, 'interactive', '(1) the channel run carries leasePriority:interactive');
    A.ok(took < 80, '(1) it never waited on the routine\'s lease (' + took + 'ms < waitMs 80)');
    A.eq(sends, [{ chatId: COMMANDER_CHAT, text: 'done from ' + FAST }], '(1) the reply is delivered to the Commander\'s chat');
    A.eq(store.records.get(COMMANDER_CHAT).agentId, 'agent', '(1) the saved binding is NOT rewritten (turning the lane off restores it)');
    A.ok(store.saves.every(s => !('agentId' in s.patch)), '(1) no record save carries an agentId while the lane is on');

    // the floor still resolves the turn, and sees it addressed to the fast-lane agent (as resolveDock reads a /talk binding)
    const seen = [];
    const runs2 = [];
    const hubF = hubWith({ runOnce: leasedRunOnce(lease, runs2), store: fakeStore({ [COMMANDER_CHAT]: { agentId: 'agent' } }), fastLaneAgent: FAST,
      resolveAgent: (ctx) => { seen.push(ctx.boundAgentId); return ctx.boundAgentId ? { agentId: ctx.boundAgentId } : null; },
      send: () => Promise.resolve({ ok: true }) });
    await hubF.onInbound(dm('again'));
    A.eq(seen, [FAST], '(1) resolveAgent receives the fast-lane agent as the addressed agent (a fixed-string option works too)');
    A.eq(runs2[0] && runs2[0].agentId, FAST, '(1) and the run goes to it');

    // the CONTROL: the very same turn without the lane goes to agent and waits out the routine's lease
    const runs3 = [], sends3 = [];
    const hubOff = hubWith({ runOnce: leasedRunOnce(lease, runs3), store: fakeStore({ [COMMANDER_CHAT]: { agentId: 'agent' } }),
      send: (c, t) => { sends3.push(t); return Promise.resolve({ ok: true }); } });
    await hubOff.onInbound(dm('status?'));
    A.eq(runs3[0] && runs3[0].agentId, 'agent', '(1 control) without the lane the turn goes to agent');
    A.eq(runs3[0] && runs3[0].lease && runs3[0].lease.timedOut, true, '(1 control) and is blocked by the routine\'s lease (this is what the lane fixes)');
    lease.release('agent', 'cron-long');
  }

  /* ===================== (2) UNSET: routing exactly as before; routine lease unaffected ===================== */
  {
    const route = async (opts, msg) => {
      const runs = [];
      const hub = hubWith(Object.assign({ runOnce: leasedRunOnce(makeWorkspaceLease({ waitMs: 50 }), runs), send: () => Promise.resolve({ ok: true }) }, opts));
      await hub.onInbound(msg || dm('hi'));
      return runs[0] && runs[0].agentId;
    };
    // a chat bound to 'agent' (the saved record)
    const bound = () => fakeStore({ [COMMANDER_CHAT]: { agentId: 'agent' } });
    A.eq(await route({ store: bound() }), 'agent', '(2) no option: the saved binding routes the turn (agent)');
    A.eq(await route({ store: bound(), fastLaneAgent: () => null }), 'agent', '(2) a reader answering null is off');
    A.eq(await route({ store: bound(), fastLaneAgent: () => '' }), 'agent', '(2) an empty value is off');
    A.eq(await route({ store: bound(), fastLaneAgent: () => 'bad id!' }), 'agent', '(2) a malformed agent id is off');
    A.eq(await route({ store: bound(), fastLaneAgent: () => { throw new Error('boom'); } }), 'agent', '(2) a throwing reader degrades to off');
    // a NEW chat with no record: the channel's agentId, exactly as before
    A.eq(await route({ store: fakeStore() }), 'agent', '(2) a new chat routes to the channel agentId as before');
    A.eq(await route({ store: fakeStore(), secrets: () => ({ key: 'k', model: 'm', configured: true }) }, dm('hi', '777')), 'tg_777', '(2) no channel agentId: the per-chat fallback tg_<chatId> as before');
    // a /talk binding to another agent is honoured when the lane is unset
    A.eq(await route({ store: fakeStore({ [COMMANDER_CHAT]: { agentId: 'nova' } }) }), 'nova', '(2) a /talk binding is honoured when unset');
    // and an unset lane still writes the record as before
    {
      const store = fakeStore();
      await route({ store });
      A.eq(store.records.get(COMMANDER_CHAT) && store.records.get(COMMANDER_CHAT).agentId, 'agent', '(2) unset: the resolution is saved to the chat record as before');
    }

    // ROUTINE LEASE WITH NO CHANNEL TRAFFIC: a routine acquires with no opts, immediately, plain FIFO among routines
    {
      const lease = makeWorkspaceLease({ waitMs: 5000 });
      A.eq((await lease.acquire('agent', 'cron-1')).ok, true, '(2) a routine run acquires agent\'s lease immediately');
      const order = [];
      const p2 = lease.acquire('agent', 'cron-2').then(v => order.push(['cron-2', v.ok]));
      const p3 = lease.acquire('agent', 'cron-3', undefined).then(v => order.push(['cron-3', v.ok]));
      lease.release('agent', 'cron-1'); await p2;
      lease.release('agent', 'cron-2'); await p3;
      A.eq(order, [['cron-2', true], ['cron-3', true]], '(2) routine waiters drain FIFO, unchanged');
      lease.release('agent', 'cron-3');
      A.eq(lease.holderOf('agent'), null, '(2) fully drained');
    }
    // SOURCE: cron never sets the flag; index.js passes {priority:'interactive'} only when the run carries it
    {
      const root = path.join(__dirname, '..', 'sidecar');
      const cron = fs.readFileSync(path.join(root, 'cron-driver.js'), 'utf8');
      A.eq(/leasePriority|priority:\s*'interactive'/.test(cron), false, '(2) cron-driver.js passes no lease priority');
      const idx = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
      const acquires = idx.match(/workspaceLease\.acquire\([^\n]*\)/g) || [];
      A.ok(acquires.length >= 1 && acquires.every(a => /o\.leasePriority === 'interactive'\) \? \{ priority: 'interactive' \} : undefined/.test(a)),
        '(2) index.js acquires the lease with interactive priority only when the run carries leasePriority (' + acquires.length + ' site(s))');
      A.ok(/fastLaneAgent: telegramFastLaneAgent,/.test(idx) && /ENV\('TELEGRAM_FAST_LANE_AGENT'\)/.test(idx),
        '(2) startTelegram wires the fast lane from STARNET_/SKYNET_TELEGRAM_FAST_LANE_AGENT');
    }
  }

  /* ===================== (3) OUTBOUND: approval send to 6178411907 still goes out with the lane on ===================== */
  {
    const T0 = Date.parse('2026-12-06T09:00:00.000Z');
    const st = { now: T0, files: new Map(), timers: [], calls: [], events: [], ids: 0 };
    const err = (code) => Object.assign(new Error(code), { code });
    const disk = {
      readFileSync(p) { if (!st.files.has(p)) throw err('ENOENT'); return st.files.get(p); },
      writeFileSync(p, d) { st.files.set(p, String(d)); },
      renameSync(a, b) { if (!st.files.has(a)) throw err('ENOENT'); st.files.set(b, st.files.get(a)); st.files.delete(a); },
      mkdirSync() {}
    };
    const setT = (fn, ms) => { const t = { at: st.now + (Number(ms) || 0), fn, unref() { return t; } }; st.timers.push(t); return t; };
    const clearT = (t) => { const i = st.timers.indexOf(t); if (i >= 0) st.timers.splice(i, 1); };
    const settle = async (n) => { for (let i = 0; i < (n || 40); i++) await new Promise(r => setImmediate(r)); };
    const store = makeChannelStore({ fs: disk, pathMod: path.posix, root: '/ws/channels', clock: { now: () => st.now }, bootId: 'fastlane', timers: { setTimeout: setT, clearTimeout: clearT } });
    const registry = makeChannelRegistry();
    const emit = (name, payload) => { if (name === 'channel.delivery') st.events.push(payload); };
    // the fake platform transport: every call recorded, every send lands
    const adapter = {
      send: (chatId, text, opts) => { st.calls.push({ op: 'send', chatId: String(chatId), text: String(text), threadId: String((opts && opts.threadId) || '') }); return Promise.resolve({ ok: true, messageId: 'm' + (++st.ids) }); },
      sendMedia: (chatId, item) => { st.calls.push({ op: 'media', chatId: String(chatId), filename: String(item && item.filename) }); return Promise.resolve({ ok: true, messageId: 'm' + (++st.ids) }); }
    };
    // the Telegram hub, attached as the lane's sender, built WITH the fast lane on
    const hub = makeChannelHub({ channel: 'telegram', store, send: (c, t, o) => adapter.send(c, t, o), emit, runOnce: async () => {},
      secrets: () => ({ key: 'k', model: 'm', configured: true, agentId: 'agent' }), classify: () => true, newId: () => 'hub-' + (++st.ids), now: () => st.now,
      setTimeout: setT, clearTimeout: clearT, maxMessageLength: 4096, fastLaneAgent: () => FAST });
    const liveChannelFor = (c) => (String(c || 'telegram') === 'telegram' ? { adapter, hub } : null);
    const reach = makeChannelReach({ liveChannelFor, channelLiveHealth: () => ({ connected: true, state: 'up' }) }).reach;
    const scrub = HostPathScrub.makeHostPathScrub({ fixed: ['/ws/agents'] });
    const redact = (t) => String(t);
    const channelOutbound = Outbound.makeChannelOutbound({ ledger: store.ledger, registry: { get: (id) => registry.get(id) }, reach,
      chatRecord: (k) => store.getChatRecord(k), liveChannelFor, scrub, redact, emit });
    store.saveChatRecord(COMMANDER_CHAT, { agentId: 'agent', channel: 'telegram', chatId: COMMANDER_CHAT });
    const none = async () => ({ ok: false, notFound: true, error: 'not found' });
    const rd = RoutineDelivery.makeRoutineDelivery({ channelStore: store, channelOutbound, channelReach: reach, channelRegistry: { get: (id) => registry.get(id) },
      scrubOutbound: scrub, redact, runStore: { list: () => [] }, egressReader: { fireReader: () => none, shownName: (p, x) => String(x), pathsFor: () => ({}) },
      readChannelUpload: none, transcriptStore: { reconstruct: () => [], append: () => {} }, stationBridge: { request: async () => ({ ok: true }) }, now: () => st.now });

    // the 'Telegram approval send' routine: Dumbledore's routine result delivered to the Commander's chat
    const approval = 'Approval needed: publish the December listing batch? Reply yes or no.';
    const out = await rd.deliverCronResult({ id: 'job-approval', name: 'Telegram approval send', agentId: 'agent', deliver: 'targets:' + COMMANDER_CHAT },
      { outcome: 'ok', runId: 'cron-approval', text: approval });
    await settle();
    const routineSends = st.calls.filter(c => c.op === 'send' && c.chatId === COMMANDER_CHAT);
    A.eq(out && out.ok, true, '(3) the routine delivery reports ok (' + JSON.stringify(out) + ')');
    A.eq(routineSends.length, 1, '(3) exactly one send reached the transport for chat ' + COMMANDER_CHAT);
    A.ok(routineSends[0] && routineSends[0].text.indexOf(approval) >= 0, '(3) the approval text went out to ' + COMMANDER_CHAT);
    const ev = st.events.filter(e => e.reason === 'routine');
    A.eq(ev.length === 1 && ev[0].ok === true && String(ev[0].chatId) === COMMANDER_CHAT, true, '(3) one ok channel.delivery for the routine (' + JSON.stringify(st.events) + ')');
    A.eq(ev[0] && ev[0].agentId, 'agent', '(3) the routine delivery still names its own agent (the lane changes inbound only)');

    // a channel.send (tool) to the same chat, with the lane on
    const before = st.calls.length;
    const sent = await channelOutbound.send(COMMANDER_CHAT, 'Approval recorded.', { reason: 'tool', durable: false });
    await settle();
    A.ok(sent && sent.ok === true, '(3) channel.send to ' + COMMANDER_CHAT + ' reports ok (' + JSON.stringify(sent) + ')');
    A.eq(st.calls.slice(before).filter(c => c.op === 'send' && c.chatId === COMMANDER_CHAT).map(c => c.text), ['Approval recorded.'], '(3) and the text reached the transport');
  }

  A.report('telegram-fast-lane.test');
})().catch(e => { console.error(e); process.exit(1); });
