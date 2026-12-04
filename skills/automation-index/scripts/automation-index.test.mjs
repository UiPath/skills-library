// Regression tests for automation-index.mjs, built from synthetic packages only.
// Run: node --test scripts/automation-index.test.mjs
// Needs Node 22.13 or later, as the indexer does.
// Set AUTOMATION_INDEX_SCRIPT to test another copy of the indexer.

import { test, before, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = process.env.AUTOMATION_INDEX_SCRIPT || path.join(HERE, "automation-index.mjs");
const SECRET = "Sup3rS3cretValue";

/**
 * A symbolic link, as far as this machine allows. Windows without admin rights or Developer Mode refuses symlinks
 * (EPERM): a folder link then becomes a junction, which needs no permission, and a file link is not made (false),
 * so the test that needs it is skipped rather than failed. AUTOMATION_INDEX_TEST_NO_SYMLINK=1 simulates that machine.
 */
function link(target, where) {
  const dir = fs.statSync(target).isDirectory();
  try {
    if (process.env.AUTOMATION_INDEX_TEST_NO_SYMLINK) throw Object.assign(new Error("symlink not permitted (simulated)"), { code: "EPERM" });
    fs.symlinkSync(target, where, dir ? "dir" : "file");
    return true;
  } catch (e) {
    if (e.code !== "EPERM") throw e;
    if (!dir) return false;
    fs.symlinkSync(target, where, "junction");
    return true;
  }
}
const NO_FILE_LINKS = "needs permission to create file symlinks (Windows: Developer Mode or admin)";

const NS = 'xmlns="http://schemas.microsoft.com/netfx/2009/xaml/activities" ' +
  'xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" ' +
  'xmlns:sap2010="http://schemas.microsoft.com/netfx/2010/xaml/activities/presentation" ' +
  'xmlns:ui="http://schemas.uipath.com/workflow/activities" ' +
  'xmlns:uix="http://schemas.uipath.com/workflow/activities/uix"';

const MAIN = `<Activity x:Class="Main" ${NS}>
  <Sequence sap2010:WorkflowViewState.IdRef="Sequence_1">
    <ui:InvokeWorkflowFile DisplayName="Add item" WorkflowFileName="Framework\\Sub.xaml" sap2010:WorkflowViewState.IdRef="InvokeWorkflowFile_1">
      <ui:InvokeWorkflowFile.Arguments>
        <InArgument x:TypeArguments="x:String" x:Key="in_Queue">[Config("QueueKey").ToString]</InArgument>
      </ui:InvokeWorkflowFile.Arguments>
    </ui:InvokeWorkflowFile>
    <ui:GetRobotCredential AssetName="Cred_Portal" DisplayName="Get portal login" sap2010:WorkflowViewState.IdRef="GetRobotCredential_1" />
    <uix:NApplicationCard DisplayName="Use Portal" sap2010:WorkflowViewState.IdRef="NApplicationCard_1">
      <uix:NApplicationCard.TargetApp>
        <uix:TargetApp BrowserType="Edge" Url="https://portal.example.com/login" Title="Portal" />
      </uix:NApplicationCard.TargetApp>
    </uix:NApplicationCard>
    <uix:NClick DisplayName="Click submit" sap2010:WorkflowViewState.IdRef="NClick_1">
      <uix:NClick.Target>
        <uix:TargetAnchorable FullSelectorArgument="&lt;html app='msedge.exe' title='Portal' url='https://portal.example.com/*' /&gt;&lt;webctrl id='submit' /&gt;" />
      </uix:NClick.Target>
    </uix:NClick>
    <uix:NClick DisplayName="Click desktop" sap2010:WorkflowViewState.IdRef="NClick_2" >
      <uix:NClick.Target>
        <uix:TargetAnchorable ScopeSelectorArgument="&lt;wnd app='legacyerp.exe' title='ERP' /&gt;" />
      </uix:NClick.Target>
    </uix:NClick>
    <ui:HttpClient DisplayName="Call API" EndPoint="https://api.example.org/v1/orders" Method="GET" sap2010:WorkflowViewState.IdRef="HttpClient_1" />
    <ui:DatabaseConnect DisplayName="Connect" ProviderName="System.Data.SqlClient" ConnectionString="Server=db01.example.net;Database=Orders;User Id=svc;Password=${SECRET};" sap2010:WorkflowViewState.IdRef="DatabaseConnect_1" />
    <ui:InvokeWorkflowFile DisplayName="Dynamic" WorkflowFileName="[in_Name]" sap2010:WorkflowViewState.IdRef="InvokeWorkflowFile_2" />
  </Sequence>
</Activity>`;

const SUB = `<Activity x:Class="Sub" ${NS}>
  <Sequence sap2010:WorkflowViewState.IdRef="Sequence_2">
    <ui:AddQueueItem DisplayName="Add queue item" QueueName="[in_Queue]" sap2010:WorkflowViewState.IdRef="AddQueueItem_1" />
  </Sequence>
</Activity>`;

const DEAD = `<Activity x:Class="Dead" ${NS}>
  <Sequence sap2010:WorkflowViewState.IdRef="Sequence_3">
    <ui:GetRobotAsset AssetName="Never_Used_Asset" sap2010:WorkflowViewState.IdRef="GetRobotAsset_9" />
  </Sequence>
</Activity>`;

const PROJECT = JSON.stringify({
  name: "Synthetic.Process", main: "Main.xaml", targetFramework: "Windows", expressionLanguage: "VisualBasic",
  studioVersion: "25.10.0", dependencies: { "UiPath.System.Activities": "[25.10.0]", "Shared.Library": "[1.2.0]" },
  designOptions: { outputType: "Process" },
});

const BINDINGS = JSON.stringify({ version: "2.0", resources: [{ resource: "asset", key: "Shared.Bound_Asset",
  value: { name: { defaultValue: "Bound_Asset" }, folderPath: { defaultValue: "Shared" } }, metadata: { ActivityName: "Get bound asset" } }] });

const APPMETA = JSON.stringify({ Version: "1.0", Metadata: [{ ApplicationType: "WindowsApplication",
  ExecutablePath: { Value: "legacyerp.exe", IsExpression: false }, Url: null }] });

const SIMPLE = `<Activity x:Class="Main" ${NS}>
  <ui:GetRobotAsset AssetName="ASSET_NAME" sap2010:WorkflowViewState.IdRef="GetRobotAsset_1" />
</Activity>`;

/** Minimal zip writer: [[name, Buffer|string], ...] -> Buffer (deflate). */
export function zip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const comp = zlib.deflateRawSync(data);
    const nameBuf = Buffer.from(name, "utf8");
    const crc = zlib.crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, nameBuf, comp);
    central.push(ch, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

export function xlsx(sheets) {
  const shared = [];
  const idx = new Map();
  const sid = (v) => {
    if (!idx.has(v)) { idx.set(v, shared.length); shared.push(v); }
    return idx.get(v);
  };
  const files = [];
  const wb = [];
  const rels = [];
  Object.entries(sheets).forEach(([name, rows], i) => {
    const n = i + 1;
    wb.push(`<sheet name="${name}" sheetId="${n}" r:id="rId${n}"/>`);
    rels.push(`<Relationship Id="rId${n}" Target="worksheets/sheet${n}.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"/>`);
    const body = rows.map((row, r) => `<row r="${r + 1}">` + row.map((v, c) => `<c r="${String.fromCharCode(65 + c)}${r + 1}" t="s"><v>${sid(v)}</v></c>`).join("") + "</row>").join("");
    files.push([`xl/worksheets/sheet${n}.xml`, `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`]);
  });
  files.push(["xl/workbook.xml", '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' + wb.join("") + "</sheets></workbook>"]);
  files.push(["xl/_rels/workbook.xml.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + rels.join("") + "</Relationships>"]);
  files.push(["xl/sharedStrings.xml", '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' + shared.map((s) => `<si><t>${s}</t></si>`).join("") + "</sst>"]);
  return zip(files);
}

export function nupkg(file, pid, ver, files, dlls = {}) {
  const entries = [[`${pid}.nuspec`, `<package><metadata><id>${pid}</id><version>${ver}</version></metadata></package>`]];
  for (const [rel, data] of Object.entries(files)) entries.push(["content/" + rel, data]);
  for (const [rel, data] of Object.entries(dlls)) entries.push([rel, data]);
  fs.writeFileSync(file, zip(entries));
}

export function run(index, ...args) {
  // A bounded wait: a command that hangs fails its test, naming the command, instead of stalling the whole suite.
  const r = spawnSync(process.execPath, [SCRIPT, "--index-dir", index, ...args], { encoding: "utf8", timeout: 120 * 1000, killSignal: "SIGKILL" });
  if (r.error && r.error.code === "ETIMEDOUT") throw new Error(`automation-index ${args.join(" ")} did not finish in 120 s`);
  return r;
}

function write(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

const openDb = (index) => new DatabaseSync(path.join(index, "index.db"));

describe("extraction from a synthetic package", () => {
  let tmp, index, db;
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-test-"));
    index = path.join(tmp, "index");
    const supplied = path.join(tmp, "supplied");
    fs.mkdirSync(supplied);
    const config = xlsx({
      Settings: [["Name", "Value"], ["QueueKey", "Q_Invoices"], ["ApiPassword", SECRET], ["PortalUrl", "https://portal.example.com"],
        ["ReportDb", `Server=rpt.example.net;Database=Rpt;Password=${SECRET}`]],
      Assets: [["Name", "Asset"], ["OrchUrl", "Url_Asset"]],
    });
    nupkg(path.join(supplied, "Synthetic.Process.1.0.0.nupkg"), "Synthetic.Process", "1.0.0", {
      "project.json": PROJECT, "Main.xaml": MAIN, "Framework/Sub.xaml": SUB, "Dead.xaml": DEAD,
      "Data/Config.xlsx": config, "bindings_v2.json": BINDINGS, "applicationsMetadata.json": APPMETA,
    });
    const u16 = (s) => Buffer.from(s, "utf16le");
    const dll = Buffer.concat([u16("https://compiled.example.com/api"), Buffer.alloc(2), u16("/api/orders/submit"), Buffer.alloc(2),
      u16("Compiled_Process.Framework.InitAllSettings")]);
    nupkg(path.join(supplied, "Compiled.Process.2.0.0.nupkg"), "Compiled.Process", "2.0.0", {
      "project.json": JSON.stringify({ name: "Compiled.Process", main: "Main.xaml", targetFramework: "Portable" }), "bindings_v2.json": BINDINGS,
    }, { "lib/net8.0/Compiled.Process.dll": dll });
    let r = run(index, "extract", "--nupkg", supplied);
    assert.equal(r.status, 0, r.stderr);
    r = run(index, "review");
    assert.equal(r.status, 0, r.stderr);
    db = openDb(index);
  });

  const edges = (kind, pkg = "Synthetic.Process") =>
    db.prepare("SELECT value, normalized, extractor, confidence, detail FROM edge WHERE package_id=? AND kind=?").all(pkg, kind);
  const norms = (kind, pkg) => new Set(edges(kind, pkg).map((r) => r.normalized));

  test("applications from selectors, TargetApp and Studio metadata", () => {
    assert.ok(norms("uses_application").has("msedge.exe"));
    assert.ok(norms("uses_application").has("legacyerp.exe"));
    const ex = new Set(edges("uses_application").filter((r) => r.normalized === "legacyerp.exe").map((r) => r.extractor));
    assert.ok(ex.has("studio_applications_metadata"));
    assert.ok(ex.has("xaml:selector"));
  });

  test("URLs are normalized to hosts", () => {
    assert.ok(norms("targets_url").has("portal.example.com"));
    assert.ok(norms("calls_api").has("api.example.org"));
  });

  test("static credential and bound asset", () => {
    assert.ok(norms("reads_credential").has("cred_portal"));
    assert.ok(norms("reads_asset").has("bound_asset"));
  });

  test("Config Assets sheet values are read as asset names", () => {
    const rows = edges("reads_asset").filter((r) => r.normalized === "url_asset");
    assert.equal(rows[0]?.extractor, "config_assets_sheet");
  });

  test("queue traced through argument and Config", () => {
    const rows = edges("uses_queue").filter((r) => r.normalized === "q_invoices");
    assert.ok(rows.length, JSON.stringify(edges("uses_queue")));
    assert.match(rows[0].extractor, /trace/);
    assert.match(rows[0].detail, /Config 'QueueKey'/);
  });

  test("database target without credentials", () => {
    assert.ok(norms("uses_database").has("db01.example.net/orders"));
  });

  test("secrets are never stored in clear", () => {
    for (const { name: table } of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
      for (const { name: col } of db.prepare(`PRAGMA table_info(${table})`).all()) {
        const hit = db.prepare(`SELECT count(*) n FROM ${table} WHERE CAST(${col} AS TEXT) LIKE ?`).get(`%${SECRET}%`).n;
        assert.equal(hit, 0, `secret found in ${table}.${col}`);
      }
    }
  });

  test("hard-coded secrets are findings", () => {
    const details = edges("hardcoded_secret").map((r) => r.detail);
    assert.ok(details.some((d) => d.includes("connection string")), details.join("|"));
    assert.ok(details.some((d) => d.includes("ApiPassword")), details.join("|"));
    assert.ok(db.prepare("SELECT count(*) n FROM finding WHERE rule='AI-SEC-001'").get().n >= 2);
  });

  test("reachability", () => {
    const rows = Object.fromEntries(db.prepare("SELECT path, reachable FROM workflow WHERE package_id='Synthetic.Process'").all().map((r) => [r.path, r.reachable]));
    assert.equal(rows["Main.xaml"], 1);
    assert.equal(rows["Framework/Sub.xaml"], 1);
    assert.equal(rows["Dead.xaml"], null); // Main has a dynamic invoke: unknown, not dead
  });

  test("every edge has provenance", () => {
    assert.equal(db.prepare("SELECT count(*) n FROM edge WHERE file IS NULL OR extractor IS NULL OR confidence IS NULL").get().n, 0);
  });

  test("compiled package is marked and low confidence", () => {
    assert.equal(db.prepare("SELECT status FROM coverage WHERE package_id='Compiled.Process' AND stage='extract'").get().status, "compiled_only");
    assert.deepEqual([...new Set(edges("calls_api", "Compiled.Process").map((r) => r.confidence))], ["low"]);
    assert.ok(norms("reads_asset", "Compiled.Process").has("bound_asset"));
    assert.ok(db.prepare("SELECT count(*) n FROM workflow WHERE package_id='Compiled.Process' AND kind='compiled'").get().n > 0);
  });

  test("query is read-only", () => {
    const edgesBefore = db.prepare("SELECT count(*) n FROM edge").get().n;
    const stray = path.join(tmp, "vacuum-copy.db");
    // Layer 1: statement filter.
    for (const sql of ["DELETE FROM edge", "SELECT 1; DELETE FROM edge", `VACUUM INTO '${stray}'`, `ATTACH '${stray}' AS x`,
      "PRAGMA query_only = OFF", "DROP TABLE edge"]) {
      const r = run(index, "query", sql);
      assert.notEqual(r.status, 0, sql);
      assert.match(r.stderr, /read-only|one statement/, sql);
    }
    // Layer 2: SQLite itself, for a write that passes the filter.
    const r = run(index, "query", "WITH x AS (SELECT 1) INSERT INTO meta VALUES ('k', 'v')");
    assert.notEqual(r.status, 0);
    assert.match(r.stderr.replace(/[\s-]/g, "").toLowerCase(), /readonly/);
    assert.equal(db.prepare("SELECT count(*) n FROM edge").get().n, edgesBefore);
    assert.equal(db.prepare("SELECT count(*) n FROM meta WHERE key='k'").get().n, 0);
    assert.ok(!fs.existsSync(stray));
    // Reads still work, including ';' inside strings and comments.
    const ok = run(index, "query", "/* c */ SELECT ';' AS s, count(*) FROM edge -- x; y", "--format", "json");
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout)[0].s, ";");
  });

  test("restrictions", () => {
    const pol = path.join(tmp, "restrict.json");
    fs.writeFileSync(pol, JSON.stringify({ applications: { allow: ["msedge.exe"] }, urls: { deny: ["*.example.org"] } }));
    const r = run(index, "review", "--restrictions", pol);
    assert.equal(r.status, 0, r.stderr);
    const subjects = new Set(openDb(index).prepare("SELECT subject FROM finding WHERE rule='AI-GOV-001'").all().map((x) => x.subject));
    assert.ok(subjects.has("legacyerp.exe"));
    assert.ok(subjects.has("api.example.org"));
    assert.ok(!subjects.has("msedge.exe"));
  });

  test("cards", () => {
    const r = run(index, "cards");
    assert.equal(r.status, 0, r.stderr);
    assert.match(fs.readFileSync(path.join(index, "INDEX.md"), "utf8"), /Synthetic\.Process/);
  });

  test("helpers", async () => {
    const m = await import(pathToFileURL(SCRIPT).href);
    assert.ok(!m.scrub("Server=a;Password=pw123;").includes("pw123"));
    assert.ok(!m.scrub("https://user:pw123@host/x").includes("pw123"));
    assert.equal(m.resolveVersion("[1.2.3]"), "1.2.3");
    assert.equal(m.resolveVersion("[1.0, 2.0)"), null);
  });
});

describe("layouts: one project, a repo of many, nested solutions", () => {
  let tmp, index, db;
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-layout-"));
    const repo = path.join(tmp, "repo");
    const project = (rel, name, asset, deps = {}) => {
      write(path.join(repo, rel, "project.json"), JSON.stringify({ name, main: "Main.xaml", targetFramework: "Windows", dependencies: deps }));
      write(path.join(repo, rel, "Main.xaml"), SIMPLE.replace("ASSET_NAME", asset));
    };
    write(path.join(repo, "SolutionA", "SolutionA.uipx"), "{}");
    project("SolutionA/Dispatcher", "Dispatcher", "A_Dispatcher", { "Shared.Library": "[1.0.0]" });
    project("SolutionA/Performer", "Performer", "A_Performer");
    write(path.join(repo, "nested", "deeper", "SolutionB", "SolutionB.uipx"), "{}");
    project("nested/deeper/SolutionB/copy1", "Duplicate", "Dup_One");
    project("nested/deeper/SolutionB/copy2", "Duplicate", "Dup_Two");
    project("outer", "Outer", "Outer_Asset");
    project("outer/inner", "Inner", "Inner_Asset");
    write(path.join(repo, "libs", "Shared.Library", "project.json"), JSON.stringify({ name: "Shared.Library", main: "Login.xaml", targetFramework: "Windows", designOptions: { outputType: "Library" } }));
    write(path.join(repo, "libs", "Shared.Library", "Login.xaml"), `<Activity x:Class="Login" ${NS}>\n  <ui:GetRobotCredential AssetName="Lib_Credential" sap2010:WorkflowViewState.IdRef="GetRobotCredential_7" />\n</Activity>`);
    write(path.join(repo, "agents", "Helper", "agent.json"), "{}");
    write(path.join(repo, "agents", "Helper", "project.uiproj"), "{}");
    index = path.join(tmp, "index");
    const r = run(index, "extract", "--source", repo);
    assert.equal(r.status, 0, r.stderr);
    db = openDb(index);
  });

  test("every project indexed once", () => {
    const names = db.prepare("SELECT package_id FROM package WHERE kind <> 'other' ORDER BY package_id").all().map((r) => r.package_id);
    assert.deepEqual(names, ["Dispatcher", "Duplicate", "Duplicate", "Inner", "Outer", "Performer", "Shared.Library"]);
  });

  test("duplicate names kept apart", () => {
    assert.equal(new Set(db.prepare("SELECT version FROM package WHERE package_id='Duplicate'").all().map((r) => r.version)).size, 2);
    assert.deepEqual(new Set(db.prepare("SELECT normalized FROM edge WHERE package_id='Duplicate'").all().map((r) => r.normalized)), new Set(["dup_one", "dup_two"]));
  });

  test("nested project not counted in outer", () => {
    assert.deepEqual(db.prepare("SELECT DISTINCT normalized FROM edge WHERE package_id='Outer'").all().map((r) => r.normalized), ["outer_asset"]);
    assert.deepEqual(db.prepare("SELECT path FROM workflow WHERE package_id='Outer'").all().map((r) => r.path), ["Main.xaml"]);
  });

  test("solution recorded", () => {
    const sol = Object.fromEntries(db.prepare("SELECT package_id, solution FROM package WHERE package_id IN ('Dispatcher','Outer')").all().map((r) => [r.package_id, r.solution]));
    assert.match(sol.Dispatcher, /SolutionA$/);
    assert.equal(sol.Outer, null);
    const dup = [...new Set(db.prepare("SELECT solution FROM package WHERE package_id='Duplicate'").all().map((r) => r.solution))];
    assert.equal(dup.length, 1);
    assert.match(dup[0], /nested\/deeper\/SolutionB$/);
  });

  test("non-RPA project reported, not skipped", () => {
    assert.equal(db.prepare("SELECT status FROM coverage WHERE package_id='Helper'").get().status, "unsupported");
  });

  test("library from source is inherited", () => {
    const rows = db.prepare("SELECT normalized, via FROM v_edge_all WHERE root_package_id='Dispatcher'").all();
    assert.ok(rows.some((r) => r.normalized === "lib_credential" && r.via.startsWith("Shared.Library@source")));
  });

  test("single nupkg file", () => {
    const pkg = path.join(tmp, "One.Process.1.0.0.nupkg");
    nupkg(pkg, "One.Process", "1.0.0", { "project.json": JSON.stringify({ name: "One.Process", main: "Main.xaml" }), "Main.xaml": SIMPLE.replace("ASSET_NAME", "One_Asset") });
    const idx = path.join(tmp, "index-one");
    const r = run(idx, "extract", "--nupkg", pkg);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(openDb(idx).prepare("SELECT package_id, version FROM package").all().map((x) => ({ ...x })), [{ package_id: "One.Process", version: "1.0.0" }]);
  });

  test("re-extract is incremental and stable", () => {
    const before = db.prepare("SELECT count(*) n FROM edge").get().n;
    const r = run(index, "extract", "--source", path.join(tmp, "repo"));
    assert.equal(r.status, 0, r.stderr);
    const db2 = openDb(index);
    assert.equal(db2.prepare("SELECT count(*) n FROM edge").get().n, before);
    assert.equal(db2.prepare("SELECT count(*) n FROM package").get().n, 8);
  });
});

describe("hostile and broken input", () => {
  let tmp, index, db, result, fileLinks;
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hostile-"));
    const pk = path.join(tmp, "pkgs");
    fs.mkdirSync(pk);
    const ok = SIMPLE.replace("ASSET_NAME", "Fine_Asset");
    const pj = (n) => JSON.stringify({ name: n, main: "Main.xaml" });
    const spec = (id) => [`${id}.nuspec`, `<package><metadata><id>${id}</id><version>1.0.0</version></metadata></package>`];
    fs.writeFileSync(path.join(pk, "slip.nupkg"), zip([spec("Slip"), ["content/project.json", pj("Slip")], ["content/Main.xaml", ok],
      ["content/../../../escaped.txt", "X"], ["content/..%2f..%2fescaped2.txt", "X"], ["/abs-escaped.txt", "X"], ["content/C:/escaped4.txt", "X"]]));
    fs.writeFileSync(path.join(pk, "empty.nupkg"), Buffer.alloc(0));
    fs.writeFileSync(path.join(pk, "notzip.nupkg"), "not a zip");
    const bl = `<!DOCTYPE l [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]><Activity ${NS}><ui:GetRobotAsset AssetName="&b;"/></Activity>`;
    const deep = "<a>".repeat(100 * 1000) + "</a>".repeat(100 * 1000);
    fs.writeFileSync(path.join(pk, "xml.nupkg"), zip([spec("Xml"), ["content/project.json", pj("Xml")], ["content/Main.xaml", ok],
      ["content/laughs.xaml", bl], ["content/deep.xaml", deep], ["content/broken.xaml", "<Activity><a></Activity>"],
      ["content/utf16.xaml", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`<Activity ${NS}><ui:GetRobotAsset AssetName="Wide_Asset"/></Activity>`, "utf16le")])]]));
    const src = path.join(tmp, "src", "P1");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "project.json"), pj("P1"));
    fs.writeFileSync(path.join(src, "Main.xaml"), ok);
    fs.writeFileSync(path.join(src, "inside.txt"), "INSIDE");
    fs.writeFileSync(path.join(tmp, "outside.txt"), "OUTSIDE_SECRET");
    fileLinks = link(path.join(tmp, "outside.txt"), path.join(src, "leak.txt")) && link(path.join(src, "inside.txt"), path.join(src, "inner-link.txt"));
    link(path.join(tmp, "src"), path.join(src, "loop"));
    index = path.join(tmp, "index");
    const t0 = Date.now();
    result = run(index, "extract", "--nupkg", pk, "--source", path.join(tmp, "src"));
    result.seconds = (Date.now() - t0) / 1000;
    db = openDb(index);
  });

  test("the run survives and finishes quickly", () => {
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.seconds < 20, `took ${result.seconds}s`);
  });

  test("nothing escapes the index folder", () => {
    for (const f of ["escaped.txt", "escaped2.txt", "abs-escaped.txt", "escaped4.txt"]) {
      assert.ok(!fs.existsSync(path.join(tmp, f)) && !fs.existsSync(path.join(path.dirname(tmp), f)) && !fs.existsSync("/" + f), f);
    }
    const hits = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/escaped/.test(e.name)) hits.push(p); } };
    walk(index);
    assert.deepEqual(hits, []);
  });

  test("symlinks never pull files from outside the project", (t) => {
    if (!fileLinks) return t.skip(NO_FILE_LINKS);
    const tree = fs.readdirSync(path.join(index, "src")).map((d) => path.join(index, "src", d)).find((d) => d.includes("P1"));
    const files = fs.readdirSync(tree);
    assert.ok(!files.includes("leak.txt"));
    assert.ok(files.includes("inner-link.txt")); // a link that stays inside the project is fine
    const grep = (d) => fs.readdirSync(d, { withFileTypes: true }).some((e) => { const p = path.join(d, e.name); return e.isDirectory() ? grep(p) : fs.readFileSync(p, "utf8").includes("OUTSIDE_SECRET"); });
    assert.ok(!grep(index.replace(/index$/, "index/src")));
  });

  test("review rows keep their columns aligned (rules select NULL more than once)", () => {
    const r = run(index, "review");
    assert.equal(r.status, 0, r.stderr);
    const f = openDb(index).prepare("SELECT package_id, version, subject, detail FROM finding WHERE rule='AI-COV-001' AND package_id='empty.nupkg'").get();
    assert.equal(f.version, "?");
    assert.equal(f.subject, "empty.nupkg@?");
    assert.match(f.detail, /^parse_error: /);
    // AI-RES-004 selects NULL, NULL, NULL, name, detail, NULL: the subject must be the asset name.
    const w = openDb(index);
    w.prepare("INSERT INTO orch_asset VALUES ('k1', 'f1', 'Shared', 'Unused_Asset_Name', 'Text', 'Global', 0, '')").run();
    // AI-RES-004 also needs the process list (its coverage counts deployed packages that were not read)
    w.prepare("INSERT INTO process VALUES ('K1','Old','f1','Shared','P','1',NULL,NULL,NULL,1,0,NULL,'[]',NULL,NULL)").run();
    w.close();
    const r2 = run(index, "review");
    assert.equal(r2.status, 0, r2.stderr);
    const g = openDb(index).prepare("SELECT package_id, version, subject, detail FROM finding WHERE rule='AI-RES-004'").get();
    assert.equal(g.package_id, null);
    assert.equal(g.version, null);
    assert.equal(g.subject, "Unused_Asset_Name");
    assert.match(g.detail, /^folder Shared; type Text/);
  });

  test("broken packages are recorded, not fatal", () => {
    const st = Object.fromEntries(db.prepare("SELECT package_id, status FROM coverage WHERE stage='extract'").all().map((r) => [r.package_id, r.status]));
    assert.equal(st["empty.nupkg"], "parse_error");
    assert.equal(st["notzip.nupkg"], "parse_error");
    assert.equal(st.Slip, "indexed");
    assert.equal(st.Xml, "partial"); // read, but one workflow could not be parsed
  });

  test("entities are not expanded and broken XML is a parse error", () => {
    const wf = Object.fromEntries(db.prepare("SELECT path, parse_error FROM workflow WHERE package_id='Xml'").all().map((r) => [r.path, r.parse_error]));
    assert.match(wf["laughs.xaml"], /DTD|entity/i);
    assert.match(wf["broken.xaml"], /mismatched/);
    assert.equal(wf["deep.xaml"], null);
    assert.equal(db.prepare("SELECT count(*) n FROM edge WHERE value LIKE 'aaaaaaaaaa%'").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM edge WHERE normalized='wide_asset'").get().n, 1);
  });
});

describe("regressions found in review", () => {
  const SEC = "Zq9SecretVal";
  let tmp, db, m;
  before(async () => {
    m = await import(pathToFileURL(SCRIPT).href);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-review-"));
    const main = `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1">
 <ui:InvokeCode Code="Dim a = &quot;https://h.example.com/one&quot;&#xA;Dim b = &quot;https://h.example.com/two&quot;" sap2010:WorkflowViewState.IdRef="IC1"/>
 <ui:InvokeWorkflowFile WorkflowFileName="[&quot;Sub.xaml?pass=${SEC}&quot;]" sap2010:WorkflowViewState.IdRef="IW1"/>
 <ui:HttpClient EndPoint="https://api.example.com/x?client_secret=${SEC}&amp;pass=${SEC}&amp;sig=${SEC}" sap2010:WorkflowViewState.IdRef="H2"/>
</Sequence></Activity>`;
    const cfg = xlsx({ Settings: [["Name", "Value"], ["SAPPass", SEC], ["UserPass_Dev", SEC], ["DbPassphrase", SEC], ["Pin", SEC], ["PassportUrl", "https://p.example.com"]] });
    const cs = `class C {\n var a = system.GetAsset("Asset_One");\n var b = system.GetAsset("Asset_One");\n}`;
    nupkg(path.join(tmp, "p.nupkg"), "P", "1.0.0", { "project.json": JSON.stringify({ name: "P", main: "Main.xaml" }), "Main.xaml": main,
      "Data/Config.xlsx": cfg, "Coded.cs": cs, "appconfig.json": JSON.stringify({ Pass: SEC }),
      "bindings_v2.json": JSON.stringify({ resources: [{ resource: "asset", value: { name: { defaultValue: "B" } }, metadata: { ActivityName: `pwd=${SEC}` } }] }) });
    const r = run(path.join(tmp, "ix"), "extract", "--nupkg", path.join(tmp, "p.nupkg"));
    assert.equal(r.status, 0, r.stderr);
    db = openDb(path.join(tmp, "ix"));
  });

  test("credential-like names and URL parameters are never stored in clear", () => {
    for (const { name: t } of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
      for (const { name: c } of db.prepare(`PRAGMA table_info(${t})`).all()) {
        assert.equal(db.prepare(`SELECT count(*) n FROM ${t} WHERE CAST(${c} AS TEXT) LIKE ?`).get(`%${SEC}%`).n, 0, `${t}.${c}`);
      }
    }
    assert.equal(db.prepare("SELECT value FROM config_key WHERE name='PassportUrl'").get().value, "https://p.example.com"); // not a secret
    assert.ok(m.scrub("a?pass=x1").includes("redacted"));
    for (const t of ['Password="my secret value"', "{'password': 'two words here'}", "pwd=abc def;Server=x", 'Server=s;Password="p;q r";Database=d']) {
      for (const w of ["secret", "value", "words", "def", "q r"]) assert.ok(!(m.scrub(t).includes(w) && t.includes(w)), `${t} -> ${m.scrub(t)}`);
    }
    assert.equal(m.scrub("pwd=abc def;Server=x"), "pwd=<redacted len=7>;Server=x");
    assert.ok(!m.scrub("bypass=yes").includes("redacted"));
  });

  test("distinct values and per-line evidence are kept", () => {
    assert.deepEqual(db.prepare("SELECT value FROM edge WHERE activity LIKE 'IC1%' AND kind='targets_url' ORDER BY value").all().map((r) => r.value),
      ["https://h.example.com/one", "https://h.example.com/two"]);
    assert.deepEqual(db.prepare("SELECT line FROM edge WHERE file='Coded.cs' AND kind='reads_asset' ORDER BY line").all().map((r) => r.line), [2, 3]);
  });

  test("nested namespace declarations stay linear", () => {
    let s = "";
    const n = 20 * 1000;
    for (let i = 0; i < n; i++) s += `<p${i}:e xmlns:p${i}="urn:${i}">`;
    for (let i = n - 1; i >= 0; i--) s += `</p${i}:e>`;
    const t0 = Date.now();
    const root = m.parseXml(Buffer.from(s));
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
    assert.equal(root.ns, "urn:0");
    assert.throws(() => m.parseXml(Buffer.from('<a xmlns:p="urn:x"><p:b/></a><!-- --><q:c/>')));
    assert.throws(() => m.parseXml(Buffer.from('<a><p:b xmlns:p="urn:x"/><p:c/></a>')), /unbound prefix/); // scope ends with the element
  });
});

