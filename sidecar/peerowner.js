/* sidecar/peerowner.js — WHO is on the other end of a loopback connection? (2026-10-10 security pass)

   Why this exists. The served page (`GET /`) carries the per-launch master token so the browser UI, the `starnet`
   CLI and the ACP/MCP bridges can authenticate. Loopback TCP has NO per-user access control: any process on the
   machine — including one running under a DIFFERENT OS account (a second Windows user, a sandbox account, another
   login on a shared Linux box) — could connect, read the page and act as the owner. The Host pin and Origin list
   stop websites; they never stopped other local accounts.

   The fix is the loopback equivalent of SO_PEERCRED: before the token is put into a response, find the process
   that owns the CLIENT end of this TCP connection and require that it runs as the same OS user as the sidecar.
     win32  : `netstat -ano` maps the client's (address, port) to a PID; `tasklist /FI "PID eq N" /FI "USERNAME eq
              <us>"` lists it only when it is ours (a non-admin cannot even read another account's process owner,
              so a foreign process never matches).
     linux  : /proc/net/tcp{,6} carries the owning uid of every socket directly.
     darwin : `lsof -F pufn` on the client port; lsof run as a non-root user cannot see another user's sockets, so a
              foreign client yields no row.
   FAIL CLOSED: anything we cannot prove (lookup error, timeout, connection not found, unknown platform) withholds
   the token — the page still loads, it just cannot drive the station. STARNET_TRUST_LOCAL_PEERS=1 is the owner's
   explicit escape hatch for an environment where the lookup cannot work (set in the owner's own process env —
   nothing a local stranger can reach).

   THE STATION'S OWN CHILDREN NEVER GET IT (reason 'station-child'). The token is the owner's authority: it flips the
   master bypass, approves plugins and hooks, adds connectors, trusts folders, pairs a phone. A command an agent runs
   (shell.exec, a background process, a terminal session, a plugin, the station browser) is a process of the same OS
   user, so the user check alone handed it the token: `curl http://127.0.0.1:<port>/` from an agent's shell, then
   POST /api/permissions/bypass, turned every guardrail off from inside a restricted run. After the user check, the
   peer's process LINEAGE is read (deps.processTable; on Linux /proc) and a peer that descends from this sidecar is
   refused. No station program needs the page token: the desktop page is keyed by the shell, and the CLI and the
   MCP/ACP bridges are started by the person or their editor, never by the station. A link in the chain counts only
   when the parent is not younger than the child, so a recycled PID is never taken for a parent.

   What this does NOT claim.
   - A process running as the SAME user that the station did NOT start still passes. Same-user isolation is the OS's
     job (see apiauth.js THREAT MODEL).
   - Lineage is read from parent links, so a command that DETACHES and outlives every ancestor between it and the
     station (Windows keeps a dead parent's PID; POSIX reparents to init) is no longer provably ours and passes. This
     closes the direct path and the forms a steered agent reaches for; the durable fix is the OS containment shell.js
     already names (a Job Object / restricted token the station can ask about).
   - Linux: the peer PID is found by matching the socket inode under /proc/<pid>/fd. A peer whose fds this user
     cannot read (a non-dumpable process, e.g. a sandboxed browser) has no PID to judge and keeps the old verdict.

     parseNetstatPid(text, { clientAddress, clientPort, serverAddress, serverPort }) -> pid | null
     tasklistListsPid(text, pid) -> boolean
     parseProcNetTcpUid(text, { clientAddress, clientPort, serverAddress, serverPort }) -> uid | null
     parseProcNetTcpRow(text, same) -> { uid, inode } | null
     parseLsofOwners(text, selfPid, query?) -> [{ pid, uid }]
     parsePsTable(text) -> [{ pid, ppid, created: 0 }]            (`ps -axo pid=,ppid=`)
     parseProcStatPpid(text) -> ppid | null                       (/proc/<pid>/stat)
     isStationChild(rows, peerPid, stationPid) -> boolean         rows: [{ pid, ppid, created }] (created 0 = unknown)
     makePeerOwnerCheck(deps) -> async ({ remoteAddress, remotePort, localAddress, localPort }) -> { ok, reason, pid? } */
'use strict';

