# Ilvermorny crew — ported to StarNet

The 73-agent **Ilvermorny** org, ported from the local paperclip instance into a
StarNet workspace. Each paperclip agent became a StarNet roster entry
(`name`, `role`, `system`), with its department and reporting line preserved.

## What's here

| File | Contents |
| --- | --- |
| `agent.roster.json` | All 73 agents: `agentId`, `name`, `system` (persona), `model`, `provider`, `role` (`Department — Title`), `approvalMode`. |
| `agent.save.json` | Boots the station resuming **Dumbledore** (CEO) as the active agent. |
| `org-chart.json` | Flat reference: each agent's `department`, `title`, `reportsTo`, source `status`. |
| `_commander.dossier.json` | Owner/commander dossier (station default). |

Departments: Engineering 16 · Quality/Perf/Security 18 · Product & Design 12 ·
Growth & Go-to-Market 11 · Operations & Infrastructure 9 · Research & Intelligence 6 ·
Executive 1 (Dumbledore).

## Run it

```bash
STARNET_WORKSPACES="$PWD/crew/ilvermorny" node sidecar/index.js
```

Open the printed URL, add an OpenRouter key (or pick a provider), and the station
resumes with the full crew. Verified: a booted sidecar reports `roster [73]`.

## Known limits of this port (by design)

- **Every agent asks first.** `agent.roster.json` is an authority-sealed file. A
  roster written outside the app has no valid seal, so StarNet safely clamps it to
  `approvalMode: ask` on load (no standing Full Access). Grant Full Access per agent
  in-app where you want it.
- **Personas only — not the paperclip runtime.** The paperclip "heartbeat" /
  `curl $PAPERCLIP_API/...` REST contract and the `LIVE ORG` routing block were
  stripped. These agents run on StarNet's own tools and consent ladder.
- **Craft skills ported to the catalog, not yet pinned per agent.** Four of your
  installed paperclip skills — `impeccable`, `design-taste-frontend`,
  `design-governance`, `vercel-agent-skills` — were converted into StarNet catalog
  skills under `sidecar/skills/library/` (station-wide, grouped Design/Engineering).
  The per-agent `skills: []` field (the runtime `skills.jsonl` store) is still empty;
  pinning specific skills onto specific agents is a separate step.
- **Rooms & hallways are drawn in-app.** Department + reporting line live in each
  agent's `role`/`system` and in `org-chart.json`; StarNet's room layout (room =
  capability-scoped team, hallway = handoff lane) is placed in the station UI.

## Regenerating

Built by `tools/port-paperclip-roster/port-roster.py` from the live paperclip
instance (authoritative agent list joined by UUID to each agent's on-disk
`instructions/AGENTS.md`). Re-run it to refresh after roster changes.
