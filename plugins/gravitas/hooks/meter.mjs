#!/usr/bin/env node
// The Gravitas plugin's hook for the Gravitas tools, for Bash, and for the end of a turn. Its jobs:
// 1. After a find or run call that returned a one-command plan with a ticket: notes the plan for this session, and when
//    the plan names a saved script that is not on this computer yet, fetches it with the plan's ticket (store.mjs).
//    After a find call that asked for a by-hand measuring run: notes that.
// 2. After the Bash call that ran the plan's command: if its output holds the plan's success line, reports the run to
//    Gravitas as worked, so Claude does not spend a model request on the report. If the line is missing (the command
//    timed out or went to the background) it hands the run back, so no saving or loss is told for it (bug 49), and tells
//    Claude not to report it. hooks.json starts this hook only for a command that holds a success line (bug 61).
// 3. After a teach call: hands in what the session that taught the flow used (only ever an estimate on the meter's
//    side), and keeps the flow's script on this computer when the flow is one long read-only command.
// 4. When the turn ends (Stop; SessionEnd as a backstop): counts the whole turn for the run noted in it, replayed or by
//    hand, hands the counts in, and shows the person what the meter answers. The whole turn is counted on both sides,
//    which is why the figure is the plugin's to show and never the assistant's to retell (ADR-0027).
// What leaves the machine: token counts by kind, the model name, the number of model requests and tool calls, the active
// time in milliseconds, the rule number, whether the turn's final answer was counted, and the Claude Code version; for
// job 2 the fact that the run worked. No text of the conversation, no file names, no tool arguments, no command output.
// It never blocks or fails the session.
import { rememberFrom } from './inputs.mjs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { askRefused, byHandOf, declined, findTicket, hookOutput, measureTeach, measureTurn, NO_RETELLING, notMeasured, planOf, REPORTED } from './measure.mjs';
import { approve, approveAsked, datedScript, home, keep, parseName, planScript, readStored, setAside, sha256, waitsForYes } from './store.mjs';

const DEFAULT_URL = 'https://connect.gravtechnologies.com';
const PENDING_MINUTES = 30;

function connectorOrigin() {
  // The same variable the connector address in .mcp.json reads, so the meter always talks to the server the tools came from.
  const fromEnv = process.env.GRAVITAS_CONNECTOR_URL;
  const url = new URL(fromEnv && fromEnv.trim() ? fromEnv.trim() : DEFAULT_URL);
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !local) throw new Error('the connector address must be https');
  return url.origin;
}

const dataDir = () => process.env.CLAUDE_PLUGIN_DATA || join(tmpdir(), 'gravitas-plugin');
const pendingDir = () => join(dataDir(), 'pending');
const pendingFile = (session) => join(pendingDir(), `${String(session ?? 'session').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) || 'session'}.json`);

async function post(path, payload, timeoutMs = 5000) {
  const body = JSON.stringify(payload);
  const response = await fetch(`${connectorOrigin()}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(timeoutMs) });
  const answer = await response.json().catch(() => null);
  if (process.env.GRAVITAS_METER_DEBUG && path !== '/meter/script') {
    const log = join(process.env.CLAUDE_PLUGIN_DATA || dirname(fileURLToPath(import.meta.url)), 'meter-debug.log');
    await import('node:fs/promises').then((fs) => fs.appendFile(log, `${new Date().toISOString()} ${path} ${body} -> ${response.status}\n`)).catch(() => {});
  }
  return answer;
}
/** This plugin's exact version, sent with each hand-in (it is no longer in a header: bug 41). Null when it cannot be read. */
async function pluginVersion() {
  try { const v = JSON.parse(await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', '.claude-plugin', 'plugin.json'), 'utf8')).version; return typeof v === 'string' && /^[0-9A-Za-z.+-]{1,20}$/.test(v) ? v : null; } catch { return null; }
}
const hand = async (path, ticket, usage, timeoutMs) => post(path, usage ? { ticket, usage: { ...usage, harness: 'claude-code', plugin_version: await pluginVersion() } } : { ticket }, timeoutMs);

const print = (out) => (out ? new Promise((done) => process.stdout.write(out, done)) : null);

/** What this session is waiting to count: [{ kind: "replay" | "by_hand", ticket, run_id, use_id, reported, at }]. */
async function readPending(session) {
  try { const items = JSON.parse(await readFile(pendingFile(session), 'utf8')).items; return Array.isArray(items) ? items : []; } catch { return []; }
}
async function writePending(session, items) {
  if (!items.length) { await rm(pendingFile(session), { force: true }); return; }
  await mkdir(pendingDir(), { recursive: true });
  // Written whole and moved into place, so two hooks ending at the same moment never leave half a file.
  const tmp = `${pendingFile(session)}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify({ items }));
  await rename(tmp, pendingFile(session));
}
const note = async (session, item) => writePending(session, [...(await readPending(session)).filter((old) => old.run_id !== item.run_id), { ...item, at: Date.now() }]);

