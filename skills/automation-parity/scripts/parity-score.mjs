#!/usr/bin/env node
// Counts and scores for a parity check, read from its key and grade files. Node built-ins only; usage below.

import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

const USAGE = `Counts and scores for a parity check, read from its key and grade files.

A key is markdown whose facts start a line as \`F<n> [core|detail] <statement>\`, closed by an \`## Effects\` list whose
lines end \`-> F<n>\` or \`-> internal\`. A grade file has one \`## <key>\` section per key, each holding a table whose
rows start \`| F<n> | core|detail | <verdict> |\`; verdicts are met, decided, partial (also \`partial (T)\`), missing,
wrong. Under a \`## Re-grade\` heading, a line \`- <key> F<n>: <old> -> <new> (<why>)\` overrides that row; later lines
win.

  node parity-score.mjs keys KEYS_FOLDER
      facts per key (core, detail, maximum), numbering gaps, and Effects lines that name no fact of the key
  node parity-score.mjs coverage KEYS_FOLDER GRADE.md ...
      every fact graded exactly once, with the key's tag, a readable verdict, a location for every verdict but
      missing, and a note for every verdict below met; exits 1 on any problem
  node parity-score.mjs score GRADE.md ...
      points per key: met and decided 1, partial 0.5, missing and wrong 0; core weighs 2, detail 1; then the total
  node parity-score.mjs disagree FIRST.md[,...] SECOND.md[,...]
      each fact whose verdicts differ between the first grades and the second (the verification), and each fact
      below met in the first grades that the second never graded; a fact the first grades mark decided is
      skipped, since reconciliation set it
`;

const POINTS = { met: 1, decided: 1, partial: 0.5, missing: 0, wrong: 0 };
const WEIGHT = { core: 2, detail: 1 };
const ID = String.raw`[A-Z]+\d+`;
const HEAD = /^##\s+([^\s(]+)/;
const ROW = new RegExp(String.raw`^\|\s*(${ID})\s*\|\s*(core|detail)\s*\|\s*([a-z]+)[^|]*\|`);
const ANY_ROW = new RegExp(String.raw`^\|\s*(${ID})\s*\|`);
const FACT_HEADER = /^\|\s*Fact\s*\|\s*Tag\s*\|\s*Verdict\s*\|/i;
const REGRADE = new RegExp(String.raw`^-\s+(\S+)\s+(${ID}):[^>]*?->\s*([a-z]+)`);
const KEY_FACT = new RegExp(String.raw`^(${ID}) \[(core|detail)\]`, "gm");
const UNPARSED_FACT = /^(F\d+)(?![\p{L}\p{N}_])(?! \[(?:core|detail)\])/gmu;
const NAMED_ID = new RegExp(String.raw`(?<![\p{L}\p{N}_])(${ID})(?![\p{L}\p{N}_])`, "gu");
const CELL = /(?<!\\)\|/;
const DASHES_ONLY = /^[—\-– ]*$/;
const EFFECTS_HEADING = "\n## Effects";
const REGRADE_HEADING = "re-grade";
const SHOWN_LINE_LENGTH = 100;

const readText = (path) => readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
const readLines = (path) => readText(path).split("\n");
const isRegradeHeading = (title) => title.toLowerCase().startsWith(REGRADE_HEADING);
const gradeId = (key, fact) => `${key}\u0000${fact}`;
const sum = (rows, value) => rows.reduce((total, row) => total + value(row), 0);
const keyFacts = (text) => [...text.matchAll(KEY_FACT)].map((m) => [m[1], m[2]]);

function cells(line) {
  return line.trim().replace(/^\|+|\|+$/g, "").split(CELL).map((cell) => cell.trim());
}

function points(grade) {
  if (!Object.hasOwn(POINTS, grade.verdict)) {
    throw new Error(`${grade.key} ${grade.fact}: unknown verdict "${grade.verdict}"; run coverage first`);
  }
  return POINTS[grade.verdict];
}

// Python's format rounds an exact tie to even (12.25 prints 12.2) where toFixed rounds it up; the scores
// must print as the harness's Python scorer prints them. toFixed(100) is the double's exact decimal expansion.
function fixed(value, digits) {
  const [whole, fraction] = Math.abs(value).toFixed(100).split(".");
  const kept = BigInt(whole + fraction.slice(0, digits));
  const rest = fraction.slice(digits).replace(/0+$/, "");
  const roundUp = rest > "5" || (rest === "5" && kept % 2n === 1n);
  const digitsText = (kept + (roundUp ? 1n : 0n)).toString().padStart(digits + 1, "0");
  const sign = value < 0 ? "-" : "";
  return `${sign}${digitsText.slice(0, -digits)}.${digitsText.slice(-digits)}`;
}

