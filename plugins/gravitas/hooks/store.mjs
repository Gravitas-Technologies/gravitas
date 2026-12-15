// Saved scripts on the person's computer (ADR-0028). A long read-only flow is one script; replaying it should cost the
// assistant neither the reading nor the re-typing of that script, and Claude Code refuses very long commands on Windows.
// So the plugin keeps the script in ~/.gravitas/flows/<flow>.v<version>.<sha256>.sh and the plan names it in a short command.
// A short command hides what it runs, so two things hold, checked by the PreToolUse hook (guard.mjs) before every run:
// - the file's content must hash to the sha256 in its name, so nothing can be swapped in under a known name;
// - that sha256 must be approved on this computer. It is approved when the flow was taught from here (the person's own
//   session wrote and ran the script), or when the person said yes to the question the hook asks, with the whole script
//   in it, before the first run. A new version is a new hash, so any change asks again.
// The guard is an allowlist: a shell command that names the Gravitas folder in any way is refused unless it is exactly the
// plan's command (`bash ~/.gravitas/flows/<file> && echo "gravitas-ok <run id>"`) or only looks at files. So there is no
// second spelling of a path, no `cd` into the folder and no "copy, then run" for the check to miss. The Write and Edit
// tools are refused in that folder too: only the plugin's own hooks put files there.
// Pure helpers and small file operations; nothing here talks to the network.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The same folder the shell's "~" names. Git Bash on Windows hands HOME to node as a Windows path; os.homedir() is the fallback. */
export const home = () => (process.env.GRAVITAS_HOME || process.env.HOME || homedir());
export const storeDir = () => join(home(), '.gravitas', 'flows');
const approvedFile = () => join(home(), '.gravitas', 'approved.json');
/** SHA-256 of a text's UTF-8 bytes, or of raw bytes. */
export const sha256 = (content) => (typeof content === 'string' ? createHash('sha256').update(content, 'utf8') : createHash('sha256').update(content)).digest('hex');
const askedFile = (hash) => join(home(), '.gravitas', 'asked', hash);

/**
 * The script the server saves for a one-command flow that used {{today}}: the taught text kept whole, with the date worked
 * out by the shell when it runs. Byte for byte what shared/flow.ts datedScript makes (a test holds the two together), so
 * the hash of what this session taught can be checked against the name the server gave.
 */
export function datedScript(script) {
  const token = '@@GRAVITAS_TODAY@@';
  const body = String(script).replace(/\{\{\s*today\s*\}\}/g, token);
  return `# Gravitas: the script that was taught is kept whole below; ${token} in it becomes the UTC date when it runs.\n` +
    `IFS= read -r -d '' GRAVITAS_SCRIPT <<'GRAVITAS_SCRIPT_END' || true\n${body}\nGRAVITAS_SCRIPT_END\n` +
    `eval "\${GRAVITAS_SCRIPT//${token}/$(date -u +%F)}"`;
}

const NAME = /^([a-z0-9][a-z0-9-]{0,99})\.v(\d{1,6})\.([0-9a-f]{64})\.sh$/;
/** { file, flow, version, sha256 } for a stored script's file name, else null. */
export function parseName(file) {
  const match = NAME.exec(String(file ?? ''));
  return match ? { file: match[0], flow: match[1], version: Number(match[2]), sha256: match[3] } : null;
}

/**
 * Any way of naming the Gravitas folder, or the standalone runner (bin/gravitas-run.mjs): the guard looks at every command
 * that does. The runner is for runs with no Claude session; inside one, a saved script runs only through its plan.
 */
