# Ilvermorny crew — ported to StarNet

The 73-agent **Ilvermorny** org, ported from the local paperclip instance into a
StarNet workspace. Each paperclip agent became a StarNet roster entry
(`name`, `role`, `system`), with its department and reporting line preserved.

## What's here

| File | Contents |
| --- | --- |
| `agent.roster.json` | All 73 agents: `agentId`, `name`, `system` (persona), `model`, `provider`, `role` (`Department — Title`), `approvalMode`. |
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
resumes **Dumbledore** (the overseer, derived from the roster) with all 73 agents in
the crew. Verified: a booted sidecar reports `roster [73]`, and the count survives the
frontend's boot reconcile.

> **No `agent.save.json` on purpose.** A crew-less save file (`doc.agents: []`,
> e.g. one derived from the dev fixture) wins the boot reconcile and silently clamps
> the 73-agent roster down to just the active agent. Omitting it lets the station build
> its station-doc from the roster and keep all 73. Do not add one unless its
> `doc.agents` lists the full crew.

## Known limits of this port (by design)

- **Every agent asks first.** `agent.roster.json` is an authority-sealed file. A
  roster written outside the app has no valid seal, so StarNet safely clamps it to
  `approvalMode: ask` on load (no standing Full Access). Grant Full Access per agent
  in-app where you want it.
- **Personas only — not the paperclip runtime.** The paperclip "heartbeat" /
  `curl $PAPERCLIP_API/...` REST contract and the `LIVE ORG` routing block were
  stripped. These agents run on StarNet's own tools and consent ladder.
- **Craft skills ported and pinned.** Four of your installed paperclip skills —
  `impeccable`, `design-taste-frontend`, `design-governance`, `vercel-agent-skills` —
  were converted two ways:
  - **Catalog recipes** under `sidecar/skills/library/*.md` (station-wide, grouped
    Design/Engineering) — verified: a booted sidecar lists 78 catalog skills (was 74).
  - **Pinned loadouts** via `skills.jsonl` (4 **station-scoped** owned skills, loaded
    `active` / guard `allow`, so readable by every agent without approval) referenced
    in each agent's `roster.skills[]`. Pinned to the 46 Engineering / Product & Design
    / QPS agents by role (Impeccable→40, Design Taste→28, Vercel→16, Design
    Governance→12); Growth/Research/Ops/Exec left unpinned.

  Note: station-scoped skills are accessible to all agents at runtime but show under
  the **station**, not duplicated in each agent's owned-skills tab. Per-agent owned
  copies (one record per agent) are the alternative if you want them listed per agent.
- **Rooms & hallways are drawn in-app.** Department + reporting line live in each
  agent's `role`/`system` and in `org-chart.json`; StarNet's room layout (room =
  capability-scoped team, hallway = handoff lane) is placed in the station UI.

## Regenerating

Built by `tools/port-paperclip-roster/port-roster.py` from the live paperclip
instance (authoritative agent list joined by UUID to each agent's on-disk
`instructions/AGENTS.md`). Re-run it to refresh after roster changes.
