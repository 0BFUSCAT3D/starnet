# Telegram fast lane

Branch: `dev/telegram-fast-lane` (code commit `beddf0a3387e99a6f7e982f8ac03afab6009e69c`). Not merged, not built, not installed.

## Decision

Opt-in, per-channel agent binding. When a fast-lane agent is set, every inbound Telegram turn on the station hub is addressed to that agent instead of the channel's default agent (`agent`, Dumbledore). Unset means behaviour is unchanged. Channel runs also carry interactive workspace-lease priority.

## Why not the alternatives

- **(b) Priority-only lease queueing.** Rejected. Interactive priority only reorders the *waiters* in a lease queue; it cannot preempt a holder already running. If a Dumbledore routine holds Dumbledore's workspace lease for 24 minutes, a priority-tagged chat turn for the same agent is first in line but still waits for that release (or times out with "workspace busy"). Binding Telegram to a different agent gives the turn a separate lease and stream, so the long holder is not in its path. Priority is kept as a second layer for queues on the bound agent and for briefly contended unbound chats.
- **(c) Acknowledge-and-delegate in the hub.** Rejected. Having the hub acknowledge the message and hand it to another agent itself is a much larger change, and it would add a second routing path beside the floor's `resolveAgent`. The chosen design reuses the existing addressed-agent path instead.

## Serialization points

| Point | Where | Keyed by | Effect on a Telegram turn |
|---|---|---|---|
| Thread queue | `sidecar/index.js:25119` `overseer.withThread(o.streamId, …)` | stream | Telegram already uses its own per-chat stream (`channel_telegram_<chatId>`), so this never queued it behind other surfaces. |
| Workspace lease | `sidecar/index.js:27728` `workspaceLease.acquire(agentId, runId, …)` | agent | The real blocker: one writer per agent. A fast-lane agent has its own lease. |
| Cron streams | `sidecar/cron-driver.js:788` and `:851` `streamId: 'cron-' + runId` | per run | Cron never shares a thread with chat. It shares the agent lease only, and it passes no lease priority. |

## How it works