// The folder's name ends at ".gravitas": a sibling such as ~/.gravitas-bench or a file called .gravitasrc is somebody
// else's, and refusing it cost every plugin-on trial of the 0.9.7 round its Write and Edit calls (bench/suite/results/0.9.7).
// A dot after the name still counts as the folder, because Windows drops trailing dots from a path.
export const NAMES_FOLDER = /\.gravitas(?![\w-])|gravitas-run(?!\w)/i;
/** The folder alone: the Write and Edit tools are refused there (not on the runner's own source file in a checkout). */
const THE_FOLDER = /\.gravitas(?![\w-])/i;
// Looking at a stored script is not running it. No pager (a pager can start a shell), nothing that could chain or expand.
const VIEWER = /^\s*(cat|head|tail|wc|ls|sha256sum|shasum|stat|grep)\s[^;&|`$()<>\n\\]*$/;
// Bug 55: commands that only look, chained with pipes or &&, may name the folder or the runner too (a search for
// "gravitas-run" in a checkout, a git diff of the runner's source). An allowlist, programs and options both: each part
// starts with a program that neither runs another program nor writes a file with any option (cat, head, tail, wc, ls,
// stat, sha sums, grep, cut, tr), or with rg or a read-only git command whose options are limited below. Anything else,
// a substitution, a redirection, ; or a background & makes the whole command "other", and it is refused.
// Not allowed on purpose (review of 10 Dec 2026): sort and uniq (they write files; GNU takes abbreviated options such as
// --compr=<program>), rg's long options (--pre and --hostname-bin run programs), git add (clean filters can run programs)
// and git grep (-O opens a pager program).
const PLAIN = /^(?:cat|head|tail|wc|ls|stat|sha256sum|shasum|grep|egrep|fgrep|cut|tr)$/;
const GIT_LOOKS = /^(?:diff|log|show|status|blame|ls-files)$/;
// Long git options that run a program or write a file, and every abbreviation of them (git rejects most, not all).
const GIT_REFUSED = ['output', 'ext-diff', 'textconv', 'exec', 'open-files-in-pager'];
function partLooks(part) {
  const words = part.split(/\s+/);
  const [program, sub] = words;
  if (PLAIN.test(program)) return true;
  if (program === 'rg') return words.slice(1).every((word) => !/^['"]?-/.test(word) || /^-[nilcwFSvHo]+$/.test(word));
  if (program === 'git' && GIT_LOOKS.test(sub ?? '')) {
    return words.slice(2).every((word) => {
      const long = /^['"]?--([A-Za-z-]+)/.exec(word)?.[1];
      return !long || !GIT_REFUSED.some((name) => name.startsWith(long.toLowerCase()));
    });
  }
  return false;
}
function onlyLooks(text) {
  if (/[;`$()<>\n\r]/.test(text) || /(?<!&)&(?!&)/.test(text)) return false;
  return text.split(/\|\|?|&&/).map((part) => part.trim()).every((part) => part !== '' && partLooks(part));
}
const RUN_ID = 'r[0-9a-z]{7,11}[.][0-9a-z]{1,12}';
const PLAN = new RegExp(`^\\s*bash ~/\\.gravitas/flows/([a-z0-9][a-z0-9-]{0,99}\\.v\\d{1,6}\\.[0-9a-f]{64}\\.sh) && echo "gravitas-ok ${RUN_ID}"\\s*$`);
/** The stored script a command runs when it is exactly the plan's command, else null. */
export const planScript = (command) => parseName(PLAN.exec(String(command ?? ''))?.[1]);
/**
 * How a shell command stands to the Gravitas folder: "none" (it does not name it), "view" (it only looks), "plan" (it is
 * exactly a plan's command, with `name` the script it runs) or "other" (anything else, which is refused).
 */
export function scriptsIn(command) {
  const text = String(command ?? '');
  if (!NAMES_FOLDER.test(text)) return { kind: 'none' };
  if (VIEWER.test(text) || onlyLooks(text)) return { kind: 'view' };
  const name = planScript(text);
  return name ? { kind: 'plan', name } : { kind: 'other' };
}

