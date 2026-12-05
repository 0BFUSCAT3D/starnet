#!/usr/bin/env python3
"""
StarNet unattended integrate + test + rebuild + reinstall + relaunch (macOS).

What it does, in order (with --go):
  1. Preflight: repo, toolchain, required commits, disk space, Google registration source,
     current install. Refuses a --foreground --go launched from inside the app.
  2. INTEGRATE in a separate worktree on branch ship/0.15.6-crew-delegation (never main, never
     an existing worktree): base 08a66992b + merge --no-ff of 1b83dd8bd. A conflict aborts the
     merge, removes the worktree and the new branch, and exits 3.
     MANDATORY: the commit that gets built must contain both commits (merge-base --is-ancestor).
  3. npm ci in the integration tree, then the gate tests on the merged tree
     (crew-delegation + comms scroll regression; optional full fast/http gate with an explicit
     allowlist of known pre-existing failures). Any failure exits 3; the app is untouched.
  4. Stage the Google sign-in registration exactly where CI puts it
     (sidecar/mcp/google-client.json): CI's own staging script when the secret is in the
     environment, otherwise a byte copy of the registration the installed app ships.
  5. BUILD while the old app keeps running (shared CARGO_TARGET_DIR, so Rust is incremental).
     Verify the built bundle carries the Google registration. Log its signature.
  6. Wait for crew runs to be idle (quiet window). Busy -> exit 6, old app untouched,
     unless --wait keeps waiting.
  7. Quit the running app (AppleScript quit, then SIGTERM, then SIGKILL).
  8. Move /Applications/StarNet.app to a timestamped backup, install the new bundle with ditto.
  9. Launch it and prove boot: a new "spawn_sidecar ... listening=true" line in startup.log
     AND a 200 from http://127.0.0.1:<port>/api/health.
 10. If install or boot fails: restore the backup, relaunch it, prove it booted.

Every subprocess has a hard timeout enforced independently of its output (a silent hang is
killed with its whole process group). Every run, dry or not, writes a log file and a receipt
to ~/Library/Logs/StarNet-rebuild.

Station data (~/Library/Application Support/ai.skynet.harness) is never written. The script
only READS startup.log there to find the sidecar port. No sudo is ever used.

SIGNING: the local build has no Developer ID identity, so the installed app loses the
Developer ID signature (TeamIdentifier, hardened runtime). macOS may prompt once on first
launch. This is accepted for a local build; the script logs it and does not try to fix it.

Default is a dry run. Nothing changes without --go.
With --go it detaches into its own session first, so killing StarNet (which may be the
process that launched this script) does not kill the script.

Exit codes: 0 ok | 2 preflight refused | 3 integrate/test/build failed (old app untouched)
            4 new app failed, old app restored and booted | 5 restore FAILED
            6 crew runs active, refused to quit (old app untouched, build kept)
"""
import argparse
import collections
import datetime
import fcntl
import hashlib
import json
import os
import plistlib
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.request

HOME = os.path.expanduser("~")
REPO_DEFAULT = os.path.join(HOME, "Starnet")
WORKTREE_DEFAULT = os.path.join(HOME, "Starnet-wt", "ship-0.15.6")
SHIP_BRANCH = "ship/0.15.6-crew-delegation"
BASE_COMMIT = "08a66992b"     # feat/crew-delegation (crew-level delegation + 6 unreleased commits under it)
MERGE_COMMIT = "1b83dd8bd"    # fix/comms-scroll-snapback
PROTECTED_BRANCHES = ("main", "master")
# No git identity is configured on this machine; the merge commit needs one. Neutral and local on purpose.
MERGE_IDENTITY = ("StarNet rebuild script", "rebuild@localhost")