function normAddr(a) {
  let s = String(a || '').trim();
  if (/^::ffff:/i.test(s)) s = s.slice(7);   // an IPv4-mapped peer on a dual-stack socket
  return s;
}
function endpointOf(addr, port) {
  const a = normAddr(addr);
  return (a.indexOf(':') >= 0 ? '[' + a + ']' : a) + ':' + Number(port);
}
// netstat prints `  TCP    127.0.0.1:52345   127.0.0.1:8787   ESTABLISHED   1234` — the state column is localized on
// some Windows builds, so only the two endpoints and the trailing PID are read.
function parseNetstatPid(text, q) {
  const local = endpointOf(q.clientAddress, q.clientPort).toLowerCase();
  const remote = endpointOf(q.serverAddress, q.serverPort).toLowerCase();
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const f = lines[i].trim().split(/\s+/);
    if (f.length < 4 || !/^tcp/i.test(f[0])) continue;
    if (String(f[1]).toLowerCase() !== local) continue;
    if (String(f[2]).toLowerCase() !== remote) continue;
    const pid = Number(f[f.length - 1]);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return null;
}
// tasklist /FO CSV /NH prints `"node.exe","1234","Console","1","50,212 K"` per match, or an INFO line (localized)
// when nothing matched — so a match is a CSV row whose second field is exactly the PID.
function tasklistListsPid(text, pid) {
  const want = '"' + Number(pid) + '"';
  return String(text || '').split(/\r?\n/).some(l => { const f = l.split(','); return f.length > 2 && f[1] === want; });
}
function hexPort(p) { return ('0000' + Number(p).toString(16).toUpperCase()).slice(-4); }
// Linux prints each 32-bit address word little-endian. Only loopback addresses are accepted;
// IPv4 sockets may live in tcp6 as IPv4-mapped addresses. Do not collapse ::1 into 127.0.0.1:
// the same ports can belong to different users on different local addresses.
function procLoopbackAddresses(address) {
  const a = normAddr(address).toLowerCase();
  if (a === '::1' || a === '0:0:0:0:0:0:0:1') return ['00000000000000000000000001000000'];
  const octets = a.split('.');
  if (octets.length !== 4 || octets[0] !== '127' || octets.some(v => !/^\d{1,3}$/.test(v) || Number(v) > 255)) return [];
  const hex = octets.reverse().map(v => Number(v).toString(16).padStart(2, '0')).join('').toUpperCase();
  return [hex, '0000000000000000FFFF0000' + hex];
}
// /proc/net/tcp row: `sl local_address rem_address st tx:rx tr:tm retrnsmt uid ...`, addresses as HEXADDR:HEXPORT.
// The client end is the row whose LOCAL port is the client's port and whose REMOTE port is ours, on loopback.
function parseProcNetTcpUid(text, q) { const r = parseProcNetTcpRow(text, q); return r ? r.uid : null; }
function parseProcNetTcpRow(text, q) {
  const cp = hexPort(q.clientPort), sp = hexPort(q.serverPort);
  const client = procLoopbackAddresses(q.clientAddress), server = procLoopbackAddresses(q.serverAddress);
  if (!client.length || !server.length) return null;
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const f = lines[i].trim().split(/\s+/);
    if (f.length < 8 || f[3] !== '01') continue;   // only this established connection, never a stale TIME_WAIT row
    const loc = String(f[1]).toUpperCase().split(':'), rem = String(f[2]).toUpperCase().split(':');
    if (loc.length !== 2 || rem.length !== 2 || loc[1] !== cp || rem[1] !== sp) continue;
    if (!client.includes(loc[0]) || !server.includes(rem[0])) continue;
    const uid = Number(f[7]), inode = Number(f[9]);
    if (Number.isInteger(uid) && uid >= 0) return { uid, inode: Number.isInteger(inode) && inode > 0 ? inode : 0 };
  }
  return null;
}
// `ps -axo pid=,ppid=` prints one `  pid  ppid` pair per line. POSIX never leaves a dangling parent (an orphan is
// reparented), so no creation time is needed to trust a link: created stays 0 = unknown.
function parsePsTable(text) {
  const rows = [];
  String(text || '').split(/\r?\n/).forEach(l => {
    const m = l.trim().match(/^(\d+)\s+(\d+)$/);
    if (m && Number(m[1]) > 0) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), created: 0 });
  });
  return rows;
}
// /proc/<pid>/stat is `pid (comm) state ppid ...`; comm may itself hold spaces and parentheses: read after the LAST ')'.
function parseProcStatPpid(text) {
  const s = String(text || ''), i = s.lastIndexOf(')');
  if (i < 0) return null;
  const f = s.slice(i + 1).trim().split(/\s+/);
  const ppid = Number(f[1]);
  return (f.length > 1 && Number.isInteger(ppid) && ppid >= 0) ? ppid : null;
}
/* Does peerPid descend from stationPid? Walk the parent links upward. A link child -> parent is believed only when the
   parent has a row and, where both creation times are known, the parent is not YOUNGER than the child (Windows keeps
   a dead parent's PID on its orphan, and that PID can be reused by a stranger). The walk stops at the first link it
   cannot believe: an unprovable ancestry is "not shown to be ours", never a guess. Bounded and cycle-safe. */
