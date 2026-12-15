#!/usr/bin/env node
// PreToolUse hook, started only for a tool call that names the Gravitas folder (hooks.json filters first).
// Bash and PowerShell: decides whether a saved script may run. Write and Edit: refused in that folder. See store.mjs.
// Anything it cannot check is refused, never waved through.
import { judge, judgePath, NAMES_FOLDER } from './store.mjs';

const say = (decision, reason) => new Promise((done) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } }), done));

async function main() {
  let stdin = '';
  for await (const chunk of process.stdin) stdin += chunk;
  const event = JSON.parse(stdin);
  if (event.hook_event_name !== 'PreToolUse') return;
  const input = event.tool_input ?? {};
  let verdict = null;
  if (event.tool_name === 'Bash') verdict = await judge(input.command);
  // No plan runs a saved script through PowerShell, so nothing there may name the folder at all.
  else if (event.tool_name === 'PowerShell') verdict = NAMES_FOLDER.test(String(input.command ?? '')) ? await judge(`refused: ${input.command}`) : null;
  else verdict = judgePath(input.file_path ?? input.notebook_path ?? input.path);
  if (verdict) await say(verdict.decision, verdict.reason);
}

main().catch(() => say('deny', 'Gravitas could not check this call, so it is refused. Do the task yourself.')).finally(() => process.exit(0));