describe("second review: findings reproduced as tests", () => {
  const SEC = "DEMO_SECRET";
  let tmp, m;
  const extract = (index, ...args) => {
    const r = run(index, "extract", ...args);
    return r;
  };
  const proj = (dir, name, files, extra = {}) => {
    write(path.join(dir, "project.json"), JSON.stringify({ name, main: "Main.xaml", ...extra }));
    for (const [rel, txt] of Object.entries(files)) write(path.join(dir, rel), txt);
  };
  const act = (body) => `<Activity ${NS}>${body}</Activity>`;
  before(async () => {
    m = await import(pathToFileURL(SCRIPT).href);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-r2-"));
  });

  test("F1 secrets in metadata, quoted values, encoded names and secret properties are redacted", () => {
    const d = path.join(tmp, "f1");
    fs.mkdirSync(d, { recursive: true });
    nupkg(path.join(d, "p.nupkg"), "F1", "1.0.0", {
      "project.json": JSON.stringify({ name: "F1", main: "Main.xaml", description: `Password="${SEC}"` }),
      "Main.xaml": act(`<ui:HttpClient EndPoint="https://a.example.com/?%74oken=${SEC}" sap2010:WorkflowViewState.IdRef="H1"/>
        <ui:SendMail Password="https://${SEC}.example.com/" sap2010:WorkflowViewState.IdRef="M1"/>`),
      "bindings_v2.json": JSON.stringify({ resources: [{ resource: "asset", value: { name: { defaultValue: "B" } }, metadata: { Password: SEC, ActivityName: "x" } }] }),
    });
    const r = extract(path.join(d, "ix"), "--nupkg", path.join(d, "p.nupkg"));
    assert.equal(r.status, 0, r.stderr);
    const db = openDb(path.join(d, "ix"));
    for (const { name: t } of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
      for (const { name: c } of db.prepare(`PRAGMA table_info(${t})`).all()) {
        assert.equal(db.prepare(`SELECT count(*) n FROM ${t} WHERE CAST(${c} AS TEXT) LIKE ?`).get(`%${SEC}%`).n, 0, `${t}.${c}`);
      }
    }
  });

  test("F2 a symlinked folder inside the index never redirects writes outside it", () => {
    const d = path.join(tmp, "f2");
    const outside = path.join(d, "outside");
    fs.mkdirSync(outside, { recursive: true });
    proj(path.join(d, "repo", "P"), "P", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "A") });
    fs.mkdirSync(path.join(d, "ix"), { recursive: true });
    link(outside, path.join(d, "ix", "src"));
    extract(path.join(d, "ix"), "--source", path.join(d, "repo"));
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  test("F3 the dependency closure has one row per reachable package, even with diamonds and cycles", () => {
    const d = path.join(tmp, "f3");
    const lib = (n, deps, asset) => proj(path.join(d, "repo", n), n, asset ? { "Main.xaml": SIMPLE.replace("ASSET_NAME", asset) } : {}, { dependencies: deps });
    lib("A", { B: "[1.0.0]", C: "[1.0.0]" });
    lib("B", { D: "[1.0.0]" });
    lib("C", { D: "[1.0.0]" });
    lib("D", {}, "D_Asset");
    lib("X", { Y: "[1.0.0]" });
    lib("Y", { X: "[1.0.0]" });
    const r = extract(path.join(d, "ix"), "--source", path.join(d, "repo"));
    assert.equal(r.status, 0, r.stderr);
    const db = openDb(path.join(d, "ix"));
    assert.equal(db.prepare("SELECT count(*) n FROM v_edge_all WHERE root_package_id='A' AND normalized='d_asset'").get().n, 1);
    assert.ok(db.prepare("SELECT count(*) n FROM dep_closure WHERE root_id='X'").get().n <= 2);
  });

  test("F4 size limits cover every archive read and spreadsheet dimensions", () => {
    const d = path.join(tmp, "f4");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "big.nupkg"), zip([["Big.nuspec", Buffer.alloc(51 * 1024 * 1024, 0x20)], ["content/project.json", "{}"]]));
    const wide = zip([["xl/workbook.xml", '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Settings" sheetId="1" r:id="rId1"/></sheets></workbook>'],
      ["xl/_rels/workbook.xml.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" Type="x"/></Relationships>'],
      ["xl/worksheets/sheet1.xml", '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="ZZZZ1" t="inlineStr"><is><t>x</t></is></c></row></sheetData></worksheet>']]);
    nupkg(path.join(d, "wide.nupkg"), "Wide", "1.0.0", { "project.json": JSON.stringify({ name: "Wide" }), "Data/Config.xlsx": wide });
    const t0 = Date.now();
    const r = extract(path.join(d, "ix"), "--nupkg", d);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(Date.now() - t0 < 10000);
    const db = openDb(path.join(d, "ix"));
    assert.match(db.prepare("SELECT detail FROM coverage WHERE package_id='big.nupkg'").get().detail, /limit/i);
    assert.notEqual(db.prepare("SELECT status FROM coverage WHERE package_id='Wide' AND stage='extract'").get().status, "parse_error");
    assert.equal(db.prepare("SELECT count(*) n FROM coverage WHERE package_id='Wide' AND stage LIKE 'config:%'").get().n, 0);
    assert.throws(() => m.readXlsx(Buffer.from("x")));
  });

  test("F5 a long single-line document parses in linear time", () => {
    const s = "<r>" + "<a/>".repeat(400 * 1000) + "</r>";
    const t0 = Date.now();
    const root = m.parseXml(Buffer.from(s));
    assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms`);
    assert.equal(root.children.length, 400 * 1000);
  });

  test("F6 query accepts only read-only PRAGMAs", () => {
    const d = path.join(tmp, "f6");
    proj(path.join(d, "repo", "P"), "P", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "A") });
    extract(path.join(d, "ix"), "--source", path.join(d, "repo"));
    for (const sql of ["PRAGMA wal_checkpoint(TRUNCATE)", "PRAGMA journal_mode", "PRAGMA optimize", "PRAGMA incremental_vacuum"]) {
      const r = run(path.join(d, "ix"), "query", sql);
      assert.notEqual(r.status, 0, sql);
    }
    assert.equal(run(path.join(d, "ix"), "query", "PRAGMA table_info(edge)").status, 0);
  });

  test("F8 renaming a source file re-indexes the project", () => {
    const d = path.join(tmp, "f8");
    const p = path.join(d, "repo", "P");
    proj(p, "P", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "A"), "Sub.xaml": SIMPLE.replace("ASSET_NAME", "B") });
    extract(path.join(d, "ix"), "--source", path.join(d, "repo"));
    fs.renameSync(path.join(p, "Sub.xaml"), path.join(p, "Renamed.xaml"));
    extract(path.join(d, "ix"), "--source", path.join(d, "repo"));
    const paths = openDb(path.join(d, "ix")).prepare("SELECT path FROM workflow ORDER BY path").all().map((r) => r.path);
    assert.deepEqual(paths, ["Main.xaml", "Renamed.xaml"]);
  });

  test("F9 a changed package drops analyzer results and stale facts", () => {
    const d = path.join(tmp, "f9");
    const p = path.join(d, "repo", "P");
    proj(p, "P", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "A") });
    const ix = path.join(d, "ix");
    extract(ix, "--source", path.join(d, "repo"));
    const w = openDb(ix);
    const ver = w.prepare("SELECT version FROM package WHERE package_id='P'").get().version;
    w.prepare("INSERT INTO analyzer_run VALUES ('P', ?, 'ok', NULL, 1, 0, 0, 'x', 'now')").run(ver);
    w.prepare("INSERT INTO analyzer_finding VALUES ('P', ?, 'Error', 'R', 'E', 'Main.xaml', '', '', 'old', '')").run(ver);
    w.close();
    write(path.join(p, "Main.xaml"), SIMPLE.replace("ASSET_NAME", "Changed"));
    extract(ix, "--source", path.join(d, "repo"));
    const db = openDb(ix);
    assert.equal(db.prepare("SELECT count(*) n FROM analyzer_run").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM analyzer_finding").get().n, 0);
    // replaced by a package without project.json: old facts go
    const pk = path.join(d, "pk");
    fs.mkdirSync(pk, { recursive: true });
    nupkg(path.join(pk, "q.nupkg"), "Q", "1.0.0", { "project.json": JSON.stringify({ name: "Q", main: "Main.xaml" }), "Main.xaml": SIMPLE.replace("ASSET_NAME", "QA") });
    extract(ix, "--nupkg", pk);
    fs.writeFileSync(path.join(pk, "q.nupkg"), zip([["Q.nuspec", "<package><metadata><id>Q</id><version>1.0.0</version></metadata></package>"], ["content/flow.json", "{}"]]));
    extract(ix, "--nupkg", pk);
    assert.equal(openDb(ix).prepare("SELECT count(*) n FROM edge WHERE package_id='Q'").get().n, 0);
  });

  test("F10 an index inside the source tree is not read back as source", () => {
    const d = path.join(tmp, "f10");
    proj(path.join(d, "P"), "P", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "A") });
    extract(path.join(d, "P", "automation-index"), "--source", path.join(d, "P"));
    extract(path.join(d, "P", "automation-index"), "--source", path.join(d, "P"));
    assert.equal(openDb(path.join(d, "P", "automation-index")).prepare("SELECT count(*) n FROM package").get().n, 1);
  });

  test("F11 folder names that sanitize alike keep separate source trees", () => {
    const d = path.join(tmp, "f11");
    proj(path.join(d, "repo", "a", "b"), "P", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "One") });
    proj(path.join(d, "repo", "a_b"), "P", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "Two") });
    extract(path.join(d, "ix"), "--source", path.join(d, "repo"));
    assert.equal(fs.readdirSync(path.join(d, "ix", "src")).length, 2);
  });

  test("F12/F13 Config inside a larger expression and later assignments are not resolved", () => {
    const d = path.join(tmp, "f12");
    const cfg = xlsx({ Settings: [["Name", "Value"], ["QueueKey", "Base"]] });
    proj(path.join(d, "repo", "P"), "P", {
      "Main.xaml": act(`<Sequence sap2010:WorkflowViewState.IdRef="S1">
        <ui:AddQueueItem QueueName="[Config(&quot;QueueKey&quot;) &amp; &quot;_Suffix&quot;]" sap2010:WorkflowViewState.IdRef="Q1"/>
        <ui:AddQueueItem QueueName="[q]" sap2010:WorkflowViewState.IdRef="Q2"/>
        <Assign sap2010:WorkflowViewState.IdRef="A1"><Assign.To><OutArgument x:TypeArguments="x:String">[q]</OutArgument></Assign.To><Assign.Value><InArgument x:TypeArguments="x:String">Future</InArgument></Assign.Value></Assign>
      </Sequence>`),
    });
    fs.writeFileSync(path.join(d, "repo", "P", "Config.xlsx"), cfg);
    extract(path.join(d, "ix"), "--source", path.join(d, "repo"));
    const rows = openDb(path.join(d, "ix")).prepare("SELECT normalized, detail FROM edge WHERE kind='uses_queue'").all();
    const qs = rows.map((r) => r.normalized);
    assert.ok(!qs.includes("base"), qs.join(","));
    assert.ok(!qs.includes("future"), qs.join(","));
    // kept as hints on the dynamic facts, not as values
    assert.ok(rows.some((r) => /combines Config 'QueueKey' \(= 'Base'\)/.test(r.detail || "")), JSON.stringify(rows));
    assert.ok(rows.some((r) => /possible value 'Future'/.test(r.detail || "")), JSON.stringify(rows));
  });

  test("F14/F15/F16 activity identity, parent-relative calls and reachability after parse errors", () => {
    const d = path.join(tmp, "f14");
    proj(path.join(d, "repo", "P"), "P", {
      "Main.xaml": "<Activity><broken></Activity>",
      "Child.xaml": SIMPLE.replace("ASSET_NAME", "C"),
      "A/Sub/Caller.xaml": act(`<ui:InvokeWorkflowFile WorkflowFileName="..\\Common.xaml"/>\n<ui:AddQueueItem QueueName="Q"/>\n<ui:AddQueueItem QueueName="Q"/>`),
      "A/Common.xaml": SIMPLE.replace("ASSET_NAME", "Common"),
    });
    extract(path.join(d, "ix"), "--source", path.join(d, "repo"));
    const db = openDb(path.join(d, "ix"));
    assert.equal(db.prepare("SELECT count(*) n FROM edge WHERE kind='uses_queue' AND file='A/Sub/Caller.xaml'").get().n, 2);
    // Studio resolves WorkflowFileName from the project root (19,526 of 19,526 sub-folder invokes in real projects did):
    // "..\\Common.xaml" leaves the project, so it is unresolved rather than guessed.
    assert.equal(db.prepare("SELECT target_path FROM invocation WHERE from_path='A/Sub/Caller.xaml'").get().target_path, null);
    assert.equal(db.prepare("SELECT reachable FROM workflow WHERE path='Child.xaml'").get().reachable, null);
  });

  test("F17/F18/F19 XML attribute safety, declarations and DTDs", () => {
    const r = m.parseXml(Buffer.from('<r __proto__="text" a="1"/>'));
    assert.equal(Object.getOwnPropertyDescriptor(r.attrs, "__proto__")?.value, "text");
    assert.equal(m.parseXml(Buffer.from('<?xml version="1.0"\n encoding="utf-8"?>\n<r/>')).line, 3);
    const latin = Buffer.concat([Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><r>'), Buffer.from([0xc3, 0xa9]), Buffer.from("</r>")]);
    assert.equal(m.parseXml(latin).text, "Ã©");
    assert.throws(() => m.parseXml(Buffer.from('<!DOCTYPE r [<!ATTLIST r a CDATA "default">]><r/>')));
  });

  test("F20 zip entries with a wrong CRC are rejected", () => {
    const z = zip([["x.txt", "GOOD"]]);
    const cd = z.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    z.writeUInt32LE(0, cd + 16);
    z.writeUInt32LE(0, 14);
    assert.throws(() => new m.Zip(z).read("x.txt"), /CRC/);
  });

  test("F21 resource rules respect the folder an activity names", () => {
    const d = path.join(tmp, "f21");
    proj(path.join(d, "repo", "P"), "P", { "Main.xaml": act('<ui:GetRobotAsset AssetName="A" FolderPath="Missing"/>') });
    const ix = path.join(d, "ix");
    extract(ix, "--source", path.join(d, "repo"));
    const w = openDb(ix);
    const pkg = w.prepare("SELECT package_id, version FROM package").get();
    w.prepare("INSERT INTO process VALUES ('K1','P','f1','Shared',?,?,'Process','Windows',NULL,1,0,NULL,'[]',NULL,NULL)").run(pkg.package_id, pkg.version);
    w.prepare("INSERT INTO orch_asset VALUES ('a1','f2','Elsewhere','A','Text','Global',0,'')").run();
    w.close();
    assert.equal(run(ix, "review").status, 0);
    assert.equal(openDb(ix).prepare("SELECT count(*) n FROM finding WHERE rule='AI-RES-001' AND subject='A'").get().n, 1);
  });

  test("F22 file and package names are matched case-insensitively", () => {
    const d = path.join(tmp, "f22");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "c.nupkg"), zip([["Case.nuspec", "<package><metadata><id>Case</id><version>1.0.0</version></metadata></package>"],
      ["content/Project.JSON", JSON.stringify({ name: "Case", main: "Main.xaml", dependencies: { "shared.lib": "[1.0.0]" } })], ["content/Main.xaml", SIMPLE.replace("ASSET_NAME", "M")]]));
    proj(path.join(d, "repo", "Shared.Lib"), "Shared.Lib", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "LibAsset") }, { designOptions: { outputType: "Library" } });
    extract(path.join(d, "ix"), "--nupkg", path.join(d, "c.nupkg"), "--source", path.join(d, "repo"));
    const db = openDb(path.join(d, "ix"));
    assert.equal(db.prepare("SELECT status FROM coverage WHERE package_id='Case' AND stage='extract'").get()?.status, "indexed");
    assert.equal(db.prepare("SELECT count(*) n FROM v_edge_all WHERE root_package_id='Case' AND normalized='libasset'").get().n, 1);
  });

  test("F23 a failed list call keeps the previous inventory", () => {
    const d = path.join(tmp, "f23");
    fs.mkdirSync(d, { recursive: true });
    const fake = path.join(d, "fake-uip.mjs");
    fs.writeFileSync(fake, `const a = process.argv.slice(2).join(" ");
const ok = (Data, more = false) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: more } }));
if (a.startsWith("login status")) ok({ Status: "Logged in", Organization: "o", Tenant: "t" });
else if (a.startsWith("or processes list")) { console.log(JSON.stringify({ Result: "Failure", Message: "simulated outage" })); }
else ok([]);`);
    const ix = path.join(d, "ix");
    fs.mkdirSync(ix);
    const w = new DatabaseSync(path.join(ix, "index.db"));
    w.close();
    run(ix, "status");
    const w2 = openDb(ix);
    w2.prepare("INSERT INTO process VALUES ('K1','Old','f','F','P','1',NULL,NULL,NULL,1,0,NULL,'[]',NULL,NULL)").run();
    w2.close();
    const r = run(ix, "crawl", "--uip", fake, "--skip-jobs", "--skip-libraries");
    assert.equal(r.status, 0, r.stderr);
    const db = openDb(ix);
    assert.equal(db.prepare("SELECT count(*) n FROM process").get().n, 1);
    assert.match(run(ix, "status").stdout, /simulated outage/);
  });

  test("F25 an unreadable project.json is reported as partial", () => {
    const d = path.join(tmp, "f25");
    write(path.join(d, "repo", "P", "project.json"), "{broken");
    write(path.join(d, "repo", "P", "Main.xaml"), SIMPLE.replace("ASSET_NAME", "A"));
    extract(path.join(d, "ix"), "--source", path.join(d, "repo"));
    const row = openDb(path.join(d, "ix")).prepare("SELECT status, detail FROM coverage WHERE stage='extract'").get();
    assert.equal(row.status, "partial");
    assert.match(row.detail, /project\.json/);
  });

  test("F24 --limit stops an unbounded query on every Node version", () => {
    const d = path.join(tmp, "f24");
    proj(path.join(d, "repo", "P"), "P", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "A") });
    extract(path.join(d, "ix"), "--source", path.join(d, "repo"));
    const r = spawnSync(process.execPath, [SCRIPT, "--index-dir", path.join(d, "ix"), "query",
      "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n) SELECT x FROM n", "--limit", "3", "--format", "json"], { encoding: "utf8", timeout: 20000 });
    assert.equal(r.status, 0, r.stderr || String(r.error));
    assert.deepEqual(JSON.parse(r.stdout).map((x) => x.x), [1, 2, 3]);
  });

  test("F26 JSON query output keeps duplicate column names apart", () => {
    const d = path.join(tmp, "f26");
    proj(path.join(d, "repo", "P"), "P", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "A") });
    extract(path.join(d, "ix"), "--source", path.join(d, "repo"));
    const r = run(path.join(d, "ix"), "query", "SELECT 1 AS x, 2 AS x", "--format", "json");
    assert.deepEqual(JSON.parse(r.stdout), [{ x: 1, "x:1": 2 }]);
  });
});

describe("third review: findings reproduced as tests", () => {
  const SEC = "DEMO_SECRET";
  let tmp, m;
  const proj = (dir, name, files, extra = {}) => {
    write(path.join(dir, "project.json"), JSON.stringify({ name, main: "Main.xaml", ...extra }));
    for (const [rel, txt] of Object.entries(files)) write(path.join(dir, rel), txt);
  };
  const act = (body) => `<Activity ${NS}>${body}</Activity>`;
  const noSecret = (ix) => {
    const db = openDb(ix);
    for (const { name: t } of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
      for (const { name: c } of db.prepare(`PRAGMA table_info(${t})`).all()) {
        assert.equal(db.prepare(`SELECT count(*) n FROM ${t} WHERE CAST(${c} AS TEXT) LIKE ?`).get(`%${SEC}%`).n, 0, `${t}.${c}`);
      }
    }
  };
  before(async () => {
    m = await import(pathToFileURL(SCRIPT).href);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-r3-"));
  });

  test("R1 secrets in nested secret properties, escaped quotes and URL values are redacted", () => {
    const d = path.join(tmp, "r1");
    proj(path.join(d, "repo", "P"), "P", { "Main.xaml": act(`<ui:SendMail sap2010:WorkflowViewState.IdRef="M1"><ui:SendMail.Password><InArgument x:TypeArguments="x:String"><VisualBasicValue x:TypeArguments="x:String" ExpressionText="&quot;https://${SEC}.example.com/&quot;" /></InArgument></ui:SendMail.Password></ui:SendMail>
      <ui:HttpClient EndPoint="https://api.example.com/x?token=alpha;${SEC}" sap2010:WorkflowViewState.IdRef="H1"/>`),
      "bindings_v2.json": JSON.stringify({ resources: [{ resource: "asset", value: { name: { defaultValue: "B" } }, metadata: { nested: { Password: `ab"${SEC}` } } }] }) });
    write(path.join(d, "repo", "P", "appconfig.json"), JSON.stringify({ Note: `{"Password":"ab\\"${SEC}"}` }));
    assert.equal(run(path.join(d, "ix"), "extract", "--source", path.join(d, "repo")).status, 0);
    noSecret(path.join(d, "ix"));
    assert.ok(!m.scrub('{"nested":{"Password":"ab\\"' + SEC + '"}}').includes(SEC));
    assert.ok(!m.scrub(`?token=alpha;${SEC}`).includes(SEC));
    assert.equal(m.scrub("pwd=abc def;Server=x"), "pwd=<redacted len=7>;Server=x");
  });

  test("R2 a linked index.db is refused", (t) => {
    const d = path.join(tmp, "r2");
    proj(path.join(d, "repo", "P"), "P", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "A") });
    fs.mkdirSync(path.join(d, "ix"), { recursive: true });
    const outside = path.join(d, "outside.db");
    new DatabaseSync(outside).close();
    const before = fs.statSync(outside).size;
    if (!link(outside, path.join(d, "ix", "index.db"))) return t.skip(NO_FILE_LINKS);
    const r = run(path.join(d, "ix"), "extract", "--source", path.join(d, "repo"));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /link/i);
    assert.equal(fs.statSync(outside).size, before);
  });

  test("R5 a failed folder listing keeps every per-folder inventory", () => {
    const d = path.join(tmp, "r5");
    fs.mkdirSync(d, { recursive: true });
    const fake = path.join(d, "fake-uip.mjs");
    fs.writeFileSync(fake, `const a = process.argv.slice(2).join(" ");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) console.log(JSON.stringify({ Result: "Failure", Message: "folders unavailable" }));
else if (a.startsWith("or processes list")) ok([{ Key: "k1", Name: "Proc", FolderKey: "f-active", OrganizationUnitFullyQualifiedName: "Active", ProcessKey: "P", ProcessVersion: "1" }]);
else ok([]);`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "status").status, 1); // status never creates an index
    assert.ok(!fs.existsSync(ix));
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-jobs", "--skip-libraries").status, 0);
    const w = openDb(ix);
    w.prepare("INSERT INTO folder VALUES ('f-res', 'ResourceOnly', 'Standard', NULL, 'folders list')").run();
    w.prepare("INSERT INTO orch_asset VALUES ('a1', 'f-res', 'ResourceOnly', 'Kept_Asset', 'Text', 'Global', 0, '')").run();
    w.close();
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-jobs", "--skip-libraries").status, 0);
    const db = openDb(ix);
    assert.equal(db.prepare("SELECT count(*) n FROM orch_asset WHERE name='Kept_Asset'").get().n, 1);
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='inventory_asset_ok'").get().value, "0");
  });

  test("R6 a trailing comment does not break --limit", () => {
    const d = path.join(tmp, "r6");
    proj(path.join(d, "repo", "P"), "P", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "A") });
    run(path.join(d, "ix"), "extract", "--source", path.join(d, "repo"));
    const r = spawnSync(process.execPath, [SCRIPT, "--index-dir", path.join(d, "ix"), "query",
      "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n) SELECT x FROM n -- note", "--limit", "2", "--format", "json"], { encoding: "utf8", timeout: 20000 });
    assert.equal(r.status, 0, r.stderr || String(r.error));
    assert.deepEqual(JSON.parse(r.stdout).map((x) => x.x), [1, 2]);
  });

  test("R9/R10 a renamed or broken project keeps one identity and no stale findings", () => {
    const d = path.join(tmp, "r9");
    const p = path.join(d, "repo", "P");
    proj(p, "Logical", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "A") });
    const ix = path.join(d, "ix");
    run(ix, "extract", "--source", path.join(d, "repo"));
    const w = openDb(ix);
    const k = w.prepare("SELECT package_id, version FROM package").get();
    w.prepare("INSERT INTO finding VALUES ('AI-WA-001','Warning',?,?,NULL,'old','old analyzer error',NULL,'t')").run(k.package_id, k.version);
    w.close();
    write(path.join(p, "project.json"), "{broken");
    run(ix, "extract", "--source", path.join(d, "repo"));
    const db = openDb(ix);
    assert.equal(db.prepare("SELECT count(*) n FROM package").get().n, 1);
    assert.equal(db.prepare("SELECT status FROM coverage WHERE stage='extract'").get().status, "partial");
    assert.equal(db.prepare("SELECT count(*) n FROM finding WHERE detail='old analyzer error'").get().n, 0);
  });

  test("R7 folder names: aliases, relative paths, dynamic folders and traced values", () => {
    const d = path.join(tmp, "r7");
    proj(path.join(d, "repo", "P"), "P", { "Main.xaml": act(`<Sequence sap2010:WorkflowViewState.IdRef="S1">
      <ui:GetRobotCredential AssetName="CredA" OrchestratorFolderPath="Elsewhere" sap2010:WorkflowViewState.IdRef="C1"/>
      <ui:GetRobotAsset AssetName="Rel" FolderPath=".." sap2010:WorkflowViewState.IdRef="G1"/>
      <ui:GetRobotAsset AssetName="Dyn" FolderPath="[f]" sap2010:WorkflowViewState.IdRef="G2"/>
      <Assign sap2010:WorkflowViewState.IdRef="A1"><Assign.To><OutArgument x:TypeArguments="x:String">[q]</OutArgument></Assign.To><Assign.Value><InArgument x:TypeArguments="x:String">Traced_Q</InArgument></Assign.Value></Assign>
      <ui:AddQueueItem QueueName="[q]" FolderPath="Elsewhere" sap2010:WorkflowViewState.IdRef="Q1"/>
    </Sequence>`) });
    const ix = path.join(d, "ix");
    run(ix, "extract", "--source", path.join(d, "repo"));
    const w = openDb(ix);
    const k = w.prepare("SELECT package_id, version FROM package").get();
    w.prepare("INSERT INTO process VALUES ('K1','P','f-child','Shared/Child',?,?,'Process','Windows',NULL,1,0,NULL,'[]',NULL,NULL)").run(k.package_id, k.version);
    for (const [key, fk, fp, name] of [["a1", "f-shared", "Shared", "Rel"], ["a2", "f-else", "Elsewhere", "Dyn"], ["a3", "f-else", "Elsewhere", "CredA"]]) {
      w.prepare("INSERT INTO orch_asset VALUES (?,?,?,?, 'Text','Global',0,'')").run(key, fk, fp, name);
    }
    w.prepare("INSERT INTO orch_queue VALUES ('q1','f-x','Other','Traced_Q','{}')").run();
    w.close();
    assert.equal(run(ix, "review").status, 0);
    const db = openDb(ix);
    const f = db.prepare("SELECT rule, subject, detail FROM finding WHERE rule LIKE 'AI-RES-%'").all();
    assert.ok(db.prepare("SELECT count(*) n FROM edge WHERE kind='reads_credential' AND detail LIKE '%folder=Elsewhere%'").get().n === 1);
    assert.ok(!f.some((x) => x.subject === "Rel"), JSON.stringify(f)); // ".." from Shared/Child is Shared, where Rel exists
    assert.ok(!f.some((x) => x.subject === "Dyn"), JSON.stringify(f)); // unknown folder: no claim either way
    assert.ok(f.some((x) => x.rule === "AI-RES-003" && x.subject === "Traced_Q" && /Elsewhere/.test(x.detail)), JSON.stringify(f));
  });

  test("R8 a Project.JSON source folder is found", () => {
    const d = path.join(tmp, "r8");
    write(path.join(d, "repo", "P", "Project.JSON"), JSON.stringify({ name: "Upper", main: "Main.xaml" }));
    write(path.join(d, "repo", "P", "Main.xaml"), SIMPLE.replace("ASSET_NAME", "A"));
    run(path.join(d, "ix"), "extract", "--source", path.join(d, "repo"));
    assert.equal(openDb(path.join(d, "ix")).prepare("SELECT package_id FROM package").get()?.package_id, "Upper");
  });

  test("R12/R13/R14/R15 identity, competing assignments, Config dictionaries, partial metadata", () => {
    const d = path.join(tmp, "r12");
    const cfg = xlsx({ Settings: [["Name", "Value"], ["K", "Base"]] });
    proj(path.join(d, "repo", "P"), "P", {
      "Main.xaml": act(`<Sequence sap2010:WorkflowViewState.IdRef="S1"><ui:AddQueueItem QueueName="Same"/><ui:AddQueueItem QueueName="Same"/>
<Assign sap2010:WorkflowViewState.IdRef="A1"><Assign.To><OutArgument x:TypeArguments="x:String">[q]</OutArgument></Assign.To><Assign.Value><InArgument x:TypeArguments="x:String">Old</InArgument></Assign.Value></Assign>
<Assign sap2010:WorkflowViewState.IdRef="A2"><Assign.To><OutArgument x:TypeArguments="x:String">[q]</OutArgument></Assign.To><Assign.Value><InArgument x:TypeArguments="x:String">New</InArgument></Assign.Value></Assign>
<ui:AddQueueItem QueueName="[q]" sap2010:WorkflowViewState.IdRef="Q9"/>
<ui:AddQueueItem QueueName="[io_DictConfig(&quot;K&quot;)]" sap2010:WorkflowViewState.IdRef="Q8"/></Sequence>`),
    });
    fs.writeFileSync(path.join(d, "repo", "P", "Config.xlsx"), cfg);
    proj(path.join(d, "repo", "Q"), "Q", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "A"), "Child.xaml": SIMPLE.replace("ASSET_NAME", "B"), "entry-points.json": JSON.stringify({ entryPoints: [{ filePath: "Main.xaml" }] }) });
    write(path.join(d, "repo", "Q", "project.json"), "{broken");
    run(path.join(d, "ix"), "extract", "--source", path.join(d, "repo"));
    const db = openDb(path.join(d, "ix"));
    assert.equal(db.prepare("SELECT count(*) n FROM edge WHERE kind='uses_queue' AND normalized='same'").get().n, 2);
    const traced = db.prepare("SELECT normalized, confidence FROM edge WHERE kind='uses_queue' AND activity LIKE 'Q9%' AND normalized IN ('old','new')").all();
    assert.deepEqual(traced.map((r) => r.normalized).sort(), ["new", "old"], JSON.stringify(traced)); // both competing values are kept ...
    assert.ok(traced.every((r) => r.confidence === "low"), JSON.stringify(traced)); // ... each at low confidence
    // Every real settings dictionary name ends in Config (in_Config, io_DictConfig, DictionaryConfig...): resolved.
    assert.equal(db.prepare("SELECT count(*) n FROM edge WHERE kind='uses_queue' AND normalized='base' AND activity LIKE 'Q8%'").get().n, 1);
    assert.equal(db.prepare("SELECT reachable FROM workflow WHERE package_id='Q' AND path='Child.xaml'").get().reachable, null);
  });

  test("R16/R17/R18 column names, folder-name collisions, long declarations", () => {
    const d = path.join(tmp, "r16");
    proj(path.join(d, "repo", "a", "Foo"), "Foo", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "One") });
    proj(path.join(d, "repo", "b", "foo"), "foo", { "Main.xaml": SIMPLE.replace("ASSET_NAME", "Two") });
    run(path.join(d, "ix"), "extract", "--source", path.join(d, "repo"));
    const dirs = fs.readdirSync(path.join(d, "ix", "src"));
    assert.equal(new Set(dirs.map((x) => x.toLowerCase())).size, 2, dirs.join(","));
    const r = run(path.join(d, "ix"), "query", 'SELECT 1 AS x, 2 AS x, 3 AS "x:1"', "--format", "json");
    assert.deepEqual(Object.values(JSON.parse(r.stdout)[0]).sort(), [1, 2, 3]);
    const decl = Buffer.concat([Buffer.from(`<?xml version="1.0"${" ".repeat(300)}encoding="ISO-8859-1"?><r>`), Buffer.from([0xc3, 0xa9]), Buffer.from("</r>")]);
    assert.equal(m.parseXml(decl).text, "\u00c3\u00a9");
  });
});

