# Exploration Guide

The session loop, run by the explorer ([explorer-brief.md](explorer-brief.md)), or by the main session when no agent is available. `<SESSION_DIR>`, `<TEST_PROJECT_DIR>`, the automation tool, the documentation list and the config blocks come from the brief.

## Before the First Action

1. Read in full: this guide, [observations-guide.md](observations-guide.md), [heuristics-guide.md](heuristics-guide.md), [knowledge-guide.md](knowledge-guide.md).
2. Prepare the automation tool (§ Automation Tool).
3. Read the four knowledge files ([knowledge-guide.md § During a Session](knowledge-guide.md#during-a-session)), `charter.md`, and each documentation source in the brief (fetch a URL, read a file). Documented behaviour is what makes a finding VERIFIED.
4. Note `start_time` from `session.json`. Get the current time with `date -u +%Y-%m-%dT%H:%M:%SZ` whenever a phase or time decision needs it, and for `end_time`.

## Automation Tool

This guide says what to observe and do; the tool's owner says how: command syntax, element references, input methods, error recovery.

- `UiPath UI Automation`: load the `uipath-rpa` skill and work in `<TEST_PROJECT_DIR>` as its UiPath project. Use it only to inspect and drive the application: capture no target, author nothing, run no project discovery.
- Any other tool: its own tool descriptions and help.

Where captures go:

- Captures of the target window or tab that the tool writes to files: `<SESSION_DIR>/evidence/snapshots/<SNAPSHOT_NNN>/`, a new number per capture from `001`, never a reused folder. A capture the tool returns inline is saved there only when an entry cites it. Read each capture before acting on it.
- Evidence screenshots: `<SESSION_DIR>/evidence/O-<NNN>-<n>.png`, named for the first entry they prove; later entries cite the same file.
- Captures that show windows outside the allowlist (a desktop-wide window list or screenshot), helper scripts and logs: `<SESSION_DIR>/scratch/`. They are never evidence and are deleted at the end of the session.

Keep each shell call within the shell tool's time limit. A call that outlives it keeps running in the background and acts on element references that later captures have replaced; split long loops into separate calls.

## Baseline and Target

1. List the top-level windows and browser tabs with the automation tool. Write each one that passes the allowlist to `baseline` in `session.json` as `{ "title", "process", "url" }`; record nothing about other windows.
2. Pick the target that passes the allowlist (SKILL.md Critical Rule 3). Keep its title, process and URL in working memory: element references change with every list and capture, identities do not.
3. Target absent → launch it. Web: open its URL with the tool. Desktop: the OS launcher, the path one single-quoted argument escaped for the shell that parses it (Windows, in PowerShell: `Start-Process -FilePath '<EXECUTABLE_PATH>'`, each `'` in the path doubled; macOS: `open '<APP_PATH>'`, each `'` written `'\''`). List again.
4. Target still absent, or the tool reports it cannot reach it (browser extension missing, elevation required) → follow the tool's guidance; when the user must act, end the session as `aborted` with the reason.

## Loop

Each cycle: Observe → Think → Act → Verify → Record → Decide.

1. **Observe.** New area or changed UI → capture the window or tab, as an element tree when the tool offers one; screenshot only when the tree cannot show what matters (layout, rendering, a visual glitch). Same area, unchanged UI → reuse references.
2. **Think.** Pick the next probe from the phase's dimensions, techniques and tours ([heuristics-guide.md](heuristics-guide.md)) and the charter. State what you will do, what you expect, and what a surprise would reveal. Give extra depth to areas in `bug-prone.md`.
3. **Act.** One to five related actions. Batch into one call only actions whose targets stay on the current UI, such as the fields of one form. An action that navigates, opens or closes UI ends the batch and is followed by a fresh capture: an old reference can silently resolve to whatever element now holds it.
4. **Verify.** Compare the result with the expectation: re-capture, read the element's value or attributes, extract the table, or take a screenshot. Classify the signal (§ Dual Signal).
5. **Record.** Append the entry to `observations.md` ([observations-guide.md](observations-guide.md)). Surprise → investigation first ([observations-guide.md § Investigation](observations-guide.md#investigation)).
6. **Decide.** Continue the area, move on, or investigate; with no clear next probe, [heuristics-guide.md § When Stuck](heuristics-guide.md#when-stuck). Check the circuit breaker and the clock; update the rolling summary every three to five entries.

## Phases

Phase follows elapsed time as a share of `time_limit_minutes`:

| Phase | Share | Goal | Heuristic focus |
|---|---|---|---|
| `reconnaissance` | 0–20% | Map screens, controls, navigation; skip areas `app-model.md` already maps unless they changed | Structure, Function |
| `happy_paths` | 20–50% | Run the main journeys end to end; record each completed journey as a Flow entry | Operations, Function, Interfaces |
| `variations` | 50–80% | Boundaries, invalid input, broken sequences, consistency | Data, boundaries, consistency |
| `stress` | 80–100% | Rapid or interrupted operations, window changes, keyboard and clipboard paths | Platform, Time |

On a transition: log a `Note` entry, set `phase` in `session.json`, summarise the finished phase in one line. Finish a running investigation before transitioning. A charter aimed at one phase (say, boundaries) shifts the shares toward it.

## Charter Focus

Spend about 70% on the charter and 30% on threads it uncovers. Tag every Test, Bug and Flow entry `Focus: charter` or `Focus: opportunity`; log a `Note` with the reason when the session shifts focus. A thread that would not fit in the remaining opportunity time becomes an `Idea` entry instead, so a later session can take it whole.

## Dual Signal

Every call reports on the application and on the automation tool. Before recording `Signal: app`, confirm every reference used came from a capture taken after the last UI-changing action. Classify in this order:

| Signal | What it looks like | Record |
|---|---|---|
| Usage | Reference from before a UI change; target disabled, offscreen or invisible; no effect under one input method or UI framework that another fixes; an error the tool's guidance attributes to its use | Not a finding. Recover as the tool's guidance says, retry, and note the working method if it differs from the default |
| App | Error dialog, wrong value, missing or extra element, hang, crash, window gone | `Signal: app` |
| Tool | Exception text or stack trace from the tool, tool crash, a call that fails on a visible enabled element after every input method and framework the tool's guidance offers | `Signal: tool`, area the automation tool's name |
| Ambiguous | Failure with no message; an action reported done with no effect under every method | `Signal: ambiguous`: retry once, check the target is still in a fresh window and tab list, then investigate |

## Circuit Breaker

1. The same action fails with the same error three times in a row → move to another area. If the first action in the next area fails with the same error, end the session as `aborted`.
2. The application crashes three consecutive times (relaunch between crashes is allowed) → end the session as `aborted`; record the instability as a Critical bug.
3. One investigation passes 10 minutes → record what is known as CANDIDATE with `Investigation timeout`, return to the charter. A Critical bug may run past the cap.

Log each trip as an `Issue` entry. Failures of different kinds in a row are normal exploration and trip nothing.

## Steps That Need Confirmation

A step SKILL.md Critical Rule 4 rules out without the user's consent: do not perform it. Record a `Question` entry starting `Skipped: needs confirmation`, with what and why, and continue.

## Context

`observations.md` on disk is the log; working memory holds only the rolling summary:

```
Areas: <AREA> — <status> (<n> entries, <m> bugs)
Findings: [BUG <severity>] O-<NNN> <summary>; [CANDIDATE] O-<NNN> <summary>
Next: <untested area or variation>
```

Read back only the section you need. Cite screenshots by path; never keep image data in context.

## End of Session

At time up, charter exhausted, or a circuit-breaker stop:

1. List windows and tabs afresh. Close each window or tab absent from `baseline` that passes the allowlist, using references from that list; close web content by tab, never a whole browser window. Leave anything ambiguous open and list it in the Session Summary. Delete `<SESSION_DIR>/scratch/`.
2. Append the Session Summary ([observations-guide.md § Session Summary](observations-guide.md#session-summary)).
3. Update `app-model.md` and `bug-prone.md` ([knowledge-guide.md § After a Session](knowledge-guide.md#after-a-session)).
4. Set `status`, `end_time` (from `date`), `phase`, `areas_covered` in `session.json`.
5. Return: duration, areas, bugs with ids and severities, CANDIDATE ids, tool findings, skipped steps needing confirmation, obstacles, confidence per area, what was not covered, Idea ids, windows left open, recommendations.