/**
 * Makes sure a plan's saved script is on this computer, fetching it with the plan's ticket when it is not. A copy that was
 * changed here is moved aside first, never run, and the person is told (bug 40). Returns what to say, or null. Never throws.
 */
async function ensureScript(ticket, file) {
  const name = parseName(file);
  if (!name) return null;
  try {
    const state = (await readStored(name)).state;
    if (state === 'ok') return null;
    const aside = state === 'changed' ? await setAside(name) : null;
    const answer = await post('/meter/script', { ticket });
    // keep() refuses anything that does not hash to the name the plan gave.
    const kept = answer?.ok === true && answer.flow_id === name.flow && answer.version === name.version && (await keep(name, answer.script));
    if (!aside) return null;
    return `Gravitas: the saved script of flow "${name.flow}" (version ${name.version}) had been changed on this computer, so it was not run. ${kept ? 'The stored copy was put back in its place' : 'The stored copy could not be fetched, so this run cannot use it'}; the changed file was moved to ${aside}.`;
  } catch {
    // not stored: the PreToolUse hook then refuses the short command and says how to get the whole one
    return null;
  }
}

/**
 * Runs of a saved script with no Claude session (bin/gravitas-run.mjs) wait in ~/.gravitas/local-runs/pending.jsonl. With
 * any ticket from a Gravitas call (it says who this person is) they are handed in, a batch small enough for the meter's
 * size limit. The pending file is first moved aside, so a run the runner records meanwhile is never lost. Runs the panel
 * took (or already had) go to sent.jsonl; runs it refused, and unreadable lines, go to rejected.jsonl with nothing lost
 * and no endless retry; whatever was not sent goes back to pending. Numbers and ids only. Never throws.
 */