function readGrades(paths) {
  const grades = new Map();
  for (const path of paths) {
    let current = null;
    let regrade = false;
    for (const line of readLines(path)) {
      const head = HEAD.exec(line);
      if (head) {
        regrade = isRegradeHeading(head[1]);
        current = regrade ? null : head[1];
        continue;
      }
      if (regrade) {
        const m = REGRADE.exec(line);
        const graded = m && grades.get(gradeId(m[1], m[2]));
        if (graded) graded.verdict = m[3];
        continue;
      }
      const row = ROW.exec(line.trim());
      if (!row || !current) continue;
      grades.set(gradeId(current, row[1]), { key: current, fact: row[1], tag: row[2], verdict: row[3] });
    }
  }
  return grades;
}

function readKeys(folder) {
  return readdirSync(folder)
    .filter((file) => file.endsWith(".md") && !file.startsWith("."))
    .sort()
    .map((file) => ({ name: file.slice(0, -3), text: readText(join(folder, file)) }));
}

function badEffectLines(text, ids) {
  const at = text.indexOf(EFFECTS_HEADING);
  if (at < 0) return null;
  const bad = [];
  for (const line of text.slice(at + EFFECTS_HEADING.length).split("\n")) {
    if (!line.trim().startsWith("-") || !line.includes("->")) continue;
    const tail = line.slice(line.indexOf("->") + 2);
    const named = [...tail.matchAll(NAMED_ID)].map((m) => m[1]);
    const namesOther = named.some((id) => !ids.has(id));
    const namesNothing = named.length === 0 && !tail.toLowerCase().includes("internal");
    if (namesOther || namesNothing) bad.push([...line.trim()].slice(0, SHOWN_LINE_LENGTH).join(""));
  }
  return bad;
}

function cmdKeys(folder) {
  let total = 0;
  for (const { name, text } of readKeys(folder)) {
    const facts = keyFacts(text);
    const ids = facts.map(([id]) => id);
    const idSet = new Set(ids);
    const core = facts.filter(([, tag]) => tag === "core").length;
    const top = sum(facts, ([, tag]) => WEIGHT[tag]);
    total += top;
    const topNumber = Math.max(0, ...ids.filter((id) => /^F\d+$/.test(id)).map((id) => Number(id.slice(1))));
    const gaps = [];
    for (let n = 1; n <= topNumber; n++) if (!idSet.has(`F${n}`)) gaps.push(`F${n}`);
    const unparsed = [...text.matchAll(UNPARSED_FACT)].map((m) => m[1]);
    const bad = badEffectLines(text, idSet);
    let summary = `${name}: ${ids.length} facts (${core} core, ${ids.length - core} detail), maximum ${top}`;
    if (gaps.length) summary += `; numbering gaps ${gaps.join(", ")}`;
    if (unparsed.length) summary += `; fact lines that do not parse: ${unparsed.join(", ")}`;
    if (bad === null) summary += "; no Effects list";
    console.log(summary);
    for (const line of bad ?? []) console.log(`  Effects line names no fact of the key: ${line}`);
  }
  console.log(`total maximum ${total}`);
}

