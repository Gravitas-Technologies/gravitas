// Works out what one task cost from a Claude Code session transcript. Pure: text in, numbers out, nothing sent anywhere.
//
// The transcript is a JSONL file Claude Code writes for its own use. Its format is not a documented interface and can
// change between versions (Claude Code docs, "sessions", read 2026-12-07). What this relies on was observed in Claude
// Code 2.1.339: every user and assistant line has an ISO `timestamp`; an assistant line has message.id, message.model and
// message.usage with input_tokens, output_tokens, cache_creation_input_tokens and cache_read_input_tokens; a tool result
// is a user line whose content has tool_result blocks; a person's prompt is a user line that is not a side-chain, not
// `isMeta`, and whose content is a string or has no tool_result block. If a transcript does not look like that,
// measure() returns null and nothing is handed in. It never guesses.
//
// Rule 4 (ADR-0027), the window that is counted. One model request can be written as several lines with the same
// message id; each request is counted once, with its largest counts. Subagent side-chains are never counted.
// - A replay, and a by-hand measuring run (measureTurn): the whole turn that holds the call, from the person's prompt to
//   the turn's last request, counted when the turn ends. Both sides are cut the same way, so they can be compared: the
//   answer to the person and anything done after the plan's command are in, on both. `complete` says whether the turn's
//   final answer was in the session record when it was read; without it the count is an estimate. A subagent started
//   inside the turn (its tokens are not in this transcript's main chain): nothing is measured. For a by-hand run, `own`
//   is the share that was Gravitas's own requests (the find call, a tool search for it), which the meter takes off,
//   because a session without Gravitas would not have made them; a turn that ran, taught or reported a flow is not by hand.
// - The session that taught a flow (measureTeach), unchanged from rule 3 and only ever an estimate, because that session
//   also built the flow: T is the person's last prompt before the teach request. If a request between T and the teach
//   request used a tool that is not Gravitas's, the task was done in this turn and the window is T to the teach request.
//   Otherwise the teach was a follow-up ("teach this") and the window is the turn before T. Left out: the teach request,
//   any request whose tool calls are all Gravitas's or housekeeping (except the turn's first), and a last request with no tool call.
// - wall_ms: active time, from the window's first line to its last, summed per turn so idle time between turns is left
//   out. Null when a timestamp is missing or unreadable: no time figure, never a guess.
// - tool_ms (build 0.8.0, 1c): the part of wall_ms spent waiting for tool calls, from the line that asked for a call to
//   the line that holds its result, overlapping calls counted once. wall_ms minus tool_ms is the model's time.
// - first_shell_ms: how long the session's first shell call took, when that call is in the window. On some machines the
//   first shell call of a session pays a fixed start-up cost (25 s on the 0.7.0 Windows test PC, 0.03 s on Linux), so the
//   ledger keeps it apart. Null otherwise.
// - cache_write_1h_tokens: the part of the cache writes that went to the 1-hour cache, which costs more; null when the
//   transcript does not tell the two apart.

export const RULE = 4;
const GRAVITAS = /gravitas_(find|run|teach|report)$/;
// Claude Code's own housekeeping tools: loading a tool's schema, opening a skill, keeping a to-do list, asking. Using one is not doing the task.
const HOUSEKEEPING = /^(ToolSearch|Skill|TodoWrite|TaskCreate|TaskUpdate|TaskGet|TaskList|AskUserQuestion|EnterPlanMode|ExitPlanMode)$/;
const notTheTask = (block) => GRAVITAS.test(String(block.name)) || HOUSEKEEPING.test(String(block.name));
const SUBAGENT = /^(Task|Agent)$/;

const count = (value) => (typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null);

function parse(text) {
  const lines = [];
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    try { lines.push(JSON.parse(raw)); } catch { /* a half-written last line is skipped */ }
  }
  return lines;
}

const blocks = (line) => (Array.isArray(line?.message?.content) ? line.message.content : []);
const onMain = (line) => line?.isSidechain !== true;
const isRequest = (line) => line?.type === 'assistant' && onMain(line) && line.isApiErrorMessage !== true && line.message?.model !== '<synthetic>' && typeof line.message?.id === 'string';
const isPrompt = (line) => line?.type === 'user' && onMain(line) && line.isMeta !== true
  && (typeof line.message?.content === 'string' || (Array.isArray(line.message?.content) && !line.message.content.some((block) => block?.type === 'tool_result')));