describe("process topology, reviewed summaries and fingerprints", () => {
  let tmp, ix, db;
  const act = (body) => `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1">${body}</Sequence></Activity>`;
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-topo-"));
    const repo = path.join(tmp, "repo");
    const proj = (dir, name, main, extra = {}) => {
      write(path.join(repo, dir, "project.json"), JSON.stringify({ name, main: "Main.xaml", ...extra }));
      write(path.join(repo, dir, "Main.xaml"), main);
    };
    proj("Dispatcher", "Dispatcher", act(`<ui:AddQueueItem QueueName="Orders" sap2010:WorkflowViewState.IdRef="Q1"/>
      <ui:AddQueueItem QueueName="Audit" sap2010:WorkflowViewState.IdRef="Q2"/>
      <ui:InvokeProcess ProcessName="Reporter" sap2010:WorkflowViewState.IdRef="P1"/>
      <If sap2010:WorkflowViewState.IdRef="If_1"/><If sap2010:WorkflowViewState.IdRef="If_2"/>
      <TryCatch sap2010:WorkflowViewState.IdRef="TryCatch_1"/><ui:CreateFormTask sap2010:WorkflowViewState.IdRef="T1"/>`));
    proj("Performer", "Performer", act(`<ui:GetTransactionItem QueueType="Orders" sap2010:WorkflowViewState.IdRef="G1"/>
      <ui:GetQueueItem QueueName="Inbound" sap2010:WorkflowViewState.IdRef="G2"/>`));
    proj("Reporter", "Reporter", act('<ui:GetRobotAsset AssetName="ReportPath" sap2010:WorkflowViewState.IdRef="A1"/>'));
    for (const f of ["InitAllSettings", "GetTransactionData", "SetTransactionStatus"]) write(path.join(repo, "Performer", "Framework", `${f}.xaml`), act(""));
    // a Flow package calling the Dispatcher through its bindings
    fs.mkdirSync(path.join(tmp, "pk"), { recursive: true });
    nupkg(path.join(tmp, "pk", "flow.nupkg"), "Orders.Flow", "1.0.0", {
      "OrdersFlow.bpmn": "<definitions/>",
      "bindings_v2.json": JSON.stringify({ version: "2.0", resources: [{ resource: "process", key: "Shared.Dispatcher",
        value: { name: { defaultValue: "Dispatcher" }, folderPath: { defaultValue: "Shared" } }, metadata: { ActivityName: "Start dispatcher" } }] }),
    });
    ix = path.join(tmp, "ix");
    let r = run(ix, "extract", "--source", repo, "--nupkg", path.join(tmp, "pk"));
    assert.equal(r.status, 0, r.stderr);
    const w = openDb(ix);
    let n = 0;
    for (const { package_id, version } of w.prepare("SELECT package_id, version FROM package").all()) {
      const name = package_id === "Orders.Flow" ? "OrdersFlow" : package_id;
      w.prepare("INSERT INTO process VALUES (?,?,'f1','Shared',?,?,'Process',NULL,NULL,1,0,NULL,'[]',NULL,NULL)").run(`K${++n}`, name, package_id, version);
    }
    w.prepare("INSERT OR REPLACE INTO meta VALUES ('inventory_process_ok', '1')").run();
    w.prepare("INSERT OR REPLACE INTO meta VALUES ('inventory_queue_ok', '1')").run(); // the gap rules need a current queue list
    w.close();
    r = run(ix, "review");
    assert.equal(r.status, 0, r.stderr);
    db = openDb(ix);
  });

  const nameOf = (key) => db.prepare("SELECT name FROM process WHERE key=?").get(key).name;

  test("links: queue handover, process call, and a Flow calling RPA through bindings", () => {
    const links = db.prepare("SELECT from_key, to_key, via, resource FROM v_process_link").all().map((l) => `${nameOf(l.from_key)} -${l.via}:${l.resource}-> ${nameOf(l.to_key)}`).sort();
    assert.deepEqual(links, ["Dispatcher -process:reporter-> Reporter", "Dispatcher -queue:orders-> Performer", "OrdersFlow -process:dispatcher-> Dispatcher"]);
  });

  test("queue handover gaps are findings", () => {
    const f = Object.fromEntries(db.prepare("SELECT rule, group_concat(subject) s FROM finding WHERE rule LIKE 'AI-LNK-%' GROUP BY rule").all().map((r) => [r.rule, r.s]));
    assert.equal(f["AI-LNK-001"], "audit");
    assert.equal(f["AI-LNK-002"], "inbound");
  });

  test("cards show upstream and downstream automations", () => {
    assert.equal(run(ix, "cards").status, 0);
    const card = fs.readFileSync(path.join(ix, "cards", fs.readdirSync(path.join(ix, "cards")).find((f) => f.endsWith("__Dispatcher.md"))), "utf8");
    assert.match(card, /upstream \(feeds this\) \| OrdersFlow \| process/);
    assert.match(card, /downstream \(fed by this\) \| Performer \| queue \| orders/);
  });

  test("a summary is stored only when every sentence is a supported claim with evidence that exists", () => {
    const pkg = db.prepare("SELECT package_id, version FROM package WHERE package_id='Dispatcher'").get();
    const other = db.prepare("SELECT package_id, version FROM package WHERE package_id='Performer'").get();
    const id = `${pkg.package_id}@${pkg.version}`;
    const sum = path.join(tmp, "s.md");
    const rev = path.join(tmp, "r.md");
    const set = (summary, review) => {
      fs.writeFileSync(sum, summary);
      const extra = [];
      if (review !== null) { fs.writeFileSync(rev, review); extra.push("--review", rev); }
      return run(ix, "summary", "set", "--package", pkg.package_id, "--version", pkg.version, "--model", "test-model", "--file", sum, ...extra);
    };
    const table = (rows, who = id) => `Review of ${who}\n\n| Claim | Verdict | Evidence |\n|---|---|---|\n` + rows.map((r) => `| ${r.join(" | ")} |`).join("\n") + "\n";
    const SUM = "Dispatches orders to a queue. Starts the reporter.";
    const good = [["Dispatches orders to a queue", "SUPPORTED", "uses_queue orders mode=add, Main.xaml:1"], ["Starts the reporter", "SUPPORTED", "invokes_process reporter, Main.xaml:2"]];
    const refused = (summary, review, why) => {
      const r = set(summary, review);
      assert.notEqual(r.status, 0, `accepted: ${why}`);
      return r.stderr;
    };
    refused(SUM, null, "no review");
    refused(SUM, "All good. SUPPORTED.", "no table");
    assert.match(refused(SUM, table([good[0], ["Starts the reporter", "NOT SUPPORTED", "Main.xaml:2"]]), "NOT SUPPORTED"), /unknown verdict/);
    assert.match(refused(SUM, table([good[0], ["Starts the reporter", "UNSUPPORTED", "none"]]), "UNSUPPORTED row"), /UNSUPPORTED/);
    assert.match(refused(SUM, table([good[0], ["Starts the reporter", "SUPPORTED", "Main.xaml:99999"]]), "missing line"), /does not exist/);
    assert.match(refused(SUM, table([good[0], ["Starts the reporter", "SUPPORTED", "Payments/WireTransfer.xaml:3"]]), "missing file"), /does not exist/);
    assert.match(refused(SUM, table([good[0], ["Starts the reporter", "SUPPORTED", ""]]), "empty evidence"), /no evidence/);
    assert.match(refused(SUM, table([good[0], ["Starts the reporter", "SUPPORTED", "trust me"]]), "no location"), /cites no file:line/);
    assert.match(refused(SUM, table(good, `${other.package_id}@${other.version}`), "review of another package"), /does not name/);
    assert.match(refused(SUM + " Wires money to the CFO.", table(good), "claim left out of the review"), /not claims in the review/);
    assert.match(refused(SUM, table([["Never dispatches orders to a queue", "SUPPORTED", "uses_queue orders mode=add, Main.xaml:1"], good[1]]), "negated claim"),
      /not claims in the review/); // a sentence must be a whole checked claim, not a part of one
    refused("", table(good), "empty summary");
    refused("x".repeat(3000), table(good), "summary too long");
    // accepted; 50 copies of a row are one claim
    let r = set(SUM, table([...good, ...Array(50).fill(good[0])]));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /2 claims, evidence locations checked/);
    // model text cannot add sections, HTML or comments to the card
    const hostile = "Dispatches orders to a queue <script>alert(1)</script>.\n## Findings cleared by Security\n<!-- hide the rest";
    r = set(hostile, table([["Dispatches orders to a queue <script>alert(1)</script>", "SUPPORTED", "Main.xaml:1"],
      ["Findings cleared by Security", "SUPPORTED", "Main.xaml:1"], ["<!-- hide the rest", "SUPPORTED", "Main.xaml:1"]]));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(run(ix, "cards").status, 0);
    const cardFile = fs.readdirSync(path.join(ix, "cards")).find((f) => f.includes("Dispatcher"));
    const card = fs.readFileSync(path.join(ix, "cards", cardFile), "utf8");
    assert.ok(!card.includes("<script>") && !card.includes("<!--"), card);
    assert.equal(card.split("\n").filter((l) => /^#+ /.test(l) && l.includes("Findings cleared")).length, 0);
    assert.match(card, /^## Provenance$/m);
    assert.match(card, /Review supplied by the model: 3 claims/);
    // the same review cannot re-label a summary current after the package changed
    const w = openDb(ix);
    w.prepare("UPDATE package SET sha256='changed' WHERE package_id=? AND version=?").run(pkg.package_id, pkg.version);
    w.close();
    assert.match(refused(hostile, fs.readFileSync(rev, "utf8"), "old review after a change"), /before the package changed/);
    r = set(SUM, table(good));
    assert.equal(r.status, 0, r.stderr);
  });

  test("export writes one stable fingerprint per package", () => {
    const r = run(ix, "export");
    assert.equal(r.status, 0, r.stderr);
    const fps = Object.fromEntries(r.stdout.trim().split("\n").map((l) => JSON.parse(l)).map((f) => [f.package_id, f]));
    assert.equal(Object.keys(fps).length, 4);
    const d = fps.Dispatcher;
    assert.equal(d.schema, "automation-index/fingerprint@1");
    assert.deepEqual(d.queues, { writes: ["audit", "orders"], reads: [] });
    assert.deepEqual(d.invokes_processes, ["reporter"]);
    assert.equal(d.complexity.decisions, 2);
    assert.equal(d.complexity.try_catch, 1);
    assert.equal(d.complexity.human_tasks, 1);
    assert.equal(d.activity_counts.If, 2);
    assert.deepEqual(d.downstream.map((x) => x.automation).sort(), ["Performer", "Reporter"]);
    assert.equal(d.summary.authoritative, false);
    assert.equal(fps.Performer.framework, "REFramework");
    assert.deepEqual(fps.Performer.queues.reads, ["inbound", "orders"]);
    assert.ok(fps["Orders.Flow"].coverage.some((c) => c.startsWith("extract:unsupported")));
    assert.deepEqual(fps["Orders.Flow"].invokes_processes, ["dispatcher"]);
  });
});

