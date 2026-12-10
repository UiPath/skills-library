# Planning Guide

`plan [focus]`: gather charter candidates from every available source, score, merge, and write a ranked `.scout/charters.md`. Plan improves with history; a first run leans on code changes, docs and user input.

Load `.scout/config.json` first; missing → [workspace-guide.md § Setup](workspace-guide.md#setup).

## Charter Form

`Explore <area> with <resources or approach> to discover <information>` — e.g. "Explore the order form with boundary values and pasted input to discover validation gaps". One area per charter, sized for one session. Resources can name a technique or tour from [heuristics-guide.md](heuristics-guide.md).

## Sources

Skip a source that has no data and say why in the Source Summary.

| Source | How | Candidate | Factors |
|---|---|---|---|
| Code changes | For each path in `sources.repositories`: `git -C "<REPO>" log --since="<LAST_SESSION_START>" --name-only --pretty=format:` (no session yet: 30 days). Group changed files by feature area; read diffs only to name the area and what changed | "Explore <area> after changes to <files>" | `recently_changed`; `high_churn` when files changed in several commits |
| Documentation | `sources.documentation`: fetch each URL, read each file; list documented features and stated behaviour | "Explore <feature> against <URL>" | `documentation_verification` |
| Test Manager | `test_manager.project_key` set and the `uipath-test` skill available: ask it for the project's requirements with their linked test cases, and for test cases that failed in the last 30 days | "Explore <requirement> ..." for requirements with no test case; "... around <test case>" for recent failures | `requirement_uncovered`, `recent_failure` |
| Past sessions | Each `session.json`, `observations.md` Session Summary and `Idea` entries; `review.md`; `report.md` open questions | aborted charter; Not covered; CANDIDATEs with no verdict in `review.md` or only Skip; open questions; recommendations; each Idea as written | `incomplete_coverage`, `pending_review`, `open_investigation`, `parked_idea` |
| Fixed bugs | `.scout/tests.md` rows of `ReproBug_` test cases whose Result is `Passed`: the bug reproduced once and no longer does. Area from the spec in the source session's `test-specs.md` | "Explore <area> around the fix for <test case> to discover side effects" | `repaired` |
| Coverage gaps | `app-model.md` screens: no **Last explored**, or last explored over 30 days ago | "Explore <screen> (never / last <SESSION_ID>)" | `never_tested`, `stale_coverage` |
| Bug-prone areas | `bug-prone.md` entries | "Explore <area> deeper (<n> bugs)" | `previously_buggy`; `high_density`, `active_bugs` by marker |
| User focus | `plan` arguments, comma-separated | "Explore <focus> ..." | `user_flagged_risk` |

An aborted charter, Not covered item, recommendation or Idea drops out once a later session lists its area in `areas_covered`; a fixed bug drops out once a session after its **Last run** does.

## Scoring

Score = sum of factor weights. A candidate whose area holds a Flow entry recording a completed journey, not a boundary behaviour, in a past session also gets `core_journey`: the journeys users depend on must keep working.

| Factor | Weight |
|---|---|
| `recently_changed`, `previously_buggy`, `user_flagged_risk` | 10 |
| `high_density`, `active_bugs`, `recent_failure`, `repaired` | 8 |
| `high_churn` | 7 |
| `requirement_uncovered`, `never_tested`, `stale_coverage`, `incomplete_coverage` | 5 |
| `pending_review`, `open_investigation`, `parked_idea` | 4 |
| `documentation_verification` | 3 |
| `core_journey` | 2 |

Band: HIGH ≥ 8, MEDIUM 4–7, LOW 1–3.

## Merge

Candidates naming the same area (case-insensitive) merge into one charter: union of factors and sources, combined context. Rewrite the merged charter in the Charter Form.

## charters.md

Overwrite on every run:

```markdown
# Charter Backlog

Generated: <date> | Target: <project> | Sources: <sources that produced charters>

## 1. [HIGH <score>] <charter>
- **Sources:** <list>
- **Factors:** <list>
- **Focus:** <what to probe first>

## 2. ...

## Source Summary

| Source | Charters | Notes |
|---|---|---|
| <source> | <n> | <window, counts, or why skipped> |
```

Then print the top three and the mode that starts the first: `start "<charter>"`.
