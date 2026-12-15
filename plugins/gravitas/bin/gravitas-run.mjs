#!/usr/bin/env node
// Runs a saved Gravitas script by flow id, with no Claude session: no model is called at all, so "no AI call on a clean
// run" holds for the whole run, not only for the task (build 0.7.0, lane 4, ADR-0031).
//
//   node <plugin folder>/bin/gravitas-run.mjs [--timeout <seconds>] <flow id>
//
// It runs the script in the folder it is started from, the same folder a replay in Claude Code would run it in.
// The checks are the plugin guard's own (hooks/store.mjs, ADR-0028): the newest stored version of the flow must hash to
// the name it is stored under and be approved on this computer (taught from here, or the person said yes once in Claude
// Code). Anything else is refused and nothing runs; an older version is never run in its place. It works offline, so it
// does not know whether the flow was retired or paused since it was stored: retire removes it from Gravitas, not from disk.
// What it keeps: one line per run in ~/.gravitas/local-runs/pending.jsonl (flow, version, hash, start, active time, exit
// code; no output, no file names). The plugin hands those lines in at the next Gravitas call that carries a meter ticket,
// usually the next find in Claude Code (hooks/meter.mjs), and the panel counts them apart from replays.
// Exit codes: the script's own, or 124 when it was stopped at the time limit. The runner's own refusals use 64 to 69.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { home, judge, parseName, storeDir } from '../hooks/store.mjs';

const DEFAULT_TIMEOUT_S = 300;
const MAX_TIMEOUT_S = 3600;
const say = (text) => process.stderr.write(`gravitas-run: ${text}\n`);

/** A run id in the connector's format (r<time in base 36>.<random>), so a hand-in is counted once. */
const runId = (ms) => `r${ms.toString(36)}.${randomBytes(6).toString('hex').slice(0, 8)}`;

/**
 * The bash to run the script with, by absolute path. On Windows a bare "bash" can be a bash.exe in the current folder or
 * WSL's, which cannot open a Windows path, so Git Bash is looked up the way Claude Code finds it. Null when there is none.
 */
function bashPath() {
  if (process.platform !== 'win32') return ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash'].find((path) => existsSync(path)) ?? null;
  const set = process.env.CLAUDE_CODE_GIT_BASH_PATH;
  if (set && existsSync(set)) return set;
  const known = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe'].find((path) => existsSync(path));
  if (known) return known;
  const git = spawnSync('where.exe', ['git'], { encoding: 'utf8' }).stdout?.split(/\r?\n/).find((line) => line.trim());
  const fromGit = git ? join(dirname(dirname(git.trim())), 'bin', 'bash.exe') : null;
  return fromGit && existsSync(fromGit) ? fromGit : null;
}

function parse(argv) {
  let timeout = DEFAULT_TIMEOUT_S;
  let flow = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--timeout') { timeout = Number(argv[i + 1]); i += 1; continue; }
    if (argv[i].startsWith('-')) return null;
    if (flow !== null) return null;
    flow = argv[i];
  }
  const ok = flow && /^[a-z0-9][a-z0-9-]{0,99}$/.test(flow) && Number.isFinite(timeout) && timeout > 0 && timeout <= MAX_TIMEOUT_S;
  return ok ? { flow, timeout } : null;
}

async function main() {
  // Inside a Claude Code session a saved script runs only through its plan, which is metered as a replay (ADR-0031).
  if (process.env.CLAUDECODE) { say('refused: inside a Claude Code session a saved script runs only through its plan. Run this from your own terminal.'); return 69; }
  const args = parse(process.argv.slice(2));
  if (!args) { say(`usage: gravitas-run.mjs [--timeout <seconds, at most ${MAX_TIMEOUT_S}>] <flow id>`); return 64; }
  const names = (await readdir(storeDir()).catch(() => [])).map(parseName).filter((name) => name && name.flow === args.flow).sort((a, b) => b.version - a.version);
  if (!names.length) { say(`no saved script of flow "${args.flow}" is on this computer. Run the task once in Claude Code so Gravitas stores it.`); return 65; }
  // The guard's own decision for the plan command of the newest stored version: null means intact and approved.
  const chosen = names[0];
  const verdict = await judge(`bash ~/.gravitas/flows/${chosen.file} && echo "gravitas-ok ${runId(Date.now())}"`);
  if (verdict !== null) {
    say(verdict.decision === 'ask'
      ? `refused: version ${chosen.version} of "${args.flow}" has not been approved on this computer. Run it once in Claude Code and say yes when you are asked.`
      : `refused: ${verdict.reason}`);
    return 66;
  }
  const bash = bashPath();
  if (!bash) { say('refused: no bash was found (on Windows, Git for Windows; or set CLAUDE_CODE_GIT_BASH_PATH). Nothing ran.'); return 67; }

  const started = Date.now();
  const id = runId(started);
  const result = await new Promise((done) => {
    // Its own process group, so the time limit stops the script's children too.
    const child = spawn(bash, [join(storeDir(), chosen.file)], { stdio: 'inherit', cwd: process.cwd(), detached: process.platform !== 'win32' });
    let stopped = false;
    const stop = (signal) => { try { if (process.platform === 'win32') child.kill(signal); else process.kill(-child.pid, signal); } catch { /* already gone */ } };
    const timer = setTimeout(() => { stopped = true; say(`stopped after ${args.timeout} s`); stop('SIGTERM'); setTimeout(() => stop('SIGKILL'), 5000).unref(); }, args.timeout * 1000);
    child.on('error', () => { clearTimeout(timer); done({ started: false }); });
    child.on('close', (exit, signal) => { clearTimeout(timer); done({ started: true, code: stopped ? 124 : signal ? 128 + 15 : exit ?? 1 }); });
  });
  if (!result.started) { say('bash could not be started. Nothing ran, nothing was recorded.'); return 67; }
  const record = { run_id: id, flow: chosen.flow, version: chosen.version, sha256: chosen.sha256, started_at: new Date(started).toISOString(), wall_ms: Math.min(Date.now() - started, MAX_TIMEOUT_S * 1000), exit_code: Math.min(result.code, 255) };
  try {
    await mkdir(join(home(), '.gravitas', 'local-runs'), { recursive: true });
    await appendFile(join(home(), '.gravitas', 'local-runs', 'pending.jsonl'), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch {
    say('the run could not be recorded on this computer');
  }
  say(result.code === 0 ? `done: flow "${chosen.flow}" version ${chosen.version}, ${Math.round(record.wall_ms / 1000)} s, recorded` : `flow "${chosen.flow}" version ${chosen.version} ended with exit code ${result.code}, recorded`);
  return result.code;
}

main().then((code) => process.exit(code), (error) => { say(`could not run: ${error instanceof Error ? error.message : 'unknown error'}`); process.exit(68); });