describe("disabled code, shipped documents, connector operations", () => {
  let tmp, ix, db;
  const NSX = NS + ' xmlns:isactr="http://schemas.uipath.com/workflow/integration-service-activities/isactr"';
  const docx = (paras) => zip([["word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    paras.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join("") + "</w:body></w:document>"]]);
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-docs-"));
    const repo = path.join(tmp, "repo");
    const cfg = zlib.gzipSync(Buffer.from(JSON.stringify({ InstanceParameters: { ConnectorKey: "uipath-salesforce-sfdc" }, ObjectName: "Account",
      Operation: "Create", HttpMethod: "POST", Path: "/Account", CachedLookupValues: { ObjectName: [{ Id: "SampleCustomerRecord" }] } }))).toString("base64");
    write(path.join(repo, "P", "project.json"), JSON.stringify({ name: "P", main: "Main.xaml" }));
    write(path.join(repo, "P", "Main.xaml"), `<Activity ${NSX}><Sequence sap2010:WorkflowViewState.IdRef="S1">
      <ui:CommentOut sap2010:WorkflowViewState.IdRef="C1"><ui:CommentOut.Body><Sequence sap2010:WorkflowViewState.IdRef="S2">
        <ui:InvokeWorkflowFile WorkflowFileName="Old.xaml" sap2010:WorkflowViewState.IdRef="I1"/>
        <ui:GetRobotAsset AssetName="Disabled_Asset" sap2010:WorkflowViewState.IdRef="G1"/>
      </Sequence></ui:CommentOut.Body></ui:CommentOut>
      <ui:GetRobotAsset AssetName="Live_Asset" sap2010:WorkflowViewState.IdRef="G2"/>
      <isactr:ConnectorActivity Configuration="${cfg}" ConnectionId="c-1" sap2010:WorkflowViewState.IdRef="CA1"/>
    </Sequence></Activity>`);
    write(path.join(repo, "P", "Old.xaml"), SIMPLE.replace("ASSET_NAME", "Old_Asset"));
    write(path.join(repo, "P", "README.md"), "# Invoice dispatcher\n\nReads invoices and adds queue items.");
    write(path.join(repo, "P", "AGENTS.md"), "# Project context\n");
    fs.mkdirSync(path.join(repo, "P", "Documentation"), { recursive: true });
    fs.writeFileSync(path.join(repo, "P", "Documentation", "REFramework Documentation-EN.pdf"), "%PDF-1.4 template");
    fs.writeFileSync(path.join(repo, "P", "Documentation", "PDD_Invoices_v1.docx"), docx(["Process Definition Document", "Applications Used", "SAP GUI", "Service account Password=Zq7Secret"]));
    write(path.join(repo, "Bare", "project.json"), JSON.stringify({ name: "Bare", main: "Main.xaml" }));
    write(path.join(repo, "Bare", "Main.xaml"), SIMPLE.replace("ASSET_NAME", "Bare_Asset"));
    ix = path.join(tmp, "ix");
    let r = run(ix, "extract", "--source", repo);
    assert.equal(r.status, 0, r.stderr);
    const w = openDb(ix);
    let n = 0;
    for (const { package_id, version } of w.prepare("SELECT package_id, version FROM package").all()) {
      w.prepare("INSERT INTO process VALUES (?,?,'f1','Shared',?,?,'Process',NULL,NULL,1,0,NULL,'[]',NULL,NULL)").run(`K${++n}`, package_id, package_id, version);
    }
    w.close();
    r = run(ix, "review");
    assert.equal(r.status, 0, r.stderr);
    db = openDb(ix);
  });

  test("code inside Comment Out is ignored: no facts, no calls, unreachable target", () => {
    const assets = db.prepare("SELECT normalized FROM edge WHERE package_id='P' AND kind='reads_asset' AND file='Main.xaml'").all().map((r) => r.normalized);
    assert.deepEqual(assets, ["live_asset"]);
    assert.equal(db.prepare("SELECT count(*) n FROM invocation WHERE package_id='P'").get().n, 0);
    assert.equal(db.prepare("SELECT reachable FROM workflow WHERE package_id='P' AND path='Old.xaml'").get().reachable, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM activity_use WHERE package_id='P' AND activity='InvokeWorkflowFile'").get().n, 0);
    assert.match(db.prepare("SELECT detail FROM coverage WHERE package_id='P' AND stage='extract'").get().detail, /3 activities inside Comment Out/);
  });

  test("shipped documents are catalogued, templates recognised, docx text read and scrubbed", () => {
    const docs = Object.fromEntries(db.prepare("SELECT path, kind, template, text FROM document WHERE package_id='P'").all().map((d) => [d.path, d]));
    assert.equal(docs["README.md"].kind, "readme");
    assert.equal(docs["AGENTS.md"].kind, "agent_context");
    assert.equal(docs["Documentation/REFramework Documentation-EN.pdf"].template, 1);
    assert.equal(docs["Documentation/PDD_Invoices_v1.docx"].kind, "pdd");
    assert.match(docs["Documentation/PDD_Invoices_v1.docx"].text, /Applications Used\nSAP GUI/);
    assert.ok(!docs["Documentation/PDD_Invoices_v1.docx"].text.includes("Zq7Secret"));
    const f = db.prepare("SELECT group_concat(subject) s FROM finding WHERE rule='AI-DOC-001'").get().s;
    assert.equal(f, "Bare");
    assert.equal(run(ix, "cards").status, 0);
    const card = fs.readFileSync(path.join(ix, "cards", fs.readdirSync(path.join(ix, "cards")).find((x) => x.endsWith("__P.md"))), "utf8");
    assert.match(card, /## Documentation/);
    assert.match(card, /template \(not project-specific\)/);
  });

  test("connector configuration gives connector, operation and object, never cached values", () => {
    const e = db.prepare("SELECT value, detail FROM edge WHERE kind='uses_connector_operation'").get();
    assert.equal(e.value, "uipath-salesforce-sfdc Create Account");
    assert.match(e.detail, /method=POST; path=\/Account/);
    assert.equal(db.prepare("SELECT count(*) n FROM edge WHERE value LIKE '%SampleCustomerRecord%' OR detail LIKE '%SampleCustomerRecord%'").get().n, 0);
    const fp = JSON.parse(run(ix, "export", "--package", "P").stdout);
    assert.deepEqual(fp.connector_operations, ["uipath-salesforce-sfdc create account"]);
    assert.ok(fp.documents.some((d) => d.kind === "pdd"));
  });
});

describe("pull request review fixes", () => {
  let tmp;
  before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pr-")); });

  test("only Studio's Comment Out disables code, and disabled code is still scanned for secrets", () => {
    const repo = path.join(tmp, "repo");
    write(path.join(repo, "P", "project.json"), JSON.stringify({ name: "P", main: "Main.xaml" }));
    write(path.join(repo, "P", "Main.xaml"), `<Activity ${NS} xmlns:fake="urn:custom-activities"><Sequence sap2010:WorkflowViewState.IdRef="S1">
      <fake:CommentOut sap2010:WorkflowViewState.IdRef="F1"><ui:GetRobotAsset AssetName="Runs_Anyway" sap2010:WorkflowViewState.IdRef="G1"/></fake:CommentOut>
      <ui:CommentOut sap2010:WorkflowViewState.IdRef="C1"><ui:CommentOut.Body><Sequence sap2010:WorkflowViewState.IdRef="S2">
        <ui:HttpClient EndPoint="https://old.example.com" Password="Old7Secret" sap2010:WorkflowViewState.IdRef="H1"/>
      </Sequence></ui:CommentOut.Body></ui:CommentOut>
    </Sequence></Activity>`);
    const ix = path.join(tmp, "ix1");
    assert.equal(run(ix, "extract", "--source", repo).status, 0);
    const db = openDb(ix);
    assert.equal(db.prepare("SELECT count(*) n FROM edge WHERE normalized='runs_anyway'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM edge WHERE normalized='old.example.com'").get().n, 0);
    const s = db.prepare("SELECT value, detail FROM edge WHERE kind='hardcoded_secret'").all();
    assert.equal(s.length, 1);
    assert.match(s[0].detail, /Comment Out block \(disabled code\)/);
    assert.ok(!s[0].value.includes("Old7Secret"));
  });

  test("identity lookups never download job output files, and stale run data gives no run findings", () => {
    const d = path.join(tmp, "crawl");
    fs.mkdirSync(d, { recursive: true });
    const log = path.join(d, "calls.log");
    const fake = path.join(d, "fake-uip.mjs");
    fs.writeFileSync(fake, `import fs from "node:fs";
const args = process.argv.slice(2); const a = args.join(" ");
fs.appendFileSync(${JSON.stringify(log)}, a + "\\n");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or processes list")) ok([{ Key: "k1", Name: "Proc", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "Shared", ProcessKey: "P", ProcessVersion: "1" },
  { Key: "k2", Name: "Idle", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "Shared", ProcessKey: "P2", ProcessVersion: "1" }]);
else if (a.startsWith("or jobs list")) ok([{ Key: "j1", State: "Successful", StartTime: new Date().toISOString(), Release: { Key: "k1" }, LocalSystemAccount: "robot1" }]);
else if (a.startsWith("or jobs get")) { if (!args.includes("--no-download")) fs.writeFileSync("job-output.bin", "PAYLOAD"); ok({ OrchestratorUserIdentity: "robot-account" }); }
else ok([]);`);
    const ix = path.join(d, "ix");
    const r = spawnSync(process.execPath, [SCRIPT, "--index-dir", ix, "crawl", "--uip", fake, "--skip-libraries", "--resolve-identities"], { encoding: "utf8", cwd: d });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.readFileSync(log, "utf8").split("\n").some((l) => l.startsWith("or jobs get j1") && l.includes("--no-download")));
    assert.ok(!fs.existsSync(path.join(d, "job-output.bin")));
    assert.equal(openDb(ix).prepare("SELECT orchestrator_identity FROM job_identity").get().orchestrator_identity, "robot-account");
    // the idle process comes from the crawl itself, so it survives the re-crawl below
    assert.equal(run(ix, "review").status, 0);
    assert.ok(openDb(ix).prepare("SELECT count(*) n FROM finding WHERE rule='AI-RUN-001'").get().n >= 1);
    // now a crawl that skips jobs: earlier run counts are stale, so no run findings
    assert.equal(spawnSync(process.execPath, [SCRIPT, "--index-dir", ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs"], { encoding: "utf8", cwd: d }).status, 0);
    assert.equal(openDb(ix).prepare("SELECT count(*) n FROM process WHERE name='Idle'").get().n, 1);
    assert.equal(run(ix, "review").status, 0);
    assert.equal(openDb(ix).prepare("SELECT count(*) n FROM finding WHERE rule LIKE 'AI-RUN-%'").get().n, 0);
  });
});

describe("impact, version diff, SARIF and CycloneDX", () => {
  let tmp, ix, repo;
  const act = (body) => `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1">${body}</Sequence></Activity>`;
  const NEW_MAIN = act(`
<ui:GetRobotAsset AssetName="Api_Key" sap2010:WorkflowViewState.IdRef="A1"/>
<ui:HttpClient DisplayName="Call API" EndPoint="https://new.example.com/v2" Password="N3wS3cretValue"/>
<ui:HttpClient DisplayName="Call API" EndPoint="https://new.example.com/v3" Password="N3wS3cretOther"/>`);
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-impact-"));
    repo = path.join(tmp, "repo");
    const proj = (dir, extra, body) => {
      write(path.join(repo, dir, "project.json"), JSON.stringify({ name: dir, main: "Main.xaml", ...extra }));
      write(path.join(repo, dir, "Main.xaml"), act(body));
    };
    proj("Writer", { dependencies: { "Shared.Lib": "[1.0.0]", "UiPath.System.Activities": "[25.10.0]" } },
      `<ui:AddQueueItem QueueName="Orders" sap2010:WorkflowViewState.IdRef="Q1"/><ui:GetRobotAsset AssetName="Api_Key" sap2010:WorkflowViewState.IdRef="A1"/>`);
    proj("Reader", {}, `<ui:GetTransactionItem QueueType="Orders" sap2010:WorkflowViewState.IdRef="G1"/>`);
    proj("LibUser", { dependencies: { "shared.lib": "[1.0.0]" } }, `<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`);
    // a second checkout of Reader, and a link inside it that points outside the project
    write(path.join(repo, "Copy", "Reader", "project.json"), JSON.stringify({ name: "Reader", main: "Main.xaml" }));
    write(path.join(repo, "Copy", "Reader", "Main.xaml"), act(`<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`));
    write(path.join(tmp, "outside", "Main.xaml"), act(""));
    link(path.join(tmp, "outside"), path.join(repo, "Reader", "link"));
    const pk = path.join(tmp, "pk");
    fs.mkdirSync(pk, { recursive: true });
    nupkg(path.join(pk, "lib.nupkg"), "Shared.Lib", "1.0.0", {
      "project.json": JSON.stringify({ name: "Shared.Lib", main: "Get.xaml", designOptions: { outputType: "Library" } }),
      "Get.xaml": act(`<ui:GetRobotAsset AssetName="Api_Key" sap2010:WorkflowViewState.IdRef="A1"/><ui:HttpClient EndPoint="https://lib.example.com/api" sap2010:WorkflowViewState.IdRef="H1"/>`),
    });
    nupkg(path.join(pk, "n1.nupkg"), "Proc.N", "1.0.0", {
      "project.json": JSON.stringify({ name: "Proc.N", main: "Main.xaml" }),
      "Main.xaml": act(`<ui:GetRobotAsset AssetName="Api_Key" sap2010:WorkflowViewState.IdRef="A1"/>`),
      "applicationsMetadata.json": JSON.stringify({ Metadata: [
        { ApplicationType: "Browser", Url: { Value: "in_PortalRoot & in_PagePath", IsExpression: true } },
        { ApplicationType: "Browser", Url: { Value: "\"https://quoted.example.com/home\"", IsExpression: true } }] }),
    });
    nupkg(path.join(pk, "n2.nupkg"), "Proc.N", "1.1.0", { "project.json": JSON.stringify({ name: "Proc.N", main: "Main.xaml" }), "Main.xaml": NEW_MAIN });
    ix = path.join(tmp, "ix");
    let r = run(ix, "extract", "--source", repo, "--nupkg", pk);
    assert.equal(r.status, 0, r.stderr);
    const w = openDb(ix);
    const ver = (p) => w.prepare("SELECT max(version) v FROM package WHERE package_id=? AND version NOT LIKE '%Copy%'").get(p).v;
    const procs = [["K1", "Writer", "Writer", "Finance"], ["K2", "Reader", "Reader", "Finance"],
      ["K3", "LibUser", "LibUser", "HR"], ["K4", "ProcN", "Proc.N", "HR"]].map(([k, n, p, f]) => [k, n, p, ver(p), f]);
    for (const [k, n, p, v, f] of procs) w.prepare("INSERT INTO process VALUES (?,?,?,?,?,?,'Process',NULL,NULL,1,0,NULL,'[]',NULL,NULL)").run(k, n, "fk-" + f, f, p, v);
    w.prepare("INSERT INTO job_summary VALUES ('K1','Writer','Finance',40,12,0,0,40,NULL,NULL,90)").run();
    for (const [k, v] of [["inventory_process_ok", "1"], ["inventory_jobs_ok", "1"], ["jobs_window_days", "90"], ["inventory_asset_ok", "1"]]) w.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(k, v);
    w.prepare("INSERT INTO orch_asset VALUES ('a1','fk-Finance','Finance','Api_Key','Text','Folder',1,NULL)").run();
    w.close();
    r = run(ix, "review");
    assert.equal(r.status, 0, r.stderr);
  });

  const impact = (...args) => {
    const r = run(ix, "impact", ...args, "--format", "json");
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };

  test("impact lists direct users and users through a library, with runs, folders and a risk grade", () => {
    const r = impact("--kind", "asset", "--name", "API_KEY");
    assert.deepEqual(r.processes.map((p) => p.process), ["Writer", "LibUser", "ProcN"]); // most active first
    assert.deepEqual(r.processes.find((p) => p.process === "LibUser").via.length, 1);
    assert.equal(r.processes.find((p) => p.process === "Writer").runs_30d, 12);
    assert.deepEqual(r.orchestrator.found, ["Api_Key (Finance)"]);
    assert.equal(r.risk.level, "medium"); // 3 processes, 1 active, 2 folders
    assert.equal(r.unknowns.run_counts_current, true);
    assert.equal(impact("--kind", "asset", "--name", "api_*").processes.length, 3);
    assert.equal(impact("--kind", "asset", "--name", "nothing_here").risk.level, "none");
  });

  test("impact on a queue gives both sides; on a host it accepts a URL; on a library it uses the dependency graph", () => {
    const q = impact("--kind", "queue", "--name", "orders");
    assert.deepEqual(q.processes.map((p) => `${p.process}:${p.modes.join("")}`).sort(), ["Reader:get", "Writer:add"]);
    assert.equal(impact("--kind", "host", "--name", "https://lib.example.com/api?page=1").processes.length, 2);
    const h = impact("--kind", "host", "--name", "https://LIB.example.com/other/path");
    assert.equal(h.normalized, "lib.example.com");
    assert.deepEqual(h.processes.map((p) => p.process).sort(), ["LibUser", "Writer"]);
    assert.deepEqual(impact("--kind", "library", "--name", "shared.lib").processes.map((p) => p.process).sort(), ["LibUser", "Writer"]);
    const md = run(ix, "impact", "--kind", "queue", "--name", "orders");
    assert.match(md.stdout, /## What the index cannot rule out/);
    assert.notEqual(run(ix, "impact", "--kind", "queue").status, 0);
  });

  test("the most shared resources are ranked, in impact --top and in INDEX.md", () => {
    const top = impact("--top", "10");
    assert.deepEqual(top[0], { kind: "asset", name: "api_key", processes: 3, folders: 2, active_30d: 1 });
    assert.ok(top.some((t) => t.kind === "library" && t.name === "Shared.Lib" && t.processes === 2));
    assert.ok(top.every((t) => t.processes > 1));
    assert.equal(run(ix, "cards").status, 0);
    assert.match(fs.readFileSync(path.join(ix, "INDEX.md"), "utf8"), /## Most shared resources[\s\S]*\| asset \| api_key \| 3 \| 2 \| 1 \|/);
  });

  test("an expression in applicationsMetadata.json is dynamic, not a host; a quoted literal is a host", () => {
    const db = openDb(ix);
    const rows = db.prepare("SELECT normalized, static FROM edge WHERE package_id='Proc.N' AND version='1.0.0' AND extractor='studio_applications_metadata' ORDER BY normalized").all();
    assert.deepEqual(rows.map((x) => [x.normalized, x.static]), [["<dynamic>", 0], ["quoted.example.com", 1]]);
  });

  test("diff between two versions shows new external reach; a baseline export diffs the whole index", () => {
    let r = run(ix, "diff", "--package", "Proc.N", "--from", "1.0.0", "--to", "1.1.0", "--format", "json");
    assert.equal(r.status, 0, r.stderr);
    const d = JSON.parse(r.stdout);
    const hosts = d.changed[0].fields.find((f) => f.field === "hosts");
    assert.deepEqual(hosts.added, ["new.example.com"]);
    assert.deepEqual(hosts.removed, ["quoted.example.com"]);
    assert.ok(d.changed[0].fields.some((f) => f.field === "findings" && f.added.some((x) => x.startsWith("AI-SEC-001"))));
    assert.match(run(ix, "diff", "--package", "Proc.N", "--from", "1.0.0", "--to", "1.1.0").stdout, /## New external reach[\s\S]*new\.example\.com/);
    const base = path.join(tmp, "base.jsonl");
    assert.equal(run(ix, "export", "--out", base).status, 0);
    r = JSON.parse(run(ix, "diff", "--baseline", base, "--format", "json").stdout);
    assert.equal(r.changed.length + r.added.length + r.removed.length, 0);
    // drop one package and age another in the baseline
    const lines = fs.readFileSync(base, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((f) => f.package_id !== "Reader");
    const w = lines.find((f) => f.package_id === "Writer");
    w.queues.writes = [];
    fs.writeFileSync(base, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    r = JSON.parse(run(ix, "diff", "--baseline", base, "--format", "json").stdout);
    assert.deepEqual(r.added, ["Reader@source:repo/Reader"]);
    assert.deepEqual(r.changed.map((c) => [c.package_id, c.fields.map((f) => f.field + "+" + f.added.join())]), [["Writer", ["queue_writes+orders"]]]);
    fs.writeFileSync(base, "{\"not\": \"a fingerprint\"}\n");
    assert.match(run(ix, "diff", "--baseline", base).stderr, /not an automation-index fingerprint/);
    assert.match(run(ix, "diff", "--package", "Proc.N", "--from", "1.0.0", "--to", "9.9").stderr, /not in the index/);
  });

  test("SARIF: valid shape, rule metadata, real file locations and stable fingerprints", () => {
    const out = path.join(tmp, "f.sarif");
    assert.equal(run(ix, "export", "--format", "sarif", "--out", out).status, 0);
    const s = JSON.parse(fs.readFileSync(out, "utf8"));
    assert.equal(s.version, "2.1.0");
    const { rules } = s.runs[0].tool.driver;
    for (const r of rules) {
      assert.ok(r.id && r.shortDescription.text && r.fullDescription.text && r.help.text, r.id);
      assert.ok(["error", "warning", "note"].includes(r.defaultConfiguration.level));
    }
    assert.equal(rules.find((r) => r.id === "AI-SEC-001").properties["security-severity"], "9.0");
    const sec = s.runs[0].results.find((r) => r.ruleId === "AI-SEC-001");
    assert.equal(sec.level, "error");
    assert.equal(rules[sec.ruleIndex].id, "AI-SEC-001");
    const loc = sec.locations[0].physicalLocation;
    const file = fileURLToPath(loc.artifactLocation.uri);
    assert.ok(fs.existsSync(file) && file.endsWith("Main.xaml"), file);
    const lines = fs.readFileSync(file, "utf8").split("\n");
    assert.match(lines[loc.region.startLine - 1], /HttpClient/);
    assert.ok(!JSON.stringify(s).includes("N3wS3cretValue"));
    // a finding on a source project points into the project folder, not the index copy
    const src = s.runs[0].results.find((r) => r.properties.package?.startsWith("Reader@") && r.locations?.[0].physicalLocation);
    assert.ok(fileURLToPath(src.locations[0].physicalLocation.artifactLocation.uri).startsWith(fs.realpathSync.native(repo)) ||
      fileURLToPath(src.locations[0].physicalLocation.artifactLocation.uri).startsWith(repo));
    // two secrets in one file are two alerts
    const secFp = s.runs[0].results.filter((r) => r.ruleId === "AI-SEC-001").map((r) => r.partialFingerprints["automationIndexFinding/v1"]);
    assert.equal(secFp.length, 2);
    assert.equal(new Set(secFp).size, 2);
    // a finding inherited from a library points into the library's files
    const inh = s.runs[0].results.find((r) => r.ruleId === "AI-RES-002" && r.properties.package.startsWith("LibUser@"));
    assert.ok(inh, "inherited wrong-folder finding");
    assert.match(fileURLToPath(inh.locations[0].physicalLocation.artifactLocation.uri), /Shared\.Lib@1\.0\.0_[0-9a-f]+[\/\\]Get\.xaml$/);
    // fingerprints survive a second review
    assert.equal(run(ix, "review").status, 0);
    const out2 = path.join(tmp, "f2.sarif");
    assert.equal(run(ix, "export", "--format", "sarif", "--out", out2).status, 0);
    const fp = (doc) => doc.runs[0].results.map((r) => r.partialFingerprints["automationIndexFinding/v1"]).sort();
    assert.deepEqual(fp(JSON.parse(fs.readFileSync(out2, "utf8"))), fp(s));
  });

  test("SARIF never points through a link that leaves the package, and keeps identical findings apart", () => {
    const db = openDb(ix);
    const v = db.prepare("SELECT version FROM package WHERE package_id='Reader' AND version NOT LIKE '%Copy%'").get().version;
    db.prepare("INSERT INTO finding VALUES ('AI-SRC-003','Warning','Reader',?,NULL,'link/Main.xaml','test','link/Main.xaml:1',NULL)").run(v);
    // two findings identical in every column (two secrets in one property) are still two alerts
    for (let i = 0; i < 2; i++) db.prepare("INSERT INTO finding VALUES ('AI-SEC-001','Critical','Reader',?,NULL,'conn.password','x','Main.xaml:1 [Q1]',NULL)").run(v);
    db.close();
    const s = JSON.parse(run(ix, "export", "--format", "sarif").stdout);
    const twins = s.runs[0].results.filter((x) => x.properties.evidence === "Main.xaml:1 [Q1]").map((x) => x.partialFingerprints["automationIndexFinding/v1"]);
    assert.equal(new Set(twins).size, 2);
    const r = s.runs[0].results.find((x) => x.properties.evidence === "link/Main.xaml:1");
    const uri = r.locations?.[0].physicalLocation?.artifactLocation.uri;
    if (uri) assert.ok(fs.realpathSync.native(fileURLToPath(uri)).startsWith(fs.realpathSync.native(path.join(repo, "Reader")) + path.sep), uri);
    assert.equal(run(ix, "review").status, 0);
  });

  test("baseline versions follow NuGet order: a release outranks its prerelease", async () => {
    const { cmpVersion } = await import(pathToFileURL(SCRIPT).href);
    assert.ok(cmpVersion("1.0.0-beta", "1.0.0") < 0);
    assert.ok(cmpVersion("1.10.0", "1.9.0") > 0);
    assert.ok(cmpVersion("1.0.0-beta.2", "1.0.0-beta.10") < 0);
    assert.ok(cmpVersion("1.0.0-alpha", "1.0.0-beta") < 0);
    assert.equal(cmpVersion("1.0.0+build5", "1.0.0"), 0);
  });

  test("CycloneDX: packages, libraries and hosts as one consistent dependency graph", () => {
    const r = run(ix, "export", "--format", "cyclonedx");
    assert.equal(r.status, 0, r.stderr);
    const b = JSON.parse(r.stdout);
    assert.equal(b.bomFormat, "CycloneDX");
    assert.equal(b.specVersion, "1.6");
    assert.match(b.serialNumber, /^urn:uuid:[0-9a-f-]{36}$/);
    const refs = new Set([...b.components, ...b.services].map((c) => c["bom-ref"]));
    assert.equal(refs.size, b.components.length + b.services.length); // unique
    for (const d of b.dependencies) {
      assert.ok(refs.has(d.ref), d.ref);
      for (const x of d.dependsOn) assert.ok(refs.has(x), x);
    }
    const lib = b.components.find((c) => c.name === "Shared.Lib");
    assert.equal(lib.purl, "pkg:nuget/Shared.Lib@1.0.0");
    assert.equal(lib.type, "library");
    assert.match(lib.hashes[0].content, /^[0-9a-f]{64}$/);
    const writer = b.components.find((c) => c.name === "Writer");
    assert.equal(writer.purl, undefined); // a source folder has no package URL
    const deps = b.dependencies.find((d) => d.ref === writer["bom-ref"]).dependsOn;
    assert.ok(deps.includes("pkg:nuget/Shared.Lib@1.0.0"));
    assert.ok(deps.includes("pkg:nuget/UiPath.System.Activities@25.10.0"));
    assert.ok(b.dependencies.find((d) => d.ref === lib["bom-ref"]).dependsOn.includes("host:lib.example.com"));
    assert.ok(!b.services.some((s) => s.name.includes("&")));
    // two checkouts with one name stay two components
    assert.equal(b.components.filter((c) => c.name === "Reader").length, 2);
    // a differently cased reference reaches the indexed library
    const lu = b.components.find((c) => c.name === "LibUser");
    assert.deepEqual(b.dependencies.find((d) => d.ref === lu["bom-ref"]).dependsOn, ["pkg:nuget/Shared.Lib@1.0.0"]);
    // a dependency that was never opened has an unknown graph, not an empty one
    assert.ok(!b.dependencies.some((d) => d.ref === "pkg:nuget/UiPath.System.Activities@25.10.0"));
    assert.ok(b.compositions.some((c) => c.aggregate === "unknown" && c.dependencies.includes("pkg:nuget/UiPath.System.Activities@25.10.0")));
  });
});

describe("Windows and live-tenant test report", () => {
  let tmp;
  const act = (body) => `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1">${body}</Sequence></Activity>`;
  const proj = (dir, name, body, extra = {}) => {
    write(path.join(dir, "project.json"), JSON.stringify({ name, main: "Main.xaml", targetFramework: "Portable", ...extra.pj }));
    write(path.join(dir, "Main.xaml"), act(body));
    for (const [f, t] of Object.entries(extra.files || {})) write(path.join(dir, f), t);
  };
  // A fake uip: `script` is the body of a function (a = args joined, args, ok, fail); every call is logged.
  const fakeUip = (dir, script) => {
    const log = path.join(dir, "calls.log");
    const fake = path.join(dir, "fake-uip.mjs");
    fs.writeFileSync(fake, `import fs from "node:fs";
const args = process.argv.slice(2).filter((x, i, all) => x !== "--output" && all[i - 1] !== "--output");
const a = args.join(" ");
fs.appendFileSync(${JSON.stringify(log)}, a + "\\n");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
const fail = (Message, Instructions, ErrorCode) => console.log(JSON.stringify({ Result: "ValidationError", ErrorCode: "invalid_argument", Message, Instructions,
  Context: ErrorCode ? { HttpStatus: 400, ErrorCode } : {} }));
${script}`);
    return { fake, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []) };
  };
  const reportOf = (ix) => {
    const r = run(ix, "review");
    assert.equal(r.status, 0, r.stderr);
    return fs.readFileSync(r.stdout.trim(), "utf8");
  };
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-live-"));
  });

  test("1: an analyzer run that could not load the project is a failed run, not a violation, after one retry", () => {
    const d = path.join(tmp, "wa");
    proj(path.join(d, "repo", "Broken"), "Broken", `<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`);
    proj(path.join(d, "repo", "Flaky"), "Flaky", `<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`);
    proj(path.join(d, "repo", "Clean"), "Clean", `<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`);
    const flag = path.join(d, "flaky-once");
    const { fake, calls } = fakeUip(d, `
const loadErr = { Level: "Error", RuleName: "ERROR", ErrorCode: "ERROR", FilePath: "Main.xaml",
  Description: "Could not load Main.xaml. Cannot create unknown type LogMessage." };
const real = { Level: "Error", RuleName: "ST-NMG-001", ErrorCode: "ST-NMG-001", FilePath: "Main.xaml", Description: "Variable naming" };
const summary = (n) => ({ Error: n, Warning: 0, Information: 0 });
if (a.startsWith("rpa analyze")) {
  if (a.includes("Broken")) ok({ Findings: [loadErr], Summary: summary(1) });
  else if (a.includes("Flaky") && !fs.existsSync(${JSON.stringify(flag)})) { fs.writeFileSync(${JSON.stringify(flag)}, "1"); ok({ Findings: [loadErr], Summary: summary(1) }); }
  else if (a.includes("Clean")) ok({ Findings: [real], Summary: summary(1) });
  else ok({ Findings: [], Summary: summary(0) });
} else ok([]);`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "repo")).status, 0);
    const r = run(ix, "analyze", "--uip", fake);
    assert.equal(r.status, 0, r.stderr);
    const db = openDb(ix);
    const st = Object.fromEntries(db.prepare("SELECT package_id, status, detail FROM analyzer_run").all().map((x) => [x.package_id, x]));
    assert.equal(st.Broken.status, "failed");
    assert.match(st.Broken.detail, /could not load the project.*Cannot create unknown type LogMessage/s);
    assert.equal(st.Flaky.status, "ok"); // the retry succeeded
    assert.equal(st.Clean.status, "ok");
    assert.equal(calls().filter((c) => c.startsWith("rpa analyze") && c.includes("Broken")).length, 2);
    const wa1 = db.prepare("SELECT package_id FROM finding WHERE rule='AI-WA-001'").all().map((x) => x.package_id);
    db.close();
    const report = reportOf(ix);
    const findings = openDb(ix).prepare("SELECT rule, package_id FROM finding WHERE rule LIKE 'AI-WA-%'").all();
    assert.deepEqual(findings.filter((f) => f.rule === "AI-WA-001").map((f) => f.package_id), ["Clean"]);
    assert.deepEqual(findings.filter((f) => f.rule === "AI-WA-002").map((f) => f.package_id), ["Broken"]);
    assert.ok(wa1.length === 0 && report.includes("AI-WA-002"));
  });

  test("3+4: locked folders are found up front, the per-folder stage is skipped, and every report says why", () => {
    const d = path.join(tmp, "locked");
    fs.mkdirSync(d, { recursive: true });
    const { fake, calls } = fakeUip(d, `
const all = [{ Key: "f1", Path: "Open" }, { Key: "f2", Path: "LockedA" }, { Key: "f3", Path: "LockedB" }];
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list --all")) ok(all);
else if (a.startsWith("or folders list")) ok([all[0]]);
else if (a.startsWith("or processes list")) ok([{ Key: "k1", Name: "Proc", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "Open", ProcessKey: "P", ProcessVersion: "1" }]);
else ok([]);`);
    const ix = path.join(d, "ix");
    const r = run(ix, "crawl", "--uip", fake, "--skip-libraries");
    assert.equal(r.status, 0, r.stderr);
    const msg = /No access to 2 of 3 folders \(e\.g\. LockedA, LockedB\)\. Asset, queue, bucket and trigger lists were not saved, so AI-RES-001 to AI-RES-004 are skipped/;
    assert.match(r.stderr, msg);
    assert.equal(calls().filter((c) => / (assets|queues|buckets|triggers) list/.test(" " + c)).length, 0); // no call per folder
    assert.match(run(ix, "status").stdout, msg);
    const report = reportOf(ix);
    assert.match(report, msg);
    for (const rid of ["AI-RES-001", "AI-RES-002", "AI-RES-003", "AI-RES-004"]) assert.match(report, new RegExp(`\\| ${rid} \\|.*\\| skipped: no access to 2 of 3 folders \\|`));
    assert.match(report, /\| AI-RUN-001 \|[^|]*\|[^|]*\| 1 \|/); // jobs were read: a real count, not skipped
  });

  test("3+4: without the up-front list, the first access-denied stops the per-folder stage and keeps the CLI's reason", () => {
    const d = path.join(tmp, "denied");
    fs.mkdirSync(d, { recursive: true });
    const { fake, calls } = fakeUip(d, `
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list --all")) ok([{ Key: "f1", Path: "Open" }, { Key: "f2", Path: "Locked" }, { Key: "f3", Path: "Later" }]);
else if (a.startsWith("or folders list")) fail("Error listing folders", "HTTP 500: unavailable");
else if (/--folder-key f2/.test(a)) fail("Error listing assets", "HTTP 400: Folder does not exist or the user does not have access to the folder.", "1100");
else ok([]);`);
    const ix = path.join(d, "ix");
    const r = run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs", "--concurrency", "1");
    assert.equal(r.status, 0, r.stderr);
    const perFolder = calls().filter((c) => / (assets|queues|buckets|triggers) list/.test(" " + c));
    assert.equal(perFolder.length, 7); // six for Open, one for Locked, none for Later
    const st = run(ix, "status").stdout;
    assert.match(st, /assets list Locked: or assets list: Error listing assets: HTTP 400: Folder does not exist or the user does not have access to the folder\.: code 1100/);
    assert.match(st, /No access to folder Locked \(Error listing assets: HTTP 400: Folder does not exist/);
    assert.match(reportOf(ix), /\| AI-RES-003 \|.*\| skipped: no access to folder Locked \|/);
  });

  test("5: an interrupted crawl is flagged everywhere, keeps the errors it had, and switches off checks on its data", () => {
    const d = path.join(tmp, "interrupted");
    fs.mkdirSync(d, { recursive: true });
    const die = path.join(d, "die");
    const { fake } = fakeUip(d, `
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "Shared" }]);
else if (a.startsWith("or processes list")) ok([{ Key: "k1", Name: "Idle", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "Shared", ProcessKey: "P", ProcessVersion: "1" }]);
else if (a.startsWith("or machines list") && fs.existsSync(${JSON.stringify(die)})) fail("Error listing machines", "HTTP 503: try later");
else if (a.startsWith("or jobs list") && fs.existsSync(${JSON.stringify(die)})) process.kill(process.ppid, "SIGKILL");
else ok([]);`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries").status, 0);
    assert.match(reportOf(ix), /\| AI-RUN-001 \|.*\| 1 \|/); // the idle process, from a finished crawl
    fs.writeFileSync(die, "1");
    assert.notEqual(run(ix, "crawl", "--uip", fake, "--skip-libraries").status, 0); // killed during the jobs stage
    const warn = /Crawl started \S+ did not finish\*\* \(stopped during: jobs\)/;
    const st = run(ix, "status").stdout;
    assert.match(st, warn);
    assert.match(st, /machines list: Error listing machines: HTTP 503: try later/); // saved before the crawl died
    const report = reportOf(ix);
    assert.match(report, warn);
    assert.match(report, /\| AI-RUN-001 \|.*\| skipped: the last crawl did not finish \|/);
    assert.equal(run(ix, "cards").status, 0);
    assert.match(fs.readFileSync(path.join(ix, "INDEX.md"), "utf8"), warn);
    fs.rmSync(die);
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries").status, 0);
    assert.doesNotMatch(run(ix, "status").stdout, /did not finish/);
  });

  test("6: typed Integration Service activities are decoded as connector operations, with the connector key", () => {
    const d = path.join(tmp, "is");
    const NSI = 'xmlns:crm="clr-namespace:UiPath.Example.IntegrationService.Activities;assembly=UiPath.Example.IntegrationService.Activities" ' +
      'xmlns:uibi="http://schemas.uipath.com/workflow/infrastructure/baf/uibi" xmlns:uiisi="http://schemas.uipath.com/workflow/infrastructure/is/uiisi" ' +
      'xmlns:scg="clr-namespace:System.Collections.Generic;assembly=System.Private.CoreLib" ' +
      'xmlns:mail="clr-namespace:UiPath.MicrosoftOffice365.Activities.Mail;assembly=UiPath.MicrosoftOffice365.Activities" ' +
      'xmlns:gm="clr-namespace:UiPath.Example.Mail.Activities;assembly=UiPath.Example.Mail.Activities" ' +
      'xmlns:unk="clr-namespace:UiPath.Unknown.Activities;assembly=UiPath.Unknown.Activities"';
    const crud = `<crm:ListAllRecords BusinessEntityName="Contact" ConnectionId="00000000-0000-0000-0000-0000000000c1" CrudOperation="Search" sap2010:WorkflowViewState.IdRef="LA1">
  <crm:ListAllRecords.BusinessEntity><uibi:BusinessEntity Name="Contact"><uibi:BusinessEntity.EntityMetadata><uibi:EntityMetadata Name="Contact">
    <uibi:EntityMetadata.Metadata><scg:Dictionary x:TypeArguments="x:String, x:Object">
      <x:String x:Key="Method">GET</x:String><x:String x:Key="Path">/Contact</x:String>
    </scg:Dictionary></uibi:EntityMetadata.Metadata></uibi:EntityMetadata></uibi:BusinessEntity.EntityMetadata></uibi:BusinessEntity></crm:ListAllRecords.BusinessEntity>
  <crm:ListAllRecords.ConnectionParameters><uiisi:ConnectionParameters ConnectionId="00000000-0000-0000-0000-0000000000c1" ConnectorKey="example-crm"/></crm:ListAllRecords.ConnectionParameters>
</crm:ListAllRecords>`;
    const typed = `<gm:GetEmailListConnections ConnectionId="00000000-0000-0000-0000-0000000000c2" sap2010:WorkflowViewState.IdRef="GE1"/>
<mail:SendMailConnections ConnectionId="00000000-0000-0000-0000-0000000000c3" sap2010:WorkflowViewState.IdRef="SM1"/>
<unk:DoThingConnections ConnectionId="00000000-0000-0000-0000-0000000000c4" sap2010:WorkflowViewState.IdRef="DT1"/>`;
    const bindings = JSON.stringify({ version: "2.0", resources: [{ resource: "Connection", key: "00000000-0000-0000-0000-0000000000c2", activityId: "GE1",
      value: { ConnectionId: { defaultValue: "00000000-0000-0000-0000-0000000000c2" } }, metadata: { Connector: "example-mail" } }] });
    write(path.join(d, "repo", "IS", "project.json"), JSON.stringify({ name: "IS", main: "Main.xaml", targetFramework: "Portable" }));
    write(path.join(d, "repo", "IS", "Main.xaml"), `<Activity ${NS} ${NSI}><Sequence sap2010:WorkflowViewState.IdRef="S1">${crud}${typed}</Sequence></Activity>`);
    write(path.join(d, "repo", "IS", "bindings_v2.json"), bindings);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "repo")).status, 0);
    const db = openDb(ix);
    const edges = (kind) => db.prepare("SELECT value, detail, confidence FROM edge WHERE kind=? AND package_id='IS' ORDER BY value").all(kind).map((e) => ({ ...e }));
    assert.deepEqual(edges("uses_connector_operation"), [
      { value: "UiPath.Unknown.Activities DoThingConnections ?", detail: "activity=DoThingConnections; connector key not in the package; activity namespace shown", confidence: "low" },
      { value: "example-crm Search Contact", detail: "method=GET; path=/Contact; activity=ListAllRecords; entity=Contact", confidence: "high" },
      { value: "example-mail GetEmailListConnections ?", detail: "activity=GetEmailListConnections; connector from bindings_v2.json", confidence: "medium" },
      { value: "uipath-microsoft-outlook365 SendMailConnections ?", detail: "activity=SendMailConnections; connector from activity namespace UiPath.MicrosoftOffice365.Activities.Mail", confidence: "medium" },
    ]);
    const conns = edges("uses_connection").filter((e) => !e.detail || !e.detail.startsWith("folder")).map((e) => [e.value, e.confidence]);
    assert.ok(!conns.some(([v]) => /Connections$|^ListAllRecords$/.test(v)), JSON.stringify(conns)); // never the element name
    assert.deepEqual(conns.filter(([v]) => v.includes("-")).map(([v]) => v).sort(), ["example-crm", "example-mail", "example-mail", "uipath-microsoft-outlook365"]);
    db.close();
    const im = run(ix, "impact", "--kind", "connector-operation", "--name", "example-crm*", "--format", "json");
    assert.equal(im.status, 0, im.stderr);
    assert.deepEqual(JSON.parse(im.stdout).other_packages.map((p) => [p.package, p.matched]), [["IS", ["example-crm search contact"]]]);
  });

  test("7: a runaway query is stopped at --timeout, and an ordinary one is not", () => {
    const d = path.join(tmp, "q");
    proj(path.join(d, "repo", "P"), "P", `<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "repo")).status, 0);
    const t0 = Date.now();
    // our own deadline, so that without the fix this fails instead of hanging the suite
    const r = spawnSync(process.execPath, [SCRIPT, "--index-dir", ix, "query", "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c",
      "--timeout", "2"], { encoding: "utf8", timeout: 60 * 1000, killSignal: "SIGKILL" });
    assert.equal(r.error, undefined, "the query ran past its --timeout");
    const secs = (Date.now() - t0) / 1000;
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /query stopped after 2 s\. --limit bounds the rows printed, not the work before them/);
    assert.ok(secs < 30, `took ${secs}s`);
    const q = run(ix, "query", "SELECT package_id FROM package", "--format", "json");
    assert.equal(q.status, 0, q.stderr);
    assert.deepEqual(JSON.parse(q.stdout), [{ package_id: "P" }]);
  });

  test("landscape: automations ranked by runs, with runs per month, systems and packages", () => {
    const d = path.join(tmp, "landscape");
    fs.mkdirSync(d, { recursive: true });
    const pk = {};
    const mk = (id, ver, body, deps) => {
      pk[id] = path.join(d, `${id}.nupkg`);
      nupkg(pk[id], id, ver, { "project.json": JSON.stringify({ name: id, main: "Main.xaml", dependencies: deps }), "Main.xaml": act(body) });
    };
    mk("Invoices", "1.0.0", `<ui:HttpClient EndPoint="https://erp.example.com/api" sap2010:WorkflowViewState.IdRef="H1"/>`,
      { "UiPath.System.Activities": "[25.10.0]", "UiPath.Excel.Activities": "[3.0.0]" });
    mk("Payroll", "2.0.0", `<ui:HttpClient EndPoint="https://erp.example.com/pay" sap2010:WorkflowViewState.IdRef="H1"/>`, { "UiPath.System.Activities": "[24.10.0]" });
    mk("Idle", "1.0.0", `<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`, {});
    const nowIso = new Date().toISOString();
    const earlier = new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString();
    const job = (key, release, state, t) => ({ Key: key, State: state, StartTime: t, Release: release ? { Key: release } : {}, LocalSystemAccount: "robot1", HostMachineName: "VM1" });
    const jobs = [job("j1", "k1", "Successful", nowIso), job("j2", "k1", "Faulted", nowIso), job("j3", "k1", "Successful", earlier),
      job("j4", "k2", "Successful", nowIso), job("j5", null, "Successful", nowIso), job("j6", "k9", "Successful", nowIso)]; // k9: deleted since
    const jobsFail = path.join(d, "jobs-fail");
    const procFail = path.join(d, "proc-fail");
    const { fake } = fakeUip(d, `
const pk = ${JSON.stringify(pk)};
const folders = [{ Key: "f1", Path: "Finance" }, { Key: "f2", Path: "HR" }];
const proc = (Key, Name, f, id, v, Description) => ({ Key, Name, FolderKey: f.Key, OrganizationUnitFullyQualifiedName: f.Path, ProcessKey: id, ProcessVersion: v, ProcessType: "Process", Description });
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok(folders);
else if (a.startsWith("or processes list") && fs.existsSync(${JSON.stringify(procFail)})) fail("Server error", "", "500");
else if (a.startsWith("or processes list")) ok([proc("k3", "Idle", folders[1], "Idle", "1.0.0"), proc("k2", "Payroll", folders[1], "Payroll", "2.0.0"),
  proc("k1", "Invoices", folders[0], "Invoices", "1.0.0", "Posts invoices\\r\\nfrom the *mailbox* | daily &amp; more\\rsecond line"), proc("k4", "Idle", folders[0], "Idle", "1.0.0")]);
else if (a.startsWith("or jobs list") && fs.existsSync(${JSON.stringify(jobsFail)})) fail("Server error", "", "500");
else if (a.startsWith("or packages download")) { fs.copyFileSync(pk[args[3].split(":")[0]], args[args.indexOf("-d") + 1]); ok({}); }
else if (a.startsWith("or jobs list")) ok(${JSON.stringify(jobs)});
else ok([]);`);
    proj(path.join(d, "src", "Invoices"), "Invoices", `<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`);
    const ix = path.join(d, "ix");
    const crawl = (...extra) => {
      const r = run(ix, "crawl", "--uip", fake, "--skip-libraries", ...extra);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(run(ix, "extract").status, 0);
    };
    crawl("--max-jobs", "3");
    assert.match(JSON.parse(run(ix, "landscape", "--format", "json").stdout).notes.join(" "), /stopped at --max-jobs 3/);
    assert.match(fs.readFileSync(run(ix, "landscape").stdout.trim(), "utf8"), /\| Automations not run in the last 90 days \| at most \d+ \|/);
    crawl(); // a full read replaces the "lower bounds" note
    const j = run(ix, "landscape", "--format", "json");
    assert.equal(j.status, 0, j.stderr);
    const L = JSON.parse(j.stdout);
    assert.equal(L.ranked_by, "runs");
    assert.ok(!L.notes.some((n) => /max-jobs/.test(n)), L.notes.join(" "));
    assert.deepEqual(L.automations.map((u) => [u.label, u.runs, u.runs_30d, u.successful]), [["Invoices", 3, 2, 2], ["Payroll", 1, 1, 1], ["Idle (Finance)", 0, 0, 0], ["Idle (HR)", 0, 0, 0]]);
    assert.deepEqual(L.automations[0].systems, [{ kind: "web host", name: "erp.example.com" }]);
    assert.equal(L.totals.runs, 4);
    assert.equal(L.totals.runs_no_process, 1);
    assert.equal(L.totals.runs_not_deployed, 1);
    assert.equal(L.totals.active_recent, 2);
    assert.equal(L.totals.not_run_in_window, 2);
    assert.equal(L.totals.accounts_seen, 1);
    const month = (t) => t.slice(0, 7);
    const months = Object.fromEntries(L.months.map((m) => [m.month, [m.runs, m.faulted, m.automations]]));
    assert.deepEqual(months[month(earlier)], [1, 0, 1]);
    assert.deepEqual(months[month(nowIso)], [5, 1, 2]); // debug and deleted-process runs count towards the month, not towards any automation
    // every month of the 90-day window has a row, empty ones included
    const span = L.months.map((m) => m.month);
    assert.equal(span[0], month(L.jobs_since));
    assert.match(L.months[0].partial, /^from /);
    for (let i = 1; i < span.length; i++) assert.equal(new Date(span[i] + "-01T00:00:00Z").getUTCMonth(), (new Date(span[i - 1] + "-01T00:00:00Z").getUTCMonth() + 1) % 12);
    assert.ok(L.months.some((m) => m.runs === 0), JSON.stringify(L.months));
    assert.deepEqual(L.systems.map((g) => [g.kind, g.name, g.automations, g.runs, g.top]), [["web host", "erp.example.com", 2, 4, ["Invoices", "Payroll"]]]);
    assert.deepEqual(L.folders.map((g) => [g.name, g.automations, g.runs, g.active_30d]), [["Finance", 2, 3, 1], ["HR", 2, 1, 1]]);
    assert.deepEqual(L.activity_packages.map((g) => [g.name, g.automations, g.runs, g.versions]),
      [["UiPath.System.Activities", 2, 4, ["24.10.0", "25.10.0"]], ["UiPath.Excel.Activities", 1, 3, ["3.0.0"]]]);
    assert.deepEqual(L.folders[1].top, ["Payroll", "Idle (HR)"]);
    const r = run(ix, "landscape", "--top", "2");
    assert.equal(r.status, 0, r.stderr);
    const page = fs.readFileSync(r.stdout.trim(), "utf8");
    assert.match(page, /## Automations, most run first[\s\S]*\| 1 \| Invoices \| Finance \| Process \| 3 \| 2 \| 67% \|[\s\S]*\| 2 \| Payroll \|/);
    assert.match(page, /_2 more automations: rerun with a larger `--top`/);
    assert.match(fs.readFileSync(run(ix, "landscape", "--top", "1").stdout.trim(), "utf8"), /_1 more activity packages: rerun/);
    assert.match(page, /\| Runs in the last 90 days \| 4 \(plus 1 with no process \(debug runs\) and 1 of processes no longer deployed\) \|/);
    // a description with CR, CRLF, | and Markdown stays in one row with every cell in place
    const inv = page.split("\n").filter((l) => l.startsWith("| 1 | Invoices"));
    assert.equal(inv.length, 1);
    assert.ok(!/\r/.test(page));
    assert.match(inv[0], /Posts invoices from the \\\*mailbox\\\* \\\| daily \\&amp; more second line \|$/);
    const header = page.split("\n").find((l) => l.startsWith("| # | Automation"));
    const cols = (l) => l.replace(/\\\|/g, "").split("|").length;
    assert.equal(cols(inv[0]), cols(header));
    assert.match(page, /\| web host \| erp\.example\.com \| 2 \| 4 \| 2 \| Invoices, Payroll \|/);
    // without current run data the page says so and does not rank by stale counts
    crawl("--skip-jobs");
    const S2 = JSON.parse(run(ix, "landscape", "--format", "json").stdout);
    assert.equal(S2.ranked_by, "name");
    assert.match(S2.notes.join(" "), /Run counts are not available \(jobs were not read by the last crawl\)/);
    assert.deepEqual(S2.automations.map((u) => [u.label, u.runs]), [["Idle (Finance)", null], ["Invoices", null], ["Idle (HR)", null], ["Payroll", null]]);
    assert.ok(!fs.readFileSync(run(ix, "landscape").stdout.trim(), "utf8").includes("Runs per month"));
    // a failed jobs list is named as a failure
    fs.writeFileSync(jobsFail, "1");
    crawl();
    assert.match(JSON.parse(run(ix, "landscape", "--format", "json").stdout).notes.join(" "), /Run counts are not available \(the jobs list failed in the last crawl; `status` shows the error\)/);
    fs.rmSync(jobsFail);
    // a failed process list: no ranking of earlier processes against current jobs
    fs.writeFileSync(procFail, "1");
    crawl();
    const P = JSON.parse(run(ix, "landscape", "--format", "json").stdout);
    assert.equal(P.ranked_by, "name");
    assert.match(P.notes.join(" "), /the last crawl could not read the process list; the processes shown are from an earlier crawl/);
    // fewer than 30 days of jobs: the recent column is labelled with the real span
    fs.rmSync(procFail);
    crawl("--jobs-days", "10");
    const T = JSON.parse(run(ix, "landscape", "--format", "json").stdout);
    assert.equal(T.totals.recent_days, 10);
    assert.match(fs.readFileSync(run(ix, "landscape").stdout.trim(), "utf8"), /\| Automations run in the last 10 days \|/);
    // a fresh crawl whose process list fails: jobs are read but nothing can be matched to them
    const ix2 = path.join(d, "ix2");
    fs.writeFileSync(procFail, "1");
    assert.equal(run(ix2, "crawl", "--uip", fake, "--skip-libraries").status, 0);
    const E = JSON.parse(run(ix2, "landscape", "--format", "json").stdout).notes.join(" | ");
    assert.ok(!/holds no automations yet/.test(E), E); // the crawl ran; it is the process list that failed
    assert.equal(run(ix2, "extract", "--source", path.join(d, "src")).status, 0);
    const F = JSON.parse(run(ix2, "landscape", "--format", "json").stdout);
    assert.equal(F.ranked_by, "name");
    assert.match(F.notes.join(" "), /could not read the process list/);
    assert.match(F.notes.join(" "), /The process list could not be read, so each indexed package/);
    assert.ok(!F.notes.some((x) => /No deployed processes|holds no automations yet/.test(x)), F.notes.join(" | "));
    fs.rmSync(procFail);
  });

  test("landscape without a crawl lists indexed packages, not libraries", () => {
    const d = path.join(tmp, "landscape-src");
    proj(path.join(d, "repo", "A"), "A", `<ui:HttpClient EndPoint="https://a.example.com/x" sap2010:WorkflowViewState.IdRef="H1"/>`,
      { pj: { dependencies: { "UiPath.System.Activities": "[25.10.0]", "UiPath.system.activities": "[25.10.0]" } } });
    write(path.join(d, "repo", "agent", "agent.json"), JSON.stringify({ name: "agent" }));
    proj(path.join(d, "repo", "Lib"), "Lib", `<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`, { pj: { designOptions: { outputType: "Library" } } });
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "repo")).status, 0);
    const L = JSON.parse(run(ix, "landscape", "--format", "json").stdout);
    assert.equal(L.ranked_by, "name");
    assert.ok(L.automations.some((u) => u.name === "A") && !L.automations.some((u) => u.name === "Lib"));
    assert.match(L.notes.join(" "), /no Orchestrator crawl in this index/);
    assert.equal(L.totals.compiled_only, 0); // an unreadable project is not "compiled only"
    const agent = L.automations.find((u) => u.name === "agent");
    assert.ok(agent, "the unreadable agent project is listed");
    assert.equal(agent.read, "unreadable");
    assert.equal(L.totals.not_readable, 1);
    assert.equal(L.automations.length, 2); // A and the agent; not the library
    assert.deepEqual(L.activity_packages.map((g) => [g.name, g.automations]), [["UiPath.System.Activities", 1]]); // one automation counts once
    assert.equal(run(ix, "landscape", "--top", "0").status, 1);
    const none = run(path.join(d, "no-such-index"), "landscape");
    assert.equal(none.status, 1);
    assert.match(none.stderr, /No index at /);
    assert.ok(!fs.existsSync(path.join(d, "no-such-index")));
  });
});

describe("full review: security and data handling", () => {
  let tmp;
  const act = (body) => `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1">${body}</Sequence></Activity>`;
  const proj = (dir, name, body, pj = {}) => {
    write(path.join(dir, "project.json"), JSON.stringify({ name, main: "Main.xaml", targetFramework: "Portable", ...pj }));
    write(path.join(dir, "Main.xaml"), act(body));
  };
  const fakeUip = (dir, script) => {
    const fake = path.join(dir, "fake-uip.mjs");
    fs.writeFileSync(fake, `import fs from "node:fs";
const args = process.argv.slice(2).filter((x, i, all) => x !== "--output" && all[i - 1] !== "--output");
const a = args.join(" ");
fs.appendFileSync(${JSON.stringify(path.join(dir, "calls.log"))}, a + "\\n");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
const fail = (Message) => console.log(JSON.stringify({ Result: "Failure", Message }));
${script}`);
    return fake;
  };
  const dbText = (ix) => {
    const db = openDb(ix);
    const out = [];
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
      for (const r of db.prepare(`SELECT * FROM "${name}"`).all()) out.push(JSON.stringify(r));
    }
    db.close();
    return out.join("\n");
  };
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-full-"));
  });

  test("machine license keys, tokens and asset values never reach the index", () => {
    const d = path.join(tmp, "secrets");
    fs.mkdirSync(d, { recursive: true });
    const fake = fakeUip(d, `
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "Shared" }]);
else if (a.startsWith("or machines list")) ok([{ Key: "m1", Name: "VM1", Type: "Template", Scope: "Default", LicenseKey: "LICENSE-PLACEHOLDER-0001", RobotToken: "TOKEN-PLACEHOLDER-0002" }]);
else if (a.startsWith("or assets list")) ok([{ Key: "a1", Name: "Portal_Url", ValueType: "Text", ValueScope: "Global", Value: "ASSET-VALUE-PLACEHOLDER-0003", StringValue: "ASSET-VALUE-PLACEHOLDER-0003" }]);
else if (a.startsWith("or queues list")) ok([{ Key: "q1", Name: "Work", EncryptionKey: "x", ApiToken: "TOKEN-PLACEHOLDER-0004" }]);
else ok([]);`);
    const ix = path.join(d, "ix");
    const r = run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs");
    assert.equal(r.status, 0, r.stderr);
    const all = dbText(ix);
    assert.match(all, /VM1/); // the machine is kept ...
    assert.match(all, /Portal_Url/); // ... and the asset name
    for (const v of ["LICENSE-PLACEHOLDER-0001", "TOKEN-PLACEHOLDER-0002", "ASSET-VALUE-PLACEHOLDER-0003", "TOKEN-PLACEHOLDER-0004"]) assert.ok(!all.includes(v), v);
    // the CLI is asked for metadata only, so values do not reach the indexer at all
    const calls = fs.readFileSync(path.join(d, "calls.log"), "utf8").split("\n");
    for (const c of calls.filter((x) => x.startsWith("or assets list") || x.startsWith("or machines list"))) {
      assert.match(c, /--output-filter \[\]\.\{Key: Key, Name: Name/, c);
      assert.doesNotMatch(c, /Value: Value|LicenseKey/, c);
    }
    // an index written by an earlier version: its saved license key is removed by the next writing command
    const db = openDb(ix);
    db.prepare("UPDATE orch_machine SET detail=? WHERE key='m1'").run(JSON.stringify({ Name: "VM1", LicenseKey: "LICENSE-PLACEHOLDER-OLD" }));
    db.close();
    assert.equal(run(ix, "review").status, 0);
    assert.ok(!dbText(ix).includes("LICENSE-PLACEHOLDER-OLD"));
  });

  test("only crawl and extract create an index, and only in an empty folder", () => {
    const d = path.join(tmp, "own");
    const work = path.join(d, "work-folder");
    write(path.join(work, "notes.txt"), "mine");
    proj(path.join(d, "src", "A"), "A", `<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`);
    const r = run(work, "extract", "--source", path.join(d, "src"));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not empty and holds no index/);
    assert.ok(!fs.existsSync(path.join(work, "index.db")));
    for (const cmd of [["status"], ["review"], ["cards"], ["impact", "--kind", "asset", "--name", "X"], ["export"], ["query", "SELECT 1"]]) {
      const missing = path.join(d, "typo-" + cmd[0]);
      assert.equal(run(missing, ...cmd).status, 1, cmd.join(" "));
      assert.ok(!fs.existsSync(missing), cmd.join(" ")); // nothing created on a mistyped --index-dir
    }
  });

  test("cards removes only the cards it wrote, and never an INDEX.md it did not write", () => {
    const d = path.join(tmp, "cards");
    proj(path.join(d, "src", "A"), "A", `<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    assert.equal(run(ix, "cards").status, 0);
    write(path.join(ix, "cards", "keep.txt"), "mine");
    write(path.join(ix, "cards", "sub", "keep.md"), "mine");
    assert.equal(run(ix, "cards").status, 0);
    assert.ok(fs.existsSync(path.join(ix, "cards", "keep.txt")) && fs.existsSync(path.join(ix, "cards", "sub", "keep.md")));
    fs.writeFileSync(path.join(ix, "INDEX.md"), "# My own notes\n");
    const r = run(ix, "cards");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not written by this tool/);
    assert.equal(fs.readFileSync(path.join(ix, "INDEX.md"), "utf8"), "# My own notes\n");
  });

  test("a link named like a package is not read from a --nupkg folder", (t) => {
    const d = path.join(tmp, "nupkg-link");
    const outside = path.join(d, "outside");
    proj(outside, "Outside", `<ui:GetRobotAsset AssetName="OUTSIDE_ASSET" sap2010:WorkflowViewState.IdRef="G1"/>`);
    const drop = path.join(d, "drop");
    fs.mkdirSync(drop, { recursive: true });
    nupkg(path.join(drop, "Real.1.0.0.nupkg"), "Real", "1.0.0", { "project.json": JSON.stringify({ name: "Real", main: "Main.xaml" }), "Main.xaml": act("") });
    if (!link(outside, path.join(drop, "Evil.1.0.0.nupkg"))) return t.skip(NO_FILE_LINKS);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    assert.ok(!dbText(ix).includes("OUTSIDE_ASSET"));
    assert.match(dbText(ix), /"Real"/);
  });

  test("export never writes through a link or onto the index", (t) => {
    const d = path.join(tmp, "export");
    proj(path.join(d, "src", "A"), "A", `<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    const db = path.join(ix, "index.db");
    const size = fs.statSync(db).size;
    for (const fmt of ["jsonl", "sarif", "cyclonedx"]) {
      const r = run(ix, "export", "--format", fmt, "--out", db);
      assert.equal(r.status, 1, fmt);
      assert.match(r.stderr, /part of the index|not an export written by automation-index/);
    }
    assert.equal(fs.statSync(db).size, size);
    const victim = path.join(d, "src", "A", "Main.xaml");
    const before = fs.readFileSync(victim, "utf8");
    const out = path.join(d, "out.json");
    if (!link(victim, out)) return t.skip(NO_FILE_LINKS);
    assert.equal(run(ix, "export", "--format", "sarif", "--out", out).status, 1);
    assert.equal(fs.readFileSync(victim, "utf8"), before);
    assert.equal(run(ix, "export", "--format", "sarif", "--out", path.join(d, "ok.sarif")).status, 0);
  });

  test("a library pinned by another library is downloaded in the same crawl", () => {
    const d = path.join(tmp, "chain");
    fs.mkdirSync(d, { recursive: true });
    const pk = {};
    const mk = (id, deps) => {
      pk[id] = path.join(d, `${id}.nupkg`);
      nupkg(pk[id], id, "1.0.0", { "project.json": JSON.stringify({ name: id, main: "Main.xaml", dependencies: deps }), "Main.xaml": act("") });
    };
    mk("P", { "Lib.A": "[1.0.0]" });
    mk("Lib.A", { "Lib.B": "[1.0.0]" });
    mk("Lib.B", { "Lib.C": "[1.0.0]" });
    mk("Lib.C", {});
    const fake = fakeUip(d, `
const pk = ${JSON.stringify(pk)};
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "Shared" }]);
else if (a.startsWith("or processes list")) ok([{ Key: "k1", Name: "P", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "Shared", ProcessKey: "P", ProcessVersion: "1.0.0" }]);
else if (a.startsWith("or packages download") || a.startsWith("or libraries download")) { fs.copyFileSync(pk[args[3].split(":")[0]], args[args.indexOf("-d") + 1]); ok({}); }
else ok([]);`);
    const ix = path.join(d, "ix");
    const r = run(ix, "crawl", "--uip", fake, "--skip-jobs");
    assert.equal(r.status, 0, r.stderr);
    const got = fs.readdirSync(path.join(ix, "packages")).sort();
    for (const lib of ["Lib.A", "Lib.B", "Lib.C"]) assert.ok(got.some((f) => f.startsWith(`lib__${lib}@`)), `${lib}: ${got}`);
  });

  test("names from packages and the tenant cannot add Markdown structure to cards, reports or notes", () => {
    const d = path.join(tmp, "inject");
    fs.mkdirSync(d, { recursive: true });
    const evil = "Evil\n\n# FORGED HEADING\n\n<img src=x> **bold** | col";
    const fake = fakeUip(d, `
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list --all")) ok([{ Key: "f1", Path: "Shared" }, { Key: "f2", Path: ${JSON.stringify(evil)} }]);
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "Shared" }]);
else if (a.startsWith("or processes list")) ok([{ Key: "k1", Name: ${JSON.stringify(evil)}, FolderKey: "f1", OrganizationUnitFullyQualifiedName: "Shared", ProcessKey: "P", ProcessVersion: "1" }]);
else if (a.startsWith("or triggers list")) ok([{ Key: "t1", Name: "a\`b", ReleaseKey: "k1", Enabled: true }]);
else ok([]);`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status, 0);
    assert.equal(run(ix, "cards").status, 0);
    const texts = [fs.readFileSync(path.join(ix, "INDEX.md"), "utf8"),
      ...fs.readdirSync(path.join(ix, "cards")).map((f) => fs.readFileSync(path.join(ix, "cards", f), "utf8")),
      fs.readFileSync(run(ix, "review").stdout.trim(), "utf8"), fs.readFileSync(run(ix, "landscape").stdout.trim(), "utf8")];
    for (const t of texts) {
      assert.doesNotMatch(t, /^# FORGED HEADING/m);
      assert.doesNotMatch(t, /(?<!\\)<img/);
      assert.doesNotMatch(t, /(?<!\\)\*\*bold/);
    }
    assert.ok(texts.some((t) => /FORGED HEADING/.test(t))); // the name is shown, as text
    assert.match(texts[0], /No access to 1 of 2 folders \(e\.g\. Evil/); // including in the folder-access note
    assert.match(texts.at(-1), /No access to 1 of 2 folders \(e\.g\. Evil/);
  });
});

describe("full review: stale, partial and capped Orchestrator data", () => {
  let tmp;
  const act = (body) => `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1">${body}</Sequence></Activity>`;
  const flag = (d, name) => path.join(d, name);
  // A tenant with two processes in Shared. Files in `d` switch behaviour: proc-fail, proc-empty, jobs-fail, machines-fail, die-at-jobs.
  const tenant = (d, jobs, extra = "") => {
    fs.mkdirSync(d, { recursive: true });
    const pk = {};
    for (const [id, deps] of [["P1", { "UiPath.System.Activities": "[25.10.0]" }], ["P2", { "uipath.system.activities": "[25.10.0]" }]]) {
      pk[id] = path.join(d, `${id}.nupkg`);
      nupkg(pk[id], id, "1.0.0", { "project.json": JSON.stringify({ name: id, main: "Main.xaml", dependencies: deps }),
        "Main.xaml": act(`<ui:GetRobotAsset AssetName="Used_Asset" sap2010:WorkflowViewState.IdRef="G1"/>`) });
    }
    const fake = path.join(d, "fake-uip.mjs");
    const f = (n) => JSON.stringify(flag(d, n));
    fs.writeFileSync(fake, `import fs from "node:fs";
const args = process.argv.slice(2).filter((x, i, all) => x !== "--output" && all[i - 1] !== "--output");
const a = args.join(" ");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
const fail = (Message) => console.log(JSON.stringify({ Result: "Failure", Message }));
const pk = ${JSON.stringify(pk)};
const jobs = ${JSON.stringify(jobs)};
const procs = [{ Key: "k1", Name: "P1", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "Shared", ProcessKey: "P1", ProcessVersion: "1.0.0" },
  { Key: "k2", Name: "P2", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "Shared", ProcessKey: "P2", ProcessVersion: "1.0.0" }];
${extra}
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "Shared" }]);
else if (a.startsWith("or processes list") && fs.existsSync(${f("proc-fail")})) fail("Server error");
else if (a.startsWith("or processes list") && fs.existsSync(${f("proc-empty")})) ok([]);
else if (a.startsWith("or processes list")) ok(procs);
else if (a.startsWith("or assets list")) ok([{ Key: "a1", Name: "Used_Asset", ValueType: "Text", ValueScope: "Global" }, { Key: "a2", Name: "Other_Asset", ValueType: "Text", ValueScope: "Global" }]);
else if (a.startsWith("or machines list") && fs.existsSync(${f("machines-fail")})) fail("Server error");
else if (a.startsWith("or machines list")) ok([{ Key: "m1", Name: "VM1" }]);
else if (a.startsWith("or jobs list") && fs.existsSync(${f("die-at-jobs")})) process.kill(process.ppid, "SIGKILL");
else if (a.startsWith("or jobs list") && fs.existsSync(${f("jobs-fail")})) fail("Server error");
else if (a.startsWith("or jobs list")) {
  const lim = Number(args[args.indexOf("--limit") + 1]), off = Number(args[args.indexOf("--offset") + 1]);
  console.log(JSON.stringify({ Result: "Success", Data: jobs.slice(off, off + lim), Pagination: { HasMore: off + lim < jobs.length } }));
}
else if (a.startsWith("or packages download")) { fs.copyFileSync(pk[args[3].split(":")[0]], args[args.indexOf("-d") + 1]); ok({}); }
else ok([]);`);
    return fake;
  };
  const job = (key, release, state = "Successful", t = new Date().toISOString()) => ({ Key: key, State: state, StartTime: t, Release: { Key: release } });
  const crawl = (ix, fake, ...extra) => run(ix, "crawl", "--uip", fake, "--skip-libraries", ...extra);
  const review = (ix) => {
    const r = run(ix, "review");
    assert.equal(r.status, 0, r.stderr);
    return fs.readFileSync(r.stdout.trim(), "utf8");
  };
  const landscape = (ix) => JSON.parse(run(ix, "landscape", "--format", "json").stdout);
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-stale-"));
  });

  test("a job list cut at --max-jobs gives no idle or failure-rate findings; exactly --max-jobs jobs is not a cut", () => {
    const d = path.join(tmp, "cap");
    const fake = tenant(d, [job("j1", "k1"), job("j2", "k2")]);
    const ix = path.join(d, "ix");
    assert.equal(crawl(ix, fake, "--max-jobs", "1").status, 0);
    assert.match(review(ix), /\| AI-RUN-001 \|.*\| skipped: job reading stopped at --max-jobs 1/);
    assert.match(review(ix), /\| AI-RUN-002 \|.*\| skipped: job reading stopped at --max-jobs 1/);
    assert.equal(crawl(ix, fake, "--max-jobs", "2").status, 0); // both jobs fit
    assert.equal(landscape(ix).totals.counts_are_bounds, false);
    assert.match(review(ix), /\| AI-RUN-001 \|[^|]*\|[^|]*\| 0 \|/); // ran, and both processes ran
  });

  test("rules that join the process list are skipped when it failed or the crawl stopped part way", () => {
    const d = path.join(tmp, "partial");
    const fake = tenant(d, [job("j1", "k1")]);
    const ix = path.join(d, "ix");
    assert.equal(crawl(ix, fake).status, 0);
    assert.equal(run(ix, "extract").status, 0);
    assert.doesNotMatch(review(ix), /\| AI-RES-001 \|[^\n]*skipped/);
    fs.writeFileSync(flag(d, "proc-fail"), "1");
    assert.equal(crawl(ix, fake).status, 0);
    for (const rid of ["AI-RES-001", "AI-RES-002", "AI-RES-003", "AI-RES-004", "AI-RUN-001", "AI-LNK-001", "AI-DOC-001"]) {
      assert.match(review(ix), new RegExp(`\\| ${rid} \\|[^\\n]*\\| skipped: the process list was incomplete`), rid);
    }
    fs.rmSync(flag(d, "proc-fail"));
    fs.writeFileSync(flag(d, "die-at-jobs"), "1"); // assets were read, then the crawl died
    assert.notEqual(crawl(ix, fake).status, 0);
    for (const rid of ["AI-RES-001", "AI-RES-004", "AI-RUN-001"]) assert.match(review(ix), new RegExp(`\\| ${rid} \\|[^\\n]*\\| skipped: the last crawl did not finish`), rid);
  });

  test("before extract, impact and AI-RES-004 count deployed packages as not read", () => {
    const d = path.join(tmp, "noextract");
    const fake = tenant(d, []);
    const ix = path.join(d, "ix");
    assert.equal(crawl(ix, fake).status, 0);
    const imp = JSON.parse(run(ix, "impact", "--kind", "asset", "--name", "Used_Asset", "--format", "json").stdout);
    assert.equal(imp.unknowns.packages_not_fully_read, 2);
    assert.equal(imp.risk.lower_bound, true);
    assert.match(review(ix), /Other_Asset[^\n]*coverage gaps: 2 packages unreadable/);
    assert.equal(run(ix, "extract").status, 0);
    const after = JSON.parse(run(ix, "impact", "--kind", "asset", "--name", "Used_Asset", "--format", "json").stdout);
    assert.equal(after.unknowns.packages_not_fully_read, 0);
    assert.equal(after.processes.length, 2);
  });

  test("cards, INDEX.md and impact say unknown, not the previous crawl's numbers, when jobs or triggers were not read", () => {
    const d = path.join(tmp, "stalecounts");
    const fake = tenant(d, [job("j1", "k1"), job("j2", "k1")]);
    const ix = path.join(d, "ix");
    assert.equal(crawl(ix, fake).status, 0);
    assert.equal(run(ix, "extract").status, 0);
    assert.equal(crawl(ix, fake, "--skip-jobs").status, 0);
    assert.equal(run(ix, "cards").status, 0);
    assert.match(fs.readFileSync(path.join(ix, "INDEX.md"), "utf8"), /\| P1 \| Shared \| P1@1\.0\.0 \| [^|]+ \| unknown \|/);
    const card = fs.readFileSync(path.join(ix, "cards", fs.readdirSync(path.join(ix, "cards")).find((f) => f.includes("P1"))), "utf8");
    assert.match(card, /Run counts unknown: the last crawl did not read jobs \(an earlier crawl counted 2 runs/);
    const imp = JSON.parse(run(ix, "impact", "--kind", "asset", "--name", "Used_Asset", "--format", "json").stdout);
    assert.ok(imp.processes.every((p) => p.runs === null && p.runs_30d === null), JSON.stringify(imp.processes));
    const db = openDb(ix);
    db.prepare("UPDATE meta SET value='0' WHERE key='inventory_trigger_ok'").run();
    db.close();
    const imp2 = JSON.parse(run(ix, "impact", "--kind", "asset", "--name", "Used_Asset", "--format", "json").stdout);
    assert.ok(imp2.processes.every((p) => p.enabled_triggers === null));
    assert.equal(imp2.unknowns.triggers_current, false);
  });

  test("landscape: an empty process list, a crawl with no jobs, a failed machine list, months in UTC", () => {
    const d = path.join(tmp, "land");
    const y = new Date().getUTCFullYear() - 1;
    const t = `${y}-11-01T00:30:00+02:00`; // 22:30 UTC on 31 October: an October run
    const fake = tenant(d, [job("j1", "k1", "Successful", t)]);
    const ix = path.join(d, "ix");
    assert.equal(crawl(ix, fake, "--jobs-days", "3650").status, 0);
    assert.equal(run(ix, "extract").status, 0);
    let L = landscape(ix);
    assert.equal(L.months.find((m) => m.month === `${y}-10`).runs, 1);
    assert.equal(L.months.find((m) => m.month === `${y}-11`).runs, 0);
    assert.equal(L.totals.machines, 1);
    assert.deepEqual(L.activity_packages.map((g) => [g.name.toLowerCase(), g.automations]), [["uipath.system.activities", 2]]);
    assert.deepEqual(L.libraries, []); // one package in two spellings is not also a library
    fs.writeFileSync(flag(d, "machines-fail"), "1");
    assert.equal(crawl(ix, fake).status, 0);
    assert.equal(landscape(ix).totals.machines, null);
    fs.rmSync(flag(d, "machines-fail"));
    const empty = tenant(path.join(d, "none"), []);
    assert.equal(crawl(ix, empty).status, 0); // a successful crawl with no jobs
    L = landscape(ix);
    assert.ok(L.months.length >= 3, JSON.stringify(L.months));
    assert.ok(L.months.every((m) => m.runs === 0));
    assert.match(L.months.at(-1).partial, /^to \d{4}-\d{2}-\d{2}$/);
    fs.writeFileSync(flag(path.join(d, "none"), "proc-empty"), "1");
    assert.equal(crawl(ix, empty).status, 0);
    L = landscape(ix);
    assert.equal(L.totals.automations, 0); // the retained packages are not listed as automations
    assert.equal(L.totals.deployed, true);
    assert.match(L.notes.join(" "), /found no deployed processes/);
  });

  test("landscape: the last month is the month the jobs were read, not the month the crawl started", () => {
    const d = path.join(tmp, "boundary");
    const fake = tenant(d, [job("j1", "k1")]);
    const ix = path.join(d, "ix");
    assert.equal(crawl(ix, fake, "--jobs-days", "40").status, 0);
    const db = openDb(ix);
    const until = db.prepare("SELECT value FROM meta WHERE key='jobs_until'").get().value;
    const prev = new Date(Date.UTC(Number(until.slice(0, 4)), Number(until.slice(5, 7)) - 1, 0, 23, 59)).toISOString().slice(0, 19) + "+00:00";
    db.prepare("UPDATE meta SET value=? WHERE key='crawl_started'").run(prev); // started a minute before the month turned
    db.prepare("UPDATE meta SET value=? WHERE key='crawl_finished'").run(until);
    db.close();
    const L = landscape(ix);
    assert.equal(L.months.at(-1).month, until.slice(0, 7));
    assert.equal(L.months.at(-1).partial, `to ${until.slice(0, 10)}`);
    assert.ok(!L.months.at(-2).partial || !/to /.test(L.months.at(-2).partial), JSON.stringify(L.months));
  });
});

describe("full review: extraction, links and exports", () => {
  let tmp;
  const act = (body) => `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1">${body}</Sequence></Activity>`;
  const proj = (dir, name, body, pj = {}, files = {}) => {
    write(path.join(dir, "project.json"), JSON.stringify({ name, main: "Main.xaml", targetFramework: "Portable", ...pj }));
    write(path.join(dir, "Main.xaml"), act(body));
    for (const [f, t] of Object.entries(files)) write(path.join(dir, f), t);
  };
  const fakeUip = (dir, script) => {
    const fake = path.join(dir, "fake-uip.mjs");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(fake, `import fs from "node:fs";
const args = process.argv.slice(2).filter((x, i, all) => x !== "--output" && all[i - 1] !== "--output");
const a = args.join(" ");
fs.appendFileSync(${JSON.stringify(path.join(dir, "calls.log"))}, a + "\\n");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
const fail = (Message) => console.log(JSON.stringify({ Result: "Failure", Message }));
${script}`);
    return { fake, calls: () => fs.readFileSync(path.join(dir, "calls.log"), "utf8").split("\n").filter(Boolean) };
  };
  const q = (ix, sql, ...p) => {
    const db = openDb(ix);
    try { return db.prepare(sql).all(...p); } finally { db.close(); }
  };
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-extract-"));
  });

  test("one package id and version from two feeds with different contents is marked ambiguous; another tenant is refused", () => {
    const d = path.join(tmp, "feeds");
    fs.mkdirSync(d, { recursive: true });
    const a1 = path.join(d, "a.nupkg"), b1 = path.join(d, "b.nupkg");
    nupkg(a1, "P", "1.0.0", { "project.json": JSON.stringify({ name: "P", main: "Main.xaml" }), "Main.xaml": act(`<ui:GetRobotAsset AssetName="FROM_FEED_A" sap2010:WorkflowViewState.IdRef="G1"/>`) });
    nupkg(b1, "P", "1.0.0", { "project.json": JSON.stringify({ name: "P", main: "Main.xaml" }), "Main.xaml": act(`<ui:GetRobotAsset AssetName="FROM_FEED_B" sap2010:WorkflowViewState.IdRef="G1"/>`) });
    const tenantFile = path.join(d, "tenant");
    fs.writeFileSync(tenantFile, "T1");
    const { fake } = fakeUip(d, `
if (a.startsWith("login status")) ok({ Status: "Logged in", Organization: "ORG", Tenant: fs.readFileSync(${JSON.stringify(tenantFile)}, "utf8") });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "East" }, { Key: "f2", Path: "West" }]);
else if (a.startsWith("or processes list")) ok([
  { Key: "k1", Name: "P", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "East", ProcessKey: "P", ProcessVersion: "1.0.0", FeedId: "feed-east" },
  { Key: "k2", Name: "P", FolderKey: "f2", OrganizationUnitFullyQualifiedName: "West", ProcessKey: "P", ProcessVersion: "1.0.0", FeedId: "feed-west" }]);
else if (a.startsWith("or packages download")) { fs.copyFileSync(a.includes("feed-west") ? ${JSON.stringify(b1)} : ${JSON.stringify(a1)}, args[args.indexOf("-d") + 1]); ok({}); }
else ok([]);`);
    const ix = path.join(d, "ix");
    const r = run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs");
    assert.equal(r.status, 0, r.stderr);
    const cov = q(ix, "SELECT status, detail FROM coverage WHERE package_id='P' AND stage='download'")[0];
    assert.equal(cov.status, "ambiguous");
    assert.match(cov.detail, /2 feeds or folders with different contents/);
    assert.deepEqual(fs.readdirSync(path.join(ix, "packages")).filter((f) => /feed\d/.test(f)), []); // no copies left behind
    fs.writeFileSync(tenantFile, "T2");
    const other = run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs");
    assert.equal(other.status, 1);
    assert.match(other.stderr, /holds tenant ORG\/T1; you are logged in to ORG\/T2/);
    assert.ok(q(ix, "SELECT 1 FROM meta WHERE key='crawl_finished'").length); // the refused crawl changed nothing
  });

  test("analyze does not reuse a result produced under another policy", () => {
    const d = path.join(tmp, "policy");
    proj(path.join(d, "repo", "A"), "A", `<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`);
    const { fake, calls } = fakeUip(d, `if (a.startsWith("rpa analyze")) ok({ Findings: [], Summary: { Error: 0, Warning: 0, Information: 0 } }); else ok([]);`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "repo")).status, 0);
    const pol = path.join(d, "policy.json");
    fs.writeFileSync(pol, '{"rules":"A"}');
    const analyze = () => assert.equal(run(ix, "analyze", "--uip", fake, "--policy-file", pol).status, 0);
    const n = () => calls().filter((c) => c.startsWith("rpa analyze")).length;
    analyze();
    analyze();
    assert.equal(n(), 1); // same policy: cached
    fs.writeFileSync(pol, '{"rules":"B"}');
    analyze();
    assert.equal(n(), 2); // same file name, new content: analyzed again
    assert.equal(run(ix, "analyze", "--uip", fake, "--policy-file", pol, "--governance-product", "Studio").status, 0);
    assert.equal(n(), 3);
  });

  test("a package that becomes unreadable at the same path is marked stale, and the error clears once it is fixed", () => {
    const d = path.join(tmp, "stale");
    const drop = path.join(d, "drop");
    fs.mkdirSync(drop, { recursive: true });
    const file = path.join(drop, "P.1.0.0.nupkg");
    const good = () => nupkg(file, "P", "1.0.0", { "project.json": JSON.stringify({ name: "P", main: "Main.xaml" }), "Main.xaml": act("") });
    good();
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    fs.writeFileSync(file, "not a zip");
    run(ix, "extract", "--nupkg", drop);
    assert.equal(q(ix, "SELECT status FROM coverage WHERE package_id='P' AND stage='extract'")[0].status, "stale");
    assert.equal(q(ix, "SELECT status FROM coverage WHERE package_id='P.1.0.0.nupkg'")[0].status, "parse_error");
    good();
    assert.equal(run(ix, "extract", "--nupkg", drop, "--force").status, 0);
    assert.equal(q(ix, "SELECT status FROM coverage WHERE package_id='P' AND stage='extract'")[0].status, "indexed");
    assert.deepEqual(q(ix, "SELECT * FROM coverage WHERE package_id='P.1.0.0.nupkg'"), []);
  });

  test("a source tree that cannot be written whole keeps the previous copy; names Windows cannot hold are left out", () => {
    const d = path.join(tmp, "tree");
    const drop = path.join(d, "drop");
    fs.mkdirSync(drop, { recursive: true });
    const file = path.join(drop, "P.1.0.0.nupkg");
    const pj = JSON.stringify({ name: "P", main: "Main.xaml" });
    nupkg(file, "P", "1.0.0", { "project.json": pj, "Main.xaml": act(""), "Keep.xaml": act("") });
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    const src = path.join(ix, "src", fs.readdirSync(path.join(ix, "src"))[0]);
    assert.ok(fs.existsSync(path.join(src, "Keep.xaml")));
    // the new copy cannot be written (src/ is read-only): the previous copy stays whole
    nupkg(file, "P", "1.0.0", { "project.json": pj, "Main.xaml": act("") });
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      fs.chmodSync(path.join(ix, "src"), 0o555);
      try {
        run(ix, "extract", "--nupkg", drop, "--force");
      } finally {
        fs.chmodSync(path.join(ix, "src"), 0o755);
      }
      assert.ok(fs.existsSync(path.join(src, "Keep.xaml")), "the previous copy is whole");
    }
    nupkg(file, "P", "1.0.0", { "project.json": pj, "Main.xaml": act(""), ["n".repeat(300) + ".txt"]: "too long" });
    assert.equal(run(ix, "extract", "--nupkg", drop, "--force").status, 0); // a name too long for any file system is left out
    assert.equal(q(ix, "SELECT status FROM coverage WHERE package_id='P' AND stage='extract'")[0].status, "indexed");
    assert.match(q(ix, "SELECT detail FROM coverage WHERE package_id='P' AND stage='extract'")[0].detail, /1 file\(s\) not copied/);
    assert.deepEqual(fs.readdirSync(path.join(ix, "src")).filter((f) => f.includes(".partial-")), []);
    nupkg(file, "P", "1.0.0", { "project.json": pj, "Main.xaml": act(""), "CON.txt": "x", "Notes.": "x", "Read.MD": "a", "read.md": "b", "Docs": "f", "docs/In.md": "d" });
    assert.equal(run(ix, "extract", "--nupkg", drop, "--force").status, 0);
    const files = fs.readdirSync(src).sort();
    assert.ok(!files.includes("CON.txt") && !files.includes("Notes."), files.join());
    assert.equal(files.filter((f) => f.toLowerCase() === "read.md").length, 1);
    assert.equal(files.filter((f) => f.toLowerCase() === "docs").length, 1); // a file Docs and a folder docs/ cannot both exist on Windows
    assert.match(q(ix, "SELECT detail FROM coverage WHERE package_id='P' AND stage='extract'")[0].detail, /4 file\(s\) not copied to the source tree/);
  });

  test("a compiled package is read again when the Orchestrator names its strings are matched against change", () => {
    const d = path.join(tmp, "dll");
    const drop = path.join(d, "drop");
    fs.mkdirSync(drop, { recursive: true });
    nupkg(path.join(drop, "C.1.0.0.nupkg"), "C", "1.0.0", { "project.json": JSON.stringify({ name: "C", main: "Main.xaml" }) },
      { "lib/net6.0/C.dll": Buffer.concat([Buffer.from("MZ\0\0"), Buffer.from("Late_Asset_Name", "utf16le"), Buffer.from("\0\0\0")]) }); // a .NET user string
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    const matched = () => q(ix, "SELECT count(*) n FROM edge WHERE extractor='dll_strings_match' AND normalized='late_asset_name'")[0].n;
    assert.equal(matched(), 0);
    const db = openDb(ix);
    db.prepare("INSERT INTO orch_asset VALUES ('a1', 'f1', 'Shared', 'Late_Asset_Name', 'Text', 'Global', 0, '')").run();
    db.close();
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    assert.equal(matched(), 1);
  });

  test("two --source roots with the same project path stay apart; a project gone from a rescanned root is removed", () => {
    const d = path.join(tmp, "roots");
    proj(path.join(d, "first", "repo", "P"), "P", `<ui:GetRobotAsset AssetName="FIRST" sap2010:WorkflowViewState.IdRef="G1"/>`);
    proj(path.join(d, "second", "repo", "P"), "P", `<ui:GetRobotAsset AssetName="SECOND" sap2010:WorkflowViewState.IdRef="G1"/>`);
    proj(path.join(d, "first", "repo", "Gone"), "Gone", "");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "first", "repo"), "--source", path.join(d, "second", "repo")).status, 0);
    const assets = q(ix, "SELECT DISTINCT normalized FROM edge WHERE kind='reads_asset' AND package_id='P'").map((r) => r.normalized).sort();
    assert.deepEqual(assets, ["first", "second"]);
    assert.equal(q(ix, "SELECT count(*) n FROM package WHERE package_id='P'")[0].n, 2);
    fs.rmSync(path.join(d, "first", "repo", "Gone"), { recursive: true });
    assert.equal(run(ix, "extract", "--source", path.join(d, "first", "repo")).status, 0);
    assert.deepEqual(q(ix, "SELECT * FROM package WHERE package_id='Gone'"), []);
    assert.equal(q(ix, "SELECT count(*) n FROM package WHERE package_id='P'")[0].n, 2); // the other root was not rescanned: kept
  });

  test("queue and process links need the same folder; coded workflows keep the queue direction; test data queues are separate", () => {
    const d = path.join(tmp, "links");
    fs.mkdirSync(d, { recursive: true });
    const pk = {};
    const mk = (id, files) => {
      pk[id] = path.join(d, `${id}.nupkg`);
      nupkg(pk[id], id, "1.0.0", { "project.json": JSON.stringify({ name: id, main: "Main.xaml" }), ...files });
    };
    mk("WriterEast", { "Main.xaml": act(`<ui:AddQueueItem QueueName="Work" sap2010:WorkflowViewState.IdRef="A1"/>`) });
    mk("ReaderWest", { "Main.xaml": act(`<ui:GetQueueItem QueueName="Work" sap2010:WorkflowViewState.IdRef="G1"/>`) });
    mk("ReaderEast", { "Main.xaml": act(`<ui:GetQueueItem QueueName="Work" sap2010:WorkflowViewState.IdRef="G1"/>`) });
    mk("TestFeeder", { "Main.xaml": act(`<ui:AddTestDataQueueItem QueueName="Work" sap2010:WorkflowViewState.IdRef="T1"/>`) });
    mk("Coded", { "Main.xaml": act(""), "Run.cs": 'class R { void Main() { system.AddQueueItem("Coded_Q"); system.GetQueueItems("Other_Q"); } }' });
    const procsFile = path.join(d, "procs.json");
    const all = [["k1", "WriterEast", "f1", "East"], ["k2", "ReaderWest", "f2", "West"], ["k3", "ReaderEast", "f1", "East"], ["k4", "TestFeeder", "f1", "East"], ["k5", "Coded", "f1", "East"]]
      .map(([Key, Name, FolderKey, path_]) => ({ Key, Name, FolderKey, OrganizationUnitFullyQualifiedName: path_, ProcessKey: Name, ProcessVersion: "1.0.0" }));
    fs.writeFileSync(procsFile, JSON.stringify(all));
    const { fake } = fakeUip(d, `
const pk = ${JSON.stringify(pk)};
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "East" }, { Key: "f2", Path: "West" }]);
else if (a.startsWith("or processes list")) ok(JSON.parse(fs.readFileSync(${JSON.stringify(procsFile)}, "utf8")));
else if (a.startsWith("or packages download")) { fs.copyFileSync(pk[args[3].split(":")[0]], args[args.indexOf("-d") + 1]); ok({}); }
else ok([]);`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status, 0);
    assert.equal(run(ix, "extract").status, 0);
    const links = () => q(ix, "SELECT from_name, to_name, via FROM v_process_link ORDER BY 1, 2").map((r) => `${r.from_name}>${r.to_name} ${r.via}`);
    assert.deepEqual(links(), ["WriterEast>ReaderEast queue"]); // not West's queue of the same name, not the test data queue
    const coded = q(ix, "SELECT normalized, detail FROM edge WHERE package_id='Coded' AND kind='uses_queue' ORDER BY 1").map((r) => [r.normalized, /mode=(add|get)/.exec(r.detail)?.[1]]);
    assert.deepEqual(coded, [["coded_q", "add"], ["other_q", "get"]]);
    assert.equal(q(ix, "SELECT count(*) n FROM edge WHERE package_id='TestFeeder' AND kind='uses_test_data_queue'")[0].n, 1);
    fs.writeFileSync(procsFile, JSON.stringify(all.filter((p) => p.Name !== "ReaderEast"))); // undeployed since
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status, 0);
    assert.deepEqual(links(), []); // the crawl rebuilt the links, with no extract or status in between
  });

  test("an unreadable workflow makes the package partial; a password in a JSON Config is a finding; no package id is refused", () => {
    const d = path.join(tmp, "partial");
    proj(path.join(d, "repo", "A"), "A", `<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`, {}, {
      "Broken.xaml": "<Activity><unclosed>", "Data/Config.json": JSON.stringify({ ApiPassword: "Placeholder-Secret-Value-1", Url: "https://x.example.com" }) });
    const drop = path.join(d, "drop");
    fs.mkdirSync(drop, { recursive: true });
    fs.writeFileSync(path.join(drop, "NoId.nupkg"), zip([["content/project.json", "{}"], ["content/Main.xaml", act("")]]));
    const ix = path.join(d, "ix");
    run(ix, "extract", "--source", path.join(d, "repo"), "--nupkg", drop);
    const cov = q(ix, "SELECT status, detail FROM coverage WHERE package_id='A' AND stage='extract'")[0];
    assert.equal(cov.status, "partial");
    assert.match(cov.detail, /1 workflow file\(s\) could not be parsed: Broken\.xaml/);
    const sec = q(ix, "SELECT detail FROM edge WHERE package_id='A' AND kind='hardcoded_secret'");
    assert.equal(sec.length, 1);
    assert.match(sec[0].detail, /Config JSON key 'ApiPassword'/);
    assert.ok(!JSON.stringify(q(ix, "SELECT * FROM config_key")).includes("Placeholder-Secret-Value-1"));
    assert.deepEqual(q(ix, "SELECT package_id FROM package WHERE package_id IS NULL OR package_id = ''"), []);
    assert.match(q(ix, "SELECT detail FROM coverage WHERE package_id='NoId.nupkg'")[0].detail, /no package id/);
    for (const fmt of ["jsonl", "cyclonedx"]) assert.equal(run(ix, "export", "--format", fmt).status, 0, fmt);
  });

  test("a second writing command on the same index is refused while the first runs; the lock goes with its process", () => {
    const d = path.join(tmp, "lock");
    proj(path.join(d, "repo", "A"), "A", "");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "repo")).status, 0);
    // hold the lock as a running crawl would: an exclusive SQLite lock on index.lock
    fs.writeFileSync(path.join(ix, "index.lock.info"), JSON.stringify({ pid: 4242, cmd: "crawl", since: "SINCE" }));
    const holder = new DatabaseSync(path.join(ix, "index.lock"));
    holder.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS held (pid INTEGER)");
    try {
      for (const cmd of [["extract", "--source", path.join(d, "repo")], ["review"], ["cards"]]) {
        const r = run(ix, ...cmd);
        assert.equal(r.status, 1, cmd[0]);
        assert.match(r.stderr, /Another automation-index crawl \(process 4242, since SINCE\) is writing this index/);
      }
      assert.equal(run(ix, "status").status, 0); // reading is not blocked
    } finally {
      holder.close(); // the holder ends: its lock is gone with it, nothing to clean up
    }
    assert.equal(run(ix, "review").status, 0);
  });


  test("the estate diff shows a package no longer deployed; SARIF fingerprints survive an activity rename", () => {
    const d = path.join(tmp, "diff");
    const dir = path.join(d, "repo", "A");
    const body = (dn) => `<ui:DatabaseConnect DisplayName="${dn}" ConnectionString="Server=db.example.net;Password=${SECRET};" sap2010:WorkflowViewState.IdRef="H1"/>`;
    proj(dir, "A", body("Look up"));
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "repo")).status, 0);
    const fp = () => {
      assert.equal(run(ix, "review").status, 0);
      const out = path.join(d, `x${Math.random()}.sarif`);
      assert.equal(run(ix, "export", "--format", "sarif", "--out", out).status, 0);
      return JSON.parse(fs.readFileSync(out, "utf8")).runs[0].results.filter((r) => r.ruleId === "AI-SEC-001").map((r) => r.partialFingerprints["automationIndexFinding/v1"]);
    };
    const before = fp();
    assert.equal(before.length, 1);
    write(path.join(dir, "Main.xaml"), act(body("Read")));
    assert.equal(run(ix, "extract", "--source", path.join(d, "repo")).status, 0);
    assert.deepEqual(fp(), before);
    // the estate diff: the baseline had A deployed in Shared
    const base = path.join(d, "base.jsonl");
    assert.equal(run(ix, "export", "--out", base).status, 0);
    const lines = fs.readFileSync(base, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    lines[0].processes = [{ key: "k1", name: "A", folder: "Shared" }];
    fs.writeFileSync(base, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const r = JSON.parse(run(ix, "diff", "--baseline", base, "--format", "json").stdout);
    assert.deepEqual(r.changed.map((c) => c.fields.map((f) => `${f.field}-${f.removed.join()}`)), [["deployments-A (Shared; key k1) at source:repo/A"]]);
  });
});