const MAX_LINEAGE = 64;
function isStationChild(rows, peerPid, stationPid) {
  const peer = Number(peerPid), station = Number(stationPid);
  if (!(peer > 0) || !(station > 0) || peer === station || !Array.isArray(rows)) return false;
  const byPid = new Map();
  for (const r of rows) if (r && Number(r.pid) > 0 && !byPid.has(Number(r.pid))) byPid.set(Number(r.pid), r);
  const seen = new Set();
  let cur = byPid.get(peer);
  for (let i = 0; cur && i < MAX_LINEAGE; i++) {
    if (seen.has(Number(cur.pid))) return false;
    seen.add(Number(cur.pid));
    const parent = byPid.get(Number(cur.ppid));
    if (!parent) return false;
    const pc = Number(parent.created) || 0, cc = Number(cur.created) || 0;
    if (pc > 0 && cc > 0 && pc > cc) return false;
    if (Number(parent.pid) === station) return true;
    cur = parent;
  }
  return false;
}
// `lsof -F pufn` groups process pid/uid and each socket's numeric local->remote name. A port filter alone
// can also list a same-port socket belonging to an unrelated process: require the exact connection.
function parseLsofOwners(text, selfPid, q) {
  const out = []; let cur = null;
  String(text || '').split(/\r?\n/).forEach(l => {
    if (l.charAt(0) === 'p') { cur = { pid: Number(l.slice(1)), uid: null, sockets: [] }; out.push(cur); }
    else if (l.charAt(0) === 'u' && cur) cur.uid = Number(l.slice(1));
    else if (l.charAt(0) === 'n' && cur) cur.sockets.push(l.slice(1));
  });
  const endpoint = v => {
    const m = String(v || '').match(/^(\[[^\]]+\]|[^:]+):(\d+)$/);
    return m ? endpointOf(m[1].replace(/^\[|\]$/g, ''), m[2]).toLowerCase() : '';
  };
  const matches = row => !q || row.sockets.some(name => {
    const pair = name.replace(/\s+\([^)]*\)$/, '').split('->');
    return pair.length === 2 && endpoint(pair[0]) === endpointOf(q.clientAddress, q.clientPort).toLowerCase()
      && endpoint(pair[1]) === endpointOf(q.serverAddress, q.serverPort).toLowerCase();
  });
  return out.filter(r => Number.isInteger(r.pid) && r.pid !== Number(selfPid) && Number.isInteger(r.uid) && matches(r))
    .map(r => ({ pid: r.pid, uid: r.uid }));
}

/* deps: { platform, run(exe, args) -> Promise<{ ok, stdout }>, readFile(path) -> Promise<string>, selfPid, uid,
           winUser, winSystemDir, trustAll,
           processTable() -> Promise<[{ pid, ppid, created }]>   win32/darwin lineage source; REJECTS when it cannot answer
           readdir(path) -> Promise<string[]>, readlink(path) -> Promise<string>   linux: socket inode -> pid }
   The lineage check runs only where its source is supplied (selfPid + processTable, or on Linux selfPid + readdir +
   readlink): a host that wires none keeps the user check alone.
   Check ownership for every request: a PID may be recycled for another user, so even a short-lived positive
   PID cache is not evidence about the current socket owner. */
