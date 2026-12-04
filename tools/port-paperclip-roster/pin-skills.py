#!/usr/bin/env python3
"""Pin the 4 ported craft skills onto the right agents.

- Adds each craft skill once as a STATION-scoped owned skill in skills.jsonl
  (readable by every agent via isAccessible(station)==true).
- Sets roster.skills[] per agent, by department/title, so viewAccessible resolves them.
"""
import os, re, json, time, sys

CREW = sys.argv[1]  # crew/ilvermorny dir
LIB  = sys.argv[2]  # sidecar/skills/library dir (source of the converted bodies)

SKILLS = [
    ("impeccable", "Impeccable", "Design"),
    ("design-taste-frontend", "Design Taste (Frontend)", "Design"),
    ("design-governance", "Design Governance", "Design"),
    ("vercel-agent-skills", "Vercel Agent Skills", "Engineering"),
]

def parse_md(slug):
    t = open(os.path.join(LIB, slug + ".md"), encoding="utf-8").read()
    m = re.match(r'^---\s*\n(.*?)\n---\s*\n(.*)$', t, re.S)
    fm, body = m.group(1), m.group(2).strip()
    desc = ""
    for line in fm.splitlines():
        mm = re.match(r'description:\s*(.*)', line)
        if mm: desc = mm.group(1).strip()
    return desc, body

now = int(time.time() * 1000)
records = []
name_by_slug = {}
for slug, name, cat in SKILLS:
    desc, body = parse_md(slug)
    name_by_slug[slug] = name
    records.append({
        "id": slug, "agentId": "station", "name": name, "scope": "station",
        "summary": desc, "description": desc, "body": body, "category": cat,
        "requires": [], "state": "active", "createdBy": "user", "writtenBy": "user",
        "createdAt": now, "updatedAt": now, "viewCount": 0, "useCount": 0,
    })

with open(os.path.join(CREW, "skills.jsonl"), "w", encoding="utf-8") as f:
    for r in records:
        f.write(json.dumps(r) + "\n")

DESIGN_TITLE = re.compile(r'Designer|UX|UI|Visual|Storyteller|Finish-Gate', re.I)
def skills_for(role):
    dept, _, title = role.partition(" — ")
    if dept == "Engineering":
        return ["Vercel Agent Skills", "Design Taste (Frontend)", "Impeccable"]
    if dept == "Product & Design":
        if DESIGN_TITLE.search(title):
            return ["Impeccable", "Design Taste (Frontend)", "Design Governance"]
        return ["Design Governance", "Design Taste (Frontend)"]
    if dept.startswith("Quality"):
        return ["Impeccable"]
    return []

rp = os.path.join(CREW, "agent.roster.json")
roster = json.load(open(rp, encoding="utf-8"))
pinned = 0
by_skill = {}
for a in roster["agents"]:
    sk = skills_for(a.get("role", ""))
    a["skills"] = sk
    if sk: pinned += 1
    for s in sk: by_skill[s] = by_skill.get(s, 0) + 1
json.dump(roster, open(rp, "w", encoding="utf-8"), indent=2)

print("station skills written:", len(records), "->", os.path.join(CREW, "skills.jsonl"))
print("agents pinned (>=1 skill):", pinned, "/", len(roster["agents"]))
print("attachments per skill:", by_skill)
