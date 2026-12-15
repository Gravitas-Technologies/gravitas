# Gravitas for Claude Code

One plugin with five parts:

- the Gravitas connector (four tools: find, run, teach, report); it tells the connector that the plugin is there with a fixed header, `X-Gravitas-Plugin: 0.7`, so the assistant is not asked to report token counts. The header stays the same in later versions, so an update does not ask you to sign in again,
- a skill that tells Claude how to use saved flows well,
- a SessionStart hook that adds one paragraph to every session (`hooks/pickup.json`): this person saves routine tasks as Gravitas flows, so call `gravitas_find` first for a task that sounds routine. It names no flow. It runs again after `/clear` and after compaction,
- hooks that report a clean run for Claude, count the whole turn when it ends, hand the numbers to the Gravitas savings meter and show you what it measured (`hooks/meter.mjs`),
- a store of saved scripts in `~/.gravitas/flows/`, and a PreToolUse hook that checks a saved script before it runs (`hooks/store.mjs`, `hooks/guard.mjs`).

## What changed in 0.9.7

- **A routine that uses today's date replays from its saved script.** Until now a routine that wrote the date into a file or a heading could not be kept as a script, so Claude retyped it on every replay. Now the script works out the UTC date itself when it runs (ADR-0049).
- To get it, update the plugin and teach such a routine once more. Routines you saved earlier are not changed. A routine that also asks you for something, such as a folder, is still not kept as a script, and Claude says why when it is taught.
- No new sign-in: the connector entry is the same text.

## What changed in 0.9.6

- **A short list of your flows.** "List my flows" now gives one line per flow, most recently run first: its id, title, and what its measured runs saved or cost. One flow's summary and inputs come on request. Gravitas's own built-in tasks and demos are no longer mixed in (ADR-0045).
- **A flow that is slower says so.** A record now reads "saves money, costs time" (or the reverse) when that is what was measured. A flow whose measured runs took longer than doing the task by hand is no longer handed out as a ready plan: Claude tells you it exists and runs it when you ask, or when nobody is waiting (ADR-0047).
- **"Not measured" gives the reason**, such as how many by-hand runs are still needed, or that no run was counted by this plugin.
- **A never-used duplicate can be retired from Claude.** The list marks a flow of yours that nobody ever ran and that repeats another one. Say yes and Claude retires it; it can be brought back the same way. A flow that has runs, or is shared, is still retired in the panel with your PIN (ADR-0046).
- **No dead twin in the session instructions.** A never-run duplicate of one of your flows that has runs is no longer named there; it stays in the list and is found by its words (ADR-0041).
- No new sign-in: the connector entry is the same text. The hooks are unchanged.

## What changed in 0.9.5

- **Every shell step says what it changes.** Teaching refuses a shell call with no `"effect"`, so a flow that only reads or writes its own file is replayed as a ready plan (ADR-0043).

## What changed in 0.9.4

- **Taught flows finish the whole job.** Teaching refuses a flow that leaves writing its output file to Claude, and says how to put the write in the command. Replays then make no extra model turn: the repo hygiene flow went from 6 requests to 3 (ADR-0042).

## What changed in 0.9.0

- **Inputs remembered on your computer.** The plugin keeps the short inputs you last gave each flow (a folder, a date range, a list of sites; never long text such as an email) in its own data folder, and hands them to find. A flow that needs them is planned at once instead of Claude searching for them again. Only a flow that changes nothing outside its folder is planned this way (ADR-0038).
- **Flows of public web pages run on Gravitas.** A flow whose steps only fetch public pages is fetched by Gravitas itself and the pages come back in one answer, so it also works in claude.ai chat, Cowork and the Claude apps. Try `demo.web-headlines` (ADR-0039).
- The "reported" note no longer waits on the network, and a turn whose figure could not be handed in says so (bugs 54, 57). The note about a changed saved script reaches Claude too (bug 59).

## What changed in 0.8.0

- **No new sign-in.** The connector entry is the same text as in 0.7.0.
- **The claude.ai Gravitas connector no longer hides the plugin.** If you also have Gravitas connected in claude.ai, Claude Code may call its copy of the tools; the plugin now names itself in each such call (`hooks/mark.mjs`), so the run is still measured and replayed in one command.
- **Ordinary commands no longer start the meter hook.** Only the plan's own command (the one that prints `gravitas-ok`) does.
- **A plan that timed out, went to the background or that you declined is handed back.** No saving or loss is told for it.
- **The guard lets through commands that only look**, such as `git diff` of the runner's source or `grep -rn gravitas-run docs/`. Anything that could run or write is still refused.
- **Claude can read a manual first.** `gravitas_run {"flow":"gravitas.manual"}` returns what to tell you before the first use, how the tools go together, and two read-only demo flows to try (`demo.folder-types`, `demo.git-week`). A demo run is not measured or stored.
- Find ranks by the words that name the task's subject, so a flow that lacks one is never planned; teach repairs form problems instead of refusing, and refuses a near-copy of one of your own flows.

## What changed in 0.7.0

- **Updating from 0.6.0 asks you to sign in once more** (`/mcp`, then a connection code from the panel). The connector entry is now fixed text, so later updates will not ask again, and `GRAVITAS_CONTROL` no longer affects the sign-in.
- Flows that write their own report file can be labelled `"effect": "local"` and are kept as saved scripts from the first teach.
- `gravitas_find` is loaded at the start of a session, so Claude needs no tool search before it.
- If a saved script was changed on this computer, it is not run: it is moved to `~/.gravitas/changed/`, the stored copy is put back, and you are told.
- If a saved script needs your yes and nobody can answer (a headless `claude -p` run), Claude does the task by hand and the run is handed back.
- A run that cannot be measured (a subagent in the turn, a by-hand turn that did not do the task) says why.

