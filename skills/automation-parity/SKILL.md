---
name: automation-parity
description: "Check how faithfully a UiPath replacement reproduces the automation it replaces: a migration or refactor built by hand, by a tool or from a genome, from a UiPath project or another platform's export. Answer keys written from the source blind to the replacement, the replacement graded fact by fact, its added effects and behaviour listed, every difference re-graded blind and matched to the owner's change list, scores by script, and a report of what matches, differs, is missing, intended or added. For writing or building a genome→uipath-planner or uipath-genome; for a code quality review→uipath-review; for the changes between two versions of one workflow→a plain diff."
---

# Automation Parity

> UiPath-approved community skill. Maintained by its author.

A team has replaced an automation (A, the source) with UiPath projects (B, the replacement) and wants to know how much of A's behaviour B keeps. This skill writes answer keys from A that never see B, grades B against them fact by fact, lists what B adds, re-grades every difference blind, matches the differences to the changes the owner made on purpose, and scores the result by script. The output is a report per pair of components: a score, every difference with A's and B's lines and what it does in use, the additions, the intended changes, and what to raise with the owner.

## When to use

- B replaces A: a migration from another platform, a refactor of an older UiPath project, a rebuild from a genome. On demand, with or without a genome.
- Not for two automations that do not replace one another, nor for the changes between two versions of one workflow.
- The direction matters: the score says how much of A is in B; swapping them gives another report.

## Critical Rules

1. **Each role is a fresh agent with only its brief.** A fresh agent is a subagent, or a separate session where the coding agent has none, started with the brief file from [references/briefs.md](references/briefs.md) as its only instructions. A role that sees what it must not grades toward it: the key writer never sees B or the change list, graders and verifiers never see the change list, and a verifier is never told the first verdict.
2. **The change list is read only at reconciliation**, so no grader can excuse a difference with it.
3. **Scores and counts come from the scorer**, [scripts/parity-score.mjs](scripts/parity-score.mjs), never from an agent's reply or from adding up by hand. A grader's own sum is a cross-check.
4. **You are the lead, not a grader.** You fill the briefs, start the agents, check their files, apply their re-grade lines and write the report. A verdict changes only through a verifier's, a disagreement ruling's or the reconciler's line, or a key correction the source's lines prove.
5. **Read-only on A and B.** Nothing is deployed, published or run against a tenant; runs are script steps over inputs an agent writes, in its own scratch folder.
6. **No real data in this skill's files.** The work folder holds the customer's facts; keep it outside every repository.

## Prerequisites

- A: the source project folders, or another platform's export. An export is read through the framework pack for its platform (Set up step 2), and the report says that reading's accuracy is unmeasured. The pack's script needs Python 3.12 or later.
- B: the replacement's project folders, and the source of each library B calls, at the version B pins.
- The owner's change list: the changes made on purpose (design notes, release notes, a list). Without one, every difference is reported `not listed`.
- Node.js 18 or later for the scorer, `node <SKILL_DIR>/scripts/parity-score.mjs`, where `<SKILL_DIR>` is the folder holding this file. It uses built-in modules only, so there is nothing to install. It reads the key and grade files it is given, writes no file and prints its results.

## Workflow

### 1. Set up

