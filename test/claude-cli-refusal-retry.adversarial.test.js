/* node test/claude-cli-refusal-retry.adversarial.test.js — ADVERSARIAL QA for the safeguards-refusal retry (2026-12-06).

   Complements claude-cli-refusal-retry.test.js with the edges a reviewer asked for:
     (a) a refusal after partial text OR a tool call already reached the loop is NOT resent (persistent and one-shot)
     (b) a 429 / 5xx / 408 whose body carries the refusal text keeps its transport class — in errorClass, and in the
         adapter when the CLI tags the turn rate_limit / authentication_failed
     (c) when EVERY child refuses, the turn ends after exactly one retry: two children, one retry record, no loop, no hang
     (d) credential rotation is never invoked: the retry child keeps the same sign-in (CLAUDE_CONFIG_DIR, API key), and
         recovery-policy never answers fallback/rotate for this path
   Same fake stream-json CLI as claude-cli-refusal-retry.test.js (distinct pid per spawn). No real CLI, no network. */
'use strict';
const A = require('./_assert.js');
const { EventEmitter } = require('events');
const { makeClaudeCliProvider } = require('../sidecar/providers/claude-cli.js');
const { classifyApiError } = require('../sidecar/providers/errorClass.js');
const policy = require('../sidecar/recovery-policy.js');
const failopen = require('../sidecar/failopen.js');