## Install

```bash
claude plugin marketplace add Gravitas-Technologies/worker-backend
claude plugin install gravitas@gravitas
```

Then sign in to the connector once: start `claude`, run `/mcp`, choose `plugin:gravitas:gravitas`, and paste a connection code from the Gravitas panel (Your account, "Connect an AI tool"), or the code you were sent if you have no panel account.

`Gravitas-Technologies/worker-backend` is private, so that install needs git access to it (`gh auth login` and `gh auth setup-git`, or an SSH key). Anyone else adds the public copy instead, by the repository name they were given (see "Publishing the plugin").

## Publishing the plugin

`node tools/export-plugin.mjs <empty folder> --repo <owner>/<repo>` writes a public marketplace repository: the marketplace file, this folder byte for byte, and a README for an outside reader. It refuses, and writes nothing, if a file of the plugin reads a path outside this folder, holds something that looks like a secret or an internal host (a `workers.dev` or Access hostname, a `gravtechnologies.com` host other than `connect.` and `www.`), or if `.mcp.json` is not the committed bytes (it prints their sha256). It writes no licence while this repository has none; the owner chooses one first.

The owner creates the public repository and pushes the folder. Nothing in this repository changes. People outside the company then install with `claude plugin marketplace add <owner>/<repo>` and `claude plugin install gravitas@gravitas`. Export again for each release.

## What leaves the machine

The SessionStart hook sends nothing: it prints a file that ships with the plugin.

When the command of a saved flow has run and printed its success line, the hook tells Gravitas that the run worked. When the turn ends it sends: input, output, cache-read and cache-write token counts for that turn (and how much of the cache write went to the 1-hour cache), the model name, the number of model requests and tool calls, the active time in milliseconds, the rule number (4), whether the turn's final answer was counted, the Claude Code version and this plugin's version. When a planned run never ran because its saved script waited for a yes nobody could give, it sends that run's ticket so the run is closed. After a `gravitas_teach` call it sends the same numbers for the turn that did the task. A one-time ticket from the tool call lets each hand-in through. No text of the conversation, no file names, no tool arguments and no command output leave the machine.

Which part of the session is counted (rule 4): the whole turn, from your prompt to Claude's final answer, for a replayed run and for a by-hand run alike. The details are at the top of `hooks/measure.mjs`.

It reads the session transcript, whose format Claude Code does not document. If the format is not what it expects it sends nothing and no figure is shown. Needs Node 18 or later on the PATH and a bash shell for the hooks (on Windows, Git Bash, which Claude Code uses by default).

## By-hand runs

A saving is the difference to the same task done by hand. So until a task has three measured by-hand runs, Gravitas sometimes answers the find call with "do this yourself this once", and the plugin counts that turn. The first run after teaching is always a replay. A by-hand turn counts only if it did the task (it wrote something, or made at least three calls of its own). This happens only for a flow that changes nothing outside its folder (`read` or `local`): Gravitas never asks for a by-hand run of a flow that pushes, posts or sends, and such a flow shows no measured figure for now. Until the three exist, no figure is shown, only that there is none yet. After that each replay shows what it cost against the cheapest of the three by-hand runs (0.9.2 only; from 0.9.3 the median again, with the range against the cheapest and the most expensive by-hand run).

For test harnesses: start Claude Code with `GRAVITAS_CONTROL=always` to make every fitting find a by-hand run, or `GRAVITAS_CONTROL=never` to have none. A small hook puts the mode into the find call itself, so the sign-in is the same with or without the variable.

## Saved scripts

A flow that is one long `read` or `local` command is kept as a script in `~/.gravitas/flows/`, named by flow, version and the SHA-256 of its content, and the plan runs it with a short command. That way Claude neither reads nor retypes the script on every run. Before any such command runs, the plugin's PreToolUse hook checks two things:

- the file still hashes to the SHA-256 in its name; a changed file is refused;
- that exact content has been approved on this computer. It is approved when you taught the flow from this computer, or when you said yes to the question Claude Code shows you, with the whole script in it, before its first run here. A new version is new content, so it asks again.

Claude can run a saved script only through the exact command its plan gives. Any other command that names the Gravitas folder is refused, apart from ones that only look at a file, and the Write and Edit tools are refused there; do such things yourself.

`~/.gravitas/approved.json` lists what is approved. Delete an entry, or the file, to be asked again. `read` and `local` mean the flow says it changes nothing outside the folder it runs in (`local`: it writes files there). Gravitas refuses both labels for commands that push, post, send or deploy, and `local` for a command that plainly writes outside its folder, but they are labels, not a sandbox: read the script when you are asked. A stored script that was changed on this computer is never run: the plugin moves it to `~/.gravitas/changed/`, puts the stored copy back, notes it in `~/.gravitas/events.log` and tells you.

## Running a saved script with no Claude session

A flow kept as a script can run without Claude at all, so no model is called:

```bash
node ~/.claude/plugins/cache/gravitas/gravitas/<version>/bin/gravitas-run.mjs <flow id>
```

Run it in the folder where the task's files are, as Claude would. It does the same checks as the plugin's guard on the newest stored version: on this computer, unchanged, and approved here (taught from here, or you said yes once in Claude Code). Otherwise it refuses and runs nothing. It does not know whether the flow was retired since; delete the script from `~/.gravitas/flows/` to stop that. Each run is noted in `~/.gravitas/local-runs/` (flow, version, time, exit code; no output) and handed to Gravitas the next time you use a Gravitas tool in Claude Code; the panel's flow page shows your count. Claude itself cannot start it: inside a session a saved script runs only through its plan.

## Pointing it at another server

Set `GRAVITAS_CONNECTOR_URL` before starting Claude Code, for example to the staging connector. The connector address and the meter both read it.
