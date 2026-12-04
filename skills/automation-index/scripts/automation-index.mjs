#!/usr/bin/env node
// automation-index: a read-only, deterministic inventory of UiPath automations.
//
// Reads deployed packages and Orchestrator metadata, parses every package with an
// XML parser, and writes the facts to SQLite with provenance (file, line, activity,
// extractor) on every row. It never publishes, packs, runs, starts, deletes or
// changes anything in Orchestrator or in the source it reads.
//
// Node.js 22.13+ built-ins only (node:sqlite without a flag, and read-only opens). No npm install.
//
//   node automation-index.mjs [--index-dir DIR] <command> [options]
//
// Commands
//   crawl     Read Orchestrator metadata and download the deployed packages.
//   extract   Parse packages (downloaded, supplied, or source folders) into the index.
//   analyze   Run `uip rpa analyze` on throwaway copies of the indexed sources.
//   review    Compute findings and write a review report.
//   cards     Write one Markdown card per automation, plus INDEX.md.
//   landscape What is automated: automations ranked by runs, runs per month, systems, folders.
//   query     Run a read-only SQL query against the index.
//   status    Show coverage: what was read, what could not be read, and why.
//   summary   Store or list AI-written summaries (always labelled non-authoritative).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawn, spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const TOOL_VERSION = "1.0.0";
// Bump when extraction logic changes; packages indexed by an older extractor are re-read.
const EXTRACTOR_VERSION = 7;
// Version of the table and export layout other tools read (bumped on incompatible changes).
const SCHEMA_VERSION = 1;
// Raised whenever the upgrade of an existing index has to clean up more (not only when the SQL schema changes).
const MIGRATION_REVISION = 2;
const PAGE = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FILE_BYTES = 50 * 1024 * 1024; // any single file read from a package or project
const MAX_PACKAGE_BYTES = 1024 * 1024 * 1024; // all files of one package, inflated
const MAX_ZIP_ENTRIES = 200 * 1000;
const MAX_TREE_DEPTH = 64; // folders in one path of a copied source tree
const MAX_XML_NODES = 2 * 1000 * 1000; // elements in one XML document; a real workflow has a few thousand
const MAX_SHEET_COLUMNS = 256; // Config sheets are narrow; cells beyond this are ignored
const MAX_SHEET_CELLS = 500 * 1000;

// ------------------------------------------------------------------ runtime check

const [NODE_MAJOR, NODE_MINOR] = process.versions.node.split(".").map(Number);
// 22.13: node:sqlite without a flag, and a readOnly option that opens the file read-only (earlier 22.x ignore it,
// so query would open the index writable).
// Node 23 is left out: its early releases ignore readOnly too, and it is no longer supported.
if (NODE_MAJOR < 22 || (NODE_MAJOR === 22 && NODE_MINOR < 13) || NODE_MAJOR === 23) {
  process.stderr.write(`automation-index needs Node.js 22.13 or later in the 22 line, or 24 or later; 23 is not supported (found ${process.versions.node}). ` +
    "Update Node and retry.\n");
  process.exit(1);
}
{
  const original = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const text = typeof warning === "string" ? warning : warning && warning.message;
    if (text && /SQLite is an experimental feature/i.test(text)) return;
    return original.call(process, warning, ...rest);
  };
}
let DatabaseSync;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch (e) {
  process.stderr.write(`node:sqlite is not available in Node ${process.versions.node}: ${e.message}\n`);
  process.exit(1);
}

// ------------------------------------------------------------------------- schema

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS folder (
  key TEXT PRIMARY KEY, path TEXT, type TEXT, feed_type TEXT, source TEXT);

CREATE TABLE IF NOT EXISTS process (
  key TEXT PRIMARY KEY, name TEXT, folder_key TEXT, folder_path TEXT,
  package_id TEXT, version TEXT, process_type TEXT, target_framework TEXT,
  feed_id TEXT, is_latest INTEGER, auto_update INTEGER, description TEXT,
  tags TEXT, last_modified TEXT, created TEXT);

CREATE TABLE IF NOT EXISTS orch_asset (
  key TEXT, folder_key TEXT, folder_path TEXT, name TEXT, value_type TEXT,
  value_scope TEXT, has_default_value INTEGER, description TEXT,
  PRIMARY KEY (key, folder_key));

CREATE TABLE IF NOT EXISTS orch_queue (
  key TEXT, folder_key TEXT, folder_path TEXT, name TEXT, detail TEXT,
  PRIMARY KEY (key, folder_key));

CREATE TABLE IF NOT EXISTS orch_bucket (
  key TEXT, folder_key TEXT, folder_path TEXT, name TEXT, detail TEXT,
  PRIMARY KEY (key, folder_key));

CREATE TABLE IF NOT EXISTS orch_trigger (
  key TEXT, trigger_type TEXT, folder_key TEXT, folder_path TEXT, name TEXT,
  process_name TEXT, process_key TEXT, enabled INTEGER, detail TEXT,
  PRIMARY KEY (key, trigger_type));

CREATE TABLE IF NOT EXISTS orch_machine (
  key TEXT PRIMARY KEY, name TEXT, type TEXT, scope TEXT, detail TEXT);

CREATE TABLE IF NOT EXISTS job_summary (
  process_key TEXT, release_name TEXT, folder_path TEXT, runs INTEGER,
  runs_30d INTEGER, faulted INTEGER, stopped INTEGER, successful INTEGER,
  last_run TEXT, last_success TEXT, window_days INTEGER,
  PRIMARY KEY (process_key, release_name, folder_path));

-- Runs per process per calendar month (UTC, by start time) within the job window.
CREATE TABLE IF NOT EXISTS dll_match_basis (package_id TEXT, version TEXT, inventory_digest TEXT, PRIMARY KEY (package_id, version));
CREATE TABLE IF NOT EXISTS job_month (
  process_key TEXT, month TEXT, runs INTEGER, faulted INTEGER, successful INTEGER,
  PRIMARY KEY (process_key, month));

CREATE TABLE IF NOT EXISTS job_identity (
  process_key TEXT, release_name TEXT, folder_path TEXT, local_account TEXT,
  host_machine TEXT, orchestrator_identity TEXT, runs INTEGER, last_seen TEXT,
  sample_job_key TEXT,
  PRIMARY KEY (process_key, release_name, folder_path, local_account, host_machine));

CREATE TABLE IF NOT EXISTS package (
  package_id TEXT, version TEXT, kind TEXT, origin TEXT, file_path TEXT,
  sha256 TEXT, layout TEXT, has_sources INTEGER, project_name TEXT,
  description TEXT, output_type TEXT, target_framework TEXT,
  expression_language TEXT, studio_version TEXT, main TEXT,
  extractor_version INTEGER, indexed_at TEXT, solution TEXT, framework TEXT,
  PRIMARY KEY (package_id, version));

CREATE TABLE IF NOT EXISTS coverage (
  package_id TEXT, version TEXT, stage TEXT, status TEXT, detail TEXT, at TEXT,
  PRIMARY KEY (package_id, version, stage));

CREATE TABLE IF NOT EXISTS dependency (
  package_id TEXT, version TEXT, dep_name TEXT, dep_spec TEXT, dep_version TEXT,
  is_activity_pack INTEGER);

CREATE TABLE IF NOT EXISTS entry_point (
  package_id TEXT, version TEXT, path TEXT, source TEXT);

CREATE TABLE IF NOT EXISTS workflow (
  package_id TEXT, version TEXT, path TEXT, kind TEXT, activities INTEGER,
  reachable INTEGER, parse_error TEXT, sha256 TEXT);

CREATE TABLE IF NOT EXISTS invocation (
  package_id TEXT, version TEXT, from_path TEXT, line INTEGER, activity TEXT,
  kind TEXT, target_raw TEXT, target_path TEXT, static INTEGER, extractor TEXT);

CREATE TABLE IF NOT EXISTS edge (
  package_id TEXT, version TEXT, kind TEXT, value TEXT, normalized TEXT,
  detail TEXT, static INTEGER, file TEXT, line INTEGER, activity TEXT,
  activity_type TEXT, extractor TEXT, confidence TEXT);

CREATE TABLE IF NOT EXISTS config_key (
  package_id TEXT, version TEXT, file TEXT, sheet TEXT, name TEXT, value TEXT,
  folder TEXT, redacted INTEGER);

CREATE TABLE IF NOT EXISTS binding (
  package_id TEXT, version TEXT, resource TEXT, name TEXT, folder_path TEXT,
  key TEXT, workflow TEXT, detail TEXT);

CREATE TABLE IF NOT EXISTS analyzer_run (
  package_id TEXT, version TEXT, status TEXT, detail TEXT, errors INTEGER,
  warnings INTEGER, infos INTEGER, policy TEXT, ran_at TEXT,
  PRIMARY KEY (package_id, version));

CREATE TABLE IF NOT EXISTS analyzer_finding (
  package_id TEXT, version TEXT, level TEXT, rule TEXT, error_code TEXT,
  file TEXT, activity_id TEXT, activity TEXT, description TEXT,
  recommendation TEXT);

CREATE TABLE IF NOT EXISTS finding (
  rule TEXT, severity TEXT, package_id TEXT, version TEXT, process_key TEXT,
  subject TEXT, detail TEXT, evidence TEXT, computed_at TEXT);

CREATE TABLE IF NOT EXISTS ai_summary (
  package_id TEXT, version TEXT, model TEXT, text TEXT, source_sha256 TEXT,
  written_at TEXT, review TEXT, reviewed_at TEXT, PRIMARY KEY (package_id, version));

-- Documents shipped with a package or project: PDDs, SDDs, READMEs, agent context files.
CREATE TABLE IF NOT EXISTS document (
  package_id TEXT, version TEXT, path TEXT, kind TEXT, format TEXT, bytes INTEGER,
  sha256 TEXT, template INTEGER, title TEXT, text TEXT);

CREATE TABLE IF NOT EXISTS activity_use (
  package_id TEXT, version TEXT, activity TEXT, count INTEGER);

-- Links between deployed processes: a queue one writes and another reads, or a process call
-- (including calls from Maestro, Flow and agent packages through their bindings). Rebuilt by refreshClosure.
CREATE TABLE IF NOT EXISTS process_link (
  from_key TEXT, from_name TEXT, to_key TEXT, to_name TEXT, via TEXT, resource TEXT,
  from_evidence TEXT, to_evidence TEXT);

CREATE INDEX IF NOT EXISTS ix_edge_pkg ON edge (package_id, version, kind, normalized);
CREATE INDEX IF NOT EXISTS ix_finding_pkg ON finding (package_id, version);
CREATE INDEX IF NOT EXISTS ix_activity_pkg ON activity_use (package_id, version);
CREATE INDEX IF NOT EXISTS ix_document_pkg ON document (package_id, version);
CREATE INDEX IF NOT EXISTS ix_link_from ON process_link (from_key);
CREATE INDEX IF NOT EXISTS ix_link_to ON process_link (to_key);
CREATE INDEX IF NOT EXISTS ix_entry_pkg ON entry_point (package_id, version);
CREATE INDEX IF NOT EXISTS ix_edge_kind ON edge (kind, normalized);
CREATE INDEX IF NOT EXISTS ix_dep_pkg ON dependency (package_id, version);
CREATE INDEX IF NOT EXISTS ix_inv_pkg ON invocation (package_id, version);
CREATE INDEX IF NOT EXISTS ix_wf_pkg ON workflow (package_id, version);

-- Transitive library closure, materialized (rebuilt by refreshClosure) so per-package lookups stay fast.
CREATE TABLE IF NOT EXISTS dep_closure (
  root_id TEXT, root_version TEXT, package_id TEXT, version TEXT, via TEXT);
CREATE INDEX IF NOT EXISTS ix_closure_root ON dep_closure (root_id, root_version);
CREATE INDEX IF NOT EXISTS ix_closure_pkg ON dep_closure (package_id, version);

DROP VIEW IF EXISTS v_dep_closure;
CREATE VIEW v_dep_closure AS SELECT * FROM dep_closure;

DROP VIEW IF EXISTS v_process_link;
CREATE VIEW v_process_link AS SELECT * FROM process_link;

DROP VIEW IF EXISTS v_edge_all;
CREATE VIEW v_edge_all AS
SELECT c.root_id AS root_package_id, c.root_version, c.via,
       e.package_id, e.version, e.kind, e.value, e.normalized, e.detail, e.static,
       e.file, e.line, e.activity, e.activity_type, e.extractor, e.confidence
FROM dep_closure c CROSS JOIN edge e ON e.package_id = c.package_id AND e.version = c.version;

DROP VIEW IF EXISTS v_process_edge;
CREATE VIEW v_process_edge AS
SELECT p.key AS process_key, p.name AS process_name, p.folder_path, a.*
FROM process p JOIN v_edge_all a ON a.root_package_id = p.package_id AND a.root_version = p.version;

DROP VIEW IF EXISTS v_automation;
CREATE VIEW v_automation AS
SELECT p.key AS process_key, p.name AS process_name, p.folder_path, p.process_type,
       p.package_id, p.version, k.layout, k.has_sources, k.target_framework,
       k.studio_version, k.expression_language,
       COALESCE(j.runs, 0) AS runs, COALESCE(j.runs_30d, 0) AS runs_30d,
       COALESCE(j.faulted, 0) AS faulted, j.last_run, j.last_success, j.window_days,
       (SELECT group_concat(status, ',') FROM coverage cv
          WHERE cv.package_id = p.package_id AND cv.version = p.version) AS coverage
FROM process p
LEFT JOIN package k ON k.package_id = p.package_id AND k.version = p.version
LEFT JOIN (SELECT process_key, sum(runs) runs, sum(runs_30d) runs_30d, sum(faulted) faulted,
                  max(last_run) last_run, max(last_success) last_success, max(window_days) window_days
           FROM job_summary GROUP BY process_key) j ON j.process_key = p.key;
`;

// ------------------------------------------------------------------------ helpers

class Exit extends Error {}

function now() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

function log(msg) {
  process.stderr.write(msg + "\n");
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** Python-like str() for values that may be null. */
function S(x) {
  return x === null || x === undefined ? "None" : String(x);
}

/** Slice by code points, like Python. */
function cut(s, n) {
  if (s.length <= n) return s;
  const cps = Array.from(s);
  return cps.length <= n ? s : cps.slice(0, n).join("");
}

/** json.dumps with Python's default separators and ASCII escaping. */
function pyDumps(value, sortKeys = false) {
  const enc = (s) => JSON.stringify(s).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  const walk = (v) => {
    if (v === null || v === undefined) return "null";
    if (typeof v === "boolean") return v ? "true" : "false";
    if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : (Number.isNaN(v) ? "NaN" : (v > 0 ? "Infinity" : "-Infinity"));
    if (typeof v === "string") return enc(v);
    if (Array.isArray(v)) return "[" + v.map(walk).join(", ") + "]";
    let keys = Object.keys(v);
    if (sortKeys) keys = keys.sort();
    return "{" + keys.map((k) => enc(k) + ": " + walk(v[k])).join(", ") + "}";
  };
  return walk(value);
}

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function decodeUtf8Sig(buf) {
  let b = buf;
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3);
  return new TextDecoder("utf-8", { fatal: true }).decode(b);
}

function jsonLoads(buf) {
  return JSON.parse(decodeUtf8Sig(buf));
}

/** File-system-safe name. When characters had to be replaced (or the name is long), a short hash of
 * the original keeps names that sanitize alike ("a/b" and "a_b") from colliding. */
function safeName(s) {
  const out = s.replace(/[^A-Za-z0-9._@-]+/g, "_");
  if (out === s && out.length <= 150) return out;
  return out.slice(0, 140) + "_" + crypto.createHash("sha1").update(s, "utf8").digest("hex").slice(0, 9);
}

/** Folder name for a package's source tree: readable prefix plus a hash of the exact identity. */
function srcDirName(pkg, ver) {
  const id = `${pkg}@${ver}`;
  return id.replace(/[^A-Za-z0-9._@-]+/g, "_").slice(0, 120) + "_" + crypto.createHash("sha1").update(id, "utf8").digest("hex").slice(0, 10);
}

/** A sub-folder of the index that is a real folder (not a link), so writes and deletes stay inside. */
function indexSubdir(indexDir, name) {
  const d = path.join(indexDir, name);
  let st;
  try {
    st = fs.lstatSync(d);
  } catch {
    fs.mkdirSync(d, { recursive: true });
    return d;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Exit(`${d} is a symbolic link or not a folder; refusing to write through it. Remove it and retry.`);
  return d;
}

function hasProjectJson(dir) {
  try {
    return fs.readdirSync(dir).some((f) => f.toLowerCase() === "project.json");
  } catch {
    return false;
  }
}

/** Is `target` at or below `base`? (A name such as "..notes" inside `base` is inside it.) */
function isWithin(base, target) {
  const r = path.relative(base, target);
  return r === "" || (r !== ".." && !r.startsWith(".." + path.sep) && !path.isAbsolute(r));
}

/** Write a generated report: a file or link at that name is replaced (a link, never followed), a folder is refused. */
function writeReport(out, text) {
  const st = fs.lstatSync(out, { throwIfNoEntry: false });
  if (st && st.isDirectory()) throw new Exit(`${out} is a folder; refusing to replace it with a report. Move it and retry.`);
  if (st) fs.unlinkSync(out);
  fs.writeFileSync(out, text, { encoding: "utf8", flag: "wx" });
}

/** Remove an index entry without following a link it may be. */
function removeEntry(p) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch {
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) fs.unlinkSync(p);
  else fs.rmSync(p, { recursive: true, force: true });
}

// Real paths that are never read as project content (the index itself).
const EXCLUDED_REAL = new Set();
const isExcluded = (full) => {
  if (!EXCLUDED_REAL.size) return false;
  try {
    return EXCLUDED_REAL.has(fs.realpathSync(full));
  } catch {
    return false;
  }
};

const ACTIVITY_PACK_PREFIXES = ["UiPath.", "Microsoft.", "System.", "Newtonsoft.", "NuGet."];

/** NuGet ids ignore case, so uipath.system.activities is the same package as UiPath.System.Activities. */
function isActivityPack(name) {
  const n = String(name).toLowerCase();
  return ACTIVITY_PACK_PREFIXES.some((p) => n.startsWith(p.toLowerCase()));
}

/** NuGet spec -> exact version when the spec pins one, else null. */
function resolveVersion(spec) {
  const s = (spec || "").trim();
  let m = /^\[\s*([^,\]\s]+)\s*\]$/.exec(s);
  if (m) return m[1];
  if (/^[0-9][0-9A-Za-z.\-+]*$/.test(s)) return s;
  return null;
}

/** posixpath.normpath */
function normpath(p) {
  if (p === "") return ".";
  const initial = p.startsWith("/") ? (p.startsWith("//") && !p.startsWith("///") ? "//" : "/") : "";
  const out = [];
  for (const comp of p.split("/")) {
    if (comp === "" || comp === ".") continue;
    if (comp !== ".." || (!initial && out.length === 0) || (out.length && out[out.length - 1] === "..")) out.push(comp);
    else if (out.length) out.pop();
  }
  const r = initial + out.join("/");
  return r || ".";
}

function posixDirname(p) {
  const i = p.lastIndexOf("/");
  if (i < 0) return "";
  const head = p.slice(0, i + 1);
  return /^\/+$/.test(head) ? head : head.replace(/\/+$/, "");
}

function posixBasename(p) {
  return p.slice(p.lastIndexOf("/") + 1);
}

function posixJoin(a, b) {
  if (b.startsWith("/")) return b;
  if (!a || a.endsWith("/")) return a + b;
  return a + "/" + b;
}

/** urllib.parse.unquote: decode %XX sequences as UTF-8, leave invalid ones alone. */
function unquote(s) {
  if (!s.includes("%")) return s;
  return s.replace(/(?:%[0-9A-Fa-f]{2})+/g, (m) => {
    const bytes = Buffer.from(m.replace(/%/g, ""), "hex");
    return new TextDecoder("utf-8").decode(bytes);
  });
}

/** fnmatch.fnmatch (case handled by callers). */
function fnmatch(name, pat) {
  let re = "";
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === "*") re += "[\\s\\S]*";
    else if (c === "?") re += "[\\s\\S]";
    else if (c === "[") {
      let j = i + 1;
      if (pat[j] === "!") j++;
      if (pat[j] === "]") j++;
      while (j < pat.length && pat[j] !== "]") j++;
      if (j >= pat.length) re += "\\[";
      else {
        let stuff = pat.slice(i + 1, j).replace(/\\/g, "\\\\");
        if (stuff.startsWith("!")) stuff = "^" + stuff.slice(1);
        else if (stuff.startsWith("^")) stuff = "\\" + stuff;
        re += "[" + stuff + "]";
        i = j;
      }
    } else re += c.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&");
  }
  return new RegExp("^(?:" + re + ")$").test(name);
}

/** str.splitlines() */
function splitlines(text) {
  const parts = text.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (parts.length && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

// ------------------------------------------------------------------------- SQLite

class DB {
  constructor(file, { readOnly = false } = {}) {
    if (readOnly) {
      try {
        this.db = new DatabaseSync(file, { readOnly: true });
      } catch (e) {
        throw new Exit(`Cannot open ${file} read-only (${e.message}); the query is not run on a writable connection.`);
      }
      this.db.exec("PRAGMA temp_store = MEMORY"); // sorting and recursion never spill to temp files
      this.db.exec("PRAGMA query_only = ON");
    } else {
      this.db = new DatabaseSync(file);
    }
    // Another process (a second extract, a query) may hold the lock briefly: wait instead of failing.
    this.db.exec("PRAGMA busy_timeout = 60000");
    this.cache = new Map();
    this.inTx = false;
  }

  stmt(sql) {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  static bind(params) {
    return params.map((v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v));
  }

  /** Writes scrub every string: credential material never reaches the index, whatever column it is in. */
  static bindForWrite(params) {
    return DB.bind(params).map((v) => (typeof v === "string" && /[=:@]/.test(v) ? scrub(v) : v));
  }

  run(sql, ...params) {
    this.begin();
    return this.stmt(sql).run(...DB.bindForWrite(params));
  }

  /** Rows as arrays, in column order. */
  rows(sql, ...params) {
    const s = this.stmt(sql);
    if (typeof s.setReturnArrays === "function") {
      s.setReturnArrays(true);
      return s.all(...DB.bind(params));
    }
    // Node < 24 returns objects only, which collapse duplicate column names. As a subquery,
    // SQLite gives every result column a unique name ("NULL", "NULL:1"), in order.
    return this.stmt(`SELECT * FROM (${sql})`).all(...DB.bind(params)).map((r) => Object.values(r));
  }

  one(sql, ...params) {
    const r = this.rows(sql, ...params);
    return r.length ? r[0] : null;
  }

  objects(sql, ...params) {
    const s = this.stmt(sql);
    if (typeof s.setReturnArrays === "function") s.setReturnArrays(false);
    return s.all(...DB.bind(params));
  }

  exec(sql) {
    this.db.exec(sql);
  }

  begin() {
    if (!this.inTx) {
      this.db.exec("BEGIN IMMEDIATE");
      this.inTx = true;
    }
  }

  commit() {
    if (this.inTx) {
      this.db.exec("COMMIT");
      this.inTx = false;
    }
  }

  rollback() {
    if (this.inTx) {
      this.db.exec("ROLLBACK");
      this.inTx = false;
    }
  }

  close() {
    this.commit();
    this.db.close();
  }
}


// A folder for a new index may hold only these: what an earlier, interrupted first crawl or extract leaves before
// index.db exists, and files the operating system adds. Anything else (even a folder named src) is someone's.
const NEW_INDEX_OK = new Set(["index.lock", "index.lock.info", "index.lock-journal", ".DS_Store", "Thumbs.db", "desktop.ini"]);

/** One writing command at a time per index: a second crawl or extract would interleave its stages with the first.
 * The lock is an exclusive SQLite lock on INDEX_DIR/index.lock, held until the process exits. The operating system
 * releases it when the process ends, however it ends, so there is no stale lock to take over. index.lock.info says
 * who holds it, for the message a second command prints. */
let HELD_LOCK = null;
function lockIndex(indexDir, cmd) {
  if (HELD_LOCK) return;
  const file = path.join(indexDir, "index.lock");
  const info = path.join(indexDir, "index.lock.info");
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Exit(`${file} is not a lock file this tool wrote (a folder or a link); remove it yourself and retry.`);
  if (st && st.size && st.size < 4096) { // a lock in the format of an earlier version: JSON naming its process
    let old = null;
    try { old = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* a SQLite lock file */ }
    if (old && Number.isInteger(old.pid) && typeof old.cmd === "string" && "since" in old) { // only this tool's own lock format
      let alive = false;
      try { process.kill(old.pid, 0); alive = true; } catch (e) { alive = e.code === "EPERM"; }
      if (alive) throw new Exit(`An earlier version of automation-index (process ${old.pid}) is writing this index. Wait for it to finish.`);
      fs.unlinkSync(file);
    }
  }
  let ldb;
  try {
    ldb = new DatabaseSync(file);
    ldb.exec("PRAGMA busy_timeout = 0");
    ldb.exec("PRAGMA locking_mode = EXCLUSIVE");
    ldb.exec("BEGIN EXCLUSIVE");
    ldb.exec("CREATE TABLE IF NOT EXISTS held (pid INTEGER)");
    ldb.exec(`INSERT INTO held VALUES (${process.pid})`); // a write: the exclusive lock is held from here until exit
  } catch (e) {
    try { ldb && ldb.close(); } catch { /* not open */ }
    if (!/locked|busy/i.test(String(e.message))) throw new Exit(`${file} is not a lock file this tool wrote (${e.message}); remove it yourself and retry.`);
    let held = {};
    try { held = JSON.parse(fs.readFileSync(info, "utf8")); } catch { /* not written yet */ }
    throw new Exit(`Another automation-index ${S(held.cmd || "command")} (process ${S(held.pid ?? "?")}, since ${S(held.since ?? "?")}) is writing this index. ` +
      "Wait for it to finish.");
  }
  HELD_LOCK = ldb; // kept open (and locked) until exit
  try {
    // Only for messages: written over a file, never over a folder or through a link (those are left alone).
    const ist = fs.lstatSync(info, { throwIfNoEntry: false });
    let ourNote = !ist;
    if (ist && ist.isFile() && ist.size < 4096) {
      try { const n = JSON.parse(fs.readFileSync(info, "utf8")); ourNote = Number.isInteger(n.pid) && typeof n.cmd === "string" && "since" in n; } catch { /* not ours */ }
    }
    if (ourNote) { // a note in this tool's format, or none: anything else at that name is left alone
      if (ist) fs.unlinkSync(info);
      fs.writeFileSync(info, JSON.stringify({ pid: process.pid, cmd, since: now() }), { flag: "wx" });
    }
  } catch { /* the note is only for messages */ }
}

/** index.db and its sidecars: never a link, never a file with other hard links (whatever its size). */
function checkDbFile(indexDir) {
  for (const f of ["index.db", "index.db-journal", "index.db-wal", "index.db-shm"]) {
    const st = fs.lstatSync(path.join(indexDir, f), { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isFile()) throw new Exit(`${path.join(indexDir, f)} is a symbolic link or not a file; refusing to open it. Remove it and retry.`);
    if (st.nlink > 1) throw new Exit(`${path.join(indexDir, f)} has other hard links; writing to it would change those files too. Copy it instead.`);
  }
  const head = Buffer.alloc(100);
  const file = path.join(indexDir, "index.db");
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) return;
  const fd = fs.openSync(file, "r");
  try { fs.readSync(fd, head, 0, 100, 0); } finally { fs.closeSync(fd); }
  // Not SQLite, or a WAL database (this tool never uses WAL, and reading one can create files): someone else's.
  if (head.toString("latin1", 0, 16) !== "SQLite format 3\u0000" || head[18] === 2 || head[19] === 2) {
    throw new Exit(`${file} is not an automation-index index; refusing to change it.`);
  }
}

/** Some meta values of an existing index, read without writing anything ({} when there is no readable index). */
function readMetaQuietly(indexDir, keys) {
  const out = {};
  const file = path.join(indexDir, "index.db");
  try {
    checkDbFile(indexDir);
    if (!fs.existsSync(file) || !fs.statSync(file).size) return out;
    const c = new DatabaseSync(file, { readOnly: true });
    try {
      if (!isOwnIndexDb(c)) return out; // connect refuses it, with its own message
      for (const k of keys) { const r = c.prepare("SELECT value FROM meta WHERE key=?").get(k); if (r) out[k] = r.value; }
    } finally { c.close(); }
  } catch { /* connect reports what is wrong */ }
  return out;
}

/** Is this SQLite connection an automation-index index: this tool's metadata, core tables and key columns? */
function isOwnIndexDb(conn) {
  const tables = conn.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  if (!["meta", "package", "edge", "coverage"].every((t) => tables.includes(t))) return false;
  const meta = (k) => String((conn.prepare("SELECT value FROM meta WHERE key=?").get(k) || {}).value ?? "");
  const cols = (t) => conn.prepare("SELECT name FROM pragma_table_info(?)").all(t).map((r) => r.name);
  return /^\d+\.\d+\.\d+$/.test(meta("tool_version")) && /^\d+$/.test(meta("schema_version")) && Number(meta("schema_version")) <= SCHEMA_VERSION &&
    ["package_id", "version"].every((c) => cols("package").includes(c) && cols("edge").includes(c));
}

/** A new index is set up only in a folder that holds nothing else (or cannot be listed: then not at all). */
function newIndexFolderCheck(indexDir) {
  let other = [];
  try {
    other = fs.readdirSync(indexDir).filter((f) => !NEW_INDEX_OK.has(f) && f !== "index.db" && !/^index\.db-(journal|wal|shm)$/.test(f));
  } catch (e) {
    if (e.code !== "ENOENT") throw new Exit(`Cannot list ${indexDir} (${e.code}) to check that it holds nothing else; the index is not created there.`);
  }
  if (other.length) {
    throw new Exit(`${indexDir} is not empty and holds no index (it has ${other.slice(0, 3).join(", ")}${other.length > 3 ? ", …" : ""}). ` +
      "Pass an empty or new folder as --index-dir; the index writes and deletes files inside it.");
  }
}

/** Open the index. Only crawl and extract create one; every other command needs an index that exists.
 * Commands that write the index take its lock first. */
function connect(indexDir, { create = false, lock = null } = {}) {
  const file = path.join(indexDir, "index.db");
  const fst = fs.statSync(file, { throwIfNoEntry: false });
  if (!fst && !create) throw new Exit(`No index at ${indexDir}. Run crawl and extract, or extract --source, first; or pass --index-dir.`);
  if (!fst || fst.size === 0) newIndexFolderCheck(indexDir); // an empty index.db is no index either
  fs.mkdirSync(indexDir, { recursive: true });
  // A database with no schema yet is about to be set up: the folder is checked before anything (the lock note
  // included) is written in it.
  // The same goes for a database that is someone else's: both are found read-only, before any lock file is written.
  checkDbFile(indexDir);
  // A run stopped mid-write leaves a hot rollback journal: a read-only open cannot roll it back, so the ownership
  // check below would fail and the index would look like someone else's. Under the lock, one read-write open lets
  // SQLite roll the interrupted transaction back; then the index is checked as usual.
  const journal = fs.lstatSync(path.join(indexDir, "index.db-journal"), { throwIfNoEntry: false });
  if (fst && fst.size > 0 && journal && journal.isFile() && journal.size > 0) {
    lockIndex(indexDir, lock || "recover");
    const rw = new DatabaseSync(file);
    try { rw.prepare("SELECT count(*) FROM sqlite_master").get(); } finally { rw.close(); }
  }
  if (fst && fst.size > 0) {
    let empty = false, foreign = false;
    {
      try {
        const peek = new DatabaseSync(file, { readOnly: true });
        try {
          empty = !peek.prepare("SELECT 1 FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_' LIMIT 1").get();
          const appId = peek.prepare("PRAGMA application_id").get()?.application_id ?? 0;
          const userVer = peek.prepare("PRAGMA user_version").get()?.user_version ?? 0;
          if (empty && (appId || userVer)) foreign = true; // marked by another program
          else if (!empty) foreign = !isOwnIndexDb(peek);
        } finally { peek.close(); }
      } catch { foreign = true; } // a check that cannot be made is a refusal, never a pass
    }
    if (empty) newIndexFolderCheck(indexDir);
    if (foreign) throw new Exit(`${file} is a SQLite database, but not an automation-index index; refusing to change it.`);
  }
  if (lock) lockIndex(indexDir, lock);
  for (const f of ["index.db", "index.db-journal", "index.db-wal", "index.db-shm"]) {
    let st = null;
    try { st = fs.lstatSync(path.join(indexDir, f)); } catch { /* absent */ }
    if (st && st.isSymbolicLink()) throw new Exit(`${path.join(indexDir, f)} is a symbolic link; refusing to open it. Remove it and retry.`);
  }
  const db = new DB(path.join(indexDir, "index.db"));
  // A reading command on an index already at this schema writes nothing; the schema is (re)applied only by a writing
  // command, or once when an older index is first opened.
  const schemaDigest = sha256(Buffer.from(SCHEMA + TOOL_VERSION + EXTRACTOR_VERSION + SCHEMA_VERSION + MIGRATION_REVISION)).slice(0, 16);
  let current = false;
  try { current = (db.one("SELECT value FROM meta WHERE key='schema_digest'") || [null])[0] === schemaDigest; } catch { /* new index */ }
  // An existing database must be an index: one with tables but not this tool's metadata and core tables is someone else's.
  const objects = () => db.rows("SELECT name FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_'").length; // LIKE's _ matches any character
  let tables = db.rows("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r[0]);
  if (!objects() && !lock) {
    lock = "upgrade"; // a reader that finds an empty database sets it up under the lock, like any writer
    lockIndex(indexDir, lock);
  }
  if (!objects()) {
    newIndexFolderCheck(indexDir); // a database with no schema at all is set up only where a new index may go
    // A new index: its schema and metadata are written in one transaction, so a first run that stops part way leaves
    // an empty database, never a half-made one that could not be told from someone else's.
    db.exec("BEGIN IMMEDIATE");
    db.exec(SCHEMA);
    db.exec(`INSERT OR REPLACE INTO meta VALUES ('tool_version', '${TOOL_VERSION}'), ('schema_version', '${SCHEMA_VERSION}'), ('extractor_version', '${EXTRACTOR_VERSION}')`);
    db.exec("COMMIT");
    tables = db.rows("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r[0]);
  }
  const ours = () => ["meta", "package", "edge", "coverage"].every((t) => tables.includes(t)) &&
    /^\d+\.\d+\.\d+$/.test(S((db.one("SELECT value FROM meta WHERE key='tool_version'") || [""])[0])) &&
    /^\d+$/.test(S((db.one("SELECT value FROM meta WHERE key='schema_version'") || [""])[0]));
  const cols = (t) => (tables.includes(t) ? db.rows("SELECT name FROM pragma_table_info(?)", t).map((r) => r[0]) : []);
  if (!(ours() && ["package_id", "version"].every((c) => cols("package").includes(c) && cols("edge").includes(c)))) {
    db.close();
    throw new Exit(`${path.join(indexDir, "index.db")} is a SQLite database, but not an automation-index index; refusing to change it.`);
  }
  if (current && !lock) return db;
  // An index from an earlier version is upgraded once, under the lock, by whichever command opens it first: the
  // upgrade also removes data later versions no longer keep (license keys, rows without a package id).
  if (!lock) {
    lock = "upgrade";
    lockIndex(indexDir, lock);
  }
  // Columns added after the first release: add them to older indexes.
  for (const [table, column] of [["package", "solution"], ["package", "framework"], ["ai_summary", "review"], ["ai_summary", "reviewed_at"]]) {
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    } catch { /* column exists or table not created yet */ }
  }
  try { // ix_edge_pkg used to cover (package_id, version) only
    const def = db.one("SELECT sql FROM sqlite_master WHERE name='ix_edge_pkg'");
    if (def && !/kind/.test(def[0])) db.exec("DROP INDEX ix_edge_pkg");
  } catch { /* fresh index */ }
  db.exec(SCHEMA);
  db.run("INSERT OR REPLACE INTO meta VALUES ('tool_version', ?)", TOOL_VERSION);
  db.run("INSERT OR REPLACE INTO meta VALUES ('extractor_version', ?)", String(EXTRACTOR_VERSION));
  db.run("INSERT OR REPLACE INTO meta VALUES ('schema_version', ?)", String(SCHEMA_VERSION));
  db.commit();
  if (lock) {
    // Indexes written by earlier versions: drop fields that are no longer kept (license keys, tokens) and rows with no
    // package id. Both are rewritten here, under the lock, before any command reads them.
    for (const t of ["orch_queue", "orch_bucket", "orch_trigger", "orch_machine"]) {
      for (const [rid, detail] of db.rows(`SELECT rowid, detail FROM ${t} WHERE detail IS NOT NULL`)) {
        let v = null;
        try { v = JSON.parse(detail); } catch { /* cut short by an older size limit: cannot be checked, so dropped */ }
        const clean = isObject(v) ? scalars(v) : null;
        if (clean !== detail) db.run(`UPDATE ${t} SET detail=? WHERE rowid=?`, clean, rid);
      }
    }
    for (const t of ["package", "coverage", "edge", "invocation", "workflow", "dependency", "entry_point", "config_key", "binding",
      "analyzer_run", "analyzer_finding", "activity_use", "document", "dll_match_basis", "ai_summary"]) {
      db.run(`DELETE FROM ${t} WHERE COALESCE(package_id, '') = ''`);
    }
    // Estate-wide findings have neither package nor version; one with a version but no package was a package's.
    db.run("DELETE FROM finding WHERE COALESCE(package_id, '') = '' AND version IS NOT NULL");
    // Published only now, after the cleanup: a reading command never marks an index current.
    db.run("INSERT OR REPLACE INTO meta VALUES ('schema_digest', ?)", schemaDigest);
    db.commit();
    refreshClosure(db); // derived tables change only under the lock; reading commands never rebuild them
  }
  return db;
}

/** Rebuild the transitive library closure: one row per (root, reachable package), cycles visited once.
 * Package ids are matched case-insensitively (NuGet ids are). A library indexed from source stands in
 * for the pinned version when that exact version is not indexed. */
function refreshClosure(db) {
  const byId = new Map();
  for (const [id, ver] of db.rows("SELECT package_id, version FROM package")) {
    const k = String(id).toLowerCase();
    if (!byId.has(k)) byId.set(k, []);
    byId.get(k).push([id, ver]);
  }
  const deps = new Map();
  for (const [id, ver, dn, dv] of db.rows("SELECT package_id, version, dep_name, dep_version FROM dependency WHERE is_activity_pack = 0")) {
    const k = id + "\u0000" + ver;
    if (!deps.has(k)) deps.set(k, []);
    deps.get(k).push([dn, dv]);
  }
  const resolveDep = (dn, dv) => {
    const cands = byId.get(String(dn).toLowerCase()) || [];
    return cands.find((c) => dv !== null && c[1] === dv) || cands.find((c) => String(c[1]).startsWith("source")) || null;
  };
  db.run("DELETE FROM dep_closure");
  for (const list of byId.values()) {
    for (const [rid, rver] of list) {
      const seen = new Set([rid + "\u0000" + rver]);
      const queue = [[rid, rver, ""]];
      while (queue.length) {
        const [id, ver, via] = queue.shift();
        db.run("INSERT INTO dep_closure VALUES (?,?,?,?,?)", rid, rver, id, ver, via);
        for (const [dn, dv] of deps.get(id + "\u0000" + ver) || []) {
          const hit = resolveDep(dn, dv);
          if (!hit || seen.has(hit[0] + "\u0000" + hit[1])) continue;
          seen.add(hit[0] + "\u0000" + hit[1]);
          queue.push([hit[0], hit[1], (via ? via + " > " : "") + hit[0] + "@" + hit[1]]);
        }
      }
    }
  }
  db.commit();
  refreshLinks(db);
}

/** Links between deployed processes: a queue one writes and another reads, or a process one starts. Queues and
 * processes live in folders, so a link needs the same name in the same folder: the folder the activity names
 * (relative to the process's own), or the process's own folder when it names none. When a folder is set at
 * runtime the link is kept but marked "folder not proven". */
/** The folder an edge's activity works in: the one it names (relative to the process's), else the process's own.
 * null when the folder is set at runtime. Lower case. */
function folderOfEdge(pfolder, detail) {
  const named = (/folder=([^;]+)/.exec(detail || "") || [])[1]?.trim();
  if (named === DYN) return null;
  return (named ? resolveFolder(pfolder, named) : String(pfolder || "")).toLowerCase();
}

/** Queue writers and readers among deployed processes, each with the queue it uses: the Orchestrator queue key when
 * the crawl saw that queue in that folder (a queue linked into several folders is one queue), else folder and name. */
function queueSides(db) {
  const keyOf = new Map();
  // Queue keys only from a queue list the last crawl read: a key kept from an earlier crawl proves nothing now.
  if (inventoryUsable(db, "queue")) for (const [qk, fp, name] of db.rows("SELECT key, folder_path, name FROM orch_queue")) {
    if (qk) keyOf.set(String(fp || "").toLowerCase() + "\u0000" + String(name || "").toLowerCase(), "key:" + String(qk).toLowerCase());
  }
  const sides = { add: [], get: [] };
  const seen = new Set();
  for (const [key, name, pfolder, norm, detail, file, line] of db.rows(`SELECT process_key, process_name, folder_path, normalized, detail, file, line
      FROM v_process_edge WHERE kind = 'uses_queue' AND normalized <> '<dynamic>' ORDER BY process_key, file, line`)) {
    const mode = (/mode=(add|get)/.exec(detail || "") || [])[1];
    if (!mode) continue;
    const folder = folderOfEdge(pfolder, detail);
    const id = folder === null ? null : keyOf.get(folder + "\u0000" + norm) || `name:${folder}\u0000${norm}`;
    // One entry per process and queue (the first evidence), however many activities use it.
    const dk = [mode, key, norm, id].join("\u0000");
    if (seen.has(dk)) continue;
    seen.add(dk);
    sides[mode].push({ key, name, norm, folder, id, ev: `${file}${line ? ":" + line : ""}` });
  }
  return sides;
}
/** The file a downloaded package is kept in: its kind, a readable name, and a hash of the exact id and version, so two
 * different packages can never share one (P and lib__P, or names that sanitize alike). */
function cacheName(kind, id, ver) {
  return `${kind}__${safeName(`${id}@${ver}`).slice(0, 100)}_${crypto.createHash("sha1").update(`${id}@${ver}`, "utf8").digest("hex").slice(0, 10)}.nupkg`;
}
const CACHE_NAME = /^(pkg|lib)__.+_[0-9a-f]{10}\.nupkg$/;

/** A downloaded file is kept only when it opens as a package archive, not merely because it starts like one. */
function validPackage(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size < 22 || st.size > MAX_PACKAGE_BYTES) return false;
    const z = new Zip(fs.readFileSync(file));
    const names = z.names();
    // The members extraction reads first must read back (local header and CRC), not only be listed.
    const key = names.filter((n) => /(^|\/)project\.json$/i.test(n) || /^[^/]+\.nuspec$/i.test(n));
    if (!names.length || !key.length) return false;
    for (const n of key) z.read(n);
    return true;
  } catch { return false; }
}

/** Index one side of queueSides for lookups: the entries that may use the same queue as `e` are those with its
 * queue identity, plus those whose folder is unknown (same name); an entry with an unknown folder may match any. */
function queueIndex(list) {
  const byId = new Map(), unknownByName = new Map(), byName = new Map();
  const push = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
  for (const x of list) {
    push(byName, x.norm, x);
    if (x.id === null) push(unknownByName, x.norm, x);
    else push(byId, x.id, x);
  }
  return (e) => (e.id === null ? byName.get(e.norm) || [] : [...(byId.get(e.id) || []), ...(unknownByName.get(e.norm) || [])]);
}
/** Do a writer and a reader use the same queue? "maybe" when either folder is set at runtime. */
function sameQueue(w, r) {
  if (w.norm !== r.norm) return false;
  if (w.id === null || r.id === null) return "maybe";
  return w.id === r.id;
}

function refreshLinks(db) {
  db.run("DELETE FROM process_link");
  const sides = queueSides(db);
  const links = new Map();
  const add = (from, fromName, to, toName, via, res, fev, tev) => {
    const k = [from, to, via, res].join("\u0000");
    if (!links.has(k)) links.set(k, [from, fromName, to, toName, via, res, fev, tev]);
  };
  const readersOf = queueIndex(sides.get);
  for (const w of sides.add) {
    for (const r of readersOf(w)) {
      const same = r.key !== w.key && sameQueue(w, r);
      if (same) add(w.key, w.name, r.key, r.name, same === "maybe" ? "queue (folder not proven)" : "queue", w.norm, w.ev, r.ev);
    }
  }
  const procsByName = new Map();
  for (const [key, name, fp] of db.rows("SELECT key, name, folder_path FROM process")) {
    const n = String(name || "").toLowerCase();
    if (!procsByName.has(n)) procsByName.set(n, []);
    procsByName.get(n).push({ key, folder: String(fp || "").toLowerCase(), display: name });
  }
  for (const [key, name, pfolder, norm, detail, file, line] of db.rows(`SELECT process_key, process_name, folder_path, normalized, detail, file, line
      FROM v_process_edge WHERE kind = 'invokes_process' AND normalized <> '<dynamic>' ORDER BY process_key, file, line`)) {
    const folder = folderOfEdge(pfolder, detail);
    for (const p of procsByName.get(norm) || []) {
      if (p.key === key || (folder !== null && p.folder !== folder)) continue;
      add(key, name, p.key, p.display, folder === null ? "process (folder not proven)" : "process", norm, `${file}${line ? ":" + line : ""}`, null);
    }
  }
  for (const row of links.values()) db.run("INSERT INTO process_link VALUES (?,?,?,?,?,?,?,?)", ...row);
  db.commit();
}

function setMeta(db, key, value) {
  db.run("INSERT OR REPLACE INTO meta VALUES (?, ?)", key, value);
}

function coverage(db, pkg, ver, stage, status, detail = "") {
  db.run("INSERT OR REPLACE INTO coverage VALUES (?,?,?,?,?,?)", pkg, ver, stage, status, cut(detail || "", 2000), now());
}

// --------------------------------------------------------------------------- zip

const CP437 = "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";

function cp437(buf) {
  let s = "";
  for (const b of buf) s += b < 128 ? String.fromCharCode(b) : CP437[b - 128];
  return s;
}

/** Minimal ZIP reader (stored and deflate entries, ZIP64 offsets). */
class Zip {
  constructor(buf) {
    this.buf = buf;
    this.entries = [];
    this.inflated = 0; // bytes inflated so far: a package-wide budget, not only a per-file one
    const min = Math.max(0, buf.length - 65557);
    let eocd = -1;
    for (let i = buf.length - 22; i >= min; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("File is not a zip file");
    let count = buf.readUInt16LE(eocd + 10);
    let cdOffset = buf.readUInt32LE(eocd + 16);
    if ((cdOffset === 0xffffffff || count === 0xffff) && eocd >= 20 && buf.readUInt32LE(eocd - 20) === 0x07064b50) {
      const z64 = Number(buf.readBigUInt64LE(eocd - 12));
      if (buf.readUInt32LE(z64) !== 0x06064b50) throw new Error("bad ZIP64 end of central directory");
      count = Number(buf.readBigUInt64LE(z64 + 32));
      cdOffset = Number(buf.readBigUInt64LE(z64 + 48));
    }
    if (count > MAX_ZIP_ENTRIES) throw new Error(`size limit: ${count} zip entries (limit ${MAX_ZIP_ENTRIES})`);
    let p = cdOffset;
    for (let n = 0; n < count; n++) {
      if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error("Bad magic number for central directory");
      const flags = buf.readUInt16LE(p + 8);
      const method = buf.readUInt16LE(p + 10);
      const crc = buf.readUInt32LE(p + 16);
      let csize = buf.readUInt32LE(p + 20);
      let usize = buf.readUInt32LE(p + 24);
      const nlen = buf.readUInt16LE(p + 28);
      const xlen = buf.readUInt16LE(p + 30);
      const clen = buf.readUInt16LE(p + 32);
      let local = buf.readUInt32LE(p + 42);
      const rawName = buf.subarray(p + 46, p + 46 + nlen);
      const name = flags & 0x800 ? rawName.toString("utf8") : cp437(rawName);
      let x = p + 46 + nlen;
      const xend = x + xlen;
      while (x + 4 <= xend) {
        const id = buf.readUInt16LE(x);
        const sz = buf.readUInt16LE(x + 2);
        if (id === 0x0001) {
          let q = x + 4;
          if (usize === 0xffffffff) { usize = Number(buf.readBigUInt64LE(q)); q += 8; }
          if (csize === 0xffffffff) { csize = Number(buf.readBigUInt64LE(q)); q += 8; }
          if (local === 0xffffffff) { local = Number(buf.readBigUInt64LE(q)); q += 8; }
        }
        x += 4 + sz;
      }
      this.entries.push({ name, flags, method, crc, csize, usize, local, isDir: name.endsWith("/") });
      p = xend + clen;
    }
  }

  names() {
    return this.entries.map((e) => e.name);
  }

  read(entry) {
    if (typeof entry === "string") {
      const found = [...this.entries].reverse().find((e) => e.name === entry);
      if (!found) throw new Error(`There is no item named '${entry}' in the archive`);
      entry = found;
    }
    if (entry.flags & 0x1) throw new Error(`File '${entry.name}' is encrypted`);
    if (entry.usize > MAX_FILE_BYTES) throw new Error(`size limit: '${entry.name}' is ${entry.usize} bytes (limit ${MAX_FILE_BYTES})`);
    if (this.inflated + entry.usize > MAX_PACKAGE_BYTES) throw new Error(`size limit: package contents exceed ${MAX_PACKAGE_BYTES} bytes`);
    const b = this.buf;
    if (entry.local + 30 > b.length || b.readUInt32LE(entry.local) !== 0x04034b50) throw new Error(`Bad magic number for file header: ${entry.name}`);
    const start = entry.local + 30 + b.readUInt16LE(entry.local + 26) + b.readUInt16LE(entry.local + 28);
    if (start + entry.csize > b.length) throw new Error(`Truncated entry: ${entry.name}`);
    const raw = b.subarray(start, start + entry.csize);
    let out;
    if (entry.method === 0) out = raw;
    else if (entry.method === 8) out = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(entry.usize, 1) });
    else throw new Error(`compression type ${entry.method} not supported: ${entry.name}`);
    if (out.length !== entry.usize) throw new Error(`Bad size for file '${entry.name}'`);
    if ((zlib.crc32(out) >>> 0) !== entry.crc) throw new Error(`Bad CRC-32 for file '${entry.name}'`);
    this.inflated += out.length;
    return out;
  }
}

// --------------------------------------------------------------- XML with lines

class Node {
  constructor(ns, local, attrs, line, parent) {
    this.ns = ns;
    this.local = local;
    this.attrs = attrs;
    this.line = line;
    this.parent = parent;
    this.children = [];
    this.text = "";
  }
}

function decodeXml(buf) {
  let text;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) text = new TextDecoder("utf-16le").decode(buf.subarray(2));
  else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) text = new TextDecoder("utf-16be").decode(buf.subarray(2));
  else if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) text = new TextDecoder("utf-8").decode(buf.subarray(3));
  else {
    const head = buf.subarray(0, 4096).toString("latin1");
    const declared = (/^\s*<\?xml[^>]*?encoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(head) || [])[1]?.toLowerCase();
    if (declared && /^(iso-8859-1|iso8859-1|latin-?1|l1|us-ascii|ascii)$/.test(declared)) {
      text = buf.toString("latin1");
    } else if (declared && /^(windows-125\d|cp125\d|iso-8859-\d+)$/.test(declared)) {
      try { text = new TextDecoder(declared).decode(buf); } catch { text = buf.toString("latin1"); }
    } else {
      // UTF-8, including Studio files that declare encoding="utf-16" but are written as UTF-8.
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
      } catch {
        text = buf.toString("latin1");
      }
    }
  }
  // Drop the declaration (its encoding label is often wrong) but keep its line breaks, so line numbers hold.
  return text.replace(/^\s*<\?xml[^>]*\?>/, (decl) => decl.replace(/[^\r\n]/g, ""));
}

const XML_NS = "http://www.w3.org/XML/1998/namespace";
const UIPATH_ACTIVITIES_NS = "http://schemas.uipath.com/workflow/activities";
const INVALID_XML_CHAR = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/;
const NAME_RE = /[^\s\/>=<"']+/y;
// XML Name: a letter, '_' or ':' first; with namespaces, at most one ':' and not at either end.
const XML_NAME = /^[\p{L}_][\p{L}\p{M}\p{N}_.\-\u00B7\u203F\u2040]*(?::[\p{L}_][\p{L}\p{M}\p{N}_.\-\u00B7\u203F\u2040]*)?$/u;

class XmlError extends Error {}

function decodeEntities(s, line) {
  if (!s.includes("&")) return s;
  return s.replace(/&([^;&\s<]*);?/g, (m, ent) => {
    if (!m.endsWith(";")) throw new XmlError(`not well-formed (invalid token): line ${line}`);
    switch (ent) {
      case "lt": return "<";
      case "gt": return ">";
      case "amp": return "&";
      case "quot": return '"';
      case "apos": return "'";
      default: {
        let cp = NaN;
        if (/^#x[0-9A-Fa-f]+$/.test(ent)) cp = parseInt(ent.slice(2), 16);
        else if (/^#[0-9]+$/.test(ent)) cp = parseInt(ent.slice(1), 10);
        else throw new XmlError(`undefined entity: line ${line}`);
        const ok = cp === 0x9 || cp === 0xa || cp === 0xd || (cp >= 0x20 && cp <= 0xd7ff) ||
          (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff);
        if (!ok) throw new XmlError(`reference to invalid character number: line ${line}`);
        return String.fromCodePoint(cp);
      }
    }
  });
}

/**
 * Small non-validating XML parser with namespace resolution and line numbers,
 * matching what expat reports for well-formed documents. DTDs that declare
 * entities are refused (no entity expansion, no external resources).
 */
function parseXml(buf, { maxNodes = MAX_XML_NODES } = {}) {
  let nodes = 0;
  const src = decodeXml(buf).replace(/\r\n?/g, "\n");
  if (INVALID_XML_CHAR.test(src)) {
    const at = src.search(INVALID_XML_CHAR);
    throw new XmlError(`not well-formed (invalid token): line ${src.slice(0, at).split("\n").length}`);
  }
  let pos = 0;
  // Newline offsets, computed once: line lookups are O(log n), never a rescan of the document.
  const newlines = [];
  for (let i = src.indexOf("\n"); i >= 0; i = src.indexOf("\n", i + 1)) newlines.push(i);
  const lineAt = (p) => {
    let lo = 0;
    let hi = newlines.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (newlines[mid] < p) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
  let root = null;
  const stack = [];
  const bindings = new Map([["xml", [XML_NS]], ["", [""]]]); // prefix -> stack of URIs in scope
  const fail = (msg) => { throw new XmlError(`${msg}: line ${lineAt(pos)}`); };

  const addText = (t) => {
    if (stack.length) stack[stack.length - 1].text += t;
    else if (/\S/.test(t)) fail(root ? "junk after document element" : "syntax error");
  };

  while (pos < src.length) {
    const lt = src.indexOf("<", pos);
    if (lt < 0) {
      addText(decodeEntities(src.slice(pos), lineAt(pos)));
      pos = src.length;
      break;
    }
    if (lt > pos) {
      const raw = src.slice(pos, lt);
      if (raw.includes(">") && raw.includes("]]>")) { pos = pos + raw.indexOf("]]>"); fail("not well-formed (invalid token)"); }
      addText(decodeEntities(raw, lineAt(pos)));
      pos = lt;
    }
    if (src.startsWith("<!--", pos)) {
      const end = src.indexOf("-->", pos + 4);
      if (end < 0) fail("unclosed token");
      const dd = src.indexOf("--", pos + 4);
      if (dd !== end) { pos = dd; fail("not well-formed (invalid token)"); }
      pos = end + 3;
    } else if (src.startsWith("<![CDATA[", pos)) {
      const end = src.indexOf("]]>", pos + 9);
      if (end < 0) fail("unclosed CDATA section");
      if (!stack.length) fail("syntax error");
      stack[stack.length - 1].text += src.slice(pos + 9, end);
      pos = end + 3;
    } else if (src.startsWith("<?", pos)) {
      const end = src.indexOf("?>", pos + 2);
      if (end < 0) fail("unclosed token");
      if (/^xml(\s|$)/i.test(src.slice(pos + 2, end))) fail("XML or text declaration not at start of entity");
      pos = end + 2;
    } else if (src.startsWith("<!DOCTYPE", pos)) {
      if (root) fail("syntax error");
      let depth = 0;
      let p = pos + 9;
      for (; p < src.length; p++) {
        const ch = src[p];
        if (ch === "[") depth++;
        else if (ch === "]") depth--;
        else if (ch === ">" && depth <= 0) break;
      }
      if (p >= src.length) fail("unclosed token");
      // Declarations in an internal subset (entities, attribute defaults) would change the document; refuse them.
      if (/<!(ENTITY|ATTLIST|ELEMENT|NOTATION)/i.test(src.slice(pos, p))) fail("DTD declarations are not supported");
      pos = p + 1;
    } else if (src[pos + 1] === "/") {
      pos += 2;
      NAME_RE.lastIndex = pos;
      const m = NAME_RE.exec(src);
      if (!m) fail("not well-formed (invalid token)");
      pos += m[0].length;
      while (/\s/.test(src[pos] || "")) pos++;
      if (src[pos] !== ">") fail("not well-formed (invalid token)");
      pos++;
      const top = stack.pop();
      if (!top || top._qname !== m[0]) { pos -= 1; fail("mismatched tag"); }
      for (const pfx of top._declared) bindings.get(pfx).pop();
      delete top._qname;
      delete top._declared;
    } else {
      const tagLine = lineAt(pos);
      pos += 1;
      NAME_RE.lastIndex = pos;
      const m = NAME_RE.exec(src);
      if (!m) fail("not well-formed (invalid token)");
      const qname = m[0];
      if (!XML_NAME.test(qname)) fail("not well-formed (invalid token)");
      pos += qname.length;
      const rawAttrs = [];
      const seen = new Set();
      let selfClose = false;
      for (;;) {
        const before = pos;
        while (/\s/.test(src[pos] || "")) pos++;
        if (src.startsWith("/>", pos)) { pos += 2; selfClose = true; break; }
        if (src[pos] === ">") { pos += 1; break; }
        if (pos >= src.length) fail("unclosed token");
        if (pos === before) fail("not well-formed (invalid token)");
        NAME_RE.lastIndex = pos;
        const an = NAME_RE.exec(src);
        if (!an) fail("not well-formed (invalid token)");
        pos += an[0].length;
        while (/\s/.test(src[pos] || "")) pos++;
        if (src[pos] !== "=") fail("not well-formed (invalid token)");
        pos++;
        while (/\s/.test(src[pos] || "")) pos++;
        const q = src[pos];
        if (q !== '"' && q !== "'") fail("not well-formed (invalid token)");
        const end = src.indexOf(q, pos + 1);
        if (end < 0) fail("unclosed token");
        const rawVal = src.slice(pos + 1, end);
        if (rawVal.includes("<")) fail("not well-formed (invalid token)");
        if (!XML_NAME.test(an[0])) fail("not well-formed (invalid token)");
        if (seen.has(an[0])) fail("duplicate attribute");
        seen.add(an[0]);
        rawAttrs.push([an[0], decodeEntities(rawVal.replace(/[\t\n]/g, " "), lineAt(pos))]);
        pos = end + 1;
      }
      const declared = [];
      for (const [k, v] of rawAttrs) {
        if (k === "xmlns" || k.startsWith("xmlns:")) {
          const prefix = k === "xmlns" ? "" : k.slice(6);
          if (prefix === "xmlns" || (prefix === "xml" && v !== XML_NS) || (prefix !== "xml" && v === XML_NS)) fail("reserved prefix (xml) must not be undeclared or bound to another namespace name");
          if (!bindings.has(prefix)) bindings.set(prefix, []);
          bindings.get(prefix).push(v);
          declared.push(prefix);
        }
      }
      const popDeclared = () => { for (const pfx of declared) bindings.get(pfx).pop(); };
      const lookup = (pfx) => { const st = bindings.get(pfx); return st && st.length ? st[st.length - 1] : undefined; };
      const resolve = (q, isAttr) => {
        const i = q.indexOf(":");
        if (i < 0) return [isAttr ? "" : lookup("") || "", q];
        const prefix = q.slice(0, i);
        const uri = lookup(prefix);
        if (uri === undefined || uri === "") { popDeclared(); fail("unbound prefix"); }
        return [uri, q.slice(i + 1)];
      };
      const [ns, local] = resolve(qname, false);
      const attrs = Object.create(null); // no prototype: an attribute named __proto__ is just an attribute
      const expanded = new Set();
      for (const [k, v] of rawAttrs) {
        if (k === "xmlns" || k.startsWith("xmlns:")) continue;
        const [ans, alocal] = resolve(k, true);
        const key = ans + "}" + alocal;
        if (expanded.has(key)) fail("duplicate attribute");
        expanded.add(key);
        delete attrs[alocal];
        attrs[alocal] = v;
      }
      if (!stack.length && root) fail("junk after document element");
      if (++nodes > maxNodes) fail(`size limit: more than ${maxNodes} elements`);
      const node = new Node(ns, local, attrs, tagLine, stack.length ? stack[stack.length - 1] : null);
      if (stack.length) stack[stack.length - 1].children.push(node);
      else root = node;
      if (!selfClose) {
        node._qname = qname;
        node._declared = declared;
        stack.push(node);
      } else {
        popDeclared();
      }
    }
  }
  if (stack.length) fail("no element found");
  if (!root) fail("no element found");
  return root;
}

function* iterNodes(root) {
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    yield n;
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
  }
}

// ------------------------------------------------------------- value semantics

const W = "\\p{L}\\p{N}_"; // Python's Unicode \w
const IDENT_RE = new RegExp(`^[A-Za-z_][${W}]*$`, "u");
const VB_LITERAL = /^\s*"((?:[^"]|"")*)"\s*$/;
const CS_LITERAL = /^\s*@?"((?:[^"\\]|\\[^\n]|"")*)"\s*$/;
// The settings dictionary: real projects name it Config, in_Config, io_Config, io_DictConfig, DictionaryConfig,
// dict_Config, out_Config... always ending in "Config". Any dictionary whose name ends in Config is read as it.
const CONFIG_NAME = /config$/i;
const CONFIG_REF = /Config\s*(?:\(\s*|\[\s*)"([^"]+)"\s*[)\]]/gi;
const URL_RE = /https?:\/\/[^\s"'<>\][{}|\\^`]+/gi;
const EMAIL_DOMAIN_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

const findall = (re, text) => Array.from(String(text || "").matchAll(re), (m) => (m.length > 1 ? m[1] : m[0]));

class Val {
  constructor(raw, stat = null, expr = null) {
    this.raw = raw;
    this.static = stat;
    this.expr = expr;
  }

  get isStatic() {
    return this.static !== null && this.static !== undefined;
  }
}

function classifyAttr(v) {
  if (v === null || v === undefined) return null;
  let s = v.trim();
  if (!s || s === "{x:Null}") return null;
  if (s.startsWith("{") && s.endsWith("}") && !s.startsWith("{}")) return new Val(v, null, s); // markup extension
  if (s.startsWith("{}")) s = s.slice(2);
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1);
    const m = VB_LITERAL.exec(inner) || CS_LITERAL.exec(inner);
    if (m) return new Val(v, m[1].replaceAll('""', '"'), inner);
    return new Val(v, null, inner);
  }
  return new Val(v, s, null);
}

const EXPR_NODES = new Set(["CSharpValue", "VisualBasicValue", "CSharpReference", "VisualBasicReference"]);

function classifyChild(propNode) {
  for (const n of iterNodes(propNode)) {
    if (n === propNode) continue;
    if (EXPR_NODES.has(n.local)) {
      const text = n.attrs.ExpressionText || n.text.trim();
      const m = CS_LITERAL.exec(text) || VB_LITERAL.exec(text);
      if (m) return new Val(text, m[1], text);
      return new Val(text, null, text);
    }
    if (n.local === "Literal" && "Value" in n.attrs) return new Val(n.attrs.Value, n.attrs.Value, null);
  }
  const text = propNode.text.trim();
  if (text) return classifyAttr(text);
  for (const n of iterNodes(propNode)) {
    const t = n.text.trim();
    if (t) return classifyAttr(t);
  }
  return null;
}

function prop(node, name) {
  if (name in node.attrs) return classifyAttr(node.attrs[name]);
  const wanted = node.local + "." + name;
  for (const c of node.children) if (c.local === wanted) return classifyChild(c);
  return null;
}

function firstProp(node, ...names) {
  for (const n of names) {
    const v = prop(node, n);
    if (v !== null) return v;
  }
  return null;
}

// --------------------------------------------------------------------- selectors

const SEL_TAG = new RegExp(`<\\s*([A-Za-z][${W}-]*)((?:\\s+[${W}:-]+\\s*=\\s*(?:'[^']*'|"[^"]*"))*)\\s*/?>`, "u");
const SEL_ATTR = new RegExp(`([${W}:-]+)\\s*=\\s*(?:'([^']*)'|"([^"]*)")`, "gu");

function htmlUnescape(s) {
  for (let i = 0; i < 3; i++) { // selectors in Object Repository files are often double-escaped
    const t = s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
    if (t === s) break;
    s = t;
  }
  return s;
}

/** Top-level node of a selector: [tag, attrs] or null. */
function parseSelector(sel) {
  sel = htmlUnescape(sel);
  const m = SEL_TAG.exec(sel);
  if (!m) return null;
  const attrs = Object.create(null);
  for (const am of (m[2] || "").matchAll(SEL_ATTR)) attrs[am[1].toLowerCase()] = am[2] !== undefined ? am[2] : am[3];
  return [m[1].toLowerCase(), attrs];
}

const BROWSER_EXE = { edge: "msedge.exe", chrome: "chrome.exe", firefox: "firefox.exe", ie: "iexplore.exe", internetexplorer: "iexplore.exe", safari: "safari" };

function normApp(app) {
  let a = app.trim().replace(/^"+|"+$/g, "").replaceAll("\\", "/").split("/").pop().toLowerCase();
  if (/^[a-z0-9_-]+$/.test(a)) a += ".exe"; // StartProcess "outlook" and selector app='outlook.exe' are the same application
  return a;
}

/** urllib.parse.urlsplit(url).hostname, lower-cased; "" when absent or invalid. */
function normHost(url) {
  const s = url.trim().replace(/[\t\r\n]/g, "");
  const m = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/([^/?#]*)/.exec(s);
  if (!m) return "";
  const netloc = m[1];
  if (netloc.includes("[") !== netloc.includes("]")) return "";
  const hostinfo = netloc.includes("@") ? netloc.slice(netloc.lastIndexOf("@") + 1) : netloc;
  let host;
  if (hostinfo.includes("[")) {
    const b = hostinfo.indexOf("[");
    const e = hostinfo.indexOf("]", b);
    host = e < 0 ? "" : hostinfo.slice(b + 1, e);
  } else {
    host = hostinfo.split(":")[0];
  }
  return host.toLowerCase();
}

const hostOr = (s) => normHost(s) || s.toLowerCase();

// ------------------------------------------------------------------ activity maps

const set = (...a) => new Set(a);
const ASSET_READ = set("GetAsset", "GetRobotAsset");
const ASSET_WRITE = set("SetAsset");
const CRED_READ = set("GetCredential", "GetRobotCredential", "GetSecret");
const CRED_WRITE = set("SetCredential");
const QUEUE_ADD = set("AddQueueItem", "AddTransactionItem", "BulkAddQueueItems", "AddQueueItemAndGetReference");
const QUEUE_GET = set("GetQueueItem", "GetTransactionItem", "GetQueueItems", "WaitQueueItem", "WaitForQueueItemAndResume", "DeleteQueueItems");
// Test data queues are a separate Orchestrator resource: a test data queue named like a work queue is a different object.
const TEST_QUEUE_ADD = set("AddTestDataQueueItem", "BulkAddTestDataQueue");
const TEST_QUEUE_GET = set("GetTestDataQueueItems", "GetTestDataQueueItem", "DeleteTestDataQueueItems");
const PROCESS_CALL = set("InvokeProcess", "BeginProcess", "StartJob", "StartJobAndGetReference", "RunJob");
const WORKFLOW_CALL = set("InvokeWorkflowFile", "StartTriggers", "InvokeWorkflowInteractive");
const CONTEXT_ACTIVITIES = new Set([...ASSET_READ, ...CRED_READ, ...QUEUE_ADD, ...QUEUE_GET, ...TEST_QUEUE_ADD, ...TEST_QUEUE_GET, ...PROCESS_CALL, ...WORKFLOW_CALL]);
const isEdgeActivity = (L) => CONTEXT_ACTIVITIES.has(L) || URL_ACTIVITIES.has(L) || L in APP_LAUNCH || L in OFFICE || L in CODE_ACTIVITIES ||
  DB_ACTIVITIES.has(L) || MAIL_SEND.has(L) || MAIL_SERVER.has(L) || (!L.includes(".") && (L.includes("Http") || L.endsWith("StorageFile") || L.endsWith("StorageText")));
const URL_ACTIVITIES = set("OpenBrowser", "NGoToUrl", "NavigateTo", "GoToUrl", "NBrowser");
const APP_LAUNCH = { OpenApplication: "FileName", StartProcess: "FileName" };
const OFFICE = {
  ExcelApplicationScope: ["excel.exe", "WorkbookPath"], ExcelApplicationCard: ["excel.exe", "WorkbookPath"],
  ExcelProcessScopeX: ["excel.exe", null], WordApplicationScope: ["winword.exe", "FilePath"],
  WordApplicationCard: ["winword.exe", "FilePath"], PowerPointApplicationScope: ["powerpnt.exe", "PresentationPath"],
  PowerPointApplicationCard: ["powerpnt.exe", "PresentationPath"],
  SendOutlookMail: ["outlook.exe", null], GetOutlookMailMessages: ["outlook.exe", null],
  OutlookApplicationCard: ["outlook.exe", null], SaveOutlookMailMessage: ["outlook.exe", null],
  MoveOutlookMessage: ["outlook.exe", null], ReplyToOutlookMailMessage: ["outlook.exe", null],
  SAPLogon: ["saplogon.exe", null], SAPLogin: ["saplogon.exe", null],
};
const CODE_ACTIVITIES = {
  InvokeCode: ["Code", "Language"], InvokePowerShell: ["CommandText", null], InvokeVBScript: ["FileName", null],
  InvokeVBA: ["CodeFilePath", null], InvokeJavaScript: ["CodeFilePath", null], InvokePython: ["Code", null],
  RunPythonScript: ["Code", null], LoadPythonScript: ["Code", null],
};
const DB_ACTIVITIES = set("DatabaseConnect", "ExecuteQuery", "ExecuteNonQuery", "InsertDataTable", "BulkInsert", "BulkUpdate", "RunCommand");
const MAIL_SEND = set("SendOutlookMail", "SendMail", "SendSmtpMailMessage", "SendExchangeMail", "SendEmail", "SendEmailConnections", "SendMailX");
const MAIL_SERVER = set("SendMail", "SendSmtpMailMessage", "GetIMAPMailMessages", "GetPOP3MailMessages", "GetImapMailMessage",
  "GetPop3MailMessages", "SendSmtpMail");
const SELECTOR_ATTRS = set("Selector", "FullSelectorArgument", "FuzzySelectorArgument", "ScopeSelectorArgument", "FullSelector",
  "FuzzySelector", "ScopeSelector", "WindowSelector");
const SECRET_ATTRS = set("Password", "SecurePassword", "ConsumerSecret", "OAuth2Token", "OAuth1Token", "OAuth1TokenSecret", "ApiKey",
  "ClientSecret", "Token", "SecureCredentialSecret", "EditPassword", "SecureText", "AccessToken", "PrivateKey", "Passphrase");
const SKIP_SCAN_ATTRS = set("ImageBase64", "InformativeScreenshot", "IconBase64", "TargetImageBase64", "Image", "Class", "Ignorable",
  "HintSize", "DesignTimeRectangle", "ContentHash", "Guid", "DocumentationLink");
const FILE_ATTRS = set("WorkbookPath", "FilePath", "FileName", "PresentationPath", "Path", "Destination", "Folder", "DestinationFolder", "TemplatePath");
const SECRET_IN_EXPR = [
  [/NetworkCredential\(\s*"[^"]*"\s*,\s*"([^"]+)"/gi, "NetworkCredential literal password"],
  [/(?:password|pwd)\s*=\s*([^;"\s]{3,})/gi, "password in connection string"],
];
const SECRET_TOKENS = new Set(["pass", "password", "passwd", "pwd", "pin", "passphrase", "passcode", "secret", "token", "apikey", "privatekey", "clientsecret"]);
const SECRET_JOINED = /password|passwd|passphrase|apikey|privatekey|clientsecret|secret|token/;

/** Does a setting's name say its value is a credential? (SAPPass, User_Pin, ApiKey, ClientSecret...) */
/** Copy of a JSON value with every secret-named key's value redacted, at any depth. */
function redactSecretKeys(v) {
  if (Array.isArray(v)) return v.map(redactSecretKeys);
  if (!isObject(v)) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, isSecretName(k) && x !== null && typeof x !== "object" && x !== "" ? redacted(String(x)) : redactSecretKeys(x)]));
}

function isSecretName(name) {
  const tokens = String(name).replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/).map((t) => t.toLowerCase()).filter(Boolean);
  return tokens.some((t) => SECRET_TOKENS.has(t)) || SECRET_JOINED.test(tokens.join(""));
}
const FILE_LIKE_RE = new RegExp(`[\\\\/]|\\.[${W}]{2,5}(?=\\n?$)`, "u");

function redacted(v) {
  return `<redacted len=${Array.from(v).length}>`;
}

const CRED_KEYS = "password|passwd|pass|pwd|passphrase|secret|client_secret|clientsecret|token|access_token|refresh_token|apikey|api_key|api-key|accesskey|sharedaccesskey|sig";
// key = value, key: value, "key": "value", key='value'. A quoted value runs to its closing quote (backslash
// escapes respected); an unquoted one to & , } # or line end, and past ';' unless another key=value follows
// (connection strings: "pwd=a b;Server=x" redacts "a b", "token=a;b" redacts "a;b").
const CRED_SEGMENT = new RegExp(String.raw`((?<![A-Za-z0-9])(?:${CRED_KEYS})["']?\s*[=:]\s*)(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|((?:(?!;\s*[A-Za-z][\w .-]*=)[^&\r\n"'<>,}#])+))`, "gi");
const QUERY_PARAM = /([?&;])([^=&#\s"'<>]+)=([^&#\s"'<>]*)/g;
const CRED_KEY_EXACT = new RegExp(`^(?:${CRED_KEYS})$`, "i");
const URL_USERINFO = /(https?:\/\/)([^/@\s:]+):([^/@\s]+)@/gi;

/** Remove credential material from any value before it is stored. */
function scrub(text) {
  if (!text) return text;
  text = text.replace(CRED_SEGMENT, (m, key, dq, sq, bare) => {
    if (dq !== undefined) return dq ? `${key}"${redacted(dq)}"` : m;
    if (sq !== undefined) return sq ? `${key}'${redacted(sq)}'` : m;
    const v = bare.replace(/\s+$/, "");
    if (!v || v.startsWith("<redacted")) return m;
    return key + redacted(v) + bare.slice(v.length);
  });
  // URL parameters whose (possibly percent-encoded) name is a credential: ?%74oken=...
  if (text.includes("%")) {
    text = text.replace(QUERY_PARAM, (m, sep, name, val) => (val && !val.startsWith("<redacted") && CRED_KEY_EXACT.test(unquote(name)) ? `${sep}${name}=${redacted(val)}` : m));
  }
  return text.replace(URL_USERINFO, (m, a, b, c) => a + b + ":" + redacted(c) + "@");
}

/** 'Server=x;Database=y;...' -> 'x/y'; null when the text is not a connection string. */
function dbTarget(conn) {
  if (!conn.includes("=") || !conn.includes(";")) return null;
  const parts = {};
  for (const kv of conn.split(";")) {
    const i = kv.indexOf("=");
    if (i >= 0) parts[kv.slice(0, i).trim().toLowerCase()] = kv.slice(i + 1).trim();
  }
  const server = parts.server || parts["data source"] || parts.host || parts.dsn || parts.address;
  if (!server) return null;
  const db = parts.database || parts["initial catalog"];
  return server + (db ? `/${db}` : "");
}

// ------------------------------------------------------------------- the extractor

const lower = (s) => s.toLowerCase();
const DYN = "<dynamic>";

/** The Config key when the whole expression is a Config lookup (Config("K"), in_Config("K").ToString.Trim), else null. */
const WHOLE_CONFIG = /^\s*([A-Za-z_][\w]*)\s*(?:\(\s*"([^"]+)"\s*\)|\[\s*"([^"]+)"\s*\])(?:\s*\.\s*(?:ToString|Trim|TrimEnd|TrimStart)\s*(?:\(\s*\))?)*\s*$/;
function wholeConfigKey(expr) {
  const m = WHOLE_CONFIG.exec(expr || "");
  return m && CONFIG_NAME.test(m[1]) ? m[2] ?? m[3] : null;
}

/** Activity namespaces whose connector is fixed (seen in bindings_v2.json of packages that use them). */
const NS_CONNECTORS = {
  "UiPath.MicrosoftOffice365.Activities.Mail": "uipath-microsoft-outlook365",
  "UiPath.MicrosoftOffice365.Activities.Excel": "uipath-microsoft-onedrive",
};

/** A node named `local` directly under `n`, or under one of n's own property elements (n.Local.Prop), never deeper. */
function propChild(n, local) {
  for (const c of n.children) {
    if (c.local === local) return c;
    if (c.local.startsWith(n.local + ".")) for (const g of c.children) if (g.local === local) return g;
  }
  return null;
}

class PackageExtractor {
  constructor(db, pkg, ver, root, configValues) {
    this.db = db;
    this.pkg = pkg;
    this.ver = ver;
    this.root = root;
    this.config = configValues; // key -> [value, label, secret, isAssetSheet]
    this.connectors = new Map(); // connection id or activity IdRef (lower case) -> connector key, from bindings_v2.json
    this.seen = new Set();
    this.edges = [];
    this.invocations = [];
    this.workflows = [];
    this.argBindings = []; // [caller file, target raw, argument name, Val, ctx]
    this.varSources = new Map();
    this.activityUse = new Map(); // activity type -> count (fingerprint and complexity signals)
    this.disabled = 0; // activities inside Comment Out blocks // "file\0variable" -> [["val", Val, line] | ["asset", name, line]]
  }

  edge(kind, value, ctx, normalized = null, detail = null, stat = true, extractor = "xaml", confidence = "high") {
    if (value === null || value === undefined) return;
    value = scrub(String(value).trim());
    if (!value) return;
    if (kind === "uses_database" && normalized !== DYN) {
      const tgt = dbTarget(value);
      if (tgt) { value = tgt; normalized = tgt.toLowerCase(); }
    }
    if (normalized === null || normalized === undefined) normalized = value.toLowerCase();
    if ((kind === "targets_url" || kind === "calls_api") && normalized !== DYN && /^https?:\/\//i.test(value)) {
      normalized = normHost(value.replaceAll("*", "x")) || normalized;
    }
    if (kind === "uses_application" && normalized !== DYN) normalized = normApp(value);
    normalized = scrub(normalized);
    detail = detail ? scrub(detail) : detail;
    // One row per fact per activity; without an activity (coded lines, config rows) one per line.
    const key = [kind, normalized, value, ctx.file ?? "", ctx.activity ?? `#${ctx.line ?? ""}`].join("\u0000");
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.edges.push([this.pkg, this.ver, kind, cut(value, 4000), cut(normalized, 1000),
      cut(detail || "", 1000) || null, stat ? 1 : 0, ctx.file ?? null, ctx.line ?? null,
      ctx.activity ?? null, ctx.activity_type ?? null, extractor, confidence]);
  }

  /** Emit an edge for a property value: static, Config-resolved, or dynamic. */
  valueEdge(kind, val, ctx, extractor = "xaml", detail = null, normalize = null) {
    if (val === null) return;
    const norm = normalize || lower;
    if (val.isStatic) {
      this.edge(kind, val.static, ctx, norm(val.static), detail, true, extractor, "high");
      return;
    }
    const expr = val.expr || val.raw;
    let resolved = false;
    const whole = wholeConfigKey(expr);
    if (!whole && findall(CONFIG_REF, expr).length) {
      // Not a fact (the runtime value also depends on the rest of the expression), but a useful hint.
      const parts = findall(CONFIG_REF, expr).map((k) => {
        const hit = this.config.get(k.toLowerCase());
        if (!hit || !hit[0] || hit[2]) return `'${k}'`;
        return hit[3] ? `'${k}' (asset '${hit[0]}')` : `'${k}' (= '${cut(hit[0], 200)}')`;
      });
      detail = (detail ? detail + "; " : "") + `expression combines Config ${parts.join(", ")} with other values`;
    }
    for (const k of whole ? [whole] : []) {
      const hit = this.config.get(k.toLowerCase());
      if (hit && hit[0] && !hit[2]) {
        if (hit[3]) { // Assets sheet: the Config value names an Orchestrator asset
          const d = `value of Orchestrator asset '${hit[0]}' (Config key '${k}')` + (detail ? `; ${detail}` : "");
          this.edge(kind, expr, ctx, DYN, d, false, extractor + "+config", "medium");
        } else {
          const d = `via Config key '${k}' (${hit[1]})` + (detail ? `; ${detail}` : "");
          this.edge(kind, hit[0], ctx, norm(hit[0]), d, false, extractor + "+config", "medium");
        }
        resolved = true;
      }
    }
    if (!resolved) this.edge(kind, expr, ctx, DYN, ("dynamic: " + (detail || "")).trim(), false, extractor, "low");
  }

  xaml(rel, data) {
    let root;
    try {
      root = parseXml(data);
    } catch (e) {
      this.workflows.push([this.pkg, this.ver, rel, "xaml", 0, null, cut(String(e.message), 500), sha256(data)]);
      return;
    }
    const count = this.walk(root, rel, "xaml");
    this.workflows.push([this.pkg, this.ver, rel, "xaml", count, null, null, sha256(data)]);
  }

  walk(root, rel, extractor, activityPrefix = null) {
    let count = 0;
    const lineUse = new Map();
    // iterative DFS keeping the nearest activity (node with an IdRef) as context
    const stack = [[root, { file: rel, line: root.line, activity: activityPrefix, activity_type: null }]];
    while (stack.length) {
      const [node, parentCtx] = stack.pop();
      if (node.local === "CommentOut" && node.ns === UIPATH_ACTIVITIES_NS && !parentCtx.disabled) {
        // Studio's Comment Out disables everything inside it: not run, so no facts, calls or counts from it.
        // Only Studio's own element counts (a look-alike in another namespace runs like any activity),
        // and the disabled code is still scanned for hard-coded secrets: a secret in source leaks either way.
        this.disabled += [...iterNodes(node)].filter((x) => x !== node && x.attrs["WorkflowViewState.IdRef"]).length;
        for (let i = node.children.length - 1; i >= 0; i--) stack.push([node.children[i], { ...parentCtx, disabled: true, line: node.line }]);
        continue;
      }
      if (parentCtx.disabled) {
        this.disabledSecrets(node, { ...parentCtx, line: node.line });
        for (let i = node.children.length - 1; i >= 0; i--) stack.push([node.children[i], parentCtx]);
        continue;
      }
      const idref = node.attrs["WorkflowViewState.IdRef"];
      let ctx;
      const secretProp = node.local.includes(".") && SECRET_ATTRS.has(node.local.split(".").pop()) ? node.local : null;
      if (idref || isEdgeActivity(node.local)) {
        // Without an IdRef (older Studio files) line and position keep identical activities apart.
        let label = idref;
        if (!label) {
          const base = `${node.local}@L${node.line}`;
          const k = lineUse.get(base) || 0;
          lineUse.set(base, k + 1);
          label = k ? `${base}#${k + 1}` : base;
        }
        const dn = node.attrs.DisplayName;
        ctx = { file: rel, line: node.line, activity: `${label}` + (dn ? ` (${dn})` : ""), activity_type: node.local };
        if (idref) count++;
        this.activityUse.set(node.local, (this.activityUse.get(node.local) || 0) + 1);
      } else {
        ctx = { ...parentCtx, line: node.line };
      }
      if (secretProp) ctx = { ...ctx, secret: secretProp };
      this.visit(node, ctx, extractor);
      for (let i = node.children.length - 1; i >= 0; i--) stack.push([node.children[i], ctx]);
    }
    return count;
  }

  /** Inside a Comment Out block: only literal secrets are recorded. */
  disabledSecrets(n, ctx) {
    const where = (k) => `literal value in ${n.local}.${k}, inside a Comment Out block (disabled code)`;
    for (const [k, v] of Object.entries(n.attrs)) {
      if (!v) continue;
      if (SECRET_ATTRS.has(k)) {
        const c = classifyAttr(v);
        if (c !== null && c.isStatic && c.static.trim()) this.edge("hardcoded_secret", redacted(c.static), ctx, `${n.local}.${k}`.toLowerCase(), where(k), true, "xaml:disabled", "high");
      }
      for (const [rx, label] of SECRET_IN_EXPR) {
        for (const m of v.matchAll(rx)) {
          if (m[1].startsWith("{") || m[1].startsWith("[") || ["password", "pwd"].includes(m[1].toLowerCase())) continue;
          this.edge("hardcoded_secret", redacted(m[1]), ctx, label.toLowerCase(), `${label}, inside a Comment Out block (disabled code)`, true, "xaml:disabled", "medium");
        }
      }
    }
  }

  addVarSource(file, name, src) {
    const k = file + "\u0000" + name.toLowerCase();
    if (!this.varSources.has(k)) this.varSources.set(k, []);
    this.varSources.get(k).push(src);
  }

  /** Connector keys by connection id and activity IdRef, from the package's bindings_v2.json. */
  loadConnectionBindings(files) {
    for (const bname of ["bindings_v2.json", ".local/content/bindings_v2.json"]) {
      const b = files.get(bname);
      if (!b) continue;
      let doc;
      try {
        doc = jsonLoads(b);
      } catch {
        continue;
      }
      for (const r of (isObject(doc) && Array.isArray(doc.resources) ? doc.resources : [])) {
        if (!isObject(r) || String(r.resource || "").toLowerCase() !== "connection") continue;
        const connector = isObject(r.metadata) && typeof r.metadata.Connector === "string" ? r.metadata.Connector.trim() : "";
        if (!connector) continue;
        const id = isObject(r.value) && isObject(r.value.ConnectionId) ? r.value.ConnectionId.defaultValue : null;
        for (const k of [r.key, id, r.activityId]) if (typeof k === "string" && k.trim()) this.connectors.set(k.trim().toLowerCase(), connector);
      }
      return;
    }
  }

  /** The Integration Service connector an activity uses, and how it was found. */
  connectorOf(n) {
    const lit = (v) => (typeof v === "string" && v.trim() && !/^[{[]/.test(v.trim()) ? v.trim() : null);
    const own = lit(n.attrs.ConnectorKey) || lit(n.attrs.Connector);
    if (own) return [own, "high", null];
    const params = propChild(n, "ConnectionParameters");
    if (params && lit(params.attrs.ConnectorKey)) return [lit(params.attrs.ConnectorKey), "high", null];
    for (const k of [lit(n.attrs.ConnectionId), lit(n.attrs["WorkflowViewState.IdRef"])]) {
      if (k && this.connectors.has(k.toLowerCase())) return [this.connectors.get(k.toLowerCase()), "high", "connector from bindings_v2.json"];
    }
    const clr = (/^clr-namespace:([^;]+)/.exec(n.ns || "") || [])[1] || "";
    if (NS_CONNECTORS[clr]) return [NS_CONNECTORS[clr], "medium", `connector from activity namespace ${clr}`];
    return [clr || n.local, "low", "connector key not in the package; activity namespace shown"];
  }

  /** Typed Integration Service activities: CRUD-style (Connector, CrudOperation, BusinessEntity) and the *Connections activities. */
  typedConnectorOperation(n, ctx, extractor) {
    const L = n.local;
    const crud = n.attrs.CrudOperation;
    if (typeof crud === "string" && crud.trim() && !crud.startsWith("{") &&
      (n.attrs.Connector || n.attrs.ConnectorKey || "ConnectionId" in n.attrs || propChild(n, "ConnectionParameters"))) {
      const [connector, conf] = this.connectorOf(n);
      const be = propChild(n, "BusinessEntity");
      const em = be && propChild(be, "EntityMetadata");
      const meta = {};
      const dict = em && propChild(em, "Dictionary");
      for (const c of (dict ? dict.children : [])) if (c.attrs.Key && c.text.trim()) meta[c.attrs.Key] = c.text.trim();
      for (const k of ["Method", "FullPath", "Path"]) if (em && typeof em.attrs[k] === "string" && !meta[k]) meta[k] = em.attrs[k];
      const object = String((be && be.attrs.Name) || (em && em.attrs.Name) || meta.Object || n.attrs.BusinessEntityName || "?").trim();
      const value = [connector, crud.trim(), object || "?"].join(" ");
      const p = meta.FullPath || meta.Path;
      const det = [meta.Method && `method=${meta.Method}`, p && `path=${p}`, `activity=${L}`,
        n.attrs.BusinessEntityName && `entity=${n.attrs.BusinessEntityName}`].filter(Boolean).join("; ");
      this.edge("uses_connector_operation", value, ctx, value.toLowerCase(), det, true, extractor, conf === "low" ? "low" : "high");
    } else if (L.endsWith("Connections") && L.length > "Connections".length && "ConnectionId" in n.attrs) {
      // Typed activities such as GetEmailListConnections: the activity is the operation.
      const [connector, conf, how] = this.connectorOf(n);
      const value = [connector, L, "?"].join(" ");
      this.edge("uses_connector_operation", value, ctx, value.toLowerCase(), [`activity=${L}`, how].filter(Boolean).join("; "), true, extractor,
        conf === "low" ? "low" : "medium");
    }
  }

  visit(n, ctx, extractor) {
    const L = n.local;
    if (ctx.secret) { // inside Activity.Password (or another secret property): record a literal, read nothing else
      if (EXPR_NODES.has(L) || L === "Literal") {
        const text = L === "Literal" ? n.attrs.Value ?? "" : n.attrs.ExpressionText || n.text.trim();
        const lit = L === "Literal" ? [null, text] : CS_LITERAL.exec(text) || VB_LITERAL.exec(text);
        if (lit && lit[1]) this.edge("hardcoded_secret", redacted(lit[1]), ctx, ctx.secret.toLowerCase(), `literal value in ${ctx.secret}`, true, extractor, "high");
      }
      return;
    }
    if (L === "Assign") {
      const to = prop(n, "To");
      const val = prop(n, "Value");
      const target = to && (to.expr || to.raw || "").trim();
      if (target && IDENT_RE.test(target) && val !== null) this.addVarSource(ctx.file, target, ["val", val, ctx.line]);
    }
    if (ASSET_READ.has(L)) {
      const out = firstProp(n, "Value");
      const name = firstProp(n, "AssetName");
      const target = out && (out.expr || "").trim();
      if (target && name !== null && name.isStatic && IDENT_RE.test(target)) this.addVarSource(ctx.file, target, ["asset", name.static, ctx.line]);
    }
    if (ASSET_READ.has(L)) {
      this.valueEdge("reads_asset", firstProp(n, "AssetName"), ctx, extractor, this.folderOf(n));
    } else if (ASSET_WRITE.has(L)) {
      this.valueEdge("writes_asset", firstProp(n, "AssetName"), ctx, extractor, this.folderOf(n));
    } else if (CRED_READ.has(L)) {
      this.valueEdge("reads_credential", firstProp(n, "AssetName", "CredentialName", "SecretName"), ctx, extractor, this.folderOf(n));
    } else if (CRED_WRITE.has(L)) {
      this.valueEdge("writes_credential", firstProp(n, "CredentialName", "AssetName"), ctx, extractor, this.folderOf(n));
    } else if (QUEUE_ADD.has(L) || QUEUE_GET.has(L)) {
      const mode = QUEUE_ADD.has(L) ? "add" : "get";
      const f = this.folderOf(n);
      this.valueEdge("uses_queue", firstProp(n, "QueueName", "QueueType"), ctx, extractor, `mode=${mode}` + (f ? "; " + f : ""));
    } else if (TEST_QUEUE_ADD.has(L) || TEST_QUEUE_GET.has(L)) {
      const mode = TEST_QUEUE_ADD.has(L) ? "add" : "get";
      const f = this.folderOf(n);
      this.valueEdge("uses_test_data_queue", firstProp(n, "QueueName"), ctx, extractor, `mode=${mode}` + (f ? "; " + f : ""));
    } else if (PROCESS_CALL.has(L)) {
      this.valueEdge("invokes_process", firstProp(n, "ProcessName"), ctx, extractor, this.folderOf(n));
      const v = firstProp(n, "ProcessName");
      if (v !== null) this.invocations.push([this.pkg, this.ver, ctx.file, ctx.line, ctx.activity, "invoke_process", v.static || v.expr, null, v.isStatic ? 1 : 0, extractor]);
    } else if (WORKFLOW_CALL.has(L)) {
      const v = firstProp(n, "WorkflowFileName");
      if (v !== null) {
        this.invocations.push([this.pkg, this.ver, ctx.file, ctx.line, ctx.activity, "invoke_workflow", v.static || v.expr, null, v.isStatic ? 1 : 0, extractor]);
        if (v.isStatic) {
          for (const c of n.children) {
            if (c.local !== L + ".Arguments") continue;
            for (const arg of c.children) {
              const key = arg.attrs.Key;
              if (key && (arg.local === "InArgument" || arg.local === "InOutArgument")) {
                const val = arg.children.length ? classifyChild(arg) : classifyAttr(arg.text.trim());
                if (val !== null) this.argBindings.push([ctx.file, v.static, key, val, ctx]);
              }
            }
          }
        }
      }
    } else if (L.endsWith("StorageFile") || L.endsWith("StorageText") || L.endsWith("StorageFiles")) {
      this.valueEdge("uses_bucket", firstProp(n, "StorageBucketName", "BucketName"), ctx, extractor, this.folderOf(n));
    } else if (URL_ACTIVITIES.has(L)) {
      this.valueEdge("targets_url", firstProp(n, "Url"), ctx, extractor, L, hostOr);
    } else if (L in APP_LAUNCH) {
      this.valueEdge("uses_application", firstProp(n, APP_LAUNCH[L]), ctx, extractor, L, normApp);
    } else if (L === "TargetApp") {
      this.targetApp(n, ctx, extractor);
    } else if (L.includes("Http") || L === "SoapClient" || L === "RestRequest" || L === "NetHttpRequest") {
      this.valueEdge("calls_api", firstProp(n, "EndPoint", "Endpoint", "Url", "RequestUrl", "BaseUrl", "Uri", "ServiceUrl"),
        ctx, extractor, n.attrs.Method || L, hostOr);
    }
    if (L in OFFICE) {
      const [app, pathAttr] = OFFICE[L];
      this.edge("uses_application", app, ctx, app, `${L} activity`, true, extractor, "medium");
      if (pathAttr) this.valueEdge("uses_file", prop(n, pathAttr), ctx, extractor, L, lower);
    }
    if (L in CODE_ACTIVITIES) {
      const [codeAttr, langAttr] = CODE_ACTIVITIES[L];
      const code = prop(n, codeAttr);
      const lang = langAttr ? n.attrs[langAttr] : null;
      const body = code ? (code.static || code.expr || code.raw) : "";
      this.edge("runs_code", L, ctx, L.toLowerCase(), `language=${lang || "default"}; ${Array.from(body).length} chars`, true, extractor, "high");
      this.scanText(body, ctx, extractor + ":code");
    }
    if (DB_ACTIVITIES.has(L)) this.database(n, ctx, extractor);
    if (MAIL_SEND.has(L)) {
      for (const attr of ["To", "Cc", "Bcc"]) {
        const v = prop(n, attr);
        if (v !== null && v.isStatic) {
          for (const dom of [...new Set(findall(EMAIL_DOMAIN_RE, v.static))].sort()) {
            this.edge("sends_email_to_domain", dom, ctx, dom.toLowerCase(), attr, true, extractor, "high");
          }
        }
      }
    }
    if (MAIL_SERVER.has(L)) this.valueEdge("uses_mail_server", firstProp(n, "Server", "Host"), ctx, extractor, L);
    if (typeof n.attrs.Configuration === "string" && n.attrs.Configuration.startsWith("H4sI")) {
      // ConnectorActivity keeps connector, object and operation in a gzip+base64 JSON blob.
      // Only these fields are read; cached lookup values and schemas can hold sample data.
      const cfg = decodeConnectorConfig(n.attrs.Configuration);
      if (cfg) {
        const inst = isObject(cfg.InstanceParameters) ? cfg.InstanceParameters : {};
        const connector = String(inst.ConnectorKey || n.attrs.ConnectorKey || "").trim();
        const object = String(cfg.ObjectName || "").trim();
        const operation = String(cfg.Operation || "").trim();
        if (connector || object || operation) {
          const value = [connector || "?", operation || "?", object || "?"].join(" ");
          const det = [cfg.HttpMethod && `method=${cfg.HttpMethod}`, cfg.Path && `path=${cfg.Path}`, cfg.LocalizedActivityName && `activity=${cfg.LocalizedActivityName}`].filter(Boolean).join("; ");
          this.edge("uses_connector_operation", value, ctx, value.toLowerCase(), det || null, true, extractor, "high");
        }
      }
    }
    this.typedConnectorOperation(n, ctx, extractor);
    if ("ConnectionId" in n.attrs || "ConnectorKey" in n.attrs) {
      const [conn, conf, how] = this.connectorOf(n);
      const det = ["ConnectionName", "ConnectionAccountName", "ConnectionId", "ObjectName", "Operation"]
        .filter((k) => n.attrs[k] && !n.attrs[k].startsWith("{")).map((k) => `${k}=${n.attrs[k]}`);
      if (how) det.push(how);
      this.edge("uses_connection", conn, ctx, conn.toLowerCase(), det.join("; ") || null, true, extractor, conf);
    }
    // generic attribute passes
    for (const [k, v] of Object.entries(n.attrs)) {
      if (SKIP_SCAN_ATTRS.has(k) || k.endsWith("AnnotationText") || !v) continue;
      if (SELECTOR_ATTRS.has(k)) {
        this.selector(v, ctx, extractor);
      } else if (k === "BrowserURL") {
        const c = classifyAttr(v);
        if (c !== null) this.valueEdge("targets_url", c, ctx, extractor, "BrowserURL", hostOr);
      }
      if (SECRET_ATTRS.has(k)) {
        const c = classifyAttr(v);
        if (c !== null && c.isStatic && c.static.trim()) {
          this.edge("hardcoded_secret", redacted(c.static), ctx, `${L}.${k}`.toLowerCase(), `literal value in ${L}.${k}`, true, extractor, "high");
        }
      }
      if (FILE_ATTRS.has(k) && !(L in OFFICE) && L !== "TargetApp") {
        const c = classifyAttr(v);
        if (c !== null && c.isStatic && FILE_LIKE_RE.test(c.static)) {
          this.edge("uses_file", c.static, ctx, c.static.toLowerCase(), `${L}.${k}`, true, extractor, "medium");
        }
      }
      if (SECRET_ATTRS.has(k)) continue; // a secret's value is never scanned for URLs or other facts
      if (v.includes("[") || v.includes("Config") || v.toLowerCase().includes("http")) this.scanText(v, ctx, extractor, `${L}.${k}`);
    }
    if (EXPR_NODES.has(L) && n.text.trim()) this.scanText(n.text, ctx, extractor);
  }

  folderOf(n) {
    const v = firstProp(n, "FolderPath", "OrchestratorFolderPath");
    if (v === null) return null;
    return "folder=" + (v.isStatic ? v.static : DYN);
  }

  targetApp(n, ctx, extractor) {
    const fp = prop(n, "FilePath");
    const bt = n.attrs.BrowserType;
    if (fp !== null) {
      this.valueEdge("uses_application", fp, ctx, extractor, "TargetApp.FilePath", normApp);
    } else if (bt && bt.toLowerCase() in BROWSER_EXE) {
      const exe = BROWSER_EXE[bt.toLowerCase()];
      this.edge("uses_application", exe, ctx, exe, "TargetApp.BrowserType", true, extractor, "high");
    }
    const url = prop(n, "Url");
    if (url !== null) this.valueEdge("targets_url", url, ctx, extractor, "TargetApp.Url", hostOr);
    const title = n.attrs.Title;
    if (title && !title.startsWith("[")) this.edge("window_title", title, ctx, title.toLowerCase(), "TargetApp.Title", true, extractor, "medium");
  }

  selector(raw, ctx, extractor) {
    const c = classifyAttr(raw);
    const text = c !== null && c.isStatic ? c.static : raw;
    const top = parseSelector(text || "");
    if (!top) return;
    const [tag, attrs] = top;
    const app = attrs.app;
    if (app && !app.includes("{{") && app.trim() !== "*") {
      this.edge("uses_application", app, ctx, normApp(app), `selector <${tag}>`, true, extractor + ":selector", "medium");
    }
    const url = attrs.url;
    if (url && url.trim() !== "" && url.trim() !== "*") {
      this.edge("targets_url", url, ctx, normHost(url.replaceAll("*", "x")) || url.toLowerCase(), `selector <${tag}>`,
        !url.includes("{{"), extractor + ":selector", "medium");
    }
    if (["sap", "java", "uia", "wnd", "html", "webctrl", "ctrl", "citrix", "rdp"].includes(tag)) {
      this.edge("ui_technology", tag, ctx, tag, null, true, extractor + ":selector", "medium");
    }
  }

  database(n, ctx, extractor) {
    const prov = n.attrs.ProviderName;
    const cs = prop(n, "ConnectionString");
    if (cs === null && !prov) return;
    if (cs !== null && cs.isStatic) {
      const parts = {};
      for (const kv of cs.static.split(";")) {
        const i = kv.indexOf("=");
        if (i >= 0) parts[kv.slice(0, i).trim().toLowerCase()] = kv.slice(i + 1).trim();
      }
      const val = dbTarget(cs.static) || "?";
      this.edge("uses_database", val, ctx, val.toLowerCase(), prov, true, extractor, "high");
      for (const key of ["password", "pwd"]) {
        if (parts[key]) {
          this.edge("hardcoded_secret", redacted(parts[key]), ctx, "connectionstring.password", "password in literal connection string", true, extractor, "high");
        }
      }
    } else {
      this.valueEdge("uses_database", cs, ctx, extractor, prov ?? null);
    }
  }

  scanText(text, ctx, extractor, attr = null) {
    if (!text) return;
    for (let u of findall(URL_RE, text)) {
      u = u.replace(/[).,;'"]+$/, "");
      const ul = u.toLowerCase();
      if (["http://schemas.", "https://schemas.", "http://www.w3.org", "http://schemas.microsoft.com", "https://docs.uipath.com"].some((p) => ul.startsWith(p))) continue;
      this.edge("targets_url", u, ctx, normHost(u) || ul, attr ? `literal in ${attr}` : "literal", true, extractor + ":literal", "medium");
    }
    for (const k of findall(CONFIG_REF, text)) this.edge("uses_config_key", k, ctx, k.toLowerCase(), attr, false, extractor, "high");
    for (const [rx, label] of SECRET_IN_EXPR) {
      for (const m of text.matchAll(rx)) {
        const val = m[1];
        if (val.startsWith("{") || val.startsWith("[") || ["password", "pwd"].includes(val.toLowerCase())) continue;
        this.edge("hardcoded_secret", redacted(val), ctx, label.toLowerCase(), label, true, extractor, "medium");
      }
    }
  }

  cs(rel, data) {
    const text = new TextDecoder("utf-8").decode(data);
    const lines = splitlines(text);
    lines.forEach((ln, idx) => {
      const i = idx + 1;
      const ctx = { file: rel, line: i, activity: null, activity_type: "coded" };
      for (const [rx, kind, detail = "coded workflow"] of CS_PATTERNS) {
        for (const m of ln.matchAll(rx)) {
          if (kind.startsWith("uses_application:")) {
            const app = kind.split(":")[1];
            this.edge("uses_application", app, ctx, app, "coded workflow call", true, "cs", "medium");
            continue;
          }
          const value = m[1];
          const norm = kind === "targets_url" ? normHost(value) : value.toLowerCase();
          this.edge(kind, value, ctx, norm, detail, true, "cs", "medium");
        }
      }
      for (const m of ln.matchAll(CS_INVOKE)) this.invocations.push([this.pkg, this.ver, rel, i, null, "invoke_workflow", m[1], null, 1, "cs"]);
      for (const m of ln.matchAll(CS_DESCRIPTOR)) {
        const d = `${m[1]}.${m[2]}`;
        this.edge("uses_or_descriptor", d, ctx, d.toLowerCase(), "Object Repository descriptor", true, "cs", "medium");
      }
      this.scanText(ln, ctx, "cs");
    });
    this.workflows.push([this.pkg, this.ver, rel, "cs", lines.length, null, null, sha256(data)]);
  }

  objectRepository(files) {
    const names = new Map();
    for (const [rel, data] of files) {
      if (rel.endsWith("/.metadata")) {
        try {
          const meta = jsonLoads(data);
          names.set(rel.slice(0, -"/.metadata".length), [meta.Name, meta.Type]);
        } catch { /* unreadable metadata */ }
      }
    }
    for (const [rel, data] of files) {
      if (!rel.endsWith("/.content") || !rel.includes("/.data/")) continue;
      const owner = rel.split("/.data/")[0];
      const chain = [];
      let cur = owner;
      while (cur.includes("/")) {
        const nm = names.get(cur);
        if (nm && nm[0] && nm[1] !== "Library" && nm[1] !== "AppVersion") chain.push(nm[0]);
        cur = cur.slice(0, cur.lastIndexOf("/"));
      }
      const label = chain.length ? "OR: " + chain.reverse().join(" / ") : "OR";
      let root;
      try {
        root = parseXml(data);
      } catch {
        continue;
      }
      this.walk(root, rel, "object_repository", label);
    }
  }

  /** Last resort for packages without sources: UTF-16 strings from the compiled
   * assembly. Low confidence by design: a string in a DLL is not proof of use. */
  dllStrings(rel, data, projectName = null) {
    const ctx = { file: rel, line: null, activity: null, activity_type: "compiled" };
    const latin = data.toString("latin1");
    const found = new Set();
    for (const m of latin.matchAll(/(?:[\x20-\x7e]\x00){4,}/g)) {
      let s = "";
      for (let i = 0; i < m[0].length; i += 2) s += m[0][i];
      found.add(s);
    }
    const strings = [...found].sort();
    const ns = (projectName || "").replace(/[^A-Za-z0-9_]/g, "_") + ".";
    const wfRe = new RegExp(`^[A-Za-z_][${W}.]*$`, "u");
    for (const s of strings) {
      for (const u of findall(URL_RE, s)) {
        if (u.includes("schemas.") || u.includes("w3.org")) continue;
        this.edge("targets_url", u, ctx, normHost(u) || u.toLowerCase(), "string in compiled assembly", true, "dll_strings", "low");
      }
      if (s.includes("app=") && s.includes("<")) {
        const top = parseSelector(s);
        if (top && top[1].app) {
          this.edge("uses_application", top[1].app, ctx, normApp(top[1].app), "selector string in compiled assembly", true, "dll_strings", "low");
        }
      }
      if (/^\/[A-Za-z0-9_-]+(\/[A-Za-z0-9_\-{}.]+)+$/.test(s)) {
        this.edge("calls_api", s, ctx, s.toLowerCase(), "relative path string in compiled assembly", true, "dll_strings", "low");
      }
      if (projectName && s.startsWith(ns) && wfRe.test(s)) {
        const wf = s.slice(ns.length).replaceAll(".", "/") + " (compiled)";
        if (!this.workflows.some((w) => w[2] === wf)) this.workflows.push([this.pkg, this.ver, wf, "compiled", null, null, null, null]);
      }
    }
    // Exact matches against Orchestrator resource names known from the crawl.
    for (const [kind, table] of [["reads_asset", "orch_asset"], ["uses_queue", "orch_queue"], ["uses_bucket", "orch_bucket"], ["invokes_process", "process"]]) {
      for (const [name] of this.db.rows(`SELECT DISTINCT name FROM ${table} WHERE length(name) >= 4`)) {
        if (found.has(name) && ![this.pkg.toLowerCase(), (projectName || "").toLowerCase()].includes(name.toLowerCase())) {
          this.edge(kind, name, ctx, name.toLowerCase(), "name of an Orchestrator object found as a string in the compiled assembly (not proof of use)",
            true, "dll_strings_match", "low");
        }
      }
    }
  }

  /** Trace dynamic values that are a bare identifier (in_QueueName, QueueName) through
   * single assignments in the same file and through the arguments each caller passes,
   * up to three hops. Static and Config-backed results become new edges (medium
   * confidence); a value read from an asset is annotated on the dynamic edge. */
  resolveArguments(filesLower) {
    const callers = new Map();
    for (const [caller, target, key, val, cctx] of this.argBindings) {
      const dest = resolveWorkflowPath(target, filesLower, caller);
      if (dest) {
        const k = dest + "\u0000" + key.toLowerCase();
        if (!callers.has(k)) callers.set(k, []);
        callers.get(k).push([caller, val, cctx]);
      }
    }
    const identOf = (text) => {
      const t = (text || "").trim().replace(/\.ToString(\(\))?$/, "");
      return IDENT_RE.test(t) ? t : null;
    };
    // beforeLine: only assignments earlier in the file than the read count (a later Assign cannot supply it).
    const trace = (ident, file, depth, hint, beforeLine) => {
      let out = [];
      if (depth > 3) return out;
      for (const src of this.varSources.get(file + "\u0000" + ident.toLowerCase()) || []) {
        const later = beforeLine !== null && beforeLine !== undefined && src[2] !== null && src[2] !== undefined && src[2] >= beforeLine;
        const res = outcome(src[0], src[1], file, depth, hint + ` <- ${ident} assigned at ${file}:${S(src[2])}`, src[2]);
        // An assignment later in the file may still run first (loops, flowcharts): keep it as a hint only.
        out = out.concat(later ? res.map(([k, v, h]) => [k === "value" ? "later" : k, v, h]) : res);
      }
      for (const [caller, val, cctx] of callers.get(file + "\u0000" + ident.toLowerCase()) || []) {
        out = out.concat(outcome("val", val, caller, depth, hint + ` <- argument ${ident} from ${caller}:${S(cctx.line)}`, cctx.line));
      }
      return out;
    };
    const outcome = (kind, src, file, depth, hint, atLine) => {
      if (kind === "asset") return [["asset", src, hint]];
      const val = src;
      if (val.isStatic) return [["value", val.static, hint]];
      let res = [];
      const whole = wholeConfigKey(val.expr);
      for (const k of whole ? [whole] : []) {
        const hit = this.config.get(k.toLowerCase());
        if (hit && hit[0] && !hit[2]) {
          if (hit[3]) res.push(["asset", hit[0], hint + ` = Config '${k}' (Assets sheet)`]);
          else res.push(["value", hit[0], hint + ` = Config '${k}' (${hit[1]})`]);
        }
      }
      if (!res.length && !whole) {
        const keys = findall(CONFIG_REF, val.expr);
        for (const k of keys) {
          const hit = this.config.get(k.toLowerCase());
          if (hit && hit[0] && !hit[2] && !hit[3]) res.push(["partial", `Config '${k}' (= '${cut(hit[0], 200)}')`, hint]);
        }
      }
      if (!res.length) {
        const nxt = identOf(val.expr);
        if (nxt) res = trace(nxt, file, depth + 1, hint, atLine);
      }
      return res;
    };
    const snapshot = this.edges.slice();
    snapshot.forEach((e, i) => {
      if (e[4] !== DYN) return;
      const ident = identOf(e[3]);
      if (!ident) return;
      const ctx = { file: e[7], line: e[8], activity: e[9], activity_type: e[10] };
      const notes = [];
      const folderPart = [(/(?:^|; )(mode=(?:add|get))/.exec(e[5] || "") || [])[1], (/(?:^|; )(folder=[^;]+)/.exec(e[5] || "") || [])[1]].filter(Boolean).join("; ");
      const results = trace(ident, e[7], 1, "traced", e[8]);
      // Several different values assigned earlier in the file: which one reaches the read is not proven.
      const assigned = new Set(results.filter((r) => r[0] === "value" && / assigned at /.test(r[2].split(" <- ")[1] || "")).map((r) => r[1]));
      for (const [kind, value, hint] of results) {
        const conf = assigned.size > 1 && assigned.has(value) ? "low" : "medium";
        const det = cut(hint, 900) + (folderPart ? "; " + folderPart : "") + (conf === "low" ? "; one of several earlier assignments" : "");
        if (kind === "value") this.edge(e[2], value, ctx, value.toLowerCase(), det, false, e[11] + "+trace", conf);
        else if (kind === "partial") notes.push(`built at runtime from ${value} and other values (${hint})`);
        else if (kind === "later") notes.push(`possible value '${cut(value, 200)}' from an assignment later in the file (${hint}); execution order not proven`);
        else notes.push(`value read at runtime from asset '${value}' (${hint})`);
      }
      if (notes.length) this.edges[i] = [...e.slice(0, 5), cut(notes.join("; "), 1000), ...e.slice(6)];
    });
  }

  flush() {
    for (const [act, n] of this.activityUse) this.db.run("INSERT INTO activity_use VALUES (?,?,?,?)", this.pkg, this.ver, act, n);
    for (const e of this.edges) this.db.run("INSERT INTO edge VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", ...e);
    for (const i of this.invocations) this.db.run("INSERT INTO invocation VALUES (?,?,?,?,?,?,?,?,?,?)", ...i);
    for (const w of this.workflows) this.db.run("INSERT INTO workflow VALUES (?,?,?,?,?,?,?,?)", ...w);
  }
}

const CS_PATTERNS = [
  [/\bGetAsset\s*\(\s*"([^"]+)"/g, "reads_asset"],
  [/\bGetRobotAsset\s*\(\s*"([^"]+)"/g, "reads_asset"],
  [/\bSetAsset\s*\(\s*"([^"]+)"/g, "writes_asset"],
  [/\bGet(?:Robot)?Credential\s*\(\s*"([^"]+)"/g, "reads_credential"],
  [/\bSetCredential\s*\(\s*"([^"]+)"/g, "writes_credential"],
  [/\b(?:AddQueueItem|AddTransactionItem|BulkAddQueueItems|AddQueueItemAndGetReference)\s*\(\s*"([^"]+)"/g, "uses_queue", "mode=add; coded workflow"],
  [/\b(?:GetTransactionItem|GetQueueItems?|WaitQueueItem)\s*\(\s*"([^"]+)"/g, "uses_queue", "mode=get; coded workflow"],
  [/\b(?:AddTestDataQueueItem|BulkAddTestDataQueue)\s*\(\s*"([^"]+)"/g, "uses_test_data_queue", "mode=add; coded workflow"],
  [/\b(?:GetTestDataQueueItems?)\s*\(\s*"([^"]+)"/g, "uses_test_data_queue", "mode=get; coded workflow"],
  [/\b(?:RunJob|StartJob|InvokeProcess)\s*\(\s*"([^"]+)"/g, "invokes_process"],
  [/\b(?:UploadStorageFile|DownloadStorageFile|ReadStorageText|WriteStorageText|ListStorageFiles)\s*\(\s*"([^"]+)"/g, "uses_bucket"],
  [/\bOpen(?:Browser)?\s*\(\s*"(https?:\/\/[^"]+)"/g, "targets_url"],
  [/\b(?:ExcelUse|UseExcelFile|ExcelOpen)\s*\(/g, "uses_application:excel.exe"],
];
const CS_INVOKE = /\b(?:RunWorkflow|InvokeWorkflow)\s*\(\s*"([^"]+)"/g;
const CS_DESCRIPTOR = new RegExp(`\\bDescriptors\\.([A-Za-z_][${W}]*)\\.([A-Za-z_][${W}]*)`, "gu");

// ------------------------------------------------------------ Config.xlsx reader

/** Minimal .xlsx reader: Map sheet -> rows of text cells. */
function readXlsx(data) {
  const out = new Map();
  const z = new Zip(data);
  const names = new Set(z.names());
  const shared = [];
  if (names.has("xl/sharedStrings.xml")) {
    const root = parseXml(z.read("xl/sharedStrings.xml"));
    for (const si of root.children) {
      if (si.local === "si") shared.push([...iterNodes(si)].filter((t) => t.local === "t").map((t) => t.text).join(""));
    }
  }
  const rels = {};
  if (names.has("xl/_rels/workbook.xml.rels")) {
    for (const r of iterNodes(parseXml(z.read("xl/_rels/workbook.xml.rels")))) {
      if (r.local === "Relationship") rels[r.attrs.Id] = r.attrs.Target ?? "";
    }
  }
  const wb = parseXml(z.read("xl/workbook.xml"));
  for (const s of iterNodes(wb)) {
    if (s.local !== "sheet") continue;
    const target = rels[s.attrs.id] ?? "";
    const p = target.startsWith("/") ? target.replace(/^\/+/, "") : normpath("xl/" + target);
    if (!names.has(p)) continue;
    const rows = [];
    let cellCount = 0;
    for (const row of iterNodes(parseXml(z.read(p), { maxNodes: MAX_SHEET_CELLS * 4 }))) {
      if (row.local !== "row") continue;
      const cells = new Map();
      for (const c of row.children) {
        if (c.local !== "c") continue;
        const ref = c.attrs.r ?? "";
        let col = 0;
        for (const ch of /^[A-Z]*/.exec(ref)[0]) col = col * 26 + (ch.charCodeAt(0) - 64);
        if (col > MAX_SHEET_COLUMNS) continue;
        if (++cellCount > MAX_SHEET_CELLS) throw new Error(`size limit: more than ${MAX_SHEET_CELLS} cells in ${p}`);
        const t = c.attrs.t;
        const vNode = c.children.find((x) => x.local === "v");
        let v = vNode ? vNode.text : "";
        if (t === "s" && /^\d+$/.test(v.trim()) && parseInt(v, 10) < shared.length) v = shared[parseInt(v, 10)];
        else if (t === "inlineStr") v = [...iterNodes(c)].filter((x) => x.local === "t").map((x) => x.text).join("");
        cells.set(Math.max(col - 1, 0), v);
      }
      if (cells.size) {
        const max = Math.max(...cells.keys());
        rows.push(Array.from({ length: max + 1 }, (_, i) => cells.get(i) ?? ""));
      }
    }
    out.set(s.attrs.name ?? p, rows);
  }
  return out;
}

function loadConfig(db, pkg, ver, rel, data, configValues) {
  let sheets;
  try {
    sheets = readXlsx(data);
  } catch (e) {
    coverage(db, pkg, ver, "config:" + rel, "parse_error", String(e.message));
    return [[], []];
  }
  const assetRows = [];
  const secretRows = [];
  for (const [sheet, rows] of sheets) {
    if (!rows.length) continue;
    const header = rows[0].map((h) => h.trim().toLowerCase());
    if (!header.includes("name")) continue;
    const ni = header.indexOf("name");
    const vh = ["value", "asset", "asset name"].find((h) => header.includes(h));
    const vi = vh !== undefined ? header.indexOf(vh) : null;
    const fh = ["folder", "assetfolder", "orchestratorassetfolder", "asset folder"].find((h) => header.includes(h));
    const fi = fh !== undefined ? header.indexOf(fh) : null;
    const isAssetSheet = sheet.trim().toLowerCase() === "assets" || (vi !== null && header[vi].startsWith("asset"));
    for (const r of rows.slice(1)) {
      const name = (ni < r.length ? r[ni] : "").trim();
      if (!name) continue;
      const value = (vi !== null && vi < r.length ? r[vi] : "").trim();
      const folder = (fi !== null && fi < r.length ? r[fi] : "").trim() || null;
      const secret = !isAssetSheet && isSecretName(name) && !!value;
      const stored = secret ? redacted(value) : scrub(value);
      db.run("INSERT INTO config_key VALUES (?,?,?,?,?,?,?,?)", pkg, ver, rel, sheet, name, stored, folder, secret ? 1 : 0);
      CRED_SEGMENT.lastIndex = 0;
      if (secret || (value && new RegExp(CRED_SEGMENT.source, "i").test(value))) secretRows.push([sheet, name, Array.from(value).length]);
      configValues.set(name.toLowerCase(), [secret ? null : value, `${sheet} sheet`, secret, isAssetSheet]);
      if (isAssetSheet && value) assetRows.push([name, value, folder, sheet]);
    }
  }
  return [assetRows, secretRows];
}

// ------------------------------------------------------------------- package input

function readNuspec(z) {
  for (const e of z.entries) {
    if (e.name.endsWith(".nuspec") && !e.name.includes("/")) {
      const root = parseXml(z.read(e));
      const vals = {};
      for (const x of iterNodes(root)) if (["id", "version", "description"].includes(x.local)) vals[x.local] = x.text.trim();
      return [vals.id ?? null, vals.version ?? null];
    }
  }
  return [null, null];
}

/** content/ for Windows/cross-platform packages, lib/net45/ for legacy. */
function projectRootInZip(names) {
  let cands = names.filter((n) => /(^|\/)project\.json$/i.test(n)).map((n) => n.slice(0, -"project.json".length));
  for (const pref of ["content/", "lib/net45/"]) if (cands.includes(pref)) return pref;
  cands = cands.filter((c) => (c.match(/\//g) || []).length <= 3);
  return cands.length ? [...cands].sort((a, b) => a.length - b.length)[0] : null;
}

function safeRel(p) {
  let r = unquote(p).replaceAll("\\", "/");
  r = normpath(r);
  if (r.startsWith("../") || r.startsWith("/") || r === ".." || /^[A-Za-z]:/.test(r)) return null;
  return r;
}

const SKIP_DIRS_IN_PROJECT = new Set([".local", ".git", ".tmh", "node_modules", ".screenshots"]);

/** Project tree as Map(rel -> Buffer), plus metadata. */
function openPackage(p) {
  if (fs.statSync(p).isDirectory()) {
    const files = new Map();
    const skipped = [];
    let total = 0;
    const realRoot = fs.realpathSync(p);
    const inside = (full) => {
      // Never follow a link out of the project: a hostile repo could point at ~/.ssh or /etc.
      try {
        const r = fs.realpathSync(full);
        return r === realRoot || r.startsWith(realRoot + path.sep);
      } catch {
        return false;
      }
    };
    const walk = (dir) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const subdirs = [];
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isSymbolicLink() && !inside(full)) continue;
        let st;
        try { st = fs.statSync(full); } catch { continue; } // broken symlink
        if (st.isDirectory()) {
          if (ent.isSymbolicLink()) continue; // like os.walk(followlinks=False)
          // a sub-folder with its own project.json is a separate project, indexed on its own
          if (SKIP_DIRS_IN_PROJECT.has(ent.name) || hasProjectJson(full) || isExcluded(full)) continue;
          subdirs.push(full);
        } else if (st.isFile()) {
          const rel = path.relative(p, full).split(path.sep).join("/");
          if (st.size > MAX_FILE_BYTES) { skipped.push(rel); continue; }
          total += st.size;
          if (total > MAX_PACKAGE_BYTES) throw new Error(`size limit: project files exceed ${MAX_PACKAGE_BYTES} bytes`);
          files.set(rel, fs.readFileSync(full));
        }
      }
      for (const d of subdirs) walk(d);
    };
    walk(p);
    return [files, { layout: "source", dlls: new Map(), skipped }];
  }
  // The archive is checked for size before it is read into memory, and hashed from that one read.
  const size = fs.statSync(p).size;
  if (size > MAX_PACKAGE_BYTES) throw new Error(`size limit: package file is ${size} bytes, more than ${MAX_PACKAGE_BYTES}`);
  const buf = fs.readFileSync(p);
  const z = new Zip(buf);
  const names = z.names();
  const root = projectRootInZip(names);
  // No project.json (Maestro, Flow, agent packages): still read content/ for bindings and metadata.
  const readRoot = root ?? (names.some((n) => n.startsWith("content/")) ? "content/" : "");
  const files = new Map();
  const dlls = new Map();
  const skipped = [];
  for (const e of z.entries) {
    const n = e.name;
    if (e.isDir) continue;
    if (e.usize > MAX_FILE_BYTES) { skipped.push(n); continue; }
    if (n.toLowerCase().endsWith(".dll") && n.startsWith("lib/")) {
      dlls.set(n, z.read(e));
      continue;
    }
    if (!n.startsWith(readRoot)) continue;
    const rel = safeRel(n.slice(readRoot.length));
    if (rel) files.set(rel, z.read(e));
  }
  const layout = root === null ? "unknown" : ({ "content/": "modern", "lib/net45/": "legacy" }[root] || "other");
  const [pid, pver] = readNuspec(z);
  return [files, { layout, dlls, nuspec_id: pid, nuspec_version: pver, skipped, digest: sha256(buf) }];
}

// A path component Windows cannot create, or creates under another name: reserved device names, trailing dots or
// spaces, and characters it forbids. Such a file is left out of the copy everywhere, so the tree is the same on every
// machine. So is a file whose name differs only by case from another file or folder.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
const WINDOWS_BAD_CHARS = /[<>:"|?*\x00-\x1F\\]/;
function portableComponent(c) {
  return c !== "" && Buffer.byteLength(c, "utf8") <= 255 && c !== "." && c !== ".." && !WINDOWS_RESERVED.test(c) && !/[. ]$/.test(c) && !WINDOWS_BAD_CHARS.test(c);
}

/** Once per extract: a swap stopped between its two renames leaves the old copy at TREE.old-PID and nothing at
 * TREE, so it is put back; staging folders a stopped run left (TREE.partial-PID) are removed. Only folders with
 * exactly those names, next to a tree name this tool makes, are touched. */
// INDEX_DIR/marks/TREE: which package bytes a copy was made from, and what it holds (paths and file hashes). Kept outside the copy,
// so it never collides with a project file. A cache hit needs it to match, so a copy from a read that was rolled back,
// or one someone changed, is rebuilt.
const MARKS = "marks";
/** { list, tree }: a hash of the paths and sizes (cheap, from stat), and a hash of every file's contents, so an
 * edit that keeps size and modification time is still seen. `expectList` stops early, before reading any contents,
 * when the paths or sizes already differ; a file larger than any copied one is never read. */
function treeSummary(dir, expectList = null) {
  const files = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else if (e.isFile()) files.push([r, fs.statSync(path.join(d, e.name)).size]);
      else files.push([r, -1]); // a link or other entry: never part of a copy
    }
  };
  walk(dir, "");
  files.sort((x, y) => cmpStr(x[0], y[0]));
  const list = sha256(Buffer.from(files.map(([r, n]) => `${r}\u0000${n}`).join("\n")));
  if ((expectList !== null && list !== expectList) || files.some(([, n]) => n < 0 || n > MAX_FILE_BYTES)) return { list, tree: null };
  const h = crypto.createHash("sha256");
  for (const [r] of files) h.update(`${r}\u0000`).update(crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, ...r.split("/")))).digest());
  return { list, tree: h.digest("hex") };
}
const TREE_LEFTOVER = /^(.+_[0-9a-f]{10})\.(old|partial)-(\d+)$/;
function recoverTrees(srcDir) {
  let ents = [];
  try { ents = fs.readdirSync(srcDir, { withFileTypes: true }); } catch { return; }
  const left = ents.filter((e) => e.isDirectory() && TREE_LEFTOVER.test(e.name)).map((e) => e.name).sort(cmpStr);
  for (const n of left) {
    const [, base, kind] = TREE_LEFTOVER.exec(n);
    const dest = path.join(srcDir, base);
    if (kind === "old" && !fs.existsSync(dest)) fs.renameSync(path.join(srcDir, n), dest);
    else removeEntry(path.join(srcDir, n));
  }
}

/** Copy a package's files into src/: written to a staging folder first, and swapped in only once complete, so a
 * failure part way leaves the previous copy whole. Returns the files left out (images, names Windows cannot hold,
 * names that differ only by case). */
function writeTree(indexDir, pkg, ver, files, digest) {
  const dest = path.join(indexSubdir(indexDir, "src"), srcDirName(pkg, ver));
  const marks = indexSubdir(indexDir, MARKS);
  const mark = path.join(marks, path.basename(dest));
  const mst = fs.lstatSync(mark, { throwIfNoEntry: false });
  if (mst && !mst.isFile()) throw new Exit(`${mark} is not a file this tool wrote; move it and retry.`); // before anything is staged
  const stage = `${dest}.partial-${process.pid}`;
  removeEntry(stage);
  const left = [];
  const fileKeys = new Set(); // lower-case paths of files written
  const dirKeys = new Map(); // and of the folders that hold them, with their spelling: a file and a folder may not share a name
  try {
    for (const [rel, data] of [...files].sort((x, y) => cmpStr(x[0], y[0]))) {
      if (/\.(png|jpg|jpeg|bmp|gif)$/i.test(rel)) continue;
      const parts = rel.split("/");
      if (parts.length > MAX_TREE_DEPTH || rel.length > 1024) { left.push(rel); continue; } // bounds the checks below
      const low = parts.map((c) => c.toLowerCase());
      const key = low.join("/");
      const dirs = [];
      for (let i = 1, acc = low[0]; i < low.length; acc += "/" + low[i], i++) dirs.push([acc, parts.slice(0, i).join("/")]);
      // A folder keeps the spelling it was first written with: Docs/a and docs/b are one folder on Windows, two elsewhere.
      if (!parts.every(portableComponent) || fileKeys.has(key) || dirKeys.has(key) ||
          dirs.some(([k, spelt]) => fileKeys.has(k) || (dirKeys.has(k) && dirKeys.get(k) !== spelt))) {
        left.push(rel);
        continue;
      }
      fileKeys.add(key);
      for (const [k, spelt] of dirs) if (!dirKeys.has(k)) dirKeys.set(k, spelt);
      const full = path.join(stage, ...parts);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, data);
    }
    fs.mkdirSync(stage, { recursive: true });
  } catch (e) {
    removeEntry(stage);
    throw e;
  }
  // Swap: the old copy is moved aside first and put back if the new one cannot be moved in.
  const old = `${dest}.old-${process.pid}`;
  removeEntry(old);
  removeEntry(mark); // removed first: a stop before the new mark is written leaves no mark, so the copy is rebuilt
  const hadOld = fs.existsSync(dest);
  if (hadOld) fs.renameSync(dest, old);
  try {
    fs.renameSync(stage, dest);
  } catch (e) {
    if (hadOld) fs.renameSync(old, dest);
    removeEntry(stage);
    throw e;
  }
  try {
    fs.writeFileSync(mark, JSON.stringify({ digest, ...treeSummary(dest) }), { flag: "wx" });
  } catch (e) { // the new copy has no mark: put the previous copy back (its own mark was removed, so it is rebuilt later)
    removeEntry(dest);
    if (hadOld) fs.renameSync(old, dest);
    throw e;
  }
  removeEntry(old);
  return left;
}

/** The Orchestrator names that strings in compiled assemblies are matched against. */
function dllMatchBasis(db) {
  const h = crypto.createHash("sha256");
  for (const table of ["orch_asset", "orch_queue", "orch_bucket", "process"]) {
    for (const [name] of db.rows(`SELECT DISTINCT name FROM ${table} WHERE length(name) >= 4 ORDER BY name`)) h.update(`${table}\u0000${name}\u0000`);
  }
  return h.digest("hex");
}

function deletePackageRows(db, pkg, ver) {
  for (const t of ["edge", "invocation", "workflow", "dependency", "entry_point", "config_key", "binding", "analyzer_run", "analyzer_finding", "finding", "activity_use", "document", "dll_match_basis"]) {
    db.run(`DELETE FROM ${t} WHERE package_id=? AND version=?`, pkg, ver);
  }
  db.run("DELETE FROM coverage WHERE package_id=? AND version=? AND stage LIKE 'config:%'", pkg, ver);
}

/** Studio resolves WorkflowFileName against the project root (in real projects, every invoke from a
 * sub-folder does). A path that leaves the project is unresolved, never guessed. */
/** The same origin (folder or file) indexed earlier under another name or version: drop those rows. */
function forgetOtherIdentities(db, indexDir, p, origin, pkg, ver) {
  for (const [oid, over] of db.rows("SELECT package_id, version FROM package WHERE file_path=? AND origin=? AND NOT (package_id=? AND version=?)", p, origin, pkg, ver)) {
    deletePackageRows(db, oid, over);
    db.run("DELETE FROM package WHERE package_id=? AND version=?", oid, over);
    db.run("DELETE FROM coverage WHERE package_id=? AND version=?", oid, over);
    removeEntry(path.join(indexDir, "src", srcDirName(oid, over)));
  }
}

function resolveWorkflowPath(target, filesLower) {
  const r = normpath(target.replaceAll("\\", "/").trim().replace(/^\/+/, ""));
  if (r === "." || r === ".." || r.startsWith("../")) return null;
  return filesLower.get(r.toLowerCase()) ?? null;
}

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sortedKeys = (m) => [...m.keys()].sort(cmpStr);

/** Python str() of a JSON scalar. */
function pyScalar(v) {
  if (typeof v === "boolean") return v ? "True" : "False";
  return String(v);
}

const BINDING_KINDS = { asset: "reads_asset", queue: "uses_queue", process: "invokes_process", bucket: "uses_bucket",
  connection: "uses_connection", eventtrigger: "uses_connection", app: "uses_app", index: "uses_context_index" };

function decodeConnectorConfig(b64) {
  try {
    const raw = zlib.gunzipSync(Buffer.from(b64, "base64"), { maxOutputLength: 8 * 1024 * 1024 });
    const j = JSON.parse(raw.toString("utf8"));
    return isObject(j) ? j : null;
  } catch {
    return null;
  }
}

// ---------- documents shipped with automations

const DOC_EXT = /\.(pdf|docx|doc|pptx|vsdx|md|markdown|txt|rtf)$/i;
const TEMPLATE_DOCS = [/^REFramework documentation/i, /^Document Understanding Process - User Guide/i];

function documentKind(rel, text) {
  const name = posixBasename(rel).toLowerCase();
  const hay = (name + " " + (text || "").slice(0, 3000)).toLowerCase();
  if (/^(agents|claude)\.md$/.test(name) || /\.claude\/rules\//i.test(rel)) return "agent_context";
  if (/^readme/.test(name)) return "readme";
  if (/\bpdd\b|process (definition|design) document|pdd[._ -]/.test(hay)) return "pdd";
  if (/\bsdd\b|solution design|technical documentation|design document|sdd[._ -]/.test(hay)) return "sdd";
  if (/deployment guide|runbook|user guide|operations guide|installation/.test(hay)) return "runbook";
  return "other";
}

/** Plain text of a .docx (paragraphs from word/document.xml), or null. */
function docxText(buf) {
  try {
    const z = new Zip(buf);
    const root = parseXml(z.read("word/document.xml"), { maxNodes: 2 * 1000 * 1000 });
    const paras = [];
    for (const n of iterNodes(root)) {
      if (n.local !== "p") continue;
      const t = [...iterNodes(n)].filter((x) => x.local === "t").map((x) => x.text).join("");
      if (t.trim()) paras.push(t.trim());
    }
    return paras.join("\n");
  } catch {
    return null;
  }
}

/** Catalogue the documents a package or project ships: kind, template or not, and text where it can be read. */
function catalogDocuments(db, pkg, ver, files) {
  let n = 0;
  for (const rel of [...files.keys()].sort()) {
    const lower = rel.toLowerCase();
    if (!DOC_EXT.test(lower) || lower.startsWith(".local/") || lower.startsWith(".tmh/")) continue;
    const name = posixBasename(rel);
    const inDocs = /(^|\/)(documentation|docs)\//i.test(rel);
    const notable = /^(readme|agents\.md|claude\.md)/i.test(name) || /\.claude\/rules\/.+\.md$/i.test(rel) ||
      /(pdd|sdd|process (definition|design)|solution design)/i.test(name);
    if (!inDocs && !notable) continue;
    const data = files.get(rel);
    const format = lower.split(".").pop();
    let text = null;
    if (["md", "markdown", "txt"].includes(format)) text = new TextDecoder("utf-8").decode(data).replace(/^\uFEFF/, "");
    else if (format === "docx") text = docxText(data);
    const template = TEMPLATE_DOCS.some((re) => re.test(name)) ? 1 : 0;
    const title = (text && text.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean)) || name;
    db.run("INSERT INTO document VALUES (?,?,?,?,?,?,?,?,?,?)", pkg, ver, rel, template ? "template" : documentKind(rel, text), format,
      data.length, sha256(data), template, cut(title, 200), text === null ? null : cut(text, 200 * 1000));
    n++;
  }
  return n;
}

/** Resources a package declares in bindings_v2.json: assets, queues, processes it calls, connections. */
function readBindings(db, ex, pkg, ver, files) {
  for (const bname of ["bindings_v2.json", "bindings.json", ".local/content/bindings_v2.json"]) {
    const b = files.get(bname);
    if (!b) continue;
    let doc;
    try {
      doc = jsonLoads(b);
    } catch {
      continue;
    }
    if (!isObject(doc)) throw new TypeError(`${bname} is not an object`);
    let n = 0;
    for (const r of doc.resources || []) {
      if (!isObject(r)) continue;
      const res = String(r.resource || "").toLowerCase();
      const val = isObject(r.value) ? r.value : {};
      const meta = isObject(r.metadata) ? r.metadata : {};
      const dv = (k) => (isObject(val[k]) ? val[k].defaultValue ?? null : null);
      const name = dv("name") || meta.Connector || r.key || null;
      const folder = dv("folderPath");
      db.run("INSERT INTO binding VALUES (?,?,?,?,?,?,?,?)", pkg, ver, res, name, folder, r.key ?? null, r.workflowRelativePath ?? null, cut(pyDumps(redactSecretKeys(meta)), 2000));
      if (res in BINDING_KINDS && name) {
        const ctx = { file: bname, line: null, activity: meta.ActivityName ?? null, activity_type: "binding" };
        ex.edge(BINDING_KINDS[res], name, ctx, String(name).toLowerCase(), folder ? `folder=${folder}` : null, true, "package_bindings", "high");
        n++;
      }
    }
    return n;
  }
  return 0;
}

/** Workflow source files of a package: .xaml and .cs, without Studio's generated .local/ and .tmh/ copies. */
function sourceFiles(files) {
  return [...files.keys()].filter((r) => /\.(xaml|cs)$/i.test(r) && !r.startsWith(".local/") && !r.startsWith(".tmh/") && !r.includes("/.local/"));
}

function extractOne(db, indexDir, p, kind = "process", origin = "download", force = false, label = null, solution = null) {
  const [files, info] = openPackage(p);
  const isDir = fs.statSync(p).isDirectory();
  const pjKey = [...files.keys()].find((k) => k.toLowerCase() === "project.json");
  const pjRaw = pjKey === undefined ? undefined : files.get(pjKey);
  if (pjRaw === undefined) {
    const pid = info.nuspec_id || path.basename(p);
    let ver = info.nuspec_version || "unknown";
    if (isDir) ver = label || "source";
    deletePackageRows(db, pid, ver);
    forgetOtherIdentities(db, indexDir, p, origin, pid, ver);
    removeEntry(path.join(indexDir, "src", srcDirName(pid, ver))); // a copy from when this package still had a project.json
    db.run("INSERT OR REPLACE INTO package (package_id, version, kind, origin, file_path, layout, has_sources, extractor_version, indexed_at, solution) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?)", pid, ver, kind, origin, p, info.layout, 0, EXTRACTOR_VERSION, now(), solution);
    // Maestro, Flow and agent packages: workflows are not read, but their bindings name the processes they call.
    const ex = new PackageExtractor(db, pid, ver, p, new Map());
    const bound = readBindings(db, ex, pid, ver, files);
    catalogDocuments(db, pid, ver, files);
    ex.flush();
    coverage(db, pid, ver, "extract", "unsupported", "no project.json found (agent, flow, app or other package type)" +
      (bound ? `; ${bound} resource bindings read (processes it calls, queues, assets, connections)` : ""));
    return [pid, ver];
  }
  let pj;
  let pjError = null;
  try {
    pj = jsonLoads(pjRaw);
  } catch (e) {
    pj = {};
    pjError = `project.json unreadable: ${e.message}`;
    log(`  ${pjError} (${p})`);
  }
  if (!isObject(pj)) throw new TypeError(`project.json is not an object in ${p}`);
  let pkg, ver, digest;
  if (isDir) {
    const known = pjError ? db.one("SELECT package_id FROM package WHERE file_path=? AND origin=? LIMIT 1", p, origin) : null;
    pkg = pj.name || (known && known[0]) || path.basename(path.resolve(p));
    ver = label || "source";
    const h = crypto.createHash("sha256");
    for (const k of sortedKeys(files)) {
      h.update(Buffer.from(k, "utf8"));
      h.update(Buffer.from([0]));
      h.update(crypto.createHash("sha256").update(files.get(k)).digest());
    }
    digest = h.digest("hex");
  } else {
    pkg = info.nuspec_id || (typeof pj.name === "string" ? pj.name.trim() : "");
    ver = info.nuspec_version || pj.projectVersion || "unknown";
    digest = info.digest;
    // Without a nuspec id or a project name there is nothing to file the facts under: record it against the file.
    if (!pkg) throw new TypeError(`no package id: the package has no .nuspec id and project.json has no name (${path.basename(p)})`);
  }
  const prev = db.one("SELECT sha256, extractor_version FROM package WHERE package_id=? AND version=?", pkg, ver);
  // Strings in a compiled assembly are matched against the Orchestrator names of the last crawl, so a package with
  // assemblies is read again when those names change, even if the package itself did not.
  const compiledOnly = !sourceFiles(files).length; // the same test extraction uses for "has sources"
  const basis = compiledOnly && info.dlls && info.dlls.size ? dllMatchBasis(db) : null;
  const prevBasis = (db.one("SELECT inventory_digest FROM dll_match_basis WHERE package_id=? AND version=?", pkg, ver) || [null])[0];
  const prevStatus = (db.one("SELECT status FROM coverage WHERE package_id=? AND version=? AND stage='extract'", pkg, ver) || [null])[0];
  // A package with a project.json has a source copy; a cache hit needs it to be there (a stopped swap may have lost it).
  const treeOk = () => {
    const tree = path.join(indexDir, "src", srcDirName(pkg, ver));
    try {
      const m = JSON.parse(fs.readFileSync(path.join(indexDir, MARKS, srcDirName(pkg, ver)), "utf8"));
      if (m.digest !== digest || !m.list || !m.tree) return false;
      const now = treeSummary(tree, m.list);
      return now.list === m.list && now.tree === m.tree;
    } catch { return false; }
  };
  if (prev && prev[0] === digest && prev[1] === EXTRACTOR_VERSION && prevBasis === basis && prevStatus !== "stale" && !force && treeOk()) {
    // Unchanged: only the path it was read from is brought up to date (earlier versions stored it as given).
    const was = db.one("SELECT file_path, origin FROM package WHERE package_id=? AND version=?", pkg, ver);
    // Repaired only for the same kind of input, when the recorded path is relative with the same name (an earlier
    // version), or is gone (a download renamed by the new cache scheme): a second copy elsewhere is not the input.
    const movedDownload = origin === "download" && was && was[0] && !fs.existsSync(was[0]);
    if (was && was[1] === origin && was[0] && ((!path.isAbsolute(was[0]) && path.basename(was[0]) === path.basename(p)) || movedDownload)) {
      db.run("UPDATE package SET file_path=? WHERE package_id=? AND version=?", p, pkg, ver);
    }
    return [pkg, ver];
  }
  deletePackageRows(db, pkg, ver);
  forgetOtherIdentities(db, indexDir, p, origin, pkg, ver);

  const sources = sourceFiles(files);
  const hasSources = sources.length ? 1 : 0;
  const design = isObject(pj.designOptions) ? pj.designOptions : {};
  const lowerNames = new Set([...files.keys()].map((k) => k.toLowerCase()));
  const framework = ["framework/initallsettings.xaml", "framework/gettransactiondata.xaml", "framework/settransactionstatus.xaml"]
    .every((f) => lowerNames.has(f)) ? "REFramework" : null;
  db.run("INSERT OR REPLACE INTO package VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    pkg, ver, kind, origin, p, digest, hasSources ? info.layout : "compiled", hasSources, pj.name ?? null, pj.description ?? null,
    design.outputType || (kind === "library" ? "Library" : null),
    pj.targetFramework || (info.layout === "legacy" ? "Legacy" : null),
    pj.expressionLanguage ?? null, pj.studioVersion ?? null, pj.main ?? null, EXTRACTOR_VERSION, now(), solution, framework);

  const deps = isObject(pj.dependencies) ? pj.dependencies : {};
  for (const [n, s] of Object.entries(deps)) {
    db.run("INSERT INTO dependency VALUES (?,?,?,?,?,?)", pkg, ver, n, String(s), resolveVersion(String(s)), isActivityPack(n) ? 1 : 0);
  }

  const entries = new Map();
  const addEntry = (pth, src) => entries.set(pth + "\u0000" + src, [pth, src]);
  if (pj.main) addEntry(String(pj.main).replaceAll("\\", "/"), "project.json main");
  for (const e of Array.isArray(pj.entryPoints) ? pj.entryPoints : []) {
    if (isObject(e) && e.filePath) addEntry(e.filePath.replaceAll("\\", "/"), "project.json entryPoints");
  }
  const epRaw = files.get("entry-points.json");
  if (epRaw) {
    try {
      for (const e of jsonLoads(epRaw).entryPoints || []) {
        if (e.filePath) addEntry(e.filePath.replaceAll("\\", "/").replace(/^\/+/, ""), "entry-points.json");
      }
    } catch { /* unreadable entry points */ }
  }
  for (const fi of Array.isArray(design.fileInfoCollection) ? design.fileInfoCollection : []) {
    if (isObject(fi) && fi.fileName) addEntry(fi.fileName.replaceAll("\\", "/"), "test case");
  }
  const entryList = [...entries.values()].sort((a, b) => cmpStr(a[0], b[0]) || cmpStr(a[1], b[1]));
  for (const [pth, src] of entryList) db.run("INSERT INTO entry_point VALUES (?,?,?,?)", pkg, ver, pth, src);

  // Config files first so activities can resolve Config("Key") references.
  const configValues = new Map();
  const assetRows = [];
  const configSecrets = [];
  for (const rel of sortedKeys(files)) {
    const low = rel.toLowerCase();
    if (low.endsWith(".xlsx") && posixBasename(low).includes("config")) {
      const [assets, secrets] = loadConfig(db, pkg, ver, rel, files.get(rel), configValues);
      for (const a of assets) assetRows.push([rel, ...a]);
      for (const x of secrets) configSecrets.push([rel, ...x]);
    } else if (low.endsWith(".json") && posixBasename(low).includes("config") && !low.startsWith(".")) {
      try {
        const cfg = jsonLoads(files.get(rel));
        const flat = isObject(cfg) ? cfg : {};
        const rows = [];
        for (const [k, v] of Object.entries(flat)) {
          if (["string", "number", "boolean"].includes(typeof v)) {
            const secret = isSecretName(k) && v !== "";
            rows.push([pkg, ver, rel, "json", k, secret ? redacted(pyScalar(v)) : scrub(pyScalar(v)), null, secret ? 1 : 0]);
            // A credential stored in a JSON Config is a finding, as it is in a Config spreadsheet.
            CRED_SEGMENT.lastIndex = 0;
            if (secret || (typeof v === "string" && new RegExp(CRED_SEGMENT.source, "i").test(v))) configSecrets.push([rel, "json", k, Array.from(pyScalar(v)).length]);
            configValues.set(k.toLowerCase(), [secret ? null : pyScalar(v), "json config", secret, false]);
          }
        }
        for (const r of rows) db.run("INSERT INTO config_key VALUES (?,?,?,?,?,?,?,?)", ...r);
      } catch { /* unreadable config */ }
    }
  }

  const ex = new PackageExtractor(db, pkg, ver, p, configValues);
  ex.loadConnectionBindings(files);
  for (const [rel, sheet, name, length] of configSecrets) {
    ex.edge("hardcoded_secret", `<redacted len=${length}>`, { file: rel, line: null, activity: `${sheet}!${name}`, activity_type: "config" },
      `config.${name}`.toLowerCase(), `credential-like value in Config ${sheet === "json" ? "JSON" : `${sheet} sheet`} key '${name}'`, true, "config_file", "medium");
  }
  for (const [rel, name, value, folder, sheet] of assetRows) {
    ex.edge("reads_asset", value, { file: rel, line: null, activity: `${sheet}!${name}`, activity_type: "config" },
      value.toLowerCase(), `Config ${sheet} sheet key '${name}'` + (folder ? `; folder=${folder}` : ""), true, "config_assets_sheet", "medium");
  }
  for (const rel of [...sources].sort(cmpStr)) {
    if (rel.toLowerCase().endsWith(".xaml")) ex.xaml(rel, files.get(rel));
    else ex.cs(rel, files.get(rel));
  }
  ex.objectRepository([...files].filter(([r]) => r.startsWith(".objects/")));

  // Studio's own application metadata (what Orchestrator shows as "used applications").
  const am = files.get("applicationsMetadata.json") || files.get(".local/content/applicationsMetadata.json");
  if (am) {
    try {
      for (const m of jsonLoads(am).Metadata || []) {
        const ctx = { file: "applicationsMetadata.json", line: null, activity: null, activity_type: "studio" };
        // An expression is only a value when it is a plain string literal; anything else is built at runtime.
        const literal = (f) => (!f.IsExpression ? f.Value : (/^\s*"([^"]*)"\s*$/.exec(f.Value) || [])[1] ?? null);
        const exe = m.ExecutablePath || {};
        if (exe.Value) {
          const v = literal(exe);
          ex.edge("uses_application", exe.Value, ctx, v ? normApp(v) : DYN, m.ApplicationType ?? null, !!v, "studio_applications_metadata", "high");
        }
        const url = m.Url || {};
        if (url.Value) {
          const v = literal(url);
          ex.edge("targets_url", url.Value, ctx, v ? normHost(v) || v.toLowerCase() : DYN, m.ApplicationType ?? null, !!v, "studio_applications_metadata", "high");
        }
      }
    } catch { /* unreadable metadata */ }
  }

  // Package bindings (present even in compiled-only packages).
  readBindings(db, ex, pkg, ver, files);
  catalogDocuments(db, pkg, ver, files);

  if (!hasSources) for (const [rel, data] of info.dlls) ex.dllStrings(rel, data, pj.name ?? null);

  const filesLower = new Map([...files.keys()].map((r) => [r.toLowerCase(), r]));
  ex.resolveArguments(filesLower);
  ex.flush();

  // Reachability from entry points over static invocations.
  const graph = new Map();
  const dynamicIn = new Set();
  for (const inv of ex.invocations) {
    const [, , frm, , , kind_, target, , stat] = inv;
    if (kind_ !== "invoke_workflow") continue;
    if (!stat) { dynamicIn.add(frm); continue; }
    const dest = resolveWorkflowPath(target, filesLower, frm);
    if (dest) {
      if (!graph.has(frm)) graph.set(frm, new Set());
      graph.get(frm).add(dest);
      db.run("UPDATE invocation SET target_path=? WHERE package_id=? AND version=? AND from_path=? AND target_raw=?", dest, pkg, ver, frm, target);
    }
  }
  const isLibrary = design.outputType === "Library" || kind === "library";
  const priv = new Set(((isObject(design.libraryOptions) && design.libraryOptions.privateWorkflows) || []).map((x) => String(x).replaceAll("\\", "/").toLowerCase()));
  const starts = new Set();
  for (const [pth] of entryList) {
    const hit = filesLower.get(pth.toLowerCase().replace(/^\/+/, ""));
    if (hit) starts.add(hit);
  }
  if (isLibrary) for (const r of sources) if (!priv.has(r.toLowerCase())) starts.add(r);
  const reach = new Set();
  const todo = [...starts];
  while (todo.length) {
    const cur = todo.pop();
    if (reach.has(cur)) continue;
    reach.add(cur);
    for (const nx of graph.get(cur) || []) todo.push(nx);
  }
  // Unknown, not dead, when something reachable could not be read or calls by a runtime value.
  const unreadable = new Set(ex.workflows.filter((w) => w[6]).map((w) => w[2]));
  const partial = !!pjError || [...dynamicIn].some((f) => reach.has(f)) || [...unreadable].some((f) => reach.has(f)) || starts.size === 0;
  for (const r of sources) {
    const flag = reach.has(r) ? 1 : (partial || r.toLowerCase().endsWith(".cs") ? null : 0);
    db.run("UPDATE workflow SET reachable=? WHERE package_id=? AND version=? AND path=?", flag, pkg, ver, r);
  }

  const leftOut = writeTree(indexDir, pkg, ver, files, digest);
  const leftNote = leftOut.length ? `; ${leftOut.length} file(s) not copied to the source tree (names that Windows cannot hold or that differ only by case): ${leftOut.slice(0, 5).join(", ")}${leftOut.length > 5 ? ", ..." : ""}` : "";
  const disabledNote = ex.disabled ? `; ${ex.disabled} activities inside Comment Out blocks ignored (disabled code)` : "";
  const skippedNote = info.skipped && info.skipped.length
    ? `; ${info.skipped.length} file(s) over ${MAX_FILE_BYTES} bytes not read: ${info.skipped.slice(0, 5).join(", ")}${info.skipped.length > 5 ? ", ..." : ""}` : "";
  const parseNote = unreadable.size ? `; ${unreadable.size} workflow file(s) could not be parsed: ${[...unreadable].sort(cmpStr).slice(0, 5).join(", ")}${unreadable.size > 5 ? ", ..." : ""}` : "";
  coverage(db, pkg, ver, "extract", pjError || skippedNote || parseNote ? "partial" : hasSources ? "indexed" : "compiled_only",
    (pjError ? `${pjError}; dependencies, entry points and project settings unknown; ${sources.length} source files read`
      : hasSources ? `${sources.length} source files`
      : "no .xaml/.cs in package (published without sources); facts limited to project.json, bindings, applicationsMetadata and low-confidence DLL strings") + parseNote + skippedNote + leftNote + disabledNote);
  if (basis) db.run("INSERT OR REPLACE INTO dll_match_basis VALUES (?,?,?)", pkg, ver, basis);
  return [pkg, ver];
}

// -------------------------------------------------------------------------- crawl

class UipError extends Error {
  constructor(message, doc = null) {
    super(message);
    const ctx = doc && isObject(doc.Context) ? doc.Context : {};
    // Orchestrator's "folder does not exist or no access" (HTTP 400, code 1100), and plain 403s.
    this.accessDenied = ctx.ErrorCode === "1100" || ctx.HttpStatus === 403 || /does not have access|not authori[sz]ed|forbidden/i.test(message);
  }
}

function which(cmd) {
  const exts = process.platform === "win32" ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    for (const ext of exts) {
      const full = path.join(dir, cmd + ext);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch { /* not here */ }
    }
  }
  return null;
}

class Uip {
  constructor(binary = null, profile = null, timeout = 300) {
    // A bare name is looked up on PATH here, and that exact file is what is checked and run (spawn would search PATH
    // itself and could start a different file from the one checked).
    const bin = !binary ? which("uip") : /[\\/]/.test(binary) ? path.resolve(binary) : which(binary) || path.resolve(binary);
    if (!bin) throw new Exit("uip CLI not found on PATH. Install it or pass --uip PATH.");
    if (binary && !(fs.existsSync(bin) && fs.statSync(bin).isFile())) throw new Exit(`--uip ${binary}: no such file. Pass the path of the uip CLI.`);
    if (!/\.(c|m)?js$/i.test(bin) && !(process.platform === "win32" && /\.(cmd|bat|exe)$/i.test(bin))) {
      try { fs.accessSync(bin, fs.constants.X_OK); } catch { throw new Exit(`${bin} cannot be run (not executable). Pass the path of the uip CLI.`); }
    }
    this.profile = profile;
    this.timeout = timeout;
    // Never through a shell: arguments include names that come from Orchestrator data.
    if (/\.(c|m)?js$/i.test(bin)) {
      this.cmd = [process.execPath, bin];
    } else if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
      // npm shim: run node on the CLI script it points to (a .cmd file can only be run by a shell).
      const shim = fs.readFileSync(bin, "utf8");
      const m = /"%~?dp0%?\\([^"]+\.(?:c|m)?js)"/i.exec(shim);
      if (!m) throw new Exit(`Cannot find the CLI script inside ${bin}. Pass --uip with the path of the uip CLI's .js entry point.`);
      this.cmd = [process.execPath, path.join(path.dirname(bin), m[1])];
    } else {
      this.cmd = [bin];
    }
  }

  argv(args) {
    return [...this.cmd.slice(1), ...args, "--output", "json", ...(this.profile ? ["--profile", this.profile] : [])];
  }

  run(...args) {
    const r = spawnSync(this.cmd[0], this.argv(args), { encoding: "utf8", timeout: this.timeout * 1000, maxBuffer: 1 << 28 });
    return Uip.parse(args, r.error, r.stdout, r.stderr);
  }

  /** Like run, without blocking: lets a few independent calls run side by side. */
  runAsync(...args) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.cmd[0], this.argv(args), { stdio: ["ignore", "pipe", "pipe"] });
      const out = [];
      const err = [];
      let size = 0;
      let error = null;
      const timer = setTimeout(() => { error = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }); child.kill("SIGKILL"); }, this.timeout * 1000);
      child.stdout.on("data", (b) => { size += b.length; if (size > 1 << 28) { error = new Error("output too large"); child.kill("SIGKILL"); } else out.push(b); });
      child.stderr.on("data", (b) => { if (err.length < 64) err.push(b); });
      child.on("error", (e) => { error = error || e; });
      child.on("close", () => {
        clearTimeout(timer);
        try {
          resolve(Uip.parse(args, error, Buffer.concat(out).toString("utf8"), Buffer.concat(err).toString("utf8")));
        } catch (e) {
          reject(e);
        }
      });
    });
  }

  static parse(args, error, stdout, stderr) {
    const label = args.slice(0, 3).join(" ");
    if (error) throw new UipError(`${label}: ${error.code === "ETIMEDOUT" ? "timed out" : error.message}`);
    const out = (stdout || "").trim();
    let doc;
    try {
      doc = out ? JSON.parse(out) : {};
    } catch {
      throw new UipError(`${label}: non-JSON output: ${out.slice(0, 300)} ${(stderr || "").slice(-300)}`);
    }
    if (doc.Result !== "Success") {
      // Message is generic ("Error listing assets"); the reason is in Instructions and Context.
      const ctx = isObject(doc.Context) ? doc.Context : {};
      const why = [doc.Message, doc.Instructions, ctx.ErrorCode && `code ${ctx.ErrorCode}`].filter((x) => x && typeof x !== "object").map(String);
      throw new UipError(`${label}: ${why.join(": ") || doc.ErrorCode || (stderr || "").slice(-300)}`, doc);
    }
    return doc;
  }

  *paged(args, limit = null) {
    let offset = 0;
    let total = 0;
    for (;;) {
      const doc = this.run(...args, "--limit", String(PAGE), "--offset", String(offset));
      const items = doc.Data || [];
      for (const it of items) {
        yield it;
        total++;
        if (limit && total >= limit) return;
      }
      if (!(doc.Pagination || {}).HasMore || !items.length) return;
      offset += items.length;
    }
  }
}

// Never saved: arguments, secrets, values and keys that register or license a machine or robot.
function scalars(d, drop = ["Argument", "Password", "Secret", "Credential", "ConnectionString", "Value", "License", "Token"]) {
  const keep = {};
  for (const [k, v] of Object.entries(d)) {
    if (v !== null && typeof v === "object") continue;
    if (drop.some((x) => k.toLowerCase().includes(x.toLowerCase())) && k !== "ValueType" && k !== "ValueScope") continue;
    keep[k] = v;
  }
  return cut(pyDumps(keep, true), 4000);
}

// The CLI applies --output-filter to the list before printing it, so asset values and machine license keys never
// reach this process (the pagination envelope is kept). Fields are PascalCase, as the CLI prints them.
const ASSET_FIELDS = "[].{Key: Key, Name: Name, ValueType: ValueType, ValueScope: ValueScope, HasDefaultValue: HasDefaultValue, Description: Description}";
const MACHINE_FIELDS = "[].{Key: Key, Name: Name, Type: Type, Scope: Scope, Description: Description}";

/** Every inventory a crawl replaces. Each is marked unread when a crawl starts and read when its stage completes. */
const CRAWL_INVENTORIES = ["process", "asset", "queue", "bucket", "trigger", "machine", "jobs"];

async function pagedAsync(uip, args) {
  const out = [];
  for (let offset = 0; ;) {
    const doc = await uip.runAsync(...args, "--limit", String(PAGE), "--offset", String(offset));
    const items = doc.Data || [];
    out.push(...items);
    if (!(doc.Pagination || {}).HasMore || !items.length) return out;
    offset += items.length;
  }
}

/** The per-folder list calls for one folder: [inventory, label, uip args, row builder]. */
function folderCalls(fk, fpath) {
  const calls = [
    ["asset", `assets list ${S(fpath)}`, ["or", "assets", "list", "--folder-key", fk, "--output-filter", ASSET_FIELDS],
      (x) => [x.Key ?? null, fk, fpath, x.Name ?? null, x.ValueType ?? null, x.ValueScope ?? null, x.HasDefaultValue ? 1 : 0, x.Description ?? null]],
    ["queue", `queues list ${S(fpath)}`, ["or", "queues", "list", "--folder-key", fk], (x) => [x.Key ?? null, fk, fpath, x.Name ?? null, scalars(x)]],
    ["bucket", `buckets list ${S(fpath)}`, ["or", "buckets", "list", "--folder-key", fk], (x) => [x.Key ?? null, fk, fpath, x.Name ?? null, scalars(x)]],
  ];
  for (const tt of ["time", "queue", "api"]) {
    calls.push(["trigger", `triggers list ${tt} ${S(fpath)}`, ["or", "triggers", "list", "--type", tt, "--folder-key", fk, "--all-fields"],
      (x) => [x.Key || S(x.Id), tt, fk, fpath, x.Name ?? null, x.ReleaseName || x.ProcessName || null, x.ReleaseKey || x.ProcessKey || null, x.Enabled ? 1 : 0, scalars(x)]]);
  }
  return calls;
}

async function cmdCrawl(a) {
  // Checked before the index is opened, so a bad value never leaves a half-done crawl behind.
  if (!(a.jobsDays > 0)) throw new Exit("--jobs-days must be a positive number of days");
  if (!(a.maxJobs >= 0)) throw new Exit("--max-jobs must be 0 (no limit) or a positive number");
  const uip = new Uip(a.uip, a.profile);
  const st = uip.run("login", "status").Data || {};
  if (st.Status !== "Logged in") {
    throw new Exit("Not logged in. A human runs `uip login` (ideally with a read-only external app); this tool never logs in by itself.");
  }
  // The tenant is compared before the index is opened (or upgraded) for writing.
  const known = readMetaQuietly(a.indexDir, ["crawl_tenant", "crawl_tenant_id", "crawl_base_url"]);
  {
    const tenant = `${S(st.Organization)}/${S(st.Tenant)}`;
    const tenantId = st.OrganizationId || st.TenantId ? `${st.OrganizationId || "?"}/${st.TenantId || "?"}` : null;
    const baseUrl = String(st.BaseUrl || st.Url || "").replace(/\/+$/, "").toLowerCase() || null;
    const [bOrg, bTen] = (known.crawl_tenant_id || "?/?").split("/");
    const [cOrg, cTen] = (tenantId || "?/?").split("/");
    const idDiffers = (b, c) => b !== "?" && b !== c;
    const other = (known.crawl_tenant_id && (idDiffers(bOrg, cOrg) || idDiffers(bTen, cTen))) ||
      ((!known.crawl_tenant_id || bTen === "?") && known.crawl_tenant && known.crawl_tenant !== tenant) ||
      (known.crawl_base_url && known.crawl_base_url !== baseUrl);
    if (other) throw new Exit(`This index holds tenant ${known.crawl_tenant}${known.crawl_tenant_id ? ` (${known.crawl_tenant_id})` : ""}; you are logged in to ${tenant}${tenantId ? ` (${tenantId})` : ""}. ` +
      "Use a separate --index-dir for each tenant.");
  }
  const db = connect(a.indexDir, { create: true, lock: "crawl" }); // only once the CLI, the login and the tenant are known to be right
  // An index holds one tenant: packages, sources and facts from another would be mixed with this one's.
  // The stable ids are compared when the CLI gives them (names can be renamed, and two tenants can share a name).
  const tenant = `${S(st.Organization)}/${S(st.Tenant)}`;
  const tenantId = st.OrganizationId || st.TenantId ? `${st.OrganizationId || "?"}/${st.TenantId || "?"}` : null;
  const baseUrl = String(st.BaseUrl || st.Url || "").replace(/\/+$/, "").toLowerCase() || null;
  const meta0 = (k) => (db.one("SELECT value FROM meta WHERE key=?", k) || [null])[0];
  const before = meta0("crawl_tenant");
  const beforeId = meta0("crawl_tenant_id");
  const beforeUrl = meta0("crawl_base_url");
  // An index that knows its tenant id refuses a login that cannot show the same id; a different host is refused too.
  // Each id the index knows must be reported again, and match; an id reported for the first time only adds to it.
  const [bOrg, bTen] = (beforeId || "?/?").split("/");
  const [cOrg, cTen] = (tenantId || "?/?").split("/");
  const idDiffers = (b, c) => b !== "?" && b !== c;
  // Names are compared too until the tenant id itself is known: an organization id alone does not tell tenants apart.
  const otherTenant = (beforeId && (idDiffers(bOrg, cOrg) || idDiffers(bTen, cTen))) || ((!beforeId || bTen === "?") && before && before !== tenant);
  if (otherTenant || (beforeUrl && beforeUrl !== baseUrl)) {
    throw new Exit(`This index holds tenant ${before}${beforeId ? ` (${beforeId})` : ""}; you are logged in to ${tenant}${tenantId ? ` (${tenantId})` : ""}. ` +
      "Use a separate --index-dir for each tenant.");
  }
  if (tenantId) setMeta(db, "crawl_tenant_id", `${cOrg !== "?" ? cOrg : bOrg}/${cTen !== "?" ? cTen : bTen}`);
  if (baseUrl) setMeta(db, "crawl_base_url", baseUrl);
  // A crawl that stops part way must not look finished: drop the previous finish mark, and mark every
  // inventory unread until its own stage completes. Stage and errors are saved as the crawl goes.
  db.run("DELETE FROM meta WHERE key IN ('crawl_finished', 'folders_locked')");
  setMeta(db, "crawl_started", now());
  setMeta(db, "crawl_tenant", tenant);
  for (const t of CRAWL_INVENTORIES) setMeta(db, `inventory_${t}_ok`, "0");
  const errors = [];
  const checkpoint = (stage = null) => {
    if (stage) setMeta(db, "crawl_stage", stage);
    setMeta(db, "crawl_errors", pyDumps(errors.slice(-200)));
    db.commit();
  };
  checkpoint("folders");
  const attempt = (label, fn) => {
    try {
      return fn();
    } catch (e) {
      if (!(e instanceof UipError)) throw e;
      errors.push(`${label}: ${e.message}`);
      log(`  ! ${label}: ${e.message}`);
      return null;
    }
  };

  log("folders...");
  // Every inventory is replaced only when all of its list calls succeed; otherwise the previous rows
  // stay and meta.inventory_<type>_ok = 0 tells the review rules not to trust it.
  const folders = new Map();
  const folderList = attempt("folders list", () => [...uip.paged(["or", "folders", "list", "--all"])]);
  for (const f of folderList || []) {
    folders.set(String(f.Key || "").toLowerCase(), [f.Path || f.Name || null, f.Type ?? null, f.FeedType ?? null, "folders list"]);
  }
  // Without --all the CLI lists only the folders this account can open. One locked folder already means the
  // per-folder inventories cannot be complete, so knowing it up front saves a call per folder and resource type.
  let locked = null;
  if (folderList !== null && folderList.length) {
    const mine = attempt("folders list (accessible)", () => [...uip.paged(["or", "folders", "list"])]);
    const can = new Set((mine || []).map((f) => String(f.Key || "").toLowerCase()).filter(Boolean));
    if (mine !== null && (mine.length === 0 || can.size)) {
      locked = folderList.filter((f) => !can.has(String(f.Key || "").toLowerCase())).map((f) => S(f.Path || f.Name || f.Key));
    }
  }

  checkpoint("processes");
  log("processes...");
  const procs = attempt("processes list", () => [...uip.paged(["or", "processes", "list", "--all-folders", "--all-fields"])]);
  if (procs !== null) {
    db.run("DELETE FROM process");
    for (const p of procs) {
      const fk = String(p.FolderKey || "").toLowerCase();
      const fpath = p.OrganizationUnitFullyQualifiedName ?? null;
      if (fk && !folders.has(fk)) folders.set(fk, [fpath, p.OrganizationUnitType ?? null, null, "from process"]);
      db.run("INSERT OR REPLACE INTO process VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        String(p.Key || "").toUpperCase(), p.Name ?? null, fk, fpath, p.ProcessKey ?? null, p.ProcessVersion ?? null,
        p.ProcessType ?? null, p.TargetFramework ?? null, p.FeedId ?? null, p.IsLatestVersion ? 1 : 0, p.AutoUpdate ? 1 : 0,
        p.Description ?? null, pyDumps(p.Tags || []), p.LastModificationTime ?? null, p.CreationTime ?? null);
    }
  }
  setMeta(db, "inventory_process_ok", procs !== null ? "1" : "0");
  if (folderList === null) {
    // Folder listing failed: keep every folder we knew, and their resource rows from the last complete crawl.
    for (const [k, p, t, ft, src] of db.rows("SELECT key, path, type, feed_type, source FROM folder")) if (!folders.has(k)) folders.set(k, [p, t, ft, src]);
  }
  db.run("DELETE FROM folder");
  for (const [k, v] of folders) db.run("INSERT OR REPLACE INTO folder VALUES (?,?,?,?,?)", k, ...v);
  checkpoint("per-folder resources");

  const staged = { asset: [], queue: [], bucket: [], trigger: [] };
  // Without a complete folder list, no per-folder inventory can be complete either.
  const ok = { asset: folderList !== null, queue: folderList !== null, bucket: folderList !== null, trigger: folderList !== null };
  const entries = [...folders];
  if (locked && locked.length) {
    for (const t of Object.keys(ok)) ok[t] = false;
    setMeta(db, "folders_locked", pyDumps({ locked: locked.length, total: folderList.length, examples: locked.slice(0, 5) }));
    log(`per-folder resources skipped: ${folderAccessText(db)}`);
  } else if (Object.values(ok).some(Boolean) && entries.length) {
    const workers = Math.max(1, Math.min(a.concurrency || 1, entries.length));
    log(`per-folder resources across ${entries.length} folders (${workers} at a time)...`);
    const results = new Array(entries.length);
    let next = 0;
    let done = 0;
    const work = async () => {
      while (next < entries.length) {
        const i = next++;
        const [fk, [fpath]] = entries[i];
        const rows = { asset: [], queue: [], bucket: [], trigger: [] };
        for (const [type, label, args, toRow] of folderCalls(fk, fpath)) {
          if (!ok[type]) continue; // this list is already incomplete and would be thrown away
          try {
            for (const x of await pagedAsync(uip, args)) rows[type].push(toRow(x));
          } catch (e) {
            if (!(e instanceof UipError)) throw e;
            errors.push(`${label}: ${e.message}`);
            log(`  ! ${label}: ${e.message}`);
            ok[type] = false;
            if (e.accessDenied) {
              // No other list in this folder can succeed, so none of the per-folder inventories can be complete.
              for (const t of Object.keys(ok)) ok[t] = false;
              setMeta(db, "folders_locked", pyDumps({ folder: S(fpath), reason: e.message.replace(/^[^:]*:\s*/, "") }));
            }
          }
        }
        results[i] = rows;
        done++;
        if (done % 50 === 0 || done === entries.length) {
          log(`  ${done}/${entries.length} folders`);
          checkpoint();
        }
        if (!Object.values(ok).some(Boolean)) return;
      }
    };
    await Promise.all(Array.from({ length: workers }, work));
    // Rows in folder order, whichever worker finished first.
    for (const r of results) if (r) for (const t of Object.keys(staged)) staged[t].push(...r[t]);
  }
  const tables = { asset: ["orch_asset", 8], queue: ["orch_queue", 5], bucket: ["orch_bucket", 5], trigger: ["orch_trigger", 9] };
  for (const [type, [table, n]] of Object.entries(tables)) {
    if (ok[type]) {
      db.run(`DELETE FROM ${table}`);
      for (const row of staged[type]) db.run(`INSERT OR REPLACE INTO ${table} VALUES (${Array(n).fill("?").join(",")})`, ...row);
    }
    setMeta(db, `inventory_${type}_ok`, ok[type] ? "1" : "0");
  }
  checkpoint("machines");

  log("machines...");
  const machines = attempt("machines list", () => [...uip.paged(["or", "machines", "list", "--output-filter", MACHINE_FIELDS])]);
  if (machines !== null) {
    db.run("DELETE FROM orch_machine");
    for (const x of machines) db.run("INSERT OR REPLACE INTO orch_machine VALUES (?,?,?,?,?)", x.Key ?? null, x.Name ?? null, x.Type ?? null, x.Scope ?? null, scalars(x));
  }
  setMeta(db, "inventory_machine_ok", machines !== null ? "1" : "0");
  checkpoint("jobs");

  if (!a.skipJobs) crawlJobs(db, uip, a, attempt);
  else setMeta(db, "inventory_jobs_ok", "0"); // previous run counts, if any, are not from this crawl
  checkpoint("package downloads");

  log("downloading deployed packages...");
  const pkgDir = indexSubdir(a.indexDir, "packages");
  // Downloads kept under an earlier naming scheme are not trusted for a package they might not be: they go, and the
  // crawl downloads again under names that cannot collide.
  for (const e of fs.readdirSync(pkgDir, { withFileTypes: true })) if (e.isFile() && e.name.endsWith(".nupkg") && !CACHE_NAME.test(e.name)) fs.unlinkSync(path.join(pkgDir, e.name));
  // One package id and version can be deployed from more than one feed (folder feeds), with different contents.
  // The index keeps one copy per id and version, so each feed a deployment uses is downloaded and compared. A
  // deployment is identified by its feed id, or, when the process does not name one, by its folder (whose feed the
  // CLI resolves and reports). Bytes are accepted only from the feed they should come from.
  // A process that names no feed uses its folder's: one folder-scoped list call per folder says which feed that is,
  // so a folder whose feed changes is seen, and two folders on one feed are one source.
  const folderFeed = new Map();
  const feedOfFolder = (fk) => {
    if (!folderFeed.has(fk)) {
      // `packages list --folder-key` came with uip 1.207; an older CLI refuses it, and the folder stays unresolved.
      let doc = null;
      try { doc = uip.run("or", "packages", "list", "--folder-key", fk, "--limit", "1"); } catch (e) { if (!(e instanceof UipError)) throw e; }
      folderFeed.set(fk, (((doc || {}).Data || [])[0] || {}).FeedId || null);
    }
    return folderFeed.get(fk);
  };
  const byPkg = new Map();
  for (const [pid, ver, pfeed, fk] of db.rows("SELECT DISTINCT package_id, version, feed_id, folder_key FROM process WHERE package_id IS NOT NULL AND version IS NOT NULL ORDER BY package_id, version, feed_id, folder_key")) {
    const key = pid + "\u0000" + ver;
    if (!byPkg.has(key)) byPkg.set(key, { pid, ver, sources: new Map() });
    const src = byPkg.get(key).sources;
    const feed = pfeed || (fk ? feedOfFolder(fk) : null);
    const sk = feed ? `feed ${feed}` : fk ? `folder ${fk}` : "tenant feed";
    if (!src.has(sk)) src.set(sk, { feed: feed || null, fks: [] });
    if (fk && !src.get(sk).fks.includes(fk)) src.get(sk).fks.push(fk); // every folder on that feed is a route to it
  }
  /** Download into `dest`; returns { feed } (the feed the bytes came from) or { err }. */
  const download = (pid, ver, { feed, fks }, dest) => {
    // Each attempt starts from nothing, so a failed attempt's partial file is never taken for the next one's result.
    const get = (extra) => { removeEntry(dest); return uip.run("or", "packages", "download", `${pid}:${ver}`, ...extra, "-d", dest); };
    const wrote = () => validPackage(dest); // a whole package, not just a file
    let last = "";
    if (feed) {
      try {
        get(["--feed-id", feed]);
        if (wrote()) return { feed };
        last = "the CLI reported success but wrote no file";
      } catch (e) {
        if (!(e instanceof UipError)) throw e;
        last = e.message;
      }
    }
    for (const fk of fks) {
      // A folder's route: the CLI resolves the folder's feed, or the tenant feed for a folder without one, and says which.
      try {
        const got = ((get(["--folder-key", fk]) || {}).Data || {}).FeedId || null;
        if (!wrote()) last = `${last ? last + "; " : ""}the CLI reported success but wrote no file`;
        else if (feed && got !== feed) last = `${last ? last + "; " : ""}the folder route gave feed ${got || "(not reported)"}, not ${feed}`;
        else return { feed: got || `feed of folder ${fk}` };
      } catch (e) {
        if (!(e instanceof UipError)) throw e;
        last = last ? `${last}; ${e.message}` : e.message;
      }
      removeEntry(dest);
    }
    if (fks.length) return { err: last || "download failed" };
    if (!feed) {
      try {
        get([]);
        if (wrote()) return { feed: "(tenant feed)" };
        last = "the CLI reported success but wrote no file";
      } catch (e) {
        if (!(e instanceof UipError)) throw e;
        last = e.message;
      }
    }
    removeEntry(dest);
    return { err: last || "download failed" };
  };
  let n = 0;
  const hashFile = (f) => {
    const size = fs.statSync(f).size;
    if (size > MAX_PACKAGE_BYTES) throw new Error(`size limit: package file is ${size} bytes`);
    return sha256(fs.readFileSync(f));
  };
  for (const { pid, ver, sources } of byPkg.values()) {
    const dest = path.join(pkgDir, cacheName("pkg", pid, ver));
    try { if (fs.lstatSync(dest).isSymbolicLink()) fs.unlinkSync(dest); } catch { /* absent */ }
    const list = [...sources.entries()];
    const sourceSet = list.map(([k]) => k).sort(cmpStr).join(", ");
    // A copy is reused only when it came from the same deployments' feeds: a process moved elsewhere is downloaded again.
    // A deployment known only by its folder (the CLI could not say which feed the folder uses) is downloaded every
    // crawl: whether that folder still uses the same feed cannot be checked otherwise.
    const reuse = list.length === 1 && !list[0][0].startsWith("folder ") && meta0(`download_feeds:${pid}@${ver}`) === sourceSet && validPackage(dest);
    let status = "ok";
    let detail = "";
    if (!reuse) {
      const got = [];
      const failed = [];
      list.forEach(([k, src], i) => {
        const tmp = `${dest}.feed${i}`;
        removeEntry(tmp);
        const r = download(pid, ver, src, tmp);
        if (r.err) { failed.push(`${k}: ${r.err}`); return; }
        try { got.push({ i, feed: r.feed, digest: hashFile(tmp) }); } catch (err) { failed.push(`${k}: ${err.message}`); }
      });
      if (got.length) {
        removeEntry(dest);
        fs.renameSync(`${dest}.feed${got[0].i}`, dest);
      }
      list.forEach((_, i) => removeEntry(`${dest}.feed${i}`));
      const differ = new Set(got.map((g) => g.digest)).size > 1;
      if (!got.length) {
        [status, detail] = ["download_failed", failed.join("; ")];
        // A copy kept from earlier is not of these deployments (their feed changed, or could not be read): it goes, and
        // facts already indexed from it are marked stale rather than shown as these deployments' facts.
        removeEntry(dest);
        if (db.one("SELECT 1 FROM package WHERE package_id=? AND version=? AND origin='download'", pid, ver)) {
          coverage(db, pid, ver, "extract", "stale", `the deployed package could not be downloaded again (${cut(detail, 200)}); facts are from an earlier copy`);
        }
      }
      else if (differ || failed.length) {
        // Different contents, or a deployment whose feed could not be read (so equal contents are not proven).
        status = "ambiguous";
        detail = `deployed from ${list.length} feeds or folders` + (differ ? " with different contents" : "") +
          (failed.length ? `; not read: ${failed.join("; ")}` : "") + `; facts are from ${got[0].feed} only`;
      } else detail = `from ${[...new Set(got.map((g) => g.feed))].join(", ")}`;
      if (status !== "download_failed") setMeta(db, `download_feeds:${pid}@${ver}`, sourceSet);
      else db.run("DELETE FROM meta WHERE key=?", `download_feeds:${pid}@${ver}`);
      coverage(db, pid, ver, "download", status, detail);
    }
    if (status !== "ok") errors.push(`download ${pid}@${ver}: ${cut(detail, 300)}`);
    log(`  ${reuse ? "cached" : status === "ok" ? "ok " : status === "ambiguous" ? "AMB" : "ERR"} ${pid}@${ver}`);
    if (++n % 25 === 0) checkpoint();
  }
  checkpoint("libraries");

  if (!a.skipLibraries) downloadLibraries(db, uip, pkgDir, attempt);

  refreshLinks(db); // links follow the process list this crawl read, before the crawl counts as finished
  setMeta(db, "crawl_finished", now());
  checkpoint("finished");
  log(`crawl done: ${procs === null ? "unknown (list failed)" : procs.length} processes, ${folders.size} folders, ${errors.length} errors (see \`status\`).`);
  const access = folderAccessText(db);
  if (access) log(access);
}

/** Why the per-folder inventories were not saved, when the crawling account could not open some folders. */
function folderAccessText(db, esc = S) {
  const r = db.one("SELECT value FROM meta WHERE key='folders_locked'");
  if (!r) return null;
  let v;
  try {
    v = JSON.parse(r[0]);
  } catch {
    return null;
  }
  const what = "Asset, queue, bucket and trigger lists were not saved, so AI-RES-001 to AI-RES-004 are skipped. " +
    "Crawl with an account that can read these folders to enable them.";
  if (v.locked) {
    const ex = (v.examples || []).map(esc).join(", ") + (v.locked > (v.examples || []).length ? ", …" : "");
    return `No access to ${v.locked} of ${v.total} folders (e.g. ${ex}). ${what}`;
  }
  return `No access to folder ${esc(v.folder)} (${esc(v.reason)}). ${what}`;
}

function isoNoMs(d) {
  return d.toISOString().replace(/\.\d{3}Z$/, "");
}

function crawlJobs(db, uip, a, attempt) {
  const nowMs = Date.now();
  const since = isoNoMs(new Date(nowMs - a.jobsDays * DAY_MS)) + "Z";
  const cut30 = isoNoMs(new Date(nowMs - 30 * DAY_MS));
  log(`jobs since ${since} (aggregated; no job payloads are stored)...`);
  const summ = new Map();
  const ident = new Map();
  const months = new Map();
  let n = 0;
  const maxStr = (x, y) => (x === null ? y : y === null ? x : x > y ? x : y);
  // One job past --max-jobs is asked for, so a window with exactly --max-jobs jobs is not taken for a cut one.
  const jobs = attempt("jobs list", () => [...uip.paged(["or", "jobs", "list", "--all-folders", "--all-fields", "--created-after", since], a.maxJobs ? a.maxJobs + 1 : null)]);
  if (jobs === null) {
    setMeta(db, "inventory_jobs_ok", "0");
    db.commit();
    return; // keep the previous run counts; status shows the error
  }
  const truncated = !!a.maxJobs && jobs.length > a.maxJobs;
  if (truncated) jobs.length = a.maxJobs;
  for (const j of jobs) {
    n++;
    const pk = String((j.Release || {}).Key || "").toUpperCase();
    const rn = j.ReleaseName || "";
    const fp = j.OrganizationUnitFullyQualifiedName || "";
    const key = [pk, rn, fp];
    const k = key.join("\u0000");
    if (!summ.has(k)) summ.set(k, { key, runs: 0, r30: 0, faulted: 0, stopped: 0, ok: 0, last: null, lastOk: null });
    const s = summ.get(k);
    const st = j.State;
    const t = j.StartTime || j.CreationTime || null;
    s.runs++;
    s.r30 += (t || "") >= cut30 ? 1 : 0;
    s.faulted += st === "Faulted" ? 1 : 0;
    s.stopped += st === "Stopped" ? 1 : 0;
    s.ok += st === "Successful" ? 1 : 0;
    s.last = maxStr(s.last, t);
    if (st === "Successful") s.lastOk = maxStr(s.lastOk, t);
    // Months are UTC calendar months: a time with an offset is converted first.
    const tm = t && !Number.isNaN(Date.parse(t)) ? new Date(t).toISOString().slice(0, 7) : null;
    if (tm) {
      const mk = pk + "\u0000" + tm;
      if (!months.has(mk)) months.set(mk, { key: [pk, tm], runs: 0, faulted: 0, ok: 0 });
      const m = months.get(mk);
      m.runs++;
      m.faulted += st === "Faulted" ? 1 : 0;
      m.ok += st === "Successful" ? 1 : 0;
    }
    const ik = [...key, j.LocalSystemAccount || "", j.HostMachineName || ""];
    const ikey = ik.join("\u0000");
    if (!ident.has(ikey)) ident.set(ikey, { key: ik, runs: 0, last: null, job: j.Key ?? null });
    const i = ident.get(ikey);
    i.runs++;
    if ((t || "") > (i.last || "")) { i.last = t; i.job = j.Key ?? null; }
  }
  db.run("DELETE FROM job_summary");
  db.run("DELETE FROM job_identity");
  db.run("DELETE FROM job_month");
  for (const m of months.values()) db.run("INSERT INTO job_month VALUES (?,?,?,?,?)", ...m.key, m.runs, m.faulted, m.ok);
  for (const s of summ.values()) {
    db.run("INSERT INTO job_summary VALUES (?,?,?,?,?,?,?,?,?,?,?)", ...s.key, s.runs, s.r30, s.faulted, s.stopped, s.ok, s.last, s.lastOk, a.jobsDays);
  }
  for (const v of ident.values()) {
    let orch = null;
    if (a.resolveIdentities && v.job) {
      // --no-download: jobs get otherwise saves the job's output file to the current directory.
      const d = attempt(`jobs get ${v.job}`, () => uip.run("or", "jobs", "get", v.job, "--no-download"));
      orch = ((d || {}).Data || {}).OrchestratorUserIdentity ?? null;
    }
    db.run("INSERT INTO job_identity VALUES (?,?,?,?,?,?,?,?,?)", ...v.key, orch, v.runs, v.last, v.job);
  }
  setMeta(db, "jobs_window_days", String(a.jobsDays));
  setMeta(db, "jobs_since", since);
  setMeta(db, "jobs_until", isoNoMs(new Date(nowMs)) + "Z");
  db.run("DELETE FROM meta WHERE key='jobs_truncated'");
  setMeta(db, "jobs_read", String(n));
  setMeta(db, "inventory_jobs_ok", "1"); // with the counts: a crawl stopped above leaves the jobs marked unread
  if (truncated) setMeta(db, "jobs_truncated", `stopped at --max-jobs ${a.maxJobs}; run counts are lower bounds`);
  db.commit();
}

/** Download custom libraries referenced by the downloaded packages (pinned versions only). */
function downloadLibraries(db, uip, pkgDir, attempt) {
  log("libraries referenced by deployed packages...");
  // A worklist: each library downloaded is read in turn, so a library its own dependencies pin is fetched in the same crawl.
  const depsOf = (file) => {
    try {
      if (fs.statSync(file).size > MAX_PACKAGE_BYTES) return [];
      const z = new Zip(fs.readFileSync(file));
      const root = projectRootInZip(z.names());
      if (root === null) return [];
      const pj = jsonLoads(z.read(z.names().find((n) => n.toLowerCase() === (root + "project.json").toLowerCase())));
      return Object.entries(isObject(pj.dependencies) ? pj.dependencies : {}).filter(([name]) => !isActivityPack(name))
        .map(([name, spec]) => [name, resolveVersion(String(spec)), String(spec)]);
    } catch {
      return [];
    }
  };
  const seen = new Set();
  const queue = [];
  const want = (deps) => {
    const fresh = deps.filter((d) => !seen.has(d.join("\u0000")));
    for (const d of fresh) seen.add(d.join("\u0000"));
    queue.push(...fresh.sort((x, y) => cmpStr(x[0], y[0]) || cmpStr(x[1] || "", y[1] || "")));
  };
  for (const e of fs.readdirSync(pkgDir, { withFileTypes: true }).sort((x, y) => cmpStr(x.name, y.name))) {
    if (e.isFile() && e.name.endsWith(".nupkg")) want(depsOf(path.join(pkgDir, e.name)));
  }
  const feedDoc = attempt("feeds list", () => uip.run("or", "feeds", "list")) || {};
  const feeds = (feedDoc.Data || []).filter((f) => isObject(f) && f.Id).map((f) => f.Id);
  while (queue.length) {
    const [name, ver, spec] = queue.shift();
    if (ver === null) {
      coverage(db, name, spec, "download", "download_failed", `version range '${spec}' not pinned; not resolved`);
      continue;
    }
    const dest = path.join(pkgDir, cacheName("lib", name, ver));
    const isZip = validPackage;
    if (isZip(dest)) continue; // a whole package from an earlier crawl (read in the first pass)
    // Downloaded to a temporary name and moved into place only when it is a package: an empty, partial or linked
    // file at the destination is never written through.
    const tmp = `${dest}.download`;
    let ok = false;
    let last = "";
    for (const extra of [[], ...feeds.map((f) => ["--feed-id", f])]) {
      removeEntry(tmp);
      try {
        uip.run("or", "libraries", "download", `${name}:${ver}`, ...extra, "-d", tmp);
        if (isZip(tmp)) {
          removeEntry(dest);
          fs.renameSync(tmp, dest);
          ok = true;
          break;
        }
        last = "the CLI reported success but wrote no package";
      } catch (e) {
        if (!(e instanceof UipError)) throw e;
        last = e.message;
      }
    }
    removeEntry(tmp);
    coverage(db, name, ver, "download", ok ? "ok" : "download_failed", ok ? "" : last);
    if (!ok) { // facts an earlier download of this library left are no longer known to be current
      removeEntry(dest);
      const known = db.one("SELECT package_id FROM package WHERE lower(package_id)=lower(?) AND version=? AND origin='download'", name, ver);
      if (known) coverage(db, known[0], ver, "extract", "stale", `the library could not be downloaded again (${cut(last, 200)}); facts are from an earlier copy`);
    }
    log(`  ${ok ? "ok " : "ERR"} library ${name}@${ver}`);
    if (ok) want(depsOf(dest));
  }
  db.commit();
}

// ------------------------------------------------------------------------ extract

/** Nearest folder at or above `p` (inside `root`) that holds a .uipx solution file. */
function solutionOf(p, root) {
  let cur = path.resolve(p);
  root = path.resolve(root);
  for (;;) {
    let listing;
    try {
      listing = fs.readdirSync(cur);
    } catch {
      return null;
    }
    if (listing.some((f) => f.endsWith(".uipx"))) return path.relative(path.dirname(root), cur).split(path.sep).join("/");
    if (cur === root || path.dirname(cur) === cur) return null;
    cur = path.dirname(cur);
  }
}

const SKIP_DIRS_IN_SOURCE = new Set([".local", ".git", "node_modules", ".objects", ".settings", ".tmh", ".screenshots", ".venv", "__pycache__"]);

function cmdExtract(a) {
  // Inputs are checked before the index is opened or anything in it is recovered or removed.
  a.nupkg = (a.nupkg || []).map((d0) => {
    try { return fs.realpathSync.native(d0); } catch { throw new Exit(`No such file or folder: ${d0}`); } // resolved once, used throughout
  });
  for (const d of a.source || []) if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) throw new Exit(`No such folder: ${d}`);
  const db = connect(a.indexDir, { create: true, lock: "extract" });
  recoverTrees(indexSubdir(a.indexDir, "src")); // refuse a linked src/ before anything is written; finish stopped swaps
  EXCLUDED_REAL.add(fs.realpathSync(a.indexDir)); // an index inside a source tree is never read as source
  const inputs = [];
  const pkgDir = path.join(a.indexDir, "packages");
  // packages/ must be the index's own folder: through a link, a failed archive would be deleted somewhere else.
  const pst = fs.lstatSync(pkgDir, { throwIfNoEntry: false });
  if (pst && (pst.isSymbolicLink() || !pst.isDirectory())) throw new Exit(`${pkgDir} is a symbolic link or not a folder; refusing to read or delete through it.`);
  if (pst) {
    for (const fn of fs.readdirSync(pkgDir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort(cmpStr)) {
      if (CACHE_NAME.test(fn)) inputs.push([path.join(pkgDir, fn), fn.startsWith("lib__") ? "library" : "process", "download", null, null]);
    }
  }
  for (const d of a.nupkg) {
    if (fs.statSync(d).isFile()) {
      inputs.push([d, "process", "supplied", null, null]);
      continue;
    }
    const walk = (dir) => {
      const ents = fs.readdirSync(dir, { withFileTypes: true });
      // Only regular files inside the folder: a link named like a package (to a folder or a file elsewhere) is skipped.
      for (const f of ents.filter((e) => e.isFile()).map((e) => e.name).sort(cmpStr)) {
        if (f.toLowerCase().endsWith(".nupkg")) inputs.push([path.join(dir, f), "process", "supplied", null, null]);
      }
      for (const e of ents) if (e.isDirectory() && !isExcluded(path.join(dir, e.name))) walk(path.join(dir, e.name));
    };
    walk(d);
  }
  const other = [];
  const found = new Set();
  const labelOwner = new Map(); // label -> folder, for labels taken in this run
  for (const [lbl, fp] of db.rows("SELECT version, file_path FROM package WHERE origin='source'")) if (!labelOwner.has(lbl)) labelOwner.set(lbl, fp);
  const rescanned = [];
  for (const d of a.source || []) {
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) throw new Exit(`No such folder: ${d}`);
    const root = fs.realpathSync.native(d); // "link/.." is followed as the OS does, not dropped as text
    rescanned.push(root);
    const base = path.dirname(root);
    const walk = (dp) => {
      const ents = fs.readdirSync(dp, { withFileTypes: true });
      const fn = ents.filter((e) => !e.isDirectory()).map((e) => e.name);
      // label = path from the parent of --source, so two projects with the same name never collide; when two
      // --source roots give the same path (/a/repo/P and /b/repo/P), the second also carries a hash of its folder.
      let label = "source:" + path.relative(base, dp).split(path.sep).join("/");
      const owner = labelOwner.get(label);
      if (owner && owner !== dp) label += "#" + crypto.createHash("sha1").update(dp, "utf8").digest("hex").slice(0, 8);
      if (!labelOwner.has(label)) labelOwner.set(label, dp);
      const solution = solutionOf(dp, root);
      // Only a folder that still holds a project counts as found: one whose project.json was removed is dropped below.
      if (fn.some((f) => f.toLowerCase() === "project.json")) {
        inputs.push([dp, "process", "source", label, solution]);
        found.add(dp);
      } else if (["project.uiproj", "agent.json", "uipath.json", "langgraph.json"].some((f) => fn.includes(f)) || fn.some((f) => f.endsWith(".flow") || f.endsWith(".bpmn"))) {
        other.push([dp, label, solution]);
        found.add(dp);
      }
      const subs = ents.filter((e) => e.isDirectory() && !SKIP_DIRS_IN_SOURCE.has(e.name) && !isExcluded(path.join(dp, e.name))).map((e) => e.name).sort(cmpStr);
      for (const s of subs) walk(path.join(dp, s));
    };
    walk(root);
  }
  // A project indexed from a rescanned --source root that is no longer there is removed, not kept as if current.
  for (const [opkg, over, fp] of db.rows("SELECT package_id, version, file_path FROM package WHERE origin='source'")) {
    if (found.has(fp) || !rescanned.some((r) => fp === r || fp.startsWith(r + path.sep))) continue;
    deletePackageRows(db, opkg, over);
    db.run("DELETE FROM package WHERE package_id=? AND version=?", opkg, over);
    db.run("DELETE FROM coverage WHERE package_id=? AND version=?", opkg, over);
    removeEntry(path.join(a.indexDir, "src", srcDirName(opkg, over)));
    log(`  removed ${opkg} (${over}): no longer in ${fp}`);
  }
  db.commit();
  if (!inputs.length && !other.length) {
    refreshClosure(db); // removals above change the library closure and the links
    throw new Exit("Nothing to extract. Run `crawl` first, or pass --nupkg / --source.");
  }
  for (const [dp, label, solution] of other) {
    const name = path.basename(dp);
    // A folder that was an RPA project before: its old facts and source copy go.
    for (const [opkg, over] of db.rows("SELECT package_id, version FROM package WHERE file_path=? AND origin='source'", dp)) {
      deletePackageRows(db, opkg, over);
      db.run("DELETE FROM package WHERE package_id=? AND version=?", opkg, over);
      db.run("DELETE FROM coverage WHERE package_id=? AND version=?", opkg, over);
      removeEntry(path.join(a.indexDir, "src", srcDirName(opkg, over)));
    }
    db.run("INSERT OR REPLACE INTO package (package_id, version, kind, origin, file_path, layout, has_sources, extractor_version, indexed_at, solution) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?)", name, label, "other", "source", dp, "source", 0, EXTRACTOR_VERSION, now(), solution);
    coverage(db, name, label, "extract", "unsupported", "project without project.json (agent, flow, BPMN, app or API workflow); not indexed by this version");
    log(`  unsupported ${name} (${label})`);
  }
  db.commit();
  let ok = 0;
  let bad = 0;
  for (const [p, kind, origin, label, solution] of inputs) {
    try {
      const [pkg, ver] = extractOne(db, a.indexDir, p, kind, origin, a.force, label, solution);
      db.run("DELETE FROM coverage WHERE package_id=? AND version='?' AND stage='extract'", path.basename(p)); // an earlier failure of this input
      db.commit();
      ok++;
      log(`  indexed ${pkg}@${ver}`);
    } catch (e) {
      db.rollback();
      bad++;
      coverage(db, path.basename(p), "?", "extract", "parse_error", `${e.constructor.name}: ${e.message}`);
      if (origin === "download") removeEntry(p); // a damaged download is not kept: the next crawl fetches it again
      // Facts an earlier read of this same input left in the index are now out of date: say so wherever coverage is read.
      for (const [opkg, over] of db.rows("SELECT package_id, version FROM package WHERE file_path=? AND origin=?", p, origin)) {
        coverage(db, opkg, over, "extract", "stale", `the last read of ${p} failed (${cut(e.message, 200)}); facts are from an earlier read`);
      }
      db.commit();
      log(`  ERR ${p}: ${e.message}`);
    }
  }
  setMeta(db, "extract_finished", now());
  db.commit();
  refreshClosure(db);
  db.exec("ANALYZE"); // planner statistics, so ad-hoc queries over large indexes stay fast
  log(`extract done: ${ok} packages read, ${bad} failed.`);
}

// ------------------------------------------------------------------------ analyze

function cmdAnalyze(a) {
  // The CLI and the policy file are checked before the index is opened.
  const uip = new Uip(a.uip, a.profile, a.timeout);
  if (a.policyFile) {
    try { fs.accessSync(a.policyFile, fs.constants.R_OK); } catch (e) { throw new Exit(`Cannot read --policy-file ${a.policyFile}: ${e.code}`); }
    if (!fs.statSync(a.policyFile).isFile()) throw new Exit(`--policy-file ${a.policyFile} is not a file`);
  }
  const db = connect(a.indexDir, { lock: "analyze" });
  let rows = db.rows("SELECT package_id, version, target_framework, has_sources FROM package WHERE has_sources=1 ORDER BY package_id");
  if (a.only) rows = rows.filter((r) => fnmatch(r[0], a.only));
  const work = indexSubdir(a.indexDir, "work");
  // The policy a result was produced under: which file (by content), its type and the governance product. A result
  // from another policy is not reused.
  let policy = "tenant/default";
  if (a.policyFile) {
    let text;
    try { text = fs.readFileSync(a.policyFile); } catch (e) { throw new Exit(`Cannot read --policy-file ${a.policyFile}: ${e.message}`); }
    policy = `${path.basename(a.policyFile)} (${a.policyFileType}, sha256 ${sha256(text).slice(0, 16)})`;
  }
  if (a.governanceProduct) policy += `; governance product ${a.governanceProduct}`;
  log(`  policy: ${policy}`);
  for (const [pkg, ver, tfRaw] of rows) {
    const done = db.one("SELECT status, policy FROM analyzer_run WHERE package_id=? AND version=?", pkg, ver);
    // The tenant's published policy can change without anything here noticing, so only a result from the same
    // policy file is reused; with the tenant policy every package is analyzed again.
    if (done && done[0] === "ok" && done[1] === policy && a.policyFile && !a.force) continue;
    const tf = (tfRaw || "").toLowerCase();
    if ((tf === "windows" || tf === "legacy") && process.platform !== "win32") {
      recordAnalyzer(db, pkg, ver, "skipped_platform", `${tf || "unknown"}-target project; uip rpa analyze refuses Windows projects on this OS ` +
        "('Cannot execute Windows projects on Linux platform'). Run analyze on a Windows host.", policy);
      continue;
    }
    const src = path.join(a.indexDir, "src", srcDirName(pkg, ver));
    if (!fs.existsSync(src)) {
      recordAnalyzer(db, pkg, ver, "skipped_no_source_tree", "run extract first", policy);
      continue;
    }
    const copy = fs.mkdtempSync(path.join(work, safeName(pkg).slice(0, 40) + "-"));
    try {
      // Links are not copied: the analyzer works on the copy alone and can neither read nor write outside it.
      if (fs.lstatSync(src).isSymbolicLink()) throw new Exit(`${src} is a link; run extract again.`);
      fs.cpSync(src, path.join(copy, "p"), { recursive: true, filter: (from) => !fs.lstatSync(from).isSymbolicLink() });
      const args = ["rpa", "analyze", path.join(copy, "p")];
      if (a.policyFile) args.push("--policy-file", a.policyFile, "--policy-file-type", a.policyFileType);
      if (a.governanceProduct) args.push("--governance-product", a.governanceProduct);
      log(`  analyze ${pkg}@${ver}`);
      let doc;
      let loadError = null;
      try {
        // A project the analyzer could not load still comes back as Success, with one ERROR finding.
        // Dependency restores fail intermittently, so try once more before recording the failure.
        for (let tryNo = 0; tryNo < 2; tryNo++) {
          doc = uip.run(...args);
          loadError = analyzerLoadError((doc.Data || {}).Findings);
          if (!loadError) break;
          if (tryNo === 0) log(`    analyzer could not load the project; retrying once`);
        }
      } catch (e) {
        if (!(e instanceof UipError)) throw e;
        db.run("DELETE FROM analyzer_finding WHERE package_id=? AND version=?", pkg, ver);
        recordAnalyzer(db, pkg, ver, "failed", cut(e.message, 1500), policy);
        continue;
      }
      if (loadError) {
        db.run("DELETE FROM analyzer_finding WHERE package_id=? AND version=?", pkg, ver);
        recordAnalyzer(db, pkg, ver, "failed", cut("Workflow Analyzer could not load the project, so it checked nothing " +
          `(usually activity packages that could not be restored; check NuGet feed access): ${loadError}`, 1500), policy);
        continue;
      }
      const data = doc.Data || {};
      const summ = data.Summary || {};
      db.run("DELETE FROM analyzer_finding WHERE package_id=? AND version=?", pkg, ver);
      const projDir = path.join(copy, "p");
      // The analyzer reports paths inside the throwaway copy; keep them relative to the project.
      const relFile = (f) => {
        if (!f) return f ?? null;
        if (!path.isAbsolute(f)) return f.split(path.sep).join("/");
        const r = path.relative(projDir, f);
        return isWithin(projDir, f) ? r.split(path.sep).join("/") : f;
      };
      for (const f of data.Findings || []) {
        db.run("INSERT INTO analyzer_finding VALUES (?,?,?,?,?,?,?,?,?,?)", pkg, ver, f.Level ?? null, f.RuleName ?? null, f.ErrorCode ?? null,
          relFile(f.FilePath), f.ActivityIdRef ?? null, f.ActivityDisplayName ?? null, f.Description ?? null, f.Recommendation ?? null);
      }
      db.run("INSERT OR REPLACE INTO analyzer_run VALUES (?,?,?,?,?,?,?,?,?)", pkg, ver, "ok", null, (summ.Error || 0) + (summ.Critical || 0),
        summ.Warning || 0, summ.Information || 0, policy, now());
    } finally {
      fs.rmSync(copy, { recursive: true, force: true });
    }
    db.commit();
  }
  db.commit();
  log("analyze done (see `status`).");
}

/** The analyzer's own load failure ("Could not load Main.xaml…"), reported as a finding with rule or code ERROR. */
function analyzerLoadError(findings) {
  for (const f of findings || []) {
    if (!isObject(f)) continue;
    const isErrorRule = [f.RuleName, f.ErrorCode].some((x) => String(x ?? "").trim().toUpperCase() === "ERROR");
    const text = [f.Description, f.Recommendation, f.Message].filter((x) => typeof x === "string").join(" ");
    if (isErrorRule && /could not load/i.test(text)) return text.trim();
  }
  return null;
}

function recordAnalyzer(db, pkg, ver, status, detail, policy) {
  db.run("INSERT OR REPLACE INTO analyzer_run VALUES (?,?,?,?,?,?,?,?,?)", pkg, ver, status, detail, null, null, null, policy || "tenant/default", now());
  db.commit();
}

// ------------------------------------------------------------------------- review

// Each rule returns rows of [package_id, version, process_key, subject, detail, evidence].
/** Packages whose facts the index does not have in full: unreadable or compiled-only, deployed but not (yet)
 * extracted, or libraries a package pins that are not indexed. Any of them could hold the reference being looked for. */
function packagesNotFullyRead(db) {
  return db.one(`SELECT count(*) FROM (
      SELECT package_id || '@' || version FROM coverage WHERE stage IN ('extract','download') AND status NOT IN ('indexed','ok')
      UNION SELECT p.package_id || '@' || p.version FROM process p WHERE NOT EXISTS (SELECT 1 FROM coverage c
        WHERE c.package_id = p.package_id AND c.version = p.version AND c.stage = 'extract' AND c.status = 'indexed')
      UNION SELECT lower(d.dep_name) || '@' || COALESCE(d.dep_version, d.dep_spec) FROM dependency d
        WHERE d.is_activity_pack = 0 AND NOT EXISTS (SELECT 1 FROM package k WHERE lower(k.package_id) = lower(d.dep_name)
          AND (k.version = d.dep_version OR k.version LIKE 'source%')))`)[0]; // as refreshClosure resolves it: the pinned version, or a source folder
}

const RULES = [
  ["AI-COV-001", "Warning", "Package could not be read from source", (db) => db.rows(
    `SELECT package_id, version, NULL, package_id || '@' || version, status || ': ' || detail, NULL
     FROM coverage WHERE stage IN ('extract','download') AND status NOT IN ('indexed','ok')`)],
  ["AI-SEC-001", "Critical", "Hard-coded secret in source", (db) => db.rows(
    `SELECT package_id, version, NULL, normalized, detail || ' ' || value,
            file || COALESCE(':' || line, '') || COALESCE(' [' || activity || ']', '')
     FROM edge WHERE kind='hardcoded_secret'`)],
  ["AI-RES-001", "Warning", "Asset referenced in code does not exist in Orchestrator", (db) => resourceRule(db, "asset", "missing")],
  ["AI-RES-002", "Info", "Asset exists, but not in the folder of the process that reads it", (db) => resourceRule(db, "asset", "folder")],
  ["AI-RES-003", "Warning", "Queue referenced in code does not exist in Orchestrator", (db) => resourceRule(db, "queue", "missing")],
  ["AI-RES-004", "Info", "Orchestrator asset not referenced by any indexed package", (db) => {
    if (!inventoryUsable(db, "asset")) return [];
    const gaps = packagesNotFullyRead(db);
    const dyn = db.one("SELECT count(*) FROM edge WHERE kind IN ('reads_asset','reads_credential') AND normalized='<dynamic>'")[0];
    const caveat = gaps || dyn ? `coverage gaps: ${gaps} packages unreadable, ${dyn} dynamic asset reads` : "full coverage";
    return db.rows(`SELECT NULL, NULL, NULL, a.name, 'folder ' || a.folder_path || '; type ' || a.value_type || '; ' || ?, NULL
       FROM orch_asset a WHERE NOT EXISTS
       (SELECT 1 FROM edge e WHERE e.kind IN ('reads_asset','reads_credential','writes_asset','writes_credential')
        AND e.normalized=lower(a.name))`, caveat);
  }],
  ["AI-RUN-001", "Warning", "Deployed process with no runs in the job window", (db) => {
    if (!jobsCurrent(db)) return [];
    return db.rows(`SELECT package_id, version, process_key, process_name,
           'folder ' || folder_path || '; type ' || COALESCE(process_type,'') || '; window ' ||
           (SELECT value FROM meta WHERE key='jobs_window_days') || ' days', NULL
       FROM v_automation WHERE runs = 0 AND COALESCE(process_type,'') NOT IN ('Agent','Flow')`);
  }],
  ["AI-RUN-002", "Warning", "Process failed in more than 20% of runs", (db) => !jobsCurrent(db) ? [] : db.rows(
    `SELECT package_id, version, process_key, process_name,
            faulted || ' faulted of ' || runs || ' runs; last success ' || COALESCE(last_success,'never'), NULL
     FROM v_automation WHERE runs >= 5 AND faulted * 1.0 / runs > 0.2`)],
  ["AI-LIB-001", "Info", "Same library deployed at several versions", (db) => db.rows(
    `SELECT NULL, NULL, NULL, d.dep_name,
            count(DISTINCT d.dep_spec) || ' versions: ' || group_concat(DISTINCT d.dep_spec), NULL
     FROM dependency d JOIN process p ON p.package_id=d.package_id AND p.version=d.version
     WHERE d.is_activity_pack=0 GROUP BY d.dep_name HAVING count(DISTINCT d.dep_spec) > 1`)],
  ["AI-LIB-002", "Info", "Activity package at several versions across deployed processes", (db) => db.rows(
    `SELECT NULL, NULL, NULL, d.dep_name,
            count(DISTINCT d.dep_spec) || ' versions: ' || group_concat(DISTINCT d.dep_spec), NULL
     FROM dependency d JOIN process p ON p.package_id=d.package_id AND p.version=d.version
     WHERE d.is_activity_pack=1 GROUP BY d.dep_name HAVING count(DISTINCT d.dep_spec) > 2`)],
  ["AI-SRC-001", "Info", "Workflow not reachable from any entry point", (db) => db.rows(
    `SELECT package_id, version, NULL, path, 'kind ' || kind || '; ' || activities || ' activities', path
     FROM workflow WHERE reachable = 0`)],
  ["AI-SRC-002", "Info", "Target resolved only at runtime (dynamic URL, asset, queue or process)", (db) => db.rows(
    `SELECT package_id, version, NULL, kind, count(*) || ' values built at runtime; first: ' || substr(min(value), 1, 160),
            min(file || COALESCE(':' || line, '') || COALESCE(' [' || activity || ']', ''))
     FROM edge WHERE normalized='<dynamic>' GROUP BY package_id, version, kind`)],
  ["AI-SRC-003", "Warning", "Workflow file could not be parsed", (db) => db.rows(
    "SELECT package_id, version, NULL, path, parse_error, path FROM workflow WHERE parse_error IS NOT NULL")],
  ["AI-WA-001", "Warning", "Workflow Analyzer errors in the deployed package", (db) => db.rows(
    `SELECT f.package_id, f.version, NULL, COALESCE(NULLIF(f.rule,''), f.error_code),
            f.description, f.file || COALESCE(' [' || NULLIF(f.activity_id,'') || ']', '')
     FROM analyzer_finding f WHERE f.level IN ('Error','Critical')`)],
  ["AI-WA-002", "Info", "Workflow Analyzer could not run on this package", (db) => db.rows(
    "SELECT package_id, version, NULL, status, detail, NULL FROM analyzer_run WHERE status <> 'ok'")],
  ["AI-DOC-001", "Info", "Deployed automation ships no project documentation", (db) => db.rows(
    `SELECT p.package_id, p.version, group_concat(DISTINCT p.key), min(p.name),
            'no PDD, SDD, README or agent context file in the package; template documents do not count', NULL
     FROM process p JOIN package k ON k.package_id = p.package_id AND k.version = p.version
     WHERE k.kind <> 'other' AND NOT EXISTS (SELECT 1 FROM document d WHERE d.package_id = p.package_id AND d.version = p.version AND d.template = 0)
     GROUP BY p.package_id, p.version`)],
  ["AI-LNK-001", "Info", "Queue written by a deployed automation but read by none of the deployed automations", (db) => queueHandoverRule(db, "add")],
  ["AI-LNK-002", "Info", "Queue read by a deployed automation but written by none of the deployed automations", (db) => queueHandoverRule(db, "get")],
  ["AI-GOV-001", "Critical", "Application or URL outside the restriction list", (db, ctx) => restrictionRule(db, ctx)],
];

/** The Orchestrator data each rule needs; without it the rule is reported as skipped, not as 0 findings. */
/** The Orchestrator data each rule joins. A rule runs only when every one of them was read by a finished crawl. */
const RULE_NEEDS = { "AI-RES-001": ["process", "asset"], "AI-RES-002": ["process", "asset"], "AI-RES-003": ["process", "queue"],
  "AI-RES-004": ["process", "asset"], "AI-RUN-001": ["process", "jobs"], "AI-RUN-002": ["process", "jobs"],
  "AI-LIB-001": ["process"], "AI-LIB-002": ["process"], "AI-DOC-001": ["process"], "AI-LNK-001": ["process", "queue"], "AI-LNK-002": ["process", "queue"] };
// A capped job list cannot show that a process is idle, nor its failure rate over the window.
const NEEDS_ALL_JOBS = new Set(["AI-RUN-001", "AI-RUN-002"]);

function skipReason(db, rid) {
  const needs = RULE_NEEDS[rid];
  if (!needs) return null;
  const meta = (k) => (db.one("SELECT value FROM meta WHERE key=?", k) || [null])[0];
  const started = meta("crawl_started");
  const finished = meta("crawl_finished");
  if (started && (!finished || finished < started)) return "the last crawl did not finish";
  for (const need of needs) {
    if (need === "jobs" ? jobsCurrent(db) : inventoryUsable(db, need)) continue;
    if (!started) return "no Orchestrator crawl in this index";
    const fl = meta("folders_locked");
    if (fl && need !== "jobs" && need !== "process") {
      try {
        const v = JSON.parse(fl);
        return v.locked ? `no access to ${v.locked} of ${v.total} folders` : `no access to folder ${S(v.folder)}`;
      } catch { /* fall through */ }
    }
    return need === "jobs" ? "jobs were not read by the last crawl" : `the ${need} list was incomplete in the last crawl`;
  }
  if (NEEDS_ALL_JOBS.has(rid) && meta("jobs_truncated")) return `job reading ${meta("jobs_truncated")}`;
  return null;
}

/** Run counts come from the latest crawl's job list (not a failed or skipped one). */
function jobsCurrent(db) {
  const flag = db.one("SELECT value FROM meta WHERE key='inventory_jobs_ok'");
  if (flag) return flag[0] === "1";
  return !!db.one("SELECT value FROM meta WHERE key='jobs_window_days'"); // indexes from before the flag existed
}

/** Was the Orchestrator inventory of this resource type read completely? */
function inventoryUsable(db, type) {
  const flag = db.one("SELECT value FROM meta WHERE key=?", `inventory_${type}_ok`);
  if (flag) return flag[0] === "1";
  return !!db.one(`SELECT 1 FROM ${type === "process" ? "process" : "orch_" + type} LIMIT 1`); // indexes from before the flag existed
}

/** Folder an activity names, resolved like Orchestrator does: "." and ".." are relative to the process's folder. */
function resolveFolder(processFolder, named) {
  const n = named.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!/^\.\.?(\/|$)/.test(n)) return n;
  const parts = String(processFolder || "").split("/").filter(Boolean);
  for (const seg of n.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

/** Resource checks that honour the folder an activity names (FolderPath), grouped per process and resource. */
function resourceRule(db, type, check) {
  if (!inventoryUsable(db, type)) return [];
  const inv = new Map();
  for (const [name, fpath, fkey] of db.rows(`SELECT name, folder_path, folder_key FROM orch_${type}`)) {
    const k = String(name || "").toLowerCase();
    if (!inv.has(k)) inv.set(k, []);
    inv.get(k).push({ path: String(fpath || ""), key: fkey });
  }
  const kinds = type === "queue" ? "('uses_queue')" : "('reads_asset','reads_credential')";
  const groups = new Map();
  for (const [pkg, ver, pkey, pfolder, pfkey, kind, value, norm, detail, file, line, via, epkg, ever] of db.rows(
    `SELECT e.root_package_id, e.root_version, p.key, p.folder_path, p.folder_key, e.kind, e.value, e.normalized, e.detail, e.file, e.line, e.via, e.package_id, e.version
     FROM process p JOIN v_edge_all e ON e.root_package_id=p.package_id AND e.root_version=p.version
     WHERE e.kind IN ${kinds} AND e.normalized <> '<dynamic>' ORDER BY p.key, e.file, e.line`)) {
    const named = (/folder=([^;]+)/.exec(detail || "") || [])[1]?.trim();
    const unknownFolder = named === DYN; // set at runtime: no claim about which folder
    const folder = named && !unknownFolder ? resolveFolder(pfolder, named) : null;
    const hits = inv.get(norm) || [];
    const where = [...new Set(hits.map((h) => h.path))].join(", ");
    let problem = null;
    if (check === "missing") {
      if (!hits.length) problem = "not found in any folder the crawl could see";
      else if (folder && !hits.some((h) => h.path.toLowerCase() === folder.toLowerCase())) problem = `not in folder '${folder}' named by the activity; exists in: ${where}`;
    } else if (hits.length && !folder && !unknownFolder && !hits.some((h) => h.key === pfkey)) {
      problem = `process folder ${S(pfolder)}; ${type} found in: ${where}`;
    }
    if (!problem) continue;
    const k = [pkey, kind, norm, problem].join("\u0000");
    // evidence from a library names the library, so readers (and SARIF) look in the right package
    const inLib = epkg !== pkg || ever !== ver ? ` (in ${epkg}@${ever})` : "";
    if (!groups.has(k)) groups.set(k, { row: [pkg, ver, pkey, value], kind, problem, pfolder, via, n: 0, first: `${file}${line ? ":" + line : ""}${inLib}` });
    groups.get(k).n++;
  }
  return [...groups.values()].map((g) => [...g.row,
    `kind=${g.kind}; ${g.problem}; process folder ${S(g.pfolder)}${g.via ? "; via " + g.via : ""}; ${g.n} references`, g.first]);
}

/** Queues with only one side of the handover among the indexed automations. */
function queueHandoverRule(db, side) {
  if (!inventoryUsable(db, "process")) return [];
  const gaps = packagesNotFullyRead(db);
  const caveat = side === "add"
    ? "no deployed automation reads it; it may be read outside UiPath, by a dynamic queue name, or by a package that could not be read"
    : "no deployed automation writes it; items may come from outside UiPath (API, other systems), a dynamic queue name, or a package that could not be read";
  // The same queue identity as the links: a reader of a queue with the same name in another folder is not a reader.
  const sides = queueSides(db);
  const mine = sides[side];
  const otherOf = queueIndex(sides[side === "add" ? "get" : "add"]);
  const groups = new Map();
  for (const e of mine) {
    // Any process on the other side counts, this one included: a process that writes and reads its own queue has no gap.
    if (otherOf(e).some((o) => sameQueue(e, o))) continue;
    const g = e.id ?? `name:?\u0000${e.norm}`;
    if (!groups.has(g)) groups.set(g, { keys: new Set(), names: new Set(), norm: e.norm, folder: e.folder, ev: e.ev });
    const x = groups.get(g);
    x.keys.add(e.key);
    x.names.add(e.name);
    if (cmpStr(e.ev, x.ev) < 0) x.ev = e.ev;
  }
  return [...groups.values()].sort((a, b) => cmpStr(a.norm, b.norm) || cmpStr(String(a.folder), String(b.folder))).map((g) => [null, null, [...g.keys].join(","), g.norm,
    `${side === "add" ? "written" : "read"} by ${[...g.names].sort(cmpStr).join(",")}` + (g.folder !== null ? ` in folder ${g.folder || "(none)"}` : "") +
    `; ${caveat}; ${gaps} packages not fully read`, g.ev]);
}

function restrictionRule(db, ctx) {
  const pol = ctx.restrictions;
  if (!pol) return [];
  const allowed = (value, section) => {
    const sec = pol[section] || {};
    const v = (value || "").toLowerCase();
    if ((sec.deny || []).some((p) => fnmatch(v, p.toLowerCase()))) return [false, "matches deny list"];
    const allow = sec.allow;
    if (allow !== undefined && allow !== null && !allow.some((p) => fnmatch(v, p.toLowerCase()))) return [false, "not on allow list"];
    return [true, ""];
  };
  const groups = new Map();
  for (const [pkg, ver, kind, value, norm, f, line, act, extractor] of db.rows(
    "SELECT package_id, version, kind, value, normalized, file, line, activity, extractor FROM edge " +
    "WHERE kind IN ('uses_application','targets_url','calls_api') AND normalized <> '<dynamic>' ORDER BY package_id, file, line")) {
    const section = kind === "uses_application" ? "applications" : "urls";
    const candidates = section === "applications" ? [norm] : [norm, (value || "").toLowerCase()];
    const verdicts = candidates.filter(Boolean).map((c) => allowed(c, section));
    const denied = verdicts.filter(([ok, w]) => !ok && w === "matches deny list").map(([, w]) => w);
    if (denied.length || (verdicts.length && verdicts.every(([ok]) => !ok))) {
      const why = denied.length ? denied[0] : verdicts[0][1];
      const k = [pkg, ver, norm, kind, why].join("\u0000");
      if (!groups.has(k)) groups.set(k, { key: [pkg, ver, norm, kind, why], n: 0, ex: new Set(), first: null });
      const g = groups.get(k);
      g.n++;
      g.ex.add(extractor);
      g.first = g.first || `${f}${line ? ":" + line : ""}${act ? " [" + act + "]" : ""}`;
    }
  }
  return [...groups.values()].map((g) => {
    const [pkg, ver, norm, kind, why] = g.key;
    return [pkg, ver, null, norm, `${kind} ${why}; ${g.n} occurrences; extractors ${[...g.ex].sort(cmpStr).join(", ")}`, g.first];
  });
}

/** Text from packages or the tenant, as one Markdown table cell or inline text: no markup, no line breaks, no HTML. */
function md(x) {
  return x === null || x === undefined ? "" : plainMarkdown(cut(String(x).replace(/\s+/g, " "), 300));
}

/** A value as inline code (outside tables), safe whatever backticks or line breaks it holds. */
function code(x) {
  const t = String(x ?? "").replace(/\s+/g, " ");
  const fence = "`".repeat(Math.max(0, ...[...t.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
  return `${fence}${/^`|`$/.test(t) ? ` ${t} ` : t}${fence}`;
}

/** A restriction file in the documented shape, or a refusal: a misspelt key must not pass as "nothing restricted". */
function readRestrictions(file) {
  let pol;
  try { pol = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { throw new Exit(`--restrictions ${file}: ${e.message}`); }
  const bad = (why) => { throw new Exit(`--restrictions ${file}: ${why}. Expected {"applications": {"allow": [...], "deny": [...]}, "urls": {...}} (references/findings.md).`); };
  if (!isObject(pol)) bad("not a JSON object");
  for (const k of Object.keys(pol)) if (!["applications", "urls"].includes(k)) bad(`unknown section '${k}'`);
  if (!Object.keys(pol).length) bad("no applications or urls section");
  for (const [k, sec] of Object.entries(pol)) {
    if (!isObject(sec)) bad(`'${k}' must be an object with allow and/or deny lists`);
    for (const l of Object.keys(sec)) if (!["allow", "deny"].includes(l)) bad(`unknown list '${k}.${l}'`);
    for (const l of ["allow", "deny"]) if (l in sec && !(Array.isArray(sec[l]) && sec[l].every((x) => typeof x === "string"))) bad(`'${k}.${l}' must be a list of patterns (leave it out instead of null)`);
  }
  return pol;
}

function cmdReview(a) {
  // Everything that can refuse the run is checked before findings are replaced.
  const restrictions = a.restrictions ? readRestrictions(a.restrictions) : null;
  const rp = fs.lstatSync(path.join(a.indexDir, "reports"), { throwIfNoEntry: false });
  if (rp && (rp.isSymbolicLink() || !rp.isDirectory())) throw new Exit(`${path.join(a.indexDir, "reports")} is a symbolic link or not a folder; refusing to write through it.`);
  const today = path.join(a.indexDir, "reports", `review-${now().slice(0, 10)}.md`);
  if (fs.lstatSync(today, { throwIfNoEntry: false })?.isDirectory()) throw new Exit(`${today} is a folder; refusing to replace it with a report. Move it and retry.`);
  const db = connect(a.indexDir, { lock: "review" });
  const ctx = {};
  if (restrictions) ctx.restrictions = restrictions;
  db.run("DELETE FROM finding");
  const ts = now();
  const procsByPkg = new Map();
  for (const [key, pkg, ver] of db.rows("SELECT key, package_id, version FROM process")) {
    const k = pkg + "\u0000" + ver;
    if (!procsByPkg.has(k)) procsByPkg.set(k, []);
    procsByPkg.get(k).push(key);
  }
  const counts = [];
  for (const [rid, sev, title, fn] of RULES) {
    const skipped = skipReason(db, rid);
    const rows = skipped ? [] : fn(db, ctx);
    for (const [pkg, ver, pkey, subject, detail, evidence] of rows) {
      db.run("INSERT INTO finding VALUES (?,?,?,?,?,?,?,?,?)", rid, sev, pkg, ver,
        pkey || (procsByPkg.get(pkg + "\u0000" + ver) || []).join(",") || null, subject, detail, evidence, ts);
    }
    counts.push([rid, sev, title, rows.length, skipped]);
  }
  db.commit();
  const out = path.join(indexSubdir(a.indexDir, "reports"), `review-${ts.slice(0, 10)}.md`);
  const w = [];
  w.push(`# Automation review — ${ts.slice(0, 10)}\n\n`);
  w.push("Generated by automation-index from the index database. Every row cites the file, line or " +
    "Orchestrator object it came from. Nothing in this report was written by a language model.\n\n");
  w.push(coverageText(db) + "\n\n## Findings by rule\n\n| Rule | Severity | Finding | Count |\n|---|---|---|---|\n");
  for (const [rid, sev, title, c, skipped] of counts) w.push(`| ${rid} | ${sev} | ${title} | ${skipped ? `skipped: ${md(skipped)}` : c} |\n`);
  for (const [rid, sev, title, c] of counts) {
    if (!c) continue;
    w.push(`\n## ${rid} — ${title} (${sev}, ${c})\n\n| Package | Process | Subject | Detail | Evidence |\n|---|---|---|---|---|\n`);
    for (const [pkg, ver, pk, subj, det, ev] of db.rows("SELECT package_id, version, process_key, subject, detail, evidence FROM finding WHERE rule=? LIMIT ?", rid, a.maxRows)) {
      let pname = "";
      if (pk) {
        const keys = pk.split(",");
        pname = db.rows(`SELECT name FROM process WHERE key IN (${keys.map(() => "?").join(",")})`, ...keys).map((r) => r[0]).join(", ");
      }
      w.push("| " + [pkg ? `${pkg}@${ver}` : "", pname, subj, det, ev].map(md).join(" | ") + " |\n");
    }
    if (c > a.maxRows) w.push(`\n_${c - a.maxRows} more rows: \`query "SELECT * FROM finding WHERE rule='${rid}'"\`_\n`);
  }
  writeReport(out, w.join(""));
  console.log(out);
}

// -------------------------------------------------------------------------- cards

/** Warnings that change how every count below must be read: an unfinished crawl, folders the crawl could not open. */
function crawlWarnings(db) {
  const meta = (k) => (db.one("SELECT value FROM meta WHERE key=?", k) || [null])[0];
  const out = [];
  const started = meta("crawl_started");
  const finished = meta("crawl_finished");
  if (started && (!finished || finished < started)) {
    out.push(`**Crawl started ${started} did not finish** (stopped during: ${md(meta("crawl_stage") || "unknown")}). ` +
      "Orchestrator data may be partial or from an earlier crawl; checks that need it are skipped.");
  }
  const access = folderAccessText(db, md);
  if (access) out.push(access);
  return out;
}

function coverageText(db) {
  const q = (sql) => db.one(sql)[0];
  const ext = "SELECT count(*) FROM coverage WHERE stage='extract' AND status";
  const lines = [
    "## Coverage", "",
    ...crawlWarnings(db).map((w) => `> ${w}\n`),
    `- Processes in Orchestrator: ${q("SELECT count(*) FROM process")}`,
    `- Packages indexed from source: ${q(ext + "='indexed'")}`,
    `- Packages without sources (compiled only): ${q(ext + "='compiled_only'")}`,
    `- Packages not readable (unsupported type or parse error): ${q(ext + " IN ('unsupported','parse_error')")}`,
    `- Packages read only partly (unreadable project.json or workflow, or files over the size limit): ${q(ext + "='partial'")}`,
    `- Downloads failed: ${q("SELECT count(*) FROM coverage WHERE stage='download' AND status='download_failed'")}`,
    `- Deployed processes whose package is not indexed: ${q("SELECT count(*) FROM process p WHERE NOT EXISTS (SELECT 1 FROM package k WHERE k.package_id=p.package_id AND k.version=p.version)")}`,
    `- Workflow Analyzer: ${q("SELECT count(*) FROM analyzer_run WHERE status='ok'")} analyzed, ${q("SELECT count(*) FROM analyzer_run WHERE status<>'ok'")} skipped or failed`,
  ];
  for (const k of ["crawl_tenant", "crawl_finished", "extract_finished", "jobs_window_days", "jobs_truncated"]) {
    const r = db.one("SELECT value FROM meta WHERE key=?", k);
    if (r) lines.push(`- ${k.replaceAll("_", " ")}: ${md(r[0])}`);
  }
  return lines.join("\n");
}

const EDGE_SECTIONS = [
  ["Applications", ["uses_application"]],
  ["URLs and APIs", ["targets_url", "calls_api"]],
  ["Assets and credentials", ["reads_asset", "reads_credential", "writes_asset", "writes_credential"]],
  ["Queues", ["uses_queue", "uses_test_data_queue"]],
  ["Storage buckets", ["uses_bucket"]],
  ["Processes invoked", ["invokes_process"]],
  ["Integration Service connections", ["uses_connection"]],
  ["Databases", ["uses_database"]],
  ["Email", ["sends_email_to_domain", "uses_mail_server"]],
  ["Code executed", ["runs_code"]],
  ["UI technologies", ["ui_technology"]],
  ["Files", ["uses_file"]],
];

const CARD_MARK = "> Generated from the automation index.";

function cardFor(db, indexDir, pkg, ver, proc = null) {
  const out = [];
  const k = db.objects("SELECT * FROM package WHERE package_id=? AND version=?", pkg, ver)[0] || {};
  const get = (x) => (k[x] === undefined ? null : k[x]);
  out.push(`# ${md(proc ? proc.name : pkg)}\n`);
  out.push(CARD_MARK + " Facts below cite their source; nothing here is written by a language model unless marked **AI summary**.\n");
  out.push("| Property | Value |\n|---|---|");
  const rows = [["Package", `${pkg}@${ver}`], ["Folder", proc ? proc.folder_path : "—"],
    ["Process type", proc ? proc.process_type : get("output_type")],
    ["Target framework", get("target_framework")], ["Studio version", get("studio_version")],
    ["Expression language", get("expression_language")], ["Sources in package", get("has_sources") ? "yes" : "**no**"],
    ["Solution", get("solution")], ["Framework", get("framework")], ["Read from", get("origin") === "source" ? get("file_path") : get("origin")],
    ["Description", get("description")]];
  for (const [name, val] of rows) out.push(`| ${name} | ${md(val) || "—"} |`);
  out.push("");
  if (proc) {
    const js = db.one("SELECT sum(runs), sum(runs_30d), sum(faulted), max(last_run), max(last_success), max(window_days) FROM job_summary WHERE process_key=upper(?)", proc.key);
    out.push("## Runtime\n");
    if (!jobsCurrent(db)) {
      out.push("- Run counts unknown: the last crawl did not read jobs" + (js && js[0] ? ` (an earlier crawl counted ${md(S(js[0]))} runs in ${md(S(js[5]))} days)` : "") + ".");
    } else if (js && js[0]) {
      out.push(`- Runs in last ${md(S(js[5]))} days: ${md(S(js[0]))} (${md(S(js[1]))} in last 30), faulted: ${md(S(js[2]))}`);
      out.push(`- Last run: ${md(S(js[3]))}; last success: ${md(js[4] || "never")}`);
    } else {
      out.push("- No runs in the job window, or jobs were not crawled.");
    }
    const ids = db.rows("SELECT local_account, host_machine, orchestrator_identity, runs, last_seen FROM job_identity WHERE process_key=upper(?) ORDER BY runs DESC", proc.key);
    if (ids.length) {
      out.push(jobsCurrent(db) ? `- Identities seen (${ids.length}):` : `- Identities seen by an earlier crawl (${ids.length}; the last crawl did not read jobs):`);
      for (const [la, hm, oi, r, ls] of ids) out.push(`  - account ${code(la || "?")}` + (oi ? ` / Orchestrator ${code(oi)}` : "") + ` on ${code(hm || "?")} — ${S(r)} runs, last ${md(ls)}`);
    }
    if (!inventoryUsable(db, "trigger")) out.push("- Triggers unknown: the last crawl did not read the trigger list; any listed below are from an earlier crawl.");
    for (const [tt, nm, en] of db.rows("SELECT trigger_type, name, enabled FROM orch_trigger WHERE process_key=? OR (process_name=? AND folder_key=?)", proc.key, proc.name, proc.folder_key)) {
      out.push(`- Trigger: ${md(tt)} ${code(S(nm))} (${en ? "enabled" : "disabled"})`);
    }
    out.push("");
    const up = db.rows("SELECT from_name, via, resource, from_evidence FROM process_link WHERE to_key=? ORDER BY from_name", proc.key);
    const down = db.rows("SELECT to_name, via, resource, from_evidence FROM process_link WHERE from_key=? ORDER BY to_name", proc.key);
    if (up.length || down.length) {
      out.push("## Linked automations\n\n| Direction | Automation | Via | Resource | Evidence |\n|---|---|---|---|---|");
      for (const [n, via, res, ev] of up) out.push(`| upstream (feeds this) | ${md(n)} | ${md(via)} | ${md(res)} | ${md(ev)} |`);
      for (const [n, via, res, ev] of down) out.push(`| downstream (fed by this) | ${md(n)} | ${md(via)} | ${md(res)} | ${md(ev)} |`);
      out.push("");
    }
  }
  for (const [heading, kinds] of EDGE_SECTIONS) {
    const rows2 = db.rows(`SELECT kind, normalized, min(value), group_concat(DISTINCT extractor), count(*),
        min(file || COALESCE(':' || line, '')), max(static), min(confidence), group_concat(DISTINCT NULLIF(via,''))
      FROM v_edge_all WHERE root_package_id=? AND root_version=? AND kind IN (${kinds.map(() => "?").join(",")})
      GROUP BY kind, normalized ORDER BY kind, normalized`, pkg, ver, ...kinds);
    if (!rows2.length) continue;
    out.push(`## ${heading}\n\n| Kind | Value | Evidence | Count | Extractors | Confidence | Via library |\n|---|---|---|---|---|---|---|`);
    for (const [kind, norm, val, exs, cnt, ev, stat, conf, via] of rows2) {
      const shown = norm === DYN ? val : kind === "uses_application" ? norm : val;
      out.push(`| ${md(kind)} | ${md(shown)}${!stat ? " _(dynamic)_" : ""} | ${md(ev)} | ${cnt} | ${md(exs)} | ${md(conf)} | ${md(via) || ""} |`);
    }
    out.push("");
  }
  const docs = db.rows("SELECT path, kind, format, template, title FROM document WHERE package_id=? AND version=? ORDER BY template, kind, path", pkg, ver);
  if (docs.length) {
    out.push("## Documentation\n\nAuthor-written intent: use it for purpose and context, and check every claim against the facts above.\n\n| Kind | Document | Format | Title |\n|---|---|---|---|");
    for (const [pth, kind, fmt, tpl, title] of docs) out.push(`| ${tpl ? "template (not project-specific)" : kind} | ${md(pth)} | ${md(fmt)} | ${md(title)} |`);
    out.push("");
  }
  const deps = db.rows(`SELECT dep_name, dep_spec, is_activity_pack, (SELECT status FROM coverage c WHERE c.package_id=d.dep_name
      AND c.version=d.dep_version AND c.stage='extract') FROM dependency d WHERE package_id=? AND version=? ORDER BY is_activity_pack, dep_name`, pkg, ver);
  if (deps.length) {
    out.push("## Dependencies\n\n| Package | Version | Kind | Indexed |\n|---|---|---|---|");
    for (const [n, s, ap, stt] of deps) out.push(`| ${md(n)} | ${md(s)} | ${ap ? "activity pack" : "library"} | ${md(stt) || (ap ? "—" : "not indexed")} |`);
    out.push("");
  }
  const wf = db.one("SELECT count(*), sum(reachable=1), sum(reachable=0), sum(reachable IS NULL), sum(activities) FROM workflow WHERE package_id=? AND version=? AND kind<>'compiled'", pkg, ver);
  const cw = db.one("SELECT count(*) FROM workflow WHERE package_id=? AND version=? AND kind='compiled'", pkg, ver)[0];
  if (cw) out.push(`## Workflows\n\n- ${cw} workflow names recovered from the compiled assembly (no source to read; activities and reachability unknown)\n`);
  if (wf && wf[0]) {
    out.push(`## Workflows\n\n- ${wf[0]} files, ${wf[4] || 0} activities; reachable from entry points: ${wf[1] || 0}, unreachable: ${wf[2] || 0}, unknown (dynamic invokes or coded): ${wf[3] || 0}`);
    const eps = db.rows("SELECT DISTINCT path FROM entry_point WHERE package_id=? AND version=?", pkg, ver).map((r) => r[0]);
    if (eps.length) out.push("- Entry points: " + eps.map(code).join(", "));
    out.push("");
  }
  const ar = db.one("SELECT status, errors, warnings, detail FROM analyzer_run WHERE package_id=? AND version=?", pkg, ver);
  if (ar) {
    out.push("## Workflow Analyzer\n");
    out.push(ar[0] === "ok" ? `- ${ar[0]}: ${S(ar[1])} errors, ${S(ar[2])} warnings` : `- ${md(ar[0])}: ${md(ar[3])}`);
    out.push("");
  }
  const fnd = db.rows("SELECT rule, severity, subject, detail FROM finding WHERE package_id=? AND version=? ORDER BY CASE severity WHEN 'Critical' THEN 0 WHEN 'Warning' THEN 1 ELSE 2 END LIMIT 40", pkg, ver);
  if (fnd.length) {
    out.push("## Findings\n\n| Rule | Severity | Subject | Detail |\n|---|---|---|---|");
    for (const r of fnd) out.push("| " + r.map(md).join(" | ") + " |");
    out.push("");
  }
  const s = db.one("SELECT model, text, source_sha256, written_at, review FROM ai_summary WHERE package_id=? AND version=?", pkg, ver);
  if (s) {
    const stale = s[2] !== get("sha256");
    let checked = 0;
    try {
      checked = new Set(reviewRows(String(s[4] || "")).map((r) => claimKey(r.claim))).size;
    } catch { /* stored before reviews were parsed */ }
    out.push(`## AI summary (non-authoritative${stale ? "; STALE — package changed since" : ""})\n`);
    out.push(`_Written by ${plainMarkdown(s[0])} on ${md(s[3])}. Review supplied by the model: ${checked} claims, evidence locations checked by automation-index. ` +
      "No person has checked it. Verify against the facts above before relying on it._\n");
    for (const line of splitlines(String(s[1]).trim())) out.push(line.trim() ? `> ${plainMarkdown(line)}` : ">");
    out.push("");
  }
  out.push("## Provenance\n");
  for (const [stg, stt, det] of db.rows("SELECT stage, status, detail FROM coverage WHERE package_id=? AND version=?", pkg, ver)) {
    out.push(`- ${md(stg)}: ${md(stt)}` + (det ? ` — ${md(det)}` : ""));
  }
  const tree = `src/${srcDirName(pkg, ver)}/`;
  const shown = fs.existsSync(path.join(indexDir, tree)) ? `\`${tree}\`` : "none (this package type is not copied as source)";
  out.push(`- Source tree: ${shown}; extractor v${md(get("extractor_version") ?? "?")}; indexed ${md(S(get("indexed_at")))}`);
  return out.join("\n") + "\n";
}

function cmdCards(a) {
  const db = connect(a.indexDir, { lock: "cards" });
  // Everything is checked before anything is removed: INDEX.md must be one this tool wrote, and only the cards listed
  // in the manifest of the previous run are removed. Other files in cards/ are left alone.
  const indexMd = path.join(a.indexDir, "INDEX.md");
  const ist = fs.lstatSync(indexMd, { throwIfNoEntry: false });
  if (ist && (!ist.isFile() || !/^# Automation index\n/.test(fs.readFileSync(indexMd, "utf8").slice(0, 40)))) {
    throw new Exit(`${indexMd} was not written by this tool; refusing to replace it. Move it and retry.`);
  }
  const d = indexSubdir(a.indexDir, "cards");
  const manifest = path.join(d, ".cards-written");
  const cardName = (f) => /^[^./\\][^/\\]*\.md$/.test(f); // a plain file name in cards/: no folders, no "..", no hidden files
  const isCardFile = (f) => {
    const st = fs.lstatSync(path.join(d, f), { throwIfNoEntry: false });
    if (!st) return false;
    if (st.isSymbolicLink()) return true; // a link is removed, never followed
    return st.isFile() && fs.readFileSync(path.join(d, f), "utf8").split("\n", 4).slice(0, 3).some((l) => l.startsWith(CARD_MARK));
  };
  // Only files that are cards (they start with the card line) and that the last run listed are removed; without a
  // manifest (an older version), any card file is. A folder, or a file someone else wrote, is never removed.
  const mst = fs.lstatSync(manifest, { throwIfNoEntry: false });
  if (mst && !mst.isFile()) throw new Exit(`${manifest} is not a file this tool wrote; move it and retry.`);
  const listed = mst && mst.isFile() ? fs.readFileSync(manifest, "utf8").split("\n").filter(cardName) : fs.readdirSync(d).filter(cardName);
  const previous = listed.filter(isCardFile);
  const pending = [];
  const used = new Set();
  // Two automations whose names sanitize alike ("A__B" in "C", "A" in "B__C") get distinct files.
  const writeCard = (fn, text, key) => {
    let name = fn;
    for (let i = 0; used.has(name.toLowerCase()); i++) {
      name = fn.replace(/\.md$/, `_${crypto.createHash("sha1").update(`${key}\u0000${i}`, "utf8").digest("hex").slice(0, 8)}.md`);
    }
    used.add(name.toLowerCase());
    pending.push([name, text]);
    return name;
  };
  const index = ["# Automation index\n", coverageText(db), "", "## Automations\n", "| Automation | Folder | Package | Sources | Runs | Card |", "|---|---|---|---|---|---|"];
  const done = new Set();
  const runsOk = jobsCurrent(db);
  for (const proc of db.objects("SELECT * FROM process ORDER BY folder_path, name")) {
    const fn = writeCard(safeName(`${proc.folder_path || "nofolder"}__${proc.name}`) + ".md", cardFor(db, a.indexDir, proc.package_id, proc.version, proc), proc.key);
    done.add(proc.package_id + "\u0000" + proc.version);
    const hs = db.one("SELECT has_sources FROM package WHERE package_id=? AND version=?", proc.package_id, proc.version);
    const runs = runsOk ? db.one("SELECT sum(runs) FROM job_summary WHERE process_key=upper(?)", proc.key)[0] || 0 : "unknown";
    index.push(`| ${md(proc.name)} | ${md(proc.folder_path)} | ${md(proc.package_id)}@${md(proc.version)} | ${hs === null ? "—" : hs[0] ? "yes" : "no"} | ${runs} | [card](cards/${fn}) |`);
  }
  const rest = db.rows("SELECT package_id, version, kind FROM package ORDER BY kind, package_id").filter((r) => !done.has(r[0] + "\u0000" + r[1]));
  if (rest.length) {
    index.push("", "## Packages not deployed as a process (libraries, supplied packages, source folders)\n", "| Package | Kind | Card |", "|---|---|---|");
    for (const [pkg, ver, kind] of rest) {
      const fn = writeCard(safeName(`pkg__${pkg}@${ver}`) + ".md", cardFor(db, a.indexDir, pkg, ver), `${pkg}@${ver}`);
      index.push(`| ${md(pkg)}@${md(ver)} | ${S(kind)} | [card](cards/${fn}) |`);
    }
  }
  index.push("", "## Most shared resources\n", "Where a change spreads furthest. Run `impact --kind KIND --name NAME` for one of them.\n", mostSharedMarkdown(mostShared(db, 15)));
  // Every name is checked before anything is removed: a name held by something that is not an old card stops the run.
  const old = new Set(previous);
  for (const [fn] of pending) {
    if (fs.lstatSync(path.join(d, fn), { throwIfNoEntry: false }) && !old.has(fn) && !isCardFile(fn)) {
      throw new Exit(`${path.join(d, fn)} exists and is not a card this tool wrote; move it and retry.`);
    }
  }
  for (const f of previous) removeEntry(path.join(d, f));
  removeEntry(manifest);
  for (const [fn, text] of pending) {
    removeEntry(path.join(d, fn)); // an old card of the same name (checked above), or a link: replaced, never written through
    fs.writeFileSync(path.join(d, fn), text, { encoding: "utf8", flag: "wx" });
  }
  fs.writeFileSync(manifest, pending.map(([fn]) => fn).join("\n") + "\n", { encoding: "utf8", flag: "wx" });
  removeEntry(indexMd);
  fs.writeFileSync(indexMd, index.join("\n") + "\n", { encoding: "utf8", flag: "wx" });
  console.log(path.join(a.indexDir, "INDEX.md"));
}

// ---------------------------------------------------------------------- landscape

/** Systems an automation works with, as landscape groups: [label, edge kinds]. */
const LANDSCAPE_SYSTEMS = [
  ["connector", ["uses_connection"]],
  ["application", ["uses_application"]],
  ["web host", ["targets_url", "calls_api"]],
  ["database", ["uses_database"]],
  ["email domain", ["sends_email_to_domain"]],
];

/** Why run counts cannot rank the processes, or null when they can. */
function runDataGap(db) {
  if (!db.one("SELECT 1 FROM meta WHERE key='crawl_started'")) return "no Orchestrator crawl in this index";
  if (!inventoryUsable(db, "process")) {
    return "the last crawl could not read the process list" + (db.one("SELECT 1 FROM process LIMIT 1") ? "; the processes shown are from an earlier crawl" : "");
  }
  if (!jobsCurrent(db)) {
    let failed = false;
    try {
      failed = JSON.parse((db.one("SELECT value FROM meta WHERE key='crawl_errors'") || ["[]"])[0]).some((e) => String(e).startsWith("jobs list"));
    } catch { /* unreadable error list */ }
    if (failed) return "the jobs list failed in the last crawl; `status` shows the error";
    return skipReason(db, "AI-RUN-001") || "jobs were not read by the last crawl";
  }
  return null;
}

/** Calendar months from `from` to `to`, both YYYY-MM, inclusive. */
function monthRange(from, to) {
  const out = [];
  let [y, m] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  while ((y < ty || (y === ty && m <= tm)) && out.length < 1200) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}

/** The automation landscape: what is automated, which systems it touches, and which processes run most. */
function landscapeData(db, top) {
  const meta = (k) => (db.one("SELECT value FROM meta WHERE key=?", k) || [null])[0];
  const gap = runDataGap(db);
  const hasRuns = gap === null;
  // A crawl that read the process list says what is deployed, even when that is nothing; old packages are not
  // listed instead. Without a usable list, earlier rows are used, and with none, the indexed packages.
  const procListOk = !!meta("crawl_started") && inventoryUsable(db, "process");
  const deployed = procListOk || !!db.one("SELECT 1 FROM process LIMIT 1");
  const runs = new Map();
  if (hasRuns) {
    for (const [k, r, r30, f, ok, last] of db.rows("SELECT process_key, sum(runs), sum(runs_30d), sum(faulted), sum(successful), max(last_run) FROM job_summary WHERE process_key <> '' GROUP BY process_key")) {
      runs.set(k, { runs: r || 0, runs_30d: r30 || 0, faulted: f || 0, successful: ok || 0, last_run: last });
    }
  }
  const status = "(SELECT status FROM coverage c WHERE c.package_id = k.package_id AND c.version = k.version AND c.stage = 'extract')";
  // One unit per deployed process; without a crawl, one per indexed package that is not a library.
  const units = deployed
    ? db.objects(`SELECT p.key, p.name, p.folder_path, p.process_type AS type, p.package_id, p.version,
        COALESCE(NULLIF(p.description, ''), k.description) AS description, ${status} AS read_status
        FROM process p LEFT JOIN package k ON k.package_id = p.package_id AND k.version = p.version`)
    : db.objects(`SELECT k.package_id || '@' || k.version AS key, COALESCE(NULLIF(k.project_name, ''), k.package_id) AS name, NULL AS folder_path,
        k.output_type AS type, k.package_id, k.version, k.description, ${status} AS read_status FROM package k
        WHERE k.kind <> 'library' AND COALESCE(k.output_type, '') <> 'Library'`);
  const kindLabel = {};
  for (const [label, kinds] of LANDSCAPE_SYSTEMS) for (const k of kinds) kindLabel[k] = label;
  const sysByPkg = new Map();
  // Facts reached through a stale package (its last read failed) are left out: the automation's own, a library's,
  // or anything found through a library whose dependency list is from an earlier read.
  const stale = new Set(db.rows("SELECT package_id || '@' || version FROM coverage WHERE stage = 'extract' AND status = 'stale'").map((r) => r[0]));
  // The packages each automation reaches through current (not stale) packages only, resolved as refreshClosure does,
  // so a system reachable through a stale library and through a current one is kept.
  const byId = new Map();
  for (const [id, v] of db.rows("SELECT package_id, version FROM package")) {
    const k = String(id).toLowerCase();
    if (!byId.has(k)) byId.set(k, []);
    byId.get(k).push(`${id}@${v}`);
  }
  const depsOfPkg = new Map();
  for (const [id, v, dn, dv] of db.rows("SELECT package_id, version, dep_name, dep_version FROM dependency WHERE is_activity_pack = 0")) {
    const c = byId.get(String(dn).toLowerCase()) || [];
    const hit = c.find((x) => dv !== null && x.endsWith("@" + dv)) || c.find((x) => /@source/.test(x));
    if (!hit) continue;
    const k = `${id}@${v}`;
    if (!depsOfPkg.has(k)) depsOfPkg.set(k, []);
    depsOfPkg.get(k).push(hit);
  }
  const freshFrom = new Map();
  const fresh = (root) => {
    if (!freshFrom.has(root)) {
      const seen = new Set();
      const todo = stale.has(root) ? [] : [root];
      while (todo.length) {
        const x = todo.pop();
        if (seen.has(x)) continue;
        seen.add(x);
        for (const y of depsOfPkg.get(x) || []) if (!stale.has(y) && !seen.has(y)) todo.push(y);
      }
      freshFrom.set(root, seen);
    }
    return freshFrom.get(root);
  };
  for (const [pkg, ver, kind, norm, via, epkg, ever] of db.rows(`SELECT DISTINCT e.root_package_id, e.root_version, e.kind, e.normalized, e.via, e.package_id, e.version FROM v_edge_all e
      WHERE e.kind IN (${Object.keys(kindLabel).map((k) => `'${k}'`).join(",")}) AND e.normalized NOT IN ('', '${DYN}') AND e.confidence <> 'low'`)) {
    if (stale.size && !fresh(`${pkg}@${ver}`).has(`${epkg}@${ever}`)) continue;
    const k = pkg + "\u0000" + ver;
    if (!sysByPkg.has(k)) sysByPkg.set(k, new Map());
    sysByPkg.get(k).set(kindLabel[kind] + "\u0000" + norm, [kindLabel[kind], norm]);
  }
  const order = Object.fromEntries(LANDSCAPE_SYSTEMS.map(([l], i) => [l, i]));
  const nameCount = new Map();
  for (const u of units) nameCount.set(u.name, (nameCount.get(u.name) || 0) + 1);
  for (const u of units) {
    u.name = u.name || "(no name)";
    // Names alone do not tell two automations apart: add the folder, or the package without a crawl.
    u.label = nameCount.get(u.name) > 1 ? `${u.name} (${deployed ? u.folder_path || "no folder" : u.package_id + "@" + u.version})` : u.name;
    const r = runs.get(u.key) || { runs: 0, runs_30d: 0, faulted: 0, successful: 0, last_run: null };
    Object.assign(u, hasRuns ? r : { runs: null, runs_30d: null, faulted: null, successful: null, last_run: null });
    u.systems = [...(sysByPkg.get(u.package_id + "\u0000" + u.version) || new Map()).values()] // stale edges are left out above
      .sort((a, b) => order[a[0]] - order[b[0]] || cmpStr(a[1], b[1])).map(([kind, name]) => ({ kind, name }));
  }
  const byRuns = (a, b) => hasRuns ? (b.runs - a.runs) || (b.runs_30d - a.runs_30d) || cmpStr(a.label, b.label) || cmpStr(a.key, b.key)
    : cmpStr(a.folder_path || "", b.folder_path || "") || cmpStr(a.label, b.label) || cmpStr(a.key, b.key);
  units.sort(byRuns);

  /** Group units by a key; rank groups by runs (when known), then by how many automations they hold. */
  const group = (keysOf) => {
    const g = new Map();
    for (const u of units) {
      const seen = new Set();
      for (const [id, fields] of keysOf(u)) {
        if (seen.has(id)) continue; // one automation counts once per group
        seen.add(id);
        if (!g.has(id)) g.set(id, { ...fields, automations: 0, runs: hasRuns ? 0 : null, active_30d: hasRuns ? 0 : null, top: [] });
        const e = g.get(id);
        e.automations++;
        if (hasRuns) { e.runs += u.runs; e.active_30d += u.runs_30d > 0 ? 1 : 0; }
        e.top.push(u);
      }
    }
    const out = [...g.values()];
    for (const e of out) e.top = e.top.sort(byRuns).slice(0, 3).map((u) => u.label);
    return out.sort((a, b) => (hasRuns ? b.runs - a.runs : 0) || (b.automations - a.automations) || cmpStr(String(a.name), String(b.name)));
  };
  const systems = group((u) => u.systems.map((s) => [s.kind + "\u0000" + s.name, { kind: s.kind, name: s.name }]));
  const folders = deployed ? group((u) => [[u.folder_path || "", { name: u.folder_path || "" }]]) : [];
  const depsOf = new Map();
  for (const [pkg, ver, name, dv, spec, ap] of db.rows(`SELECT DISTINCT package_id, version,
      COALESCE((SELECT k.package_id FROM package k WHERE lower(k.package_id) = lower(d.dep_name) LIMIT 1), d.dep_name), dep_version, dep_spec, is_activity_pack FROM dependency d`)) {
    const k = pkg + "\u0000" + ver;
    if (!depsOf.has(k)) depsOf.set(k, []);
    depsOf.get(k).push({ name, version: dv || spec, activity_pack: !!ap });
  }
  const depsOfUnit = (u, activity) => (depsOf.get(u.package_id + "\u0000" + u.version) || []).filter((d) => d.activity_pack === activity);
  const packs = (activity) => {
    const vers = new Map();
    for (const u of units) for (const d of depsOfUnit(u, activity)) {
      const k = d.name.toLowerCase();
      if (!vers.has(k)) vers.set(k, new Set());
      if (d.version) vers.get(k).add(d.version);
    }
    return group((u) => depsOfUnit(u, activity).map((d) => [d.name.toLowerCase(), { name: d.name }]))
      .map((e) => ({ ...e, versions: [...vers.get(e.name.toLowerCase())].sort(cmpStr) }));
  };
  const since = meta("jobs_since");
  const crawled = meta("crawl_started");
  let months = [];
  if (hasRuns) {
    const got = new Map(db.objects(`SELECT month, sum(runs) AS runs, sum(faulted) AS faulted,
        count(DISTINCT CASE WHEN process_key IN (SELECT key FROM process) THEN process_key END) AS automations
        FROM job_month GROUP BY month`).map((m) => [m.month, m]));
    // Every month of the window gets a row, so a month with no runs is not mistaken for one outside it.
    const until = meta("jobs_until") || crawled; // when the jobs were read; older indexes have only the crawl start
    const span = since && until ? monthRange(since.slice(0, 7), until.slice(0, 7)) : [];
    const all = [...new Set([...span, ...got.keys()])].sort(cmpStr);
    // An index crawled before runs per month were kept has run counts and no months: show none rather than zeros.
    const anyRuns = !!db.one("SELECT 1 FROM job_summary LIMIT 1");
    if (got.size || !anyRuns) months = all.map((m) => got.get(m) || { month: m, runs: 0, faulted: 0, automations: 0 });
    const last = all.at(-1);
    for (const m of months) {
      const parts = [];
      if (since && m.month === since.slice(0, 7)) parts.push("from " + since.slice(0, 10));
      if (until && m.month === last) parts.push("to " + until.slice(0, 10));
      if (parts.length) m.partial = parts.join(" ");
    }
  }
  const count = (sql) => db.one(sql)[0];
  const typeCounts = {};
  for (const u of units) typeCounts[u.type || "unknown"] = (typeCounts[u.type || "unknown"] || 0) + 1;
  const readAs = (u) => ({ indexed: "source", partial: "partial", compiled_only: "compiled", stale: "stale" })[u.read_status] || (u.read_status ? "unreadable" : "missing");
  const windowDays = hasRuns ? Number(meta("jobs_window_days")) || null : null;
  const truncated = hasRuns && !!meta("jobs_truncated");
  const totals = {
    automations: units.length, deployed, by_type: typeCounts,
    folders: deployed ? new Set(units.map((u) => u.folder_path || "")).size : null,
    read_from_source: units.filter((u) => readAs(u) === "source").length,
    read_partly: units.filter((u) => readAs(u) === "partial").length,
    stale: units.filter((u) => readAs(u) === "stale").length,
    compiled_only: units.filter((u) => readAs(u) === "compiled").length,
    not_readable: units.filter((u) => readAs(u) === "unreadable").length,
    not_indexed: units.filter((u) => readAs(u) === "missing").length,
    runs: hasRuns ? units.reduce((t, u) => t + u.runs, 0) : null,
    runs_no_process: hasRuns ? count("SELECT COALESCE(sum(runs), 0) FROM job_summary WHERE process_key = ''") : null,
    runs_not_deployed: hasRuns ? count("SELECT COALESCE(sum(runs), 0) FROM job_summary WHERE process_key <> '' AND process_key NOT IN (SELECT key FROM process)") : null,
    window_days: windowDays,
    recent_days: windowDays ? Math.min(30, windowDays) : null,
    counts_are_bounds: truncated,
    active_recent: hasRuns ? units.filter((u) => u.runs_30d > 0).length : null,
    not_run_in_window: hasRuns ? units.filter((u) => u.runs === 0).length : null,
    accounts_seen: hasRuns ? count("SELECT count(DISTINCT local_account) FROM job_identity WHERE COALESCE(local_account, '') <> '' AND process_key <> ''") : null,
    host_machines_seen: hasRuns ? count("SELECT count(DISTINCT host_machine) FROM job_identity WHERE COALESCE(host_machine, '') <> '' AND process_key <> ''") : null,
    machines: inventoryUsable(db, "machine") ? count("SELECT count(*) FROM orch_machine") : null,
    linked_pairs: count("SELECT count(*) FROM (SELECT DISTINCT from_key, to_key FROM process_link)"),
    systems: systems.length,
  };
  for (const u of units) {
    u.read = readAs(u);
    delete u.read_status;
  }
  const notes = [...crawlWarnings(db)];
  if (gap) notes.push(`Run counts are not available (${gap}), so automations are listed by ${deployed ? "folder and " : ""}name, not by how often they run.`);
  else if (truncated) notes.push(`Job reading ${meta("jobs_truncated")}: automations that look idle may have run.`);
  if (hasRuns && !months.length && totals.runs) notes.push("Runs per month were not recorded by the crawl that read these jobs; crawl again to add them.");
  const procListFailed = !!crawled && !inventoryUsable(db, "process");
  if (!deployed) notes.push(procListFailed ? "The process list could not be read, so each indexed package that is not a library is listed as one automation instead."
    : "No deployed processes in this index: each indexed package that is not a library counts as one automation.");
  else if (procListOk && !units.length) notes.push("The last crawl found no deployed processes in the folders it could read.");
  if (!units.length && !crawled) notes.push("This index holds no automations yet: run `crawl` and `extract`, or `extract --source` or `--nupkg`.");
  const rows = { automations: units, systems, folders, activity_packages: packs(true), libraries: packs(false) };
  const more = {};
  for (const [k, v] of Object.entries(rows)) more[k] = Math.max(0, v.length - top);
  return {
    generated_at: now(), crawled_at: crawled, jobs_since: hasRuns ? since : null, ranked_by: hasRuns ? "runs" : "name", notes, totals, months,
    automations: rows.automations.slice(0, top).map(({ package_id, version, ...u }) => ({ ...u, package: `${package_id}@${version}` })),
    systems: systems.slice(0, top), folders: folders.slice(0, top),
    activity_packages: rows.activity_packages.slice(0, top), libraries: rows.libraries.slice(0, top), more,
  };
}

function landscapeMarkdown(d) {
  const t = d.totals;
  const n = (x) => (x === null || x === undefined || x === "" ? "—" : String(x));
  /** A table cell: Markdown and line breaks escaped, long text cut with an ellipsis. */
  const cell = (x, max = 300) => {
    let raw = n(x).replace(/\s+/g, " ").trim();
    if (Array.from(raw).length > max) raw = cut(raw, max - 1) + "…";
    return plainMarkdown(raw);
  };
  const runsOn = d.ranked_by === "runs";
  const rd = t.recent_days;
  const bound = (x, word) => (t.counts_are_bounds ? `${word} ${x}` : x);
  const o = ["# Automation landscape\n",
    "Generated by automation-index from the index database: what is automated, which systems it works with, " +
    (runsOn ? "and which automations run most. " : "and how it is organised. ") + "Nothing here was written by a language model.\n",
    `Page generated ${d.generated_at.slice(0, 10)}` + (d.crawled_at ? `; last Orchestrator crawl ${d.crawled_at.slice(0, 10)}` : "") +
    (d.jobs_since ? `; runs counted from ${d.jobs_since.slice(0, 10)}` : "") + ".\n"];
  for (const w of d.notes) o.push(`> ${w}\n`);
  o.push("## At a glance\n", "| Measure | Value |", "|---|---|");
  const others = [t.runs_no_process ? `${t.runs_no_process} with no process (debug runs)` : "",
    t.runs_not_deployed ? `${t.runs_not_deployed} of processes no longer deployed` : ""].filter(Boolean);
  const rows = [
    [t.deployed ? "Deployed processes" : "Automations (indexed packages)", t.automations],
    ["By type", Object.entries(t.by_type).sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0])).map(([k, v]) => `${k} ${v}`).join(", ") || "—"],
    ...(t.deployed ? [["Folders with processes", t.folders]] : []),
    ["Read from source / partly / compiled only / not readable / stale / not indexed",
      `${t.read_from_source} / ${t.read_partly} / ${t.compiled_only} / ${t.not_readable} / ${t.stale} / ${t.not_indexed}`],
    ["Systems worked with (connectors, applications, web hosts, databases, email domains)", t.systems],
    ...(runsOn ? [[`Runs in the last ${n(t.window_days)} days`, bound(t.runs, "at least") + (others.length ? ` (plus ${others.join(" and ")})` : "")],
      [`Automations run in the last ${rd} days`, `${bound(t.active_recent, "at least")} of ${t.automations}`],
      [`Automations not run in the last ${n(t.window_days)} days`, bound(t.not_run_in_window, "at most")],
      ["Accounts seen running jobs (debug runs left out)", t.accounts_seen], ["Host machines seen running jobs", t.host_machines_seen]] : []),
    ...(t.machines !== null ? [["Machines in Orchestrator", t.machines]] : []),
    ["Automations linked to each other (pairs, via a queue or a call)", t.linked_pairs],
  ];
  for (const [k, v] of rows) o.push(`| ${cell(k)} | ${cell(v)} |`);
  o.push("");
  if (d.months.length) {
    o.push("## Runs per month\n", "All runs in the month, including debug runs and runs of processes no longer deployed. " +
      "Automations run counts deployed processes only.\n", "| Month | Runs | Faulted | Automations run |", "|---|---|---|---|");
    for (const m of d.months) o.push(`| ${m.month}${m.partial ? ` (${m.partial})` : ""} | ${m.runs} | ${m.faulted} | ${m.automations} |`);
    o.push("");
  }
  const more = (k, what) => { if (d.more[k]) o.push(`_${d.more[k]} more ${what}: rerun with a larger \`--top\`._\n`); };
  const where = t.deployed ? "Folder" : "Package";
  o.push(runsOn ? "## Automations, most run first\n" : "## Automations\n");
  if (runsOn) o.push("Successful runs is the share of runs that ended successfully; running, stopped and pending jobs count as not successful.\n");
  o.push(runsOn ? `| # | Automation | ${where} | Type | Runs | Runs, last ${rd} days | Successful runs | Last run | Works with | Description |\n|---|---|---|---|---|---|---|---|---|---|`
    : `| # | Automation | ${where} | Type | Works with | Description |\n|---|---|---|---|---|---|`);
  const unread = { missing: "package not indexed", unreadable: "package not readable", compiled: "compiled only; may be incomplete",
    partial: "package read only partly; may be incomplete", stale: "last read of the package failed; its facts are left out" };
  d.automations.forEach((u, i) => {
    const sys = u.systems.slice(0, 5).map((s) => `${s.kind}: ${s.name}`).join("; ") + (u.systems.length > 5 ? `; +${u.systems.length - 5} more` : "");
    const works = [sys, unread[u.read] ? `(${unread[u.read]})` : ""].filter(Boolean).join(" ");
    const cells = runsOn
      ? [i + 1, u.name, t.deployed ? u.folder_path : u.package, u.type, u.runs, u.runs_30d, u.runs ? `${Math.round((100 * u.successful) / u.runs)}%` : "—", u.last_run ? u.last_run.slice(0, 10) : "—", works, u.description]
      : [i + 1, u.name, t.deployed ? u.folder_path : u.package, u.type, works, u.description];
    o.push("| " + cells.map((c, j) => cell(c, j === cells.length - 1 ? 120 : 300)).join(" | ") + " |");
  });
  o.push("");
  more("automations", "automations");
  const groupTable = (key, title, intro, first) => {
    const rowsG = d[key];
    if (!rowsG.length) return;
    o.push(`## ${title}\n`, intro + "\n", `| ${first.join(" | ")} | Automations |${runsOn ? ` Runs | Automations run in the last ${rd} days |` : ""} ${runsOn ? "Most run" : "Examples"} |`,
      "|" + "---|".repeat(first.length + (runsOn ? 4 : 2)));
    for (const r of rowsG) {
      const lead = first.map((f) => (f === "Kind" ? r.kind : f === "Versions in use" ? (r.versions || []).join(", ") : r.name || "(root)"));
      o.push("| " + [...lead, r.automations, ...(runsOn ? [r.runs, r.active_30d] : []), r.top.join(", ")].map((c) => cell(c)).join(" | ") + " |");
    }
    o.push("");
    more(key, title.toLowerCase());
  };
  groupTable("systems", "Systems automated", "Connectors, applications, web hosts, databases and email domains the automations work with, found in their workflows and libraries. " +
    "Low-confidence matches are left out, and automations whose package was not read add nothing here.", ["Kind", "System"]);
  groupTable("folders", "Folders", "Where the automations are deployed.", ["Folder"]);
  groupTable("activity_packages", "Activity packages", "UiPath and third-party activity packages the automations depend on directly.", ["Package", "Versions in use"]);
  groupTable("libraries", "Libraries", "Shared libraries the automations depend on directly.", ["Library", "Versions in use"]);
  o.push("Drill down: open the automation's card (`cards`), list everything that depends on a system with `impact --kind KIND --name NAME`, or query `v_automation` and `v_process_edge`.");
  return o.join("\n") + "\n";
}

function cmdLandscape(a) {
  if (!(a.top > 0)) throw new Exit("--top must be a positive number");
  const db = connect(a.indexDir);
  const d = landscapeData(db, a.top);
  if (a.format === "json") {
    process.stdout.write(JSON.stringify(d, null, 2) + "\n");
    return;
  }
  const out = path.join(indexSubdir(a.indexDir, "reports"), `landscape-${d.generated_at.slice(0, 10)}.md`);
  writeReport(out, landscapeMarkdown(d));
  console.log(out);
}

// ----------------------------------------------------------------- query / status

function csvField(v) {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}

/** Strip comments and string literals so statement structure can be checked. */
function sqlSkeleton(sql) {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?(\*\/|$)|'(?:[^']|'')*'?|"(?:[^"]|"")*"?|`[^`]*`?|\[[^\]]*\]?/g, " ");
}

const READ_PRAGMAS = new Set(["table_info", "table_xinfo", "table_list", "index_list", "index_info", "index_xinfo",
  "foreign_key_list", "collation_list", "function_list", "pragma_list", "compile_options", "user_version", "schema_version"]);

/** One read-only statement: SELECT, WITH, VALUES, EXPLAIN, or a PRAGMA from READ_PRAGMAS. */
/** Does SQLite's own plan for `sql` write anything? EXPLAIN compiles a statement without running it, so a write
 * hidden in a WITH clause (WITH t AS (...) DELETE ...) is found before anything is opened for writing. */
// Opcodes that change the database file. Sorting, DISTINCT and recursive queries insert into temporary tables too, but
// those are opened with OpenEphemeral; a write to the database always opens its table with OpenWrite.
const WRITE_OPCODES = new Set(["OpenWrite", "Destroy", "CreateBtree", "Clear", "DropTable", "DropIndex", "DropTrigger", "VUpdate", "Vacuum", "ParseSchema", "SetCookie"]);
function planWrites(file, sql) {
  const ro = new DatabaseSync(file, { readOnly: true });
  try {
    ro.exec("PRAGMA query_only = ON");
    let plan;
    try {
      const stmt = sql.trim().replace(/;\s*$/, "");
      // EXPLAIN itself never writes: it is only compiled, to check it, not explained again.
      if (/^EXPLAIN\b/i.test(sqlSkeleton(stmt).trim())) { ro.prepare(stmt); return false; }
      plan = ro.prepare("EXPLAIN " + stmt).all();
    } catch (e) {
      // Not compiled, so not checked: it is not run, and the index is not upgraded for it.
      throw new Exit(`query: the statement does not compile against this index (${e.message}). If the index is from an earlier version, ` +
        "run `status` once to upgrade it, then retry.");
    }
    return plan.some((r) => WRITE_OPCODES.has(r.opcode));
  } finally {
    ro.close();
  }
}

function checkReadOnlySql(sql) {
  const sk = sqlSkeleton(sql).trim().replace(/;\s*$/, "");
  if (sk.includes(";")) throw new Exit("query runs exactly one statement; remove the extra ';'-separated statements.");
  const first = (/^[A-Za-z]+/.exec(sk) || [""])[0].toUpperCase();
  const pragma = first === "PRAGMA" ? ((/^PRAGMA\s+(?:[A-Za-z_]\w*\s*\.\s*)?([A-Za-z_]\w*)/i.exec(sk) || [])[1] || "").toLowerCase() : null;
  if (!["SELECT", "WITH", "VALUES", "EXPLAIN", "PRAGMA"].includes(first) || (pragma !== null && (!READ_PRAGMAS.has(pragma) || sk.includes("=")))) {
    throw new Exit(`query is read-only: ${pragma ? "PRAGMA " + pragma : first || "this statement"} is not allowed. Use SELECT, WITH, VALUES, EXPLAIN or one of these PRAGMAs: ${[...READ_PRAGMAS].join(", ")}.`);
  }
}

function cmdQuery(a) {
  const file = path.join(a.indexDir, "index.db");
  if (!fs.existsSync(file)) throw new Exit(`No index at ${file}.`);
  // An index from an earlier version is upgraded (under the lock) before it is read: the upgrade removes data this
  // version no longer keeps. On a current index this opens and closes without writing.
  const sql = a.sql !== "-" ? a.sql : fs.readFileSync(0, "utf8");
  checkReadOnlySql(sql); // a refused statement changes nothing, not even an upgrade
  checkDbFile(a.indexDir); // before SQLite opens it at all
  if (planWrites(file, sql)) throw new Exit("query is read-only: this statement writes to the index.");
  connect(a.indexDir).close();
  if (a.timeout > 0) {
    // node:sqlite cannot interrupt a running statement (not even from a worker), so the statement runs in a
    // child process, which is killed at the deadline. The SQL goes on stdin, never through a shell.
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--index-dir", a.indexDir, "query", "-",
      "--format", a.format, "--limit", String(a.limit ?? 0), "--timeout", "0"],
    { input: sql, encoding: "utf8", timeout: a.timeout * 1000, killSignal: "SIGKILL", maxBuffer: 1 << 30 });
    if (r.error && r.error.code === "ETIMEDOUT") {
      throw new Exit(`query stopped after ${a.timeout} s. --limit bounds the rows printed, not the work before them (counts, ` +
        "sorts, DISTINCT, joins). Filter on an indexed column (edge.kind, edge.normalized, package_id and version), check every " +
        "join has its ON condition, or raise --timeout.");
    }
    if (r.error) throw r.error;
    process.stdout.write(r.stdout || "");
    process.stderr.write(r.stderr || "");
    if (r.status) throw new Exit("");
    return;
  }
  const db = new DB(file, { readOnly: true });
  const st = db.db.prepare(sql);
  let cols = typeof st.columns === "function" ? st.columns().map((c) => c.name) : null;
  let rows;
  const take = (it) => {
    const out = [];
    for (const r of it) {
      out.push(r);
      if (a.limit && out.length >= a.limit) break;
    }
    return out;
  };
  if (typeof st.setReturnArrays === "function") {
    st.setReturnArrays(true);
    rows = take(typeof st.iterate === "function" ? st.iterate() : st.all());
  } else {
    // Older Node: objects only. Wrap as a subquery so duplicate column names stay distinct.
    let objs;
    const first = (/^[A-Za-z]+/.exec(sqlSkeleton(sql).trim()) || [""])[0].toUpperCase();
    if (first === "PRAGMA" || first === "EXPLAIN") {
      objs = take(typeof st.iterate === "function" ? st.iterate() : st.all()); // bounded output; cannot be wrapped
    } else {
      const body = sql.replace(/;(\s|--[^\n]*)*$/, "");
      let wrapped = null;
      try {
        wrapped = db.db.prepare(`SELECT * FROM (\n${body}\n)` + (a.limit ? ` LIMIT ${a.limit}` : ""));
      } catch {
        // Every read can be wrapped; one that cannot is a write in disguise (WITH ... INSERT).
        // Run it as written so the read-only connection refuses it with SQLite's own error.
      }
      objs = wrapped ? take(typeof wrapped.iterate === "function" ? wrapped.iterate() : wrapped.all()) : take(st.all());
    }
    cols = objs.length ? Object.keys(objs[0]) : cols || [];
    rows = objs.map((o) => Object.values(o));
  }
  cols = cols || [];
  // Duplicate names stay distinct (x, x:1, x:2) without colliding with a column already called "x:1".
  const taken = new Set(cols);
  const emitted = new Set();
  cols = cols.map((c) => {
    if (!emitted.has(c)) {
      emitted.add(c);
      return c;
    }
    let i = 1;
    while (taken.has(`${c}:${i}`) || emitted.has(`${c}:${i}`)) i++;
    emitted.add(`${c}:${i}`);
    taken.add(`${c}:${i}`);
    return `${c}:${i}`;
  });
  if (a.format === "json") {
    console.log(JSON.stringify(rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, typeof r[i] === "bigint" ? String(r[i]) : r[i]]))), null, 1));
  } else if (a.format === "csv") {
    const lines = [cols.map(csvField).join(","), ...rows.map((r) => r.map(csvField).join(","))];
    process.stdout.write(lines.join("\r\n") + "\r\n");
  } else {
    console.log("| " + cols.map(md).join(" | ") + " |"); // a column name can be any expression, pipes and line breaks included
    console.log("|" + "---|".repeat(cols.length));
    for (const r of rows) console.log("| " + r.map(md).join(" | ") + " |");
    console.log(`\n${rows.length} rows` + (a.limit && rows.length === a.limit ? " (limit reached)" : ""));
  }
}

function cmdStatus(a) {
  const db = connect(a.indexDir);
  console.log(coverageText(db));
  console.log("\n## Coverage detail\n");
  for (const [stage, status, n] of db.rows("SELECT stage, status, count(*) FROM coverage WHERE stage NOT LIKE 'config:%' GROUP BY stage, status ORDER BY stage, status")) {
    console.log(`- ${md(stage)} / ${md(status)}: ${n}`);
  }
  const un = db.one("SELECT COALESCE(sum(runs),0) FROM job_summary WHERE process_key=''")[0];
  if (un) console.log(`- jobs without a process key (Studio debug runs, deleted processes): ${un}`);
  const errs = db.one("SELECT value FROM meta WHERE key='crawl_errors'");
  if (errs && errs[0] !== "[]" && errs[0] !== "") {
    console.log("\n## Crawl errors (last 200)\n");
    for (const e of JSON.parse(errs[0])) console.log(`- ${md(e)}`);
  }
  const bad = db.rows("SELECT package_id, version, stage, status, detail FROM coverage WHERE status NOT IN ('indexed','ok') AND stage NOT LIKE 'config:%' ORDER BY stage LIMIT 100");
  if (bad.length) {
    console.log("\n## Not fully read\n");
    for (const r of bad) console.log(`- ${md(S(r[0]))}@${md(S(r[1]))} [${md(S(r[2]))}] ${md(S(r[3]))}: ${md(S(r[4]))}`);
  }
}

const VERDICTS = new Set(["SUPPORTED", "UNSUPPORTED", "CONTRADICTED"]);
const SUMMARY_MAX_CHARS = 2000;
const REVIEW_MAX_ROWS = 60;
const EVIDENCE_FILE_RE = /(?:^|[\s,;(\[])((?:[^\s,;()\[\]`'"|]+[\/\\])*[^\s,;()\[\]`'"|\/\\]+\.(?:xaml|cs|json|xlsx|vb|ps1|py|js|md|txt|config))(?::(\d+))?/gi;

/** Cells of one Markdown table row; "\|" stays inside its cell. */
function tableCells(line) {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  const cells = [];
  let cur = "";
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "\\" && t[i + 1] === "|") { cur += "|"; i++; } else if (t[i] === "|") { cells.push(cur.trim()); cur = ""; } else cur += t[i];
  }
  cells.push(cur.trim());
  return cells;
}

/** Text compared between a summary sentence and a claim: case, Markdown emphasis, spacing and end punctuation ignored. */
function claimKey(s) {
  return String(s).replace(/[*_`~>#]/g, "").replace(/\s+/g, " ").trim().replace(/[.!?;:,]+$/, "").toLowerCase();
}

/** The sentences of a summary, list markers removed. */
function summarySentences(text) {
  const out = [];
  for (const line of splitlines(text)) {
    const l = line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "");
    if (!l) continue;
    for (const sen of l.split(/(?<=[.!?])\s+(?=\S)/)) if (claimKey(sen)) out.push(sen.trim());
  }
  return out;
}

/** The `| Claim | Verdict | Evidence |` table of a review. */
function reviewRows(text) {
  const lines = splitlines(text);
  const head = lines.findIndex((l) => {
    if (!l.trim().startsWith("|")) return false;
    const c = tableCells(l).map(claimKey);
    return c[0] === "claim" && c[1] === "verdict" && c[2] === "evidence";
  });
  if (head < 0) throw new Exit("review has no `| Claim | Verdict | Evidence |` table (see references/summary-review.md).");
  if (!/^\s*\|?\s*:?-{3,}/.test(lines[head + 1] || "")) throw new Exit(`review line ${head + 2}: expected the table's |---|---|---| separator.`);
  const rows = [];
  for (let i = head + 2; i < lines.length && lines[i].trim().startsWith("|"); i++) {
    const [claim = "", verdict = "", evidence = ""] = tableCells(lines[i]);
    rows.push({ line: i + 1, claim, verdict: claimKey(verdict).toUpperCase(), evidence });
  }
  return rows;
}

/**
 * A review lists every sentence of the summary as a claim, with a verdict and its evidence. The summary is stored
 * only when every claim is SUPPORTED, every sentence was reviewed, and every file:line the evidence cites exists in
 * the package (or a library it uses). The verdicts themselves are the model's: this checks the review's shape and
 * its evidence locations, not its reasoning.
 */
function checkReview(db, indexDir, pkg, ver, summary, review) {
  if (!summary.trim()) throw new Exit("the summary is empty.");
  if (Array.from(summary).length > SUMMARY_MAX_CHARS) throw new Exit(`the summary is longer than ${SUMMARY_MAX_CHARS} characters: keep it to 3-5 lines.`);
  if (!review.toLowerCase().includes(`${pkg}@${ver}`.toLowerCase())) {
    throw new Exit(`the review does not name ${pkg}@${ver}: start it with "Review of ${pkg}@${ver}" (see references/summary-review.md).`);
  }
  const rows = reviewRows(review);
  if (!rows.length) throw new Exit("the review table has no rows.");
  if (rows.length > REVIEW_MAX_ROWS) throw new Exit(`the review has more than ${REVIEW_MAX_ROWS} rows.`);
  for (const r of rows) {
    if (!claimKey(r.claim)) throw new Exit(`review line ${r.line}: the claim is empty.`);
    if (!VERDICTS.has(r.verdict)) throw new Exit(`review line ${r.line}: unknown verdict '${r.verdict}'; use SUPPORTED, UNSUPPORTED or CONTRADICTED.`);
    if (r.verdict !== "SUPPORTED") throw new Exit(`review line ${r.line}: claim marked ${r.verdict}: remove or correct it in the summary, review again, then store it.`);
    if (!r.evidence.trim()) throw new Exit(`review line ${r.line}: no evidence for a SUPPORTED claim.`);
  }
  // Every sentence of the summary must be one of the claims that were checked.
  // Whole sentences are compared, never parts: "Ships items." is not the checked claim "Never ships items.".
  const claims = rows.map((r) => claimKey(r.claim));
  const checked = new Set(rows.flatMap((r) => [claimKey(r.claim), ...summarySentences(r.claim).map(claimKey)]));
  const missing = summarySentences(summary).filter((sen) => !checked.has(claimKey(sen)));
  if (missing.length) {
    throw new Exit(`${missing.length} sentence(s) of the summary are not claims in the review, for example: "${cut(missing[0], 160)}". ` +
      "Copy each sentence of the summary into the Claim column, then check it.");
  }
  // Evidence locations must exist: in the package itself, or in a library it uses.
  const roots = [pkg + "\u0000" + ver, ...db.rows("SELECT DISTINCT package_id, version FROM v_edge_all WHERE root_package_id=? AND root_version=?", pkg, ver)
    .map((r) => r[0] + "\u0000" + r[1])];
  const dirs = [...new Set(roots)].map((k) => packageRoot(db, indexDir, ...k.split("\u0000"))).filter((d) => d && fs.existsSync(d));
  const names = new Set(db.rows("SELECT name FROM sqlite_master WHERE type IN ('table','view')").map((r) => r[0].toLowerCase()));
  for (const [k] of db.rows("SELECT DISTINCT kind FROM edge")) names.add(String(k).toLowerCase());
  const lineCount = new Map();
  for (const r of rows) {
    let cited = 0;
    for (const m of r.evidence.matchAll(EVIDENCE_FILE_RE)) {
      const rel = m[1].replaceAll("\\", "/").replace(/^\.\//, "");
      const ln = m[2] ? parseInt(m[2], 10) : null;
      let found = false;
      for (const d of dirs) {
        const full = insideFile(d, rel);
        if (!full) continue;
        if (!lineCount.has(full)) lineCount.set(full, splitlines(fs.readFileSync(full, "utf8")).length);
        if (ln === null || (ln >= 1 && ln <= lineCount.get(full))) { found = true; break; }
      }
      if (!found) throw new Exit(`review line ${r.line}: evidence ${m[1]}${ln ? ":" + ln : ""} does not exist in ${pkg}@${ver} or the libraries it uses.`);
      cited++;
    }
    const namesIndex = (r.evidence.toLowerCase().match(/[a-z]+(?:_[a-z0-9]+)+/g) || []).some((w) => names.has(w));
    if (!cited && !namesIndex) {
      throw new Exit(`review line ${r.line}: the evidence cites no file:line and no index table, view or edge kind (such as orch_trigger or uses_queue).`);
    }
  }
  return new Set(claims).size;
}

/** Model-written text, shown as plain text: no headings, links, HTML, comments or code fences of its own. */
function plainMarkdown(s) {
  // "_" inside a word (api_key) never starts emphasis in GitHub Markdown, so it is left as is.
  return String(s).replace(/<!--|-->/g, "").replace(/\s+/g, " ").trim()
    .replace(/[\\`*[\]#|<>~&]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, (c) => "\\" + c);
}

function cmdSummary(a) {
  if (a.action === "set" && !(a.package && a.version && a.model && a.file && a.review)) throw new Exit("summary set needs --package --version --model --file --review");
  if (a.action === "set") for (const f of [a.file, a.review]) if (!fs.existsSync(f) || !fs.statSync(f).isFile()) throw new Exit(`No such file: ${f}`);
  const db = connect(a.indexDir, a.action === "list" ? {} : { lock: "summary" }); // listing only reads
  if (a.action === "list") {
    for (const r of db.rows("SELECT s.package_id, s.version, s.model, s.written_at, s.source_sha256 = k.sha256, s.review IS NOT NULL FROM ai_summary s LEFT JOIN package k USING (package_id, version)")) {
      console.log(`${r[0]}@${r[1]}  ${r[2]}  ${r[3]}  ${r[4] ? "current" : "STALE"}  ${r[5] ? "reviewed" : "NOT REVIEWED"}`);
    }
    return;
  }
  if (!(a.package && a.version && a.model && a.file && a.review)) throw new Exit("summary set needs --package --version --model --file --review");
  const k = db.one("SELECT sha256 FROM package WHERE package_id=? AND version=?", a.package, a.version);
  if (!k) throw new Exit("package not in index");
  const text = fs.readFileSync(a.file, "utf8");
  const review = fs.readFileSync(a.review, "utf8");
  const prev = db.one("SELECT review, source_sha256 FROM ai_summary WHERE package_id=? AND version=?", a.package, a.version);
  if (prev && prev[0] === review && prev[1] !== k[0]) {
    throw new Exit("this review was written before the package changed: review the summary again against the current package.");
  }
  const n = checkReview(db, a.indexDir, a.package, a.version, text, review);
  db.run("INSERT OR REPLACE INTO ai_summary (package_id, version, model, text, source_sha256, written_at, review, reviewed_at) VALUES (?,?,?,?,?,?,?,?)",
    a.package, a.version, a.model, text, k[0], now(), review, now());
  db.commit();
  console.log(`stored (labelled non-authoritative; review supplied by the model: ${n} claims, evidence locations checked)`);
}

// ---------------------------------------------------------------------------- export

const HITL = new Set(["CreateTask", "CreateFormTask", "WaitForTaskCompletion", "WaitForFormTaskAndResume", "CreateExternalTask",
  "WaitForExternalTaskAndResume", "SuspendWorkflow", "ResumeWorkflow", "CreateDocumentValidationAction", "WaitForDocumentValidationActionAndResume"]);
const DECISIONS = new Set(["If", "IfElseIf", "ElseIf", "FlowDecision", "Switch", "FlowSwitch"]);
const EXCEPTIONS = new Set(["TryCatch", "Throw", "Rethrow"]);
const RETRIES = new Set(["RetryScope", "Retry"]);
const LOOPS = new Set(["ForEach", "ParallelForEach", "While", "DoWhile", "ForEachRow", "ExcelForEachRow", "ForEachFileX", "ForEachFolderX", "InterruptibleWhile"]);

/** One fingerprint per package, stable for other tools (schema "automation-index/fingerprint@SCHEMA_VERSION"). */
function fingerprint(db, pkg, ver) {
  const k = db.objects("SELECT * FROM package WHERE package_id=? AND version=?", pkg, ver)[0];
  const vals = (kinds, extra = "") => [...new Set(db.rows(`SELECT normalized FROM v_edge_all WHERE root_package_id=? AND root_version=? AND kind IN (${kinds.map(() => "?").join(",")})
    AND normalized <> '<dynamic>' AND confidence <> 'low' ${extra} ORDER BY normalized`, pkg, ver, ...kinds).map((r) => r[0]))];
  const counts = Object.fromEntries(db.rows("SELECT activity, sum(count) FROM activity_use WHERE package_id=? AND version=? GROUP BY activity ORDER BY 2 DESC, 1", pkg, ver));
  const sum = (set) => Object.entries(counts).filter(([a]) => set.has(a)).reduce((t, [, n]) => t + n, 0);
  const procs = db.objects("SELECT key, name, folder_path FROM process WHERE package_id=? AND version=?", pkg, ver);
  const keys = procs.map((p) => p.key);
  const links = (col, other) => keys.length ? db.objects(`SELECT ${other}_name AS automation, via, resource FROM process_link WHERE ${col} IN (${keys.map(() => "?").join(",")}) ORDER BY 1`, ...keys) : [];
  const summary = db.one("SELECT text, model, source_sha256 = ?, review IS NOT NULL FROM ai_summary WHERE package_id=? AND version=?", k.sha256, pkg, ver);
  return {
    schema: `automation-index/fingerprint@${SCHEMA_VERSION}`,
    package_id: pkg, version: ver, kind: k.kind, origin: k.origin, description: k.description ?? null,
    processes: procs.map((p) => ({ key: p.key, name: p.name, folder: p.folder_path })),
    framework: k.framework ?? null, target_framework: k.target_framework ?? null, studio_version: k.studio_version ?? null,
    expression_language: k.expression_language ?? null, has_sources: !!k.has_sources, layout: k.layout,
    coverage: db.rows("SELECT stage || ':' || status FROM coverage WHERE package_id=? AND version=? AND stage NOT LIKE 'config:%'", pkg, ver).map((r) => r[0]),
    entry_points: db.rows("SELECT DISTINCT path FROM entry_point WHERE package_id=? AND version=? ORDER BY path", pkg, ver).map((r) => r[0]),
    workflows: db.one("SELECT count(*) FROM workflow WHERE package_id=? AND version=? AND kind <> 'compiled'", pkg, ver)[0],
    activity_counts: counts,
    complexity: { decisions: sum(DECISIONS), try_catch: sum(EXCEPTIONS), retries: sum(RETRIES), loops: sum(LOOPS), human_tasks: sum(HITL) },
    applications: vals(["uses_application"]), hosts: vals(["targets_url", "calls_api"]),
    assets: vals(["reads_asset", "writes_asset"]), credentials: vals(["reads_credential", "writes_credential"]),
    queues: { writes: vals(["uses_queue"], "AND detail LIKE '%mode=add%'"), reads: vals(["uses_queue"], "AND detail LIKE '%mode=get%'") },
    buckets: vals(["uses_bucket"]), invokes_processes: vals(["invokes_process"]), connections: vals(["uses_connection"]),
    databases: vals(["uses_database"]), email_domains: vals(["sends_email_to_domain"]),
    connector_operations: vals(["uses_connector_operation"]),
    documents: db.objects("SELECT path, kind, format, template FROM document WHERE package_id=? AND version=? ORDER BY path", pkg, ver)
      .map((d) => ({ ...d, template: !!d.template })),
    libraries: db.objects("SELECT dep_name AS name, dep_spec AS spec FROM dependency WHERE package_id=? AND version=? AND is_activity_pack=0 ORDER BY 1", pkg, ver),
    activity_packages: db.objects("SELECT dep_name AS name, dep_spec AS spec FROM dependency WHERE package_id=? AND version=? AND is_activity_pack=1 ORDER BY 1", pkg, ver),
    upstream: links("to_key", "from"), downstream: links("from_key", "to"),
    findings: db.objects("SELECT rule, severity, subject FROM finding WHERE package_id=? AND version=? ORDER BY rule", pkg, ver),
    summary: summary ? { text: summary[0], model: summary[1], current: !!summary[2], reviewed: !!summary[3], authoritative: false } : null,
  };
}

/** An --out file that is safe to replace: not a link, not a folder, and not a file the index itself is made of. */
function isOwnExport(file, size) {
  if (size > MAX_PACKAGE_BYTES) return false;
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return false; }
  // Every record must be this tool's: a file that also holds another tool's results (a merged SARIF log, a combined
  // inventory, appended lines) is not replaced, so those results are never lost.
  const ours = (o) => isObject(o) && String(o.schema || "").startsWith("automation-index/fingerprint@");
  const lines = text.split("\n").filter((l) => l.trim());
  try {
    if (lines.length && lines.every((l) => ours(JSON.parse(l)))) return true;
  } catch { /* not a fingerprint file */ }
  try {
    const doc = JSON.parse(text);
    if (Array.isArray(doc?.runs) && doc.runs.length && doc.runs.every((r) => r?.tool?.driver?.name === "automation-index")) return true; // SARIF
    // CycloneDX lists tools as components and services (1.5+), or as one array (earlier): every one must be ours.
    const t = doc?.metadata?.tools;
    const tools = Array.isArray(t) ? t : [...(t?.components || []), ...(t?.services || [])];
    if (doc?.bomFormat === "CycloneDX" && tools.length && tools.every((c) => c?.name === "automation-index")) return true;
  } catch { /* not JSON */ }
  return false;
}

/** The destination checks that need no index: run before the index is opened (or upgraded). */
function preCheckOut(out) {
  if (/[\\/]$/.test(out)) throw new Exit(`--out ${out} ends with a path separator; name a file.`);
  let parent;
  try { parent = fs.realpathSync.native(path.dirname(out)); } catch (e) { throw new Exit(`--out ${out}: its folder ${path.dirname(out)} does not exist (${e.code}).`); }
  if (!fs.statSync(parent).isDirectory()) throw new Exit(`--out ${out}: ${parent} is not a folder.`);
  let st = null;
  try { st = fs.lstatSync(out); } catch (e) { if (e.code !== "ENOENT") throw new Exit(`Cannot check ${out} (${e.code}); write the export somewhere else.`); }
  if (st && (st.isSymbolicLink() || !st.isFile())) throw new Exit(`${out} is a symbolic link or not a file; refusing to write through it.`);
  if (st && st.size > 0 && !isOwnExport(out, st.size)) throw new Exit(`${out} exists and is not an export written by automation-index; an export never replaces it. Choose a new file.`);
}

/** Write an export to the path checkOut approved: an earlier export there is removed first, and the file is created
 * exclusively, so nothing that appeared after the check is written through. */
function writeExport(real, text) {
  // Written whole to a short-named file next to it, then published: a failed write leaves the previous export as it
  // was and no partial file behind. A replacement keeps the previous file's permissions; a first export is published
  // with a hard link, which fails if another program created the file meanwhile.
  const before = fs.lstatSync(real, { throwIfNoEntry: false });
  const tmp = path.join(path.dirname(real), `.ai-export-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8", flag: "wx", mode: before ? before.mode & 0o777 : 0o666 });
    if (before) fs.chmodSync(tmp, before.mode & 0o777); // the mode option is narrowed by the umask: set it exactly
    const st = fs.lstatSync(real, { throwIfNoEntry: false });
    if (st && (!st.isFile() || (st.size > 0 && !isOwnExport(real, st.size)))) throw new Exit(`${real} changed after it was checked; nothing was written.`);
    if (!st) {
      try { fs.linkSync(tmp, real); } catch (e) {
        if (e.code === "EEXIST") throw new Exit(`${real} was created by something else while exporting; nothing was written.`);
        if (!["ENOTSUP", "EPERM", "EXDEV", "ENOSYS"].includes(e.code)) throw e;
        fs.copyFileSync(tmp, real, fs.constants.COPYFILE_EXCL); // no hard links here: still never over an existing file
      }
    } else fs.renameSync(tmp, real);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function checkOut(out, indexDir, db) {
  if (/[\\/]$/.test(out)) throw new Exit(`--out ${out} ends with a path separator; name a file.`);
  let st = null;
  try { st = fs.lstatSync(out); } catch (e) {
    if (e.code !== "ENOENT") throw new Exit(`Cannot check ${out} (${e.code}); write the export somewhere else.`);
  }
  if (st && (st.isSymbolicLink() || !st.isFile())) throw new Exit(`${out} is a symbolic link or not a file; refusing to write through it.`);
  if (st && st.nlink > 1) throw new Exit(`${out} has other hard links; writing to it would change those files too. Choose another --out.`);
  // The parent as the file system resolves it (a "link/.." in the argument is followed, not removed), and the export
  // is written to exactly this path.
  const real = path.join(fs.realpathSync.native(path.dirname(out)), path.basename(out));
  const ix = fs.realpathSync(indexDir);
  const rel = path.relative(ix, real);
  const inside = rel !== "" && isWithin(ix, real);
  if (inside && (/^index\.(db|lock)/i.test(rel) || /^\.index\.lock/i.test(rel) || /^INDEX\.md$/i.test(rel) || /^(src|packages|work|cards|marks)([\\/]|$)/i.test(rel))) {
    throw new Exit(`${out} is part of the index; write the export somewhere else.`);
  }
  // Nor an input the index was built from: a supplied package, or a file in an indexed source folder.
  for (const [fp] of db.rows("SELECT DISTINCT file_path FROM package WHERE file_path IS NOT NULL")) {
    let r;
    try { r = fs.realpathSync(fp); } catch { continue; }
    if (isWithin(r, real)) throw new Exit(`${out} is an input of this index (${fp}); write the export somewhere else.`);
  }
  // A path an earlier version stored as given (relative) cannot be resolved now: its name alone is enough to refuse.
  for (const [fp] of db.rows("SELECT DISTINCT file_path FROM package WHERE file_path IS NOT NULL")) {
    if (!path.isAbsolute(fp) && !/^[A-Za-z]:[\\/]/.test(fp) && fp.split(/[\\/]/).pop().toLowerCase() === path.basename(real).toLowerCase()) {
      throw new Exit(`${out} may be an input of this index (recorded as ${fp}); write the export somewhere else.`);
    }
  }
  // An existing file is replaced only if it is an earlier export of this tool: a fingerprint file, a SARIF log or a
  // CycloneDX bill of materials that this tool wrote (or an empty file). Anything else (a project's manifest, a
  // package, someone's notes) is refused, whatever its name or where it is.
  if (st && st.size > 0 && !isOwnExport(out, st.size)) {
    throw new Exit(`${out} exists and is not an export written by automation-index; an export never replaces it. Choose a new file.`);
  }
  return real;
}

function cmdExport(a) {
  if (a.out) preCheckOut(a.out); // everything about the destination that needs no index, before the index opens
  if (a.format !== "jsonl" && a.package) throw new Exit("--package filters fingerprints only; sarif and cyclonedx cover the whole index");
  const db = connect(a.indexDir);
  if (a.format !== "jsonl") {
    if (a.format === "sarif" && !db.one("SELECT 1 FROM finding LIMIT 1")) process.stderr.write("warning: no findings in the index; run review first\n");
    const doc = a.format === "sarif" ? sarifLog(db, a.indexDir) : cyclonedx(db);
    const text = JSON.stringify(doc, null, 2) + "\n";
    if (a.out) {
      writeExport(checkOut(a.out, a.indexDir, db), text); // the path that was checked, as resolved
      console.log(`${a.format} written to ${a.out}`);
    } else process.stdout.write(text);
    return;
  }
  const rows = db.rows("SELECT package_id, version FROM package WHERE COALESCE(package_id, '') <> '' ORDER BY package_id, version").filter((r) => !a.package || fnmatch(r[0], a.package));
  const lines = rows.map(([pkg, ver]) => JSON.stringify(fingerprint(db, pkg, ver)));
  const out = lines.join("\n") + (lines.length ? "\n" : "");
  if (a.out) {
    writeExport(checkOut(a.out, a.indexDir, db), out);
    console.log(`${lines.length} fingerprints written to ${a.out}`);
  } else {
    process.stdout.write(out);
  }
}

// ------------------------------------------------------------------ impact analysis

/** Edge kinds a resource kind is referenced through. `library` uses the dependency graph instead. */
const IMPACT_KINDS = {
  asset: ["reads_asset", "writes_asset"], credential: ["reads_credential", "writes_credential"],
  queue: ["uses_queue"], bucket: ["uses_bucket"], process: ["invokes_process"], connection: ["uses_connection"],
  application: ["uses_application"], host: ["targets_url", "calls_api"], database: ["uses_database"],
  "connector-operation": ["uses_connector_operation"], library: null,
};
const ORCH_TABLE = { asset: "orch_asset", credential: "orch_asset", queue: "orch_queue", bucket: "orch_bucket" };
const isGlob = (s) => /[*?]/.test(s);

/** The name as the extractor normalizes it, so `impact` matches what `extract` wrote. */
function impactNorm(kind, name) {
  const n = name.trim();
  if (kind === "host") return normHost(n) || n.toLowerCase(); // a URL (its query string is not a glob) or a bare host
  if (isGlob(n)) return n.toLowerCase();
  if (kind === "application") return normApp(n);
  return n.toLowerCase();
}

/** Deterministic risk grade from counts. A lower bound whenever something could not be seen. */
function impactRisk(nProc, nActive, nFolders, nOther, lowerBound) {
  let level = "none";
  if (nProc >= 5 || nActive >= 3 || nFolders >= 3) level = "high";
  else if (nProc >= 2 || nActive >= 1) level = "medium";
  else if (nProc === 1 || nOther) level = "low";
  const reason = `${nProc} deployed processes in ${nFolders} folders, ${nActive} ran in the last 30 days, ${nOther} other indexed packages`;
  return { level, reason, lower_bound: lowerBound };
}

/** Who depends on one resource: deployed processes (also through libraries), other indexed packages,
 * processes one hop away through process links, and what the index cannot rule out. */
function impactOf(db, kind, name) {
  const norm = impactNorm(kind, name);
  const match = (v) => (isGlob(norm) ? fnmatch(String(v || "").toLowerCase(), norm) : String(v || "").toLowerCase() === norm);
  const runs = new Map(db.rows("SELECT process_key, runs, runs_30d, last_run FROM v_automation").map((r) => [r[0], r]));
  const runsOk = jobsCurrent(db);
  const triggersOk = inventoryUsable(db, "trigger");
  const procs = db.objects("SELECT key, name, folder_path, folder_key, package_id, version FROM process");
  const procsOf = new Map();
  for (const p of procs) {
    const k = p.package_id + "\u0000" + p.version;
    if (!procsOf.has(k)) procsOf.set(k, []);
    procsOf.get(k).push(p);
  }
  const byRoot = new Map(); // root package -> {refs, first, via, modes, confidence, matched}
  const hit = (root, ver, via, evidence, mode, confidence, value) => {
    const k = root + "\u0000" + ver;
    if (!byRoot.has(k)) byRoot.set(k, { package: root, version: ver, refs: 0, first: evidence, via: new Set(), modes: new Set(), confidence: new Set(), matched: new Set() });
    const g = byRoot.get(k);
    g.refs++;
    if (via) g.via.add(via);
    if (mode) g.modes.add(mode);
    if (confidence) g.confidence.add(confidence);
    if (value) g.matched.add(value);
  };
  const kinds = IMPACT_KINDS[kind];
  let dynamic = [0, 0];
  if (kinds) {
    const marks = kinds.map(() => "?").join(",");
    const exact = isGlob(norm) ? "" : " AND normalized = ?";
    for (const [root, ver, via, file, line, detail, conf, nv] of db.rows(
      `SELECT root_package_id, root_version, via, file, line, detail, confidence, normalized FROM v_edge_all
       WHERE kind IN (${marks}) AND normalized <> '${DYN}'${exact} ORDER BY root_package_id, file, line`, ...kinds, ...(exact ? [norm] : []))) {
      if (!match(nv)) continue;
      hit(root, ver, via, `${file}${line ? ":" + line : ""}`, (/mode=(\w+)/.exec(detail || "") || [])[1], conf, nv);
    }
    dynamic = db.one(`SELECT count(*), count(DISTINCT package_id || '@' || version) FROM edge WHERE kind IN (${marks}) AND normalized = '${DYN}'`, ...kinds);
  } else {
    for (const [root, ver, via, dep, spec] of db.rows(
      `SELECT c.root_id, c.root_version, c.via, d.dep_name, d.dep_spec FROM dep_closure c
       JOIN dependency d ON d.package_id = c.package_id AND d.version = c.version ORDER BY c.root_id`)) {
      if (!match(dep)) continue;
      hit(root, ver, via, `project.json: ${dep} ${spec}`, null, "high", `${dep} ${spec}`);
    }
  }
  const processes = [];
  const others = [];
  for (const g of byRoot.values()) {
    const ps = procsOf.get(g.package + "\u0000" + g.version) || [];
    const base = { package: g.package, version: g.version, refs: g.refs, first: g.first, via: [...g.via].sort(cmpStr),
      modes: [...g.modes].sort(cmpStr), confidence: [...g.confidence].sort(cmpStr), matched: [...g.matched].sort(cmpStr).slice(0, 10) };
    if (!ps.length) others.push(base);
    for (const p of ps) {
      const r = runs.get(p.key) || [];
      const triggers = db.one("SELECT count(*) FROM orch_trigger WHERE enabled = 1 AND (process_key = ? OR (process_name = ? AND folder_key = ?))", p.key, p.name, p.folder_key)[0];
      // Counts from an inventory the last crawl did not read are unknown (null), not the previous crawl's numbers.
      processes.push({ process_key: p.key, process: p.name, folder: p.folder_path, ...base, runs: runsOk ? r[1] ?? 0 : null, runs_30d: runsOk ? r[2] ?? 0 : null,
        last_run: runsOk ? r[3] ?? null : null, enabled_triggers: triggersOk ? triggers : null });
    }
  }
  processes.sort((x, y) => ((y.runs_30d ?? 0) - (x.runs_30d ?? 0)) || cmpStr(String(x.folder), String(y.folder)) || cmpStr(String(x.process), String(y.process)));
  others.sort((x, y) => cmpStr(x.package, y.package));
  const keys = new Set(processes.map((p) => p.process_key));
  const linked = [];
  if (keys.size) {
    for (const [fk, fn, tk, tn, via, res] of db.rows("SELECT from_key, from_name, to_key, to_name, via, resource FROM process_link")) {
      if (keys.has(fk) && !keys.has(tk)) linked.push({ process: tn, relation: `downstream of ${fn}`, via, resource: res });
      else if (keys.has(tk) && !keys.has(fk)) linked.push({ process: fn, relation: `upstream of ${tn}`, via, resource: res });
    }
  }
  let orchestrator = null;
  if (ORCH_TABLE[kind] || kind === "process") {
    const table = ORCH_TABLE[kind] || "process";
    const ok = inventoryUsable(db, kind === "credential" ? "asset" : kind);
    const found = db.rows(`SELECT name, folder_path FROM ${table}`).filter((r) => match(r[0])).map((r) => `${r[0]} (${S(r[1])})`);
    orchestrator = { inventory_read: ok, found: found.sort(cmpStr) };
  }
  const unreadable = packagesNotFullyRead(db);
  const low = processes.concat(others).filter((g) => g.confidence.length && g.confidence.every((c) => c === "low")).length;
  const active = jobsCurrent(db) ? processes.filter((p) => p.runs_30d > 0).length : 0;
  const folders = new Set(processes.map((p) => p.folder)).size;
  return {
    kind, name, normalized: norm, processes, other_packages: others, linked, orchestrator,
    unknowns: { dynamic_references: dynamic[0], packages_with_dynamic_references: dynamic[1], packages_not_fully_read: unreadable,
      low_confidence_only: low, run_counts_current: runsOk, triggers_current: triggersOk },
    risk: impactRisk(processes.length, active, folders, others.length, !!(dynamic[0] || unreadable || low)),
  };
}

function impactMarkdown(r) {
  const o = [`# Impact of changing ${md(r.kind)} ${code(r.name)}\n`];
  o.push(`**Risk: ${r.risk.level}**${r.risk.lower_bound ? " (lower bound: see What the index cannot rule out)" : ""}. ${md(r.risk.reason)}.\n`);
  if (r.orchestrator) {
    o.push(`Orchestrator: ${r.orchestrator.found.length ? "exists as " + r.orchestrator.found.map(md).join(", ") : "not found"}` +
      `${r.orchestrator.inventory_read ? "" : " (inventory not read: run crawl)"}.\n`);
  }
  if (r.processes.length) {
    o.push("## Deployed processes\n\n| Process | Folder | Package | Via library | Mode | Refs | First reference | Runs (30d) | Enabled triggers | Confidence |\n|---|---|---|---|---|---|---|---|---|---|");
    for (const p of r.processes) {
      o.push("| " + [p.process, p.folder, `${p.package}@${p.version}`, p.via.join(", "), p.modes.join(", "), p.refs, p.first,
        p.runs === null ? "unknown" : `${p.runs} (${p.runs_30d})`, p.enabled_triggers ?? "unknown", p.confidence.join(", ")].map(md).join(" | ") + " |");
    }
    o.push("");
  }
  if (r.other_packages.length) {
    o.push("## Other indexed packages (libraries, source folders, packages not deployed)\n\n| Package | Via library | Refs | First reference |\n|---|---|---|---|");
    for (const p of r.other_packages) o.push("| " + [`${p.package}@${p.version}`, p.via.join(", "), p.refs, p.first].map(md).join(" | ") + " |");
    o.push("");
  }
  if (r.linked.length) {
    o.push("## One hop away (process links)\n\nNot referencing it directly, but connected to a process that does.\n\n| Process | Relation | Via | Resource |\n|---|---|---|---|");
    for (const l of r.linked) o.push("| " + [l.process, l.relation, l.via, l.resource].map(md).join(" | ") + " |");
    o.push("");
  }
  const u = r.unknowns;
  o.push("## What the index cannot rule out\n");
  o.push(`- ${u.dynamic_references} references of this kind are built at runtime, in ${u.packages_with_dynamic_references} packages: any of them could be this ${r.kind}.`);
  o.push(`- ${u.packages_not_fully_read} packages were not fully read (compiled only, unsupported or failed).`);
  if (u.low_confidence_only) o.push(`- ${u.low_confidence_only} of the packages above match only through low-confidence DLL strings.`);
  if (!u.run_counts_current) o.push("- Run counts are unknown (the last crawl did not read jobs), so activity is not part of the grade.");
  if (!u.triggers_current) o.push("- Enabled triggers are unknown (the last crawl did not read the trigger list).");
  return o.join("\n") + "\n";
}

/** Resources ranked by how many deployed processes depend on them: the shared parts where a change spreads. */
function mostShared(db, top) {
  const out = [];
  const active = jobsCurrent(db);
  const kindOf = {};
  for (const [k, ks] of Object.entries(IMPACT_KINDS)) for (const e of ks || []) kindOf[e] = k;
  const groups = new Map();
  const add = (kind, name, key, folder, recent) => {
    const k = kind + "\u0000" + String(name).toLowerCase(); // package ids ignore case
    if (!groups.has(k)) groups.set(k, { kind, name, procs: new Set(), folders: new Set(), active: new Set() });
    const g = groups.get(k);
    g.procs.add(key);
    g.folders.add(folder);
    if (active && recent > 0) g.active.add(key);
  };
  const recent = new Map(db.rows("SELECT process_key, runs_30d FROM v_automation"));
  for (const [kind, norm, key, folder] of db.rows(
    `SELECT DISTINCT kind, normalized, process_key, folder_path FROM v_process_edge
     WHERE normalized <> '${DYN}' AND normalized <> '' AND confidence <> 'low' AND kind IN (${Object.keys(kindOf).map((k) => `'${k}'`).join(",")})`)) {
    add(kindOf[kind], norm, key, folder, recent.get(key));
  }
  for (const [dep, key, folder] of db.rows(
    `SELECT DISTINCT COALESCE((SELECT k.package_id FROM package k WHERE lower(k.package_id) = lower(d.dep_name) LIMIT 1), d.dep_name), p.key, p.folder_path FROM process p JOIN dep_closure c ON c.root_id = p.package_id AND c.root_version = p.version
     JOIN dependency d ON d.package_id = c.package_id AND d.version = c.version WHERE d.is_activity_pack = 0`)) {
    add("library", dep, key, folder, recent.get(key));
  }
  for (const g of groups.values()) out.push({ kind: g.kind, name: g.name, processes: g.procs.size, folders: g.folders.size, active_30d: g.active.size });
  out.sort((a, b) => (b.processes - a.processes) || (b.active_30d - a.active_30d) || cmpStr(a.kind, b.kind) || cmpStr(a.name, b.name));
  return out.filter((g) => g.processes > 1).slice(0, top);
}

function mostSharedMarkdown(rows) {
  if (!rows.length) return "No resource is shared by two or more deployed processes.\n";
  const o = ["| Kind | Name | Processes | Folders | Active (30d) |", "|---|---|---|---|---|"];
  for (const r of rows) o.push("| " + [r.kind, r.name, r.processes, r.folders, r.active_30d].map(md).join(" | ") + " |");
  return o.join("\n") + "\n";
}

function cmdImpact(a) {
  // Arguments first: a refused command opens nothing.
  if (a.top !== null && (a.kind || a.name)) throw new Exit("use --top alone, or --kind with --name");
  if (a.top === null && (!a.kind || !a.name)) throw new Exit("impact needs --kind and --name (or --top N)");
  const db = connect(a.indexDir);
  if (a.top !== null) {
    const rows = mostShared(db, a.top);
    process.stdout.write(a.format === "json" ? JSON.stringify(rows, null, 2) + "\n" : `# Most shared resources\n\n${mostSharedMarkdown(rows)}`);
    return;
  }
  if (!a.kind || !a.name) throw new Exit("impact needs --kind and --name (or --top N)");
  const r = impactOf(db, a.kind, a.name);
  process.stdout.write(a.format === "json" ? JSON.stringify(r, null, 2) + "\n" : impactMarkdown(r));
}

// ---------------------------------------------------------------------- diff

/** NuGet (SemVer 2) order: numeric parts, a release after its prereleases, build metadata ignored. */
function cmpVersion(a, b) {
  const split = (v) => {
    const core = String(v).split("+")[0];
    const i = core.indexOf("-");
    return i < 0 ? [core, null] : [core.slice(0, i), core.slice(i + 1)];
  };
  const parts = (s, numeric) => s.split(".").map((x) => (/^\d+$/.test(x) ? Number(x) : numeric ? 0 : x));
  const cmpParts = (x, y, pad) => {
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if (!pad && (x[i] === undefined || y[i] === undefined)) return x[i] === undefined ? -1 : 1;
      const p = x[i] ?? 0, q = y[i] ?? 0;
      const c = typeof p === "number" && typeof q === "number" ? p - q : typeof p === "number" ? -1 : typeof q === "number" ? 1 : cmpStr(p.toLowerCase(), q.toLowerCase());
      if (c) return c;
    }
    return 0;
  };
  const [ra, pa] = split(a), [rb, pb] = split(b);
  const c = cmpParts(parts(ra, false), parts(rb, false), true);
  if (c) return c;
  if (pa === null || pb === null) return pa === pb ? 0 : pa === null ? 1 : -1;
  return cmpParts(parts(pa, false), parts(pb, false), false);
}

/** A fingerprint as named sets of facts, so two of them compare field by field. */
function fingerprintFacts(fp) {
  const m = new Map();
  const set = (k, xs) => m.set(k, new Set((xs || []).map(String)));
  for (const f of ["applications", "hosts", "assets", "credentials", "buckets", "invokes_processes", "connections", "databases",
    "email_domains", "connector_operations", "entry_points"]) set(f, fp[f]);
  set("queue_writes", fp.queues?.writes);
  set("queue_reads", fp.queues?.reads);
  set("libraries", (fp.libraries || []).map((l) => `${l.name} ${l.spec}`));
  set("activity_packages", (fp.activity_packages || []).map((l) => `${l.name} ${l.spec}`));
  set("upstream", (fp.upstream || []).map((l) => `${l.automation} (${l.via} ${l.resource})`));
  set("downstream", (fp.downstream || []).map((l) => `${l.automation} (${l.via} ${l.resource})`));
  set("documents", (fp.documents || []).filter((d) => !d.template).map((d) => d.path));
  set("findings", (fp.findings || []).map((f) => `${f.rule} ${f.subject}`));
  set("coverage", fp.coverage);
  set("deployments", (fp.processes || []).map((p) => `${p.name} (${p.folder ?? "no folder"}; key ${p.key ?? "?"}) at ${p.version ?? fp.version}`)); // where it runs is part of the estate
  return m;
}

const DIFF_SCALARS = ["version", "has_sources", "target_framework", "studio_version", "expression_language", "workflows"];

function diffFingerprints(a, b) {
  const fa = fingerprintFacts(a), fb = fingerprintFacts(b);
  const fields = [];
  for (const [k, sb] of fb) {
    const sa = fa.get(k) || new Set();
    const added = [...sb].filter((x) => !sa.has(x)).sort(cmpStr);
    const removed = [...sa].filter((x) => !sb.has(x)).sort(cmpStr);
    if (added.length || removed.length) fields.push({ field: k, added, removed });
  }
  const scalars = [];
  for (const k of DIFF_SCALARS) if (JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null)) scalars.push({ field: k, from: a[k] ?? null, to: b[k] ?? null });
  for (const k of Object.keys({ ...a.complexity, ...b.complexity })) {
    const x = a.complexity?.[k] ?? 0, y = b.complexity?.[k] ?? 0;
    if (x !== y) scalars.push({ field: `complexity.${k}`, from: x, to: y });
  }
  return { package_id: b.package_id, from: a.version, to: b.version, scalars, fields };
}

/** The version that stands for a package on one side: a deployed one first, then the highest. */
function representative(fps) {
  return [...fps].sort((x, y) => ((y.processes || []).length > 0) - ((x.processes || []).length > 0) || cmpVersion(y.version, x.version))[0];
}

function readFingerprints(file) {
  const out = [];
  const text = fs.readFileSync(file, "utf8");
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch (e) {
      throw new Exit(`${file}:${i + 1}: not JSON (${e.message})`);
    }
    if (!isObject(o) || !String(o.schema || "").startsWith("automation-index/fingerprint@")) throw new Exit(`${file}:${i + 1}: not an automation-index fingerprint (run export to make one)`);
    out.push(o);
  }
  return out;
}

const GOVERNANCE_FIELDS = new Set(["applications", "hosts", "credentials", "connections", "databases", "email_domains", "connector_operations"]);

function diffMarkdown(r) {
  const o = [`# ${md(r.title)}\n`, `- ${r.added.length} packages added, ${r.removed.length} removed, ${r.changed.length} changed, ${r.unchanged} unchanged\n`];
  const reach = r.changed.flatMap((c) => c.fields.filter((f) => GOVERNANCE_FIELDS.has(f.field) && f.added.length).map((f) => [c.package_id, f]));
  if (reach.length) {
    o.push("## New external reach (applications, hosts, credentials, connections, databases, mail domains)\n\n| Package | Field | Added |\n|---|---|---|");
    for (const [pkg, f] of reach) o.push("| " + [pkg, f.field, f.added.join(", ")].map(md).join(" | ") + " |");
    o.push("");
  }
  if (r.added.length) o.push("## Added packages\n\n" + r.added.map((p) => `- ${md(p)}`).join("\n") + "\n");
  if (r.removed.length) o.push("## Removed packages\n\n" + r.removed.map((p) => `- ${md(p)}`).join("\n") + "\n");
  for (const c of r.changed) {
    o.push(`## ${md(c.package_id)} ${md(c.from)} → ${md(c.to)}\n`);
    if (c.scalars.length) o.push(c.scalars.map((s) => `- ${s.field}: ${md(S(s.from))} → ${md(S(s.to))}`).join("\n") + "\n");
    if (c.fields.length) {
      o.push("| Field | Added | Removed |\n|---|---|---|");
      for (const f of c.fields) o.push("| " + [f.field, f.added.join(", "), f.removed.join(", ")].map(md).join(" | ") + " |");
      o.push("");
    }
  }
  o.push("Facts are compared at the fingerprint level: values resolved statically, without low-confidence DLL strings. " +
    "A fact that moved from one value to a runtime-built one shows as removed. Check each change with `impact` or the cards before acting on it.");
  return o.join("\n") + "\n";
}

function cmdDiff(a) {
  if (a.baseline && (a.from || a.to)) throw new Exit("use --baseline, or --package with --from and --to");
  if (!a.baseline && (!a.package || !a.from || !a.to)) throw new Exit("diff needs --package with --from and --to, or --baseline FILE");
  const baseline = a.baseline ? readFingerprints(a.baseline) : null; // read (and refused if it is not one) before the index is opened
  const db = connect(a.indexDir);
  let before, after, title;
  if (a.baseline) {
    before = baseline;
    after = db.rows("SELECT package_id, version FROM package WHERE COALESCE(package_id, '') <> '' ORDER BY package_id, version").map(([p, v]) => fingerprint(db, p, v));
    if (a.package) {
      before = before.filter((f) => fnmatch(f.package_id, a.package));
      after = after.filter((f) => fnmatch(f.package_id, a.package));
    }
    title = `Changes since ${path.basename(a.baseline)}`;
  } else {
    if (!a.package || !a.from || !a.to) throw new Exit("diff needs --baseline FILE, or --package ID --from V1 --to V2");
    for (const v of [a.from, a.to]) if (!db.one("SELECT 1 FROM package WHERE package_id=? AND version=?", a.package, v)) throw new Exit(`${a.package}@${v} is not in the index`);
    before = [fingerprint(db, a.package, a.from)];
    after = [fingerprint(db, a.package, a.to)];
    title = `${a.package} ${a.from} → ${a.to}`;
  }
  const group = (fps) => {
    const m = new Map();
    for (const f of fps) {
      const k = String(f.package_id).toLowerCase();
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(f);
    }
    // One version stands for the package, but where it is deployed is the estate's: every version's deployments count.
    return new Map([...m].map(([k, v]) => [k, { ...representative(v), processes: v.flatMap((f) => (f.processes || []).map((p) => ({ ...p, version: f.version }))) }]));
  };
  const gb = group(before), ga = group(after);
  const r = { title, added: [], removed: [], changed: [], unchanged: 0 };
  for (const [k, f] of ga) {
    if (!gb.has(k)) {
      r.added.push(`${f.package_id}@${f.version}`);
      continue;
    }
    const d = diffFingerprints(gb.get(k), f);
    if (d.scalars.length || d.fields.length) r.changed.push(d);
    else r.unchanged++;
  }
  for (const [k, f] of gb) if (!ga.has(k)) r.removed.push(`${f.package_id}@${f.version}`);
  r.added.sort(cmpStr);
  r.removed.sort(cmpStr);
  r.changed.sort((x, y) => cmpStr(x.package_id, y.package_id));
  process.stdout.write(a.format === "json" ? JSON.stringify(r, null, 2) + "\n" : diffMarkdown(r));
}

// ------------------------------------------------------------ standard formats

const SARIF_LEVEL = { Critical: "error", Warning: "warning", Info: "note" };
const SARIF_MAX_RESULTS = 25000;
/** How to read each rule; the long form of the table in references/findings.md. */
const RULE_HELP = {
  "AI-COV-001": "Compiled-only, unsupported or failed package: facts for it are partial.",
  "AI-SEC-001": "A literal password, token or key in source or Config. The value is redacted; move it to an Orchestrator credential asset.",
  "AI-RES-001": "No asset with this name in any folder the crawl could see, or not in the folder the activity names.",
  "AI-RES-002": "The asset exists, but not in the process's folder. A runtime failure, or shared through another folder.",
  "AI-RES-003": "No queue with this name in any folder the crawl could see.",
  "AI-RES-004": "No indexed package references this asset. With coverage gaps or dynamic reads, unused is not proven.",
  "AI-RUN-001": "No runs in the job window: an orphan candidate.",
  "AI-RUN-002": "More than 20% of at least 5 runs faulted.",
  "AI-LIB-001": "Deployed processes pin different versions of the same library.",
  "AI-LIB-002": "Deployed processes use more than two versions of an activity package.",
  "AI-SRC-001": "No entry point reaches this workflow through static invokes, and no dynamic invoke could.",
  "AI-SRC-002": "The target is built at runtime, so the index cannot name it.",
  "AI-SRC-003": "The file is not well-formed XML.",
  "AI-WA-001": "Workflow Analyzer errors on exactly the package that is deployed.",
  "AI-WA-002": "Workflow Analyzer could not run: usually a Windows project on another platform, or a project whose activity packages could not be restored.",
  "AI-DOC-001": "No PDD, SDD, README or agent context file in the package. Documentation may live elsewhere.",
  "AI-LNK-001": "Written by an automation, read by none of the indexed ones: a broken handover, or read outside UiPath.",
  "AI-LNK-002": "Read by an automation, written by none of the indexed ones: fed from outside UiPath or by an automation not indexed.",
  "AI-GOV-001": "The application or URL is outside the supplied restriction list. A static approximation of Automation Ops rules.",
};
const SECURITY_SEVERITY = { "AI-SEC-001": "9.0", "AI-GOV-001": "7.0" };

/** "Main.xaml:41 [Assign]" -> { file, line, activity }; "Get.xaml:9 (in Lib@1.0.0)" also names the package
 * the file belongs to. Evidence that is not a file reference returns null. */
function evidenceLocation(ev) {
  let e = String(ev || "").trim(), pkg = null, ver = null;
  const lib = /^(.*?)\s+\(in (.+)@([^@()]+)\)$/.exec(e);
  if (lib) [, e, pkg, ver] = lib;
  const m = /^([^\s\[][^\[]*?\.(?:xaml|cs|json|xlsx|vb|ps1|py|js|md|txt|config))(?::(\d+))?(?:\s+\[(.*)\])?$/i.exec(e);
  return m ? { file: m[1], line: m[2] ? parseInt(m[2], 10) : null, activity: m[3] ?? "", pkg, ver } : null;
}

/** Where a package's files are on disk: the project folder it was read from, else its copy in the index. */
function packageRoot(db, indexDir, pkg, ver) {
  const row = db.one("SELECT origin, file_path FROM package WHERE package_id=? AND version=?", pkg, ver);
  if (!row) return null;
  if (row[0] === "source" && row[1]) return path.resolve(row[1]);
  return path.resolve(indexDir, "src", srcDirName(pkg, ver));
}

/** The file at `rel` under `root`, only when its real path (links resolved) stays under the root's real path. */
function insideFile(root, rel) {
  try {
    const realRoot = fs.realpathSync(root);
    const full = fs.realpathSync(path.resolve(root, ...rel.split("/")));
    if (!full.startsWith(realRoot + path.sep)) return null;
    return fs.statSync(full).isFile() ? full : null;
  } catch {
    return null;
  }
}

function sarifLog(db, indexDir) {
  const rules = RULES.map(([id, sev, title]) => ({
    id, name: id.replace(/-/g, ""), shortDescription: { text: title }, fullDescription: { text: `${title}. ${RULE_HELP[id] || ""}`.trim() },
    help: { text: RULE_HELP[id] || title, markdown: `${RULE_HELP[id] || title}\n\nSee references/findings.md in the automation-index skill.` },
    defaultConfiguration: { level: SARIF_LEVEL[sev] },
    properties: { tags: SECURITY_SEVERITY[id] ? ["automation-index", "security"] : ["automation-index"], ...(SECURITY_SEVERITY[id] ? { "security-severity": SECURITY_SEVERITY[id] } : {}) },
  }));
  const ruleIndex = new Map(rules.map((r, i) => [r.id, i]));
  const total = db.one("SELECT count(*) FROM finding")[0];
  const rows = db.objects(`SELECT rule, severity, package_id, version, process_key, subject, detail, evidence FROM finding
    ORDER BY CASE severity WHEN 'Critical' THEN 0 WHEN 'Warning' THEN 1 ELSE 2 END, rule, package_id, version, subject, evidence, detail LIMIT ${SARIF_MAX_RESULTS}`);
  const roots = new Map();
  const rootOf = (pkg, ver) => {
    const k = pkg + "\u0000" + ver;
    if (!roots.has(k)) roots.set(k, packageRoot(db, indexDir, pkg, ver));
    return roots.get(k);
  };
  const seen = new Map(); // fingerprint key -> occurrences so far, so identical findings stay separate alerts
  const results = rows.map((f) => {
    const root = f.package_id ? rootOf(f.package_id, f.version) : null;
    const loc = evidenceLocation(f.evidence);
    const fileRoot = loc && loc.pkg ? rootOf(loc.pkg, loc.ver) : root;
    let full = fileRoot && loc ? insideFile(fileRoot, loc.file) : null;
    const line = full ? loc.line || 1 : 1;
    if (!full && root) full = insideFile(root, "project.json"); // a package-level finding points at the manifest
    // The activity is named by its IdRef alone: "IdRef (Display name)" loses the display name, so renaming an
    // activity in Studio keeps the same alert.
    const activityId = loc ? (/^(\S+) \(.*\)$/.exec(loc.activity) || [null, loc.activity])[1] : "";
    const key = [f.rule, f.package_id || "", f.subject || "", loc ? loc.file : "", activityId, loc && loc.pkg ? loc.pkg : ""].join("\u0000");
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    const result = {
      ruleId: f.rule, ruleIndex: ruleIndex.get(f.rule), level: SARIF_LEVEL[f.severity] || "note",
      message: { text: cut([f.subject, f.detail].filter((x) => x !== null && x !== undefined && x !== "").join(": ") || f.rule, 1000) },
      partialFingerprints: { "automationIndexFinding/v1": sha256(key + "\u0000" + n) },
      properties: { severity: f.severity, package: f.package_id ? `${f.package_id}@${f.version}` : null, process_keys: f.process_key, evidence: f.evidence },
    };
    if (full) result.locations = [{ physicalLocation: { artifactLocation: { uri: pathToFileURL(full).href }, region: { startLine: line } } }];
    if (f.package_id) (result.locations ||= [{}])[0].logicalLocations = [{ fullyQualifiedName: `${f.package_id}@${f.version}`, kind: "module" }];
    return result;
  });
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json", version: "2.1.0",
    runs: [{
      tool: { driver: { name: "automation-index", version: `${EXTRACTOR_VERSION}.${SCHEMA_VERSION}`, rules } },
      invocations: [{ executionSuccessful: true, workingDirectory: { uri: pathToFileURL(process.cwd() + path.sep).href } }],
      results,
      properties: { findings_total: total, truncated: total > rows.length, computed_at: db.one("SELECT max(computed_at) FROM finding")[0] },
    }],
  };
}

const purl = (name, ver) => `pkg:nuget/${encodeURIComponent(name)}@${encodeURIComponent(ver)}`;

/** CycloneDX 1.6: indexed packages and their libraries and activity packages as components, the external
 * hosts they reach as services, and the dependency graph between them. */
function cyclonedx(db) {
  const comps = new Map(), services = new Map(), deps = new Map();
  const refOf = (pkg, ver, origin) => (origin === "source" ? `source:${pkg}@${ver}` : purl(pkg, ver));
  // NuGet ids and versions ignore case: a reference to shared.lib 1.0.0 is the indexed Shared.Lib 1.0.0
  const indexed = new Map(db.rows("SELECT package_id, version, origin FROM package WHERE COALESCE(package_id, '') <> ''").map(([p, v, o]) => [`${p}@${v}`.toLowerCase(), refOf(p, v, o)]));
  const prop = (name, value) => ({ name: `automation-index:${name}`, value: String(value) });
  for (const k of db.objects("SELECT package_id, version, kind, origin, sha256, layout, has_sources, description, output_type FROM package WHERE COALESCE(package_id, '') <> '' ORDER BY package_id, version")) {
    const ref = refOf(k.package_id, k.version, k.origin);
    const procs = db.rows("SELECT name, folder_path FROM process WHERE package_id=? AND version=? ORDER BY folder_path, name", k.package_id, k.version);
    const cov = db.rows("SELECT status FROM coverage WHERE package_id=? AND version=? AND stage='extract'", k.package_id, k.version).map((r) => r[0]);
    comps.set(ref, {
      type: k.kind === "library" || k.output_type === "Library" ? "library" : "application", "bom-ref": ref, name: k.package_id, version: k.version,
      ...(k.description ? { description: k.description } : {}),
      ...(k.origin !== "source" ? { purl: purl(k.package_id, k.version), hashes: k.sha256 ? [{ alg: "SHA-256", content: k.sha256 }] : undefined } : {}),
      properties: [prop("kind", k.kind), prop("origin", k.origin), prop("layout", k.layout), prop("has_sources", !!k.has_sources),
        ...cov.map((c) => prop("coverage", c)), ...procs.map(([n, f]) => prop("process", `${f || ""}/${n}`))],
    });
    const on = new Set();
    for (const [dn, spec, dv, ap] of db.rows("SELECT dep_name, dep_spec, dep_version, is_activity_pack FROM dependency WHERE package_id=? AND version=? ORDER BY dep_name", k.package_id, k.version)) {
      const dref = dv ? indexed.get(`${dn}@${dv}`.toLowerCase()) || purl(dn, dv) : `nuget-range:${dn}@${spec}`;
      if (!comps.has(dref)) {
        comps.set(dref, { type: "library", "bom-ref": dref, name: dn, ...(dv ? { version: dv, purl: dref } : {}),
          properties: [prop("kind", ap ? "activity_package" : "library"), ...(dv ? [] : [prop("version_range", spec)])] });
      }
      on.add(dref);
    }
    for (const [host, kinds] of db.rows(`SELECT normalized, group_concat(DISTINCT kind) FROM edge WHERE package_id=? AND version=? AND kind IN ('targets_url','calls_api')
        AND normalized NOT IN ('${DYN}', '') AND confidence <> 'low' GROUP BY normalized ORDER BY normalized`, k.package_id, k.version)) {
      const sref = `host:${host}`;
      if (!services.has(sref)) services.set(sref, { "bom-ref": sref, name: host, properties: [prop("edge_kinds", kinds)] });
      on.add(sref);
    }
    deps.set(ref, on);
  }
  // Only indexed packages get a dependency entry: a library or activity package that was never opened has an
  // unknown graph, which CycloneDX expresses by leaving it out (an empty entry would claim it has none).
  for (const c of comps.values()) if (c.hashes === undefined) delete c.hashes;
  const unknown = [...comps.keys()].filter((r) => !deps.has(r));
  const incomplete = db.rows("SELECT DISTINCT package_id, version FROM coverage WHERE stage='extract' AND status NOT IN ('indexed','ok')")
    .map(([p, v]) => [...comps.values()].find((c) => c.name === p && c.version === v)?.["bom-ref"]).filter(Boolean);
  return {
    $schema: "http://cyclonedx.org/schema/bom-1.6.schema.json", bomFormat: "CycloneDX", specVersion: "1.6",
    serialNumber: `urn:uuid:${crypto.randomUUID()}`, version: 1,
    metadata: { timestamp: now(), tools: { components: [{ type: "application", name: "automation-index", version: `${EXTRACTOR_VERSION}.${SCHEMA_VERSION}` }] } },
    components: [...comps.values()], services: [...services.values()],
    dependencies: [...deps].map(([ref, on]) => ({ ref, dependsOn: [...on].sort(cmpStr) })),
    ...(incomplete.length || unknown.length ? { compositions: [
      ...(incomplete.length ? [{ aggregate: "incomplete", dependencies: incomplete }] : []),
      ...(unknown.length ? [{ aggregate: "unknown", dependencies: unknown }] : [])] } : {}),
  };
}

// ---------------------------------------------------------------------------- CLI

const COMMANDS = {
  crawl: {
    help: "read Orchestrator metadata and download deployed packages",
    fn: cmdCrawl,
    options: {
      uip: { type: "string", help: "path to the uip CLI" }, profile: { type: "string", help: "uip login profile" },
      "jobs-days": { type: "string", default: "90", int: true, help: "job window in days (default 90)" },
      "max-jobs": { type: "string", default: String(200 * 1000), int: true, help: "stop reading jobs after this many" },
      "skip-jobs": { type: "boolean" }, "skip-libraries": { type: "boolean" },
      "resolve-identities": { type: "boolean", help: "one `jobs get` per distinct identity to read the Orchestrator robot identity" },
      concurrency: { type: "string", default: "4", int: true, help: "per-folder list calls run side by side (default 4)" },
    },
  },
  extract: {
    help: "parse packages into the index",
    fn: cmdExtract,
    options: {
      nupkg: { type: "string", multiple: true, help: "a .nupkg file, or a folder searched recursively for them (repeatable)" },
      "nupkg-dir": { type: "string", multiple: true, help: "alias of --nupkg" },
      source: { type: "string", multiple: true, help: "a project folder, or any tree (repo, solution, monorepo) searched for project.json (repeatable)" },
      force: { type: "boolean", help: "re-read packages already indexed" },
    },
  },
  analyze: {
    help: "run uip rpa analyze on throwaway copies",
    fn: cmdAnalyze,
    options: {
      uip: { type: "string" }, profile: { type: "string" }, "policy-file": { type: "string" },
      "policy-file-type": { type: "string", default: "AutomationOps", choices: ["Default", "AutomationOps", "Studio"] },
      "governance-product": { type: "string" }, only: { type: "string", help: "glob on package id" },
      timeout: { type: "string", default: "900", int: true }, force: { type: "boolean" },
    },
  },
  review: {
    help: "compute findings and write a report",
    fn: cmdReview,
    options: { restrictions: { type: "string", help: "JSON allow/deny list for applications and URLs" }, "max-rows": { type: "string", default: "200", int: true } },
  },
  cards: { help: "write per-automation Markdown cards and INDEX.md", fn: cmdCards, options: {} },
  landscape: {
    help: "what is automated: automations ranked by runs, runs per month, systems, folders, packages",
    fn: cmdLandscape,
    options: { top: { type: "string", default: "50", int: true, help: "rows per table (default 50)" },
      format: { type: "string", default: "md", choices: ["md", "json"] } },
  },
  query: {
    help: "read-only SQL",
    fn: cmdQuery,
    positional: "sql",
    options: { format: { type: "string", default: "table", choices: ["table", "json", "csv"] }, limit: { type: "string", default: "500", int: true },
      timeout: { type: "string", default: "60", int: true, help: "stop the query after this many seconds; 0 for no limit (default 60)" } },
  },
  status: { help: "coverage report", fn: cmdStatus, options: {} },
  summary: {
    help: "store or list AI-written summaries",
    fn: cmdSummary,
    positional: "action",
    positionalChoices: ["set", "list"],
    options: { package: { type: "string" }, version: { type: "string" }, model: { type: "string" }, file: { type: "string", help: "the summary (Markdown)" },
      review: { type: "string", help: "the claim-by-claim review; required (see references/summary-review.md)" } },
  },
  export: {
    help: "fingerprints (JSON Lines), findings (SARIF 2.1.0) or an SBOM (CycloneDX 1.6), for other tools",
    fn: cmdExport,
    options: { format: { type: "string", default: "jsonl", choices: ["jsonl", "sarif", "cyclonedx"] },
      out: { type: "string", help: "file to write (default: stdout)" }, package: { type: "string", help: "glob on package id (jsonl only)" } },
  },
  impact: {
    help: "who depends on an asset, queue, app, host, library...: processes, folders, runs, risk",
    fn: cmdImpact,
    options: { kind: { type: "string", choices: Object.keys(IMPACT_KINDS) }, name: { type: "string", help: "name, URL or glob" },
      top: { type: "string", int: true, help: "rank the N resources shared by the most deployed processes" },
      format: { type: "string", default: "md", choices: ["md", "json"] } },
  },
  diff: {
    help: "what changed between two versions of a package, or since an earlier export",
    fn: cmdDiff,
    options: { baseline: { type: "string", help: "fingerprints from an earlier export" }, package: { type: "string", help: "package id (glob with --baseline)" },
      from: { type: "string" }, to: { type: "string" }, format: { type: "string", default: "md", choices: ["md", "json"] } },
  },
};

function usage() {
  const lines = ["usage: automation-index.mjs [--index-dir DIR] <command> [options]", "",
    "Read-only, deterministic inventory of UiPath automations.", "", "commands:"];
  for (const [name, c] of Object.entries(COMMANDS)) lines.push(`  ${name.padEnd(10)} ${c.help}`);
  lines.push("", "options:", "  --index-dir DIR   index folder (default ./automation-index)", "",
    "Run `automation-index.mjs <command> --help` for a command's options.");
  return lines.join("\n");
}

function commandUsage(name) {
  const c = COMMANDS[name];
  const lines = [`usage: automation-index.mjs [--index-dir DIR] ${name}${c.positional ? ` <${c.positional}>` : ""} [options]`, "", c.help, ""];
  for (const [opt, spec] of Object.entries(c.options)) {
    const arg = spec.type === "string" ? " VALUE" : "";
    lines.push(`  --${opt}${arg}`.padEnd(30) + (spec.help || "") + (spec.choices ? ` (${spec.choices.join("|")})` : ""));
  }
  return lines.join("\n");
}

/** --index-dir as the file system resolves it: "link/.." is the link's parent, not the folder lexically above. The
 * longest existing prefix is resolved and the rest appended, so checks and writes always use the same folder. */
function realIndexDir(dir) {
  // path.resolve would drop "link/.." as text; realpath follows it as the file system does. A folder that does not
  // exist yet keeps its last part, below its resolved parent.
  if (fs.existsSync(dir)) return fs.realpathSync.native(dir); // .native: the OS realpath; the JS one normalizes ".." as text first
  const parent = path.dirname(dir);
  if (parent === dir) return path.resolve(dir);
  return path.join(realIndexDir(parent), path.basename(dir));
}

function parseCli(argv) {
  let indexDir = "automation-index";
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--index-dir") {
      if (i + 1 >= argv.length) throw new Exit("--index-dir needs a value");
      indexDir = argv[++i];
    } else if (argv[i].startsWith("--index-dir=")) indexDir = argv[i].slice(12);
    else rest.push(argv[i]);
  }
  const cmdIdx = rest.findIndex((x) => !x.startsWith("-"));
  if (cmdIdx < 0 || rest.slice(0, cmdIdx).some((x) => x === "-h" || x === "--help")) {
    console.log(usage());
    process.exit(cmdIdx < 0 && !rest.some((x) => x === "-h" || x === "--help") ? 2 : 0);
  }
  indexDir = realIndexDir(indexDir);
  const name = rest[cmdIdx];
  const cmd = COMMANDS[name];
  if (!cmd) throw new Exit(`unknown command '${name}'\n\n${usage()}`);
  const args = [...rest.slice(0, cmdIdx), ...rest.slice(cmdIdx + 1)];
  if (args.includes("-h") || args.includes("--help")) {
    console.log(commandUsage(name));
    process.exit(0);
  }
  const options = {};
  for (const [k, v] of Object.entries(cmd.options)) options[k] = { type: v.type, ...(v.multiple ? { multiple: true } : {}) };
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (e) {
    throw new Exit(`${e.message}\n\n${commandUsage(name)}`);
  }
  const out = { indexDir, cmd: name, fn: cmd.fn };
  for (const [k, spec] of Object.entries(cmd.options)) {
    let v = parsed.values[k];
    if (v === undefined) v = spec.default;
    if (spec.type === "boolean") v = !!v;
    if (v !== undefined && spec.int) {
      if (!/^-?\d+$/.test(String(v))) throw new Exit(`--${k} must be an integer`);
      v = parseInt(v, 10);
    }
    if (v !== undefined && spec.choices && !spec.choices.includes(v)) throw new Exit(`--${k} must be one of ${spec.choices.join(", ")}`);
    out[k.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v ?? null;
  }
  if (name === "extract") out.nupkg = [...(out.nupkg || []), ...(out.nupkgDir || [])];
  const pos = parsed.positionals;
  if (cmd.positional) {
    if (pos.length !== 1) throw new Exit(`${name} needs exactly one <${cmd.positional}>\n\n${commandUsage(name)}`);
    if (cmd.positionalChoices && !cmd.positionalChoices.includes(pos[0])) throw new Exit(`${cmd.positional} must be one of ${cmd.positionalChoices.join(", ")}`);
    out[cmd.positional] = pos[0];
  } else if (pos.length) {
    throw new Exit(`unexpected argument '${pos[0]}'\n\n${commandUsage(name)}`);
  }
  return out;
}

export { parseXml, iterNodes, scrub, dbTarget, resolveVersion, normHost, normApp, parseSelector, classifyAttr, Zip, readXlsx, fnmatch, normpath, unquote, safeRel, cmpVersion };

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) try {
  const a = parseCli(process.argv.slice(2));
  await a.fn(a);
} catch (e) {
  if (e instanceof Exit) {
    if (e.message) process.stderr.write(e.message + "\n");
    process.exit(1);
  }
  process.stderr.write(`error: ${e && e.message ? e.message : e}\n`);
  if (process.env.AUTOMATION_INDEX_DEBUG) process.stderr.write((e && e.stack) + "\n");
  process.exit(1);
}
