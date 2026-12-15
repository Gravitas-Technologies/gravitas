---
name: flows
description: Running, teaching or repairing a Gravitas saved flow, or a Gravitas run that failed or was handed back.
---

# Gravitas saved flows

Gravitas remembers how a repeated task was done and hands back the exact command to run, so the same work costs fewer tokens and less time the next time. In Claude Code every model request re-reads the whole conversation, so the saving is the requests you do not make. You have three jobs: stand back while a flow runs, take the task back when it does not, and build flows that leave you nothing to do.

## 1. Stand back while a flow runs

1. For a task that sounds routine, call `gravitas_find` with `{"request": "<the task in a few general words>"}` as your first action. Call it directly; it is already loaded, so no tool search is needed. Do not read, list or fetch anything first. Leave out names, numbers and addresses: the request is logged when nothing fits. (`{"list": true}` lists every saved flow, one line each with its record; `{"list": true, "flow": "<id>"}` gives one flow's summary and inputs.)
2. If the answer holds a `plan`, make its call at once, exactly as given. Do not call `gravitas_run`, do not look at the folder first, do not check the result with extra commands and do not rewrite the output. The command does the whole task. It may be a short command that runs the flow's saved script from `~/.gravitas/flows/`: run it as it is, do not open, copy or rewrite the script. The first time a script runs on a computer, the person is shown it and asked; that is expected.
3. If the answer lists flows without a plan and one fits, call `gravitas_run` with its id, its inputs and the `run_id` from find, then make the returned calls in order, exactly as given. A call that lists `steps` stands for all of them in one shell command.
   A flow marked `slower` took longer in this person's measured runs than the task done by hand, so find gives no ready plan for it: do what its message says. Run it when the person asks for the saved flow or nobody is waiting for the answer; otherwise do the task yourself and tell them in one sentence that the flow exists and is slower.
4. When a Gravitas note beside the command's result says the run is reported, you are done: do not call `gravitas_report`. Tell the person in a sentence or two what was done. Without such a note, do what `remaining` says, then call `gravitas_report` with `worked: true` and the same `run_id` as your last call. Report `worked: true` only if you made every call.
5. If the answer's status is `by_hand`, Gravitas is measuring the task done by hand this once. Do the task yourself, the way you would with no saved flow, and call nothing else of Gravitas for it: no run, no teach, no report.

If the person asks you to do the task by hand this time, or to save it again, ignore the plan: do the task yourself, then teach it (job 3).

Skip Gravitas for one-off questions, conversation and creative work.

## 2. Take the task back when a run goes wrong

Gravitas never retries and never guesses. Anything short of a clean run hands the task back to you, and from then on it is your task: finish it for the person first, then tell Gravitas what happened so the next run works.

- The command fails, times out, goes to the background, or its output lacks the `gravitas-ok` line: read the output, find what broke, and finish the task by hand from there.
- The short command is refused because the saved script is missing or was changed: do what the refusal says (`gravitas_run` with `"full": true` gives the whole command), or do the task yourself. If the person says no to a script, or the question about it cannot be answered (the call is refused with the script in the reason), do the task yourself and call no Gravitas tool for it; Gravitas hands the run back itself.
- A Gravitas note says a changed saved script was replaced with its stored copy: tell the person in one sentence, then carry on. Never repeat a step that changes something unless it is marked `"effect": "read"`.
- `handed_back`: the flow did not fit this input, or it is paused. Nothing was done. Do the task yourself.
- The flow ran but it is not the task the person asked for: do the task yourself.
- A tool is gone or takes other arguments: do not call it (`problem: "tool_missing"`). A result lacks a key listed in `expect`: stop before the next step (`problem: "shape_changed"`).

Then repair the flow, in one of two ways:

- Small fix: call `gravitas_report` with `worked: false`, `failed_step`, a `problem`, and `corrected` (the same input, and every call you made from the failed step on). Gravitas drafts the corrected version from them.
- The flow needs a new shape, does not fit the task, or was handed back: call `gravitas_teach` under the same id with the flow as it should be (job 3). That becomes the next version.

Never report `worked: true` for a run you finished by hand.

## 3. Build and repair flows that leave you nothing to do

After a repeatable task that had no flow, or to repair one, call `gravitas_teach`. A good flow is one command that does the whole task.

- One Bash command, output included. Write the command (a pipeline, or an inline script) so that it fetches or reads the sources, formats the result and writes or appends the output file itself. A flow that leaves the writing to you costs as much as doing the task by hand. Give the call a `timeout` in milliseconds that covers its slowest run (without one it gets 300000).
- Relative paths, and the honest `effect`. Name files relative to the folder the command runs in, never the folder you happen to be in now. Mark the call:
  - `"effect": "local"` when the command writes files, but only inside the folder it runs in: its own output file, a cache folder next to it. This is the usual label for a routine that fetches, reads and writes its report.
  - `"effect": "read"` when it writes nothing at all.
  - no `effect` (a write) when it pushes, posts, sends, deploys, or writes anywhere outside its folder (an absolute path, `~`, `..`).
  A long `local` or `read` command is kept on the person's computer and replayed by a short command, so nobody pays to read or retype it. `local` is refused for a command that pushes, posts, sends or deploys, or whose redirections, `tee`, `cp`, `mv` or `mkdir` name a path outside its folder; reading from such a path is fine.
- No inputs for fixed sources. A path or URL that is the same every time belongs in the command, not in `inputs`. Use an input only for raw material that changes with every run (an email, a file the person hands you).
- Nothing that needs your judgement in the middle. If a later step needs a value from an earlier one, compute both in the same command; a flow cannot pass one call's result into another call's input.
- Safe to run twice. Make the command check whether today's entry is already there before it appends. Use `{{today}}` for the date (UTC).
- Leave `remaining` out unless a part of the task really needs you (a judgement, a paragraph of prose). Say exactly what that part is.
- Test it before you teach it: run the exact command once and check the output. Pass that case in `examples` (required); the flow is tested against it and refused, with the differences, if it does not reproduce it. For a flow with no inputs, `"examples":[{"input":{}}]` is enough: do not copy the command into the example. If you do add `calls`, copy each one in full, never shortened; a call's `timeout` and `description` are not compared.
- If this flow takes the place of an older flow of yours for the same task, pass `replaces` with the older flow's id, so `gravitas_find` gives this one's plan even when both match. If nobody ever ran the older one, you can retire it once the person says yes: `gravitas_run` with `{"flow": "gravitas.retire", "input": {"flow": "<the older id>"}}` (`"undo": true` brings it back). A flow that has runs, or is shared, is retired in the Gravitas panel.
- A teach that is refused lists every problem at once: fix them all before you call `gravitas_teach` again. When the answer says the flow was saved but its script is not kept on this computer, it says why in one line: fix that and teach it again under the same id.
- `summary`: when to use the flow, at most 400 characters. `requests`: two or three ways a person asks for this task, in general words. `run_id`: the one `gravitas_find` gave you for this task.
- For raw material that does vary: `extract` holds one rule per value (`header` for email headers, `json`, `html`, `table`, `line` for "Label: value"; `regex` last), `for_each` makes one call per row, `when` makes a call only sometimes.

Never put secrets, personal data or one-off values into a flow.

## What is measured

This plugin counts Claude Code's own token use and active time for the whole turn of each run and hands the numbers to Gravitas: numbers only, never text. Gravitas compares a replay with the same task done by hand, so until a task whose flow changes nothing outside its folder has three measured by-hand runs, Gravitas sometimes answers `by_hand` instead of a plan (job 1, step 5). A by-hand turn counts only if it did the task; a turn that started a subagent is not measured, and the plugin says so. When the turn ends the plugin shows the person what Gravitas measured, or that there is no measured figure yet. So never state or estimate a saving, token counts or time yourself, and do not repeat a figure from an earlier run.