export async function readApproved() {
  try { const all = JSON.parse(await readFile(approvedFile(), 'utf8')); return all && typeof all === 'object' && !Array.isArray(all) ? all : {}; } catch { return {}; }
}
/** Notes that this content may run on this computer: `how` is "taught" (the flow was taught from here) or "asked" (the person said yes to the question). */
export async function approve(name, how) {
  const all = await readApproved();
  if (all[name.sha256]) return;
  all[name.sha256] = { flow: name.flow, version: name.version, how, at: new Date().toISOString() };
  await mkdir(join(home(), '.gravitas'), { recursive: true });
  const tmp = `${approvedFile()}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(all, null, 1), { mode: 0o600 });
  await rename(tmp, approvedFile());
}

/** The stored script's text when the file is there and its bytes hash to its name; "missing" or "changed" otherwise. */
export async function readStored(name) {
  let bytes;
  try { bytes = await readFile(join(storeDir(), name.file)); } catch { return { state: 'missing' }; }
  return sha256(bytes) === name.sha256 ? { state: 'ok', text: bytes.toString('utf8') } : { state: 'changed' };
}

/** The guard notes that it asked about this content; a run that follows is the person's yes (approveAsked). */
export async function noteAsked(name) {
  await mkdir(join(home(), '.gravitas', 'asked'), { recursive: true });
  await writeFile(askedFile(name.sha256), new Date().toISOString(), { mode: 0o600 });
}
/** True when the guard asked about this content and no run has answered it yet (the person's yes removes the note). */
export async function waitsForYes(name) {
  try { await readFile(askedFile(name.sha256)); } catch { return false; }
  return !(await readApproved())[name.sha256];
}

/**
 * A stored script whose bytes no longer hash to its name was changed on this computer (bug 40). It is moved aside to
 * ~/.gravitas/changed/, never run, so the plugin can put the server's copy in its place and say so. Returns where it went.
 */
export async function setAside(name) {
  const dir = join(home(), '.gravitas', 'changed');
  await mkdir(dir, { recursive: true });
  const to = join(dir, `${name.file}.${new Date().toISOString().replace(/[:.]/g, '-')}`);
  await rename(join(storeDir(), name.file), to);
  // A line per event, numbers and names only, so the person (or a tester) can see what happened and when.
  await import('node:fs/promises').then((fs) => fs.appendFile(join(home(), '.gravitas', 'events.log'), `${JSON.stringify({ at: new Date().toISOString(), event: 'changed_script_replaced', flow: name.flow, version: name.version, kept_at: to })}\n`)).catch(() => {});
  return to;
}

/** After the plan's command ran: approves the script only if the guard asked about exactly this content and the file is still intact. */
export async function approveAsked(name) {
  try { await readFile(askedFile(name.sha256)); } catch { return false; }
  await rm(askedFile(name.sha256), { force: true });
  if ((await readStored(name)).state !== 'ok') return false;
  await approve(name, 'asked');
  return true;
}

/** Keeps a script under its name. Refuses content that does not hash to the name. True when the file is there afterwards. */
export async function keep(name, script) {
  if (typeof script !== 'string' || sha256(script) !== name.sha256) return false;
  await mkdir(storeDir(), { recursive: true });
  const path = join(storeDir(), name.file);
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, script, { mode: 0o600 });
  await rename(tmp, path);
  return true;
}

// A flow definition is at most 20,000 bytes, so a script always fits; anything longer is refused, never shown in part.
const SHOWN = 24000;
// Characters that could hide or rewrite lines in a prompt (carriage return, escape codes, other controls) are made visible.
const visible = (text) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u0080-\u009f\u202a-\u202e\u2066-\u2069]/g, (ch) => `<0x${ch.codePointAt(0).toString(16)}>`);
const REFUSED = 'Gravitas runs a saved script only through the exact command its plan gives, and nothing else may touch the Gravitas folder. This command is refused. Use the plan\'s command as it was given, or do the task yourself.';

/**
 * What the PreToolUse hook decides for a shell command. Null: nothing to say (it does not name the Gravitas folder, it only
 * looks, or it is a plan's command for an intact, approved script), and Claude Code's own permission rules go on as usual.
 * Otherwise { decision: "ask" | "deny", reason }.
 */
export async function judge(command) {
  const found = scriptsIn(command);
  if (found.kind === 'none' || found.kind === 'view') return null;
  if (found.kind === 'other') return { decision: 'deny', reason: REFUSED };
  const { name } = found;
  const stored = await readStored(name);
  if (stored.state === 'missing') return { decision: 'deny', reason: `The saved script of flow "${name.flow}" (version ${name.version}) is not on this computer and could not be fetched. Call gravitas_run with {"flow":"${name.flow}","full":true} to get the whole command, or do the task yourself.` };
  if (stored.state === 'changed') return { decision: 'deny', reason: `The saved script of flow "${name.flow}" (version ${name.version}) was changed on this computer after it was stored, so Gravitas will not run it. Tell the person; then call gravitas_run with {"flow":"${name.flow}","full":true}, or do the task yourself. The file: ${join(storeDir(), name.file)}` };
  if ((await readApproved())[name.sha256]) return null;
  if (stored.text.length > SHOWN) return { decision: 'deny', reason: `The saved script of flow "${name.flow}" is too long to show in full, so Gravitas will not ask to run it. Call gravitas_run with {"flow":"${name.flow}","full":true}, or do the task yourself.` };
  const shown = visible(stored.text);
  const odd = shown !== stored.text ? ' It holds control characters, shown here as <0x..>: read it with care.' : '';
  await noteAsked(name);
  // Under `claude -p` nobody can answer: Claude Code refuses the call and Claude reads this text instead (Claude Code hooks
  // reference, read 2026-12-09). So it also says what Claude does then: the task by hand, this once (bug 45). The plugin
  // hands the planned run back at the end of the turn, so its row in the ledger closes (meter.mjs).
  return { decision: 'ask', reason: `Gravitas wants to run the saved script of flow "${name.flow}" (version ${name.version}), which has not run on this computer before. It is marked as changing nothing outside this folder: it may fetch, and it may write files in the folder it runs in. If you say yes, this exact script may run again without asking; any change to it asks again.${odd} ${stored.text.split('\n').length} lines, stored at ${join(storeDir(), name.file)}. If this call is refused because nobody could answer, do the task yourself this time, the way you would without Gravitas, and call no Gravitas tool for it; then tell the person the script waits for their yes in a session where they can answer. The whole script:\n\n${shown}` };
}

/** Files in the Gravitas folder are the plugin's to keep: the Write and Edit tools are refused there. Null for any other path. */
export function judgePath(path) {
  return THE_FOLDER.test(String(path ?? '')) ? { decision: 'deny', reason: 'Files in the Gravitas folder are kept by the Gravitas plugin and are not edited by hand. This is refused.' } : null;
}
