import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import {
  TOOL_NAME,
  DEFAULT_MODEL,
  collectFreehandMcpDays,
  discoverFreehandMcpDirs,
  resolveModel,
  estimateTokens,
  isSyntheticClient,
} from '../sync/freehand-mcp.js';
import { writeConfig } from '../sync/config.js';
import { sync } from '../sync/report.js';

function makeTemp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tokenrank-freehand-mcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function callRecord({
  id,
  t = '2026-12-15T10:00:00.000Z',
  client = 'Google',
  tool = 'bash',
  tokens = { input: 120, output: 30 },
  model,
  args = { command: 'ls' },
  text = 'ok',
  reqMeta,
  resMeta,
} = {}) {
  return {
    ...(id !== undefined ? { id } : {}),
    t,
    session: 's1',
    grant: 'g1',
    client,
    tool,
    outcome: 'ok',
    ms: 15,
    chars: text.length,
    ...(tokens !== null ? { tokens } : {}),
    ...(model !== undefined ? { model } : {}),
    request: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: tool, arguments: args, ...(reqMeta ? { _meta: reqMeta } : {}) },
    },
    response: {
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text }], ...(resMeta ? { _meta: resMeta } : {}) },
    },
  };
}

test('resolveModel extracts concrete model names and defaults unattributed calls to gemini-web', () => {
  assert.equal(resolveModel(callRecord({ client: 'Google' })), DEFAULT_MODEL);
  assert.equal(resolveModel(callRecord({ client: 'Gemini' })), DEFAULT_MODEL);
  assert.equal(resolveModel(callRecord({ client: 'unknown' })), DEFAULT_MODEL);
  assert.equal(resolveModel(callRecord({ client: 'gemini-app' })), DEFAULT_MODEL);
  assert.equal(resolveModel(callRecord({ model: 'auto', client: 'Google' })), DEFAULT_MODEL);

  // Explicit model fields take top priority.
  assert.equal(resolveModel(callRecord({ model: 'gemini-4-hydrogen', client: 'Google' })), 'gemini-4-hydrogen');
  assert.equal(resolveModel(callRecord({ reqMeta: { model: 'gemini-4-neon' }, client: 'Google' })), 'gemini-4-neon');
  assert.equal(resolveModel(callRecord({ resMeta: { model: 'gemini-3.8-flash' }, client: 'Google' })), 'gemini-3.8-flash');

  // Delegated freehand_run extracts the underlying CLI model from its meter footer.
  assert.equal(
    resolveModel(callRecord({
      tool: 'freehand_run',
      client: 'Google',
      text: 'Task finished.\n\n[freehand] completed | model gpt-6.1-sol | tool calls 3 | tokens in 1,200 (cached 800) out 300 | $0.0120\n[exit 0, 4.2s]',
    })),
    'gpt-6.1-sol',
  );

  // Concrete model identifier passed as client name is preserved.
  assert.equal(resolveModel(callRecord({ client: 'gemini-4-argon' })), 'gemini-4-argon');
  assert.equal(resolveModel(callRecord({ client: 'anthropic/claude-opus-5-5' })), 'anthropic/claude-opus-5-5');

  // Synthetic self-check clients are recognized.
  assert.equal(isSyntheticClient('FreeHand public-check'), true);
  assert.equal(isSyntheticClient('smoke-test'), true);
  assert.equal(isSyntheticClient('Google'), false);
});

