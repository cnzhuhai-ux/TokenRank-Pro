import { test } from 'node:test';
import assert from 'node:assert/strict';
// 用例固定使用临时目录：禁止补充采集读到真实机器上的产品数据
process.env.TOKENRANK_OORT_DISABLE = '1';
process.env.TOKENRANK_TRAE_DISABLE = '1';
process.env.TOKENRANK_DEVIN_DISABLE = '1';
process.env.TOKENRANK_FREEHAND_MCP_DISABLE = '1';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { machineFingerprint, ensureDeviceIdentity, readConfig, writeConfig } from '../sync/config.js';
import { sync } from '../sync/report.js';

const exec = promisify(execFile);
const CLI = fileURLToPath(new URL('../bin/tokenrank.js', import.meta.url));
const TEST_TOKEN = '1'.repeat(32);

function makeDb(dir, entries = [{ day: '2025-05-01', input: 30, output: 20 }]) {
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, 'tokenmeter.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE events(ts INTEGER, tool TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cached_input INTEGER, cache_write INTEGER, total_tokens INTEGER);
    CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);`);
  const insert = db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?,?)');
  for (const e of entries) {
    const input = e.input ?? 30;
    const output = e.output ?? 20;
    const cacheRead = e.cacheRead ?? 100;
    const cacheWrite = e.cacheWrite ?? 40;
    const total = e.total ?? (input + output + cacheRead + cacheWrite);
    insert.run(Date.parse(`${e.day}T12:00:00Z`), e.tool || 'codex', e.model || 'gpt-test', input, output, cacheRead, cacheWrite, total);
  }
  return { db, dbPath };
}

function makeEnvFixture(t, label, entries) {
  const root = mkdtempSync(join(tmpdir(), `tokenrank-md-${label}-`));
  const home = join(root, 'home');
  const syncDir = join(home, '.tokenrank');
  const upstreamDir = join(root, 'upstream');
  mkdirSync(home, { recursive: true });
  const { db, dbPath } = makeDb(upstreamDir, entries);
  t.after(() => {
    try { db.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, syncDir, db, dbPath };
}

const ack = options => Response.json({ ok: true, accepted: JSON.parse(options.body).days.length });

test('machineFingerprint is deterministic SHA-256 hex, sensitive to inputs, and never embeds raw machine strings', () => {
  const base = { hostname: 'secret-host-a', platform: 'win32', arch: 'x64', home: 'C:\\Users\\alice', machineId: 'guid-aaa-111' };
  const fp1 = machineFingerprint(base);
  const fp2 = machineFingerprint({ ...base });
  assert.match(fp1, /^[0-9a-f]{64}$/);
  assert.equal(fp1, fp2);
  assert.notEqual(fp1, machineFingerprint({ ...base, hostname: 'secret-host-b' }));
  assert.notEqual(fp1, machineFingerprint({ ...base, platform: 'darwin' }));
  assert.notEqual(fp1, machineFingerprint({ ...base, arch: 'arm64' }));
  assert.notEqual(fp1, machineFingerprint({ ...base, home: 'C:\\Users\\bob' }));
  assert.notEqual(fp1, machineFingerprint({ ...base, machineId: 'guid-bbb-222' }));
  for (const raw of [base.hostname, base.home, base.machineId]) {
    assert.equal(fp1.includes(raw), false);
  }
});

test('two independent machines sharing one token get distinct device_ids; rank status exposes device_id and 8-char device_short_id', async t => {
  const machineA = makeEnvFixture(t, 'a', [{ day: '2025-05-01', total: 200 }]);
  const machineB = makeEnvFixture(t, 'b', [{ day: '2025-05-01', total: 350 }]);
  const reports = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const parsed = JSON.parse(body);
      reports.push({ auth: req.headers.authorization, body: parsed });
      res.end(JSON.stringify({ ok: true, accepted: parsed.days.length }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;

  const envA = { ...process.env, HOME: machineA.home, USERPROFILE: machineA.home };
  const envB = { ...process.env, HOME: machineB.home, USERPROFILE: machineB.home };

  await exec(process.execPath, [CLI, 'connect', origin, TEST_TOKEN, '--db', machineA.dbPath], { env: envA });
  await exec(process.execPath, [CLI, 'connect', origin, TEST_TOKEN, '--db', machineB.dbPath], { env: envB });

  const cfgA = readConfig(machineA.syncDir);
  const cfgB = readConfig(machineB.syncDir);
  assert.ok(cfgA.device_id);
  assert.ok(cfgB.device_id);
  assert.notEqual(cfgA.device_id, cfgB.device_id);
  assert.ok(cfgA.machine_fingerprint);
  assert.ok(cfgB.machine_fingerprint);
  assert.notEqual(cfgA.machine_fingerprint, cfgB.machine_fingerprint);

  assert.equal(reports.length, 2);
  assert.equal(reports[0].auth, `Bearer ${TEST_TOKEN}`);
  assert.equal(reports[1].auth, `Bearer ${TEST_TOKEN}`);
  assert.equal(reports[0].body.device_id, cfgA.device_id);
  assert.equal(reports[1].body.device_id, cfgB.device_id);

  // Verify rank status includes device_id and 8-char device_short_id (and null when unconnected).
  const statusA = JSON.parse((await exec(process.execPath, [CLI, 'rank', 'status'], { env: envA })).stdout);
  const statusB = JSON.parse((await exec(process.execPath, [CLI, 'rank', 'status'], { env: envB })).stdout);
  assert.equal(statusA.device_id, cfgA.device_id);
  assert.equal(statusA.device_short_id, cfgA.device_id.slice(0, 8));
  assert.equal(statusB.device_id, cfgB.device_id);
  assert.equal(statusB.device_short_id, cfgB.device_id.slice(0, 8));
  assert.notEqual(statusA.device_short_id, statusB.device_short_id);
  assert.equal(statusA.machine_fingerprint, undefined);

  const emptyRoot = mkdtempSync(join(tmpdir(), 'tokenrank-md-empty-'));
  t.after(() => rmSync(emptyRoot, { recursive: true, force: true }));
  const emptyStatus = JSON.parse((await exec(process.execPath, [CLI, 'rank', 'status'], {
    env: { ...process.env, HOME: emptyRoot, USERPROFILE: emptyRoot },
  })).stdout);
  assert.equal(emptyStatus.device_id, null);
  assert.equal(emptyStatus.device_short_id, null);
});

test('copying config.json to a different machineFingerprint auto-rotates device_id, clears synced_days, and uploads full=true without overwriting old device', async t => {
  const machineA = makeEnvFixture(t, 'clone-a', [{ day: '2025-05-01', total: 200 }]);
  const machineB = makeEnvFixture(t, 'clone-b', [
    { day: '2025-05-01', total: 500 },
    { day: '2025-05-02', total: 600 },
  ]);
  const fpA = machineFingerprint({ hostname: 'host-a', platform: 'win32', arch: 'x64', home: '/a', machineId: 'id-a' });
  const fpB = machineFingerprint({ hostname: 'host-b', platform: 'darwin', arch: 'arm64', home: '/b', machineId: 'id-b' });

  const sent = [];
  const fetcher = async (url, options) => {
    assert.equal(url, 'https://rank.test/report');
    const body = JSON.parse(options.body);
    sent.push(body);
    return ack(options);
  };

  // Initial sync on Machine A
  writeConfig({
    server: 'https://rank.test',
    token: TEST_TOKEN,
    device_id: 'device-aaa-1111',
    machine_fingerprint: fpA,
    db_path: machineA.dbPath,
  }, machineA.syncDir);
  await sync({ dir: machineA.syncDir, fetcher, fingerprint: fpA });
  const savedA = readConfig(machineA.syncDir);
  assert.equal(savedA.device_id, 'device-aaa-1111');
  assert.equal(savedA.protocol_version, 2);
  assert.equal(savedA.initial_sync_pending, false);
  assert.ok(savedA.synced_days['2025-05-01']);

  // Clone Machine A's config.json onto Machine B (pointing to B's local DB, with replace_pending stale flag)
  const clonedConfig = { ...savedA, db_path: machineB.dbPath, replace_pending: true };
  writeConfig(clonedConfig, machineB.syncDir);

  // Dry run on Machine B rotates in memory with full=true, without touching config.json on disk
  const beforeCloneBytes = readFileSync(join(machineB.syncDir, 'config.json'));
  const dry = await sync({ dir: machineB.syncDir, dryRun: true, fingerprint: fpB, fetcher: () => { throw new Error('no network'); } });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.reports[0].full, true);
  assert.notEqual(dry.reports[0].device_id, 'device-aaa-1111');
  assert.equal(dry.reports[0].days.length, 2);
  assert.deepEqual(readFileSync(join(machineB.syncDir, 'config.json')), beforeCloneBytes);

  // Real sync on Machine B auto-rotates, clears synced_days & replace_pending, uploads full=true with new device_id
  const logs = [];
  const resB = await sync({ dir: machineB.syncDir, fetcher, fingerprint: fpB, log: m => logs.push(m) });
  assert.equal(resB.ok, true);
  assert.equal(resB.accepted, 2);
  const savedB = readConfig(machineB.syncDir);
  assert.notEqual(savedB.device_id, 'device-aaa-1111');
  assert.equal(savedB.machine_fingerprint, fpB);
  assert.equal(savedB.replace_pending, false);
  assert.equal(savedB.initial_sync_pending, false);
  assert.deepEqual(Object.keys(savedB.synced_days).sort(), ['2025-05-01', '2025-05-02']);

  const uploadB = sent.at(-1);
  assert.equal(uploadB.device_id, savedB.device_id);
  assert.notEqual(uploadB.device_id, 'device-aaa-1111');
  assert.equal(uploadB.full, true);
  assert.equal(uploadB.replace, undefined);
  assert.equal(uploadB.days.length, 2);
  // Log mentions 8-char short device id, never the connect token or raw fingerprint
  assert.ok(logs.some(line => line.includes(savedB.device_id.slice(0, 8))));
  assert.ok(logs.every(line => !line.includes(TEST_TOKEN) && !line.includes(fpB)));
});

test('legacy config without machine_fingerprint keeps device_id and backfills machine_fingerprint smoothly', async t => {
  const f = makeEnvFixture(t, 'legacy', [{ day: '2025-05-01', total: 200 }]);
  const fp = machineFingerprint({ hostname: 'legacy-host', platform: 'linux', arch: 'x64', home: '/home/u', machineId: 'mid-1' });
  const legacyCfg = {
    server: 'https://rank.test',
    token: TEST_TOKEN,
    device_id: 'legacy-device-keep-me',
    db_path: f.dbPath,
    protocol_version: 2,
    initial_sync_pending: false,
    synced_days: { '2025-05-01': 'stale-hash' },
  };

  // Unit check on ensureDeviceIdentity
  const idResult = ensureDeviceIdentity(legacyCfg, { fingerprint: fp });
  assert.equal(idResult.rotated, false);
  assert.equal(idResult.upgraded, true);
  assert.equal(idResult.config.device_id, 'legacy-device-keep-me');
  assert.equal(idResult.config.machine_fingerprint, fp);
  assert.deepEqual(idResult.config.synced_days, { '2025-05-01': 'stale-hash' });

  // End-to-end check via sync()
  writeConfig(legacyCfg, f.syncDir);
  const sent = [];
  await sync({
    dir: f.syncDir,
    fingerprint: fp,
    fetcher: async (_, options) => {
      sent.push(JSON.parse(options.body));
      return ack(options);
    },
  });
  const after = readConfig(f.syncDir);
  assert.equal(after.device_id, 'legacy-device-keep-me');
  assert.equal(after.machine_fingerprint, fp);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].device_id, 'legacy-device-keep-me');
  assert.equal(sent[0].full, false);
});

test('connect --new-device rotates device_id, resets synced_days, and uploads full=true', async t => {
  const f = makeEnvFixture(t, 'new-dev', [{ day: '2025-05-01', total: 300 }]);
  const reports = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      reports.push(parsed);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, accepted: parsed.days.length }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, HOME: f.home, USERPROFILE: f.home };

  await exec(process.execPath, [CLI, 'connect', origin, TEST_TOKEN, '--db', f.dbPath], { env });
  const firstCfg = readConfig(f.syncDir);
  assert.equal(reports.length, 1);

  // Re-connect with --new-device rotates device_id and forces full re-upload
  const { stdout } = await exec(process.execPath, [CLI, 'connect', origin, TEST_TOKEN, '--db', f.dbPath, '--new-device'], { env });
  const secondCfg = readConfig(f.syncDir);
  assert.notEqual(secondCfg.device_id, firstCfg.device_id);
  assert.equal(reports.length, 2);
  assert.equal(reports[1].device_id, secondCfg.device_id);
  assert.equal(reports[1].full, true);
  assert.equal(stdout.includes(secondCfg.device_id.slice(0, 8)), true);
  assert.equal(stdout.includes(TEST_TOKEN), false);

  // Simulated cloned config.json from another machine: CLI connect rotates device_id and logs notice with 8-char short id only
  writeConfig({ ...secondCfg, machine_fingerprint: '0'.repeat(64) }, f.syncDir);
  const clonedRun = await exec(process.execPath, [CLI, 'connect', origin, TEST_TOKEN, '--db', f.dbPath], { env });
  const thirdCfg = readConfig(f.syncDir);
  assert.notEqual(thirdCfg.device_id, secondCfg.device_id);
  assert.equal(reports.length, 3);
  assert.equal(reports[2].device_id, thirdCfg.device_id);
  assert.equal(reports[2].full, true);
  assert.match(clonedRun.stdout, /另一台电脑/);
  assert.equal(clonedRun.stdout.includes(thirdCfg.device_id.slice(0, 8)), true);
  assert.equal(clonedRun.stdout.includes(TEST_TOKEN), false);

  // --help documents --new-device and multi-device reporting
  const helpOut = (await exec(process.execPath, [CLI, '--help'], { env })).stdout;
  assert.match(helpOut, /--new-device/);
  assert.match(helpOut, /多台电脑/);
});

test('HTTP 409 FULL_SYNC_REQUIRED triggers single automatic full retry; repeated 409 or other 409 fails cleanly', async t => {
  const f = makeEnvFixture(t, '409', [
    { day: '2025-05-01', total: 190 },
    { day: '2025-05-02', total: 290 },
  ]);
  const fp = machineFingerprint({ hostname: 'host-409', platform: 'win32', arch: 'x64', home: '/h', machineId: 'm-409' });

  // First do a normal sync so both days are checkpointed and protocol_version=2, initial_sync_pending=false
  writeConfig({
    server: 'https://rank.test',
    token: TEST_TOKEN,
    device_id: 'dev-409-test',
    machine_fingerprint: fp,
    db_path: f.dbPath,
  }, f.syncDir);
  await sync({ dir: f.syncDir, fingerprint: fp, fetcher: async (_, o) => ack(o) });
  assert.equal(readConfig(f.syncDir).initial_sync_pending, false);

  // Modify only day 2 so next sync is incremental (1 day, full=false)
  f.db.prepare("UPDATE events SET total_tokens = 390 WHERE ts = ?").run(Date.parse('2025-05-02T12:00:00Z'));

  const seen = [];
  const logs = [];
  const res = await sync({
    dir: f.syncDir,
    fingerprint: fp,
    log: m => logs.push(m),
    fetcher: async (_, options) => {
      const body = JSON.parse(options.body);
      seen.push(body);
      if (seen.length === 1) {
        return Response.json({ ok: false, code: 'FULL_SYNC_REQUIRED', error: 'full sync required' }, { status: 409 });
      }
      return ack(options);
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.accepted, 2);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].full, false);
  assert.equal(seen[0].days.length, 1);
  assert.equal(seen[1].full, true);
  assert.equal(seen[1].days.length, 2);
  assert.equal(readConfig(f.syncDir).initial_sync_pending, false);
  assert.equal(Object.keys(readConfig(f.syncDir).synced_days).length, 2);

  // Repeated 409 FULL_SYNC_REQUIRED must NOT retry infinitely (exactly 2 requests: initial + 1 full retry)
  f.db.prepare("UPDATE events SET total_tokens = 490 WHERE ts = ?").run(Date.parse('2025-05-02T12:00:00Z'));
  let attempts = 0;
  await assert.rejects(
    sync({
      dir: f.syncDir,
      fingerprint: fp,
      fetcher: async () => {
        attempts++;
        return Response.json({ ok: false, code: 'FULL_SYNC_REQUIRED' }, { status: 409 });
      },
    }),
    /HTTP 409/,
  );
  assert.equal(attempts, 2);
  assert.equal(readConfig(f.syncDir).initial_sync_pending, true);

  // Non-FULL_SYNC_REQUIRED 409 fails immediately without retry
  let otherAttempts = 0;
  await assert.rejects(
    sync({
      dir: f.syncDir,
      fingerprint: fp,
      fetcher: async () => {
        otherAttempts++;
        return new Response('conflict', { status: 409 });
      },
    }),
    /HTTP 409/,
  );
  assert.equal(otherAttempts, 1);
});

test('machine_fingerprint and raw host identity never appear in outbound /report payload', async t => {
  const f = makeEnvFixture(t, 'privacy', [{ day: '2025-05-01', total: 190 }]);
  const rawHost = 'PRIVATE-WORKSTATION-999';
  const rawHome = 'C:\\Users\\PrivateAlice';
  const rawMachineId = 'SECRET-MACHINE-GUID-999';
  const fp = machineFingerprint({ hostname: rawHost, platform: 'win32', arch: 'x64', home: rawHome, machineId: rawMachineId });
  writeConfig({
    server: 'https://rank.test',
    token: TEST_TOKEN,
    device_id: 'dev-privacy-1',
    machine_fingerprint: fp,
    db_path: f.dbPath,
  }, f.syncDir);

  let rawBody = '';
  let parsedBody = null;
  await sync({
    dir: f.syncDir,
    fingerprint: fp,
    fetcher: async (_, options) => {
      rawBody = options.body;
      parsedBody = JSON.parse(rawBody);
      return ack(options);
    },
  });

  assert.equal('machine_fingerprint' in parsedBody, false);
  assert.equal(rawBody.includes('machine_fingerprint'), false);
  assert.equal(rawBody.includes(fp), false);
  assert.equal(rawBody.includes(rawHost), false);
  assert.equal(rawBody.includes(rawHome), false);
  assert.equal(rawBody.includes(rawMachineId), false);
  assert.equal(rawBody.includes(TEST_TOKEN), false);
  // Confirm config.json stored machine_fingerprint locally only
  assert.equal(readConfig(f.syncDir).machine_fingerprint, fp);
});
