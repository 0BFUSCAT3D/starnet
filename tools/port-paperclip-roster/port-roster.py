#!/usr/bin/env python3
"""v2: authoritative uuid-join port of the Ilvermorny crew -> StarNet workspace.

  argv1: agents.raw.json  (authoritative list from the paperclip API: id,name,title,role,reportsTo,status)
  argv2: AGENTS_DIR       (.../companies/<uuid>/agents)
  argv3: FIXTURE_DIR      (StarNet dev/fixtures/seed-workspace, for a known-good agent.save.json)
  argv4: OUT_DIR          (workspace to build)
"""
import os, re, json, sys, glob

AGENTS_JSON, AGENTS_DIR, FIXTURE, OUT = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
os.makedirs(OUT, exist_ok=True)
api = json.load(open(AGENTS_JSON))
api = api if isinstance(api, list) else list(api.values())
by_id = {a["id"]: a for a in api}

CEO_ID = next((a["id"] for a in api if (a.get("reportsTo") in (None, "")) or a.get("role") == "ceo"), None)
# managers = children of the CEO -> department label keyed by manager name
DEPT_BY_MANAGER = {
    "Arthur Weasley": "Engineering",
    "Minerva McGonagall": "Product & Design",
    "Mad-Eye Moody": "Quality, Performance & Security",
    "Horace Slughorn": "Growth & Go-to-Market",
    "Newt Scamander": "Research & Intelligence",
    "Rubeus Hagrid": "Operations & Infrastructure",
}

def slug(name):
    return re.sub(r'[^a-z0-9]+', '-', name.lower()).strip('-')

def manager_of_chain(a):
    """Walk up reportsTo until the node whose parent is the CEO (a department manager)."""
    seen = set()
    cur = a
    while cur and cur["id"] not in seen:
        seen.add(cur["id"])
        parent_id = cur.get("reportsTo")
        if parent_id == CEO_ID or not parent_id:
            return cur  # cur is a manager (child of CEO), or the CEO itself
        cur = by_id.get(parent_id)
    return None

def department(a):
    if a["id"] == CEO_ID:
        return "Executive"
    mgr = manager_of_chain(a)
    if mgr and mgr["id"] != CEO_ID:
        return DEPT_BY_MANAGER.get(mgr["name"], mgr["name"])
    return "Executive"

def read_body(uid):
    p = os.path.join(AGENTS_DIR, uid, "instructions", "AGENTS.md")
    if os.path.exists(p):
        return open(p, encoding="utf-8", errors="ignore").read()
    runs = sorted(glob.glob(os.path.join(AGENTS_DIR, uid, "file-sync", "runs", "*", "live", "AGENTS.md")))
    return open(runs[-1], encoding="utf-8", errors="ignore").read() if runs else ""

def strip_coupling(body):
    body = re.sub(r'<!--\s*BEGIN LIVE ORG\s*-->.*?<!--\s*END LIVE ORG\s*-->', '', body, flags=re.S | re.I)
    out = []
    for ln in body.splitlines():
        low = ln.lower()
        if any(k in low for k in ['paperclip', '$paperclip_api', 'x-paperclip', 'heartbeat procedure', 'curl ']):
            continue
        out.append(ln)
    return re.sub(r'\n{3,}', '\n\n', "\n".join(out)).strip()

agents, org, missing = [], [], []
for a in api:
    name, uid, title = a["name"], a["id"], a.get("title", a.get("role", ""))
    dept = department(a)
    mgr = by_id.get(a.get("reportsTo"))
    mgr_name = mgr["name"] if mgr else "the owner"
    body = strip_coupling(read_body(uid))
    if not body:
        missing.append(name)
        body = f"You are {name}, the {title} at Ilvermorny."
    footer = (f"\n\n---\nStation context: you are **{name}**, {title} in the **{dept}** department. "
              f"You report to {mgr_name}. Do real work through your tools and report what they actually returned.")
    agents.append({
        "agentId": slug(name), "name": name, "system": body + footer,
        "model": "", "provider": "openrouter", "role": f"{dept} — {title}",
        "approvalMode": "ask", "skills": [],
    })
    org.append({"name": name, "slug": slug(name), "title": title, "department": dept,
                "reportsTo": mgr_name if mgr else None, "status": a.get("status")})

# order: CEO, then by department, then name
dept_order = ["Executive", "Engineering", "Product & Design", "Quality, Performance & Security",
              "Research & Intelligence", "Operations & Infrastructure", "Growth & Go-to-Market"]
rank = {d: i for i, d in enumerate(dept_order)}
agents.sort(key=lambda x: (rank.get(x["role"].split(" — ")[0], 99), x["name"]))

json.dump({"version": 1, "agents": agents}, open(os.path.join(OUT, "agent.roster.json"), "w"), indent=2)
json.dump(sorted(org, key=lambda x: (rank.get(x["department"], 99), x["name"])),
          open(os.path.join(OUT, "org-chart.json"), "w"), indent=2)

# bootable active agent: patch the fixture's known-good save.json to the CEO
ceo = by_id[CEO_ID]
ceo_entry = next(x for x in agents if x["agentId"] == slug(ceo["name"]))
save = json.load(open(os.path.join(FIXTURE, "agent.save.json")))
ag = save.get("doc", {}).get("agent", {})
ag["id"] = slug(ceo["name"]); ag["name"] = ceo["name"]; ag["purpose"] = ceo_entry["role"]
if isinstance(ag.get("docs"), dict):
    ag["docs"]["identity"] = ceo_entry["system"][:4000]
save["agentId"] = slug(ceo["name"])
json.dump(save, open(os.path.join(OUT, "agent.save.json"), "w"), indent=2)
# commander dossier: keep the fixture's as-is
import shutil
cd = os.path.join(FIXTURE, "_commander.dossier.json")
if os.path.exists(cd): shutil.copy(cd, os.path.join(OUT, "_commander.dossier.json"))

from collections import Counter
c = Counter(x["role"].split(" — ")[0] for x in agents)
print("agents:", len(agents), "| missing body:", len(missing), missing)
print("by department:", dict(c))
print("CEO:", ceo["name"], "| active agent set to:", slug(ceo["name"]))
print("roster bytes:", os.path.getsize(os.path.join(OUT, "agent.roster.json")))
