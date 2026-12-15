# Gravitas for Claude Code

Replays repeated tasks from saved flows, so the same work costs fewer tokens the next time, and measures what each run cost from Claude Code's own token counts.

This repository is a Claude Code plugin marketplace with one plugin, `gravitas`, version 0.9.7. It connects Claude Code to the Gravitas connector at `connect.gravtechnologies.com`: when a routine task comes up again, Claude replays the steps it saved the first time instead of working the task out again, and the plugin measures what each run cost from Claude Code's own token counts.

## Install

```bash
claude plugin marketplace add Gravitas-Technologies/gravitas
claude plugin install gravitas@gravitas
```

Needs Node 18 or later on the PATH and a bash shell (on Windows, Git Bash, which Claude Code uses by default).

## Sign in

You need a connection code from Gravitas. It works once and runs out after a few days, so ask for a new one if it has.

1. Start `claude`.
2. Type `/mcp` and choose `plugin:gravitas:gravitas`.
3. Paste the connection code on the sign-in page that opens.

You sign in once. Updates of the plugin do not ask again.

## What the hooks do

At the start of a session, adds one sentence saying that gravitas_find is loaded already and that the server instructions say when to call it. Before each Gravitas call, under any server name, adds this plugin's version to the call's input so the connector knows the plugin is there (and, when GRAVITAS_CONTROL is set for a test harness, the measuring mode to a find call; in a cloud session, whether this computer can reach Gravitas; and to a find call, the short inputs this person last gave each flow, kept on this computer, so a flow that needs a folder or a date is planned at once). After a Gravitas find or run call, notes the plan and keeps a saved flow's script on this computer, and says so if it had to replace a copy that was changed here. Before a command that names the Gravitas folder, checks it: a saved script runs only through its plan's exact command, only if it is unchanged, and the person is asked first if it has not run on this computer; nothing else may touch that folder. When a plan's command has run and printed its success line, reports the run to Gravitas as worked, so Claude does not spend a request on the report; when it timed out, went to the background or was declined, hands the run back so no figure is told for it. Other commands do not start it. When the turn ends, hands this session's own token counts and active time for that turn to the Gravitas savings meter and shows the person what it measured, or why this turn was not measured. Numbers only, never any text of the conversation.

The plugin keeps saved scripts in `~/.gravitas/flows/` and checks a saved script before it runs: it runs only if it is unchanged, and you are asked before its first run on your computer. The details are in `plugins/gravitas/README.md`.

## What is sent to Gravitas

Numbers only, never any text of your conversation.

The SessionStart hook sends nothing: it prints a file that ships with the plugin.

When the command of a saved flow has run and printed its success line, the hook tells Gravitas that the run worked. When the turn ends it sends: input, output, cache-read and cache-write token counts for that turn (and how much of the cache write went to the 1-hour cache), the model name, the number of model requests and tool calls, the active time in milliseconds, the rule number (4), whether the turn's final answer was counted, the Claude Code version and this plugin's version. When a planned run never ran because its saved script waited for a yes nobody could give, it sends that run's ticket so the run is closed. After a `gravitas_teach` call it sends the same numbers for the turn that did the task. A one-time ticket from the tool call lets each hand-in through. No text of the conversation, no file names, no tool arguments and no command output leave the machine.

Which part of the session is counted (rule 4): the whole turn, from your prompt to Claude's final answer, for a replayed run and for a by-hand run alike. The details are at the top of `hooks/measure.mjs`.

It reads the session transcript, whose format Claude Code does not document. If the format is not what it expects it sends nothing and no figure is shown. Needs Node 18 or later on the PATH and a bash shell for the hooks (on Windows, Git Bash, which Claude Code uses by default).

## Documentation

https://gravtechnologies.com/docs
