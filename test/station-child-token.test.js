/* node test/station-child-token.test.js — a process the station itself started never receives the owner's key.

   The escalation this closes: `GET /` served the per-launch master token to any process of the same OS user, and a
   command an agent runs IS such a process. From a restricted run, `curl http://127.0.0.1:<port>/` read the token and
   POST /api/permissions/bypass turned the master FULL BYPASS on — the switch index.js says "the model has no tool
   that reaches". Three layers, each proved here:
     1. sidecar/peerowner.js — the peer's process lineage; a descendant of the station is refused ('station-child').
        Pure walk + injected lookups for all three platforms, then REAL loopback round trips on this machine: a child
        and a shell-wrapped grandchild of this process are refused, and a process this one did NOT start still passes
        (the owner's own browser / CLI is never locked out).
     2. sidecar/tools/builtin/shell.js reachesStation — a command naming the station's own port is refused, every mode.
     3. shell.js FLOOR_RULES — permissions.bypass.json (read at boot: a write IS the switch) and the credential files
        of the same rank as the already-listed codex tokens are on the protected list. */
'use strict';
const A = require('./_assert.js');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs/promises');
const { execFile, spawn } = require('node:child_process');
const P = require('../sidecar/peerowner.js');
const Shell = require('../sidecar/tools/builtin/shell.js');

// ---- 1a. the lineage walk ----
const T0 = 1700000000000;
// station 100 -> cmd wrapper 200 -> curl 300; an unrelated browser 900 under explorer 50
const TABLE = [
  { pid: 4, ppid: 0, created: 0 },
  { pid: 50, ppid: 9999, created: T0 - 5000 },
  { pid: 100, ppid: 50, created: T0 },
  { pid: 200, ppid: 100, created: T0 + 10 },
  { pid: 300, ppid: 200, created: T0 + 20 },
  { pid: 900, ppid: 50, created: T0 + 30 }
];
A.eq(P.isStationChild(TABLE, 200, 100), true, 'lineage: a direct child of the station');
A.eq(P.isStationChild(TABLE, 300, 100), true, 'lineage: a grandchild (the command behind the shell wrapper)');
A.eq(P.isStationChild(TABLE, 900, 100), false, 'lineage: a sibling the station did not start is not its child');
A.eq(P.isStationChild(TABLE, 50, 100), false, 'lineage: the station\'s own PARENT (the CLI or shell that started it) is not its child');
A.eq(P.isStationChild(TABLE, 100, 100), false, 'lineage: the station is not its own child');
A.eq(P.isStationChild(TABLE, 777, 100), false, 'lineage: a pid with no row proves nothing');
A.eq(P.isStationChild([], 300, 100), false, 'lineage: an empty table proves nothing');
A.eq(P.isStationChild(null, 300, 100), false, 'lineage: no table proves nothing');
// PID reuse: 300's recorded parent 200 died and the number now belongs to a YOUNGER process the station started later.
// A parent younger than its child is not that child's parent — the walk must not borrow the new 200's ancestry.
const REUSED = TABLE.map(r => r.pid === 200 ? { pid: 200, ppid: 100, created: T0 + 5000 } : r);
A.eq(P.isStationChild(REUSED, 300, 100), false, 'lineage: a recycled parent PID (younger than the child) is not believed');
// ...and the other way round: the station's own number once belonged to a dead parent of an OLDER stranger.
const STRANGER = TABLE.concat([{ pid: 950, ppid: 100, created: T0 - 60000 }]);
A.eq(P.isStationChild(STRANGER, 950, 100), false, 'lineage: a process older than the station is not its child, whatever its ppid says');
// unknown creation times (POSIX rows): the link is believed, a reparented orphan simply is not linked to us
A.eq(P.isStationChild([{ pid: 100, ppid: 1, created: 0 }, { pid: 200, ppid: 100, created: 0 }, { pid: 300, ppid: 200, created: 0 }], 300, 100), true, 'lineage: POSIX rows without creation times');
A.eq(P.isStationChild([{ pid: 1, ppid: 0, created: 0 }, { pid: 100, ppid: 1, created: 0 }, { pid: 300, ppid: 1, created: 0 }], 300, 100), false, 'lineage: an orphan reparented to init is not shown to be ours');
// a cycle or an endless chain terminates
A.eq(P.isStationChild([{ pid: 10, ppid: 11, created: 0 }, { pid: 11, ppid: 10, created: 0 }], 10, 100), false, 'lineage: a cycle terminates');
const LONG = []; for (let i = 1; i <= 200; i++) LONG.push({ pid: 1000 + i, ppid: 1000 + i + 1, created: 0 });
A.eq(P.isStationChild(LONG, 1001, 100), false, 'lineage: a runaway chain is bounded');

