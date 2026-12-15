// Remembered inputs (ADR-0038). The inputs a person last gave each flow are kept on this computer, in the plugin's own data
// folder, and handed to find, so a flow that takes a folder, a date range or a list of sites is planned with them at once
// instead of Claude spending requests to find them again (the 0.8.0 live bench: 2 to 4 requests a replay).
//
// Only short values are kept: a string of at most 200 characters on one line, a number or a boolean. Anything longer (the
// text of an email, a page) is never kept and never sent. The connector uses them for one plan and stores nothing.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FILE = 'inputs.json';
const MAX_FLOWS = 40;
const MAX_SENT_CHARS = 4000;
const FLOW_ID = /^[a-z0-9][a-z0-9-]{0,99}$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,49}$/;

const dir = () => process.env.CLAUDE_PLUGIN_DATA?.trim() || null;

/** The short values of an input object; null when nothing in it may be kept. */
export function keepable(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out = {};
  for (const [name, value] of Object.entries(input)) {
    if (!NAME.test(name)) continue;
    if (typeof value === 'string' && value.length <= 200 && !/[\r\n]/.test(value)) out[name] = value;
    else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') out[name] = value;
  }
  return Object.keys(out).length ? out : null;
}

function read() {
  const base = dir();
  if (!base) return {};
  try {
    const all = JSON.parse(readFileSync(join(base, FILE), 'utf8'));
    return all && typeof all === 'object' && !Array.isArray(all) ? all : {};
  } catch { return {}; }
}

/** Keep the inputs a flow was just given (newest first, at most MAX_FLOWS flows). */
export function remember(flowId, input) {
  const base = dir();
  const kept = keepable(input);
  if (!base || !kept || typeof flowId !== 'string' || !FLOW_ID.test(flowId)) return;
  const all = read();
  delete all[flowId];
  const next = { [flowId]: { input: kept, at: Date.now() }, ...all };
  const trimmed = Object.fromEntries(Object.entries(next).slice(0, MAX_FLOWS));
  try {
    mkdirSync(base, { recursive: true });
    const tmp = join(base, `${FILE}.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(trimmed));
    renameSync(tmp, join(base, FILE));
  } catch { /* not kept: the next run asks again */ }
}

/** What find is handed: flow id to inputs, newest first, within MAX_SENT_CHARS. Null when there is nothing. */
export function recall() {
  const out = {};
  let size = 2;
  for (const [flowId, entry] of Object.entries(read())) {
    const kept = FLOW_ID.test(flowId) ? keepable(entry?.input) : null;
    if (!kept) continue;
    const add = JSON.stringify(flowId).length + JSON.stringify(kept).length + 2;
    if (size + add > MAX_SENT_CHARS) break;
    out[flowId] = kept;
    size += add;
  }
  return Object.keys(out).length ? out : null;
}

/** After a Gravitas call: a run with inputs, or a teach whose last example had them, is remembered. */
export function rememberFrom(event) {
  const tool = String(event?.tool_name ?? '');
  const args = event?.tool_input ?? {};
  const answer = typeof event?.tool_response === 'string' ? event.tool_response : JSON.stringify(event?.tool_response ?? '');
  if (/gravitas_run$/.test(tool)) {
    // Only a run Gravitas answered with a plan: a refused or unknown flow is not remembered.
    if (!/\\?"status\\?"\s*:\s*\\?"done\\?"/.test(answer)) return;
    remember(String(args.flow ?? args.flow_id ?? ''), typeof args.input === 'string' ? safeParse(args.input) : args.input);
  } else if (/gravitas_teach$/.test(tool)) {
    if (!/\\?"status\\?"\s*:\s*\\?"(saved|learned|done)\\?"/.test(answer)) return;
    const examples = Array.isArray(args.examples) ? args.examples : [];
    remember(String(args.id ?? ''), examples[examples.length - 1]?.input);
  }
}

function safeParse(text) { try { return JSON.parse(text); } catch { return null; } }