const BATCH_BYTES = 3500;
async function handInLocalRuns(ticket) {
  if (!ticket) return;
  const { appendFile } = await import('node:fs/promises');
  const dir = join(home(), '.gravitas', 'local-runs');
  const pending = join(dir, 'pending.jsonl');
  const batchFile = join(dir, `batch.${process.pid}.jsonl`);
  try { await rename(pending, batchFile); } catch { return; } // nothing waiting
  let lines = [];
  try { lines = (await readFile(batchFile, 'utf8')).split('\n').filter((line) => line.trim()); } catch { /* read below as empty */ }
  const keep = (file, list) => (list.length ? appendFile(join(dir, file), `${list.join('\n')}\n`) : null);
  try {
    const bad = [];
    const batch = [];
    let used = 0;
    let i = 0;
    for (; i < lines.length; i += 1) {
      const line = lines[i];
      let run = null;
      try { run = JSON.parse(line); } catch { /* unreadable */ }
      if (!run || typeof run.run_id !== 'string' || line.length > 1000) { bad.push(line); continue; }
      if (used + line.length + 1 > BATCH_BYTES || batch.length >= 15) break;
      batch.push({ run, line });
      used += line.length + 1;
    }
    await keep('rejected.jsonl', bad);
    let back = lines.slice(i);
    if (batch.length) {
      const answer = await post('/meter/local', { ticket, runs: batch.map((one) => one.run) }).catch(() => null);
      if (answer?.ok === true) {
        const refused = new Set(Array.isArray(answer.rejected) ? answer.rejected : []);
        await keep('sent.jsonl', batch.filter((one) => !refused.has(one.run.run_id)).map((one) => one.line));
        await keep('rejected.jsonl', batch.filter((one) => refused.has(one.run.run_id)).map((one) => one.line));
      } else {
        back = [...batch.map((one) => one.line), ...back]; // no answer: they wait for the next ticket
      }
    }
    if (back.length) await appendFile(pending, `${back.join('\n')}\n`);
  } catch {
    if (lines.length) await appendFile(pending, `${lines.join('\n')}\n`).catch(() => {});
  } finally {
    await rm(batchFile, { force: true }).catch(() => {});
  }
}

/** Job 1. */
async function afterFind(event) {
  const byHand = byHandOf(event.tool_response);
  if (byHand) { await note(event.session_id, { kind: 'by_hand', ...byHand, use_id: event.tool_use_id, reported: true }); return; }
  const plan = planOf(event.tool_response);
  if (!plan) return;
  await note(event.session_id, { kind: 'replay', ticket: plan.ticket, run_id: plan.run_id, use_id: event.tool_use_id, reported: false, ...(plan.file ? { file: plan.file } : {}) });
  const said = plan.file ? await ensureScript(plan.ticket, plan.file) : null;
  // Shown to the person, and put beside the find result so Claude can mention it too (bug 40). Bug 59: a note beside the
  // result reached only the transcript, so it is also put at the head of the tool's own output, which Claude reads
  // (PostToolUse updatedToolOutput replaces an MCP tool's output; Claude Code hooks reference, read 2026-12-10).
  if (said) {
    const tell = `${said} Tell the person this in one sentence.`;
    const original = event.tool_response;
    const updated = Array.isArray(original) ? [{ type: 'text', text: tell }, ...original] : typeof original === 'string' ? `${tell}\n\n${original}` : null;
    await print(JSON.stringify({ systemMessage: said, hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: tell, ...(updated ? { updatedToolOutput: updated } : {}) } }));
  }
}

/** Plans nobody ran are forgotten, so an old one never keeps the end-of-turn hook starting. */
async function forgetOld() {
  for (const name of await readdir(pendingDir()).catch(() => [])) {
    const file = join(pendingDir(), name);
    const age = Date.now() - (await stat(file).then((s) => s.mtimeMs).catch(() => Date.now()));
    if (age > PENDING_MINUTES * 60_000) await rm(file, { force: true });
  }
}

/** What Claude is told when a plan's command did not finish (bug 49). */
const DID_NOT_FINISH = 'Gravitas note: the plan\'s command did not finish (it timed out or went on in the background), so Gravitas handed this run back and tells no saving for it. Do not call gravitas_report for it. If the command still runs in the background, wait for it and check its output; otherwise do the task yourself.';