function makePeerOwnerCheck(deps) {
  const d = deps || {};
  const platform = d.platform || process.platform;
  async function win(q) {
    const sys = d.winSystemDir || 'C:\\Windows\\System32';
    const ns = await d.run(sys + '\\netstat.exe', ['-ano']);
    if (!ns || !ns.ok) return { ok: false, reason: 'lookup-failed' };
    const pid = parseNetstatPid(ns.stdout, q);
    if (!pid) return { ok: false, reason: 'peer-not-found' };
    if (pid === Number(d.selfPid)) return { ok: true, reason: 'same-user', pid };
    if (!d.winUser) return { ok: false, reason: 'lookup-failed', pid };
    const tl = await d.run(sys + '\\tasklist.exe', ['/FI', 'PID eq ' + pid, '/FI', 'USERNAME eq ' + d.winUser, '/FO', 'CSV', '/NH']);
    if (!tl || !tl.ok) return { ok: false, reason: 'lookup-failed', pid };
    if (!tasklistListsPid(tl.stdout, pid)) return { ok: false, reason: 'other-user', pid };
    return lineage([pid]);
  }
  // The user check passed for these PIDs; now refuse the station's own descendants. FAIL CLOSED like the rest: a
  // table that cannot be read, or that does not list the peer, proves nothing.
  async function lineage(pids) {
    const pass = { ok: true, reason: 'same-user', pid: pids[0] };
    if (!(Number(d.selfPid) > 0) || typeof d.processTable !== 'function') return pass;
    let rows = null;
    try { rows = await d.processTable(); } catch (_) { rows = null; }
    if (!Array.isArray(rows) || !rows.length) return { ok: false, reason: 'lookup-failed', pid: pids[0] };
    for (const p of pids) {
      if (!rows.some(r => r && Number(r.pid) === Number(p))) return { ok: false, reason: 'lookup-failed', pid: p };
      if (isStationChild(rows, p, d.selfPid)) return { ok: false, reason: 'station-child', pid: p };
    }
    return pass;
  }
  // Linux: every process holding the peer socket (an inherited fd is held by more than one), by inode.
  async function linuxSocketPids(inode) {
    const want = 'socket:[' + inode + ']', out = [];
    let procs = []; try { procs = await d.readdir('/proc'); } catch (_) { return out; }
    for (const name of procs) {
      if (!/^\d+$/.test(name) || Number(name) === Number(d.selfPid)) continue;
      let fds = []; try { fds = await d.readdir('/proc/' + name + '/fd'); } catch (_) { continue; }
      for (const fd of fds) {
        let target = ''; try { target = await d.readlink('/proc/' + name + '/fd/' + fd); } catch (_) { continue; }
        if (target === want) { out.push(Number(name)); break; }
      }
    }
    return out;
  }
  async function linuxLineage(pid) {
    const rows = []; let cur = Number(pid);
    for (let i = 0; cur > 0 && i <= MAX_LINEAGE; i++) {
      let stat = ''; try { stat = await d.readFile('/proc/' + cur + '/stat'); } catch (_) { break; }
      const ppid = parseProcStatPpid(stat);
      if (ppid == null) break;
      rows.push({ pid: cur, ppid, created: 0 });
      cur = ppid;
    }
    return rows;
  }
  async function linux(q) {
    let row = null;
    for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
      let t = ''; try { t = await d.readFile(f); } catch (_) { t = ''; }
      row = parseProcNetTcpRow(t, q);
      if (row) break;
    }
    if (!row) return { ok: false, reason: 'peer-not-found' };
    if (row.uid !== Number(d.uid)) return { ok: false, reason: 'other-user' };
    const pass = { ok: true, reason: 'same-user' };
    if (!(Number(d.selfPid) > 0) || !row.inode || typeof d.readdir !== 'function' || typeof d.readlink !== 'function') return pass;
    const pids = await linuxSocketPids(row.inode);
    for (const p of pids) {
      if (isStationChild(await linuxLineage(p), p, d.selfPid)) return { ok: false, reason: 'station-child', pid: p };
    }
    if (pids.length) pass.pid = pids[0];
    return pass;
  }
  async function darwin(q) {
    const r = await d.run('/usr/sbin/lsof', ['-nP', '-iTCP:' + Number(q.clientPort), '-sTCP:ESTABLISHED', '-F', 'pufn']);
    // lsof exits 1 when it lists nothing — that is "no visible owner", not a tool failure
    const rows = parseLsofOwners(r && r.stdout, d.selfPid, q);
    if (!rows.length) return { ok: false, reason: (r && (r.ok || r.code === 1)) ? 'peer-not-found' : 'lookup-failed' };
    if (!rows.every(x => x.uid === Number(d.uid))) return { ok: false, reason: 'other-user', pid: rows[0].pid };
    return lineage(rows.map(x => x.pid));
  }

  return async function check(q) {
    if (d.trustAll) return { ok: true, reason: 'trusted-by-env' };
    const query = { clientAddress: q && q.remoteAddress, clientPort: q && q.remotePort, serverAddress: q && q.localAddress, serverPort: q && q.localPort };
    if (!query.clientPort || !query.serverPort) return { ok: false, reason: 'peer-not-found' };
    try {
      if (platform === 'win32') return await win(query);
      if (platform === 'linux') return await linux(query);
      if (platform === 'darwin') return await darwin(query);
      return { ok: false, reason: 'unsupported-platform' };
    } catch (_) { return { ok: false, reason: 'lookup-failed' }; }
  };
}

module.exports = { makePeerOwnerCheck, parseNetstatPid, tasklistListsPid, parseProcNetTcpUid, parseProcNetTcpRow, parseLsofOwners,
  parsePsTable, parseProcStatPpid, isStationChild, endpointOf };