function fakeCli(script) {
  const spawns = [];
  function spawn(file, args, opts) {
    const child = new EventEmitter();
    const pipe = () => { const s = new EventEmitter(); s.setEncoding = () => {}; return s; };
    child.stdout = pipe(); child.stderr = pipe();
    child.pid = 7000 + spawns.length; child.exitCode = null;
    const exit = code => { if (child.exitCode != null) return; child.exitCode = code; child.emit('exit', code); child.emit('close', code); };
    if (file === 'taskkill') {
      const target = spawns.find(r => String(r.child.pid) === args[1]);
      if (target) { target.treeKilled = true; target.child.kill(); }
      setImmediate(() => exit(0));
      child.kill = () => exit(null);
      return child;
    }
    const rec = { file, args, opts, inputs: [], killed: false, treeKilled: false, ended: false, child, index: spawns.length };
    spawns.push(rec);
    child.kill = () => { rec.killed = true; exit(null); };
    const emit = l => { if (child.exitCode == null) child.stdout.emit('data', (typeof l === 'string' ? l : JSON.stringify(l)) + '\n'); };
    child.stdin = {
      on() {},
      write(line) {
        const msg = JSON.parse(line); rec.inputs.push(msg);
        setImmediate(() => { if (child.exitCode != null) return; const s = script(rec, rec.inputs.length, msg) || {}; for (const l of s.lines || []) emit(l); });
        return true;
      },
      end(text) {
        rec.ended = true;
        if (text) { rec.stdinText = text; const s = script(rec, 1, { text }) || {}; setImmediate(() => { for (const l of s.lines || []) emit(l); exit(0); }); }
        else setImmediate(() => exit(0));
      }
    };
    return child;
  }
  return { spawn, spawns };
}
const fakeFs = { statSync() { return { isFile: () => true }; }, writeFileSync() {}, unlinkSync() {} };
const make = (script, extra) => {
  const f = fakeCli(script);
  const p = makeClaudeCliProvider(Object.assign({ spawn: f.spawn, fs: fakeFs, bin: 'claude.exe', env: { PATH: '' }, platform: 'win32', persistEndGraceMs: 200 }, extra || {}));
  return { p, spawns: f.spawns };
};
const init = src => ({ type: 'system', subtype: 'init', apiKeySource: src || 'none', tools: [] });
const delta = text => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
const USAGE = { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 20, output_tokens: 7 };
const result = (text, extra) => Object.assign({ type: 'result', subtype: 'success', is_error: false, result: text, stop_reason: 'end_turn', total_cost_usd: 0, usage: USAGE }, extra || {});
const REFUSAL = "API Error: Claude Code's safeguards flagged this message as a potential violation of the Usage Policy. Start a new session, or later messages can be flagged.";
const refused = () => ({ lines: [init(), result(REFUSAL, { is_error: true })] });
const answered = text => ({ lines: [init(), delta(text), result(text)] });
const OPEN_CALL = '<function_calls>\n<invoke name="fs_read">\n';   // a call announced (tool_start) but not finished
const TOOLS = [{ type: 'function', function: { name: 'fs_read', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
const ASK = [{ role: 'system', content: 'You are the test agent.' }, { role: 'user', content: 'Hello there.' }];

async function collect(p, req, out) { for await (const e of p.stream(req)) out.push(e); return out; }
// every call is raced against a 5 s guard: a retry LOOP or a hang fails the assertion instead of the whole run
async function settle(p, req) {
  const evs = [];
  let timer;
  const guard = new Promise(r => { timer = setTimeout(() => r({ hung: true }), 5000); });
  const run = collect(p, req, evs).then(() => ({ ok: true }), e => ({ err: e }));
  const r = await Promise.race([run, guard]);
  clearTimeout(timer);
  return Object.assign({ evs }, r);
}
const tick = () => new Promise(r => setImmediate(r));
const ticks = async n => { for (let i = 0; i < n; i++) await tick(); };
const retryCount = () => failopen.counts()['claudecli.provider_refusal_retry'] || 0;
const reasonOf = e => e ? classifyApiError(e).reason : '(no error)';

(async () => {
  // ---- (a) shown output is never resent ----
  {
    // a1: a tool call announced (tool_start reached the loop), then the refusal — persistent path
    const before = retryCount();
    const { p, spawns } = make(() => ({ lines: [init(), delta(OPEN_CALL), result(REFUSAL, { is_error: true })] }));
    const r = await settle(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'adv-a1' });
    await ticks(4);
    A.ok(!r.hung, '(a1) the turn ended (no hang)');
    A.ok(r.evs.some(e => e.type === 'tool_start'), '(a1) precondition: a tool_start reached the loop before the refusal');
    A.eq(spawns.length, 1, '(a1) refusal after a tool call: no resend, one child');
    A.eq(reasonOf(r.err), 'content_policy_blocked', '(a1) refusal after a tool call is final content_policy_blocked');
    A.eq(retryCount() - before, 0, '(a1) no retry was recorded');
  }
  {
    // a2: partial text then the refusal — ONE-SHOT path (the existing suite only covers this on the persistent path)
    const before = retryCount();
    const { p, spawns } = make(() => ({ lines: [init(), delta('Partial'), result(REFUSAL, { is_error: true })] }), { persist: false });
    const r = await settle(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'adv-a2' });
    A.ok(!r.hung, '(a2) the turn ended (no hang)');
    A.eq([spawns.length, reasonOf(r.err), retryCount() - before], [1, 'content_policy_blocked', 0], '(a2) one-shot: shown text then refusal is final, no resend');
    A.eq(r.evs.filter(e => e.type === 'text').map(e => e.delta).join(''), 'Partial', '(a2) the shown text was not duplicated');
  }
  {
    // a3: tool call then refusal — ONE-SHOT path
    const { p, spawns } = make(() => ({ lines: [init(), delta(OPEN_CALL), result(REFUSAL, { is_error: true })] }), { persist: false });
    const r = await settle(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'adv-a3' });
    A.eq([r.hung === true, spawns.length, reasonOf(r.err)], [false, 1, 'content_policy_blocked'], '(a3) one-shot: tool call then refusal is final, no resend');
  }

  // ---- (b) a transport status keeps its class even when the body carries the refusal text ----
  {
    const shapes = s => [
      ['err.status', Object.assign(new Error(REFUSAL), { status: s })],
      ['err.statusCode', Object.assign(new Error(REFUSAL), { statusCode: s })],
      ['err.response.status', Object.assign(new Error(REFUSAL), { response: { status: s } })],
      ['message "status N"', new Error('Request failed with status ' + s + ': ' + REFUSAL)]
    ];
    for (const s of [429, 500, 502, 503, 504, 408]) {
      const plain = classifyApiError(Object.assign(new Error('upstream trouble'), { status: s })).reason;
      for (const [how, e] of shapes(s)) {
        const c = classifyApiError(e);
        A.ok(c.reason !== 'cli_safeguards_refusal' && c.reason !== 'content_policy_blocked',
          '(b) ' + s + ' via ' + how + ' with refusal body is not a policy class (got ' + c.reason + ')');
        A.eq(c.reason, plain, '(b) ' + s + ' via ' + how + ' keeps the same transport class as a plain ' + s);
      }
    }
  }
  {
    // b-adapter: the CLI tags the turn rate_limit (its 429 path) while the message carries the refusal text
    const before = retryCount();
    const { p, spawns } = make(() => ({ lines: [init(),
      { type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: REFUSAL }] } },
      result(REFUSAL, { is_error: true })] }));
    const r = await settle(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'adv-b1' });
    await ticks(4);
    A.ok(!r.hung, '(b-adapter 429) the turn ended (no hang)');
    A.eq(r.err && r.err.status, 429, '(b-adapter 429) a CLI rate_limit turn keeps status 429 even with refusal text in the body');
    A.eq(reasonOf(r.err) === 'cli_safeguards_refusal' || reasonOf(r.err) === 'content_policy_blocked', false, '(b-adapter 429) not filed as a policy refusal (got ' + reasonOf(r.err) + ')');
    A.eq([spawns.length, retryCount() - before], [1, 0], '(b-adapter 429) no refusal resend on a rate-limited turn');
  }
  {
    // b-adapter: authentication_failed (the adapter's 401 path) with the refusal text
    const { p, spawns } = make(() => ({ lines: [init(),
      { type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: REFUSAL }] } },
      result(REFUSAL, { is_error: true })] }));
    const r = await settle(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'adv-b2' });
    await ticks(4);
    A.eq([r.err && r.err.status, spawns.length], [401, 1], '(b-adapter 401) a CLI authentication_failed turn keeps status 401, no resend');
  }

  // ---- (c) every child refuses: exactly one retry, then stop ----
  for (const persist of [true, false]) {
    const tag = persist ? 'persistent' : 'one-shot';
    const before = retryCount();
    const { p, spawns } = make(() => refused(), { persist });
    const r = await settle(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'adv-c-' + tag });
    await ticks(10);   // give any stray retry the chance to spawn
    A.ok(!r.hung, '(c ' + tag + ') the turn ended (no loop, no hang)');
    A.eq(reasonOf(r.err), 'content_policy_blocked', '(c ' + tag + ') final verdict content_policy_blocked');
    A.eq(spawns.length, 2, '(c ' + tag + ') exactly two children: the original and ONE retry');
    A.eq(retryCount() - before, 1, '(c ' + tag + ') exactly one retry recorded in failopen');
    A.eq((p.persistStats().refusalRetries || []).length, 1, '(c ' + tag + ') exactly one refusalRetries entry');
    A.eq(r.err && r.err.cliRefusalAttempts, 2, '(c ' + tag + ') failed on attempt 2');
    A.eq(r.evs.filter(e => e.type === 'done').length, 0, '(c ' + tag + ') no done event on a failed turn');
    // the final error is not retryable by the loop either: recovery-policy fails it outright
    const d = policy.providerFailure({ classification: classifyApiError(r.err), hasFallback: false, retriesUsed: 0, maxRetries: 4 });
    A.eq(d.action, 'fail', '(c ' + tag + ') recovery-policy does not retry the final refusal (got ' + d.action + ')');
  }

  // ---- (d) credential rotation is never invoked ----
  {
    const { p, spawns } = make(rec => rec.index === 0 ? refused() : answered('ok'),
      { configDir: '/tmp/acct-A', env: { PATH: '', ANTHROPIC_API_KEY: 'sk-test-A' } });
    const r = await settle(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'adv-d1' });
    A.ok(r.ok, '(d) the retried turn succeeded');
    A.eq(spawns.length, 2, '(d) precondition: a retry child was spawned');
    const envOf = rec => (rec && rec.opts && rec.opts.env) || {};
    A.eq([envOf(spawns[0]).CLAUDE_CONFIG_DIR, envOf(spawns[1]).CLAUDE_CONFIG_DIR], ['/tmp/acct-A', '/tmp/acct-A'], '(d) the retry child uses the SAME CLI identity (CLAUDE_CONFIG_DIR)');
    A.eq(envOf(spawns[1]).ANTHROPIC_API_KEY, envOf(spawns[0]).ANTHROPIC_API_KEY, '(d) the retry child uses the same API key');
  }
  {
    // the policy layer: even with a fallback chain and recoveries left, neither the raw class nor the final error rotates
    const raw = classifyApiError(new Error(REFUSAL));
    const final = classifyApiError(Object.assign(new Error('Claude Code refused this message again on a fresh session (content policy): x'), { code: 'content_policy_blocked' }));
    for (const [name, cls] of [['raw cli_safeguards_refusal', raw], ['final content_policy_blocked', final]]) {
      A.eq(cls.shouldRotateCredential, false, '(d) ' + name + ': shouldRotateCredential false');
      const d = policy.providerFailure({ classification: cls, hasFallback: true, recoveriesUsed: 0, maxRecoveries: 3, retriesUsed: 0, maxRetries: 4 });
      A.ok(d.action !== 'fallback' && !d.rotate, '(d) ' + name + ': recovery-policy never falls back / rotates (got ' + d.action + (d.rotate ? ' rotate' : '') + ')');
    }
  }

  A.report('claude-cli-refusal-retry.adversarial.test');
})().catch(e => { console.log('FAIL: claude-cli-refusal-retry.adversarial.test threw -- ' + (e && e.stack || e)); process.exit(1); });
