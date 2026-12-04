# Reviewing a summary before it is stored

An AI summary is the only part of the index a language model writes, so it gets a second, adversarial pass. The reviewer's job is to **disprove** each claim, not to agree with it. `summary set` refuses to store a summary unless a review file is supplied, every sentence of the summary is a claim in it, and every claim is `SUPPORTED` with evidence that exists.

## Method

1. **Copy each sentence of the summary into the Claim column.** One row per sentence, word for word (case, emphasis and the final full stop don't matter). A sentence that says two things is still one row: check both, and if either fails, the sentence fails. `summary set` refuses a summary with a sentence that is not a claim in the review, so nothing reaches the card unchecked.
2. **Look for evidence against each claim**, then for evidence for it:
   - Query the index: `edge`, `v_process_edge`, `v_process_link`, `job_summary`, `orch_trigger`, `activity_use`.
   - Read the source tree and cite `file:line`.
   - A claim about something the index cannot see (business purpose, who uses the output) is `UNSUPPORTED` unless a document in the source tree says it.
3. **Give a verdict per claim:**
   - `SUPPORTED`: the evidence shows it. Cite the query or `file:line`.
   - `UNSUPPORTED`: nothing shows it either way.
   - `CONTRADICTED`: the evidence shows something else. Say what.
4. **Fix the summary.** Remove or correct every `UNSUPPORTED` and `CONTRADICTED` claim, then review the new version. Only a review where every row is `SUPPORTED` is accepted.

## Review file format

Plain Markdown: a line naming the package and version exactly as the index has them, then one row per sentence of the summary:

```markdown
Review of Invoices.Dispatcher@1.4.2

| Claim | Verdict | Evidence |
|---|---|---|
| Adds one item per invoice to the Invoices queue | SUPPORTED | edge uses_queue invoices mode=add, Process/AddItems.xaml:41 |
| Reads the supplier portal | SUPPORTED | uses_application msedge.exe + targets_url portal.example.com, Main.xaml:88 |
| Runs every weekday at 07:00 | SUPPORTED | orch_trigger time "Weekday 7AM", enabled |
```

What `summary set` checks, and what it cannot:

- The review names the package (`ID@VERSION`), and has the `Claim | Verdict | Evidence` table.
- Every verdict is `SUPPORTED`, `UNSUPPORTED` or `CONTRADICTED` (any case). Anything else, such as `NOT SUPPORTED`, is refused. So is any row that is not `SUPPORTED`.
- Every row has evidence, and the evidence cites a `file:line` or names an index table, view or edge kind (`orch_trigger`, `uses_queue`).
- Every cited `file:line` exists in the package's source tree or in a library it uses.
- The summary is not empty and is at most 2,000 characters; the review has at most 60 rows. Repeated rows count once.
- A review stored before the package changed is refused for the changed package.

It cannot tell whether the evidence really shows the claim. That judgement is the model's, and the card says so.

## Store it

```bash
node SKILL_DIR/scripts/automation-index.mjs --index-dir INDEX_DIR summary set --package ID --version V --model MODEL_NAME --file summary.md --review review.md
```

The review is stored next to the summary. Cards show the summary as plain quoted text (no headings, links, HTML or comments of its own), say how many claims the model's review covered, and mark the summary stale when the package changes.
