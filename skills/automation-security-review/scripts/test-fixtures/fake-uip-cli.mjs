// Fake `uip` CLI for tenant-scan tests. Serves the tenant described in $FAKE_UIP_TENANT (JSON file)
// and appends every invocation to $FAKE_UIP_LOG, so tests can assert which verbs ran.
// Tests install it as node_modules/@uipath/cli/dist/index.js next to a `uip` shim on PATH, the
// layout npm creates, so tenant-scan.mjs resolves it exactly as it resolves the real CLI.
import { readFileSync, appendFileSync } from 'node:fs';

const argv = process.argv.slice(2);
appendFileSync(process.env.FAKE_UIP_LOG, JSON.stringify(argv) + '\n');
const t = JSON.parse(readFileSync(process.env.FAKE_UIP_TENANT, 'utf8'));
const BOOL = ['--all', '--all-folders', '--all-fields', '--no-download', '--enabled', '--disabled', '--recursive'];
const flags = new Set(argv.filter(a => a.startsWith('--')));
const val = f => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
const positional = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--')) { if (!BOOL.includes(argv[i])) i++; continue; }
  positional.push(argv[i]);
}
const verb = positional.slice(0, positional[0] === 'login' ? 2 : 3).join(' ');
const arg = positional[positional[0] === 'login' ? 2 : 3];
const ok = d => { process.stdout.write(JSON.stringify({ Result: 'Success', Code: 'X', Data: d })); process.exit(0); };
const fail = m => { process.stdout.write(JSON.stringify({ Result: 'Failure', Message: m, Instructions: m, ErrorCode: 'bad_request' })); process.exit(1); };
const page = arr => { const off = +val('--offset') || 0; const lim = +val('--limit') || 50; return arr.slice(off, off + lim); };
// --folder-key scopes folder-scoped lists; --all-folders (or nothing) lists everything.
const fk = val('--folder-key');
const fkPath = fk ? (t.folders.find(f => f.Key === fk) || {}).Path : undefined;
const inScope = path => !fk || path === fkPath;
if (t.cliFailures && t.cliFailures.includes(verb)) fail(`${t.failMessage || 'failed'}`);

if (t.notLoggedIn && verb === 'login status') ok({ Status: 'Not logged in' });
switch (verb) {
  case 'login status': ok({ Status: 'Logged in', Organization: t.org, Tenant: t.tenant, BaseUrl: 'https://cloud.example.test', UserEmail: t.userEmail || 'someone@corp.example', UserName: t.userName || 'someone' });
  case 'or folders list': ok(page(t.folders));
  case 'or assets list': ok(page(t.assets.filter(a => inScope(a.folder)).map(({ value, perRobot, folder, ...a }) => a)));
  case 'or assets get-folders': {
    const a = t.assets.find(x => x.Key === arg);
    ok({ AccessibleFolders: a ? [{ FullyQualifiedName: a.folder, Id: 1 }] : [], TotalFoldersCount: 1 });
  }
  case 'or assets get-asset-value': {
    const a = t.assets.find(x => x.Key === arg);
    if (!val('--folder-key')) fail('folder required');
    ok({ ...a, value: undefined, perRobot: undefined, folder: undefined, StringValue: a.ValueType === 'Text' ? a.value : '', CredentialPassword: a.ValueType === 'Credential' ? a.value : '', SecretValue: a.ValueType === 'Secret' ? a.value : '',
      RobotValues: (a.perRobot || []).map(r => ({ RobotName: r.Key, ValueType: a.ValueType, StringValue: r.Value })), UserValues: [], KeyValueList: [] });
  }
  case 'or queue-items list': ok(page(t.queueItems.filter(q => inScope(q.OrganizationUnitFullyQualifiedName))));
  // Like CLI 1.205: list rows carry no folder; `jobs get` does.
  case 'or jobs list': ok(page(t.jobs.filter(j => inScope(j.OrganizationUnitFullyQualifiedName)).map(j => ({ Key: j.Key, ReleaseName: j.ReleaseName }))));
  case 'or jobs get': ok(t.jobs.find(j => j.Key === arg));
  case 'or jobs logs': ok((t.logs[arg] || []).slice(0, +val('--limit') || 50));
  case 'or processes list': ok(page(t.processes.filter(p => inScope(p.OrganizationUnitFullyQualifiedName))));
  case 'or triggers list': ok(page((t.triggers[val('--folder-key')] || []).filter(x => x.type === val('--type'))));
  case 'or webhooks list': ok(page(t.webhooks));
  case 'or users list': ok(page(t.users));
  case 'or buckets list': ok(page(t.buckets.filter(b => b.folderKey === val('--folder-key'))));
  case 'or bucket-files list': {
    if (flags.has('--expiry-in-minutes')) fail('presigned urls requested');
    ok({ Items: (t.buckets.find(b => b.Key === arg) || {}).files || [] });
  }
  default: fail(`unknown verb ${verb}`);
}
