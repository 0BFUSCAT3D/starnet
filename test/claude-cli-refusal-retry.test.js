/* node test/claude-cli-refusal-retry.test.js — Claude Code's SAFEGUARDS REFUSAL is retried ONCE on a fresh child (2026-12-06).

   The CLI can end a turn with "…safeguards flagged this message… Start a new session, or later messages can be flagged".
   The flag rides the CLI session, and a persistent child IS one session. So the adapter discards that child (kill + drop),
   starts a new one, and resends the same turn once; a second refusal is final as content_policy_blocked. The class is
   retryable once and never rotates the credential; generic content_policy_blocked is unchanged.
   A fake CLI stands in for `claude` (no real process): the same stream-json fake as claude-cli-persist.test.js, with
   a distinct pid per spawn, so "the retry ran on a new child" is a pid and a spawn count, not a guess. */
'use strict';
const A = require('./_assert.js');
const { EventEmitter } = require('events');
const { makeClaudeCliProvider } = require('../sidecar/providers/claude-cli.js');
const { classifyApiError, REASONS, isSafeguardsRefusal } = require('../sidecar/providers/errorClass.js');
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
const TOOLS = [{ type: 'function', function: { name: 'fs_read', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
const SYS = { role: 'system', content: 'You are the test agent.' };
const ASK = [SYS, { role: 'user', content: 'Hello there.' }];

async function collect(p, req) { const out = []; for await (const e of p.stream(req)) out.push(e); return out; }
async function failure(p, req) { try { await collect(p, req); return null; } catch (e) { return e; } }
const textOf = evs => evs.filter(e => e.type === 'text').map(e => e.delta).join('');
const tick = () => new Promise(r => setImmediate(r));
const retryCount = () => failopen.counts()['claudecli.provider_refusal_retry'] || 0;

(async () => {
  // ---- 0. the class: retryable ONCE, never a credential rotation; generic content_policy_blocked unchanged ----
  {
    const c = classifyApiError(new Error(REFUSAL));
    A.eq(c.reason, 'cli_safeguards_refusal', 'the CLI safeguards refusal is its own class');
    A.eq([c.retryable, c.retryBudget, c.shouldRotateCredential, c.shouldFallback, c.shouldCompress], [true, 1, false, false, false],
      'retryable exactly once, never a credential rotation');
    A.eq(classifyApiError(Object.assign(new Error('x'), { code: 'cli_safeguards_refusal' })).reason, 'cli_safeguards_refusal', 'the adapter code alone names the class');
    A.eq(classifyApiError(Object.assign(new Error('Claude Code refused this message again on a fresh session (content policy): ' + REFUSAL), { code: 'content_policy_blocked' })).reason,
      'content_policy_blocked', 'an adapter-stamped final refusal stays content_policy_blocked (never retried twice)');
    const g = classifyApiError(Object.assign(new Error('Your request was flagged by our content policy'), { status: 400 }));
    A.eq([g.reason, g.retryable, g.shouldRotateCredential], ['content_policy_blocked', false, false], 'generic content_policy_blocked is unchanged');
    A.eq(REASONS.content_policy_blocked, { retryable: false, shouldRotateCredential: false, shouldFallback: false, shouldCompress: false }, 'generic table row untouched');
    A.eq(classifyApiError(Object.assign(new Error(REFUSAL), { status: 503 })).reason, 'overloaded', 'a transport status still wins over the text');
    A.ok(isSafeguardsRefusal('Start a new session, or later messages can be flagged.') && !isSafeguardsRefusal('flagged for review'), 'the matcher is specific');
  }

  // ---- 1. one refusal, then success: the turn completes (persistent path) ----
  {
    const before = retryCount();
    const { p, spawns } = make(rec => rec.index === 0 ? refused() : answered('Hi, how can I help?'));
    const evs = await collect(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-r1' });
    A.eq(textOf(evs), 'Hi, how can I help?', 'the retried turn delivered its reply');
    A.eq(evs.filter(e => e.type === 'done').length, 1, 'exactly one done');
    const usage = evs.filter(e => e.type === 'usage');
    A.eq(usage.length, 1, 'one usage event for the call');
    A.eq(usage[0].usage.completion_tokens, 14, 'that usage carries BOTH attempts (refused 7 + answered 7 output tokens)');
    A.eq(retryCount() - before, 1, 'the retry is on the diagnostics record (failopen tag claudecli.provider_refusal_retry)');
    const st = p.persistStats();
    A.eq(st.refusalRetries, [{ type: 'provider_refusal_retry', runId: 'run-r1', attempt: 1, oldPid: spawns[0].child.pid }], 'persistStats records run id, attempt and old child pid');
  }

  // ---- 1b. the same on the one-shot path (persist off) ----
  {
    const { p, spawns } = make(rec => rec.index === 0 ? refused() : answered('One-shot answer.'), { persist: false });
    const evs = await collect(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-r1b' });
    A.eq([textOf(evs), spawns.length], ['One-shot answer.', 2], 'one-shot: refusal, then a new child answered');
  }

  // ---- 2. two refusals: content_policy_blocked, no third attempt ----
  {
    const { p, spawns } = make(() => refused());
    const e = await failure(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-r2' });
    A.ok(!!e, 'a second refusal fails the turn');
    const c = classifyApiError(e);
    A.eq([c.reason, c.retryable, c.shouldRotateCredential], ['content_policy_blocked', false, false], 'surfaced as non-retryable content_policy_blocked: ' + (e && e.message));
    A.eq(e && e.cliRefusalAttempts, 2, 'it failed on the second attempt');
    A.eq(spawns.length, 2, 'bounded: exactly two children, never a third');
    await tick(); await tick();
    A.ok(spawns[0].killed && spawns[1].killed, 'both refused children were killed');
    A.eq(p.persistStats().closed.refusal, 2, 'both closed as refusal');
    A.eq(p.persistStats().live, false, 'nothing left owned');
  }

  // ---- 3. the flagged child is not reused: the retry and every later turn run on a new instance ----
  {
    const { p, spawns } = make((rec, n) => rec.index === 0 ? refused() : answered(n === 1 ? 'Fine.' : 'Still fine.'));
    const run = 'run-r3';
    await collect(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: run });
    await tick(); await tick();
    A.eq(spawns.length, 2, 'the retry spawned a second child');
    A.ok(spawns[1].child.pid !== spawns[0].child.pid, 'with a different pid (' + spawns[0].child.pid + ' -> ' + spawns[1].child.pid + ')');
    A.ok(spawns[0].killed && spawns[0].treeKilled, 'the flagged child was killed (whole tree)');
    A.eq(spawns[0].inputs.length, 1, 'the flagged child got the turn once and nothing after it');
    A.ok(JSON.stringify(spawns[1].inputs[0]).includes('Hello there.'), 'the new child got the SAME turn, as a whole transcript');
    A.eq(p.persistStats().closed.refusal, 1, 'the flagged child closed as refusal');
    // the next turn of the run rides the NEW child, never the flagged one
    const evs = await collect(p, { model: 'sonnet', messages: ASK.concat([{ role: 'assistant', content: 'Fine.' }, { role: 'user', content: 'And now?' }]), tools: TOOLS, runId: run });
    A.eq(textOf(evs), 'Still fine.', 'the next turn answered');
    A.eq([spawns.length, spawns[0].inputs.length, spawns[1].inputs.length], [2, 1, 2], 'the next turn was a delta on the new child; the flagged one got nothing');
    p.release(run);
  }

  // ---- 4. a refusal after text already reached the loop is not resent (it would duplicate the shown text) ----
  {
    const { p, spawns } = make(() => ({ lines: [init(), delta('Partial'), result(REFUSAL, { is_error: true })] }));
    const e = await failure(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-r4' });
    A.eq([classifyApiError(e).reason, spawns.length], ['content_policy_blocked', 1], 'shown text: final content_policy_blocked, no resend');
  }

  // ---- 5. any other failure is untouched: no retry here ----
  {
    const { p, spawns } = make(() => ({ lines: [init(), result('boom', { is_error: true })] }));
    const e = await failure(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-r5' });
    A.eq([e && e.message, spawns.length], ['Claude Code error: boom', 1], 'a generic CLI error is thrown as before, one child');
  }

  A.report('claude-cli-refusal-retry.test');
})().catch(e => { console.log('FAIL: claude-cli-refusal-retry.test threw -- ' + (e && e.stack || e)); process.exit(1); });
