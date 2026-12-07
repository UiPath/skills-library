#!/usr/bin/env node
// safe-copy.mjs — copy a project to a scratch directory for tools that write to it (Step 3).
//
// Usage: node safe-copy.mjs <SRC_DIR> <DEST_DIR>
//
// Copies regular files and directories only. Never follows or copies symbolic links, junctions
// or hard-linked files (each could pull content from outside the project into the copy). Skips,
// at any depth: env files in every naming, key and certificate files, registry / tool / cloud
// credential files, .git, node_modules, virtual environments and caches. Copies uipath.json and
// appsettings*.json with secret-named values blanked. Refuses a destination that overlaps the
// source (after resolving links in its existing ancestors) and one that already holds files.
// Prints counts only, never names.
//
// Exit codes: 0 copied, 2 bad usage or refused destination.

import { lstatSync, mkdirSync, readdirSync, copyFileSync, existsSync, realpathSync, readFileSync, writeFileSync, constants } from 'node:fs';
import { join, resolve, relative, isAbsolute, dirname, basename } from 'node:path';

const [src, dest, ...rest] = process.argv.slice(2);
const fail = msg => { process.stderr.write(`${msg}\nusage: node safe-copy.mjs <SRC_DIR> <DEST_DIR>\n`); process.exit(2); };
if (!src || !dest || rest.length) fail('two arguments required');
let srcReal;
try { srcReal = realpathSync.native(src); if (!lstatSync(srcReal).isDirectory()) throw new Error(); } catch { fail('source is not a directory'); }
const destAbs = resolve(dest);
// Resolve the nearest existing ancestor: a junction or symlink among the destination's parents
// could point back into the source and make the copy recurse into the project.
let destReal = destAbs;
{
  let d = destAbs;
  const tail = [];
  for (;;) {
    try { destReal = join(realpathSync.native(d), ...tail); break; } catch { /* not created yet */ }
    const up = dirname(d);
    if (up === d) break;
    tail.unshift(basename(d));
    d = up;
  }
}
const fold = p => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
const inside = (a, b) => { const r = relative(fold(b), fold(a)); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };
if (inside(destReal, srcReal) || inside(srcReal, destReal)) fail('refused: destination and source overlap');
if (existsSync(destAbs) && readdirSync(destAbs).length) fail('refused: destination is not empty');

const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.nuget', '.vs', '.idea', 'obj',
  '.uipath', '.aws', '.azure', '.docker', '.kube', '.ssh', '.gnupg']);
// Secret-bearing files, at any depth: env files in every naming (.env, .env.local, prod.env, .env~),
// key and certificate files, registry and tool credential files, cloud and cluster configs.
const SKIP_FILE = /^(\.env.*|.*\.env(\..*)?|.*\.env~|\.npmrc|\.pypirc|[._]netrc|\.pgpass|\.git-credentials|\.yarnrc(\.yml)?|nuget\.config|credentials(\.\w+)?|kubeconfig.*|secrets?\.(ya?ml|json|toml|ini)|service[-_]?account.*\.json|.*\.(pem|pfx|p12|key|jks|keystore|kdbx|ppk|crt|cer|der|asc|gpg)|id_(rsa|ed25519|ecdsa|dsa)(\.pub)?)$/i;
// Files the analyzers need but that may hold auth material: copied with secret-named values blanked.
const SCRUB_FILE = /^(uipath\.json|appsettings(\.[\w-]+)?\.json)$/i;
const SECRET_KEY = /(secret|password|passwd|pwd|token|apikey|api_key|accesskey|privatekey|credential|connectionstring)/i;
const scrub = v => Array.isArray(v) ? v.map(scrub)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) && (typeof x !== 'object' || x === null) ? '<REDACTED>' : scrub(x)]))
  : v;
const stats = { files: 0, dirs: 0, scrubbed: 0, skippedSecrets: 0, skippedDirs: 0, skippedLinks: 0, skippedOther: 0 };

function copyDir(from, to) {
  mkdirSync(to, { recursive: true });
  stats.dirs++;
  for (const name of readdirSync(from)) {
    const a = join(from, name), b = join(to, name);
    let st;
    try { st = lstatSync(a); } catch { stats.skippedOther++; continue; }
    if (st.isSymbolicLink()) { stats.skippedLinks++; continue; }
    if (st.isDirectory()) {
      // Windows junctions report as directories to lstat; realpath reveals them.
      let real;
      try { real = realpathSync.native(a); } catch { stats.skippedLinks++; continue; }
      if (fold(real) !== fold(resolve(a))) { stats.skippedLinks++; continue; }
      if (SKIP_DIRS.has(name.toLowerCase())) { stats.skippedDirs++; continue; }
      copyDir(a, b);
      continue;
    }
    if (!st.isFile()) { stats.skippedOther++; continue; }
    if (SKIP_FILE.test(name)) { stats.skippedSecrets++; continue; }
    if (st.nlink > 1) { stats.skippedLinks++; continue; }
    if (SCRUB_FILE.test(name)) {
      try { writeFileSync(b, JSON.stringify(scrub(JSON.parse(readFileSync(a, 'utf8').replace(/^﻿/, ''))), null, 2), { flag: 'wx' }); stats.scrubbed++; }
      catch { stats.skippedSecrets++; } // unparseable: not copied
      continue;
    }
    copyFileSync(a, b, constants.COPYFILE_EXCL);
    stats.files++;
  }
}

copyDir(srcReal, destAbs);
process.stdout.write(JSON.stringify(stats) + '\n');
