# Report template

Write `<WORK>/report.md` from this template. Take every score from `parity-score.mjs score` and every count from the rows of the grade, verify, effects and reconcile files, never from an agent's reply. Report words: matched is met, differs is wrong, intended is decided at reconciliation, added is an effect or other behaviour the source does not have; partial and missing keep their names.

```markdown
# <SOURCE_NAME> → <REPLACEMENT_NAME>: what the replacement keeps

## Result

| Pair | Score | Matched | Partial | Missing | Differs | Intended | Added |
| --- | --- | --- | --- | --- | --- | --- | --- |
| <source components> → <replacement components> | <points>/<max> (<%>) | | | | | | |
| **All pairs** | | | | | | | |

Each fact of the source's keys counts, core weighing 2 and detail 1; matched and intended score 1, partial 0.5, missing and differs 0. Additions are listed, never scored. Score before reconciliation: <points>/<max> (<%>). In use, of the differences and additions the owner did not intend: <n> do something wrong and nobody is told, <n> leave work undone and nobody is told, <n> are told or change nothing. Not migrated: <source components with no counterpart, or none>.

## <pair>

### Differences

`wrong, untold` first, then `stops, untold`, then the rest, core before detail.

| Fact | Tag | The source does (file:lines, or object and step ids) | The replacement does (location) | In use | Verdict | Ruling |
| --- | --- | --- | --- | --- | --- | --- |

### Added

Effects and other behaviour the replacement has and the source does not, each verified in both.

| Addition | The replacement does (location) | In use | Ruling |
| --- | --- | --- | --- |

### Intended

| Fact or addition | Change item | The replacement does |
| --- | --- | --- |

### For the owner

- Source behaviour that looks like a defect, which the replacement changes with no change item (each `owner check`).
- Change items the replacement does not do.
- Facts checked only up to a call to a package with no source.

## Libraries

Each library the replacement calls, with its version, and each gap in it, stated once with every pair it affects.

## Not covered

- What each key left out, from the key writers' reports.
- Facts marked `needs a run`, and whether a run settled them.
- <When the source is another platform's export: the keys were written from its reading through <the pack, its commit or download date, the row's folder>, whose accuracy for that platform is unmeasured.>

## How far to trust it

- In this check: <n> verdicts below met re-graded blind, <d> disagreements, <c> verdicts changed; <k> key facts corrected from the source; <r> reconciliation rulings reversed, each with its reason.
- Cost and time per step.
```