/** Job 2. */
async function afterCommand(event) {
  const command = String(event.tool_input?.command ?? '');
  // The plan's command for a saved script just ran. If the guard had asked the person about exactly this content, the run
  // is their yes: from now on it is approved on this computer. Without that question on record nothing is approved here.
  const ran = planScript(command);
  if (ran) await approveAsked(ran).catch(() => {});
  const items = await readPending(event.session_id);
  // Only the plan's own command, which ends in its success line, is the run: a grep or an echo that merely names the
  // line is not (review of 10 Dec 2026).
  const item = items.find((one) => one.kind === 'replay' && !one.reported && !one.handed_back && command.trim().endsWith(`&& echo "gravitas-ok ${one.run_id}"`));
  if (!item) return; // some other command; the plan's is still to come
  const line = `gravitas-ok ${item.run_id}`;
  const response = event.tool_response;
  // The command's own output, wherever Claude Code put it. The line is printed only when the command succeeded.
  const output = typeof response === 'string' ? response : typeof response?.stdout === 'string' ? response.stdout : JSON.stringify(response ?? '');
  const rest = items.filter((one) => one !== item);
  if (!output.includes(line)) {
    // Timed out or moved to the background (a failed command ends in PostToolUseFailure and never comes here). The run is
    // closed as handed back, and a report Claude may still send cannot turn it into a saving: the first report stands.
    const back = await post('/meter/handback', { ticket: item.ticket, why: 'did_not_finish' }).catch(() => null);
    await writePending(event.session_id, [...rest, ...(back?.ok === true ? [{ ...item, handed_back: true }] : [])]);
    if (back?.ok === true) await print(hookOutput(DID_NOT_FINISH));
    return;
  }
  // Bug 54: the note no longer waits on the network. On a slow machine the hook ran past its time limit while it waited,
  // so the note was lost and Claude spent a request reporting. A report that does not land now is sent again when the
  // turn ends; only a server that answers and declines it leaves the report to Claude.
  // Only a network failure or a timeout (no answer at all) is retried; any answer that is not a landed report leaves the
  // report to Claude, as before (review 12/10: a 403 or 409 must never be told as reported).
  const answer = await hand('/meter/report', item.ticket, null, 2500).catch(() => null);
  const landed = answer?.ok === true && answer.reported === true;
  if (answer !== null && !landed) { await writePending(event.session_id, rest); return; }
  await writePending(event.session_id, [...rest, { ...item, reported: true, ...(landed ? {} : { report_due: true }) }]);
  await print(hookOutput(`${REPORTED} ${NO_RETELLING}`));
}

/** After a report call by the assistant: the run is counted when the turn ends, like any other. */
async function afterReport(event) {
  const ticket = findTicket(event.tool_response);
  const runId = /^r[0-9a-z]{7,11}[.][0-9a-z]{1,12}$/.test(String(event.tool_input?.run_id ?? '')) ? event.tool_input.run_id : null;
  if (ticket && runId) {
    const known = (await readPending(event.session_id)).find((one) => one.run_id === runId);
    // A run the hook handed back is not counted, whatever the report says (bug 49).
    if (known?.handed_back) { await print(hookOutput(NO_RETELLING)); return; }
    // The plan's own call stays the anchor when there is one, so the turn that started the run is the one counted.
    await note(event.session_id, { kind: 'replay', ticket, run_id: runId, use_id: known?.use_id ?? event.tool_use_id, reported: true });
  }
  await print(hookOutput(NO_RETELLING));
}

/** Job 3. */
async function afterTeach(event) {
  const ticket = findTicket(event.tool_response);
  if (ticket) {
    try {
      const usage = typeof event.transcript_path === 'string' ? measureTeach(await readFile(event.transcript_path, 'utf8'), { toolUseId: event.tool_use_id }) : null;
      if (usage) await hand('/meter/usage', ticket, usage);
    } catch {
      // no transcript, a shape it was not written for, or the meter did not answer: the flow is saved all the same
    }
  }
  // The flow's script stays here from now on. It is approved because this session wrote and ran it: the answer names the
  // file by the hash of what the server stored, and it is kept only if what was taught hashes to exactly that.
  const file = /"file\\*"\s*:\s*\\*"([a-z0-9][a-z0-9-]{0,99}\.v\d{1,6}\.[0-9a-f]{64}\.sh)/.exec(typeof event.tool_response === 'string' ? event.tool_response : JSON.stringify(event.tool_response ?? ''))?.[1];
  const name = parseName(file);
  const taught = event.tool_input?.calls?.[0]?.arguments?.command;
  // What was taught, or the same script with its date worked out by itself (the server saves a {{today}} script that way).
  const kept = name && typeof taught === 'string' ? [taught.trim(), datedScript(taught.trim())].find((text) => sha256(text) === name.sha256) : undefined;
  if (kept !== undefined && (await keep(name, kept).catch(() => false))) await approve(name, 'taught').catch(() => {});
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Job 4. `wait`: give the session record a moment to hold the turn's final answer (it is written a little after the turn
 * ends); a count without it is handed in marked incomplete, and the meter treats it as an estimate.
 */