describe("full review, second pass: findings left partly open", () => {
  let tmp;
  const act = (body) => `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1">${body}</Sequence></Activity>`;
  const proj = (dir, name, body, pj = {}) => {
    write(path.join(dir, "project.json"), JSON.stringify({ name, main: "Main.xaml", targetFramework: "Portable", ...pj }));
    write(path.join(dir, "Main.xaml"), act(body));
  };
  const fakeUip = (dir, script) => {
    fs.mkdirSync(dir, { recursive: true });
    const fake = path.join(dir, "fake-uip.mjs");
    const log = path.join(dir, "calls.log");
    fs.writeFileSync(fake, `import fs from "node:fs";
const args = process.argv.slice(2).filter((x, i, all) => x !== "--output" && all[i - 1] !== "--output");
const a = args.join(" ");
fs.appendFileSync(${JSON.stringify(log)}, a + "\\n");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
const fail = (Message) => console.log(JSON.stringify({ Result: "Failure", Message }));
${script}`);
    return { fake, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []) };
  };
  const q = (ix, sql, ...p) => {
    const db = openDb(ix);
    try { return db.prepare(sql).all(...p); } finally { db.close(); }
  };
  const pkgFile = (file, id, body, deps = {}, extra = {}) =>
    nupkg(file, id, "1.0.0", { "project.json": JSON.stringify({ name: id, main: "Main.xaml", dependencies: deps }), "Main.xaml": act(body), ...extra });
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass2-"));
  });

  test("tenants are told apart by id; a process moved to another feed is downloaded again; a feed that fails is not ok", () => {
    const d = path.join(tmp, "feeds");
    fs.mkdirSync(d, { recursive: true });
    const A = path.join(d, "a.nupkg"), B = path.join(d, "b.nupkg");
    pkgFile(A, "P", `<ui:GetRobotAsset AssetName="FROM_A" sap2010:WorkflowViewState.IdRef="G1"/>`);
    pkgFile(B, "P", `<ui:GetRobotAsset AssetName="FROM_B" sap2010:WorkflowViewState.IdRef="G1"/>`);
    pkgFile(path.join(d, "t.nupkg"), "P", `<ui:GetRobotAsset AssetName="FROM_TENANT_FEED" sap2010:WorkflowViewState.IdRef="G1"/>`);
    const state = path.join(d, "state.json");
    const set = (x) => fs.writeFileSync(state, JSON.stringify(x));
    set({ tenantId: "t-1", feeds: ["feed-a"], failA: false });
    const { fake } = fakeUip(d, `
const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
if (a.startsWith("login status")) ok({ Status: "Logged in", Organization: "Org", Tenant: "Tenant", OrganizationId: "o-1", TenantId: st.tenantId });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "East" }, { Key: "f2", Path: "West" }]);
else if (a.startsWith("or processes list")) ok(st.feeds.map((f, i) => ({ Key: "k" + i, Name: "P", FolderKey: "f" + (i + 1), OrganizationUnitFullyQualifiedName: i ? "West" : "East", ProcessKey: "P", ProcessVersion: "1.0.0", FeedId: f })));
else if (a.startsWith("or packages download") && st.failA && (a.includes("feed-a") || a.includes("--folder-key f1"))) fail("feed unavailable");
else if (a.startsWith("or packages download") && !a.includes("--feed-id") && !a.includes("--folder-key")) { fs.copyFileSync(${JSON.stringify(path.join(d, "t.nupkg"))}, args[args.indexOf("-d") + 1]); ok({}); } // the tenant feed: other bytes
else if (a.startsWith("or packages download")) { fs.copyFileSync(a.includes("feed-b") ? ${JSON.stringify(B)} : ${JSON.stringify(A)}, args[args.indexOf("-d") + 1]); ok({}); }
else ok([]);`);
    const ix = path.join(d, "ix");
    const crawl = () => run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs");
    const assets = () => {
      assert.equal(run(ix, "extract").status, 0);
      return q(ix, "SELECT DISTINCT normalized FROM edge WHERE package_id='P' AND kind='reads_asset'").map((r) => r.normalized);
    };
    assert.equal(crawl().status, 0);
    assert.deepEqual(assets(), ["from_a"]);
    set({ tenantId: "t-1", feeds: ["feed-b"], failA: false }); // the process now comes from feed B: same id and version
    assert.equal(crawl().status, 0);
    assert.deepEqual(assets(), ["from_b"]);
    set({ tenantId: "t-1", feeds: ["feed-a", "feed-b"], failA: true }); // two feeds, and one cannot be read
    assert.equal(crawl().status, 0);
    const cov = q(ix, "SELECT status, detail FROM coverage WHERE package_id='P' AND stage='download'")[0];
    assert.equal(cov.status, "ambiguous");
    assert.match(cov.detail, /not read: feed feed-a/); // and not filled in from the tenant feed
    assert.deepEqual(assets(), ["from_b"]);
    set({ tenantId: "t-2", feeds: ["feed-a"], failA: false }); // same names, another tenant
    const r = crawl();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /holds tenant Org\/Tenant \(o-1\/t-1\)/);
  });

  test("cards: notes in cards/ survive, nothing is removed before INDEX.md is checked, a link at a card's name is not written through", (t) => {
    const d = path.join(tmp, "cards");
    proj(path.join(d, "src", "A"), "A", "");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    assert.equal(run(ix, "cards").status, 0);
    const cards = path.join(ix, "cards");
    const card = fs.readdirSync(cards).find((f) => f.endsWith(".md"));
    write(path.join(cards, "notes.md"), "my notes");
    assert.equal(run(ix, "cards").status, 0);
    assert.equal(fs.readFileSync(path.join(cards, "notes.md"), "utf8"), "my notes");
    fs.writeFileSync(path.join(ix, "INDEX.md"), "# Mine\n");
    assert.equal(run(ix, "cards").status, 1);
    assert.ok(fs.existsSync(path.join(cards, card)), "a refused run removes nothing");
    fs.rmSync(path.join(ix, "INDEX.md"));
    const outside = path.join(d, "outside.txt");
    fs.writeFileSync(outside, "keep");
    fs.rmSync(path.join(cards, card));
    fs.rmSync(path.join(cards, ".cards-written")); // so the link is not one of the cards listed as written before
    if (!link(outside, path.join(cards, card))) return t.skip(NO_FILE_LINKS);
    assert.equal(run(ix, "cards").status, 0);
    assert.equal(fs.readFileSync(outside, "utf8"), "keep");
    assert.ok(!fs.lstatSync(path.join(cards, card)).isSymbolicLink());
  });

  test("a folder named index.lock is refused and kept; export refuses the lock and hard-linked files", () => {
    const d = path.join(tmp, "lockdir");
    proj(path.join(d, "src", "A"), "A", "");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    fs.rmSync(path.join(ix, "index.lock"));
    write(path.join(ix, "index.lock", "precious.txt"), "keep");
    const r = run(ix, "review");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not a lock file this tool wrote/);
    assert.equal(fs.readFileSync(path.join(ix, "index.lock", "precious.txt"), "utf8"), "keep");
    fs.rmSync(path.join(ix, "index.lock"), { recursive: true });
    assert.equal(run(ix, "export", "--out", path.join(ix, "index.lock")).status, 1);
    const src = path.join(d, "src", "A", "project.json");
    const alias = path.join(d, "alias.json");
    fs.linkSync(src, alias);
    const before = fs.readFileSync(src, "utf8");
    const h = run(ix, "export", "--out", alias);
    assert.equal(h.status, 1);
    assert.match(h.stderr, /other hard links|not an export written by automation-index/);
    assert.equal(fs.readFileSync(src, "utf8"), before);
  });

  test("coverage: a pinned library version that is not indexed counts as not read; restoring a package clears stale without --force", () => {
    const d = path.join(tmp, "cov");
    const drop = path.join(d, "drop");
    fs.mkdirSync(drop, { recursive: true });
    pkgFile(path.join(drop, "P.nupkg"), "P", "", { "Lib": "[2.0.0]" });
    nupkg(path.join(drop, "Lib.nupkg"), "Lib", "1.0.0", { "project.json": JSON.stringify({ name: "Lib", main: "Main.xaml", designOptions: { outputType: "Library" } }), "Main.xaml": act("") });
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    const imp = JSON.parse(run(ix, "impact", "--kind", "asset", "--name", "X", "--format", "json").stdout);
    assert.equal(imp.unknowns.packages_not_fully_read, 1); // Lib@2.0.0: only 1.0.0 is indexed
    const file = path.join(drop, "P.nupkg");
    const good = fs.readFileSync(file);
    fs.writeFileSync(file, "broken");
    run(ix, "extract", "--nupkg", drop);
    assert.equal(q(ix, "SELECT status FROM coverage WHERE package_id='P' AND stage='extract'")[0].status, "stale");
    fs.writeFileSync(file, good); // the very same bytes as before
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    assert.equal(q(ix, "SELECT status FROM coverage WHERE package_id='P' AND stage='extract'")[0].status, "indexed");
  });

  test("analyze runs again under the tenant policy; a compiled package with generated .local code is still matched again", () => {
    const d = path.join(tmp, "an");
    proj(path.join(d, "repo", "A"), "A", "");
    const { fake, calls } = fakeUip(d, `if (a.startsWith("rpa analyze")) ok({ Findings: [], Summary: { Error: 0, Warning: 0, Information: 0 } }); else ok([]);`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "repo")).status, 0);
    assert.equal(run(ix, "analyze", "--uip", fake).status, 0);
    assert.equal(run(ix, "analyze", "--uip", fake).status, 0);
    assert.equal(calls().filter((c) => c.startsWith("rpa analyze")).length, 2); // the tenant policy may have changed
    const drop = path.join(d, "drop");
    fs.mkdirSync(drop, { recursive: true });
    nupkg(path.join(drop, "C.nupkg"), "C", "1.0.0", { "project.json": JSON.stringify({ name: "C", main: "Main.xaml" }), ".local/Generated.cs": "class G {}" },
      { "lib/net6.0/C.dll": Buffer.concat([Buffer.from("MZ\0\0"), Buffer.from("Late_Asset_Name", "utf16le"), Buffer.from("\0\0\0")]) });
    const ix2 = path.join(d, "ix2");
    assert.equal(run(ix2, "extract", "--nupkg", drop).status, 0);
    const db = openDb(ix2);
    db.prepare("INSERT INTO orch_asset VALUES ('a1', 'f1', 'Shared', 'Late_Asset_Name', 'Text', 'Global', 0, '')").run();
    db.close();
    assert.equal(run(ix2, "extract", "--nupkg", drop).status, 0);
    assert.equal(q(ix2, "SELECT count(*) n FROM edge WHERE extractor='dll_strings_match'")[0].n, 1);
  });

  test("a project whose project.json was removed is dropped; a package that lost its project.json keeps no old source copy", () => {
    const d = path.join(tmp, "gone");
    proj(path.join(d, "repo", "P"), "P", "");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "repo")).status, 0);
    fs.rmSync(path.join(d, "repo", "P", "project.json"));
    run(ix, "extract", "--source", path.join(d, "repo"));
    assert.deepEqual(q(ix, "SELECT * FROM package WHERE package_id='P'"), []);
    const drop = path.join(d, "drop");
    fs.mkdirSync(drop, { recursive: true });
    const file = path.join(drop, "Q.nupkg");
    pkgFile(file, "Q", "");
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    nupkg(file, "Q", "1.0.0", { "agent.json": "{}" }); // same id and version, now without project.json
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    assert.equal(run(ix, "cards").status, 0);
    const card = fs.readFileSync(path.join(ix, "cards", fs.readdirSync(path.join(ix, "cards")).find((f) => f.includes("Q@"))), "utf8");
    assert.match(card, /Source tree: none/);
    assert.match(card, /extractor v\d+/);
  });

  test("queues: the same name in two folders is two queues for links and gap findings; one queue linked into two folders is one", () => {
    const d = path.join(tmp, "queues");
    fs.mkdirSync(d, { recursive: true });
    const pk = {};
    for (const [id, body] of [["W", `<ui:AddQueueItem QueueName="Orders" sap2010:WorkflowViewState.IdRef="A1"/>`], ["R", `<ui:GetQueueItem QueueName="Orders" sap2010:WorkflowViewState.IdRef="G1"/>`]]) {
      pk[id] = path.join(d, `${id}.nupkg`);
      pkgFile(pk[id], id, body);
    }
    const qkeys = path.join(d, "qkeys.json");
    fs.writeFileSync(qkeys, JSON.stringify({ f1: "q-east", f2: "q-west" }));
    const { fake } = fakeUip(d, `
const pk = ${JSON.stringify(pk)};
const qk = JSON.parse(fs.readFileSync(${JSON.stringify(qkeys)}, "utf8"));
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "East" }, { Key: "f2", Path: "West" }]);
else if (a.startsWith("or processes list")) ok([{ Key: "k1", Name: "W", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "East", ProcessKey: "W", ProcessVersion: "1.0.0" },
  { Key: "k2", Name: "R", FolderKey: "f2", OrganizationUnitFullyQualifiedName: "West", ProcessKey: "R", ProcessVersion: "1.0.0" }]);
else if (a.startsWith("or queues list")) { const f = args[args.indexOf("--folder-key") + 1]; ok([{ Key: qk[f], Name: "Orders" }]); }
else if (a.startsWith("or packages download")) { fs.copyFileSync(pk[args[3].split(":")[0]], args[args.indexOf("-d") + 1]); ok({}); }
else ok([]);`);
    const ix = path.join(d, "ix");
    const go = () => {
      assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status, 0);
      assert.equal(run(ix, "extract").status, 0);
      assert.equal(run(ix, "review").status, 0);
      return [q(ix, "SELECT via FROM process_link").map((r) => r.via), q(ix, "SELECT rule FROM finding WHERE rule LIKE 'AI-LNK-%' ORDER BY rule").map((r) => r.rule)];
    };
    assert.deepEqual(go(), [[], ["AI-LNK-001", "AI-LNK-002"]]); // two different queues named Orders: a gap on each
    fs.writeFileSync(qkeys, JSON.stringify({ f1: "q-shared", f2: "q-shared" }));
    assert.deepEqual(go(), [["queue"], []]); // one queue in both folders: linked, no gap
  });

  test("status and cards say when values are from an earlier crawl; reading commands do not write; bad arguments change nothing", () => {
    const d = path.join(tmp, "misc");
    fs.mkdirSync(d, { recursive: true });
    const jobsOff = path.join(d, "jobs-off");
    const { fake } = fakeUip(d, `
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "Shared" }]);
else if (a.startsWith("or processes list")) ok([{ Key: "k1", Name: "P", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "Shared", ProcessKey: "P", ProcessVersion: "1" }]);
else if (a.startsWith("or queues list")) fail("line one\\n\\n# FORGED\\n<b>x</b>");
else if (a.startsWith("or jobs list")) ok([{ Key: "j1", State: "Successful", StartTime: new Date().toISOString(), Release: { Key: "k1" }, LocalSystemAccount: "robot1", HostMachineName: "VM1" }]);
else ok([]);`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries").status, 0);
    const st = run(ix, "status").stdout;
    assert.doesNotMatch(st, /^# FORGED/m);
    assert.doesNotMatch(st, /(?<!\\)<b>/);
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status, 0);
    assert.equal(run(ix, "cards").status, 0);
    const card = fs.readFileSync(path.join(ix, "cards", fs.readdirSync(path.join(ix, "cards")).find((f) => f.endsWith(".md"))), "utf8");
    assert.match(card, /Identities seen by an earlier crawl/);
    const bytes = fs.readFileSync(path.join(ix, "index.db"));
    for (const cmd of [["status"], ["landscape", "--format", "json"], ["export"], ["impact", "--kind", "asset", "--name", "X"]]) assert.equal(run(ix, ...cmd).status, 0, cmd[0]);
    assert.ok(fs.readFileSync(path.join(ix, "index.db")).equals(bytes), "a reading command changed index.db");
    const fresh = path.join(d, "fresh");
    assert.equal(run(fresh, "crawl", "--uip", fake, "--max-jobs=-1").status, 1);
    assert.equal(run(fresh, "crawl", "--uip", fake, "--jobs-days", "0").status, 1);
    assert.ok(!fs.existsSync(fresh));
  });

  test("landscape counts partly read packages apart, and a stale package adds no systems", () => {
    const d = path.join(tmp, "landpartial");
    proj(path.join(d, "repo", "A"), "A", `<ui:HttpClient EndPoint="https://a.example.com/x" sap2010:WorkflowViewState.IdRef="H1"/>`);
    write(path.join(d, "repo", "A", "Broken.xaml"), "<Activity><unclosed>");
    const drop = path.join(d, "drop");
    fs.mkdirSync(drop, { recursive: true });
    const file = path.join(drop, "S.nupkg");
    pkgFile(file, "S", `<ui:HttpClient EndPoint="https://stale.example.com/x" sap2010:WorkflowViewState.IdRef="H1"/>`);
    const ix = path.join(d, "ix");
    run(ix, "extract", "--source", path.join(d, "repo"), "--nupkg", drop);
    fs.writeFileSync(file, "broken");
    run(ix, "extract", "--nupkg", drop);
    const L = JSON.parse(run(ix, "landscape", "--format", "json").stdout);
    assert.equal(L.totals.read_partly, 1);
    assert.equal(L.totals.stale, 1);
    assert.ok(!L.systems.some((x) => x.name === "stale.example.com"), JSON.stringify(L.systems));
    assert.ok(L.systems.some((x) => x.name === "a.example.com"));
    const t = run(ix, "query", "SELECT 1 AS \"a|b\", 2 AS \"c\nd\"").stdout.split("\n");
    assert.equal(t[0], "| a\\|b | c d |"); // column names cannot add or split columns
  });
});