1. Ask only for what the request does not give: A and its components, B and its libraries, the change list, the documents and tests that describe A or the change (closed to graders), and a work folder outside both.
2. **A is another platform's export → resolve the pack that reads it.** Ask which framework pack to use: UiPath's (https://github.com/UiPath/business-logic-extraction), or another as a folder path or git URL. Unpack UiPath's from `https://github.com/UiPath/business-logic-extraction/archive/refs/heads/main.tar.gz` into `<WORK>/pack/` and clone a git URL there; a folder path is used as it is. Before running another pack's script, tell the user that it runs on this machine and that its guide directs every role, and go on only on their yes. `<PACK_DIR>` is the pack's root. Select the row of `<PACK_DIR>/README.md` § Frameworks whose detection matches A, and run the row's script before any agent reads A: `check` first, then `profile` and `cards`, writing to `<WORK>/inventory/`. No pack, or no row matches → stop: no key is written from a platform nobody has read. Note the pack, its commit or download date, and the row's folder for the report.
3. **Pair the components.** Propose which B components take over which A components, from entry points and triggers; the user confirms. A component of A with no counterpart is not keyed; the report lists it as not migrated.
4. **Plan the keys.** One key per A project, or per top-level object of an export as the inventory lists them; split a project too large for one context along its folders; key code shared by several projects once, in a key of its own. Budget by size, a library like a project, and an export object by the size of its rendering: about 25 facts for a small one, 45–70 for a larger one, 80–110 for a large one. Form groups of keys one agent can write or grade in one context.
5. Create `<WORK>/answer-key/`, `<WORK>/grades/`, `<WORK>/briefs/`. Copy [references/rubric.md](references/rubric.md) to `<WORK>/grades/rubric.md`.

### 2. Keys

1. Fill the Key writer brief; start one writer per group, all at once. The assignment names the keys, budgets and scopes, nothing else.
2. On each return run `node <SKILL_DIR>/scripts/parity-score.mjs keys <WORK>/answer-key`. A key goes back to its writer, with the lines at issue, when its facts do not parse, when its `## Effects` list names a fact the key lacks, or when a fact keys internal storage: storage its own `## Effects` list marks internal, the mechanics the brief names (item priorities and statuses, timeouts, the storage's own retries), or storage another key's process reads back in the same run, which no writer of one key can see.
3. Fill the rubric's maxima from that output. The rubric does not change after the first grade.

### 3. Grade

1. Start, all at once, one grader per group (Grader brief) and one effects pass (Effects pass brief, every key).
2. On each grade, run `node <SKILL_DIR>/scripts/parity-score.mjs coverage <WORK>/answer-key <the grade>`: 0 problems, or the grader fixes its own file. Read every `met` row with a note: one naming a value of the fact that B lacks joins the facts to verify.
3. Check the effects file: each row's Matches names a fact a key holds, or `added`.

### 4. Verify

1. List every fact below met (and the `met` rows of step 3.2), by id only, never with a verdict. List the additions: each effect marked `added`, and each line of every grade's Build additions, numbered `B1` onwards. Start one verifier per group for the facts and one for the additions (Verifier brief).
2. Run `node <SKILL_DIR>/scripts/parity-score.mjs disagree <the grades, comma-separated> <the verify files, comma-separated>`. Each fact it prints as `not graded again` goes back to its verifier. All the others go to one fresh agent with both verdicts, locations and notes, neither marked as the first (the disagreement form of the brief). Its outcome in use replaces the verifier's. Each of its verdicts that differs from the grade becomes a line `- <key> F<n>: <old> -> <new> (verification)` under a `## Re-grade` heading at the end of the grade file that holds the fact; add the heading when the file has none.
3. A key error a verifier reports: read the source lines it cites; correct the fact in the key, appending ` Corrected <date> from the source (<file>:<lines>).`, and re-grade the row when the correction changes it.
4. Read every `wrong, untold` and `stops, untold` in B's lines yourself, and in the package documentation where it rests on what an activity does by itself: these lead the report. One that does not hold goes back to its verifier with the lines.
5. An addition ruled `keyed`, `same as` another, `internal` or `no behaviour` is no addition. One ruled `not keyed` is a fact the key lacks: write it into the key, dated, with the source lines; the group's grader grades it into its own file and its verifier re-grades it. An addition ruled `not keyed` that the rubric calls internal (an item's priority or status) stays internal; say so in the report.
6. Run `node <SKILL_DIR>/scripts/parity-score.mjs score <the grades>`: the score before reconciliation.

### 5. Reconcile

1. Fill the Reconciler brief with every fact still below met (with the verifier's note) and every addition still `added`; start one agent.
2. Read every ruling that cites an item keeping a behaviour as it is, and five other `intended` and five `not listed` rulings, against the items they cite. Send the rulings that break the brief's rules back to the reconciler once, with the reason; it rules them again in its file.
3. Append the reconciler's re-grade lines under the `## Re-grade` heading of the grade file holding each fact. A ruling that still breaks the brief's rules is reversed by a line `- <key> F<n>: decided -> <verdict> (<reason>)` after its re-grade line.
4. Check in the replacement each change item the reconciler lists as matched by nothing: one done in something no key states goes in the report's Intended table with its location; one not done goes to the owner.

### 6. Score and report

1. `node <SKILL_DIR>/scripts/parity-score.mjs coverage <WORK>/answer-key <every grade>` reports 0 problems; `node <SKILL_DIR>/scripts/parity-score.mjs score <every grade>` gives the score after reconciliation.
2. Write `<WORK>/report.md` from [references/report.md](references/report.md).
3. Verify the result: the report's verdict counts add up to the facts in the keys; `disagree` against the verify files prints no fact as `not graded again`; every addition in the report has a verifier's `added`.

## Known Failures

| Symptom | Cause | Fix |
|---------|-------|-----|
| The score before reconciliation is very low on a redesign, with many `missing` facts about queues, counters and item statuses | The key holds A's internal plumbing as facts | Send the key back before grading (step 2.2); the Key writer brief's Effects section: storage read back within one run, across every process one start sets going, is no fact; its contents are keyed through what they carry to an effect |
| A key writer keeps a dispatcher's queue as an effect because the dispatcher never reads it back | "One run" read as one process | The brief says one run takes in every process one start sets going |
| A retry limit of the work (how often a failed item is tried again) disappears from the key | The plumbing rule read too widely | The brief and rubric: the storage's own retries are mechanics; a retry of the work is behaviour |
| The scorer skips a verifier's rows | The Fact cell holds `<key> F<n>` instead of `F<n>` | Send the file back; the brief asks for the id alone |
| A re-grade line has no effect | It sits under another heading, such as Build additions | Put it under a `## Re-grade` heading at the end of the grade file |
| `intended` rulings citing "must stay identical" items | The reconciler matched words, not changes: such an item often describes what the replacement does | Send each back (step 5.2); the brief says such an item covers no difference |
| A change item the replacement does draws no difference | The key names where a value comes from, not the value | The Key writer brief: each configuration value as shipped; step 5.4 checks the items matched by nothing |
| A role's output file never appears | The role started agents of its own, whose results come back to you, not to it | The briefs say to start no agents; start the role again, fresh |
| A verifier grades facts it was not given | The brief's "no others" line ignored | Harmless when its extra rows agree with the grades; `disagree` shows any that do not |
| Two agents agree on a verdict, and it is wrong | Both took for known what an activity does by itself, such as creating a missing folder | The rubric's Evidence section: read it in the package's documentation, and name the page in the Note |
| Several graders list the same build addition | Each grader sees the whole replacement | The additions verifier rules duplicates `same as` |
