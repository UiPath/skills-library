# Observations Guide

Entry formats, tiers, bug details, investigation, and the session summary for `observations.md`. Report, review and tests read these fields by their labels; keep labels and spelling exact.

## Entries

Number entries `O-001`, `O-002`, … per session. Append each entry as soon as its cycle ends. Write a typed credential as `<CREDENTIAL>` in every field.

### One Line (Note, Question, Idea, Issue)

```markdown
### O-<NNN> [<HH:MM>] <Note|Question|Idea|Issue> - <text>
```

No field line.

- **Note:** phase transitions, focus shifts, `Investigating: <surprise>`, `Returning to charter after O-<NNN>`.
- **Question:** open questions, behaviour no oracle can judge, steps skipped for confirmation.
- **Idea:** an off-charter thread parked as a charter, `Explore <area> with <resources> to discover <information>`, so plan can queue it instead of the session drifting into it. What the charter asked for and the session did not reach goes under Not covered instead, not in both: plan reads each.
- **Issue:** what got in the way of testing (a login wall, missing test data, an input method that took several tries, an unstable window), ending with the minutes it cost, `(<n> min)`. The report's Obstacles and setup time come from it.

### Compact (Test PASS, NOTE)

```markdown
### O-<NNN> [<HH:MM>] Test - <Summary>
- `<tool call>` | Area: <area> | Tier: <TIER> | Oracle: <ORACLE> — <reference> | Verdict: <PASS|NOTE> | Focus: <charter|opportunity> | Signal: <success|app|tool|ambiguous>
```

### Full (Bug, Flow, Test FAIL)

```markdown
### O-<NNN> [<HH:MM>] <Bug|Flow|Test> - <Summary>
- Area: <screen or feature, e.g. Settings > Profile>
- Steps:
  1. <Verb> <Role> "<Name>" in <Window|Tab> "<Title>"[: "<text typed or option chosen>"]
  2. ...
- Commands: `<tool call>`, `<tool call>`
- Expected: <what should happen> (oracle: <ORACLE> — <reference>)
- Actual: <what was observed>
- Tier: <TIER> | Verdict: <VERDICT> | Severity: <Critical|High|Medium|Low> | Reproduced: <seen>/<attempts> | Focus: <charter|opportunity> | Signal: <success|app|tool|ambiguous>
- Evidence: evidence/O-<NNN>-1.png, evidence/snapshots/<SNAPSHOT_NNN>/<capture file>
```

Reuse an `Area:` string verbatim once the session has used it; area names drive counts and `bug-prone.md`.

Steps use the role and name the capture shows, so they double as manual test steps: verbs `Click`, `Double-click`, `Right-click`, `Type`, `Select`, `Check`, `Hover`, `Press <keys>`, `Open <URL>`, `Verify`. Include the input method when it differs from the default. `Severity:` and `Reproduced:` only on BUG.

`Actual:` states what was observed (`Total reads 19,99`); a diagnosis (`rounding error`) goes in `Investigation:` when the entry has one, otherwise nowhere, so a reader can tell evidence from interpretation.

### Categories and Verdicts

| Category | Use | Format |
|---|---|---|
| Test | Deliberate probe with an expectation | compact on PASS or NOTE, full on FAIL |
| Bug | Confirmed or suspected bug; verdict BUG | full |
| Flow | A completed happy-path journey, or a verified boundary behaviour worth guarding; verdict PASS whatever the tier; tests mode turns it into a regression test | full |
| Question | Open question, behaviour no oracle judges, or a step skipped for confirmation | one line |
| Note | Phase transition, focus shift, investigation start and end | one line |
| Idea | Off-charter thread parked as a charter for plan | one line |
| Issue | Obstacle to testing, with the minutes it cost | one line |

| Verdict | Meaning |
|---|---|
| PASS | Matched the expectation |
| FAIL | Did not match, not necessarily a bug (expectation unsure, environment) |
| BUG | Wrong (VERIFIED) or likely wrong (CANDIDATE) |
| NOTE | Informational |

## Tiers

Classify every Test, Bug and Flow entry before writing it, naming the oracle that judged it in `Oracle:` or `Expected:`. The oracle is what the behaviour is compared with; it decides how far the judgement can be trusted.

