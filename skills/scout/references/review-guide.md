# Review Guide

`review [session-id]`: collect a human verdict on each CANDIDATE, write the verdicts to `review.md`, and update the knowledge model. Each verdict teaches every later session something permanent.

## Procedure

1. Resolve the session ([workspace-guide.md § Resolve a Session](workspace-guide.md#resolve-a-session)). Collect entries with tier `CANDIDATE`. When `review.md` exists, keep only CANDIDATEs it has no verdict for or marked Skip.
2. None left → say so and stop.
3. Ask the user, one question per finding, up to four findings at a time. Each question stands alone, built from the entry's fields: `O-<NNN> <summary> — expected <Expected:>, actual <Actual:> (<Area:>, <Severity:>; evidence <Evidence:>)`. Options:
   - **Bug** — real bug; counted in `bug-prone.md`, becomes a bug-repro test.
   - **Expected** — correct behaviour; added to `expected.md`, becomes a regression test.
   - **Known Quirk** — intentional though surprising; added to `quirks.md`, never flagged or tested.
   - **Skip** — undecided; stays CANDIDATE.

   A note the user adds is the reason; for a quirk it is **Why intentional**.
4. Apply each verdict to the knowledge files ([knowledge-guide.md § After a Review](knowledge-guide.md#after-a-review)).
5. Write or extend `review.md`.
6. Print counts per verdict and next steps: `tests`, or the next session.

## review.md

```markdown
# Review: <SESSION_ID>

| Entry | Summary | Verdict | Reason | Knowledge update | Reviewed |
|---|---|---|---|---|---|
| O-<NNN> | <summary> | <Bug|Expected|Known Quirk|Skip> | <note or —> | <file, or none> | <date> |
```

A later review replaces a Skip row instead of adding a second row for the entry.