test('collectFreehandMcpDays splits Beijing days, deduplicates rotated logs, estimates legacy rows, and skips public-check', (t) => {
  const root = makeTemp(t);
  const rotated = [
    // Beijing 2026-12-14 23:59:00
    callRecord({ id: '0000000000000001', t: '2026-12-14T15:59:00.000Z', client: 'Google', tokens: { input: 100, output: 20 } }),
    // Duplicate across rotation boundary
    callRecord({ id: '0000000000000002', t: '2026-12-14T16:01:00.000Z', client: 'Google', tokens: { input: 200, output: 50 } }),
    // Synthetic deployment self-check must be ignored
    callRecord({ id: '0000000000000099', t: '2026-12-14T16:02:00.000Z', client: 'FreeHand public-check', tokens: { input: 999, output: 999 } }),
  ];
  const active = [
    // Same id as rotated[1]: counted once on Beijing 2026-12-15
    callRecord({ id: '0000000000000002', t: '2026-12-14T16:01:00.000Z', client: 'Google', tokens: { input: 200, output: 50 } }),
    // Delegated freehand_run with explicit model in output
    callRecord({
      id: '0000000000000003',
      t: '2026-12-15T02:00:00.000Z',
      client: 'Google',
      tool: 'freehand_run',
      tokens: { input: 300, output: 100 },
      text: 'done\n\n[freehand] ok | model claude-opus-5-5 | tool calls 1 | tokens in 300 (cached 0) out 100 | $0.0100',
    }),
    // Legacy row without `tokens` object: estimated from arguments + response text
    callRecord({
      id: '0000000000000004',
      t: '2026-12-15T03:00:00.000Z',
      client: 'Google',
      tokens: null,
      args: { path: 'README.md' },
      text: '中文内容ABCD',
    }),
  ];
  writeFileSync(join(root, 'calls.jsonl.1'), rotated.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(
    join(root, 'calls.jsonl'),
    active.map((r) => JSON.stringify(r)).join('\n') + '\n{"id":"torn-line-at-eof"',
  );

  const expectedLegacyIn = estimateTokens('中文内容ABCD');
  const expectedLegacyOut = estimateTokens(JSON.stringify({ path: 'README.md' }));
  const days = collectFreehandMcpDays({ dirs: [root], now: Date.parse('2026-12-16T00:00:00Z') });

  assert.equal(days.length, 2);
  assert.deepEqual(days[0], {
    day: '2026-12-14',
    tokens: 120,
    input_tokens: 100,
    output_tokens: 20,
    cache_read: 0,
    cache_write: 0,
    requests: 1,
    models: [['gemini-web', 120]],
    tools: [[TOOL_NAME, 120]],
    tool_models: [[TOOL_NAME, 'gemini-web', 120]],
  });

  const dec15Web = 250 + expectedLegacyIn + expectedLegacyOut;
  const dec15Total = dec15Web + 400;
  assert.equal(days[1].day, '2026-12-15');
  assert.equal(days[1].tokens, dec15Total);
  assert.equal(days[1].input_tokens, 200 + 300 + expectedLegacyIn);
  assert.equal(days[1].output_tokens, 50 + 100 + expectedLegacyOut);
  assert.equal(days[1].requests, 3);
  assert.deepEqual(days[1].tools, [[TOOL_NAME, dec15Total]]);
  assert.deepEqual(days[1].models, [['claude-opus-5-5', 400], ['gemini-web', dec15Web]]);
  assert.deepEqual(days[1].tool_models, [
    [TOOL_NAME, 'claude-opus-5-5', 400],
    [TOOL_NAME, 'gemini-web', dec15Web],
  ]);
});

test('collectFreehandMcpDays backfills rotated-out historical days from usage.json without double counting active log days', (t) => {
  const root = makeTemp(t);
  writeFileSync(
    join(root, 'calls.jsonl'),
    JSON.stringify(callRecord({ id: '0000000000000010', t: '2026-12-15T09:00:00.000Z', client: 'Google', tokens: { input: 80, output: 20 } })) + '\n',
  );
  writeFileSync(
    join(root, 'usage.json'),
    JSON.stringify({
      tokensByDay: {
        '2026-12-10': {
          Google: { input: 500, output: 100, calls: 4 },
          'FreeHand public-check': { input: 900, output: 900, calls: 2 },
        },
        '2026-12-11': {
          'gemini-4-neon': { input: 300, output: 50, calls: 2 },
        },
        // Covered by calls.jsonl: must NOT be added again
        '2026-12-15': {
          Google: { input: 8000, output: 2000, calls: 50 },
        },
      },
    }),
  );

  const days = collectFreehandMcpDays({ dirs: [root], now: Date.parse('2026-12-16T00:00:00Z') });
  assert.deepEqual(days.map((d) => [d.day, d.tokens, d.requests, d.models]), [
    ['2026-12-10', 600, 4, [['gemini-web', 600]]],
    ['2026-12-11', 350, 2, [['gemini-4-neon', 350]]],
    ['2026-12-15', 100, 1, [['gemini-web', 100]]],
  ]);
});

test('discoverFreehandMcpDirs finds platform layouts and deduplicates MCP_DATA_DIR', (t) => {
  const home = makeTemp(t);
  const winData = join(home, 'AppData', 'Local', 'FreeHand', 'data');
  mkdirSync(winData, { recursive: true });
  writeFileSync(join(winData, 'usage.json'), '{"tokensByDay":{}}');

  const foundWin = discoverFreehandMcpDirs({
    home,
    platform: 'win32',
    env: { LOCALAPPDATA: join(home, 'AppData', 'Local'), MCP_DATA_DIR: winData },
  });
  assert.equal(foundWin.length, 1);

  const nixData = join(home, '.freehand', 'data');
  mkdirSync(nixData, { recursive: true });
  writeFileSync(join(nixData, 'calls.jsonl'), '');
  assert.equal(discoverFreehandMcpDirs({ home, platform: 'linux', env: {} }).length, 1);
  assert.equal(discoverFreehandMcpDirs({ home, platform: 'darwin', env: {} }).length, 1);
});

test('sync merges Freehand Local MCP usage into upload batches and honors TOKENRANK_FREEHAND_MCP_DISABLE', async (t) => {
  const root = makeTemp(t);
  const keys = [
    'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'MCP_DATA_DIR',
    'TOKENRANK_OORT_DISABLE', 'TOKENRANK_EXTRA_DISABLE', 'TOKENRANK_TRAE_DISABLE',
    'TOKENRANK_CODEBUDDY_DISABLE', 'TOKENRANK_DEVIN_DISABLE', 'TOKENRANK_FREEHAND_MCP_DISABLE',
    'TOKENRANK_OFFLINE', 'TOKENMETER_OFFLINE',
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const home = join(root, 'home'), mcpDir = join(root, 'mcp-data'), syncDir = join(root, 'sync');
  mkdirSync(mcpDir, { recursive: true });
  writeFileSync(
    join(mcpDir, 'calls.jsonl'),
    [
      callRecord({ id: 'a000000000000001', t: '2026-12-15T04:00:00.000Z', client: 'Google', tokens: { input: 400, output: 100 } }),
      callRecord({ id: 'a000000000000002', t: '2026-12-15T05:00:00.000Z', client: 'Google', model: 'gemini-4-hydrogen', tokens: { input: 200, output: 50 } }),
    ].map((r) => JSON.stringify(r)).join('\n') + '\n',
  );

  const dbPath = join(root, 'tokenmeter.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE events(ts INTEGER, tool TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cached_input INTEGER, cache_write INTEGER, total_tokens INTEGER);
    INSERT INTO events VALUES(${Date.parse('2026-12-15T01:00:00.000Z')}, 'codex', 'gpt-test', 600, 400, 0, 0, 1000);`);
  db.close();

  writeConfig({ server: 'https://rank.test', token: 'a'.repeat(32), device_id: 'dev-freehand', db_path: dbPath }, syncDir);

  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.APPDATA = join(home, 'AppData', 'Roaming');
  process.env.LOCALAPPDATA = join(home, 'AppData', 'Local');
  process.env.MCP_DATA_DIR = mcpDir;
  process.env.TOKENRANK_OORT_DISABLE = '1';
  process.env.TOKENRANK_EXTRA_DISABLE = '1';
  process.env.TOKENRANK_TRAE_DISABLE = '1';
  process.env.TOKENRANK_CODEBUDDY_DISABLE = '1';
  process.env.TOKENRANK_DEVIN_DISABLE = '1';
  delete process.env.TOKENRANK_FREEHAND_MCP_DISABLE;
  delete process.env.TOKENRANK_OFFLINE;
  delete process.env.TOKENMETER_OFFLINE;

  const before = readFileSync(join(mcpDir, 'calls.jsonl'));
  const sent = [];
  const res = await sync({
    dir: syncDir,
    now: Date.parse('2026-12-15T12:00:00.000Z'),
    fetcher: async (url, opts) => {
      assert.equal(url, 'https://rank.test/report');
      const body = JSON.parse(opts.body);
      sent.push(body);
      return Response.json({ ok: true, accepted: body.days.length });
    },
  });
  assert.equal(res.accepted, 1);
  const uploaded = sent[0].days[0];
  assert.equal(uploaded.day, '2026-12-15');
  assert.equal(uploaded.tokens, 1750);
  assert.equal(uploaded.requests, 3);
  assert.deepEqual(uploaded.tools, [['codex', 1000], [TOOL_NAME, 750]]);
  assert.deepEqual(uploaded.models, [['gpt-test', 1000], ['gemini-web', 500], ['gemini-4-hydrogen', 250]]);
  assert.deepEqual(uploaded.tool_models, [
    ['codex', 'gpt-test', 1000],
    [TOOL_NAME, 'gemini-web', 500],
    [TOOL_NAME, 'gemini-4-hydrogen', 250],
  ]);
  assert.deepEqual(readFileSync(join(mcpDir, 'calls.jsonl')), before);

  process.env.TOKENRANK_FREEHAND_MCP_DISABLE = '1';
  const preview = await sync({ dir: syncDir, dryRun: true, full: true, now: Date.parse('2026-12-15T12:00:00.000Z') });
  assert.equal(preview.reports[0].days[0].tokens, 1000);
});
