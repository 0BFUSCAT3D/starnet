# StarNet → n8n (let agents call your workflows)

Two ways for a StarNet agent to reach n8n. Both keep n8n as the system of record for the
workflow; StarNet just invokes it.

## Option 1 — n8n as an MCP tool server (recommended)

1. In n8n, add an **MCP Server Trigger** (`@n8n/n8n-nodes-langchain.mcpTrigger`) and attach
   the workflow tools you want to expose. Note its SSE/HTTP URL.
2. In StarNet, add that URL as an **HTTP MCP connector** (StarNet's `transport.http.js`
   supports HTTP/SSE MCP). StarNet validates the endpoint through its SSRF guard; a loopback
   n8n is allowed, a public URL must be https.
3. The exposed n8n tools now appear to agents that have the connector in their room. They
   call them like any other tool, and the output is treated as untrusted (taint applies).

## Option 2 — plain webhook (one-way, simplest)

1. In n8n, add a **Webhook** trigger; copy its URL.
2. Give the agent that URL and let it POST via StarNet's web tool. Good for fire-and-forget
   ("kick off this workflow"); it does not stream results back as a tool would.

## Notes

- Keep n8n as the **trigger/scheduler** owner (see the bridge README's watch-out #2) — don't
  also drive the same job from StarNet's cron.
- Anything n8n returns is **untrusted inbound content** in StarNet: a run that reads it has
  its destructive tools revoked for the rest of the run and routes side effects through the
  consent ladder. Design flows so the human-review gate is expected, not fought.
- Confirm the MCP node `type` string against your installed n8n version (export a workflow and
  read it); the langchain MCP node identifiers are version-sensitive.
