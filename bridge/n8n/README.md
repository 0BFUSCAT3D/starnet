# StarNet ⇄ n8n / Nod bridge

A **runtime bridge**: keep StarNet and n8n (or n8n Labs' *Nod*) as separate apps and
wire them over the surfaces both already speak — **MCP** and **webhooks / HTTP**.
Division of labour: **n8n owns triggers, scheduling, and the long tail of SaaS
connectors**; **StarNet owns the agent crew, capability-scoped execution, and
human-in-the-loop review** (Task Briefs, OUTBOX).

> Status: scaffold. The StarNet side is verified (below). The n8n side is a template to
> import once you stand up n8n — nothing here has been run against a live n8n instance.

## Deployment (read this first)

1. **Run StarNet headless with a fixed token.** The sidecar mints a new per-launch token
   every start, which breaks automation. Pin it:
   ```bash
   STARNET_API_TOKEN="<a long random secret>" STARNET_WORKSPACES="$PWD/crew/ilvermorny" node sidecar/index.js
   ```
   `STARNET_API_TOKEN` becomes the stable `x-starnet-token` for every call, and the
   sidecar scrubs it from child-process env. (Add an OpenRouter key + model in StarNet, or
   a local Ollama, or the crew can't actually run.)

2. **Co-locate n8n with StarNet, or loopback-tunnel it.** Every StarNet `/api/*` call is
   pinned to a **loopback `Host`** (`127.0.0.1` / `localhost` / `::1`) — the DNS-rebinding
   defense. So n8n must reach StarNet on loopback: **self-hosted n8n on the same machine**
   works directly; **n8n Cloud / a remote host needs a tunnel** that presents a loopback
   Host to StarNet. A server-to-server call sends no `Origin`, so the token alone admits it.

## Direction A — n8n → StarNet (trigger an agent)

`POST http://127.0.0.1:8787/api/run` with header `x-starnet-token: <STARNET_API_TOKEN>` and body:
```json
{ "agentId": "dumbledore", "rosterSystem": true, "isTask": true,
  "messages": [{ "role": "user", "content": "<the task>" }] }
```
- `agentId` = the crew slug (e.g. `fleur-delacour`, `hermione-granger`); `rosterSystem:true`
  uses that agent's stored persona. Import [`n8n-to-starnet.workflow.json`](n8n-to-starnet.workflow.json)
  (Webhook → HTTP Request) as a starting point.
- **Verified:** with a fixed token, this request returns `400 "no model selected — pick a
  model for OPENROUTER first"` on an unconfigured station — i.e. auth, routing, agent
  resolution and the run path all work; it only needs a model/key to execute. A wrong token
  returns `403`.

Alternatively, n8n's **MCP Client Tool** node (`@n8n/n8n-nodes-langchain.mcpClientTool`) can
launch StarNet's stdio MCP bridge to observe/message the station — see
[`starnet-mcp-server.json`](starnet-mcp-server.json).

## Direction B — StarNet → n8n (agents call your workflows)

- **As a tool (recommended):** stand up an **MCP Server Trigger**
  (`@n8n/n8n-nodes-langchain.mcpTrigger`) in n8n, then add its URL to StarNet as an **HTTP
  MCP connector**. StarNet agents then call your n8n workflows as ordinary tools.
- **As a webhook:** give an agent a Webhook-trigger URL and let it POST via StarNet's web
  tool. Simpler, but one-way.

See [`starnet-to-n8n.md`](starnet-to-n8n.md).

## Four watch-outs (all grounded in StarNet's code)

1. **Fixed token, always.** Per-launch tokens break the bridge on the first StarNet restart
   (see Deployment #1).
2. **One scheduler.** StarNet has its own cron/routines. Let **n8n own triggers** and StarNet
   own execution, or you'll get double-fires.
3. **Taint/consent is load-bearing.** Content arriving from n8n is untrusted: StarNet revokes
   destructive tools mid-run and routes side effects through the consent ladder. That's the
   safety model working — expect an approval gate on n8n-triggered work; don't engineer around it.
4. **Nod is a closed research preview.** Design against n8n's stable webhook + MCP surface now;
   slot Nod in later as a peer agent StarNet hands off to, not a dependency.

## Node identifiers (confirm against your n8n version)

`@n8n/n8n-nodes-langchain.mcpTrigger` (MCP Server Trigger) and
`@n8n/n8n-nodes-langchain.mcpClientTool` (MCP Client Tool) are version-sensitive. The
reliable check is to add the node in your instance, export the workflow, and read the `type`.
The included template uses only stable core nodes (`webhook`, `httpRequest`).