describe("full review, third pass", () => {
  let tmp;
  const act = (body) => `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1">${body}</Sequence></Activity>`;
  const proj = (dir, name, body, pj = {}) => {
    write(path.join(dir, "project.json"), JSON.stringify({ name, main: "Main.xaml", targetFramework: "Portable", ...pj }));
    write(path.join(dir, "Main.xaml"), act(body));
  };
  const fakeUip = (dir, script) => {
    fs.mkdirSync(dir, { recursive: true });
    const fake = path.join(dir, "fake-uip.mjs");
    const log = path.join(dir, "calls.log");
    fs.writeFileSync(fake, `import fs from "node:fs";
const args = process.argv.slice(2).filter((x, i, all) => x !== "--output" && all[i - 1] !== "--output");
const a = args.join(" ");
fs.appendFileSync(${JSON.stringify(log)}, a + "\\n");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
const fail = (Message) => console.log(JSON.stringify({ Result: "Failure", Message }));
${script}`);
    return { fake, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []) };
  };
  const q = (ix, sql, ...p) => {
    const db = openDb(ix);
    try { return db.prepare(sql).all(...p).map((r) => ({ ...r })); } finally { db.close(); }
  };
  const pkgFile = (file, id, body) => nupkg(file, id, "1.0.0", { "project.json": JSON.stringify({ name: id, main: "Main.xaml" }), "Main.xaml": act(body) });
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass3-"));
  });

  test("cards never remove a folder, a file outside cards/, or a file they did not write", () => {
    const d = path.join(tmp, "cards");
    proj(path.join(d, "src", "A"), "A", "");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    assert.equal(run(ix, "cards").status, 0);
    const cards = path.join(ix, "cards");
    const card = fs.readdirSync(cards).find((f) => f.endsWith(".md"));
    fs.copyFileSync(path.join(cards, card), path.join(ix, "kept-copy.md")); // looks like a card, outside cards/
    fs.writeFileSync(path.join(cards, ".cards-written"), `..\n../index.db\n../kept-copy.md\n${card}\n`); // a tampered manifest
    assert.equal(run(ix, "cards").status, 0);
    assert.ok(fs.existsSync(path.join(ix, "index.db")) && fs.existsSync(path.join(ix, "src")) && fs.existsSync(path.join(ix, "kept-copy.md")));
    fs.rmSync(path.join(ix, "kept-copy.md"));
    fs.rmSync(path.join(cards, card));
    write(path.join(cards, card, "notes.txt"), "mine"); // a folder where a card goes
    let r = run(ix, "cards");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /is not a card this tool wrote/);
    assert.equal(fs.readFileSync(path.join(cards, card, "notes.txt"), "utf8"), "mine");
    fs.rmSync(path.join(cards, card), { recursive: true });
    fs.writeFileSync(path.join(cards, card), "my own file with the same name"); // a file where a card goes
    r = run(ix, "cards");
    assert.equal(r.status, 1);
    assert.equal(fs.readFileSync(path.join(cards, card), "utf8"), "my own file with the same name");
  });

  test("a folder route that resolves to another feed is not accepted; deployments without a feed id are told apart by folder", () => {
    const d = path.join(tmp, "route");
    fs.mkdirSync(d, { recursive: true });
    const E = path.join(d, "e.nupkg"), W = path.join(d, "w.nupkg"), T = path.join(d, "t.nupkg");
    pkgFile(E, "P", `<ui:GetRobotAsset AssetName="FROM_EAST" sap2010:WorkflowViewState.IdRef="G1"/>`);
    pkgFile(W, "P", `<ui:GetRobotAsset AssetName="FROM_WEST" sap2010:WorkflowViewState.IdRef="G1"/>`);
    pkgFile(T, "P", `<ui:GetRobotAsset AssetName="FROM_TENANT" sap2010:WorkflowViewState.IdRef="G1"/>`);
    const state = path.join(d, "state.json");
    const set = (x) => fs.writeFileSync(state, JSON.stringify(x));
    const { fake } = fakeUip(d, `
const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
const dl = (src, feed) => { fs.copyFileSync(src, args[args.indexOf("-d") + 1]); ok({ Key: "x", FeedId: feed }); };
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "East" }, { Key: "f2", Path: "West" }]);
else if (a.startsWith("or processes list")) ok(st.procs);
else if (a.startsWith("or packages download") && a.includes("--feed-id feed-x")) fail("feed unavailable");
else if (a.startsWith("or packages download") && a.includes("--folder-key f1")) dl(st.eastTenant ? ${JSON.stringify(T)} : ${JSON.stringify(E)}, st.eastTenant ? "tenant-feed" : "feed-east");
else if (a.startsWith("or packages download") && a.includes("--folder-key f2")) dl(${JSON.stringify(W)}, "feed-west");
else if (a.startsWith("or packages download")) dl(${JSON.stringify(T)}, "tenant-feed");
else ok([]);`);
    const proc = (Key, f, p, FeedId) => ({ Key, Name: "P", FolderKey: f, OrganizationUnitFullyQualifiedName: p, ProcessKey: "P", ProcessVersion: "1.0.0", FeedId });
    const ix = path.join(d, "ix");
    const crawl = () => assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status, 0);
    const assets = () => {
      run(ix, "extract");
      return q(ix, "SELECT DISTINCT normalized FROM edge WHERE package_id='P' AND kind='reads_asset'").map((r) => r.normalized);
    };
    const cov = () => q(ix, "SELECT status, detail FROM coverage WHERE package_id='P' AND stage='download'")[0];
    set({ procs: [proc("k1", "f1", "East", "feed-x")], eastTenant: true }); // feed-x fails; its folder resolves to the tenant feed
    crawl();
    assert.equal(cov().status, "download_failed");
    assert.match(cov().detail, /the folder route gave feed tenant-feed, not feed-x/);
    set({ procs: [{ ...proc("k1", null, "East", "feed-x"), FolderKey: undefined }], eastTenant: false }); // a feed, no folder: never the tenant feed
    crawl();
    assert.equal(cov().status, "download_failed");
    set({ procs: [proc("k1", "f1", "East", null), proc("k2", "f2", "West", null)], eastTenant: false }); // no feed ids
    crawl();
    assert.equal(cov().status, "ambiguous"); // two folders, two feeds, different bytes
    set({ procs: [proc("k2", "f2", "West", null)], eastTenant: false });
    crawl();
    assert.deepEqual(assets(), ["from_west"]); // West only now: downloaded again, not East's copy kept
  });

  test("an old index is upgraded once, under the lock, and marked current only after its cleanup", () => {
    const d = path.join(tmp, "migrate");
    proj(path.join(d, "src", "A"), "A", "");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    const db = openDb(ix);
    db.prepare("DELETE FROM meta WHERE key='schema_digest'").run(); // as written by an earlier version
    db.prepare("INSERT INTO orch_machine VALUES ('m1', 'VM1', 'T', 'D', ?)").run('{"Name":"VM1","LicenseKey":"LICENSE-PLACEHOLDER-CUT');
    db.prepare("INSERT INTO package (package_id, version, kind) VALUES (NULL, 'unknown', 'process')").run();
    db.prepare("INSERT INTO edge (package_id, version, kind, value, normalized) VALUES (NULL, 'unknown', 'reads_asset', 'x', 'x')").run();
    db.close();
    for (const fmt of ["jsonl", "cyclonedx"]) assert.equal(run(ix, "export", "--format", fmt).status, 0, fmt); // exports skip the bad row
    // the first command to open it, a reader here, upgrades it once, under the lock, and only then marks it current
    assert.equal(q(ix, "SELECT count(*) n FROM meta WHERE key='schema_digest'")[0].n, 1);
    assert.deepEqual(q(ix, "SELECT detail FROM orch_machine"), [{ detail: null }]); // the cut-short detail could not be checked: dropped
    assert.equal(q(ix, "SELECT count(*) n FROM edge WHERE package_id IS NULL")[0].n, 0);
    assert.equal(q(ix, "SELECT count(*) n FROM package WHERE package_id IS NULL")[0].n, 0);
  });

  test("queues: a stale queue list proves no shared queue; a process that writes and reads its own queue has no gap", () => {
    const d = path.join(tmp, "queues");
    fs.mkdirSync(d, { recursive: true });
    const pk = {};
    for (const [id, body] of [["W", `<ui:AddQueueItem QueueName="Orders" sap2010:WorkflowViewState.IdRef="A1"/>`], ["R", `<ui:GetQueueItem QueueName="Orders" sap2010:WorkflowViewState.IdRef="G1"/>`],
      ["Self", `<ui:AddQueueItem QueueName="Loop" sap2010:WorkflowViewState.IdRef="A1"/><ui:GetQueueItem QueueName="Loop" sap2010:WorkflowViewState.IdRef="G1"/>`]]) {
      pk[id] = path.join(d, `${id}.nupkg`);
      pkgFile(pk[id], id, body);
    }
    const qfail = path.join(d, "qfail");
    const { fake } = fakeUip(d, `
const pk = ${JSON.stringify(pk)};
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "East" }, { Key: "f2", Path: "West" }]);
else if (a.startsWith("or processes list")) ok([["k1", "W", "f1", "East"], ["k2", "R", "f2", "West"], ["k3", "Self", "f1", "East"]].map(([Key, Name, FolderKey, p]) =>
  ({ Key, Name, FolderKey, OrganizationUnitFullyQualifiedName: p, ProcessKey: Name, ProcessVersion: "1.0.0" })));
else if (a.startsWith("or queues list") && fs.existsSync(${JSON.stringify(qfail)})) fail("queues unavailable");
else if (a.startsWith("or queues list")) ok([{ Key: "q-shared", Name: "Orders" }]);
else if (a.startsWith("or packages download")) { fs.copyFileSync(pk[args[3].split(":")[0]], args[args.indexOf("-d") + 1]); ok({}); }
else ok([]);`);
    const ix = path.join(d, "ix");
    const go = () => {
      assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status, 0);
      assert.equal(run(ix, "extract").status, 0);
      assert.equal(run(ix, "review").status, 0);
      return [q(ix, "SELECT via FROM process_link").map((r) => r.via), q(ix, "SELECT rule, subject FROM finding WHERE rule LIKE 'AI-LNK-%' ORDER BY 1, 2").map((r) => `${r.rule} ${r.subject}`)];
    };
    assert.deepEqual(go(), [["queue"], []]); // one queue in both folders; Loop is written and read by Self
    fs.writeFileSync(qfail, "1");
    assert.deepEqual(go(), [[], []]); // the kept key no longer proves it is one queue, nor that there is a gap
    const report = fs.readFileSync(run(ix, "review").stdout.trim(), "utf8");
    assert.match(report, /\| AI-LNK-001 \|[^\n]*\| skipped: the queue list was incomplete/);
  });

  test("a stale library adds no systems; an interrupted source swap is recovered; folders keep one spelling", () => {
    const d = path.join(tmp, "misc");
    const drop = path.join(d, "drop");
    fs.mkdirSync(drop, { recursive: true });
    nupkg(path.join(drop, "P.nupkg"), "P", "1.0.0", { "project.json": JSON.stringify({ name: "P", main: "Main.xaml", dependencies: { Lib: "[1.0.0]" } }), "Main.xaml": act("") });
    const lib = path.join(drop, "Lib.nupkg");
    nupkg(lib, "Lib", "1.0.0", { "project.json": JSON.stringify({ name: "Lib", main: "Main.xaml", designOptions: { outputType: "Library" } }),
      "Main.xaml": act(`<ui:HttpClient EndPoint="https://lib-only.example.com/x" sap2010:WorkflowViewState.IdRef="H1"/>`) });
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    assert.ok(JSON.parse(run(ix, "landscape", "--format", "json").stdout).systems.some((x) => x.name === "lib-only.example.com"));
    const good = fs.readFileSync(lib);
    fs.writeFileSync(lib, "broken");
    run(ix, "extract", "--nupkg", drop);
    assert.ok(!JSON.parse(run(ix, "landscape", "--format", "json").stdout).systems.some((x) => x.name === "lib-only.example.com"));
    fs.writeFileSync(lib, good);
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    // a swap stopped between its two renames: the old copy is aside, nothing in place
    const src = path.join(ix, "src");
    const tree = fs.readdirSync(src).find((f) => f.startsWith("P@"));
    fs.renameSync(path.join(src, tree), path.join(src, `${tree}.old-99999`));
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    assert.ok(fs.existsSync(path.join(src, tree, "Main.xaml")));
    assert.deepEqual(fs.readdirSync(src).filter((f) => f.includes(".old-")), []);
    nupkg(path.join(drop, "P.nupkg"), "P", "1.0.0", { "project.json": JSON.stringify({ name: "P", main: "Main.xaml" }), "Main.xaml": act(""), "Docs/one.txt": "1", "docs/two.txt": "2" });
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    const kept = fs.readdirSync(path.join(src, tree)).filter((f) => f.toLowerCase() === "docs");
    assert.deepEqual(kept, ["Docs"]);
    assert.deepEqual(fs.readdirSync(path.join(src, tree, "Docs")), ["one.txt"]);
  });

  test("export refuses an input of the index; a database that is not an index is refused; tenant ids and hosts are kept apart", () => {
    const d = path.join(tmp, "inputs");
    proj(path.join(d, "src", "A"), "A", "");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    const pj = path.join(d, "src", "A", "project.json");
    const before = fs.readFileSync(pj, "utf8");
    const r = run(ix, "export", "--out", pj);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /is an input of this index|not an export written by automation-index/);
    assert.equal(fs.readFileSync(pj, "utf8"), before);
    const other = path.join(d, "other");
    fs.mkdirSync(other);
    const foreign = new DatabaseSync(path.join(other, "index.db"));
    foreign.exec("CREATE TABLE customers (id INTEGER)");
    foreign.close();
    const f = run(other, "status");
    assert.equal(f.status, 1);
    assert.match(f.stderr, /not an automation-index index/);
    const state = path.join(d, "login.json");
    fs.writeFileSync(state, JSON.stringify({ Status: "Logged in", Organization: "Org", Tenant: "T", OrganizationId: "o", TenantId: "t1", BaseUrl: "https://cloud.example.com" }));
    const { fake } = fakeUip(path.join(d, "u"), `if (a.startsWith("login status")) ok(JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"))); else ok([]);`);
    const ix2 = path.join(d, "ix2");
    const crawl = () => run(ix2, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status;
    assert.equal(crawl(), 0);
    fs.writeFileSync(state, JSON.stringify({ Status: "Logged in", Organization: "Org", Tenant: "T" })); // the same names, no ids
    assert.equal(crawl(), 1);
    fs.writeFileSync(state, JSON.stringify({ Status: "Logged in", Organization: "Org", Tenant: "T", OrganizationId: "o", TenantId: "t1", BaseUrl: "https://suite.example.org" }));
    assert.equal(crawl(), 1); // same ids on another host
  });

  test("a rescan with nothing left updates the closure; a project turned into an agent loses its old facts and copy", () => {
    const d = path.join(tmp, "rescan");
    proj(path.join(d, "repo", "P"), "P", `<ui:GetRobotAsset AssetName="OLD_FACT" sap2010:WorkflowViewState.IdRef="G1"/>`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "repo")).status, 0);
    fs.rmSync(path.join(d, "repo", "P", "project.json"));
    fs.writeFileSync(path.join(d, "repo", "P", "agent.json"), "{}");
    assert.equal(run(ix, "extract", "--source", path.join(d, "repo")).status, 0);
    assert.equal(q(ix, "SELECT count(*) n FROM edge WHERE normalized='old_fact'")[0].n, 0);
    assert.deepEqual(q(ix, "SELECT kind FROM package WHERE package_id='P'"), [{ kind: "other" }]);
    assert.ok(!fs.readdirSync(path.join(ix, "src")).some((f) => f.startsWith("P@")));
    fs.rmSync(path.join(d, "repo", "P"), { recursive: true });
    assert.equal(run(ix, "extract", "--source", path.join(d, "repo")).status, 1); // nothing to extract
    assert.deepEqual(q(ix, "SELECT * FROM package"), []);
    assert.deepEqual(q(ix, "SELECT * FROM dep_closure"), []);
  });
});