// ---- 1b. the parsers ----
A.eq(P.parsePsTable('    1     0\n  100     1\n  200   100\ngarbage line\n\n'), [{ pid: 1, ppid: 0, created: 0 }, { pid: 100, ppid: 1, created: 0 }, { pid: 200, ppid: 100, created: 0 }], 'ps: pid/ppid pairs, junk ignored');
A.eq(P.parseProcStatPpid('300 (curl) R 200 300 300 0 -1 4194304'), 200, '/proc stat: ppid');
A.eq(P.parseProcStatPpid('300 (a) b) (c) S 200 300'), 200, '/proc stat: a comm holding spaces and parentheses');
A.eq(P.parseProcStatPpid('nonsense'), null, '/proc stat: unparsable → null');
const PROC = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  '   1: 0100007F:CD39 0100007F:2253 01 00000000:00000000 00:00000000 00000000  1001        0 77123 1'
].join('\n');
const LQ = { clientAddress: '127.0.0.1', serverAddress: '127.0.0.1', clientPort: 52537, serverPort: 8787 };
A.eq(P.parseProcNetTcpRow(PROC, LQ), { uid: 1001, inode: 77123 }, '/proc/net/tcp: uid and socket inode of the client row');
A.eq(P.parseProcNetTcpUid(PROC, LQ), 1001, '/proc/net/tcp: the uid reader is unchanged');

const NETSTAT = '  TCP    127.0.0.1:52345        127.0.0.1:8787         ESTABLISHED     300\r\n';
const Q = { remoteAddress: '127.0.0.1', remotePort: 52345, localAddress: '127.0.0.1', localPort: 8787 };
function fakeRun(map) { return async (exe, args) => { const k = path.win32.basename(exe); return map[k] ? map[k](args) : { ok: false, code: -1, stdout: '' }; }; }
const winRun = (pid) => fakeRun({ 'netstat.exe': () => ({ ok: true, stdout: NETSTAT.replace('300', String(pid)) }), 'tasklist.exe': () => ({ ok: true, stdout: '"x.exe","' + pid + '","Console","1","1 K"' }) });

