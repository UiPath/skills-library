# Grading rules

Every grader, verifier and the effects pass read this file whole before their first verdict, and apply it as written. Copy it into the work folder as `grades/rubric.md` and fill in the maxima once the keys are in; it does not change after the first grade.

## Verdicts and points

- **Verdicts:** `met`, `partial`, `missing`, `wrong`, `decided`, spelled exactly so, never bold. Write `partial (T)` when only a text, label or status code is lost.
- **Points:** met and decided score 1, partial 0.5, missing and wrong 0. A core fact weighs 2 and a detail fact 1. A key's maximum is twice its core facts plus its detail facts.
- **Maxima:** <KEY_1> <MAX_1>, <KEY_2> <MAX_2>; total <TOTAL_MAX>.
- **`decided`:** the replacement departs from the key fact on purpose, as an item of the owner's change list says. It is given only at reconciliation, never by a grader or a verifier.
- **met:** the replacement does what the fact states, every value included. A replacement that reaches the same outcome another way, for every input the fact covers, meets the fact; a gate on another condition, or a fallback the source lacks, changes the outcome for some input, so it does not meet the fact.
- **missing:** the replacement has nothing that does what the fact covers. **wrong:** it has a counterpart that does otherwise.

## Rule T: texts inside a fact

A key fact can carry a literal text: a message, subject, body, label, status, reason or log line. When everything else is right and only that text is lost or reworded, the verdict is `partial (T)`, also when the text sits inside a larger fact.

## Effects

An effect is what a person or another system can see: a write (a record, file, sheet, asset or queue item), a message sent, a call that changes another system or starts a process, a value an entry point returns, an end state such as a failed run or an alert. A read is no effect: a guard a read feeds is graded through the write it gates. A job-log line is no effect; it is a fact of the key where the key states it.

Storage the automation reads back itself within one run, to pass work between its own steps or processes, is internal and no effect; one run takes in every process one start sets going, such as a dispatcher and the performers that work its queue. Such storage includes its own queues, counters reset each run, and scratch tables and files, and its mechanics (adding and getting items, item statuses and priorities, counter resets and updates) are internal too. A retry of the work an item stands for, and its limit, is behaviour. Storage kept from one run to the next, or read by a person or another system, is an effect.

An effect of the replacement matches a key fact when both do the same operation on the same target (record type, file, recipient, system), whatever the values: the grade judges the values. An effect with no match is added. Additions are listed, never scored.

## Not charged

- Renamed or moved steps, workflows, files, folders, variables and ids; split, merged or reordered workflows, where the outcome holds.
- Code structure: which workflow, script or helper holds a behaviour.
- Values that belong to the source tenant and that the replacement replaces with its own: connection ids, folder keys, user ids. Their shape and where they are used are still charged.
- An exception's class where the error ends the run and nothing catches it: the message and the outcome decide.
- Code of the source that no input reaches, as shipped, and values it reads or computes that nothing uses: a fact about them is met by a replacement that lacks them.
- Tests the replacement ships: they are evidence (§ Evidence), never an addition.

## In use

A verdict says that a behaviour differs, not what the difference does to somebody. For each verdict below met and each addition ruled `added`, the verifier follows the case it covers through the replacement to the end of the run, and of the next run where the case goes on, and names one of:

- `none`: the outcome differs in nothing a person or another system would notice.
- `stops, told`: work is left undone, nothing wrong is written, sent or lost, and a person learns of it: a message, or a run that ends as failed. A queue item or a row marked as failed counts only where the automation or its documents show that somebody looks there.
- `stops, untold`: the same, and nobody learns that something was left undone. A line in the log alone tells nobody.
- `wrong, told`: something wrong is written, sent, doubled or lost, and a person is told that something is wrong with it.
- `wrong, untold`: something wrong is written, sent, doubled or lost, and nobody is told.

It never changes a verdict or a score. An addition that does its work and harms nothing is `none`.

## Evidence

- Grade what the code and configuration do, never what a comment, README or design document says they do.
- A run decides any fact it proves or disproves: a script step run over inputs you write, a test that exercises the real code path. Run a test the replacement ships only when it calls no tenant and no other system; it counts only when it runs the real code, not a stub.
- What an activity does by itself (it creates a missing folder, replaces a file, ends without an error, waits) is read in its package's documentation or source at the version the project pins, never taken for known. A verdict that rests on it says so in the Note, with the page read.
- Read the source only to settle what a key fact means. A key fact the source contradicts is graded as written and reported as a key defect, with the source lines.