function cmdCoverage(folder, paths) {
  const keys = new Map(readKeys(folder).map(({ name, text }) => [name, new Map(keyFacts(text))]));
  const seen = new Map();
  const problems = [];
  for (const path of paths) {
    let current = null;
    let columns = [];
    const lines = readLines(path);
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const head = HEAD.exec(line);
      if (head) {
        current = isRegradeHeading(head[1]) ? null : head[1];
        continue;
      }
      const trimmed = line.trim();
      if (FACT_HEADER.test(trimmed)) {
        columns = cells(line).map((cell) => cell.toLowerCase());
        continue;
      }
      const any = ANY_ROW.exec(trimmed);
      if (!any || !keys.has(current)) continue;
      const fact = any[1];
      const where = `${basename(path)}:${index + 1}`;
      const id = gradeId(current, fact);
      if (!seen.has(id)) seen.set(id, { key: current, fact, wheres: [] });
      seen.get(id).wheres.push(where);
      const row = ROW.exec(trimmed);
      if (!row || !Object.hasOwn(POINTS, row[3])) {
        problems.push(`${current} ${fact}: verdict unreadable, or the row is not \`| F<n> | tag | verdict |\` (${where})`);
        continue;
      }
      const [, , tag, verdict] = row;
      const keyTag = keys.get(current).get(fact);
      if (keyTag !== undefined && tag !== keyTag) {
        problems.push(`${current} ${fact}: tag ${tag}, the key says ${keyTag} (${where})`);
      }
      const rowCells = cells(line);
      const column = (suffix) => {
        const at = columns.findIndex((header, i) => header.endsWith(suffix) && i < rowCells.length);
        return at < 0 ? null : rowCells[at];
      };
      const location = column("location");
      const note = column("note");
      if (verdict !== "missing" && location !== null && DASHES_ONLY.test(location)) {
        problems.push(`${current} ${fact}: ${verdict} with no location (${where})`);
      }
      if (POINTS[verdict] < 1 && note !== null && DASHES_ONLY.test(note)) {
        problems.push(`${current} ${fact}: ${verdict} with no note (${where})`);
      }
    }
  }
  for (const [key, facts] of keys) {
    for (const fact of facts.keys()) {
      if (!seen.has(gradeId(key, fact))) problems.push(`${key} ${fact}: not graded`);
    }
  }
  for (const { key, fact, wheres } of seen.values()) {
    if (!keys.get(key).has(fact)) problems.push(`${key} ${fact}: not in the key (${wheres.join(", ")})`);
    else if (wheres.length > 1) problems.push(`${key} ${fact}: graded ${wheres.length} times (${wheres.join(", ")})`);
  }
  for (const problem of problems) console.log(problem);
  const factCount = sum([...keys.values()], (facts) => facts.size);
  console.log(`${keys.size} keys, ${factCount} facts, ${problems.length} problems`);
  return problems.length ? 1 : 0;
}

function scoreLine(label, got, top) {
  return `${label.padEnd(24)} ${fixed(got, 1).padStart(6)}/${String(top).padEnd(5)} ${fixed((100 * got) / top, 1).padStart(5)}%`;
}

function cmdScore(paths) {
  const byKey = new Map();
  for (const grade of readGrades(paths).values()) {
    if (!byKey.has(grade.key)) byKey.set(grade.key, []);
    byKey.get(grade.key).push(grade);
  }
  let gotAll = 0;
  let topAll = 0;
  for (const [key, rows] of byKey) {
    const got = sum(rows, (row) => WEIGHT[row.tag] * points(row));
    const top = sum(rows, (row) => WEIGHT[row.tag]);
    const counts = Object.keys(POINTS)
      .map((verdict) => [verdict, rows.filter((row) => row.verdict === verdict).length])
      .filter(([, n]) => n)
      .map(([verdict, n]) => `${verdict} ${n}`)
      .join(" ");
    console.log(`${scoreLine(key, got, top)}  ${counts}`);
    gotAll += got;
    topAll += top;
  }
  if (topAll) console.log(scoreLine("total", gotAll, topAll));
}

function byKeyThenFactNumber(a, b) {
  if (a.key !== b.key) return a.key < b.key ? -1 : 1;
  return Number(a.fact.replace(/\D/g, "")) - Number(b.fact.replace(/\D/g, ""));
}

function cmdDisagree(first, second) {
  const firstGrades = readGrades(first.split(","));
  const secondGrades = readGrades(second.split(","));
  let n = 0;
  for (const grade of [...firstGrades.values()].sort(byKeyThenFactNumber)) {
    if (grade.verdict === "decided") continue;
    const again = secondGrades.get(gradeId(grade.key, grade.fact));
    const label = `${grade.key} ${grade.fact} [${grade.tag}]: ${grade.verdict}`;
    if (again && again.verdict !== grade.verdict) {
      console.log(`${label} | ${again.verdict}`);
      n++;
    } else if (!again && points(grade) < 1) {
      console.log(`${label} | not graded again`);
      n++;
    }
  }
  console.log(`${n} facts`);
}

const [command, ...rest] = process.argv.slice(2);
if (command === "keys" && rest.length === 1) cmdKeys(rest[0]);
else if (command === "coverage" && rest.length >= 2) process.exitCode = cmdCoverage(rest[0], rest.slice(1));
else if (command === "score" && rest.length) cmdScore(rest);
else if (command === "disagree" && rest.length === 2) cmdDisagree(rest[0], rest[1]);
else {
  process.stderr.write(USAGE);
  process.exitCode = 1;
}
