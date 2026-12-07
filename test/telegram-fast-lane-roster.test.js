/* node test/telegram-fast-lane-roster.test.js — the Telegram fast-lane agent's roster row (release/0.15.7, decision 0008).

   docs/TELEGRAM_FAST_LANE.md: STARNET_TELEGRAM_FAST_LANE_AGENT must name an agent ON THE ROSTER, or the lane is ignored
   (index.js telegramFastLaneAgent -> agentRoster.has). This proves the crew roster's `owl-post` row survives every rule the
   harness applies to a roster row, with the harness's own modules, so the env value lands on a real agent:
     - POST /api/roster's id gate (respond.js isAgentId) and replaceAgentRoster's id regex (source-checked, so drift fails here);
     - the provider registry knows the provider (normalizeProviderId), the execution profile is valid (execution-profiles);
     - the effort is one the model publishes (effort-clamp effortsFor), name/role fit replaceAgentRoster's slices;
     - the row is answers-only: ask-first, station-gear (tools come only from placed gear), no skills, cheap model;
     - the id is unique on the roster. No dependencies, no sidecar boot. */
'use strict';
const A = require('./_assert.js');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LANE_ID = 'owl-post';
const roster = JSON.parse(fs.readFileSync(path.join(ROOT, 'crew', 'ilvermorny', 'agent.roster.json'), 'utf8'));
const { isAgentId } = require('../sidecar/respond.js');
const registry = require('../sidecar/providers/registry.js');
const profiles = require('../sidecar/execution-profiles.js');
const effort = require('../sidecar/providers/effort-clamp.js');
// sidecar source is read only through test/helpers/source.js (source-helper.test H5): slice the two functions these locks are about
const { sidecarFunctionSource } = require('./helpers/source.js');
const replaceSrc = sidecarFunctionSource('replaceAgentRoster');
const fastLaneSrc = sidecarFunctionSource('telegramFastLaneAgent');
A.ok(replaceSrc.length > 0 && fastLaneSrc.length > 0, 'replaceAgentRoster and telegramFastLaneAgent are found in the sidecar');

A.ok(roster && roster.version === 1 && Array.isArray(roster.agents), 'roster envelope is { version:1, agents:[] }');
const rows = roster.agents.filter(a => a && a.agentId === LANE_ID);
A.eq(rows.length, 1, 'exactly one ' + LANE_ID + ' row');
const row = rows[0] || {};

// identity: both gates the harness puts on an agent id
A.ok(isAgentId(row.agentId), 'agentId passes respond.isAgentId (POST /api/roster gate)');
A.ok(replaceSrc.includes("if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) continue;"), 'replaceAgentRoster still uses the id regex mirrored here');
A.ok(/^[A-Za-z0-9_-]{1,40}$/.test(row.agentId), 'agentId passes replaceAgentRoster regex (else it is silently dropped)');
A.ok(fastLaneSrc.includes('if (!agentRoster.has(raw)) {'), 'telegramFastLaneAgent still requires the id to be on the roster');

// fields replaceAgentRoster normalizes: nothing may be coerced away
A.eq(registry.normalizeProviderId(row.provider, ''), row.provider, 'provider is one the registry knows, unchanged');
A.ok(profiles.validId(row.executionProfile), 'executionProfile is a valid id');
A.eq(profiles.normalizeId(row.executionProfile), row.executionProfile, 'executionProfile normalizes to itself');
A.ok(typeof row.name === 'string' && row.name.length > 0 && row.name.length <= 40, 'name fits the 40-char slice');
A.ok(typeof row.role === 'string' && row.role.length <= 120, 'role fits the 120-char slice');
A.ok(typeof row.system === 'string' && row.system.length > 0, 'system prompt is set');
A.ok(Array.isArray(row.skills), 'skills is an array');

// cheap + fast: a Haiku-tier model on the station's sign-in provider, at an effort that model publishes
A.ok(/haiku/i.test(String(row.model)), 'model is Haiku tier');
A.ok(effort.effortsFor(row.model).includes(row.reasoningEffort), 'reasoningEffort ' + row.reasoningEffort + ' is published by ' + row.model);

// answers only: no standing Full Access, no gear-free profile that grants tools, no skill package, prompt says so
A.eq(row.approvalMode, 'ask', 'approvalMode is ask (no standing Full Access)');
A.eq(row.executionProfile, 'station-gear', 'station-gear: tools come only from placed gear');
A.eq(profiles.PROFILES['station-gear'].capabilityObjects.length, 0, 'station-gear grants no capability objects by itself');
A.eq(row.skills.length, 0, 'no skills pinned');
A.ok(/Answers only\. No dispatch/.test(row.system) && /no file writes, no shell/.test(row.system), 'prompt forbids dispatch, writes and shell');

// unique on the roster
const ids = roster.agents.map(a => a && a.agentId);
A.eq(ids.filter(x => x === LANE_ID).length, 1, LANE_ID + ' is unique');
A.eq(new Set(ids).size, ids.length, 'no duplicate agentIds on the roster');

A.report('telegram-fast-lane-roster.test');