const toolUses = (line) => blocks(line).filter((block) => block?.type === 'tool_use');

/** Every request on the main chain, in order of its first line, and the turn starts (a person's prompt that a request answers). */
function index(text) {
  const lines = parse(text);
  const requests = new Map();
  // Prompts sent one after another with no request between them are one turn, which starts at the last of them.
  const turns = [];
  let prompt = null;
  lines.forEach((line, i) => {
    if (isPrompt(line)) { prompt = i; return; }
    if (!isRequest(line)) return;
    if (prompt !== null) { turns.push(prompt); prompt = null; }
    const id = line.message.id;
    const seen = requests.get(id) ?? { id, first: i, last: i, lines: [] };
    seen.last = i;
    seen.lines.push(line);
    requests.set(id, seen);
  });
  return { lines, all: [...requests.values()], turns };
}
const tools = (request) => request.lines.flatMap(toolUses);

/** The counts of a list of requests, or null when a line is not the shape this was written for. */
function total(window) {
  const sum = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
  const models = new Map();
  let hour = null;
  let toolCalls = 0;
  let version = null;
  for (const request of window) {
    let most = null;
    for (const line of request.lines) {
      const usage = line.message.usage ?? {};
      const one = { input: count(usage.input_tokens), output: count(usage.output_tokens), read: count(usage.cache_read_input_tokens ?? 0), write: count(usage.cache_creation_input_tokens ?? 0), hour: count(usage.cache_creation?.ephemeral_1h_input_tokens) };
      if (one.input === null || one.output === null || one.read === null || one.write === null) return null;
      most = most ? { input: Math.max(most.input, one.input), output: Math.max(most.output, one.output), read: Math.max(most.read, one.read), write: Math.max(most.write, one.write), hour: one.hour === null ? most.hour : Math.max(most.hour ?? 0, one.hour) } : one;
      toolCalls += toolUses(line).length;
      if (typeof line.version === 'string') version = line.version;
    }
    sum.input_tokens += most.input; sum.output_tokens += most.output; sum.cache_read_tokens += most.read; sum.cache_write_tokens += most.write;
    if (most.hour !== null) hour = (hour ?? 0) + Math.min(most.hour, most.write);
    const model = request.lines[0].message.model;
    if (typeof model === 'string') models.set(model, (models.get(model) ?? 0) + 1);
  }
  const model = [...models.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return { model, ...sum, cache_write_1h_tokens: hour, turns: window.length, tool_calls: toolCalls, harness_version: version };
}

// A by-hand turn is a measure of the task only if it did the task (bug 46). Plain code cannot check the output, so this asks
// for the next best thing: the turn wrote something (the Write or Edit tools, or a shell command that writes a file), or it
// made at least WORK_CALLS calls that are not Gravitas's or housekeeping. One listing of a folder is neither.
const WORK_CALLS = 3;
const WRITE_TOOL = /^(Write|Edit|MultiEdit|NotebookEdit)$/;
const SHELL_WRITE = /(?:^|[^<>=&\-\d'"])(?:\d?>>?|&>>?)\s*(?!\/dev\/(?:null|stdout|stderr)\b)[^\s&>|;'"]|\btee\s|\b(?:Out-File|Set-Content|Add-Content)\b|\b(?:writeFile|appendFile)(?:Sync)?\s*\(|\bopen\([^)]*,\s*['"][wax]|\bcurl\b[^|;&\n]*\s(?:-o|--output|-O)\b|\bwget\b|(?:^|[\n;&|(]|\b(?:then|do|sudo)\b)\s*(?:cp|mv|sed\s+-i|mkdir|touch|dd)\b/;
function didWork(window) {
  const used = window.flatMap(tools).filter((block) => !notTheTask(block));
  return used.length >= WORK_CALLS || used.some((block) => WRITE_TOOL.test(String(block.name)) || (/^(Bash|PowerShell)$/.test(String(block.name)) && SHELL_WRITE.test(String(block.input?.command ?? ''))));
}

/**
 * Why the turn holding `anchorUseId` is not measured, for the person: "subagent" (it started one, whose tokens are kept
 * apart from this session's record, bug 43), "no_work" (a by-hand turn that did not do the task, bug 46), or null.
 */
export function notMeasured(transcriptText, { anchorUseId, byHand = false } = {}) {
  if (typeof transcriptText !== 'string' || typeof anchorUseId !== 'string' || !anchorUseId) return null;
  const { all, turns } = index(transcriptText);
  const anchor = all.find((request) => tools(request).some((block) => block.id === anchorUseId));
  if (!anchor) return null;
  const T = turns.filter((start) => start < anchor.first).at(-1);
  const next = turns.find((start) => start > anchor.first);
  const window = all.filter((request) => (T === undefined || request.first > T) && (next === undefined || request.first < next));
  if (window.some((request) => tools(request).some((block) => SUBAGENT.test(String(block.name))))) return 'subagent';
  if (byHand && !didWork(window)) return 'no_work';
  return null;
}

const OWN_TOOL = (block) => GRAVITAS.test(String(block.name)) || (String(block.name) === 'ToolSearch' && /gravitas/i.test(JSON.stringify(block.input ?? '')));
const RAN_A_FLOW = /gravitas_(run|teach|report)$/;
const stamp = (line) => (typeof line?.timestamp === 'string' ? Date.parse(line.timestamp) : Number.NaN);

/**
 * Rule 4: the whole turn that holds the call `anchorUseId` (the find, run or report call of a replay; the find call of a
 * by-hand run). `byHand`: also work out `own`, and return null if the turn ran, taught or reported a flow after all.
 * Returns { model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, turns,
 * tool_calls, harness_version, wall_ms, rule, complete, own? } or null. It never guesses.
 */
export function measureTurn(transcriptText, { anchorUseId, byHand = false } = {}) {
  if (typeof transcriptText !== 'string' || typeof anchorUseId !== 'string' || !anchorUseId) return null;
  const { lines, all, turns } = index(transcriptText);
  const anchor = all.find((request) => tools(request).some((block) => block.id === anchorUseId));
  if (!anchor) return null;
  const T = turns.filter((start) => start < anchor.first).at(-1);
  if (T === undefined) return null;
  const next = turns.find((start) => start > anchor.first);
  const window = all.filter((request) => request.first > T && (next === undefined || request.first < next));
  if (window.length === 0 || window.some((request) => tools(request).some((block) => SUBAGENT.test(String(block.name))))) return null;
  // Not by hand after all: the turn ran, taught or reported a flow, or ran a saved script or a plan's command directly.
  if (byHand && window.some((request) => tools(request).some((block) => RAN_A_FLOW.test(String(block.name)) || /gravitas-ok|\.gravitas/i.test(JSON.stringify(block.input ?? ''))))) return null;
  // Not a measure of the task: the turn did not do it (bug 46).
  if (byHand && !didWork(window)) return null;
  const sum = total(window);
  if (!sum) return null;
  const end = next === undefined ? lines.length - 1 : next - 1;
  const usage = { ...sum, wall_ms: activeTime(lines, T, end), ...toolTime(lines, window), rule: RULE, complete: tools(window.at(-1)).length === 0 };
  if (!byHand) return usage;
  // Gravitas's own requests in a by-hand turn: every tool they called was Gravitas's (or a tool search for it).
  const mine = window.filter((request) => { const used = tools(request); return used.length > 0 && used.every(OWN_TOOL); });
  const share = total(mine) ?? { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
  // Their time: from the line before the request to the last result of its calls. Unknown as soon as one stamp is missing.
  let wall = 0;
  for (const request of mine) {
    const ids = new Set(tools(request).map((block) => block.id));
    const results = lines.map((line, i) => ({ line, i })).filter(({ line, i }) => i > request.first && line?.type === 'user' && blocks(line).some((block) => block?.type === 'tool_result' && ids.has(block.tool_use_id)));
    const from = stamp(lines.slice(0, request.first).findLast((line) => onMain(line) && (line?.type === 'user' || line?.type === 'assistant')));
    const to = stamp(results.at(-1)?.line);
    if (wall === null || !Number.isFinite(from) || !Number.isFinite(to) || to < from) { wall = null; continue; }
    wall += to - from;
  }
  return { ...usage, own: { turns: mine.length, input_tokens: share.input_tokens, output_tokens: share.output_tokens, cache_read_tokens: share.cache_read_tokens, cache_write_tokens: share.cache_write_tokens, wall_ms: wall } };
}

/**
 * The session that taught a flow: what doing the task cost in it. `toolUseId` is the teach call's id. Only ever an
 * estimate on the meter's side. Returns the same fields as measureTurn (without `complete` and `own`), or null.
 */
export function measureTeach(transcriptText, { toolUseId } = {}) {
  if (typeof transcriptText !== 'string' || typeof toolUseId !== 'string' || !toolUseId) return null;
  const { lines, all, turns } = index(transcriptText);
  const call = all.find((request) => tools(request).some((block) => block.id === toolUseId));
  if (!call) return null;
  const turnBefore = (at) => turns.filter((start) => start < at).at(-1);
  const T = turnBefore(call.first);
  if (T === undefined) return null;
  const between = (from, to) => all.filter((request) => request.first > from && request.first < to);
  const thisTurn = between(T, call.first);
  let start = T;
  let window = thisTurn;
  if (!thisTurn.some((request) => tools(request).some((block) => !notTheTask(block)))) {
    const P = turnBefore(T);
    if (P === undefined) return null;
    start = P;
    window = between(P, T);
  }
  window = window.filter((request, i) => { const used = tools(request); return i === 0 || !(used.length > 0 && used.every(notTheTask)); });
  if (window.length && tools(window.at(-1)).length === 0) window = window.slice(0, -1);
  if (window.length === 0) return null;
  const sum = total(window);
  return sum ? { ...sum, wall_ms: activeTime(lines, start, window.at(-1).last), ...toolTime(lines, window), rule: RULE } : null;
}

const SHELL = /^(Bash|PowerShell)$/;
/**
 * The time the window's requests waited on their tool calls, and the session's first shell call if the window holds it.
 * Null when a call has no readable start or end: no figure, never a guess.
 */
function toolTime(lines, window) {
  const asked = new Map();
  lines.forEach((line, i) => { if (onMain(line) && line?.type === 'assistant') for (const block of toolUses(line)) if (!asked.has(block.id)) asked.set(block.id, { i, name: String(block.name), at: stamp(line) }); });
  const done = new Map();
  for (const line of lines) if (onMain(line) && line?.type === 'user') for (const block of blocks(line)) if (block?.type === 'tool_result' && !done.has(block.tool_use_id)) done.set(block.tool_use_id, stamp(line));
  const spans = [];
  for (const block of window.flatMap(tools)) {
    const from = asked.get(block.id)?.at;
    const to = done.get(block.id);
    if (to === undefined) continue; // a call whose result is not in the record yet (the turn's last line): nothing to time
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return { tool_ms: null, first_shell_ms: null };
    spans.push([from, to]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  let tool = 0;
  let open = null;
  for (const [from, to] of spans) {
    if (open && from <= open[1]) open[1] = Math.max(open[1], to);
    else { if (open) tool += open[1] - open[0]; open = [from, to]; }
  }
  if (open) tool += open[1] - open[0];
  const firstShell = [...asked.entries()].find(([, call]) => SHELL.test(call.name));
  const inWindow = firstShell && window.some((request) => tools(request).some((block) => block.id === firstShell[0]));
  const shellEnd = inWindow ? done.get(firstShell[0]) : undefined;
  const first = inWindow && Number.isFinite(shellEnd) && shellEnd >= firstShell[1].at ? shellEnd - firstShell[1].at : null;
  return { tool_ms: tool, first_shell_ms: first };
}

/** Active time of lines[from..to] on the main chain: first to last timestamp of each turn, summed. Null when any is unreadable. */
function activeTime(lines, from, to) {
  let total = 0;
  let turn = null;
  for (let i = from; i <= to; i += 1) {
    const line = lines[i];
    if (!onMain(line) || (line?.type !== 'user' && line?.type !== 'assistant')) continue;
    const at = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : Number.NaN;
    if (!Number.isFinite(at)) return null;
    if (isPrompt(line) && turn) { total += turn.last - turn.first; turn = null; }
    turn = turn ? { first: turn.first, last: at } : { first: at, last: at };
  }
  if (turn) total += turn.last - turn.first;
  return total >= 0 ? total : null;
}

/**
 * True when this session's record shows the plan's command for `runId` refused with the question about an unapproved
 * script, because nobody could answer it (`claude -p`; bug 45). A "no" from the person, or a turn that ended before the
 * command was tried, is not this, so the plugin hands back only this case.
 */
export function askRefused(transcriptText, runId) {
  if (typeof transcriptText !== 'string' || typeof runId !== 'string' || !runId) return false;
  const lines = parse(transcriptText);
  const ids = new Set(lines.flatMap((line) => toolUses(line)).filter((block) => String(block.name) === 'Bash' && String(block.input?.command ?? '').includes(`gravitas-ok ${runId}`)).map((block) => block.id));
  if (!ids.size) return false;
  return lines.some((line) => line?.type === 'user' && blocks(line).some((block) => block?.type === 'tool_result' && ids.has(block.tool_use_id)
    && /has not run on this computer before/.test(typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''))));
}

/**
 * Whether the person said no to the plan's own command (bug 56): its Bash call came back as Claude Code's refusal of a
 * tool use, not as the command's output. The guard's question that nobody could answer (askRefused) is not this.
 */
export function declined(transcriptText, runId) {
  if (typeof transcriptText !== 'string' || typeof runId !== 'string' || !runId) return false;
  const lines = parse(transcriptText);
  const ids = new Set(lines.flatMap((line) => toolUses(line)).filter((block) => String(block.name) === 'Bash' && String(block.input?.command ?? '').includes(`gravitas-ok ${runId}`)).map((block) => block.id));
  if (!ids.size) return false;
  return lines.some((line) => line?.type === 'user' && blocks(line).some((block) => {
    if (block?.type !== 'tool_result' || !ids.has(block.tool_use_id)) return false;
    const text = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '');
    return /doesn't want to proceed|tool use was rejected|permission to use bash has been denied/i.test(text) && !/has not run on this computer before/.test(text);
  }));
}

/** The one-time ticket the report or teach call returned, wherever Claude Code put the tool's answer. */
export function findTicket(toolResponse) {
  let text = '';
  try { text = typeof toolResponse === 'string' ? toolResponse : JSON.stringify(toolResponse ?? ''); } catch { return null; }
  return /mt_[A-Za-z0-9_-]{16,60}/.exec(text)?.[0] ?? null;
}

/** What the hook says beside the command's result once it has reported a clean run; the plan's instruction tells the assistant to look for such a note. */
export const REPORTED = 'Gravitas note: this run is reported as worked and the task is done. Do not call gravitas_report, and do not open, list or check what the command wrote (bug 54).';
/** The figure is the plugin's to show, at the end of the turn, when the whole turn can be counted. */
export const NO_RETELLING = 'State no saving, token count or time for it: Gravitas shows the person what it measured when this turn ends.';

const asText = (toolResponse) => { try { return typeof toolResponse === 'string' ? toolResponse : JSON.stringify(toolResponse ?? ''); } catch { return ''; } };
const RUN_ID = 'r[0-9a-z]{7,11}[.][0-9a-z]{1,12}';

/**
 * The plan a find or run call returned, if the hook may report it: its ticket, the run id in the command's success line
 * ("gravitas-ok <run id>") and, when the plan names a stored script, that script's file name. Null for any other answer.
 */
export function planOf(toolResponse) {
  const text = asText(toolResponse);
  const ticket = findTicket(text);
  const run = new RegExp(`gravitas-ok (${RUN_ID})`).exec(text)?.[1] ?? null;
  const file = /\.gravitas\/flows\/([a-z0-9][a-z0-9-]{0,99}\.v\d{1,6}\.[0-9a-f]{64}\.sh)/.exec(text)?.[1] ?? null;
  return ticket && run ? { ticket, run_id: run, ...(file ? { file } : {}) } : null;
}

/** A measuring run a find call answered with: "status":"by_hand", its ticket and run id. Null for any other answer. */
export function byHandOf(toolResponse) {
  const text = asText(toolResponse);
  if (!/status\\*"\s*:\s*\\*"by_hand/.test(text)) return null;
  const ticket = findTicket(text);
  const run = new RegExp(`run_id\\\\*"\\s*:\\s*\\\\*"(${RUN_ID})`).exec(text)?.[1] ?? null;
  return ticket && run ? { ticket, run_id: run } : null;
}

/** One PostToolUse JSON object whose text Claude reads beside the tool result, or '' for nothing. */
export function hookOutput(text) {
  return typeof text === 'string' && text.trim() ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text.trim().slice(0, 2000) } }) : '';
}