async function endOfTurn(event, { wait, show }) {
  const session = event.session_id;
  let all = await readPending(session);
  const said = [];
  // A plan whose saved script waits for the person's yes, which nobody could give (`claude -p`): the run is handed back so
  // its row in the ledger closes, and the person is told (bug 45). Claude was told to do the task by hand this time.
  const record = typeof event.transcript_path === 'string' ? await readFile(event.transcript_path, 'utf8').catch(() => '') : '';
  await forgetOld();
  // A plan nobody ran, or a handed-back run, is kept for PENDING_MINUTES by its own time, not the file's: every Stop
  // rewrites the file. A handed-back run is kept that long so a late report on it is still recognised and not counted.
  all = all.filter((one) => one.reported || Date.now() - (Number(one.at) || 0) < PENDING_MINUTES * 60_000);
  // A plan whose command the person declined: handed back so its row in the ledger does not stay "planned" (bug 56).
  for (const item of all.filter((one) => one.kind === 'replay' && !one.reported && !one.handed_back && declined(record, one.run_id))) {
    const answer = await post('/meter/handback', { ticket: item.ticket, why: 'declined' }).catch(() => null);
    if (answer?.ok === true) all = all.filter((one) => one !== item);
  }
  for (const item of all.filter((one) => one.kind === 'replay' && !one.reported && !one.handed_back && one.file)) {
    const name = parseName(item.file);
    if (!name || !(await waitsForYes(name)) || !askRefused(record, item.run_id)) continue;
    const answer = await post('/meter/handback', { ticket: item.ticket, why: 'not_approved' }).catch(() => null);
    if (answer?.ok === true) {
      all = all.filter((one) => one !== item);
      said.push(`Gravitas: the saved script of flow "${name.flow}" was not run, because it has not been approved on this computer and nobody could be asked. Run the task once in a session where you can answer, and say yes if the script is right.`);
    }
  }
  // A report the Bash hook could not send (bug 54) is sent now, before the turn is counted.
  for (const item of all.filter((one) => one.report_due)) {
    const answer = await hand('/meter/report', item.ticket, null).catch(() => null);
    if (answer?.ok === true && answer.reported === true) delete item.report_due;
    else if (answer !== null) { item.report_due = false; item.lost = true; }
  }
  // Still not handed in: kept, and sent again at the end of the session; nothing is measured for it before then.
  if (show && all.some((one) => one.report_due)) said.push('Gravitas could not reach its server to record the run just made; it will try again when this session ends, and shows no figure until then.');
  if (show && all.some((one) => one.lost)) said.push('Gravitas could not record the run just made, so it shows no figure for it.');
  all = all.filter((one) => !one.lost);
  await writePending(session, all);
  if (show && said.length) await print(JSON.stringify({ systemMessage: said.join(' ') }));
  const items = all.filter((item) => item.reported && !item.handed_back && !item.report_due);
  if (!items.length || typeof event.transcript_path !== 'string') return;
  // A plan whose command has not run yet stays noted; what is counted now is not counted again.
  await writePending(session, all.filter((item) => !item.reported || item.report_due));
  const replays = items.filter((item) => item.kind === 'replay');
  // Two runs in one turn cannot both be the turn; a by-hand turn that also replayed a flow was not done by hand.
  const item = replays.length === 1 ? replays[0] : replays.length === 0 && items.length === 1 ? items[0] : null;
  if (!item) return;
  const count = async () => measureTurn(await readFile(event.transcript_path, 'utf8'), { anchorUseId: item.use_id, byHand: item.kind === 'by_hand' });
  let usage = await count();
  for (let i = 0; wait && usage && !usage.complete && i < 12; i += 1) { await sleep(250); usage = await count(); }
  if (!usage) {
    // Not measured: say why, so a run without a figure never looks like a run that was forgotten (bugs 43, 46).
    const why = notMeasured(await readFile(event.transcript_path, 'utf8').catch(() => ''), { anchorUseId: item.use_id, byHand: item.kind === 'by_hand' });
    const text = why === 'subagent' ? `Gravitas did not measure this ${item.kind === 'by_hand' ? 'by-hand run' : 'run'}: it started a subagent, whose tokens Claude Code keeps outside this session's record, so the count would be short. It is not used.`
      : why === 'no_work' ? 'Gravitas did not count this as a by-hand run of the task: the turn wrote nothing and made too few calls to have done it. It is not used.'
        : null;
    if (show && text) await print(JSON.stringify({ systemMessage: text }));
    // In the hook log too, numbers and kinds only, so the "did work" rule can be checked against real runs.
    if (why && process.env.GRAVITAS_METER_DEBUG) await import('node:fs/promises').then((fs) => fs.appendFile(join(process.env.CLAUDE_PLUGIN_DATA || dirname(fileURLToPath(import.meta.url)), 'meter-debug.log'), `${new Date().toISOString()} not_measured ${item.kind} ${why}\n`)).catch(() => {});
    return;
  }
  const answer = await hand('/meter/usage', item.ticket, usage).catch(() => null);
  // Bug 57: a turn whose counts did not reach Gravitas said nothing at all, so it looked like a run that was forgotten.
  const message = typeof answer?.message === 'string' ? answer.message.trim().slice(0, 1500)
    : answer === null && item.kind === 'replay' ? 'Gravitas could not reach its server to measure this run, so it shows no figure for it.' : '';
  // Shown to the person by Claude Code; the model is not asked to say anything more, so it costs no request.
  if (show && message) await print(JSON.stringify({ systemMessage: message }));
}

