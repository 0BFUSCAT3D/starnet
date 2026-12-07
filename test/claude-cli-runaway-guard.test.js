/* node test/claude-cli-runaway-guard.test.js — the RUNAWAY OUTPUT GUARD in sidecar/providers/claude-cli.js (release 0.15.8).

   `claude -p` runs with no tools, so a model can write the tool results it never received for minutes: run ed822d70 hit
   tokensOut 128,000 on fabricated <tool_result> / transcript text, and run d9178886 streamed a pseudo-call named
   tool_result until the loop killed it as tool_args_runaway (207 KB). The adapter now stops the child on the delta that
   opens a <tool_result> block (or a call named tool_result), caps one turn's output (STARNET_CLI_MAX_TURN_OUTPUT_TOKENS),
   and resends the turn ONCE on a fresh child through the safeguards-refusal retry loop; a second runaway is a clean,
   non-retryable failure. Prose that only names tool_result is never stopped.
   A fake CLI stands in for `claude` (no real process), the same stream-json fake as claude-cli-refusal-retry.test.js. */
'use strict';
const A = require('./_assert.js');
const { EventEmitter } = require('events');
const { makeClaudeCliProvider, _internals } = require('../sidecar/providers/claude-cli.js');
const { classifyApiError } = require('../sidecar/providers/errorClass.js');
const failopen = require('../sidecar/failopen.js');

