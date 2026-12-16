import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "parity-score.mjs");
const work = mkdtempSync(join(tmpdir(), "parity-score-"));
after(() => rmSync(work, { recursive: true, force: true }));

function write(relative, lines, newline = "\n") {
  const path = join(work, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join(newline) + newline);
  return path;
}

function run(...args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return { status: result.status, lines: result.stdout.trimEnd().split("\n"), stderr: result.stderr };
}

const HEADER = ["| Fact | Tag | Verdict | Location | Note |", "|---|---|---|---|---|"];

test("keys: counts, numbering gaps, unparsed facts, Effects lines that name no fact, CRLF keys", () => {
  write("keys/claims.md", [
    "# Claims",
    "F1 [core] Reads the claims queue.",
    "F2 [detail] Logs the count.",
    "F4 [core] Writes the summary file.",
    "F5 core Sends the mail.",
    "",
    "## Effects",
    "- Summary file written -> F4",
    "- Mail sent -> F9",
    "- Scratch folder -> internal",
    "- Status page -> nothing keyed",
  ]);
  write("keys/payments.md", ["# Payments", "F1 [detail] Posts the payment."], "\r\n");
  const { status, lines } = run("keys", join(work, "keys"));
  assert.equal(status, 0);
  assert.deepEqual(lines, [
    "claims: 3 facts (2 core, 1 detail), maximum 5; numbering gaps F3; fact lines that do not parse: F5",
    "  Effects line names no fact of the key: - Mail sent -> F9",
    "  Effects line names no fact of the key: - Status page -> nothing keyed",
    "payments: 1 facts (0 core, 1 detail), maximum 1; no Effects list",
    "total maximum 6",
  ]);
});

const SIX_FACTS = [
  "F1 [core] a", "F2 [detail] b", "F3 [core] c", "F4 [detail] d", "F5 [core] e", "F6 [detail] f",
  "## Effects", "- e -> F5",
];

test("coverage: every kind of problem, in file order, and exit 1", () => {
  const keys = join(work, "cover-keys");
  write("cover-keys/claims.md", SIX_FACTS);
  const grade = write("cover-grade.md", [
    "## claims",
    ...HEADER,
    "| F1 | core | met | Main.xaml:12 | |",
    "| F2 | core | met | Main.xaml:20 | |",
    "| F3 | core | missing | — | not built |",
    "| F4 | detail | partial | Main.xaml:30 | — |",
    "| F5 | core | met | — | |",
    "| F1 | core | met | Main.xaml:12 | |",
    "| F9 | core | met | Main.xaml:40 | |",
    "| F6 | detail | unclear | Main.xaml:50 | n |",
  ]);
  const { status, lines } = run("coverage", keys, grade);
  assert.equal(status, 1);
  assert.deepEqual(lines, [
    "claims F2: tag core, the key says detail (cover-grade.md:5)",
    "claims F4: partial with no note (cover-grade.md:7)",
    "claims F5: met with no location (cover-grade.md:8)",
    "claims F6: verdict unreadable, or the row is not `| F<n> | tag | verdict |` (cover-grade.md:11)",
    "claims F1: graded 2 times (cover-grade.md:4, cover-grade.md:9)",
    "claims F9: not in the key (cover-grade.md:10)",
    "1 keys, 6 facts, 6 problems",
  ]);
});

test("coverage: a clean grade over two files exits 0 and ignores re-grade lines", () => {
  const keys = join(work, "clean-keys");
  write("clean-keys/claims.md", SIX_FACTS);
  const first = write("clean-a.md", [
    "## claims (part 1)",
    ...HEADER,
    "| F1 | core | met | Main.xaml:12 | |",
    "| F2 | detail | partial (T) | Main.xaml:20 | value differs |",
    "| F3 | core | missing | — | not built |",
  ]);
  const second = write("clean-b.md", [
    "## claims",
    ...HEADER,
    "| F4 | detail | wrong | Main.xaml:30 | other folder |",
    "| F5 | core | decided | Main.xaml:40 | change 2 |",
    "| F6 | detail | met | Main.xaml:50 | |",
    "## Re-grade",
    "- claims F3: missing -> decided (reconciliation)",
  ]);
  const { status, lines } = run("coverage", keys, first, second);
  assert.equal(status, 0);
  assert.deepEqual(lines, ["1 keys, 6 facts, 0 problems"]);
});

test("score: re-grades apply in order, verdicts count in a fixed order, ties round to even", () => {
  const claims = write("score-a.md", [
    "## claims",
    ...HEADER,
    "| F1 | core | met | a | |",
    "| F2 | detail | partial (T) | a | n |",
    "| F3 | core | missing | — | n |",
    "## Re-grade",
    "- claims F3: missing -> wrong (verification)",
    "- claims F3: wrong -> decided (reconciliation)",
    "- claims F7: missing -> met (never graded, so ignored)",
  ]);
  const rows = Array.from({ length: 400 }, (_, i) => `| F${i + 1} | detail | ${i < 49 ? "met" : "missing"} | a | n |`);
  const rounding = write("score-b.md", ["## rounding", ...HEADER, ...rows]);
  const { status, lines } = run("score", claims, rounding);
  assert.equal(status, 0);
  assert.deepEqual(lines, [
    "claims                      4.5/5      90.0%  met 1 decided 1 partial 1",
    "rounding                   49.0/400    12.2%  met 49 missing 351",
    "total                      53.5/405    13.2%",
  ]);
});

test("disagree: differing verdicts and ungraded facts below met, sorted by fact number; decided facts skipped", () => {
  const firstA = write("first-a.md", [
    "## claims",
    "| Fact | Tag | Verdict |",
    "| F10 | core | wrong |",
    "| F2 | detail | missing |",
    "| F1 | core | met |",
    "| F4 | detail | met |",
    "| F5 | core | missing |",
    "## Re-grade",
    "- claims F5: missing -> decided (intended: C1)",
  ]);
  const firstB = write("first-b.md", ["## claims", "| Fact | Tag | Verdict |", "| F3 | core | partial |"]);
  const second = write("second.md", [
    "## claims",
    "| Fact | Tag | Verdict |",
    "| F1 | core | wrong |",
    "| F10 | core | met |",
    "| F4 | detail | met |",
    "| F5 | core | partial |",
  ]);
  const { status, lines } = run("disagree", `${firstA},${firstB}`, second);
  assert.equal(status, 0);
  assert.deepEqual(lines, [
    "claims F1 [core]: met | wrong",
    "claims F2 [detail]: missing | not graded again",
    "claims F3 [core]: partial | not graded again",
    "claims F10 [core]: wrong | met",
    "4 facts",
  ]);
});

test("usage: a missing or unknown command prints the usage and exits 1", () => {
  for (const args of [[], ["scores", "a.md"], ["disagree", "a.md"]]) {
    const { status, stderr } = run(...args);
    assert.equal(status, 1);
    assert.match(stderr, /node parity-score\.mjs coverage KEYS_FOLDER GRADE\.md/);
  }
});
