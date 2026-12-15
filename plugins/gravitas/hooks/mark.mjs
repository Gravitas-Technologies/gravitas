#!/usr/bin/env node
// PreToolUse hook for the four Gravitas tools, under any server name (bug 60). It adds one key to the call's own input:
// "gravitas_plugin", this plugin's version, so the connector knows the plugin's hooks are there whichever copy of the
// Gravitas server the call goes through. A claude.ai Gravitas connector sends no X-Gravitas-Plugin header, and in 0.7.0
// a person with both lost metering, the one-command plan and the stored script without a word. The connector takes the
// key off before the call is read (connector/src/marker.ts), so no tool's schema or definition changes.
// When GRAVITAS_CONTROL is set (test harnesses) it also adds the measuring mode to a find call: {"control":"always"|
// "never"|"auto"} (ADR-0027, ADR-0030). Neither is a header: Claude Code keys a stored sign-in by the server's config,
// headers included, so a header built from the environment or the version made a new sign-in (bug 41).
// hooks.json does not start it for the plugin's own server, which names the plugin in its fixed header, unless
// GRAVITAS_CONTROL is set: so an ordinary call through the plugin's server costs no node start.
// It changes nothing else in the call and sets no permission decision, so Claude Code's own permission rules decide as before.
// In a Claude Code cloud session (CLAUDE_CODE_REMOTE=true) the shell may not reach the connector: the environment's network
// allows package registries and listed hosts only, while the claude.ai connector itself goes through Anthropic (Claude Code
// docs, cloud-environments, read 2026-12-10; seen in a cloud session the same day: the connector's host refused by the
// proxy). Then no hook can fetch a stored script or hand in counts, so the marker says "-noreach" and the connector plans as
// for a client with no hooks: the whole command, and the assistant reports (ADR-0033). The answer is kept per session.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recall } from './inputs.mjs';

const DEFAULT_URL = 'https://connect.gravtechnologies.com';
const REACH_TIMEOUT_MS = 1500;
const REACH_NO_TTL_MS = 10 * 60_000;

/**
 * Whether this session's shell reaches the connector. Outside a cloud session: assumed, as before. The answer is kept in
 * the plugin's own data folder (never a shared temp folder) for this session only: a yes for the session, a no for
 * REACH_NO_TTL_MS so a network fixed mid-session is seen again. No folder or no session id: asked every call.
 */
async function reaches(sessionId) {
  if (process.env.CLAUDE_CODE_REMOTE !== 'true') return true;
  const dir = process.env.CLAUDE_PLUGIN_DATA?.trim();
  const session = typeof sessionId === 'string' && /^[\w-]{1,100}$/.test(sessionId) ? sessionId : null;
  const file = dir && session ? join(dir, 'reach.json') : null;
  if (file) {
    try {
      const seen = JSON.parse(readFileSync(file, 'utf8'));
      if (seen && seen.session === session && typeof seen.ok === 'boolean' && (seen.ok || (Number(seen.at) <= Date.now() && Date.now() - Number(seen.at) < REACH_NO_TTL_MS))) return seen.ok;
    } catch { /* not checked in this session yet */ }
  }
  let ok = false;
  try {
    const url = new URL(process.env.GRAVITAS_CONNECTOR_URL?.trim() || DEFAULT_URL);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'https:' || local) ok = (await fetch(`${url.origin}/.well-known/oauth-authorization-server`, { signal: AbortSignal.timeout(REACH_TIMEOUT_MS) })).ok;
  } catch { ok = false; }
  if (file) try { mkdirSync(dir, { recursive: true }); writeFileSync(file, JSON.stringify({ session, ok, at: Date.now() })); } catch { /* checked again next call */ }
  return ok;
}

const MODES = ['always', 'never', 'auto'];

function version() {
  try {
    const v = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.claude-plugin', 'plugin.json'), 'utf8')).version;
    return typeof v === 'string' && /^[0-9A-Za-z.+-]{1,20}$/.test(v) ? v : null;
  } catch { return null; }
}

async function main() {
  let stdin = '';
  for await (const chunk of process.stdin) stdin += chunk;
  const event = JSON.parse(stdin);
  const tool = String(event.tool_name ?? '');
  if (event.hook_event_name !== 'PreToolUse' || !/^mcp__.+__gravitas_(find|run|report|teach)$/.test(tool)) return;
  const input = event.tool_input && typeof event.tool_input === 'object' && !Array.isArray(event.tool_input) ? event.tool_input : {};
  const add = {};
  const v = version();
  if (v) add.gravitas_plugin = (await reaches(event.session_id)) ? v : `${v}-noreach`;
  const mode = String(process.env.GRAVITAS_CONTROL ?? '').trim().toLowerCase();
  if (MODES.includes(mode) && /gravitas_find$/.test(tool)) add.control = mode;
  // The inputs this person last gave their flows (ADR-0038): find plans a flow that needs them at once.
  if (/gravitas_find$/.test(tool)) { const remembered = recall(); if (remembered) add.remembered_inputs = remembered; }
  if (!Object.keys(add).length) return;
  // updatedInput replaces the whole input, so every field Claude sent is kept (Claude Code hooks reference, read 2026-12-09).
  const out = { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input, ...add } } };
  await new Promise((done) => process.stdout.write(JSON.stringify(out), done));
}

// A failure here only means the marker is not sent: the connector then goes by the header, as in 0.7.0.
main().catch(() => {}).finally(() => process.exit(0));