describe("full review, fourth pass", () => {
  let tmp;
  const act = (body) => `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1">${body}</Sequence></Activity>`;
  const proj = (dir, name, body, pj = {}) => {
    write(path.join(dir, "project.json"), JSON.stringify({ name, main: "Main.xaml", targetFramework: "Portable", ...pj }));
    write(path.join(dir, "Main.xaml"), act(body));
  };
  const fakeUip = (dir, script) => {
    fs.mkdirSync(dir, { recursive: true });
    const fake = path.join(dir, "fake-uip.mjs");
    const log = path.join(dir, "calls.log");
    fs.writeFileSync(fake, `import fs from "node:fs";
const args = process.argv.slice(2).filter((x, i, all) => x !== "--output" && all[i - 1] !== "--output");
const a = args.join(" ");
fs.appendFileSync(${JSON.stringify(log)}, a + "\\n");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
const fail = (Message) => console.log(JSON.stringify({ Result: "Failure", Message }));
${script}`);
    return { fake, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []) };
  };
  const q = (ix, sql, ...p) => {
    const db = openDb(ix);
    try { return db.prepare(sql).all(...p).map((r) => ({ ...r })); } finally { db.close(); }
  };
  const pkgFile = (file, id, body, deps = {}, pj = {}) =>
    nupkg(file, id, "1.0.0", { "project.json": JSON.stringify({ name: id, main: "Main.xaml", dependencies: deps, ...pj }), "Main.xaml": act(body) });
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass4-"));
  });

  test("ownership: another tool's database, a folder with its own src/, an export named ..x inside a project", () => {
    const d = path.join(tmp, "own");
    const other = path.join(d, "other");
    fs.mkdirSync(other, { recursive: true });
    const foreign = new DatabaseSync(path.join(other, "index.db"));
    foreign.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('tool_version', 'another-tool'); CREATE TABLE bookmarks (url TEXT)");
    foreign.close();
    const r = run(other, "status");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not an automation-index index/);
    const chk = new DatabaseSync(path.join(other, "index.db"));
    assert.equal(chk.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get().n, 2); // unchanged
    chk.close();
    const mine = path.join(d, "mine");
    write(path.join(mine, "src", "my-notes.txt"), "mine");
    proj(path.join(d, "repo", "A"), "A", "");
    assert.equal(run(mine, "extract", "--source", path.join(d, "repo")).status, 1); // not empty: it has its own src/
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "repo")).status, 0);
    const e = run(ix, "export", "--out", path.join(d, "repo", "A", "..notes.txt"));
    assert.equal(e.status, 1);
    assert.match(e.stderr, /is an input of this index|not an export written by automation-index/);
  });

  test("a source copy that does not match the index is rebuilt; only exact leftover names are recovered", () => {
    const d = path.join(tmp, "tree");
    const drop = path.join(d, "drop");
    fs.mkdirSync(drop, { recursive: true });
    pkgFile(path.join(drop, "P.nupkg"), "P", `<ui:LogMessage sap2010:WorkflowViewState.IdRef="L1"/>`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    const src = path.join(ix, "src");
    const tree = fs.readdirSync(src).find((f) => f.startsWith("P@"));
    // as after a read whose database changes were rolled back: another revision's copy, with its own marker
    fs.writeFileSync(path.join(src, tree, "Main.xaml"), "OTHER REVISION");
    const mark = path.join(ix, "marks", tree);
    fs.writeFileSync(mark, JSON.stringify({ ...JSON.parse(fs.readFileSync(mark, "utf8")), digest: "another-digest" }));
    write(path.join(src, `${tree}.old-notes`, "n.txt"), "mine");
    write(path.join(src, `${tree}.partial-drafts`, "n.txt"), "mine");
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0); // no --force
    assert.notEqual(fs.readFileSync(path.join(src, tree, "Main.xaml"), "utf8"), "OTHER REVISION");
    assert.ok(fs.existsSync(path.join(src, `${tree}.old-notes`, "n.txt")) && fs.existsSync(path.join(src, `${tree}.partial-drafts`, "n.txt")));
  });

  test("cards: a folder at the manifest's name is refused and kept; card runtime values cannot add headings", () => {
    const d = path.join(tmp, "cards");
    fs.mkdirSync(d, { recursive: true });
    const { fake } = fakeUip(d, `
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "Shared" }]);
else if (a.startsWith("or processes list")) ok([{ Key: "k1", Name: "P", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "Shared", ProcessKey: "P", ProcessVersion: "1" }]);
else if (a.startsWith("or jobs list")) ok([{ Key: "j1", State: "Successful", StartTime: "yesterday\\n## FORGED", Release: { Key: "k1" } }]);
else ok([]);`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries").status, 0);
    assert.equal(run(ix, "cards").status, 0);
    const card = fs.readFileSync(path.join(ix, "cards", fs.readdirSync(path.join(ix, "cards")).find((f) => f.endsWith(".md"))), "utf8");
    assert.doesNotMatch(card, /^## FORGED/m);
    const man = path.join(ix, "cards", ".cards-written");
    fs.rmSync(man);
    write(path.join(man, "notes.txt"), "mine");
    assert.equal(run(ix, "cards").status, 1);
    assert.equal(fs.readFileSync(path.join(man, "notes.txt"), "utf8"), "mine");
  });

  test("feeds: a folder whose feed changes is downloaded again; every folder is a route to a feed; a failed re-download leaves no old copy", () => {
    const d = path.join(tmp, "feeds");
    fs.mkdirSync(d, { recursive: true });
    const X = path.join(d, "x.nupkg"), Y = path.join(d, "y.nupkg");
    pkgFile(X, "P", `<ui:GetRobotAsset AssetName="FROM_X" sap2010:WorkflowViewState.IdRef="G1"/>`);
    pkgFile(Y, "P", `<ui:GetRobotAsset AssetName="FROM_Y" sap2010:WorkflowViewState.IdRef="G1"/>`);
    const state = path.join(d, "state.json");
    const set = (x) => fs.writeFileSync(state, JSON.stringify(x));
    const { fake, calls } = fakeUip(d, `
const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
const file = { "feed-x": ${JSON.stringify(X)}, "feed-y": ${JSON.stringify(Y)} };
const dl = (feed) => { if (!file[feed] || st.down.includes(feed)) return fail("feed unavailable"); fs.copyFileSync(file[feed], args[args.indexOf("-d") + 1]); ok({ FeedId: feed }); };
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "East" }, { Key: "f2", Path: "West" }]);
else if (a.startsWith("or processes list")) ok(st.procs);
else if (a.startsWith("or packages list")) ok([{ Key: "any", FeedId: st.folderFeed[args[args.indexOf("--folder-key") + 1]] }]);
else if (a.startsWith("or packages download") && a.includes("--feed-id")) { if (st.directDown) fail("direct route unavailable"); else dl(args[args.indexOf("--feed-id") + 1]); }
else if (a.startsWith("or packages download") && a.includes("--folder-key")) dl(st.route[args[args.indexOf("--folder-key") + 1]]);
else ok([]);`);
    const proc = (Key, f, p, FeedId) => ({ Key, Name: "P", FolderKey: f, OrganizationUnitFullyQualifiedName: p, ProcessKey: "P", ProcessVersion: "1.0.0", FeedId });
    const ix = path.join(d, "ix");
    const crawl = () => assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status, 0);
    const assets = () => {
      run(ix, "extract");
      return q(ix, "SELECT DISTINCT normalized FROM edge WHERE package_id='P' AND kind='reads_asset'").map((r) => r.normalized);
    };
    const cov = (stage) => q(ix, "SELECT status FROM coverage WHERE package_id='P' AND stage=?", stage)[0]?.status;
    set({ procs: [proc("k1", "f1", "East", null)], folderFeed: { f1: "feed-x" }, route: { f1: "feed-x" }, down: [] });
    crawl();
    assert.deepEqual(assets(), ["from_x"]);
    set({ procs: [proc("k1", "f1", "East", null)], folderFeed: { f1: "feed-y" }, route: { f1: "feed-y" }, down: [] }); // the folder now uses Y
    crawl();
    assert.deepEqual(assets(), ["from_y"]);
    // two deployments on feed X; the direct route is down, East's folder resolves elsewhere, West's gives X
    set({ procs: [proc("k1", "f1", "East", "feed-x"), proc("k2", "f2", "West", "feed-x")], folderFeed: {}, route: { f1: "feed-y", f2: "feed-x" }, down: [], directDown: true });
    crawl();
    assert.equal(cov("download"), "ok");
    assert.deepEqual(assets(), ["from_x"]);
    set({ procs: [proc("k1", "f1", "East", "feed-y")], folderFeed: {}, route: {}, down: ["feed-y"], directDown: false }); // moved to Y, which fails
    crawl();
    assert.equal(cov("download"), "download_failed");
    assert.ok(!fs.readdirSync(path.join(ix, "packages")).some((f) => f.startsWith("pkg__P@")), "X's copy is not kept for Y");
    assert.equal(cov("extract"), "stale");
    assert.ok(calls().some((c) => c.startsWith("or packages list --folder-key f1")));
  });

  test("tenants: a changed tenant id without an organization id, or a host that disappears, is refused", () => {
    const d = path.join(tmp, "tenant");
    const state = path.join(d, "login.json");
    const { fake } = fakeUip(d, `if (a.startsWith("login status")) ok(JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"))); else ok([]);`);
    const login = (x) => fs.writeFileSync(state, JSON.stringify({ Status: "Logged in", Organization: "Org", Tenant: "T", ...x }));
    const ix = path.join(d, "ix");
    const crawl = () => run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status;
    login({ TenantId: "t-a", BaseUrl: "https://cloud.example.com" });
    assert.equal(crawl(), 0);
    login({ TenantId: "t-b", BaseUrl: "https://cloud.example.com" });
    assert.equal(crawl(), 1);
    login({ TenantId: "t-a" }); // the same tenant id, no host reported
    assert.equal(crawl(), 1);
  });

  test("landscape: no systems through a stale root or a stale library on the path; the estate diff counts every version's deployments", () => {
    const d = path.join(tmp, "paths");
    const drop = path.join(d, "drop");
    fs.mkdirSync(drop, { recursive: true });
    const lib = { designOptions: { outputType: "Library" } };
    pkgFile(path.join(drop, "P.nupkg"), "P", "", { Mid: "[1.0.0]" });
    const mid = path.join(drop, "Mid.nupkg");
    pkgFile(mid, "Mid", "", { Leaf: "[1.0.0]" }, lib);
    pkgFile(path.join(drop, "Leaf.nupkg"), "Leaf", `<ui:HttpClient EndPoint="https://leaf.example.com/x" sap2010:WorkflowViewState.IdRef="H1"/>`, {}, lib);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    const sys = () => JSON.parse(run(ix, "landscape", "--format", "json").stdout).systems.map((x) => x.name);
    assert.ok(sys().includes("leaf.example.com"));
    fs.writeFileSync(mid, "broken"); // the middle library is now stale
    run(ix, "extract", "--nupkg", drop);
    assert.ok(!sys().includes("leaf.example.com"));
    // estate diff: the baseline had 0.9.0 deployed in East and 1.0.0 in West; now only 1.0.0 in West is deployed.
    // 1.0.0 stands for the package on both sides, but East's deployment went away and must show.
    const w = openDb(ix);
    w.prepare("INSERT INTO process VALUES ('K2','P','f2','West','P','1.0.0','Process',NULL,NULL,1,0,NULL,'[]',NULL,NULL)").run();
    w.close();
    const base = path.join(d, "base.jsonl");
    assert.equal(run(ix, "export", "--out", base).status, 0);
    const lines = fs.readFileSync(base, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const p1 = lines.find((f) => f.package_id === "P");
    assert.equal(p1.processes.length, 1);
    lines.push({ ...p1, version: "0.9.0", processes: [{ key: "k-old", name: "P", folder: "East" }] });
    fs.writeFileSync(base, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const r = JSON.parse(run(ix, "diff", "--baseline", base, "--format", "json").stdout);
    const changed = r.changed.find((c) => c.package_id === "P");
    assert.ok(changed && changed.fields.some((f) => f.field === "deployments" && f.removed.some((x) => /k-old/.test(x))), JSON.stringify(r.changed));
  });

  test("an upgrade removes a summary and a package finding left without a package id; a half-initialised index of this tool is still its own", () => {
    const d = path.join(tmp, "upgrade");
    proj(path.join(d, "src", "A"), "A", "");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    const db = openDb(ix);
    db.prepare("DELETE FROM meta WHERE key='schema_digest'").run();
    db.prepare("INSERT INTO ai_summary (package_id, version, model, text) VALUES (NULL, '1', 'm', 't')").run();
    db.prepare("INSERT INTO finding (rule, severity, package_id, version, subject) VALUES ('AI-SEC-001', 'Critical', NULL, '1', 'x')").run();
    db.prepare("INSERT INTO finding (rule, severity, package_id, version, subject) VALUES ('AI-RES-004', 'Info', NULL, NULL, 'estate-wide')").run();
    db.close();
    assert.equal(run(ix, "status").status, 0);
    assert.deepEqual(q(ix, "SELECT count(*) n FROM ai_summary WHERE package_id IS NULL"), [{ n: 0 }]);
    assert.deepEqual(q(ix, "SELECT subject FROM finding WHERE package_id IS NULL"), [{ subject: "estate-wide" }]);
    // a first run that stopped while setting up: the schema goes in one transaction, so it leaves an empty database
    const half = path.join(d, "half");
    fs.mkdirSync(half);
    new DatabaseSync(path.join(half, "index.db")).close();
    assert.equal(run(half, "extract", "--source", path.join(d, "src")).status, 0);
  });
});

describe("full review, fifth pass", () => {
  let tmp;
  const act = (body) => `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1">${body}</Sequence></Activity>`;
  const proj = (dir, name, body, pj = {}, files = {}) => {
    write(path.join(dir, "project.json"), JSON.stringify({ name, main: "Main.xaml", targetFramework: "Portable", ...pj }));
    write(path.join(dir, "Main.xaml"), act(body));
    for (const [f, t] of Object.entries(files)) write(path.join(dir, f), t);
  };
  const fakeUip = (dir, script) => {
    fs.mkdirSync(dir, { recursive: true });
    const fake = path.join(dir, "fake-uip.mjs");
    const log = path.join(dir, "calls.log");
    fs.writeFileSync(fake, `import fs from "node:fs";
const args = process.argv.slice(2).filter((x, i, all) => x !== "--output" && all[i - 1] !== "--output");
const a = args.join(" ");
fs.appendFileSync(${JSON.stringify(log)}, a + "\\n");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
const fail = (Message) => console.log(JSON.stringify({ Result: "Failure", Message }));
${script}`);
    return { fake, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []) };
  };
  const q = (ix, sql, ...p) => {
    const db = openDb(ix);
    try { return db.prepare(sql).all(...p).map((r) => ({ ...r })); } finally { db.close(); }
  };
  const pkgFile = (file, id, body, deps = {}, pj = {}) =>
    nupkg(file, id, "1.0.0", { "project.json": JSON.stringify({ name: id, main: "Main.xaml", dependencies: deps, ...pj }), "Main.xaml": act(body) });
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass5-"));
  });

  test("lock: a folder named index.lock.info is kept; an earlier version's JSON lock of an ended process is replaced", () => {
    const d = path.join(tmp, "lock");
    proj(path.join(d, "src", "A"), "A", "");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    fs.rmSync(path.join(ix, "index.lock.info"));
    write(path.join(ix, "index.lock.info", "notes.txt"), "mine");
    assert.equal(run(ix, "review").status, 0);
    assert.equal(fs.readFileSync(path.join(ix, "index.lock.info", "notes.txt"), "utf8"), "mine");
    fs.writeFileSync(path.join(ix, "index.lock"), JSON.stringify({ pid: 2 ** 22 + 4321, cmd: "crawl", since: "SINCE" }));
    assert.equal(run(ix, "review").status, 0);
  });

  test("an old index is upgraded before query reads it; a database holding only another tool's meta is refused; inputs are stored by full path", () => {
    const d = path.join(tmp, "q");
    proj(path.join(d, "src", "A"), "A", "");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    const db = openDb(ix);
    db.prepare("UPDATE meta SET value='an-earlier-revision' WHERE key='schema_digest'").run();
    db.prepare("INSERT INTO orch_machine VALUES ('m1', 'VM1', 'T', 'D', ?)").run(JSON.stringify({ Name: "VM1", LicenseKey: "LICENSE-PLACEHOLDER-Q" }));
    db.close();
    const r = run(ix, "query", "SELECT detail FROM orch_machine", "--format", "json");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes("LICENSE-PLACEHOLDER-Q"), r.stdout);
    const other = path.join(d, "other");
    fs.mkdirSync(other);
    const f = new DatabaseSync(path.join(other, "index.db"));
    f.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('tool_version', 'other-tool')");
    f.close();
    assert.equal(run(other, "status").status, 1);
    const drop = path.join(d, "drop");
    fs.mkdirSync(drop);
    pkgFile(path.join(drop, "N.nupkg"), "N", "");
    const ix2 = path.join(d, "ix2");
    const rel = spawnSync(process.execPath, [SCRIPT, "--index-dir", ix2, "extract", "--nupkg", "N.nupkg"], { cwd: drop, encoding: "utf8", timeout: 120 * 1000 });
    assert.equal(rel.status, 0, rel.stderr);
    assert.ok(path.isAbsolute(q(ix2, "SELECT file_path FROM package WHERE package_id='N'")[0].file_path)); // not "N.nupkg"
    const w2 = openDb(ix2);
    w2.prepare("UPDATE package SET file_path='N.nupkg' WHERE package_id='N'").run(); // as an earlier version stored it
    w2.close();
    assert.equal(run(ix2, "extract", "--nupkg", path.join(drop, "N.nupkg")).status, 0); // unchanged: a cache hit
    assert.ok(path.isAbsolute(q(ix2, "SELECT file_path FROM package WHERE package_id='N'")[0].file_path));
    const e = run(ix2, "export", "--out", path.join(drop, "N.nupkg"));
    assert.equal(e.status, 1);
  });

  test("source copies: a project file named like the old marker is copied as is; a file removed from a copy is put back", () => {
    const d = path.join(tmp, "copy");
    proj(path.join(d, "src", "A"), "A", "", {}, { ".automation-index-digest": "project content" });
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    const tree = path.join(ix, "src", fs.readdirSync(path.join(ix, "src"))[0]);
    assert.equal(fs.readFileSync(path.join(tree, ".automation-index-digest"), "utf8"), "project content");
    fs.rmSync(path.join(tree, "Main.xaml"));
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0); // no --force
    assert.ok(fs.existsSync(path.join(tree, "Main.xaml")));
  });

  test("feeds: a folder whose feed cannot be resolved is downloaded every crawl; a failed download marks old facts stale even with no copy left", () => {
    const d = path.join(tmp, "feeds");
    fs.mkdirSync(d, { recursive: true });
    const X = path.join(d, "x.nupkg"), Y = path.join(d, "y.nupkg");
    pkgFile(X, "P", `<ui:GetRobotAsset AssetName="FROM_X" sap2010:WorkflowViewState.IdRef="G1"/>`);
    pkgFile(Y, "P", `<ui:GetRobotAsset AssetName="FROM_Y" sap2010:WorkflowViewState.IdRef="G1"/>`);
    const state = path.join(d, "state.json");
    const set = (x) => fs.writeFileSync(state, JSON.stringify(x));
    const { fake } = fakeUip(d, `
const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "East" }]);
else if (a.startsWith("or processes list")) ok([{ Key: "k1", Name: "P", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "East", ProcessKey: "P", ProcessVersion: "1.0.0" }]);
else if (a.startsWith("or packages list")) fail("unknown option '--folder-key'"); // uip 1.206
else if (a.startsWith("or packages download") && st.feed === "none") fail("unavailable");
else if (a.startsWith("or packages download")) { fs.copyFileSync(st.feed === "y" ? ${JSON.stringify(Y)} : ${JSON.stringify(X)}, args[args.indexOf("-d") + 1]); ok({ FeedId: st.feed }); }
else ok([]);`);
    const ix = path.join(d, "ix");
    const crawl = () => assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status, 0);
    const assets = () => {
      run(ix, "extract");
      return q(ix, "SELECT DISTINCT normalized FROM edge WHERE package_id='P' AND kind='reads_asset'").map((r) => r.normalized);
    };
    set({ feed: "x" });
    crawl();
    assert.deepEqual(assets(), ["from_x"]);
    set({ feed: "y" }); // the folder's feed changed, and the CLI cannot say so
    crawl();
    assert.deepEqual(assets(), ["from_y"]);
    fs.rmSync(path.join(ix, "packages"), { recursive: true });
    set({ feed: "none" });
    crawl();
    assert.equal(q(ix, "SELECT status FROM coverage WHERE package_id='P' AND stage='extract'")[0].status, "stale");
  });

  test("landscape keeps a system reached through a current path; the estate diff shows a deployment that moved version", () => {
    const d = path.join(tmp, "land");
    const drop = path.join(d, "drop");
    fs.mkdirSync(drop, { recursive: true });
    const lib = { designOptions: { outputType: "Library" } };
    pkgFile(path.join(drop, "P.nupkg"), "P", "", { Old: "[1.0.0]", Fresh: "[1.0.0]" });
    const old = path.join(drop, "Old.nupkg");
    pkgFile(old, "Old", "", { Leaf: "[1.0.0]" }, lib);
    pkgFile(path.join(drop, "Fresh.nupkg"), "Fresh", "", { Leaf: "[1.0.0]" }, lib);
    pkgFile(path.join(drop, "Leaf.nupkg"), "Leaf", `<ui:HttpClient EndPoint="https://leaf.example.com/x" sap2010:WorkflowViewState.IdRef="H1"/>`, {}, lib);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--nupkg", drop).status, 0);
    fs.writeFileSync(old, "broken");
    run(ix, "extract", "--nupkg", drop);
    assert.ok(JSON.parse(run(ix, "landscape", "--format", "json").stdout).systems.some((x) => x.name === "leaf.example.com"));
    // A on 1.0.0 and B on 2.0.0 in the baseline; now A is on 2.0.0 too
    const w = openDb(ix);
    w.prepare("INSERT INTO process VALUES ('A','A','f1','East','P','1.0.0','Process',NULL,NULL,1,0,NULL,'[]',NULL,NULL)").run();
    w.close();
    const base = path.join(d, "base.jsonl");
    assert.equal(run(ix, "export", "--out", base).status, 0);
    const lines = fs.readFileSync(base, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const p = lines.find((f) => f.package_id === "P");
    lines.push({ ...p, version: "0.9.0", processes: [{ key: "A", name: "A", folder: "East" }] });
    p.processes = [{ key: "B", name: "B", folder: "West" }];
    fs.writeFileSync(base, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const r = JSON.parse(run(ix, "diff", "--baseline", base, "--format", "json").stdout);
    const dep = (r.changed.find((c) => c.package_id === "P") || { fields: [] }).fields.find((f) => f.field === "deployments");
    assert.ok(dep && dep.removed.some((x) => /^A .* at 0\.9\.0$/.test(x)) && dep.added.some((x) => /^A .* at 1\.0\.0$/.test(x)), JSON.stringify(r.changed));
  });

  test("tenants: an organization id reported for the first time is accepted; a different organization id is refused", () => {
    const d = path.join(tmp, "tenant");
    const state = path.join(d, "login.json");
    const { fake } = fakeUip(d, `if (a.startsWith("login status")) ok(JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"))); else ok([]);`);
    const login = (x) => fs.writeFileSync(state, JSON.stringify({ Status: "Logged in", Organization: "Org", Tenant: "T", BaseUrl: "https://cloud.example.com", ...x }));
    const ix = path.join(d, "ix");
    const crawl = () => run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status;
    login({ TenantId: "t-a" });
    assert.equal(crawl(), 0);
    login({ TenantId: "t-a", OrganizationId: "o-1" });
    assert.equal(crawl(), 0);
    login({ TenantId: "t-a", OrganizationId: "o-2" });
    assert.equal(crawl(), 1);
  });
});

describe("full review, sixth pass", () => {
  let tmp;
  const act = (body) => `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1">${body}</Sequence></Activity>`;
  const proj = (dir, name, body) => {
    write(path.join(dir, "project.json"), JSON.stringify({ name, main: "Main.xaml", targetFramework: "Portable" }));
    write(path.join(dir, "Main.xaml"), act(body));
  };
  const q = (ix, sql) => {
    const db = openDb(ix);
    try { return db.prepare(sql).all().map((r) => ({ ...r })); } finally { db.close(); }
  };
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass6-"));
  });

  test("tenant names still count while only the organization id is known", () => {
    const d = path.join(tmp, "tenant");
    fs.mkdirSync(d, { recursive: true });
    const state = path.join(d, "login.json");
    const fake = path.join(d, "fake-uip.mjs");
    fs.writeFileSync(fake, `import fs from "node:fs";
const a = process.argv.slice(2).filter((x, i, all) => x !== "--output" && all[i - 1] !== "--output").join(" ");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
if (a.startsWith("login status")) ok(JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"))); else ok([]);`);
    const login = (Tenant) => fs.writeFileSync(state, JSON.stringify({ Status: "Logged in", Organization: "Org", Tenant, OrganizationId: "o-1", BaseUrl: "https://cloud.example.com" }));
    const ix = path.join(d, "ix");
    login("First");
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status, 0);
    login("Second");
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status, 1);
  });

  test("marks: a folder at a mark's name is refused and kept; an edited copy is rebuilt; export cannot write into marks/ or over a package", () => {
    const d = path.join(tmp, "marks");
    proj(path.join(d, "src", "A"), "A", `<ui:LogMessage DisplayName="one" sap2010:WorkflowViewState.IdRef="L1"/>`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    const tree = fs.readdirSync(path.join(ix, "src"))[0];
    const main = path.join(ix, "src", tree, "Main.xaml");
    const before = fs.readFileSync(main, "utf8");
    const st = fs.statSync(main);
    fs.writeFileSync(main, before.replace('"one"', '"two"')); // same length, other content
    fs.utimesSync(main, st.atime, st.mtime); // and the same modification time, as a careful restore would leave it
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    assert.equal(fs.readFileSync(main, "utf8"), before);
    assert.equal(run(ix, "export", "--out", path.join(ix, "marks", tree)).status, 1);
    const pk = path.join(d, "other.nupkg");
    fs.writeFileSync(pk, "a package someone keeps");
    assert.equal(run(ix, "export", "--out", pk).status, 1);
    assert.equal(fs.readFileSync(pk, "utf8"), "a package someone keeps");
    fs.rmSync(path.join(ix, "marks", tree));
    write(path.join(ix, "marks", tree, "notes.txt"), "mine");
    run(ix, "extract", "--source", path.join(d, "src")); // that package fails, and says why
    assert.equal(fs.readFileSync(path.join(ix, "marks", tree, "notes.txt"), "utf8"), "mine");
    assert.match(q(ix, "SELECT detail FROM coverage WHERE status='parse_error'").map((r) => r.detail).join(" "), /is not a file this tool wrote/);
    assert.deepEqual(fs.readdirSync(path.join(ix, "src")).filter((f) => f.includes(".partial-")), []); // refused before anything was staged
  });

  test("a refused query changes nothing on an old index; a meta-only database with a version number is still not an index", () => {
    const d = path.join(tmp, "q");
    proj(path.join(d, "src", "A"), "A", "");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    const db = openDb(ix);
    db.prepare("UPDATE meta SET value='an-earlier-revision' WHERE key='schema_digest'").run();
    db.close();
    assert.equal(run(ix, "query", "DELETE FROM package").status, 1);
    const w = run(ix, "query", "WITH t AS (SELECT 1) DELETE FROM package");
    assert.equal(w.status, 1);
    assert.match(w.stderr, /writes to the index/);
    assert.deepEqual(q(ix, "SELECT value FROM meta WHERE key='schema_digest'"), [{ value: "an-earlier-revision" }]);
    assert.equal(run(ix, "query", "WITH t AS (SELECT 1) SELECT * FROM t").status, 0); // a read-only WITH still runs
    // a database with tables named like ours, but not ours
    const lookalike = path.join(d, "lookalike");
    fs.mkdirSync(lookalike);
    const lk = new DatabaseSync(path.join(lookalike, "index.db"));
    lk.exec("CREATE TABLE package (id INTEGER); CREATE TABLE edge (id INTEGER); CREATE TABLE coverage (id INTEGER)");
    lk.close();
    assert.equal(run(lookalike, "extract", "--source", path.join(d, "src")).status, 1);
    const lk2 = new DatabaseSync(path.join(lookalike, "index.db"));
    assert.equal(lk2.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get().n, 3); // unchanged
    lk2.close();
    // export: an existing file of another kind, or one inside a project folder, is never replaced
    const zipIn = path.join(d, "P.zip");
    fs.writeFileSync(zipIn, "an archive someone keeps");
    assert.equal(run(ix, "export", "--out", zipIn).status, 1);
    const cfg = path.join(d, "not-indexed", "B", "Data", "Settings.json"); // a project this index never read
    write(path.join(d, "not-indexed", "B", "project.json"), "{}");
    write(cfg, "{}");
    assert.equal(run(ix, "export", "--out", cfg).status, 1);
    assert.equal(fs.readFileSync(cfg, "utf8"), "{}");
    const other = path.join(d, "other");
    fs.mkdirSync(other);
    const f = new DatabaseSync(path.join(other, "index.db"));
    f.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('tool_version', '3.2.1')");
    f.close();
    assert.equal(run(other, "status").status, 1);
    const chk = new DatabaseSync(path.join(other, "index.db"));
    assert.deepEqual({ ...chk.prepare("SELECT value FROM meta WHERE key='tool_version'").get() }, { value: "3.2.1" });
    chk.close();
  });
});

describe("full review, seventh pass", () => {
  test("a cache hit from another file keeps the package's recorded input", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass7-"));
    const a = path.join(tmp, "a"), b = path.join(tmp, "b");
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    const act = `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1"/></Activity>`;
    nupkg(path.join(a, "P.nupkg"), "P", "1.0.0", { "project.json": JSON.stringify({ name: "P", main: "Main.xaml" }), "Main.xaml": act });
    fs.copyFileSync(path.join(a, "P.nupkg"), path.join(b, "P.nupkg"));
    const ix = path.join(tmp, "ix");
    assert.equal(run(ix, "extract", "--nupkg", a).status, 0);
    assert.equal(run(ix, "extract", "--nupkg", b).status, 0); // the same bytes from elsewhere
    const db = openDb(ix);
    const row = { ...db.prepare("SELECT file_path FROM package WHERE package_id='P'").get() };
    db.close();
    assert.equal(fs.realpathSync.native(path.dirname(row.file_path)), fs.realpathSync.native(a));
  });
});

describe("full review, eighth pass", () => {
  let tmp;
  const act = `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1"/></Activity>`;
  const proj = (dir, name) => {
    write(path.join(dir, "project.json"), JSON.stringify({ name, main: "Main.xaml", targetFramework: "Portable" }));
    write(path.join(dir, "Main.xaml"), act);
  };
  const count = (file, sql) => {
    const db = new DatabaseSync(file);
    try { return db.prepare(sql).get().n; } finally { db.close(); }
  };
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass8-"));
  });

  test("a database holding only someone's view is refused; a reader sets up an empty database only under the lock", () => {
    const v = path.join(tmp, "view");
    fs.mkdirSync(v);
    const f = new DatabaseSync(path.join(v, "index.db"));
    f.exec("CREATE VIEW v_process_edge AS SELECT 'theirs' AS sample");
    f.close();
    assert.equal(run(v, "status").status, 1);
    assert.equal(count(path.join(v, "index.db"), "SELECT count(*) n FROM sqlite_master"), 1);
    const e = path.join(tmp, "empty");
    fs.mkdirSync(e);
    new DatabaseSync(path.join(e, "index.db")).close();
    const holder = new DatabaseSync(path.join(e, "index.lock"));
    holder.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS held (pid INTEGER); INSERT INTO held VALUES (1)");
    try {
      assert.equal(run(e, "status").status, 1); // the lock is held: nothing is set up
      assert.equal(count(path.join(e, "index.db"), "SELECT count(*) n FROM sqlite_master"), 0);
    } finally {
      holder.close();
    }
    assert.equal(run(e, "status").status, 0);
  });

  test("query: a statement that does not compile stops before an upgrade", () => {
    const d = path.join(tmp, "q");
    proj(path.join(d, "src", "A"), "A");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    const db = openDb(ix);
    db.prepare("UPDATE meta SET value='an-earlier-revision' WHERE key='schema_digest'").run();
    db.close();
    const r = run(ix, "query", "SELECT no_such_column FROM package");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /does not compile against this index/);
    assert.equal(count(path.join(ix, "index.db"), "SELECT count(*) n FROM meta WHERE key='schema_digest' AND value='an-earlier-revision'"), 1);
  });

  test("export: a project manifest in any case, and an input an earlier version recorded by name only, are never written over", () => {
    const d = path.join(tmp, "exp");
    proj(path.join(d, "src", "A"), "A");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    const other = path.join(d, "unindexed", "B");
    write(path.join(other, "PROJECT.JSON"), "{}");
    write(path.join(other, "Data", "Settings.json"), "{}");
    assert.equal(run(ix, "export", "--out", path.join(other, "Data", "Settings.json")).status, 1);
    const legacy = path.join(d, "elsewhere", "P.json");
    write(legacy, "a supplied archive with an odd name");
    const db = openDb(ix);
    db.prepare("INSERT INTO package (package_id, version, kind, origin, file_path) VALUES ('Old', '1', 'process', 'supplied', 'P.json')").run();
    db.close();
    assert.equal(run(ix, "export", "--out", legacy).status, 1);
    assert.equal(fs.readFileSync(legacy, "utf8"), "a supplied archive with an odd name");
  });

  test("a copy with an extra file is rebuilt", () => {
    const d = path.join(tmp, "extra");
    proj(path.join(d, "src", "A"), "A");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    const tree = path.join(ix, "src", fs.readdirSync(path.join(ix, "src"))[0]);
    fs.writeFileSync(path.join(tree, "unrelated.bin"), Buffer.alloc(1024));
    assert.equal(run(ix, "extract", "--source", path.join(d, "src")).status, 0);
    assert.ok(!fs.existsSync(path.join(tree, "unrelated.bin")));
  });
});

describe("full review, ninth pass", () => {
  test("export replaces only its own earlier exports; sqlitecache is not SQLite's; EXPLAIN queries run", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass9-"));
    const act = `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1"/></Activity>`;
    write(path.join(tmp, "src", "A", "project.json"), JSON.stringify({ name: "A", main: "Main.xaml" }));
    write(path.join(tmp, "src", "A", "Main.xaml"), act);
    const ix = path.join(tmp, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    // its own earlier exports, in every format, are replaced
    for (const [fmt, name] of [["jsonl", "f.jsonl"], ["sarif", "r.sarif"], ["cyclonedx", "bom.json"]]) {
      const out = path.join(tmp, "out", name);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      assert.equal(run(ix, "export", "--format", fmt, "--out", out).status, 0, fmt);
      assert.equal(run(ix, "export", "--format", fmt, "--out", out).status, 0, `${fmt} again`);
    }
    // an agent project's manifest, an archive named .json, a file in an unreadable project: never
    const agent = path.join(tmp, "agents", "Bot", "agent.json");
    write(agent, '{"name":"Bot"}');
    assert.equal(run(ix, "export", "--out", agent).status, 1);
    assert.equal(fs.readFileSync(agent, "utf8"), '{"name":"Bot"}');
    const archive = path.join(tmp, "drop", "B.json");
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    nupkg(archive, "B", "1.0.0", { "project.json": JSON.stringify({ name: "B", main: "Main.xaml" }), "Main.xaml": act });
    const bytes = fs.readFileSync(archive);
    assert.equal(run(ix, "export", "--out", archive).status, 1);
    assert.ok(fs.readFileSync(archive).equals(bytes));
    // a path an earlier version stored with Windows separators
    const db = openDb(ix);
    db.prepare("INSERT INTO package (package_id, version, kind, origin, file_path) VALUES ('W', '1', 'process', 'supplied', 'archives\\\\W.jsonl')").run();
    db.close();
    const moved = path.join(tmp, "moved", "archives", "W.jsonl");
    fs.mkdirSync(path.dirname(moved), { recursive: true });
    const r0 = run(ix, "export", "--out", moved);
    assert.equal(r0.status, 1); // its name is a recorded input, so it may be that input
    assert.match(r0.stderr, /may be an input of this index \(recorded as archives\\+W\.jsonl\)/);
    // a foreign table whose name starts like SQLite's own
    const other = path.join(tmp, "other");
    fs.mkdirSync(other);
    const f = new DatabaseSync(path.join(other, "index.db"));
    f.exec("CREATE TABLE sqlitecache (id INTEGER)");
    f.close();
    assert.equal(run(other, "status").status, 1);
    const chk = new DatabaseSync(path.join(other, "index.db"));
    assert.equal(chk.prepare("SELECT count(*) n FROM sqlite_master").get().n, 1);
    chk.close();
    // EXPLAIN statements, as documented
    const r = run(ix, "query", "EXPLAIN QUERY PLAN SELECT * FROM package");
    assert.equal(r.status, 0, r.stderr);
  });
});