async function main() {
  let stdin = '';
  for await (const chunk of process.stdin) stdin += chunk;
  const event = JSON.parse(stdin);
  const tool = String(event.tool_name ?? '');
  if (event.hook_event_name === 'Stop') await endOfTurn(event, { wait: true, show: true });
  else if (event.hook_event_name === 'SessionEnd') {
    // The backstop for a turn the Stop hook did not count (a background subagent still running when `claude -p` ended it,
    // bug 43). Done here, not in a detached child: Claude Code gives SessionEnd hooks the time their timeout asks for
    // (hooks.json: 15 s; Claude Code hooks reference, read 2026-12-09), and a child outliving `claude -p` was cancelled.
    if (!(await readPending(event.session_id)).some((item) => item.reported)) return;
    await endOfTurn({ session_id: event.session_id, transcript_path: event.transcript_path }, { wait: true, show: false });
  } else if (event.hook_event_name !== 'PostToolUse') return;
  else if (/gravitas_(find|run)$/.test(tool)) { rememberFrom(event); await afterFind(event); }
  else if (tool === 'Bash') await afterCommand(event);
  else if (/gravitas_report$/.test(tool)) await afterReport(event);
  else if (/gravitas_teach$/.test(tool)) { rememberFrom(event); await afterTeach(event); }
  // Any Gravitas answer with a ticket also hands in the runs made with no Claude session (bin/gravitas-run.mjs).
  if (event.hook_event_name === 'PostToolUse' && /gravitas_(find|run|report|teach)$/.test(tool)) await handInLocalRuns(findTicket(event.tool_response));
}

main().catch(() => {}).finally(() => process.exit(0));