| Oracle | Expected result comes from | Reference |
|---|---|---|
| Claims | `sources.documentation` | URL or path, with the section |
| History | An entry in `knowledge/expected.md` | its `###` heading |
| Convention | An unambiguous convention: Save saves, Cancel discards, Ctrl+C copies, Ctrl+Z undoes, an error message names the actual error, arithmetic and calendars hold | the convention |
| Consistency | The application's own labels, tooltips and help; the same feature elsewhere in it; platform habits that vary, such as dialog button order and tab order | the compared element |
| Standards | A published standard: WCAG, ISO 8601, locale formats | the standard |
| User expectations | What a reasonable user would want, when nothing more specific applies | — |
| none | No oracle applies | — |

Claims, History and Convention fix the expected result. The others only suggest it: a label and a behaviour that disagree prove something is wrong, not which side.

1. Behaviour matches an entry in `knowledge/quirks.md` → write a Note `Known quirk: <quirk heading>` and do not flag it.
2. Claims, History or Convention fixes the expected result, with its reference cited → **VERIFIED**: PASS when it holds, BUG when it does not.
3. Only Consistency, Standards or User expectations says it looks wrong → **CANDIDATE** with verdict BUG. Review decides.
4. Any other case → **OBSERVATION**: it holds against Consistency, Standards or User expectations, or no oracle applies (first encounter, could go either way). PASS when it holds or repeats an earlier observation, NOTE otherwise. Behaviour you cannot explain also gets a Question, so it reaches a human.

### Severity

| Severity | Criteria |
|---|---|
| Critical | Crash, data loss, security exposure, core workflow blocked |
| High | Major feature broken, wrong data, no workaround on an important path |
| Medium | Partly broken with a workaround; usability defect that misleads |
| Low | Cosmetic, unlikely edge case, label or tooltip text |

## Bug Details

A BUG of Medium or higher adds these lines to its full entry:

```markdown
- Environment: <OS version>, <app version if known>, <automation tool and its version>
- Investigation: <variations tried, scope found, consistency>
- Workaround: <workaround or None known>
```

## Investigation

On a surprise, before recording the finding:

1. **Start.** Log a Note `Investigating: <surprise>`.
2. **Reproduce.** Repeat the action from the same state at least once before recording, and write the outcome as `Reproduced: <seen>/<attempts>`: a bug seen once may be a stale ref or a timing accident. Different result → two more tries; a bug seen on only some tries is intermittent, and its summary says so.
3. **Isolate.** Vary one input, path or timing at a time until the trigger is "breaks when X is Y".
4. **Characterise.** Severity, scope (one element or all alike), consistency, user impact.
5. **Record.** Full entry with the isolated steps and evidence before, during and after.
6. **Return.** Log a Note `Returning to charter after O-<NNN>`. Time cap: [exploration-guide.md § Circuit Breaker](exploration-guide.md#circuit-breaker).

## Session Summary

Append at the end of the session, counting as [workspace-guide.md § Counts](workspace-guide.md#counts) does:

```markdown
---

## Session Summary

- Status: <complete|aborted> (<abort reason>) | Duration: <minutes> min | Phase reached: <phase>
- Areas: <area> (<n> entries), ...
- Bugs: O-<NNN> [<severity>, <tier>] <summary>; ...
- Candidates for review: O-<NNN>, ...
- Tool findings: O-<NNN> <summary>; ...
- Skipped, needs confirmation: O-<NNN> <what>; ...
- Obstacles: O-<NNN> <what> (<n> min); ...
- Confidence: <area> <High|Medium|Low> — <probes run, what was not reached>; ...
- Not covered: <charter part or area> — <why>; ...
- Ideas: O-<NNN>, ...
- Left open: <window or tab the session could not close safely>; ...
- Recommendations: <follow-up investigations>
```

Confidence is how far the session's testing of each charter area can be trusted, so it always carries its basis. It rates the testing, not the area: bugs show in the Bugs line.

| Confidence | When |
|---|---|
| High | Main paths and variations probed |
| Medium | Partly probed |
| Low | Little probed, or blocked |

Not covered names what the charter asked for and the session did not reach. A reader cannot see an untested area any other way.