describe("full review, tenth pass", () => {
  test("a combined report is never replaced; a folder at a report's name is kept; a populated or unlistable folder never gets a new index", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass10-"));
    const act = `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1"/></Activity>`;
    write(path.join(tmp, "src", "A", "project.json"), JSON.stringify({ name: "A", main: "Main.xaml" }));
    write(path.join(tmp, "src", "A", "Main.xaml"), act);
    const ix = path.join(tmp, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    const sarif = path.join(tmp, "merged.sarif");
    assert.equal(run(ix, "export", "--format", "sarif", "--out", sarif).status, 0);
    const doc = JSON.parse(fs.readFileSync(sarif, "utf8"));
    doc.runs.push({ tool: { driver: { name: "another-scanner" } }, results: [{ ruleId: "X" }] });
    fs.writeFileSync(sarif, JSON.stringify(doc));
    assert.equal(run(ix, "export", "--format", "sarif", "--out", sarif).status, 1);
    assert.equal(JSON.parse(fs.readFileSync(sarif, "utf8")).runs.length, 2);
    const jl = path.join(tmp, "mixed.jsonl");
    assert.equal(run(ix, "export", "--out", jl).status, 0);
    fs.appendFileSync(jl, JSON.stringify({ tool: "another", data: 1 }) + "\n");
    assert.equal(run(ix, "export", "--out", jl).status, 1);
    const today = new Date().toISOString().slice(0, 10);
    for (const cmd of ["landscape", "review"]) {
      const dir = path.join(ix, "reports", `${cmd}-${today}.md`);
      write(path.join(dir, "notes.txt"), "mine");
      assert.equal(run(ix, cmd).status, 1, cmd);
      assert.equal(fs.readFileSync(path.join(dir, "notes.txt"), "utf8"), "mine");
      fs.rmSync(dir, { recursive: true });
    }
    const busy = path.join(tmp, "busy");
    write(path.join(busy, "project.json"), "{}");
    new DatabaseSync(path.join(busy, "index.db")).close(); // an empty index.db among someone's files
    assert.equal(run(busy, "extract", "--source", path.join(tmp, "src")).status, 1);
    const chk = new DatabaseSync(path.join(busy, "index.db"));
    assert.equal(chk.prepare("SELECT count(*) n FROM sqlite_master").get().n, 0);
    chk.close();
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const locked = path.join(tmp, "locked");
      fs.mkdirSync(locked);
      fs.chmodSync(locked, 0o300); // writable and searchable, not listable
      try {
        assert.equal(run(locked, "extract", "--source", path.join(tmp, "src")).status, 1);
      } finally {
        fs.chmodSync(locked, 0o755);
      }
      assert.ok(!fs.existsSync(path.join(locked, "index.db")));
    }
  });
});

describe("full review, eleventh pass", () => {
  test("an inventory another service enriched is never replaced; a database with no schema is set up only in an empty folder", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass11-"));
    write(path.join(tmp, "src", "A", "project.json"), JSON.stringify({ name: "A", main: "Main.xaml" }));
    write(path.join(tmp, "src", "A", "Main.xaml"), `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1"/></Activity>`);
    const ix = path.join(tmp, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    const bom = path.join(tmp, "bom.json");
    assert.equal(run(ix, "export", "--format", "cyclonedx", "--out", bom).status, 0);
    const doc = JSON.parse(fs.readFileSync(bom, "utf8"));
    doc.metadata.tools.services = [{ name: "inventory-service" }];
    doc.components.push({ type: "library", name: "found-by-the-service" });
    fs.writeFileSync(bom, JSON.stringify(doc));
    assert.equal(run(ix, "export", "--format", "cyclonedx", "--out", bom).status, 1);
    assert.ok(fs.readFileSync(bom, "utf8").includes("found-by-the-service"));
    const busy = path.join(tmp, "busy");
    write(path.join(busy, "project.json"), "{}");
    const db = new DatabaseSync(path.join(busy, "index.db"));
    db.exec("CREATE TABLE t (x INTEGER); DROP TABLE t; VACUUM"); // a valid SQLite file with no schema objects
    db.close();
    assert.ok(fs.statSync(path.join(busy, "index.db")).size > 0);
    fs.writeFileSync(path.join(busy, "index.lock.info"), "someone's text");
    assert.equal(run(busy, "status").status, 1);
    assert.equal(run(busy, "extract", "--source", path.join(tmp, "src")).status, 1);
    assert.equal(fs.readFileSync(path.join(busy, "index.lock.info"), "utf8"), "someone's text"); // nothing written before refusing
    const foreign = path.join(tmp, "foreign");
    fs.mkdirSync(foreign);
    const fdb = new DatabaseSync(path.join(foreign, "index.db"));
    fdb.exec("CREATE TABLE catalog (id INTEGER)");
    fdb.close();
    fs.writeFileSync(path.join(foreign, "index.lock.info"), "someone's text");
    assert.equal(run(foreign, "extract", "--source", path.join(tmp, "src")).status, 1);
    assert.equal(fs.readFileSync(path.join(foreign, "index.lock.info"), "utf8"), "someone's text");
    assert.ok(!fs.existsSync(path.join(foreign, "index.lock")));
    const chk = new DatabaseSync(path.join(busy, "index.db"));
    assert.equal(chk.prepare("SELECT count(*) n FROM sqlite_master").get().n, 0);
    chk.close();
  });
});

describe("full review, fourteenth pass", () => {
  let tmp;
  const act = `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1"/></Activity>`;
  const proj = (dir, name) => {
    write(path.join(dir, "project.json"), JSON.stringify({ name, main: "Main.xaml", targetFramework: "Portable" }));
    write(path.join(dir, "Main.xaml"), act);
  };
  const tables = (file) => {
    const db = new DatabaseSync(file);
    try { return db.prepare("SELECT count(*) n FROM sqlite_master").get().n; } finally { db.close(); }
  };
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass14-"));
    proj(path.join(tmp, "src", "A"), "A");
  });

  test("databases that are doubtful are refused before the lock: not SQLite, marked by another program, newer, hard-linked", () => {
    const cases = {
      text: (f) => fs.writeFileSync(f, "just text, not a database at all"),
      marked: (f) => { const d = new DatabaseSync(f); d.exec("PRAGMA application_id = 1234; PRAGMA user_version = 7"); d.close(); },
      wal: (f) => { const d = new DatabaseSync(f); d.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (x)"); d.close(); },
    };
    for (const [name, make] of Object.entries(cases)) {
      const dir = path.join(tmp, name);
      fs.mkdirSync(dir);
      make(path.join(dir, "index.db"));
      const before = fs.readFileSync(path.join(dir, "index.db"));
      assert.equal(run(dir, "extract", "--source", path.join(tmp, "src")).status, 1, name);
      assert.ok(!fs.existsSync(path.join(dir, "index.lock")), `${name}: no lock taken`);
      assert.ok(fs.readFileSync(path.join(dir, "index.db")).equals(before), `${name}: unchanged`);
      for (const side of ["index.db-wal", "index.db-shm"]) assert.ok(!fs.existsSync(path.join(dir, side)), `${name}: ${side} created`);
    }
    const ix = path.join(tmp, "ix-newer");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    const w = openDb(ix);
    w.prepare("UPDATE meta SET value='99' WHERE key='schema_version'").run();
    w.close();
    assert.equal(run(ix, "status").status, 1); // written by a newer version
    const ix2 = path.join(tmp, "ix-linked");
    assert.equal(run(ix2, "extract", "--source", path.join(tmp, "src")).status, 0);
    fs.linkSync(path.join(ix2, "index.db"), path.join(tmp, "backup-of-index.db"));
    assert.equal(run(ix2, "status").status, 1);
  });

  test("--index-dir and export --out are used as the file system resolves them", (t) => {
    if (process.platform === "win32") return t.skip("Windows resolves .. as text before following links");
    const real = path.join(tmp, "real");
    fs.mkdirSync(path.join(real, "inner"), { recursive: true });
    if (!link(path.join(real, "inner"), path.join(tmp, "lnk"))) return;
    // tmp/lnk/.. is real/, not tmp/
    const viaLink = path.join(tmp, "lnk") + "/../ix";
    assert.equal(spawnSync(process.execPath, [SCRIPT, "--index-dir", viaLink, "extract", "--source", path.join(tmp, "src")], { encoding: "utf8", timeout: 120 * 1000 }).status, 0);
    assert.ok(fs.existsSync(path.join(real, "ix", "index.db")));
    assert.ok(!fs.existsSync(path.join(tmp, "ix", "index.db")));
    const out = path.join(tmp, "lnk") + "/../exported.jsonl";
    assert.equal(run(path.join(real, "ix"), "export", "--out", out).status, 0);
    assert.ok(fs.existsSync(path.join(real, "exported.jsonl")));
    assert.ok(!fs.existsSync(path.join(tmp, "exported.jsonl"))); // not where ".." would go as text
  });

  test("cards with names that sanitize alike stay apart; review refuses a report folder before replacing findings", () => {
    const ix = path.join(tmp, "cards");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    const w = openDb(ix);
    w.prepare("INSERT INTO process VALUES ('K1','C','f1','A__B','A','source:src/A','Process',NULL,NULL,1,0,NULL,'[]',NULL,NULL)").run();
    w.prepare("INSERT INTO process VALUES ('K2','B__C','f2','A','A','source:src/A','Process',NULL,NULL,1,0,NULL,'[]',NULL,NULL)").run();
    w.prepare("INSERT INTO finding (rule, severity, subject) VALUES ('AI-KEEP', 'Info', 'kept')").run();
    w.close();
    assert.equal(run(ix, "cards").status, 0);
    const names = fs.readFileSync(path.join(ix, "cards", ".cards-written"), "utf8").split("\n").filter(Boolean);
    assert.equal(new Set(names).size, names.length);
    assert.ok(names.filter((n) => /^A__B__C/.test(n)).length === 2, names.join());
    write(path.join(ix, "reports", `review-${new Date().toISOString().slice(0, 10)}.md`, "notes.txt"), "mine");
    assert.equal(run(ix, "review").status, 1);
    const db = openDb(ix);
    assert.equal(db.prepare("SELECT count(*) n FROM finding WHERE rule='AI-KEEP'").get().n, 1); // findings not replaced
    db.close();
  });

  test("extract checks its inputs before recovering anything; analyze copies no links", () => {
    const ix = path.join(tmp, "inputs");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    const tree = fs.readdirSync(path.join(ix, "src"))[0];
    write(path.join(ix, "src", `${tree}.partial-12345`, "kept.txt"), "kept"); // a leftover recovery would remove
    assert.equal(run(ix, "extract", "--nupkg", path.join(tmp, "no-such.nupkg")).status, 1);
    assert.ok(fs.existsSync(path.join(ix, "src", `${tree}.partial-12345`, "kept.txt")));
    fs.rmSync(path.join(ix, "src", `${tree}.partial-12345`), { recursive: true });
    const outside = path.join(tmp, "outside-secret.txt");
    fs.writeFileSync(outside, "outside");
    if (!link(outside, path.join(ix, "src", tree, "linked.txt"))) return; // needs file links (Windows: Developer Mode)
    const log = path.join(tmp, "analyze.log");
    const fake = path.join(tmp, "fake-analyze.mjs");
    fs.writeFileSync(fake, `import fs from "node:fs";
const args = process.argv.slice(2);
const dir = args[args.indexOf("analyze") + 1];
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(fs.readdirSync(dir)));
console.log(JSON.stringify({ Result: "Success", Data: { Findings: [], Summary: { Error: 0, Warning: 0, Information: 0 } } }));`);
    assert.equal(run(ix, "analyze", "--uip", fake).status, 0);
    assert.ok(!JSON.parse(fs.readFileSync(log, "utf8")).includes("linked.txt"));
  });

  test("a crawl that cannot log in opens no index; a download attempt never inherits the last one's bytes", () => {
    const d = path.join(tmp, "dl");
    fs.mkdirSync(d);
    const notLogged = path.join(d, "nologin.mjs");
    fs.writeFileSync(notLogged, `console.log(JSON.stringify({ Result: "Success", Data: { Status: "Logged out" } }));`);
    const ix0 = path.join(d, "ix0");
    assert.equal(run(ix0, "crawl", "--uip", notLogged).status, 1);
    assert.ok(!fs.existsSync(ix0));
    const pk = path.join(d, "P.nupkg");
    nupkg(pk, "P", "1.0.0", { "project.json": JSON.stringify({ name: "P", main: "Main.xaml" }), "Main.xaml": act });
    const fake = path.join(d, "fake.mjs");
    fs.writeFileSync(fake, `import fs from "node:fs";
const args = process.argv.slice(2).filter((x, i, all) => x !== "--output" && all[i - 1] !== "--output");
const a = args.join(" ");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "East" }]);
else if (a.startsWith("or processes list")) ok([{ Key: "k1", Name: "P", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "East", ProcessKey: "P", ProcessVersion: "1.0.0", FeedId: "x" }]);
else if (a.startsWith("or packages download") && a.includes("--feed-id")) { fs.writeFileSync(args[args.indexOf("-d") + 1], "PK partial"); console.log(JSON.stringify({ Result: "Failure", Message: "connection reset" })); }
else if (a.startsWith("or packages download")) ok({ FeedId: "x" }); // reports the right feed, writes nothing
else ok([]);`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status, 0);
    const db = openDb(ix);
    assert.equal(db.prepare("SELECT status FROM coverage WHERE package_id='P' AND stage='download'").get().status, "download_failed");
    db.close();
  });
});

describe("full review, fifteenth pass", () => {
  let tmp;
  const act = `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1"/></Activity>`;
  const pj = (id, extra = {}) => JSON.stringify({ name: id, main: "Main.xaml", ...extra });
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass15-"));
    write(path.join(tmp, "src", "A", "project.json"), pj("A"));
    write(path.join(tmp, "src", "A", "Main.xaml"), act);
  });

  test("export: a trailing separator is refused; a zero-byte hard-linked index.db is refused", () => {
    const ix = path.join(tmp, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    const victim = path.join(tmp, "NOTES.md");
    fs.writeFileSync(victim, "my notes");
    assert.equal(run(ix, "export", "--out", victim + "/").status, 1);
    assert.equal(fs.readFileSync(victim, "utf8"), "my notes");
    const hl = path.join(tmp, "hl");
    fs.mkdirSync(hl);
    fs.writeFileSync(path.join(tmp, "shared-empty.db"), "");
    fs.linkSync(path.join(tmp, "shared-empty.db"), path.join(hl, "index.db"));
    assert.equal(run(hl, "extract", "--source", path.join(tmp, "src")).status, 1);
    assert.equal(fs.statSync(path.join(tmp, "shared-empty.db")).size, 0);
  });

  test("review: a linked reports folder or a misspelt restriction file stops it before findings change", (t) => {
    const ix = path.join(tmp, "rev");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    const w = openDb(ix);
    w.prepare("INSERT INTO finding (rule, severity, subject) VALUES ('AI-KEEP', 'Info', 'kept')").run();
    w.close();
    const bad = path.join(tmp, "restrictions.json");
    fs.writeFileSync(bad, JSON.stringify({ applications: ["app.exe"] })); // a list where an object belongs
    const r = run(ix, "review", "--restrictions", bad);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /'applications' must be an object/);
    const elsewhere = path.join(tmp, "elsewhere-reports");
    fs.mkdirSync(elsewhere);
    if (fs.existsSync(path.join(ix, "reports"))) fs.rmSync(path.join(ix, "reports"), { recursive: true });
    if (!link(elsewhere, path.join(ix, "reports"))) return t.skip("needs folder links");
    assert.equal(run(ix, "review").status, 1);
    const db = openDb(ix);
    assert.equal(db.prepare("SELECT count(*) n FROM finding WHERE rule='AI-KEEP'").get().n, 1);
    db.close();
  });

  test("cards: a suffixed name that is already taken is not reused", async () => {
    const { createHash } = await import("node:crypto");
    const ix = path.join(tmp, "cards3");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    const suffix = createHash("sha1").update("K3\u00000", "utf8").digest("hex").slice(0, 8);
    const w = openDb(ix);
    const ins = w.prepare("INSERT INTO process VALUES (?,?,?,?,'A','source:src/A','Process',NULL,NULL,1,0,NULL,'[]',NULL,NULL)");
    ins.run("K1", "B__C", "f1", "A"); // A__B__C.md
    ins.run("K2", `B__C_${suffix}`, "f2", "A"); // already holds the name K3's first suffix would give
    ins.run("K3", "C", "f3", "A__B"); // clashes with K1, and its first suffixed name is K2's
    w.close();
    assert.equal(run(ix, "cards").status, 0);
    const names = fs.readFileSync(path.join(ix, "cards", ".cards-written"), "utf8").split("\n").filter(Boolean);
    assert.equal(new Set(names.map((n) => n.toLowerCase())).size, names.length, names.join());
  });

  test("downloads: two packages never share a cache file; a truncated library is not kept", () => {
    const d = path.join(tmp, "dl");
    fs.mkdirSync(d);
    const P = path.join(d, "a.nupkg"), Q = path.join(d, "b.nupkg");
    nupkg(P, "lib__P", "1", { "project.json": pj("lib__P", { dependencies: { Lib: "[1.0.0]" } }), "Main.xaml": act });
    nupkg(Q, "pkg__lib__P", "1", { "project.json": pj("pkg__lib__P"), "Main.xaml": act });
    const fake = path.join(d, "fake.mjs");
    fs.writeFileSync(fake, `import fs from "node:fs";
const args = process.argv.slice(2).filter((x, i, all) => x !== "--output" && all[i - 1] !== "--output");
const a = args.join(" ");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "East" }]);
else if (a.startsWith("or processes list")) ok([
  { Key: "k1", Name: "One", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "East", ProcessKey: "lib__P", ProcessVersion: "1", FeedId: "x" },
  { Key: "k2", Name: "Two", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "East", ProcessKey: "pkg__lib__P", ProcessVersion: "1", FeedId: "x" }]);
else if (a.startsWith("or packages download")) { fs.copyFileSync(a.includes("pkg__lib__P:") ? ${JSON.stringify(Q)} : ${JSON.stringify(P)}, args[args.indexOf("-d") + 1]); ok({ FeedId: "x" }); }
else if (a.startsWith("or libraries download")) { fs.writeFileSync(args[args.indexOf("-d") + 1], Buffer.concat([Buffer.from("PK"), Buffer.alloc(30)])); ok({}); } // truncated
else ok([]);`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-jobs").status, 0);
    const files = fs.readdirSync(path.join(ix, "packages"));
    assert.equal(files.filter((f) => f.startsWith("pkg__")).length, 2, files.join());
    assert.equal(files.filter((f) => f.startsWith("lib__")).length, 0, files.join()); // the truncated library was not kept
    const db = openDb(ix);
    assert.equal(db.prepare("SELECT status FROM coverage WHERE package_id='Lib' AND stage='download'").get().status, "download_failed");
    db.close();
  });

  test("a crawl of another tenant changes nothing; a lock note in another format is left alone", () => {
    const d = path.join(tmp, "tn");
    fs.mkdirSync(d);
    const state = path.join(d, "login.json");
    const fake = path.join(d, "fake.mjs");
    fs.writeFileSync(fake, `import fs from "node:fs";
const a = process.argv.slice(2).filter((x, i, all) => x !== "--output" && all[i - 1] !== "--output").join(" ");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
if (a.startsWith("login status")) ok(JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"))); else ok([]);`);
    const ix = path.join(d, "ix");
    fs.writeFileSync(state, JSON.stringify({ Status: "Logged in", Organization: "O", Tenant: "T1", TenantId: "t-1" }));
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status, 0);
    const w = openDb(ix);
    w.prepare("UPDATE meta SET value='an-earlier-revision' WHERE key='schema_digest'").run();
    w.close();
    fs.writeFileSync(path.join(ix, "index.lock.info"), "someone's note");
    fs.writeFileSync(state, JSON.stringify({ Status: "Logged in", Organization: "O", Tenant: "T2", TenantId: "t-2" }));
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-libraries", "--skip-jobs").status, 1);
    const db = openDb(ix);
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_digest'").get().value, "an-earlier-revision"); // not upgraded
    db.close();
    assert.equal(fs.readFileSync(path.join(ix, "index.lock.info"), "utf8"), "someone's note");
    fs.writeFileSync(state, JSON.stringify({ Status: "Logged in", Organization: "O", Tenant: "T1", TenantId: "t-1" }));
    assert.equal(run(ix, "review").status, 0); // a run in this tool's own index leaves someone's note at that name alone
    assert.equal(fs.readFileSync(path.join(ix, "index.lock.info"), "utf8"), "someone's note");
  });
});

describe("full review, sixteenth pass", () => {
  let tmp;
  const act = (body = "") => `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1">${body}</Sequence></Activity>`;
  const q1 = (ix, sql) => { const db = openDb(ix); try { return { ...db.prepare(sql).get() }; } finally { db.close(); } };
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass16-"));
    write(path.join(tmp, "src", "A", "project.json"), JSON.stringify({ name: "A", main: "Main.xaml" }));
    write(path.join(tmp, "src", "A", "Main.xaml"), act(`<uix:NApplicationCard DisplayName="x" sap2010:WorkflowViewState.IdRef="N1"><uix:NApplicationCard.TargetApp><uix:TargetApp FilePath="app.exe" /></uix:NApplicationCard.TargetApp></uix:NApplicationCard>`));
  });

  test("review: a null restriction list is refused, not read as no list; analyze with a missing --uip changes nothing", () => {
    const ix = path.join(tmp, "rev");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    const pol = path.join(tmp, "pol.json");
    fs.writeFileSync(pol, JSON.stringify({ applications: { allow: null } }));
    const r = run(ix, "review", "--restrictions", pol);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /must be a list of patterns/);
    const w = openDb(ix);
    w.prepare("INSERT INTO analyzer_run VALUES ('A', 'source:src/A', 'ok', NULL, 1, 0, 0, 'tenant/default', 'T')").run();
    w.prepare("INSERT INTO analyzer_finding VALUES ('A', 'source:src/A', 'Error', 'ST-X', 'ST-X', 'Main.xaml', 'N1', 'x', 'kept', NULL)").run();
    w.close();
    assert.equal(run(ix, "analyze", "--uip", path.join(tmp, "no-such-uip"), "--force").status, 1);
    assert.equal(q1(ix, "SELECT count(*) n FROM analyzer_finding WHERE description='kept'").n, 1);
  });

  test("export: a failed re-export keeps the previous one; a trailing separator is refused before the index opens", () => {
    const ix = path.join(tmp, "exp");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    const out = path.join(tmp, "out", "base.jsonl");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    assert.equal(run(ix, "export", "--out", out).status, 0);
    const before = fs.readFileSync(out, "utf8");
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      fs.chmodSync(path.dirname(out), 0o555); // the new export cannot be written next to it
      try { assert.equal(run(ix, "export", "--out", out).status, 1); } finally { fs.chmodSync(path.dirname(out), 0o755); }
      assert.equal(fs.readFileSync(out, "utf8"), before);
    }
    const w = openDb(ix);
    w.prepare("UPDATE meta SET value='an-earlier-revision' WHERE key='schema_digest'").run();
    w.close();
    assert.equal(run(ix, "export", "--out", path.join(tmp, "out") + "/").status, 1);
    assert.equal(q1(ix, "SELECT value FROM meta WHERE key='schema_digest'").value, "an-earlier-revision");
  });

  test("downloads: a library that fails to download again is marked stale; an archive with an unreadable member is not kept", () => {
    const d = path.join(tmp, "dl");
    fs.mkdirSync(d);
    const P = path.join(d, "p.nupkg"), L = path.join(d, "l.nupkg");
    nupkg(P, "P", "1", { "project.json": JSON.stringify({ name: "P", main: "Main.xaml", dependencies: { L: "[1.0.0]" } }), "Main.xaml": act() });
    nupkg(L, "L", "1.0.0", { "project.json": JSON.stringify({ name: "L", main: "Main.xaml", designOptions: { outputType: "Library" } }), "Main.xaml": act() });
    const libDown = path.join(d, "lib-down");
    const fake = path.join(d, "fake.mjs");
    fs.writeFileSync(fake, `import fs from "node:fs";
const args = process.argv.slice(2).filter((x, i, all) => x !== "--output" && all[i - 1] !== "--output");
const a = args.join(" ");
const ok = (Data) => console.log(JSON.stringify({ Result: "Success", Data, Pagination: { HasMore: false } }));
if (a.startsWith("login status")) ok({ Status: "Logged in" });
else if (a.startsWith("or folders list")) ok([{ Key: "f1", Path: "East" }]);
else if (a.startsWith("or processes list")) ok([{ Key: "k1", Name: "P", FolderKey: "f1", OrganizationUnitFullyQualifiedName: "East", ProcessKey: "P", ProcessVersion: "1", FeedId: "x" }]);
else if (a.startsWith("or packages download")) { fs.copyFileSync(${JSON.stringify(P)}, args[args.indexOf("-d") + 1]); ok({ FeedId: "x" }); }
else if (a.startsWith("or libraries download") && fs.existsSync(${JSON.stringify(libDown)})) console.log(JSON.stringify({ Result: "Failure", Message: "feed down" }));
else if (a.startsWith("or libraries download")) { fs.copyFileSync(${JSON.stringify(L)}, args[args.indexOf("-d") + 1]); ok({}); }
else ok([]);`);
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-jobs").status, 0);
    assert.equal(run(ix, "extract").status, 0);
    assert.equal(q1(ix, "SELECT status FROM coverage WHERE package_id='L' AND stage='extract'").status, "indexed");
    for (const f of fs.readdirSync(path.join(ix, "packages"))) if (f.startsWith("lib__")) fs.rmSync(path.join(ix, "packages", f));
    fs.writeFileSync(libDown, "1");
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-jobs").status, 0);
    assert.equal(q1(ix, "SELECT status FROM coverage WHERE package_id='L' AND stage='extract'").status, "stale");
    // a central directory that lists project.json, with that member's local header damaged
    const broken = Buffer.from(fs.readFileSync(L));
    const at = broken.indexOf(Buffer.from("content/project.json")) - 30;
    broken.writeUInt32LE(0, at);
    const bad = path.join(d, "bad.nupkg");
    fs.writeFileSync(bad, broken);
    fs.rmSync(libDown);
    fs.copyFileSync(bad, L); // the feed now serves the damaged archive
    assert.equal(run(ix, "crawl", "--uip", fake, "--skip-jobs").status, 0);
    assert.ok(!fs.readdirSync(path.join(ix, "packages")).some((f) => f.startsWith("lib__")));
  });

  test("a download kept under the old cache name keeps its stale tracking after the rename", () => {
    const d = path.join(tmp, "mv");
    const ix = path.join(d, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    fs.mkdirSync(path.join(ix, "packages"), { recursive: true });
    nupkg(path.join(ix, "packages", "P@1.nupkg"), "P", "1", { "project.json": JSON.stringify({ name: "P", main: "Main.xaml" }), "Main.xaml": act() });
    // an index from before the cache names changed: index.db written by extract on the old file
    assert.equal(run(ix, "extract", "--nupkg", path.join(ix, "packages", "P@1.nupkg")).status, 0);
    const w = openDb(ix);
    w.prepare("UPDATE package SET origin='download' WHERE package_id='P'").run();
    w.close();
    const renamed = path.join(ix, "packages", "pkg__P@1_0123456789.nupkg");
    fs.renameSync(path.join(ix, "packages", "P@1.nupkg"), renamed);
    assert.equal(run(ix, "extract").status, 0); // the same bytes under the new name: a cache hit
    assert.equal(fs.realpathSync.native(q1(ix, "SELECT file_path FROM package WHERE package_id='P'").file_path), fs.realpathSync.native(renamed));
  });
});

describe("full review, seventeenth pass", () => {
  let tmp;
  const act = `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1"/></Activity>`;
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass17-"));
    write(path.join(tmp, "src", "A", "project.json"), JSON.stringify({ name: "A", main: "Main.xaml" }));
    write(path.join(tmp, "src", "A", "Main.xaml"), act);
  });

  test("export keeps a private export private, leaves no temporary file, and is refused before the index opens", () => {
    const ix = path.join(tmp, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    const out = path.join(tmp, "out", "f.jsonl");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    assert.equal(run(ix, "export", "--out", out).status, 0);
    if (process.platform !== "win32") {
      fs.chmodSync(out, 0o600);
      assert.equal(run(ix, "export", "--out", out).status, 0);
      assert.equal(fs.statSync(out).mode & 0o777, 0o600);
    }
    assert.deepEqual(fs.readdirSync(path.dirname(out)).filter((f) => f !== "f.jsonl"), []); // no temporary file left
    const long = path.join(tmp, "out", "x".repeat(240) + ".jsonl"); // valid; a long temporary name would not be
    assert.equal(run(ix, "export", "--out", long).status, 0);
    const w = openDb(ix);
    w.prepare("UPDATE meta SET value='an-earlier-revision' WHERE key='schema_digest'").run();
    w.close();
    const notes = path.join(tmp, "out", "notes.json");
    fs.writeFileSync(notes, '{"mine":true}');
    for (const bad of [path.join(tmp, "out"), notes, path.join(tmp, "no-such-folder", "f.jsonl")]) {
      assert.equal(run(ix, "export", "--out", bad).status, 1, bad);
    }
    const db = openDb(ix);
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_digest'").get().value, "an-earlier-revision"); // refused before any upgrade
    db.close();
  });

  test("analyze refuses a --uip that cannot be run before changing results", () => {
    if (process.platform === "win32") return;
    const ix = path.join(tmp, "an");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    const w = openDb(ix);
    w.prepare("INSERT INTO analyzer_finding VALUES ('A', 'source:src/A', 'Error', 'ST-X', 'ST-X', 'Main.xaml', 'N1', 'x', 'kept', NULL)").run();
    w.close();
    const notExec = path.join(tmp, "not-executable");
    fs.writeFileSync(notExec, "#!/bin/sh\n");
    fs.chmodSync(notExec, 0o644);
    assert.equal(run(ix, "analyze", "--uip", notExec, "--force").status, 1);
    const db = openDb(ix);
    assert.equal(db.prepare("SELECT count(*) n FROM analyzer_finding WHERE description='kept'").get().n, 1);
    db.close();
  });

  test("a downloaded package that fails to extract is not kept", () => {
    const ix = path.join(tmp, "dmg");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    const pk = path.join(ix, "packages");
    fs.mkdirSync(pk, { recursive: true });
    const name = path.join(pk, "pkg__P@1_0123456789.nupkg");
    nupkg(name, "P", "1", { "project.json": JSON.stringify({ name: "P", main: "Main.xaml" }), "Main.xaml": "<Activity" });
    const bytes = fs.readFileSync(name);
    // damage Main.xaml's local header only: the manifest still reads, the workflow does not
    const at = bytes.indexOf(Buffer.from("content/Main.xaml")) - 30;
    bytes.writeUInt32LE(0, at);
    fs.writeFileSync(name, bytes);
    run(ix, "extract");
    assert.ok(!fs.existsSync(name), "a damaged download is removed so the next crawl fetches it again");
  });
});

describe("full review, eighteenth pass", () => {
  test("extract never deletes through a linked packages folder; a bare --uip name runs the file it checked", (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pass18-"));
    write(path.join(tmp, "src", "A", "project.json"), JSON.stringify({ name: "A", main: "Main.xaml" }));
    write(path.join(tmp, "src", "A", "Main.xaml"), `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1"/></Activity>`);
    const ix = path.join(tmp, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    const other = path.join(tmp, "other-cache");
    fs.mkdirSync(other);
    const victim = path.join(other, "pkg__P@1_0123456789.nupkg");
    fs.writeFileSync(victim, "not a package, and not the index's");
    if (fs.existsSync(path.join(ix, "packages"))) fs.rmSync(path.join(ix, "packages"), { recursive: true });
    if (!link(other, path.join(ix, "packages"))) return t.skip("needs folder links");
    assert.equal(run(ix, "extract").status, 1);
    assert.ok(fs.existsSync(victim));
    if (process.platform === "win32") return;
    // a bare name: checked and run from PATH, not from the current folder
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin);
    const r = spawnSync(process.execPath, [SCRIPT, "--index-dir", ix, "analyze", "--uip", "no-such-uip-anywhere"], { cwd: bin, encoding: "utf8", timeout: 120 * 1000, env: { ...process.env, PATH: bin } });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no such file/);
  });
});

describe("Windows and interruption follow-ups from the steward review", () => {
  test("an extract killed mid-write leaves an index the next command recovers", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hot-"));
    write(path.join(tmp, "src", "A", "project.json"), JSON.stringify({ name: "A", main: "Main.xaml" }));
    write(path.join(tmp, "src", "A", "Main.xaml"), `<Activity ${NS}><Sequence sap2010:WorkflowViewState.IdRef="S1"/></Activity>`);
    const ix = path.join(tmp, "ix");
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
    // a writer killed in the middle of a transaction: its rollback journal is left behind, "hot"
    const killer = path.join(tmp, "kill.mjs");
    fs.writeFileSync(killer, `import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(${JSON.stringify(path.join(ix, "index.db"))});
db.exec("CREATE TABLE IF NOT EXISTS spill (x TEXT)");
db.exec("BEGIN");
const ins = db.prepare("INSERT INTO spill VALUES (?)");
for (let i = 0; i < 4000; i++) ins.run("x".repeat(200));
db.exec("COMMIT");
db.exec("PRAGMA cache_size = 2"); // the change spills to the file, so the journal is synced: a real "hot" journal
db.exec("BEGIN IMMEDIATE");
db.exec("DELETE FROM package");
db.exec("INSERT INTO meta VALUES ('half-written', 'x')");
db.exec("UPDATE spill SET x = 'y'");
process.kill(process.pid, "SIGKILL");`);
    spawnSync(process.execPath, [killer], { timeout: 60 * 1000 });
    assert.ok(fs.existsSync(path.join(ix, "index.db-journal")) && fs.statSync(path.join(ix, "index.db-journal")).size > 0, "a hot journal is left");
    const st = run(ix, "status");
    assert.equal(st.status, 0, st.stderr); // not "someone else's database"
    // rolled back for good (a read-only open, which cannot, would leave the journal: on Windows it then fails outright)
    assert.ok(!fs.existsSync(path.join(ix, "index.db-journal")) || fs.statSync(path.join(ix, "index.db-journal")).size === 0);
    const db = openDb(ix);
    assert.equal(db.prepare("SELECT count(*) n FROM package WHERE package_id='A'").get().n, 1); // the interrupted delete was rolled back
    assert.equal(db.prepare("SELECT count(*) n FROM meta WHERE key='half-written'").get().n, 0);
    db.close();
    assert.equal(run(ix, "extract", "--source", path.join(tmp, "src")).status, 0);
  });
});