INSTALLED = "/Applications/StarNet.app"
BUNDLE_ID = "ai.skynet.harness"
EXE_REL = "Contents/MacOS/skynet-desktop"
GOOGLE_REL = os.path.join("sidecar", "mcp", "google-client.json")
INSTALLED_GOOGLE = os.path.join(INSTALLED, "Contents", "Resources", GOOGLE_REL)
APP_DATA = os.path.join(HOME, "Library", "Application Support", BUNDLE_ID)  # read-only for this script
STARTUP_LOG = os.path.join(APP_DATA, "startup.log")
LOG_DIR = os.path.join(HOME, "Library", "Logs", "StarNet-rebuild")
BACKUP_DIR = os.path.join(HOME, "StarNetBackups")
PORT_RE = re.compile(r"spawn_sidecar pid=\d+ port=(\d+) listening=true")
EXTRA_PATH = [os.path.join(HOME, ".cargo", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]

# Gate tests on the merged tree. These must pass; no allowlist applies to them.
REQUIRED_TESTS = ["test/crew-delegation.test.js", "test/comms-crew-card-scroll.test.js"]
# Full gate only (--full-gate): failures in exactly these files are known and pre-existing.
KNOWN_FAILURE_ALLOWLIST = ("test/cli-dashboard.test.js", "test/e2e.worker-project-files.test.js")
FULL_GATE_LISTS = (("test/fast.list", 4320000, 5400), ("test/http.list", 7020000, 7800))   # list, deadline ms, hard timeout s
LIST_FAIL_RE = re.compile(r": FAILED at step \d+: node (\S+)")
LIST_INCOMPLETE_RE = re.compile(r": (INTERRUPTED by|OUT OF TIME)")
RUST_ERROR_RE = re.compile(r"error\[E\d{4}\]|could not compile|error: linking with")

# Crew-activity heuristic (see crew_activity): model turns on the claude-cli provider are
# `claude -p ... stream-json` children of the sidecar; tools that run processes are children too.
CLAUDE_TURN_RE = re.compile(r"(^|/)claude\s(.*\s)?(-p|--print)\s.*stream-json")
BROWSER_RE = re.compile(r"/Google Chrome\.app/|/Chromium\.app/|chrome-headless|Google Chrome Helper")

EXIT_OK, EXIT_PREFLIGHT, EXIT_BUILD, EXIT_ROLLED_BACK, EXIT_RESTORE_FAILED, EXIT_BUSY = 0, 2, 3, 4, 5, 6

LOGFH = None   # tee target; None when stdout already is the log file (detached child)


def now():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def emit(text):
    sys.stdout.write(text)
    sys.stdout.flush()
    if LOGFH is not None:
        try:
            LOGFH.write(text)
            LOGFH.flush()
        except Exception:
            pass


def log(msg):
    emit("[%s] %s\n" % (now(), msg))


class Abort(Exception):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code


def env_with_path(extra=None):
    env = dict(os.environ)
    parts = env.get("PATH", "").split(":")
    env["PATH"] = ":".join([p for p in EXTRA_PATH if p not in parts] + [p for p in parts if p])
    env.pop("STARNET_REBUILD_CHILD", None)
    env.pop("STARNET_REBUILD_LOG", None)
    env.pop("STARNET_REBUILD_LAUNCHER_CHAIN", None)
    # git must never wait on a prompt or an editor in an unattended run
    env.update({"GIT_TERMINAL_PROMPT": "0", "GIT_EDITOR": "true", "GIT_MERGE_AUTOEDIT": "no"})
    if extra:
        env.update(extra)
    return env


def _kill_group(proc):
    for sig, grace in ((signal.SIGTERM, 5), (signal.SIGKILL, 5)):
        try:
            os.killpg(proc.pid, sig)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            proc.wait(timeout=grace)
            return
        except subprocess.TimeoutExpired:
            continue


def run(cmd, cwd=None, timeout=300, quiet=False, env=None, collect=None, full=False):
    """Run a command with a HARD timeout, stream output into the log, return (code, tail).

    The timeout is enforced by proc.wait(timeout=...) on the main thread while a reader thread
    drains output, so a command that prints nothing (an AppleScript dialog, a stalled build)
    is still killed on time. The child gets its own process group, and the whole group is
    killed on expiry (npm and tauri spawn grandchildren). collect=(regex, list) appends every
    matching output line to the list, beyond the bounded tail. full=True returns ALL output
    instead of the last 400 lines (for callers that parse it, e.g. ps, git).
    """
    if timeout is None or timeout <= 0:
        raise ValueError("run() requires a positive timeout: %s" % " ".join(cmd))
    if not quiet:
        log("$ " + " ".join(cmd) + ("   (in %s)" % cwd if cwd else "") + "   [timeout %ss]" % timeout)
    try:
        proc = subprocess.Popen(cmd, cwd=cwd, env=env_with_path(env), stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, text=True,
                                errors="replace", start_new_session=True)
    except OSError as exc:
        if not quiet:
            log("could not start %s: %s" % (cmd[0], exc))
        return 127, str(exc)
    tail = collections.deque(maxlen=None if full else 400)

    def pump():
        for line in proc.stdout:
            if not quiet:
                emit("    " + line)
            tail.append(line)
            if collect is not None and collect[0].search(line):
                collect[1].append(line.rstrip("\n"))

    reader = threading.Thread(target=pump, daemon=True)
    reader.start()
    try:
        code = proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        log("TIMEOUT after %ss, killing process group: %s" % (timeout, " ".join(cmd)))
        _kill_group(proc)
        code = 124
    reader.join(10)
    if reader.is_alive() and not quiet:
        log("note: output pipe is still held by a detached grandchild of %s; continuing" % cmd[0])
    return code, "".join(tail)


def which(name):
    return shutil.which(name, path=env_with_path()["PATH"])


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def bundle_version(app):
    try:
        with open(os.path.join(app, "Contents", "Info.plist"), "rb") as fh:
            return plistlib.load(fh).get("CFBundleShortVersionString")
    except Exception:
        return None


def ps_table():
    """[(pid, ppid, command)] for every process, or [] if ps failed."""
    code, out = run(["ps", "-axo", "pid=,ppid=,command="], timeout=20, quiet=True, full=True)
    rows = []
    if code != 0:
        return rows
    for line in out.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
            rows.append((int(parts[0]), int(parts[1]), parts[2] if len(parts) > 2 else ""))
    return rows


def ancestors_of(pid, rows):
    parent = {p: pp for p, pp, _ in rows}
    out, seen = [], set()
    while pid in parent and pid not in seen and pid > 1:
        seen.add(pid)
        pid = parent[pid]
        out.append(pid)
    return out


def descendants_of(roots, rows):
    kids = collections.defaultdict(list)
    for p, pp, _ in rows:
        kids[pp].append(p)
    out, stack = set(), list(roots)
    while stack:
        for k in kids.get(stack.pop(), []):
            if k not in out:
                out.add(k)
                stack.append(k)
    return out


def app_pids(app=INSTALLED):
    """PIDs of anything running from inside the bundle (desktop shell and its bundled node sidecar)."""
    me = {os.getpid(), os.getppid()}
    return [p for p, _, c in ps_table() if (app + "/Contents/") in c and p not in me]


def shell_running():
    return any((INSTALLED + "/" + EXE_REL) in c for _, _, c in ps_table())


def own_exclusions(rows):
    """Processes that are this script or launched it: never counted as crew activity."""
    me = os.getpid()
    ex = {me} | set(ancestors_of(me, rows)) | descendants_of([me], rows)
    for tok in os.environ.get("STARNET_REBUILD_LAUNCHER_CHAIN", "").split(","):
        if tok.strip().isdigit():
            ex.add(int(tok))
    return ex


def crew_activity(ignore_patterns):
    """Classify the app's descendant processes.

    HEURISTIC, stated plainly: the sidecar's own run table (/api/state, /api/subagents) needs the
    per-launch API token, which an outside script does not have and must not scrape. So activity is
    read from the process tree: a `claude -p ... stream-json` child is a model turn in progress, and
    any other non-browser child is a tool or background process. A run between turns shows nothing,
    and API-key providers run turns in-process, so callers must require a QUIET WINDOW, not a sample.
    Returns dict(turns=[...], tools=[...], ignored=[...], browser=int).
    """
    rows = ps_table()
    cmd = {p: c for p, _, c in rows}
    apps = {p for p, _, c in rows if (INSTALLED + "/Contents/") in c}
    excluded = own_exclusions(rows) | apps
    res = {"turns": [], "tools": [], "ignored": [], "browser": 0}
    for p in sorted(descendants_of(apps, rows)):
        if p in excluded:
            continue
        c = cmd.get(p, "")
        if BROWSER_RE.search(c):
            res["browser"] += 1
        elif CLAUDE_TURN_RE.search(c):
            res["turns"].append("%d %s" % (p, c[:120]))
        elif any(pat in c for pat in ignore_patterns):
            res["ignored"].append("%d %s" % (p, c[:120]))
        else:
            res["tools"].append("%d %s" % (p, c[:120]))
    return res


def git(repo, *args):
    code, out = run(["git", "-C", repo] + list(args), timeout=120, quiet=True, full=True)
    return out.strip() if code == 0 else None


def git_ok(repo, *args):
    return run(["git", "-C", repo] + list(args), timeout=120, quiet=True)[0] == 0


def full_sha(repo, ref):
    return git(repo, "rev-parse", "--verify", "--quiet", ref + "^{commit}")


def worktree_map(repo):
    """{abs worktree path: branch ref or None} from `git worktree list --porcelain`."""
    out = git(repo, "worktree", "list", "--porcelain") or ""
    res, path = {}, None
    for line in out.splitlines():
        if line.startswith("worktree "):
            path = os.path.realpath(line[len("worktree "):])
            res[path] = None
        elif line.startswith("branch ") and path:
            res[path] = line[len("branch "):]
    return res


def google_source_status(a):
    """Where the Google registration would come from, and whether it is usable. Never logs its content."""
    if os.environ.get("STARNET_GOOGLE_DESKTOP_CLIENT_JSON"):
        return {"source": "ci-secret (scripts/stage-google-client.mjs)", "usable": True}
    src = os.path.abspath(os.path.expanduser(a.google_client)) if a.google_client else INSTALLED_GOOGLE
    try:
        with open(src) as fh:
            data = json.load(fh)
        ok = bool((data.get("installed") or {}).get("client_id"))
        return {"source": src, "usable": ok, "bytes": os.path.getsize(src),
                "why": None if ok else "no installed.client_id"}
    except Exception as exc:
        return {"source": src, "usable": False, "why": "%s: %s" % (type(exc).__name__, exc)}


# ---------------------------------------------------------------- preflight

def preflight(a):
    facts = {}
    problems = []
    repo = a.repo
    if not os.path.isfile(os.path.join(repo, "package.json")) or not os.path.isdir(os.path.join(repo, "src-tauri")):
        problems.append("repo not found or not a StarNet checkout: %s" % repo)
    for tool in ("node", "npm", "cargo", "git", "ditto", "osascript", "open", "ps", "codesign", "xattr"):
        path = which(tool)
        facts["tool." + tool] = path
        if not path:
            problems.append("missing tool on PATH: %s" % tool)
    if a.branch in PROTECTED_BRANCHES:
        problems.append("refusing to integrate on protected branch %r" % a.branch)
    for label, ref in (("base", a.base), ("merge", a.merge)):
        sha = full_sha(repo, ref)
        facts["commit." + label] = sha
        if not sha:
            problems.append("%s commit %s does not exist in %s" % (label, ref, repo))
    wts = worktree_map(repo)
    wt = os.path.realpath(a.worktree)
    facts["integration.worktree"] = wt
    facts["integration.worktree_registered"] = wt in wts
    facts["integration.branch_exists"] = git_ok(repo, "rev-parse", "--verify", "--quiet", "refs/heads/" + a.branch)
    if wt in (os.path.realpath(repo),) or (wt in wts and wts[wt] != "refs/heads/" + a.branch):
        problems.append("%s is an existing worktree on %s; the integration tree must be its own worktree on %s"
                        % (wt, wts.get(wt), a.branch))
    elif os.path.exists(wt) and wt not in wts:
        problems.append("%s exists but is not a registered git worktree; move it aside or pass --worktree" % wt)
    g = google_source_status(a)
    facts["google.source"] = g["source"]
    facts["google.usable"] = g["usable"]
    if not g["usable"] and not a.allow_no_google:
        problems.append("Google sign-in registration not available (%s: %s); the rebuilt app would lose Google sign-in. "
                        "Pass --google-client <file> or, to accept the loss, --allow-no-google" % (g["source"], g.get("why")))
    free_gb = shutil.disk_usage(HOME).free / 1e9
    facts["disk.free_gb"] = round(free_gb, 1)
    if free_gb < a.min_free_gb:
        problems.append("only %.1f GB free, need %s GB" % (free_gb, a.min_free_gb))
    facts["installed.exists"] = os.path.isdir(INSTALLED)
    facts["installed.version"] = bundle_version(INSTALLED)
    facts["installed.running_pids"] = app_pids()
    w = os.access("/Applications", os.W_OK)
    facts["applications.writable"] = w
    if not w:
        problems.append("/Applications is not writable by this user; an unattended run cannot answer a sudo prompt")
    if a.go and a.foreground and not os.environ.get("STARNET_REBUILD_CHILD"):
        rows = ps_table()
        apps = {p for p, _, c in rows if (INSTALLED + "/Contents/") in c}
        if apps & set(ancestors_of(os.getpid(), rows)):
            problems.append("--go --foreground was launched from inside StarNet; quitting the app would kill this script "
                            "mid-install. Drop --foreground (the script detaches itself).")
    for k in sorted(facts):
        log("  %-34s %s" % (k, facts[k]))
    return facts, problems


# ---------------------------------------------------------------- integrate

def require_both(repo_or_wt, head, a):
    """MANDATORY gate: the commit to be built contains both the base and the scroll fix."""
    for label, ref in (("base", a.base), ("merge", a.merge)):
        if not git_ok(repo_or_wt, "merge-base", "--is-ancestor", ref, head):
            return "%s commit %s is NOT an ancestor of %s" % (label, ref, head)
    return None


def integrate(a, result):
    repo, wt, branch = a.repo, os.path.realpath(a.worktree), a.branch
    base, merge = full_sha(repo, a.base), full_sha(repo, a.merge)
    wts = worktree_map(repo)
    created_branch = created_wt = False

    def undo(why):
        if created_wt:
            run(["git", "-C", repo, "worktree", "remove", "--force", wt], timeout=120)
        if created_branch:
            run(["git", "-C", repo, "branch", "-D", branch], timeout=60)
        raise Abort(EXIT_BUILD, why + "; integration tree removed; the app and the existing worktrees are untouched")

    if wt in wts:
        log("reusing integration worktree %s on %s" % (wt, branch))
        if git(wt, "status", "--porcelain", "--untracked-files=no"):
            raise Abort(EXIT_PREFLIGHT, "integration worktree %s has uncommitted tracked changes; refusing" % wt)
    elif git_ok(repo, "rev-parse", "--verify", "--quiet", "refs/heads/" + branch):
        log("branch %s exists; checking it out into a new worktree %s" % (branch, wt))
        os.makedirs(os.path.dirname(wt), exist_ok=True)
        if run(["git", "-C", repo, "worktree", "add", wt, branch], timeout=300)[0] != 0:
            raise Abort(EXIT_BUILD, "git worktree add failed for existing branch %s" % branch)
        created_wt = True
    else:
        log("creating integration worktree %s on new branch %s at %s" % (wt, branch, base))
        os.makedirs(os.path.dirname(wt), exist_ok=True)
        if run(["git", "-C", repo, "worktree", "add", "-b", branch, wt, base], timeout=300)[0] != 0:
            raise Abort(EXIT_BUILD, "git worktree add -b %s failed" % branch)
        created_wt = created_branch = True
        code, tail = run(["git", "-C", wt, "-c", "user.name=" + MERGE_IDENTITY[0], "-c", "user.email=" + MERGE_IDENTITY[1],
                          "merge", "--no-ff", "--no-edit", "-m",
                          "Merge fix/comms-scroll-snapback (%s) into %s for the local 0.15.6 crew-delegation build" % (a.merge, branch),
                          merge], timeout=300)
        if code != 0:
            log("MERGE FAILED (%s); aborting the merge" % code)
            run(["git", "-C", wt, "merge", "--abort"], timeout=60)
            undo("merge of %s into %s failed or conflicted" % (a.merge, base))

    head = git(wt, "rev-parse", "HEAD")
    current = git(wt, "rev-parse", "--abbrev-ref", "HEAD")
    if current != branch:
        undo("integration worktree is on %r, expected %r" % (current, branch))
    missing = require_both(wt, head, a)
    if missing:
        undo("commit gate failed: " + missing)
    log("integration HEAD %s on %s contains %s and %s" % (head, branch, a.base, a.merge))
    result["integration"] = {"worktree": wt, "branch": branch, "head": head, "base": base, "merge": merge,
                             "createdBranch": created_branch, "createdWorktree": created_wt}
    return wt, head


# ---------------------------------------------------------------- tests

def run_tests(wt, a, result):
    summary = {"required": {}, "fullGate": None}
    for t in REQUIRED_TESTS:
        if not os.path.isfile(os.path.join(wt, t)):
            raise Abort(EXIT_BUILD, "required gate test %s is missing from the merged tree" % t)
        code, tail = run(["node", t], cwd=wt, timeout=900)
        summary["required"][t] = code
        if code != 0:
            result["tests"] = summary
            raise Abort(EXIT_BUILD, "gate test %s failed (%s) on the merged tree; nothing installed\n%s" % (t, code, tail[-2000:]))
    if a.full_gate:
        summary["fullGate"] = {}
        for lst, deadline_ms, hard in FULL_GATE_LISTS:
            hits = []
            code, _ = run(["node", "scripts/run-test-list.mjs", lst, "--deadline=%d" % deadline_ms], cwd=wt, timeout=hard,
                          collect=(re.compile(LIST_FAIL_RE.pattern + "|" + LIST_INCOMPLETE_RE.pattern), hits))
            failed = sorted({m.group(1) for m in (LIST_FAIL_RE.search(h) for h in hits) if m})
            incomplete = any(LIST_INCOMPLETE_RE.search(h) for h in hits) or code == 124
            unexpected = [f for f in failed if f not in KNOWN_FAILURE_ALLOWLIST]
            allowed = [f for f in failed if f in KNOWN_FAILURE_ALLOWLIST]
            summary["fullGate"][lst] = {"code": code, "failed": failed, "allowlisted": allowed, "incomplete": incomplete}
            if code == 0:
                continue
            if incomplete or unexpected or not failed:
                result["tests"] = summary
                raise Abort(EXIT_BUILD, "%s failed on the merged tree (code %s; unexpected %s; incomplete %s); nothing installed"
                            % (lst, code, unexpected or ("no FAILED step reported" if not failed else []), incomplete))
            log("%s: only allowlisted pre-existing failures: %s" % (lst, ", ".join(allowed)))
    result["tests"] = summary


# ---------------------------------------------------------------- google registration

def stage_google(wt, a, result):
    dest = os.path.join(wt, GOOGLE_REL)
    if os.environ.get("STARNET_GOOGLE_DESKTOP_CLIENT_JSON"):
        # CI parity: the secret is present, so run CI's own staging step (no --optional: fail loudly).
        code, tail = run(["node", "scripts/stage-google-client.mjs"], cwd=wt, timeout=120)
        if code != 0:
            raise Abort(EXIT_BUILD, "scripts/stage-google-client.mjs failed (%s)\n%s" % (code, tail[-1000:]))
        source = "ci-secret"
    else:
        g = google_source_status(a)
        if not g["usable"]:
            if a.allow_no_google:
                log("WARNING: no Google registration staged (--allow-no-google); the rebuilt app will not offer Google sign-in")
                result["google"] = {"staged": False}
                return None
            raise Abort(EXIT_BUILD, "Google registration source unusable: %s (%s)" % (g["source"], g.get("why")))
        # Without the CI secret, CI's script with --optional would DELETE this file. Stage the registration the
        # installed app already ships instead, byte for byte, where CI stages it.
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        shutil.copyfile(g["source"], dest)
        os.chmod(dest, 0o644)
        if sha256_file(dest) != sha256_file(g["source"]):
            raise Abort(EXIT_BUILD, "Google registration copy read-back mismatch")
        source = g["source"]
    digest = sha256_file(dest)
    log("Google registration staged at %s from %s (sha256 %s..., contents not logged)" % (dest, source, digest[:12]))
    result["google"] = {"staged": True, "source": source, "sha256": digest}
    return digest


# ---------------------------------------------------------------- build

def target_dir(a):
    return os.path.join(a.repo, "src-tauri", "target")


def find_built_app(target, since):
    best = None
    for root, dirs, _ in os.walk(target):
        if root.endswith(os.path.join("release", "bundle", "macos")):
            for d in dirs:
                if d.endswith(".app"):
                    p = os.path.join(root, d)
                    m = os.path.getmtime(p)
                    if m >= since and (best is None or m > best[0]):
                        best = (m, p)
            dirs[:] = []
        if root.count(os.sep) - target.count(os.sep) > 4:
            dirs[:] = []
    return best[1] if best else None


def clear_old_bundles(target):
    for root, dirs, _ in os.walk(target):
        if root.endswith(os.path.join("release", "bundle", "macos")):
            for d in list(dirs):
                if d.endswith(".app"):
                    shutil.rmtree(os.path.join(root, d), ignore_errors=True)
            dirs[:] = []
        if root.count(os.sep) - target.count(os.sep) > 4:
            dirs[:] = []


def build_once(wt, target):
    env = {"CARGO_TARGET_DIR": target}   # reuse the main checkout's Rust artifacts: incremental, not a cold build
    steps = [
        (["node", "scripts/prepare-node.mjs"], 1200),
        (["node", "scripts/stage-voice-deps.mjs"], 1200),
        (["node", "scripts/stage-frontend-dist.mjs"], 900),
        # tauri.conf.json bundles only nsis (Windows); a Mac .app must be asked for explicitly,
        # exactly as CI does. No updater signing key locally, so updater artifacts are off.
        ([os.path.join(wt, "node_modules", ".bin", "tauri"), "build", "--bundles", "app",
          "--config", json.dumps({"bundle": {"createUpdaterArtifacts": False}})], 5400),
    ]
    for cmd, limit in steps:
        code, tail = run(cmd, cwd=wt, timeout=limit, env=env)
        if code != 0:
            return False, "step failed (%s): %s\n%s" % (code, " ".join(cmd), tail[-3000:]), tail
    return True, "", ""


def npm_ci(wt):
    return run(["npm", "ci"], cwd=wt, timeout=2400)[0] == 0


def build(wt, a):
    target = target_dir(a)
    started = time.time()
    clear_old_bundles(target)
    ok, why, tail = build_once(wt, target)
    if not ok:
        if RUST_ERROR_RE.search(tail):
            raise Abort(EXIT_BUILD, "Rust compile/link error; a dependency reinstall cannot fix it, not retrying; old app untouched\n" + why)
        log("build failed; reinstalling dependencies and retrying once\n" + why)
        if not npm_ci(wt):
            raise Abort(EXIT_BUILD, "npm ci failed during retry; old app untouched")
        clear_old_bundles(target)
        ok, why, _ = build_once(wt, target)
        if not ok:
            raise Abort(EXIT_BUILD, "build failed twice; old app untouched and still running\n" + why)
    app = find_built_app(target, started - 5)
    if not app or not os.access(os.path.join(app, EXE_REL), os.X_OK):
        raise Abort(EXIT_BUILD, "build reported success but no fresh StarNet.app with %s was found under %s" % (EXE_REL, target))
    log("built: %s (version %s, %.0fs)" % (app, bundle_version(app), time.time() - started))
    return app


def verify_built(app, wt, head, google_digest, a, result):
    # the tree that was built is still exactly the gated commit
    if git(wt, "rev-parse", "HEAD") != head:
        raise Abort(EXIT_BUILD, "integration HEAD moved during the build; refusing to install")
    missing = require_both(wt, head, a)
    if missing:
        raise Abort(EXIT_BUILD, "commit gate failed after build: " + missing)
    if google_digest:
        built_google = os.path.join(app, "Contents", "Resources", GOOGLE_REL)
        if not os.path.isfile(built_google) or sha256_file(built_google) != google_digest:
            raise Abort(EXIT_BUILD, "built app is missing the Google registration at %s; refusing to install" % built_google)
        log("built app carries the Google registration (sha256 matches)")
    code, tail = run(["codesign", "-dv", "--entitlements", "-", app], timeout=60, quiet=True)
    keep = [l.strip() for l in tail.splitlines() if l.startswith(("Authority=", "TeamIdentifier=", "Signature=", "CodeDirectory", "Identifier="))]
    log("built app signature: " + ("; ".join(keep) if keep else "(codesign -dv exit %s) %s" % (code, tail.strip()[-200:])))
    log("SIGNING NOTE: the local build has no Developer ID identity. The installed app loses the Developer ID "
        "signature (was TeamIdentifier 699UALS857, hardened runtime). macOS may prompt once on first launch; "
        "a prompt does not block /api/health, so the boot proof will not see it. Accepted for this build; not fixed here.")
    result["signature"] = {"built": keep, "note": "Developer ID signature lost on local build (accepted)"}


# ---------------------------------------------------------------- crew idle gate

def wait_for_idle(a, result):
    """Refuse to quit while crew work is visible. Requires a continuous quiet window."""
    quiet_need = a.quiet_seconds
    cap = a.wait * 60 if a.wait else 0
    start = time.time()
    quiet_since = None
    last_desc = None
    log("crew idle gate: need %ss with no model turns and no tool processes under the app%s"
        % (quiet_need, ("; waiting up to %s min" % a.wait) if a.wait else "; no --wait, refusing on any activity"))
    while True:
        act = crew_activity(a.ignore_child)
        busy = act["turns"] + act["tools"]
        desc = "%d model turn(s), %d tool process(es), %d ignored, %d browser" % (len(act["turns"]), len(act["tools"]), len(act["ignored"]), act["browser"])
        if desc != last_desc:
            log("crew activity: " + desc)
            for line in busy[:8]:
                log("    busy: " + line)
            last_desc = desc
        if busy:
            quiet_since = None
            if not a.wait:
                result["idleGate"] = {"status": "busy", "activity": act}
                raise Abort(EXIT_BUSY, "crew work is active (%s); refused to quit StarNet. Re-run with --wait MINUTES, "
                                       "or --ignore-child PATTERN for a long-lived background process you accept losing" % desc)
            if time.time() - start > cap:
                result["idleGate"] = {"status": "timeout", "activity": act}
                raise Abort(EXIT_BUSY, "crew work still active after waiting %s min (%s); refused to quit StarNet" % (a.wait, desc))
        else:
            quiet_since = quiet_since or time.time()
            if time.time() - quiet_since >= quiet_need:
                result["idleGate"] = {"status": "idle", "waitedSeconds": round(time.time() - start), "ignored": act["ignored"]}
                if act["ignored"]:
                    log("stopping with the app (accepted via --ignore-child): " + "; ".join(act["ignored"]))
                log("crew idle for %ss; proceeding" % quiet_need)
                return
        time.sleep(2)


# ---------------------------------------------------------------- stop / install / launch

class QuitFailed(Abort):
    pass


def quit_app(grace=45):
    pids = app_pids()
    if not pids:
        log("StarNet is not running")
        return
    log("quitting StarNet (pids %s)" % pids)
    # Guarded so AppleScript never LAUNCHES the app just to quit it. Hard timeout: a quit dialog cannot hang us.
    run(["osascript", "-e", 'if application id "%s" is running then tell application id "%s" to quit' % (BUNDLE_ID, BUNDLE_ID)], timeout=30)
    for sig, wait in ((None, grace), (signal.SIGTERM, 15), (signal.SIGKILL, 10)):
        if sig is not None:
            pids = app_pids()
            if not pids:
                break
            log("still running %s; sending %s" % (pids, sig.name))
            for p in pids:
                try:
                    os.kill(p, sig)
                except ProcessLookupError:
                    pass
        end = time.time() + wait
        while time.time() < end and app_pids():
            time.sleep(0.5)
    left = app_pids()
    if left:
        raise QuitFailed(EXIT_PREFLIGHT, "could not stop StarNet processes %s; nothing was replaced" % left)
    log("StarNet stopped")


def startup_log_size():
    try:
        return os.path.getsize(STARTUP_LOG)
    except OSError:
        return 0


def launch_and_prove(timeout):
    offset = startup_log_size()
    log("launching %s" % INSTALLED)
    run(["open", INSTALLED], timeout=60)
    end = time.time() + timeout
    while time.time() < end:
        try:
            with open(STARTUP_LOG, "r", errors="replace") as fh:
                fh.seek(offset)
                ports = PORT_RE.findall(fh.read())
        except OSError:
            ports = []
        for port in reversed(ports):
            try:
                with urllib.request.urlopen("http://127.0.0.1:%s/api/health" % port, timeout=2) as r:
                    if r.status == 200 and app_pids():
                        log("boot proven: sidecar port %s answered /api/health 200" % port)
                        return port
            except Exception:
                pass
        time.sleep(1)
    return None


def install(built, backup_path, state):
    os.makedirs(BACKUP_DIR, exist_ok=True)
    if os.path.isdir(INSTALLED):
        log("backing up current app -> %s" % backup_path)
        shutil.move(INSTALLED, backup_path)   # if this raises, state['backed_up'] stays False
        state["backed_up"] = True
    log("installing %s -> %s" % (built, INSTALLED))
    code, tail = run(["ditto", built, INSTALLED], timeout=600)
    if code != 0 or not os.access(os.path.join(INSTALLED, EXE_REL), os.X_OK):
        raise RuntimeError("ditto install failed:\n" + tail[-2000:])
    state["installed_new"] = True
    run(["xattr", "-dr", "com.apple.quarantine", INSTALLED], timeout=120)
    code, tail = run(["codesign", "--verify", "--deep", "--strict", INSTALLED], timeout=300)
    if code != 0:
        log("note: codesign --verify did not pass (expected for a local build without Developer ID): " + tail.strip()[-300:])


def restore(backup_path, stamp, boot_timeout, state):
    log("ROLLING BACK")
    try:
        quit_app(grace=20)
    except Abort:
        pass
    if not state.get("backed_up"):
        # The backup move never happened, so whatever is in /Applications is still the original app.
        if os.access(os.path.join(INSTALLED, EXE_REL), os.X_OK):
            log("the backup move did not happen; the original app is still installed, relaunching it as-is")
            port = launch_and_prove(boot_timeout)
            return port is not None, port
        log("no backup was made and no runnable app is installed")
        return False, None
    if os.path.isdir(INSTALLED):
        failed = os.path.join(BACKUP_DIR, "failed-%s.app" % stamp)
        shutil.move(INSTALLED, failed)
        log("kept the failed build for inspection: %s" % failed)
    if not os.path.isdir(backup_path):
        return False, None
    code, _ = run(["ditto", backup_path, INSTALLED], timeout=600)
    if code != 0:
        return False, None
    port = launch_and_prove(boot_timeout)
    return port is not None, port


def prune_backups(keep):
    if not os.path.isdir(BACKUP_DIR):
        return
    for prefix in ("StarNet-", "failed-"):
        paths = [os.path.join(BACKUP_DIR, p) for p in os.listdir(BACKUP_DIR) if p.startswith(prefix) and p.endswith(".app")]
        olds = sorted(paths, key=os.path.getmtime, reverse=True)   # newest first by time, not by name (0.15.10 < 0.15.9)
        for p in olds[keep:]:
            shutil.rmtree(p, ignore_errors=True)
            log("pruned old backup %s" % os.path.basename(p))


# ---------------------------------------------------------------- main

def detach(argv):
    os.makedirs(LOG_DIR, exist_ok=True)
    path = os.path.join(LOG_DIR, "rebuild-%s-go.log" % datetime.datetime.now().strftime("%Y%m%d-%H%M%S"))
    out = open(path, "a")
    rows = ps_table()
    chain = [os.getpid()] + ancestors_of(os.getpid(), rows)
    env = dict(os.environ, STARNET_REBUILD_CHILD="1", STARNET_REBUILD_LOG=path,
               STARNET_REBUILD_LAUNCHER_CHAIN=",".join(str(p) for p in chain))
    child = subprocess.Popen([sys.executable, os.path.abspath(__file__)] + argv + ["--foreground"],
                             stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT,
                             start_new_session=True, close_fds=True, env=env)
    print("detached rebuild pid %s; log: %s" % (child.pid, path))
    print("receipt will be written to %s/last-result.json" % LOG_DIR)
    print("note: the crew idle gate waits for a quiet window; end the launching turn instead of polling from inside StarNet")
    return 0


def write_result(result):
    os.makedirs(LOG_DIR, exist_ok=True)
    result["finishedAt"] = datetime.datetime.now().isoformat()
    with open(os.path.join(LOG_DIR, "last-result.json"), "w") as fh:
        json.dump(result, fh, indent=2)
        fh.write("\n")
    log("RESULT: " + json.dumps(result))


def dry_run_report(a, facts, backup_path, result):
    repo = a.repo
    log("DRY RUN plan:")
    wt = facts["integration.worktree"]
    if facts["integration.worktree_registered"]:
        log("  integrate  reuse worktree %s on %s; require it to contain %s and %s" % (wt, a.branch, a.base, a.merge))
    elif facts["integration.branch_exists"]:
        log("  integrate  branch %s exists: git worktree add %s %s; require both commits" % (a.branch, wt, a.branch))
    else:
        log("  integrate  git worktree add -b %s %s %s; git merge --no-ff %s (on conflict: merge --abort, remove tree+branch, exit 3)"
            % (a.branch, wt, a.base, a.merge))
    code, out = run(["git", "-C", repo, "merge-tree", "--write-tree", facts["commit.base"] or a.base, facts["commit.merge"] or a.merge],
                    timeout=120, quiet=True)
    verdict = {0: "clean, tree %s" % out.strip().splitlines()[0][:12] if out.strip() else "clean",
               1: "CONFLICTS (the --go run would abort and exit 3)"}.get(code, "could not predict (exit %s)" % code)
    log("  merge      predicted by git merge-tree --write-tree: %s  [writes git objects only; no refs, no files]" % verdict)
    result["mergePrediction"] = {"code": code}
    log("  commits    mandatory: built HEAD must contain %s and %s (merge-base --is-ancestor), before and after build" % (a.base, a.merge))
    count = git(repo, "rev-list", "--count", "v0.15.5.." + (facts["commit.base"] or a.base))
    log("  scope      the base carries %s commit(s) beyond tag v0.15.5 (roster port, skills, perf, sfx, delegation); they ship too"
        % (count or "?"))
    log("  deps       npm ci in %s" % wt)
    log("  tests      node %s  (must pass)" % "; node ".join(REQUIRED_TESTS))
    if a.full_gate:
        log("  full gate  %s; allowlisted pre-existing failures: %s" % (", ".join(l for l, _, _ in FULL_GATE_LISTS), ", ".join(KNOWN_FAILURE_ALLOWLIST)))
    else:
        log("  full gate  off (add --full-gate for test/fast.list + test/http.list with allowlist %s)" % ", ".join(KNOWN_FAILURE_ALLOWLIST))
    g = google_source_status(a)
    log("  google     stage %s -> %s/%s (%s); assert it is inside the built app"
        % (g["source"], wt, GOOGLE_REL, "usable" if g["usable"] else "NOT usable: %s" % g.get("why")))
    log("  build      prepare-node, stage-voice-deps, stage-frontend-dist, tauri build --bundles app (CARGO_TARGET_DIR=%s)" % target_dir(a))
    log("  signing    local build has no Developer ID identity; installed app loses Developer ID signature (logged, accepted)")
    act = crew_activity(a.ignore_child)
    log("  idle gate  right now: %d model turn(s), %d tool process(es), %d ignored, %d browser; quiet window %ss; %s"
        % (len(act["turns"]), len(act["tools"]), len(act["ignored"]), act["browser"], a.quiet_seconds,
           ("--wait %s min" % a.wait) if a.wait else "no --wait: any activity refuses (exit 6)"))
    for line in (act["turns"] + act["tools"])[:8]:
        log("             busy: " + line)
    for line in act["ignored"][:8]:
        log("             ignored: " + line)
    log("             (heuristic: the sidecar run table needs its per-launch token; API-key provider turns are not visible)")
    result["idleSnapshot"] = act
    log("  quit       pids %s (AppleScript quit, then TERM, then KILL; relaunch if the shell died but quit failed)" % facts["installed.running_pids"])
    log("  backup     %s -> %s" % (INSTALLED, backup_path))
    log("  install    ditto <built app> -> %s" % INSTALLED)
    log("  prove      new spawn_sidecar line in %s + /api/health 200 within %ss" % (STARTUP_LOG, a.boot_timeout))
    log("  rollback   on failure: restore backup (or relaunch the untouched original), relaunch, prove boot")
    log("dry run complete; nothing was changed. Re-run with --go to execute.")


def main():
    global LOGFH
    ap = argparse.ArgumentParser(description="Integrate, test, rebuild, reinstall and relaunch StarNet with automatic rollback.")
    ap.add_argument("--go", action="store_true", help="actually do it (default is a dry run)")
    ap.add_argument("--repo", default=REPO_DEFAULT)
    ap.add_argument("--worktree", default=WORKTREE_DEFAULT, help="integration worktree path (created if absent)")
    ap.add_argument("--branch", default=SHIP_BRANCH, help="integration branch (never main/master)")
    ap.add_argument("--base", default=BASE_COMMIT, help="commit the integration branch starts from")
    ap.add_argument("--merge", default=MERGE_COMMIT, help="commit merged into it with --no-ff")
    ap.add_argument("--full-gate", action="store_true", help="also run test/fast.list and test/http.list (allowlisted known failures)")
    ap.add_argument("--google-client", metavar="FILE", help="Google registration JSON to stage (default: the installed app's)")
    ap.add_argument("--allow-no-google", action="store_true", help="accept a build without Google sign-in")
    ap.add_argument("--wait", type=int, nargs="?", const=60, default=0, metavar="MINUTES",
                    help="wait for crew runs to go idle before quitting (default 60 min when given without a value)")
    ap.add_argument("--quiet-seconds", type=int, default=120, help="continuous idle time required before quitting")
    ap.add_argument("--ignore-child", action="append", default=[], metavar="PATTERN",
                    help="a long-lived background process under the app that may be stopped with it (substring of its command)")
    ap.add_argument("--boot-timeout", type=int, default=120)
    ap.add_argument("--keep-backups", type=int, default=3)
    ap.add_argument("--min-free-gb", type=float, default=15.0)
    ap.add_argument("--foreground", action="store_true", help="do not detach (detach is automatic with --go)")
    a = ap.parse_args()
    a.repo = os.path.abspath(os.path.expanduser(a.repo))
    a.worktree = os.path.abspath(os.path.expanduser(a.worktree))

    if a.go and not a.foreground and not os.environ.get("STARNET_REBUILD_CHILD"):
        return detach(sys.argv[1:])

    os.makedirs(LOG_DIR, exist_ok=True)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    if not os.environ.get("STARNET_REBUILD_LOG"):   # the detached child's stdout already is its log file
        log_path = os.path.join(LOG_DIR, "rebuild-%s-%s.log" % (stamp, "go" if a.go else "dry"))
        LOGFH = open(log_path, "a")
    else:
        log_path = os.environ["STARNET_REBUILD_LOG"]
    lock = open(os.path.join(LOG_DIR, ".lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log("another rebuild is already running; refusing")
        return EXIT_PREFLIGHT

    result = {"mode": "go" if a.go else "dry-run", "startedAt": datetime.datetime.now().isoformat(),
              "repo": a.repo, "log": log_path}
    log("StarNet rebuild (%s); log %s" % (result["mode"], log_path))
    facts, problems = preflight(a)
    result["preflight"] = facts
    if problems:
        for p in problems:
            log("PREFLIGHT REFUSED: " + p)
        result.update(status="refused", problems=problems)
        write_result(result)
        return EXIT_PREFLIGHT

    backup_path = os.path.join(BACKUP_DIR, "StarNet-%s-%s.app" % (facts.get("installed.version") or "unknown", stamp))
    if not a.go:
        dry_run_report(a, facts, backup_path, result)
        result["status"] = "dry-run-ok"
        write_result(result)
        return EXIT_OK

    try:
        wt, head = integrate(a, result)
        # always: a reused tree may hold node_modules from an older lockfile
        log("installing dependencies in the integration tree (npm ci)")
        if not npm_ci(wt):
            raise Abort(EXIT_BUILD, "npm ci failed in %s; old app untouched" % wt)
        run_tests(wt, a, result)
        digest = stage_google(wt, a, result)
        built = build(wt, a)
        verify_built(built, wt, head, digest, a, result)
        result["built"] = {"path": built, "version": bundle_version(built), "commit": head}
        wait_for_idle(a, result)
        try:
            quit_app()
        except QuitFailed as qf:
            if not shell_running():
                log("quit failed with the desktop shell already gone; relaunching the untouched app so it is not left stopped")
                port = launch_and_prove(a.boot_timeout)
                result["relaunchedAfterQuitFailure"] = port
            raise qf
        had_old = os.path.isdir(INSTALLED)
        state = {"backed_up": False, "installed_new": False}
        try:
            install(built, backup_path, state)
            port = launch_and_prove(a.boot_timeout)
            if port is None:
                raise RuntimeError("new app did not prove boot within %ss" % a.boot_timeout)
        except Exception as exc:
            log("NEW APP FAILED: %s" % exc)
            result["failure"] = str(exc)
            if not had_old:
                result["status"] = "failed-no-backup"
                write_result(result)
                return EXIT_RESTORE_FAILED
            ok, old_port = restore(backup_path, stamp, a.boot_timeout, state)
            result.update(status="rolled-back" if ok else "restore-failed",
                          restoredFrom=backup_path if state["backed_up"] else INSTALLED + " (never moved)", restoredPort=old_port)
            write_result(result)
            return EXIT_ROLLED_BACK if ok else EXIT_RESTORE_FAILED
        prune_backups(a.keep_backups)
        result.update(status="ok", installedVersion=bundle_version(INSTALLED), port=port,
                      backup=backup_path if had_old else None)
        write_result(result)
        return EXIT_OK
    except Abort as ab:
        log("ABORTED: %s" % ab)
        result.update(status="busy" if ab.code == EXIT_BUSY else "aborted", reason=str(ab))
        write_result(result)
        return ab.code


if __name__ == "__main__":
    sys.exit(main())