- `sidecar/channels/hub.js`: a new `fastLaneAgent` option (a function or fixed string, read live per message). When it names a valid agent id, that id is used as the chat's addressed agent through the existing path. The floor's `resolveAgent` receives it as `boundAgentId` (entering at that agent's entry dock, as `/talk` does), and the run falls back to it in the same precedence slot as a saved binding. This adds no second routing mechanism. The lane outranks the saved chat binding, because that record cannot distinguish a `/talk` from the auto-saved last resolution. The lane also never writes `agentId` to the record, so turning it off restores the chat exactly as before. `/talk` replies note when the lane is overriding the binding. A throwing or malformed value is treated as off.
- Every channel run is passed `leasePriority: 'interactive'` (`hub.js:2327`).
- `sidecar/index.js`: `telegramFastLaneAgent()` (`:13511`) is wired into the station Telegram hub (`:13561`). The lease acquire passes `{ priority: 'interactive' }` only when the run carries that flag. `/api/run` destructures its body, so a client cannot set it, and cron never does.
- `sidecar/workspace-lease.js`: interactive waiters queue ahead of non-interactive waiters, FIFO among themselves, with no preemption.
- `sidecar/channels/factory.js`: a `fastLaneAgent` policy row, wired for the `telegram` hub kind only. The bound-bot (`telegram-bot`) and one-job hubs keep their own agent.

## Enable / default

Default: unset, so routing is unchanged.

Enable, in priority order (first non-empty wins):
1. `STARNET_TELEGRAM_FAST_LANE_AGENT=<agentId>`
2. `SKYNET_TELEGRAM_FAST_LANE_AGENT=<agentId>` (legacy alias, read only when the STARNET_ name is absent)
3. `fastLaneAgent` on the saved `telegram` channel record

The id must be on the roster. An unknown id is ignored (default routing) and logged once, so a typo cannot send the Commander's messages to an unconfigured agent. The value is read on every message, so the saved-record route takes effect without a reconnect. An env change needs a process restart. No UI control exists yet.

## Files changed

- `sidecar/channels/hub.js`
- `sidecar/channels/factory.js`
- `sidecar/index.js`
- `sidecar/workspace-lease.js` (priority lease, carried from earlier uncommitted work)
- `test/workspace-lease.test.js` (cases 8-9: interactive ordering, back-compat FIFO)
- `test/telegram-fast-lane.test.js` (new)
- `test/channels.factory-transport.test.js` (lifts `telegramFastLaneAgent`)
- `test/helpers/channel-station-sim.js` (classifies the new hub key)

## Tests

Each file was run directly with `node` from the repo root. Exit codes were recorded per file.

```
node test/workspace-lease.test.js            -> workspace-lease.test: OK (33 assertions)          exit 0
node test/telegram-fast-lane.test.js         -> telegram-fast-lane.test: OK (36 assertions)       exit 0
node test/channels.hub.test.js               -> channels.hub.test: OK (189 assertions)            exit 0
node test/channels.factory.test.js           -> channels.factory.test: OK (122 assertions)        exit 0
node test/channels.factory-transport.test.js -> channels.factory-transport.test: OK (174 assertions) exit 0
node test/channels.delivery-ledger.property.test.js -> OK (19 assertions)                         exit 0
node test/channels.consent-stamp.property.test.js   -> OK (1053 assertions)                       exit 0
node test/channels.outbound.contract.test.js        -> OK (97 assertions)                         exit 0
```

`test/telegram-fast-lane.test.js` covers:
1. With the lane on, a turn goes to the fast-lane agent and completes while a routine holds `agent`'s lease. This uses the real `workspace-lease` module. The same turn with the lane off is shown timing out on that lease, as a control.
2. With the lane unset, routing is exactly as before: saved binding, channel agentId, `tg_<chatId>` fallback, `/talk` honoured, and the record saved as before. Null, empty, malformed and throwing values all count as off. A routine's lease acquire is plain FIFO with no channel traffic. Source checks confirm that cron passes no priority and that index.js gates priority on the run's flag.
3. With the lane on, the "Telegram approval send" routine delivery to chat 6178411907 and a `channel.send` to it both reach a fake transport. This runs through the real store and ledger, the real hub as lane sender, `ChannelOutbound` and `makeRoutineDelivery`.

Broader sweep (`test/channels*`, `test/channel-*`, `estop-sample-hub`, `e2e.workspace-lease`, `cron.channel-media.e2e`, and the two files above): 99 pass, 7 fail. All 7 failures (`channels.relay-owner.e2e`, `channels.telegram.{botchain,buttons,chat-truth,e2e,group-allow,multibot}.e2e`) also fail on unmodified HEAD, with byte-identical FAIL lines (owner-pairing acknowledgement timeouts). They predate this change.

## Remaining risks

- **Shared state across agents.** The fast-lane agent has its own notebook, workspace and history. Telegram turns will not see Dumbledore's working files or memory unless the agent is given access or uses handoffs. This is the intended isolation, but the Commander should expect a different working context.
- **Lane overrides `/talk`.** While the lane is on, `/talk` saves the binding but does not take effect until the lane is off. The reply says so.
- **Same-agent contention remains.** If the fast-lane agent itself runs a long routine, its chat turns wait on its own lease (with interactive priority, but no preemption). Keep the fast-lane agent free of long scheduled work.
- **Commands.** `/agents`, `/model` and slash commands name and act on the fast-lane agent while the lane is on (`currentBoundAgent`). This is consistent, but `/model` then changes the fast-lane agent's model.
- **No live verification.** Nothing was built, installed or run against the real bot. The first live check is to set the env var to a dedicated roster agent, restart on a dev build, and send a message while a Dumbledore routine is running.
- **index.js edits were applied by script.** The file exceeds the editor's 1 MB limit. Each anchor was asserted to match exactly once, and `node --check` passed.
