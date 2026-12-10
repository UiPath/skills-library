// Tests for safe-copy.mjs (Step 3 project copy). Run: node --test scripts/safe-copy.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "safe-copy.mjs");
const tmp = mkdtempSync(join(tmpdir(), "safecopy-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const put = (root, files) => { for (const [rel, c] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), c); } return root; };
const run = (...a) => spawnSync(process.execPath, [SCRIPT, ...a], { encoding: "utf8" });

test("copies project files; skips nested .env, keys, registry creds, .git, node_modules", () => {
  const src = put(join(tmp, "src1"), { "project.json": "{}", "Main.xaml": "<a/>", "sub/.env": "K=v", "sub/deep/.env.local": "K=v", "certs/a.pfx": "x", ".npmrc": "x", ".git/config": "x", "node_modules/m/i.js": "x", "sub/ok.cs": "x" });
  const dest = join(tmp, "out1", "p");
  const r = run(src, dest);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(dest, "project.json")) && existsSync(join(dest, "sub", "ok.cs")));
  for (const rel of ["sub/.env", "sub/deep/.env.local", "certs/a.pfx", ".npmrc", ".git", "node_modules"]) assert.ok(!existsSync(join(dest, rel)), rel);
  assert.ok(!/\.env|pfx|npmrc/.test(r.stdout), "names printed");
});

test("never follows symlinks out of the project", (t) => {
  const outside = put(join(tmp, "outside"), { "secret.txt": "x" });
  const src = put(join(tmp, "src2"), { "a.cs": "x" });
  try { symlinkSync(outside, join(src, "linkdir"), "junction"); symlinkSync(join(outside, "secret.txt"), join(src, "link.txt")); } catch { t.skip("symlinks not permitted"); return; }
  const dest = join(tmp, "out2");
  assert.equal(run(src, dest).status, 0);
  assert.deepEqual(readdirSync(dest).sort(), ["a.cs"]);
});

test("refuses overlapping or non-empty destinations", () => {
  const src = put(join(tmp, "src3"), { "a.cs": "x" });
  assert.equal(run(src, join(src, "copy")).status, 2);
  assert.equal(run(src, tmp).status, 2);
  assert.equal(run(src).status, 2);
});

test("adv: destination parent that is a junction into the source is refused", (t) => {
  const src = put(join(tmp, "src4"), { "a.cs": "x", "inner/b.cs": "x" });
  const j = join(tmp, "j4");
  try { symlinkSync(join(src, "inner"), j, "junction"); } catch { t.skip("junctions not permitted"); return; }
  assert.equal(run(src, join(j, "copy")).status, 2);
});

test("adv: secret files in every common naming are not copied; uipath.json is copied scrubbed", () => {
  const s = "Zq" + Math.random().toString(36).slice(2) + "9!";
  const names = ["prod.env", "app.env", ".env~", "nuget.config", "_netrc", ".git-credentials", ".yarnrc.yml", ".pgpass", ".aws/credentials", ".docker/config.json", ".kube/config", "kubeconfig", "credentials.json", "secrets.yaml", "service-account.json", ".uipath/.auth"];
  const src = put(join(tmp, "src5"), { ...Object.fromEntries(names.map((n) => [n, s])), "uipath.json": JSON.stringify({ clientId: "abc", clientSecret: s, nested: { refreshToken: s } }), "ok.cs": "x" });
  const dest = join(tmp, "out5");
  assert.equal(run(src, dest).status, 0);
  for (const n of names) assert.ok(!existsSync(join(dest, n)), n);
  const u = readFileSync(join(dest, "uipath.json"), "utf8");
  assert.ok(!u.includes(s) && u.includes("abc"));
});