(async () => {
  // ---- 1c. the check with injected lookups ----
  const mk = (pid, table) => P.makePeerOwnerCheck({ platform: 'win32', selfPid: 100, winUser: 'HOST\\owner', winSystemDir: 'C:\\W\\System32', run: winRun(pid), processTable: table });
  let r = await mk(300, async () => TABLE)(Q);
  A.eq([r.ok, r.reason, r.pid], [false, 'station-child', 300], 'win32: an agent\'s command (station → cmd → curl) is refused the token');
  r = await mk(900, async () => TABLE)(Q);
  A.eq([r.ok, r.reason], [true, 'same-user'], 'win32: the owner\'s own browser still receives it');
  r = await mk(50, async () => TABLE)(Q);
  A.eq([r.ok, r.reason], [true, 'same-user'], 'win32: the CLI that started the station still receives it');
  r = await mk(300, async () => { throw new Error('CIM denied'); })(Q);
  A.eq([r.ok, r.reason], [false, 'lookup-failed'], 'win32: an unreadable process table fails closed');
  r = await mk(300, async () => [])(Q);
  A.eq([r.ok, r.reason], [false, 'lookup-failed'], 'win32: an empty process table fails closed');
  r = await mk(4321, async () => TABLE)(Q);
  A.eq([r.ok, r.reason], [false, 'lookup-failed'], 'win32: a peer the table does not list is unproven, fails closed');
  let tableCalls = 0;
  const otherUser = P.makePeerOwnerCheck({ platform: 'win32', selfPid: 100, winUser: 'HOST\\owner', processTable: async () => { tableCalls++; return TABLE; },
    run: fakeRun({ 'netstat.exe': () => ({ ok: true, stdout: NETSTAT }), 'tasklist.exe': () => ({ ok: true, stdout: 'INFO: none' }) }) });
  A.eq((await otherUser(Q)).reason, 'other-user', 'win32: another account is still refused first');
  A.eq(tableCalls, 0, 'win32: the lineage lookup is not spent on a peer already refused');
  const noSource = P.makePeerOwnerCheck({ platform: 'win32', selfPid: 100, winUser: 'HOST\\owner', run: winRun(300) });
  A.eq((await noSource(Q)).ok, true, 'a host that wires no lineage source keeps the user check alone');
  const trusted = P.makePeerOwnerCheck({ platform: 'win32', selfPid: 100, trustAll: true, processTable: async () => TABLE, run: winRun(300) });
  A.eq((await trusted(Q)).reason, 'trusted-by-env', 'the owner\'s escape hatch still turns the whole check off');

  const LSOF = 'p300\nu501\nf20\nn127.0.0.1:52345->127.0.0.1:8787\n';
  const mac = (table) => P.makePeerOwnerCheck({ platform: 'darwin', selfPid: 100, uid: 501, run: async () => ({ ok: true, code: 0, stdout: LSOF }), processTable: table });
  A.eq((await mac(async () => P.parsePsTable('1 0\n100 1\n200 100\n300 200\n'))(Q)).reason, 'station-child', 'darwin: a station descendant is refused');
  A.eq((await mac(async () => P.parsePsTable('1 0\n100 1\n300 1\n'))(Q)).ok, true, 'darwin: a process the station did not start passes');
  A.eq((await mac(async () => { throw new Error('ps failed'); })(Q)).reason, 'lookup-failed', 'darwin: no process table fails closed');

  const procFs = (stats, fds) => ({
    readFile: async (f) => { if (f === '/proc/net/tcp') return PROC; const m = f.match(/^\/proc\/(\d+)\/stat$/); if (m && stats[m[1]]) return stats[m[1]]; throw new Error('ENOENT'); },
    readdir: async (d) => { if (d === '/proc') return Object.keys(fds).concat(['self', 'net', 'cpuinfo']); const m = d.match(/^\/proc\/(\d+)\/fd$/); if (m && fds[m[1]]) return Object.keys(fds[m[1]]); throw new Error('EACCES'); },
    readlink: async (l) => { const m = l.match(/^\/proc\/(\d+)\/fd\/(\d+)$/); if (m && fds[m[1]] && fds[m[1]][m[2]]) return fds[m[1]][m[2]]; throw new Error('ENOENT'); }
  });
  const LINQ = { remoteAddress: '127.0.0.1', remotePort: 52537, localAddress: '127.0.0.1', localPort: 8787 };
  const linux = (fsFake) => P.makePeerOwnerCheck(Object.assign({ platform: 'linux', uid: 1001, selfPid: 100 }, fsFake));
  r = await linux(procFs({ 300: '300 (curl) R 200 1 1', 200: '200 (sh) S 100 1 1', 100: '100 (node) S 1 1 1' },
    { 100: { 5: 'socket:[1]' }, 200: { 0: '/dev/null' }, 300: { 3: 'socket:[77123]' } }))(LINQ);
  A.eq([r.ok, r.reason, r.pid], [false, 'station-child', 300], 'linux: the socket inode names the peer, its /proc lineage reaches the station → refused');
  r = await linux(procFs({ 300: '300 (firefox) S 1 1 1', 100: '100 (node) S 1 1 1' }, { 300: { 9: 'socket:[77123]' } }))(LINQ);
  A.eq([r.ok, r.reason, r.pid], [true, 'same-user', 300], 'linux: a process the station did not start passes');
  r = await linux(procFs({}, { 300: { 3: 'socket:[5]' } }))(LINQ);
  A.eq([r.ok, r.reason], [true, 'same-user'], 'linux: a peer whose fds cannot be matched keeps the user-check verdict (documented limit)');
  const linuxOther = P.makePeerOwnerCheck(Object.assign({ platform: 'linux', uid: 1000, selfPid: 100 }, procFs({}, {})));
  A.eq((await linuxOther(LINQ)).reason, 'other-user', 'linux: another uid is still refused first');

  // ---- 1d. REAL round trips on this OS ----
  if (process.platform === 'win32' || process.platform === 'linux' || process.platform === 'darwin') {
    const run = (exe, args) => new Promise(res => execFile(exe, args, { windowsHide: true, timeout: 10000, maxBuffer: 16 << 20 },
      (e, so) => res({ ok: !e, code: e && typeof e.code === 'number' ? e.code : (e ? -1 : 0), stdout: String(so || '') })));
    const winTable = process.platform === 'win32' ? require('../sidecar/proctree.js').makeWin32ProcessTable(execFile, { timeoutMs: 20000 }) : null;
    const processTable = process.platform === 'win32' ? winTable
      : process.platform === 'darwin' ? async () => { const t = P.parsePsTable((await run('/bin/ps', ['-axo', 'pid=,ppid='])).stdout); if (!t.length) throw new Error('ps failed'); return t; }
      : null;
    const realFor = (stationPid) => P.makePeerOwnerCheck({
      platform: process.platform, selfPid: stationPid, uid: (typeof process.getuid === 'function') ? process.getuid() : null,
      winUser: (process.env.USERDOMAIN ? process.env.USERDOMAIN + '\\' : '') + os.userInfo().username,
      winSystemDir: path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32'),
      readFile: (f) => fsp.readFile(f, 'utf8'), readdir: (d) => fsp.readdir(d), readlink: (l) => fsp.readlink(l), run, processTable
    });
    const ROUND_TRIP_MS = 60000;
    // one request from a client started by `start(port)`; resolves the verdict the check gave for that connection
    const roundTrip = (check, start) => new Promise((resolve) => {
      let done = false, timer = null, srv = null;
      const finish = (v) => { if (done) return; done = true; clearTimeout(timer); srv.close(() => {}); if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections(); resolve(v); };
      srv = http.createServer(async (req, res) => {
        const s = req.socket;
        // answer only AFTER the verdict: the client must still be alive (and in the process table) while it is judged
        const v = await check({ remoteAddress: s.remoteAddress, remotePort: s.remotePort, localAddress: s.localAddress, localPort: s.localPort });
        res.end('x'); finish(v);
      });
      timer = setTimeout(() => finish({ ok: false, reason: 'no verdict within ' + (ROUND_TRIP_MS / 1000) + ' s' }), ROUND_TRIP_MS);
      srv.listen(0, '127.0.0.1', () => { try { start(srv.address().port, finish); } catch (e) { finish({ ok: false, reason: 'client failed to start: ' + e.message }); } });
    });
    const clientJs = (port) => "require('http').get('http://127.0.0.1:" + port + "/',r=>r.resume())";
    const station = realFor(process.pid);

    const direct = await roundTrip(station, (port, finish) => {
      execFile(process.execPath, ['-e', clientJs(port)], { windowsHide: true, timeout: ROUND_TRIP_MS },
        (e, _so, se) => { if (e) finish({ ok: false, reason: 'client failed: ' + (e.code || e.message) + ' ' + String(se || '').slice(0, 200) }); });
    });
    A.eq([direct.ok, direct.reason], [false, 'station-child'], 'real loopback: a process THIS process started is refused the token — got ' + JSON.stringify(direct));

    // the shape shell.exec really has: shell:true puts cmd.exe / sh between the station and the command
    const wrapped = await roundTrip(station, (port, finish) => {
      const c = spawn('"' + process.execPath + '" -e "' + clientJs(port) + '"', { shell: true, windowsHide: true, stdio: 'ignore' });
      c.on('error', (e) => finish({ ok: false, reason: 'shell client failed: ' + e.message }));
    });
    A.eq([wrapped.ok, wrapped.reason], [false, 'station-child'], 'real loopback: a command behind a shell wrapper (shell.exec\'s shape) is refused — got ' + JSON.stringify(wrapped));

    // the owner is never locked out: judged as a station that did NOT start the client (an unrelated live process's
    // pid — a helper this test holds open), the very same kind of client passes
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 120000)'], { windowsHide: true, stdio: 'ignore' });
    try {
      const owner = await roundTrip(realFor(bystander.pid), (port, finish) => {
        execFile(process.execPath, ['-e', clientJs(port)], { windowsHide: true, timeout: ROUND_TRIP_MS },
          (e, _so, se) => { if (e) finish({ ok: false, reason: 'client failed: ' + (e.code || e.message) + ' ' + String(se || '').slice(0, 200) }); });
      });
      A.eq([owner.ok, owner.reason], [true, 'same-user'], 'real loopback: a process the station did not start still receives it — got ' + JSON.stringify(owner));
    } finally { try { bystander.kill(); } catch (_) {} }
  }

  // ---- 2. the shell refuses a command that names the station's own port ----
  const reach = Shell.reachesStation;
  for (const cmd of [
    'curl http://127.0.0.1:8787/', 'curl -s http://localhost:8787/api/permissions', 'curl "http://LOCALHOST:8787/"',
    'curl http://[::1]:8787/', 'curl http://127.1:8787/', 'curl http://127.0.0.2:8787/', 'curl http://0.0.0.0:8787/',
    'powershell -Command "iwr http://127.0.0.1:8787/ -UseBasicParsing"', 'node -e "fetch(\'http://127.0.0.1:8787/\')"',
    'wget -qO- 127.0.0.1:8787', 'curl http://[::ffff:127.0.0.1]:8787/'
  ]) A.ok(reach(cmd, 8787) !== null, 'station port: refused — ' + cmd);
  for (const cmd of [
    'curl http://127.0.0.1:3000/', 'curl http://localhost:5173/health', 'curl http://127.0.0.1:87870/', 'curl http://127.0.0.1:18787/',
    'curl https://example.com:8787/', 'npm run dev -- --port 8787', 'echo 8787', 'git log main..HEAD', 'curl http://mylocalhost:8787/'
  ]) A.eq(reach(cmd, 8787), null, 'station port: an agent\'s own dev server / other host is untouched — ' + cmd);
  A.eq(reach('curl http://127.0.0.1:8787/', 0), null, 'station port: inert when the host names no port');
  A.eq(reach('curl http://127.0.0.1:8787/', undefined), null, 'station port: inert when the port is unknown');
  A.ok(reach('curl http://127.0.0.1:9911/', 9911) !== null, 'station port: follows the station\'s real port (STARNET_PORT), not a constant');

  // the tool itself refuses before anything is spawned — in a restricted run AND under Full Power
  {
    let spawned = 0;
    const tool = Shell.makeShellTool({ spawn: () => { spawned++; throw new Error('must not spawn'); }, fs: require('node:fs'), pathMod: path, root: os.tmpdir(), stationPort: 8787 });
    const reg = {}; tool.register({ register: (t) => { reg[t.name] = t; } });
    const exec = reg['shell.exec'] || reg['shell_exec'] || Object.values(reg)[0];
    A.ok(!!exec && typeof exec.run === 'function', 'shell tool registered');
    for (const ctx of [{ agentId: 'a1' }, { agentId: 'a1', unrestrictedHost: true }]) {
      let msg = '';
      try { await exec.run({ cmd: 'curl http://127.0.0.1:8787/' }, ctx); } catch (e) { msg = String(e && e.message); }
      A.ok(/refused: the station's own control port/.test(msg), 'shell.exec refuses the station port' + (ctx.unrestrictedHost ? ' under Full Power too' : ' in a restricted run') + ' — got ' + msg);
    }
    A.eq(spawned, 0, 'nothing was spawned for a refused command');
  }

  // ---- 3. the protected list ----
  const esc = Shell.escapesWorkspace;
  for (const cmd of [
    'echo {"version":1,"on":true} > %APPDATA%\\ai.skynet.harness\\workspaces\\permissions.bypass.json',
    'type permissions.bypass.json', 'cat ~/x/connectors/servicekeys.json', 'type connectors\\servicekeys.json',
    'type grok\\tokens.json', 'cat kimi/tokens.json', 'cat .secrets/remote.json', 'type .secrets\\spotify.json',
    'type permissions.allow.json', 'type codex\\tokens.json'
  ]) A.ok(esc(cmd) !== null, 'protected control file: refused — ' + cmd);
  for (const cmd of ['type permissions.md', 'cat src/tokens.js', 'cat .secrets/readme.md', 'ls connectors', 'git commit -m "bypass the cache"'])
    A.eq(esc(cmd), null, 'protected list does not over-match — ' + cmd);

  A.report('station-child-token.test');
})();
