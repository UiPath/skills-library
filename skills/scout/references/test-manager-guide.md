# Test Manager Guide

`publish [session-id]`: send a session's test specs, results and bugs to UiPath Test Manager through the `uipath-test` skill, which owns every Test Manager command. Publishing is outward (SKILL.md Critical Rule 9).

## Preconditions

- `test-specs.md` exists for the session (run `tests` first; its build may still be pending).
- Project: `test_manager.project_key`. Empty → ask the user which project, offering the tenant's default project; suggest adding the key to `config.json`.
- `uipath-test` unavailable → stop and say so.

## What Gets Published

| Item | From | In Test Manager |
|---|---|---|
| Test cases | each `test-specs.md` section | manual test case: name = heading, precondition = Given, one step per When line, the Then checks as the last step's expected result, joined on one line with `; ` because a line break splits that step's row in the table a defect's description shows; labels `scout`, `scout-<SESSION_ID>` and the spec's Area; skip names that already exist |
| Session execution | the same test cases | manual execution named `Scout <SESSION_ID>`, recording what the exploration observed: Passed for regression guards and flow smokes, Failed for bug repros. Each result records its steps: a bug repro's last step Failed, with the `Actual:` of the observation its spec's Source names as tester comment, the steps before it Passed. Test Manager writes a defect's description from these steps and comments |
| Defects | each Failed result | one defect per bug, raised from its result; priority from the spec's Severity, in the words the project's tracker uses (ask when unknown) |
| Automation links | test cases built by `tests` | after `uipath-rpa` packs and publishes the test project to an Orchestrator folder: link each test case to its automated test |

A bug repro whose latest **Result** in `.scout/tests.md` is `Passed` or `Not reproduced` does not reproduce: list it for the user's decision, with no defect by default. Automation links need a published package; offer them as a separate publish once the build passed.

## Procedure

1. Read `test-specs.md`, `.scout/tests.md`, `review.md` and `published.md` when it exists. Leave out every item `published.md` already lists.
2. List what will be created: test case names, the execution, defects with severity and the `Actual:` text that goes out as each one's tester comment, bug repros held for decision. Show the list; wait for the user's yes. Drop what they exclude.
3. Invoke `uipath-test` with the approved list.
4. Record each item as soon as it is created: Test Manager test case keys in the **Test Manager** column of `.scout/tests.md`; the execution id and each defect id with its `O-<NNN>` in `published.md` in the session folder. A partial failure then leaves an exact record for the next run.
5. Print what was created, with keys and tracker links when the defect sync reports them.