function fakeCli(script) {
  const spawns = [];
  function spawn(file, args, opts) {
    const child = new EventEmitter();
    const pipe = () => { const s = new EventEmitter(); s.setEncoding = () => {}; return s; };
    child.stdout = pipe(); child.stderr = pipe();
    child.pid = 8000 + spawns.length; child.exitCode = null;
    const exit = code => { if (child.exitCode != null) return; child.exitCode = code; child.emit('exit', code); child.emit('close', code); };
    if (file === 'taskkill') {
      const target = spawns.find(r => String(r.child.pid) === args[1]);
      if (target) { target.treeKilled = true; target.child.kill(); }
      setImmediate(() => exit(0));
      child.kill = () => exit(null);
      return child;
    }
    const rec = { file, args, opts, inputs: [], killed: false, treeKilled: false, ended: false, child, index: spawns.length, emitted: 0 };
    spawns.push(rec);
    child.kill = () => { rec.killed = true; exit(null); };
    const emit = l => { if (child.exitCode == null) { rec.emitted++; child.stdout.emit('data', (typeof l === 'string' ? l : JSON.stringify(l)) + '\n'); } };
    // lines go out one per tick, so a kill really does cut the rest of a stream off
    const play = (lines, after) => { let i = 0; const next = () => { if (child.exitCode != null) return; if (i < lines.length) { emit(lines[i++]); setImmediate(next); } else if (after) after(); }; setImmediate(next); };
    child.stdin = {
      on() {},
      write(line) {
        const msg = JSON.parse(line); rec.inputs.push(msg);
        const s = script(rec, rec.inputs.length, msg) || {};
        play(s.lines || [], null);   // a persistent child stays alive after its lines (a runaway never ends)
        return true;
      },
      end(text) {
        rec.ended = true;
        if (text) { rec.stdinText = text; const s = script(rec, 1, { text }) || {}; play(s.lines || [], () => exit(0)); }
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
  const p = makeClaudeCliProvider(Object.assign({ spawn: f.spawn, fs: fakeFs, bin: 'claude.exe', env: { PATH: '' }, platform: 'win32', persistEndGraceMs: 200, idleMs: 60000 }, extra || {}));
  return { p, spawns: f.spawns };
};
const init = src => ({ type: 'system', subtype: 'init', apiKeySource: src || 'none', tools: [] });
const delta = text => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
const USAGE = { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 20, output_tokens: 7 };
const result = (text, extra) => Object.assign({ type: 'result', subtype: 'success', is_error: false, result: text, stop_reason: 'end_turn', total_cost_usd: 0, usage: USAGE }, extra || {});
const answered = text => ({ lines: [init(), delta(text), result(text)] });
// a fabricated result block, then more of the same; the turn never ends on its own (no result line)
const FABRICATED = ['<tool_result id="call_1">\n', '{"ok":true,"content":"', 'x'.repeat(2000), '"}\n</tool_result>\n', 'Next I will '];
const fabricates = () => ({ lines: [init()].concat(FABRICATED.map(delta)) });
const TOOLS = [
  { type: 'function', function: { name: 'fs_read', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
  { type: 'function', function: { name: 'fs_write', description: 'write a file', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } } }
];
const SYS = { role: 'system', content: 'You are the test agent.' };
const ASK = [SYS, { role: 'user', content: 'Hello there.' }];

async function collect(p, req) { const out = []; for await (const e of p.stream(req)) out.push(e); return out; }
async function failure(p, req) { try { await collect(p, req); return null; } catch (e) { return e; } }
const textOf = evs => evs.filter(e => e.type === 'text').map(e => e.delta).join('');
const tick = () => new Promise(r => setImmediate(r));
const retryCount = () => failopen.counts()['claudecli.provider_runaway_retry'] || 0;

(async () => {
  // ---- 0. the watcher: a tag at a line start (split across deltas) trips it; a mention, code or a fence does not ----
  {
    const w = _internals.makeResultTagWatch();
    A.eq([w.push('Checking now.\n<tool_'), w.push('result id="1">')], [false, true], 'a <tool_result> opened at a line start trips, even split across deltas');
    const c = _internals.makeResultTagWatch();
    A.eq(c.push('done\n</tool_result>'), true, 'a closing </tool_result> at a line start trips too');
    const prose = _internals.makeResultTagWatch();
    A.eq([prose.push('Each tool_result comes back after a call.\n'), prose.push('Results arrive as <tool_result> blocks, '), prose.push('and `<tool_result>` is shown in code.\n'),
      prose.push('```\n<tool_result id="x">\n```\n'), prose.push('tool_results are not mine to write.')], [false, false, false, false, false], 'mentions, inline code and fenced examples never trip');
    A.eq(_internals.RUNAWAY_CAP_DEFAULT, 64000, 'default per-turn cap is 64,000 tokens (run dacb0c14: a clean 46,788-token fs_write turn must fit)');
    A.eq([_internals.RUNAWAY_CAP_ENV, _internals.RUNAWAY_CAP_ENV_ALIAS], ['STARNET_CLI_MAX_TURN_OUTPUT_TOKENS', 'SKYNET_CLI_MAX_TURN_OUTPUT_TOKENS'], 'override env var and its back-compat alias');
  }

  // ---- 1. stream abort on <tool_result> text: the child is killed within the stream, the turn resent once (persistent) ----
  {
    const before = retryCount();
    const { p, spawns } = make(rec => rec.index === 0 ? fabricates() : answered('Here is the real answer.'));
    const t0 = Date.now();
    const evs = await collect(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g1' });
    const ms = Date.now() - t0;
    A.ok(ms < 2000, 'the runaway ended within seconds, not at the 60 s idle watchdog (' + ms + ' ms)');
    A.eq(textOf(evs), 'Here is the real answer.', 'only the fresh child\'s reply reached the loop; no fabricated text');
    A.eq(evs.filter(e => e.type === 'done').length, 1, 'exactly one done');
    await tick(); await tick();
    A.eq(spawns.length, 2, 'the resend ran on a second child');
    A.ok(spawns[0].killed && spawns[0].treeKilled, 'the runaway child was killed (whole tree)');
    A.ok(spawns[0].emitted < 1 + FABRICATED.length, 'the runaway child was cut off before it finished streaming (' + spawns[0].emitted + ' of ' + (1 + FABRICATED.length) + ' lines)');
    A.ok(spawns[1].child.pid !== spawns[0].child.pid, 'with a different pid');
    A.ok(JSON.stringify(spawns[1].inputs[0]).includes('Hello there.'), 'the fresh child got the SAME turn');
    const st = p.persistStats();
    A.eq(st.closed.runaway, 1, 'the runaway child closed as runaway');
    A.eq(st.runawayRetries, [{ type: 'provider_runaway_retry', runId: 'run-g1', attempt: 1, oldPid: spawns[0].child.pid, kind: 'tool_result' }], 'the resend is on the record');
    A.eq(retryCount() - before, 1, 'and on the diagnostics tally (claudecli.provider_runaway_retry)');
    const usage = evs.filter(e => e.type === 'usage');
    A.eq(usage.length, 1, 'one usage event for the call');
    A.ok(usage[0].usage.completion_tokens > 7, 'that usage also books the runaway attempt\'s estimated output (' + usage[0].usage.completion_tokens + ' tokens)');
    p.release('run-g1');
  }

  // ---- 1b. the same on the one-shot path (persist off) ----
  {
    const { p, spawns } = make(rec => rec.index === 0 ? fabricates() : answered('One-shot answer.'), { persist: false });
    const evs = await collect(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g1b' });
    A.eq([textOf(evs), spawns.length], ['One-shot answer.', 2], 'one-shot: runaway stopped, a new child answered');
    A.ok(spawns[0].killed, 'one-shot: the runaway child was killed');
  }

  // ---- 2. a pseudo-call named tool_result (both call shapes) is a runaway ----
  {
    const invoke = [init(), delta('<function_calls>\n<invoke name="tool_result">\n<parameter name="content">'), delta('y'.repeat(3000))];
    const { p, spawns } = make(rec => rec.index === 0 ? { lines: invoke } : answered('Recovered.'));
    const evs = await collect(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g2' });
    A.eq([textOf(evs), spawns.length], ['Recovered.', 2], '<invoke name="tool_result"> stopped and resent');
    A.eq(evs.filter(e => e.type === 'tool_start').length, 0, 'no tool_start for the pseudo-call ever reached the loop');
    p.release('run-g2');
    const json = [init(), delta('<tool_call>{"name": "tool_result", "arguments": {"content": "'), delta('z'.repeat(3000))];
    const j = make(rec => rec.index === 0 ? { lines: json } : answered('Recovered again.'));
    const evj = await collect(j.p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g2b' });
    A.eq([textOf(evj), j.spawns.length], ['Recovered again.', 2], '<tool_call>{"name":"tool_result"} stopped and resent');
    j.p.release('run-g2b');
  }

  // ---- 3. the output cap: opts, the env var and its alias; a turn under the cap is untouched ----
  {
    const long = [init()].concat(Array.from({ length: 10 }, () => delta('word '.repeat(40))));   // 2,000 chars ~ 500 tokens, never ends
    const { p, spawns } = make(rec => rec.index === 0 ? { lines: long } : answered('Short now.'), { maxTurnOutputTokens: 100 });
    const evs = await failure(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g3' });
    // the long text streamed before the cap tripped, so this is the "after part of the reply had streamed" case
    A.ok(!!evs && evs.code === 'cli_output_runaway' && evs.runawayKind === 'output_cap', 'the cap stopped the turn: ' + (evs && evs.message));
    A.eq(spawns.length, 1, 'shown text is not resent');
    A.ok(spawns[0].killed, 'the capped child was killed');

    const env = make(() => ({ lines: [init(), delta('a'.repeat(1000))] }), { env: { PATH: '', STARNET_CLI_MAX_TURN_OUTPUT_TOKENS: '50' }, persist: false });
    const e1 = await failure(env.p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g3b' });
    A.eq([e1 && e1.runawayKind, env.spawns.length], ['output_cap', 2], 'STARNET_CLI_MAX_TURN_OUTPUT_TOKENS=50 caps the turn (nothing shown: one resend, then final)');

    const alias = make(() => ({ lines: [init(), delta('a'.repeat(1000))] }), { env: { PATH: '', SKYNET_CLI_MAX_TURN_OUTPUT_TOKENS: '50' }, persist: false });
    const e2 = await failure(alias.p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g3c' });
    A.eq(e2 && e2.runawayKind, 'output_cap', 'the SKYNET_ alias is honored');

    const off = make(() => answered('b'.repeat(1000)), { env: { PATH: '', STARNET_CLI_MAX_TURN_OUTPUT_TOKENS: '0' }, persist: false });
    const ok0 = await collect(off.p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g3d' });
    A.eq(textOf(ok0).length, 1000, '0 turns the cap off');

    const under = make(() => answered('c'.repeat(1000)), { maxTurnOutputTokens: 1000, persist: false });
    const ok1 = await collect(under.p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g3e' });
    A.eq([textOf(ok1).length, under.spawns.length], [1000, 1], 'a turn under the cap completes untouched');

    const usageCap = make(() => ({ lines: [init(), { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 5000 } } }] }), { maxTurnOutputTokens: 4000, persist: false });
    const e3 = await failure(usageCap.p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g3f' });
    A.eq(e3 && e3.runawayKind, 'output_cap', 'the stream\'s own output count is honored too');

    const think = make(() => ({ lines: [init(), { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 't'.repeat(1000) } } }] }), { maxTurnOutputTokens: 100, persist: false });
    const e4 = await failure(think.p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g3g' });
    A.eq(e4 && e4.runawayKind, 'output_cap', 'thinking output counts toward the cap');
  }

  // ---- 4. one retry, then a clean failure: never a third child, non-retryable, no credential rotation ----
  {
    const { p, spawns } = make(() => fabricates());
    const e = await failure(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g4' });
    A.ok(!!e, 'a second runaway fails the turn');
    A.eq([e && e.code, e && e.cliRunawayAttempts, e && e.runawayKind], ['cli_output_runaway', 2, 'tool_result'], 'failed on the second attempt as cli_output_runaway');
    A.ok(/again on a fresh session/.test(e && e.message) && /tool results it never received/.test(e && e.message), 'the message says what happened: ' + (e && e.message));
    const c = classifyApiError(e);
    A.eq([c.reason, c.retryable, c.shouldRotateCredential, c.shouldFallback], ['format_error', false, false, false], 'filed as a final format_error: the loop does not resend it or rotate the sign-in');
    A.eq(spawns.length, 2, 'bounded: exactly two children');
    await tick(); await tick();
    A.ok(spawns[0].killed && spawns[1].killed, 'both runaway children were killed');
    A.eq(p.persistStats().closed.runaway, 2, 'both closed as runaway');
    A.eq(p.persistStats().live, false, 'nothing left owned');
  }

  // ---- 5. a runaway after text reached the loop is not resent (it would duplicate the shown text) ----
  {
    const { p, spawns } = make(() => ({ lines: [init(), delta('Let me check that file.\n'), delta('<tool_result id="c1">\n'), delta('fake')] }));
    const e = await failure(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g5' });
    A.eq([e && e.code, e && e.cliRunawayAttempts, spawns.length], ['cli_output_runaway', 1, 1], 'shown text: final, no resend');
    A.ok(/after part of the reply had streamed/.test(e && e.message), 'and it says so');
  }

  // ---- 6. no false positive: prose that names tool_result, code that shows the tag, a real call that writes it ----
  {
    const prose = 'The tool_result for each call comes back from StarNet; I never write a tool_result myself.\n'
      + 'In this harness results arrive as <tool_result> blocks, and `<tool_result id="x">` is the shape.\n'
      + '```xml\n<tool_result id="example">\n  ok\n</tool_result>\n```\nThat is all.';
    const { p, spawns } = make(() => ({ lines: [init()].concat(prose.match(/[\s\S]{1,17}/g).map(delta), [result(prose)]) }));
    const evs = await collect(p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g6' });
    A.eq(textOf(evs), prose, 'the whole prose reply reached the loop unchanged');
    A.eq([spawns.length, p.persistStats().runawayRetries], [1, undefined], 'one child, no runaway resend');
    p.release('run-g6');

    const call = '<function_calls>\n<invoke name="fs_write">\n<parameter name="path">notes.md</parameter>\n<parameter name="content"># Format\n<tool_result id="1">\nok\n</tool_result>\n</parameter>\n</invoke>\n</function_calls>\n';
    const w = make(() => ({ lines: [init(), delta(call), result(call)] }), { persist: false });
    const evw = await collect(w.p, { model: 'sonnet', messages: ASK, tools: TOOLS, runId: 'run-g6b' });
    const starts = evw.filter(e => e.type === 'tool_start').map(e => e.name);
    const args = evw.filter(e => e.type === 'tool_args').map(e => e.chunk).join('');
    A.eq([starts, w.spawns.length], [['fs_write'], 1], 'a real call whose file holds a <tool_result> line runs, once');
    A.ok(args.includes('<tool_result id=\\"1\\">') || args.includes('<tool_result id="1">'), 'with its content intact');
  }

  A.report('claude-cli-runaway-guard.test');
})().catch(e => { console.log('FAIL: claude-cli-runaway-guard.test threw -- ' + (e && e.stack || e)); process.exit(1); });
