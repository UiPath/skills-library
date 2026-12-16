# Tests Guide

`tests [session-id]`: select findings with regression value, write them as test specs, and have the `uipath-rpa` skill build and run them in the test project. Test cases accumulate there across sessions; `.scout/tests.md` indexes them.

## Selection

| Entry | Review verdict | Kind | Name prefix | Then asserts |
|---|---|---|---|---|
| Flow, VERIFIED | — | Regression guard | `Verify_` | the entry's Expected |
| Bug, VERIFIED | — | Bug repro | `ReproBug_` | the entry's Expected: the correct behaviour, so the test fails until the bug is fixed |
| Bug, CANDIDATE | Bug | Bug repro | `ReproBug_` | the entry's Expected |
| Bug, CANDIDATE | Expected | Regression guard | `Verify_` | the entry's Actual, now confirmed |
| Bug, CANDIDATE | Known Quirk, Skip, none | no test | — | — |
| Flow, OBSERVATION, of a core journey no `Verify_` test covers | — | Flow smoke | `Exercise_` | nothing beyond the steps; each step's own wait for its element is the check |

Review verdicts come from `review.md`. Skip every other entry, and any entry whose area and behaviour match a test case already in `.scout/tests.md`; add the entry to that row's Source instead.

Name: `<Prefix><Area>_<Behaviour>` in PascalCase, e.g. `ReproBug_SettingsProfile_SaveAcceptsEmptyName`; add `_2` when the name is taken.

## Specs

Write `test-specs.md` in the session folder: one `##` section per selected test case, from [test-spec-template.md](../assets/templates/test-spec-template.md).

- **Area, Severity:** copied from the entry; Severity on bug repros only.
- **Given:** the start state the steps assume (application launched at a screen, data present), from the entry's context and earlier entries.
- **When:** the entry's Steps up to the outcome, verbatim, including any non-default input method.
- **Then:** the asserted outcome as checks on named elements (`Verify Text "Status" in Window "Orders" reads "Saved"`, `Verify Window "Error" appears`). An absence check (still empty, does not contain) comes with a check that its container appears, so a container that is not found cannot pass it. A Flow smoke has no Then.
- **Source:** `<SESSION_ID>/O-<NNN>`, tier, verdict, review verdict, and the oracle of what Then asserts: the entry's oracle, or History when the review verdict is Expected, since the review then overturned the entry's expectation.

## Build

1. Ensure the test project ([workspace-guide.md § Test Project](workspace-guide.md#test-project)).
2. Invoke the `uipath-rpa` skill with: the project `<TEST_PROJECT_DIR>`; authoring mode `tests.mode`; the path to `test-specs.md`; one test case per section, named as its heading, Given-When-Then from the spec, each Then line as an assertion; `target.launch` or `target.url`, to open the application for live target capture when it is not running; the allowlist with SKILL.md Critical Rule 3's matching, acting only on windows and tabs that pass it and closing at the end only those that appeared during its work; snapshots, logs and scratch files only under `<TEST_PROJECT_DIR>/.local/scout/`; then validate, build, run each new test case once, and report each test case's verdict with the outcome of each assertion. When a subagent does this work, its brief carries all of it.
3. Decide on the assertion outcomes, not on the run verdict alone: a failed check can leave a run reported as passed. Expected: every assertion of `Verify_` passes, `Exercise_` completes, `ReproBug_` fails its Then assertion.
   - `ReproBug_` assertion passes → the bug did not reproduce (fixed, intermittent, or the steps miss a condition); record Result `Not reproduced` and tell the user.
   - `Verify_` assertion fails or `Exercise_` stops → a test defect or a regression; show the failure and ask before changing the test.
4. Live capture impossible (application not available) → `uipath-rpa` builds with placeholder targets; record Result `Not run (placeholder targets)` and skip the run.

## tests.md

```markdown
# Test Cases

| Test case | Kind | Source | File | Last run | Result | Test Manager |
|---|---|---|---|---|---|---|
| <name> | <kind> | <SESSION_ID>/O-<NNN> | <path in test project> | <date> | <Passed|Failed|Not reproduced|Not run (reason)> | <test case key or —> |
```

`Result` records what the assertion outcomes mean for the kind: a `ReproBug_` that reproduced its bug is `Failed`. A `ReproBug_` that passes is `Passed` only after an earlier `Failed`, meaning the bug stopped reproducing; one that has never failed stays `Not reproduced`. Update rows after each run.

## Re-running

"Run the scout tests": ask `uipath-rpa` to run the indexed test cases with assertion outcomes, update **Last run** and **Result**. A previously passing test that fails is either a target that stopped resolving (ask `uipath-rpa` to repair it in place) or a regression (record it, propose a charter on that area).
