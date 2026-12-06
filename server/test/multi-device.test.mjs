import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.js';
import { beijingDay, beijingDaysAgo } from '../src/lib.js';
import { storeTotalReport } from '../src/report.js';
import { heartbeat, syncHealth, LATEST_CLIENT } from '../src/sync-health.js';
import { calendarReport } from '../src/history.js';
import { loadAchievements, prepareAchievementDisplay, confirmAchievementDisplay } from '../src/achievements.js';
import { reserveReminder, trackReminderFailure, runReminders } from '../src/reminders.js';
import { createFeishuService, connectCard } from '../src/feishu.js';

function createFixture(t, { schemaSql } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql ?? readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  function prepare(sql) {
    let values = [];
    const params = () => Object.fromEntries(values.map((v, i) => [String(i + 1), v]));
    const stmt = db.prepare(sql);
    const isSelect = stmt.columns().length > 0;
    return {
      sql,
      _select: isSelect,
      bind(...args) { values = args; return this; },
      async first() { return stmt.get(params()) ?? null; },
      async all() { return { results: stmt.all(params()) }; },
      _run() {
        const r = stmt.run(params());
        return { meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } };
      },
      async run() { return this._run(); },
    };
  }
  const env = {
    PUBLIC_BASE_URL: 'https://rank.test',
    FEISHU_APP_ID: 'cli_test',
    FEISHU_APP_SECRET: 'secret_test',
    FEISHU_VERIFICATION_TOKEN: 'v_test',
    WX_REMINDERS_ENABLED: '1',
    WX_APPID: 'wx_app',
    WX_APPSECRET: 'wx_secret',
    WX_REMINDER_TEMPLATES: JSON.stringify({
      daily: { template_id: 'w'.repeat(43), fields: { thing2: 'title', thing3: 'summary', time5: 'time' } },
      sync_error: { template_id: 'e'.repeat(43), fields: { thing1: 'reason', thing2: 'platform', number3: 'duration', time4: 'time' } },
    }),
    DB: {
      prepare,
      async batch(stmts) {
        db.exec('BEGIN');
        try {
          const out = [];
          for (const s of stmts) out.push(s._select ? await s.all() : s._run());
          db.exec('COMMIT');
          return out;
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      },
    },
  };
  const now = Date.now();
  for (const [id, openid, nick] of [[1, 'feishu:ou_multi_1', '多端玩家'], [2, 'private-user-2', '单端玩家']]) {
    db.prepare('INSERT INTO users(id,openid,nickname,avatar_path,created_at,updated_at) VALUES(?,?,?,?,?,?)')
      .run(id, openid, nick, `${id}.png`, now, now);
    db.prepare('INSERT INTO connect_tokens(token,user_id,created_at) VALUES(?,?,?)')
      .run(`tok${String(id).repeat(29)}`, id, now);
    db.prepare('INSERT INTO mp_sessions(token,user_id,expires_at) VALUES(?,?,?)')
      .run(`sess-${id}`, id, now + 86_400_000);
  }
  db.prepare("INSERT INTO rank_groups(id,name,owner_user_id,group_openid_hash,created_at) VALUES('g1','测试群',1,'ghash-1',?)").run(now);
  db.prepare("INSERT INTO rank_group_members(group_id,user_id,joined_at,hidden) VALUES('g1',1,?,0),('g1',2,?,0)").run(now, now);

  const req = async (path, { uid = 1, method = 'GET', body = null, token = null } = {}) => {
    const auth = token ?? (uid ? `sess-${uid}` : null);
    const res = await worker.fetch(new Request(`https://rank.test${path}`, {
      method: body && method === 'GET' ? 'POST' : method,
      headers: {
        'content-type': 'application/json',
        ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }), env);
    return { status: res.status, data: await res.json() };
  };
  const report = (body, uid = 1, ts = Date.now()) =>
    storeTotalReport(env, { user_id: uid, token: `tok${String(uid).repeat(29)}` }, body, ts);
  const hb = (body, uid = 1, ts = Date.now()) =>
    heartbeat(new Request('https://rank.test/agent/heartbeat', {
      method: 'POST',
      headers: { authorization: `Bearer tok${String(uid).repeat(29)}` },
      body: JSON.stringify(body),
    }), env, ts);

  return { db, env, req, report, hb };
}

const makeDay = (day, { tokens, input = tokens, output = 0, cacheRead = 0, cacheWrite = 0, requests = 1, models = [], tools = [], tool_models, cost, credits }) => ({
  day,
  tokens,
  input_tokens: input,
  output_tokens: output,
  cache_read: cacheRead,
  cache_write: cacheWrite,
  requests,
  models,
  tools,
  ...(tool_models !== undefined ? { tool_models } : {}),
  ...(cost !== undefined ? { cost } : {}),
  ...(credits !== undefined ? { credits } : {}),
});

test('two devices uploading same & different days sum cleanly across all read APIs, achievements, syncHealth, feishu, and leak zero device_id publicly', async (t) => {
  const f = createFixture(t);
  const now = Date.now();
  const today = beijingDay(now);
  const yesterday = beijingDaysAgo(1, now);
  const twoDaysAgo = beijingDaysAgo(2, now);

  const devA = 'devwin11-aaaa-4000-8000-000000000001';
  const devB = 'devmac22-bbbb-4000-8000-000000000002';
  const devC = 'devnop33-cccc-4000-8000-000000000003';

  // Device A (Windows) uploads today + yesterday with newer clock (now - 1000)
  const resA = await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: devA, source_at: now - 1000, client_version: '0.2.36', collector_version: '1.9.0',
    full: true, complete: true,
    days: [
      makeDay(yesterday, {
        tokens: 60_000_000, input: 40_000_000, output: 10_000_000, cacheRead: 10_000_000, requests: 30,
        models: [['claude-sonnet-4.5', 60_000_000]], tools: [['claude-code', 60_000_000]],
        tool_models: [['claude-code', 'claude-sonnet-4.5', 60_000_000]],
        cost: { basis: 'token_watcher_api_estimate', currency: 'USD', usd_micros: 1_500_000, models: [['claude-sonnet-4.5', 1_500_000]], unpriced_models: [], unpriced_tokens: 0 },
        credits: { total: 2.25, tools: [['trae', 2.25]], models: [['claude-sonnet-4.5', 2.25]], tool_models: [['trae', 'claude-sonnet-4.5', 2.25]] },
      }),
      makeDay(today, {
        tokens: 50_000_000, input: 30_000_000, output: 10_000_000, cacheRead: 10_000_000, requests: 20,
        models: [['claude-sonnet-4.5', 50_000_000]], tools: [['claude-code', 50_000_000]],
        tool_models: [['claude-code', 'claude-sonnet-4.5', 50_000_000]],
        cost: { basis: 'token_watcher_api_estimate', currency: 'USD', usd_micros: 1_000_000, models: [['claude-sonnet-4.5', 1_000_000]], unpriced_models: [], unpriced_tokens: 0 },
        credits: { total: 1.5, tools: [['trae', 1.5]], models: [['claude-sonnet-4.5', 1.5]], tool_models: [['trae', 'claude-sonnet-4.5', 1.5]] },
      }),
    ],
  }, 1, now - 1000);
  assert.equal(resA.status, 200);

  // Device B (macOS) uploads today + twoDaysAgo with SLOWER clock (now - 5000 < Device A's source_at)
  // to also verify multi-device clock skew never drops upload day or blocks Device B!
  const resB = await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: devB, source_at: now - 5000, client_version: '0.2.36', collector_version: '1.9.0',
    full: true, complete: true,
    days: [
      makeDay(twoDaysAgo, {
        tokens: 20_000_000, input: 15_000_000, output: 5_000_000, requests: 10,
        models: [['gpt-5.2', 20_000_000]], tools: [['codex', 20_000_000]],
        tool_models: [['codex', 'gpt-5.2', 20_000_000]],
        cost: { basis: 'token_watcher_api_estimate', currency: 'USD', usd_micros: 500_000, models: [['gpt-5.2', 500_000]], unpriced_models: [], unpriced_tokens: 0 },
        credits: { total: 0.5, tools: [['qoder', 0.5]], models: [['gpt-5.2', 0.5]], tool_models: [['qoder', 'gpt-5.2', 0.5]] },
      }),
      makeDay(today, {
        tokens: 70_000_000, input: 40_000_000, output: 20_000_000, cacheRead: 10_000_000, requests: 40,
        models: [['claude-sonnet-4.5', 30_000_000], ['gpt-5.2', 40_000_000]], tools: [['codex', 70_000_000]],
        tool_models: [['codex', 'claude-sonnet-4.5', 30_000_000], ['codex', 'gpt-5.2', 40_000_000]],
        cost: { basis: 'token_watcher_api_estimate', currency: 'USD', usd_micros: 2_000_000, models: [['gpt-5.2', 2_000_000]], unpriced_models: [], unpriced_tokens: 0 },
        credits: { total: 2.75, tools: [['trae', 1.25], ['qoder', 1.5]], models: [['gpt-5.2', 2.75]], tool_models: [['trae', 'gpt-5.2', 1.25], ['qoder', 'gpt-5.2', 1.5]] },
      }),
    ],
  }, 1, now - 500);
  assert.equal(resB.status, 200);

  // Heartbeats for Device A (win32) and Device B (darwin)
  assert.equal((await f.hb({ v: 1, device_id: devA, client_version: '0.2.36', collector_version: '1.9.0', platform: 'win32', state: 'uploaded', checked_at: now - 400, event_at: now - 400 }, 1, now - 400)).status, 200);
  assert.equal((await f.hb({ v: 1, device_id: devB, client_version: '0.2.36', collector_version: '1.9.0', platform: 'darwin', state: 'idle', checked_at: now - 800, event_at: now - 800 }, 1, now - 800)).status, 200);

  // User 2 single device for leaderboard comparison
  assert.equal((await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: 'devuser2-0000', source_at: now - 1000, client_version: '0.2.36', collector_version: '1.9.0',
    full: true, complete: true,
    days: [makeDay(today, { tokens: 100_000_000, requests: 5, models: [['gpt-5.2', 100_000_000]], tools: [['codex', 100_000_000]], credits: { total: 1.0, tools: [['qoder', 1.0]] } })],
  }, 2, now - 1000)).status, 200);

  // 1. /api/my/usage (today = 50M + 70M = 120M; credits = 1.5 + 2.75 = 4.25; lifetime = 200M)
  const usageDay = await f.req('/api/my/usage?period=day');
  assert.equal(usageDay.status, 200);
  assert.equal(usageDay.data.summary.tokens, 120_000_000);
  assert.equal(usageDay.data.summary.requests, 60);
  assert.equal(usageDay.data.summary.input_tokens, 70_000_000);
  assert.equal(usageDay.data.summary.output_tokens, 30_000_000);
  assert.equal(usageDay.data.summary.cache_read, 20_000_000);
  assert.equal(usageDay.data.cost.usd_micros, 3_000_000);
  assert.equal(usageDay.data.credits.total, 4.25);
  assert.equal(usageDay.data.lifetime_tokens, 200_000_000);
  assert.equal(usageDay.data.lifetime_credits, 7);

  // 2. /api/leaderboard (global & group, tokens & credits) — User 1 (120M) beats User 2 (100M)
  const globalBoard = await f.req('/api/leaderboard?scope=global&period=day');
  assert.equal(globalBoard.status, 200);
  assert.equal(globalBoard.data.entries[0].nickname, '多端玩家');
  assert.equal(globalBoard.data.entries[0].tokens, 120_000_000);
  assert.equal(globalBoard.data.entries[0].credits, 4.25);
  assert.equal(globalBoard.data.me.rank, 1);

  const groupBoard = await f.req('/api/leaderboard?scope=group&id=g1&period=day&metric=credits');
  assert.equal(groupBoard.status, 200);
  assert.equal(groupBoard.data.entries[0].credits, 4.25);
  assert.equal(groupBoard.data.me.rank, 1);

  // 3. /api/my/daily (yesterday = Device A's 60M)
  const daily = await f.req(`/api/my/daily?day=${yesterday}`);
  assert.equal(daily.status, 200);
  assert.equal(daily.data.summary.tokens, 60_000_000);
  assert.equal(daily.data.credits.total, 2.25);

  // 4. /api/my/calendar — Contract 2: multi_device_aggregate with Windows + macOS（2 台设备）
  const cal = await f.req(`/api/my/calendar?month=${today.slice(0, 7)}`);
  assert.equal(cal.status, 200);
  assert.equal(cal.data.heatmap.summary.tokens, 200_000_000);
  assert.equal(cal.data.heatmap.details.device.basis, 'multi_device_aggregate');
  assert.equal(cal.data.heatmap.details.device.count, 2);
  assert.equal(cal.data.heatmap.details.device.platform, 'win32');
  assert.equal(cal.data.heatmap.details.device.label, 'Windows + macOS（2 台设备）');
  const todayCal = cal.data.heatmap.daily.find((d) => d.day === today);
  assert.equal(todayCal.tokens, 120_000_000);
  assert.equal(todayCal.details.device.basis, 'multi_device_aggregate');

  // 5. /api/my/analysis (tools + models + tool_models + credits summed)
  const analysisTools = await f.req('/api/my/analysis?period=day&dimension=tools');
  assert.equal(analysisTools.status, 200);
  assert.equal(analysisTools.data.summary.tokens, 120_000_000);
  assert.equal(analysisTools.data.summary.credits, 4.25);
  assert.equal(analysisTools.data.items.find((i) => i.name === 'codex').tokens, 70_000_000);
  assert.equal(analysisTools.data.items.find((i) => i.name === 'claude-code').tokens, 50_000_000);

  const analysisCodex = await f.req('/api/my/analysis?period=day&dimension=models&tool=codex');
  assert.equal(analysisCodex.status, 200);
  assert.equal(analysisCodex.data.items.find((i) => i.name === 'gpt-5.2').tokens, 40_000_000);
  assert.equal(analysisCodex.data.items.find((i) => i.name === 'claude-sonnet-4.5').tokens, 30_000_000);

  // 6. /api/my/achievements — summed 200M unlocks total:100000000 and peak:100000000 (120M today), plus upload day recorded!
  const ach = await f.req('/api/my/achievements');
  assert.equal(ach.status, 200);
  assert.equal(ach.data.has_source, true);
  const findBadge = (id) => ach.data.families.flatMap((fm) => fm.badges).find((b) => b.id === id);
  assert.equal(findBadge('total:100000000').earned, true);
  assert.equal(findBadge('total:100000000').current, 200_000_000);
  assert.equal(findBadge('peak:100000000').earned, true);
  assert.equal(findBadge('peak:100000000').current, 120_000_000);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM achievement_upload_days WHERE user_id=1').get().n, 1);

  // Also verify upload day is recorded on a DIFFERENT Beijing day when Device B uploads with older clock than Device A
  const nextDayNow = now + 86_400_000;
  const resBNextDay = await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: devB, source_at: now - 4000, // still < Device A's now - 1000!
    client_version: '0.2.36', collector_version: '1.9.0',
    full: false, complete: true,
    days: [makeDay(today, { tokens: 70_000_000, input: 40_000_000, output: 20_000_000, cacheRead: 10_000_000, requests: 40, models: [['claude-sonnet-4.5', 30_000_000], ['gpt-5.2', 40_000_000]], tools: [['codex', 70_000_000]] })],
  }, 1, nextDayNow);
  assert.equal(resBNextDay.status, 200);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM achievement_upload_days WHERE user_id=1').get().n, 2);

  // Verify prepare/confirm works seamlessly with multi-device active state
  const prep = await (await prepareAchievementDisplay(f.env, 1, now)).json();
  assert.ok(prep.claim_id);
  const conf = await (await confirmAchievementDisplay(f.env, 1, { claim_id: prep.claim_id }, now + 500)).json();
  assert.equal(conf.confirmed, true);
  assert.ok(conf.count > 0);

  // 7. syncHealth Contract 1 (add a 3rd active device WITHOUT sync_agents heartbeat!)
  assert.equal((await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: devC, source_at: now - 100, client_version: '0.2.36', collector_version: '1.9.0',
    full: true, complete: true,
    days: [makeDay(today, { tokens: 1_000, requests: 1, models: [['gpt-5.2', 1_000]], tools: [['codex', 1_000]], credits: { total: 0.1234567, tools: [['qoder', 0.1234567]] } })],
  }, 1, now - 100)).status, 200);

  const meRes = await f.req('/api/me');
  assert.equal(meRes.status, 200);
  const sh = meRes.data.sync_health;
  assert.equal(sh.supported, true);
  assert.equal(sh.devices, 3);
  assert.equal(sh.agents.length, 2);
  assert.equal(sh.device_list.length, 3);
  // Sorted by Math.max(last_seen_at||0, last_report_at||0) DESC:
  // devB had nextDayNow last_report_at -> first; devC had now-100 -> second; devA had now-400 -> third
  assert.equal(sh.device_list[0].device_id, devB);
  assert.equal(sh.device_list[1].device_id, devC);
  assert.equal(sh.device_list[2].device_id, devA);

  const itemA = sh.agents.find((a) => a.device_id === devA);
  assert.equal(itemA.short_id, 'devwin11');
  assert.equal(itemA.active, true);
  assert.equal(itemA.days, 2);
  assert.equal(itemA.today_tokens, 50_000_000);
  assert.equal(itemA.total_tokens, 110_000_000);
  assert.equal(itemA.today_credits, 1.5);
  assert.equal(itemA.total_credits, 3.75);

  const itemC = sh.device_list.find((d) => d.device_id === devC);
  assert.deepEqual(itemC, {
    device_id: devC,
    short_id: 'devnop33',
    platform: null,
    state: 'reported',
    result: 'reported',
    client_version: null,
    collector_version: null,
    error_code: null,
    latest_client: LATEST_CLIENT,
    update_available: false,
    last_seen_at: null,
    last_check_at: null,
    check_started_at: null,
    source_day: null,
    active: true,
    last_report_at: now - 100,
    days: 1,
    today_tokens: 1_000,
    total_tokens: 1_000,
    today_credits: 0.123457,
    total_credits: 0.123457,
  });

  // /api/connect/token also includes the same enriched sync_health
  const connRes = await f.req('/api/connect/token');
  assert.equal(connRes.status, 200);
  assert.equal(connRes.data.sync_health.device_list.length, 3);

  // 8. Feishu personalCard shows 已合并 3 台电脑用量 & connectCard has multi-device note
  const sent = [];
  const feishuSvc = createFeishuService({
    now: () => now,
    fetcher: async (url, init = {}) => {
      if (String(url).includes('tenant_access_token')) return Response.json({ code: 0, tenant_access_token: 't', expire: 7200 });
      if (String(url).includes('/im/v1/messages')) sent.push(JSON.parse(JSON.parse(init.body).content));
      return Response.json({ code: 0, data: { message_id: 'm1' } });
    },
  });
  await feishuSvc.handle(new Request('https://rank.test/feishu/event', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      header: { event_id: 'ev-my-multi', event_type: 'im.message.receive_v1', token: 'v_test', app_id: 'cli_test' },
      event: {
        sender: { sender_id: { open_id: 'ou_multi_1' } },
        message: { message_id: 'm', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '我的' }), create_time: String(now) },
      },
    }),
  }), f.env);
  assert.equal(sent.length, 1);
  const personalJson = JSON.stringify(sent[0]);
  assert.match(personalJson, /已合并 3 台电脑用量/);
  assert.doesNotMatch(personalJson, new RegExp(`${devA}|${devB}|${devC}`));

  const cardText = JSON.stringify(connectCard('https://rank.test', 'tok_dummy_123'));
  assert.match(cardText, /多台电脑/);

  // 9. Public / share / calendar / insights / reminders responses leak ZERO device_id
  const shareUsage = await f.req('/api/shares', { body: { period: 'day', style: 'usage' } });
  assert.equal(shareUsage.status, 200);
  const publicShare = await f.req(`/api/shares/${shareUsage.data.id}`, { uid: null });
  const insights = await f.req('/api/insights?period=day&dimension=tools', { uid: null });
  const trends = await f.req('/api/insights/trends', { uid: null });
  const reminders = await f.req('/api/reminders', { uid: 2 });
  const leakPattern = new RegExp(`device_id|${devA}|${devB}|${devC}|devuser2-0000`);
  for (const payload of [globalBoard.data, groupBoard.data, cal.data, shareUsage.data, publicShare.data, insights.data, trends.data, reminders.data]) {
    assert.doesNotMatch(JSON.stringify(payload), leakPattern);
  }
});

test('calendarDetails formats same-platform and unknown-platform multi-device labels per Contract 2', async (t) => {
  const f = createFixture(t);
  const now = Date.parse('2026-10-16T10:00:00+08:00');
  const day = '2026-10-15';
  const makeRep = (device_id) => f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id, source_at: now - 1000, client_version: '0.2.36', collector_version: '1.9.0',
    full: true, complete: true,
    days: [makeDay(day, { tokens: 100, models: [['M', 100]], tools: [['T', 100]] })],
  }, 1, now - 1000);
  assert.equal((await makeRep('dev-1')).status, 200);
  assert.equal((await makeRep('dev-2')).status, 200);

  // Without sync_agents rows -> unknown platform multi-device label
  const unknown = await (await calendarReport(f.env, 1, '2026-10', now)).json();
  assert.deepEqual(unknown.heatmap.details.device, {
    platform: null,
    label: '多台设备（2 台）',
    count: 2,
    basis: 'multi_device_aggregate',
  });

  // Both win32 -> Windows（2 台设备）
  assert.equal((await f.hb({ v: 1, device_id: 'dev-1', client_version: '0.2.36', platform: 'win32', state: 'idle', event_at: now - 500 }, 1, now - 500)).status, 200);
  assert.equal((await f.hb({ v: 1, device_id: 'dev-2', client_version: '0.2.36', platform: 'win32', state: 'idle', event_at: now - 400 }, 1, now - 400)).status, 200);
  const samePlat = await (await calendarReport(f.env, 1, '2026-10', now)).json();
  assert.deepEqual(samePlat.heatmap.details.device, {
    platform: 'win32',
    label: 'Windows（2 台设备）',
    count: 2,
    basis: 'multi_device_aggregate',
  });
});

test('multi-device sync_error reminder triggers for any active failing device, never for inactive stranger device', async (t) => {
  const f = createFixture(t);
  const now = Date.parse('2026-10-19T09:00:00+08:00');
  const min = 60_000;
  // User 2 (WeChat user) has two active devices: dev-a (most recent in usage_sync_state) and dev-b (active, older)
  assert.equal((await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: 'dev-b', source_at: now - 60 * min, client_version: '0.2.36', collector_version: '1.9.0',
    full: true, complete: true, days: [makeDay('2026-10-18', { tokens: 100 })],
  }, 2, now - 60 * min)).status, 200);
  assert.equal((await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: 'dev-a', source_at: now - 50 * min, client_version: '0.2.36', collector_version: '1.9.0',
    full: true, complete: true, days: [makeDay('2026-10-18', { tokens: 200 })],
  }, 2, now - 50 * min)).status, 200);
  assert.equal(f.db.prepare('SELECT device_id FROM usage_sync_state WHERE user_id=2').get().device_id, 'dev-a');

  assert.equal((await reserveReminder(f.env, 2, 'sync_error', { request_id: 'req_multi_err_0001' }, now - 30 * min)).status, 200);

  // Stranger (inactive) device failing for 20 min must NOT trigger
  assert.equal((await f.hb({ v: 1, device_id: 'stranger', client_version: '0.2.36', platform: 'linux', state: 'error', error_code: 'UPLOAD_FAILED', event_at: now - 20 * min }, 2, now - 20 * min)).status, 200);
  assert.equal((await f.hb({ v: 1, device_id: 'stranger', client_version: '0.2.36', platform: 'linux', state: 'error', error_code: 'UPLOAD_FAILED', event_at: now - 5 * min }, 2, now - 5 * min)).status, 200);
  const sent = [];
  await runReminders(f.env, { now, send: async (_env, payload) => { sent.push(payload); return { state: 'sent', code: null }; } });
  assert.equal(sent.length, 0);

  // Active dev-b (NOT the latest in usage_sync_state) failing continuously >= 15 min DOES trigger
  assert.equal((await f.hb({ v: 1, device_id: 'dev-b', client_version: '0.2.36', platform: 'win32', state: 'error', error_code: 'UPLOAD_FAILED', event_at: now - 20 * min }, 2, now - 20 * min)).status, 200);
  assert.equal((await f.hb({ v: 1, device_id: 'dev-b', client_version: '0.2.36', platform: 'win32', state: 'error', error_code: 'UPLOAD_FAILED', event_at: now - 5 * min }, 2, now - 5 * min)).status, 200);
  await runReminders(f.env, { now, send: async (_env, payload) => { sent.push(payload); return { state: 'sent', code: null }; } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].data.thing2.value, 'Windows');
  assert.doesNotMatch(JSON.stringify(sent[0]), /dev-b|dev-a|stranger/);
});

test('Device B replacement never touches Device A data or blocks Device A with 409/426', async (t) => {
  const f = createFixture(t);
  const now = Date.now() - 5000;
  const day1 = beijingDaysAgo(2, now);
  const day2 = beijingDaysAgo(1, now);

  assert.equal((await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: 'dev-a', source_at: now, client_version: '0.2.20', collector_version: '1.8.2',
    full: true, complete: true, days: [makeDay(day1, { tokens: 1000 })],
  }, 1, now)).status, 200);

  assert.equal((await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: 'dev-b', source_at: now, client_version: '0.2.36', collector_version: '1.9.5',
    full: true, complete: true, days: [makeDay(day1, { tokens: 2000 })],
  }, 1, now)).status, 200);

  // Device B begins a 2-batch replacement
  const replId = 'f'.repeat(32);
  assert.equal((await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: 'dev-b', source_at: now + 100, client_version: '0.2.36', collector_version: '1.9.5',
    full: true, complete: false,
    replace: { id: replId, batch_index: 0, batch_count: 2, total_days: 2 },
    days: [makeDay(day1, { tokens: 2500 })],
  }, 1, now + 100)).status, 200);

  // While Device B is collecting, Device A can still send regular incremental report (NOT 409)
  assert.equal((await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: 'dev-a', source_at: now + 200, client_version: '0.2.20', collector_version: '1.8.2',
    full: false, complete: true, days: [makeDay(day2, { tokens: 1500 })],
  }, 1, now + 200)).status, 200);

  // Device B finishes replacement
  const commit = await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: 'dev-b', source_at: now + 100, client_version: '0.2.36', collector_version: '1.9.5',
    full: true, complete: true,
    replace: { id: replId, batch_index: 1, batch_count: 2, total_days: 2 },
    days: [makeDay(day2, { tokens: 3500 })],
  }, 1, now + 300);
  assert.equal(commit.status, 200);
  assert.equal((await commit.json()).committed, true);

  // After Device B's rebuild guard (0.2.36/1.9.5), Device A on older 0.2.20/1.8.2 STILL succeeds (NOT 426)!
  assert.equal((await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: 'dev-a', source_at: now + 400, client_version: '0.2.20', collector_version: '1.8.2',
    full: false, complete: true, days: [makeDay(day2, { tokens: 1600 })],
  }, 1, now + 400)).status, 200);

  // Device B itself CANNOT downgrade to 1.8.2 (426)
  assert.equal((await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: 'dev-b', source_at: now + 500, client_version: '0.2.36', collector_version: '1.8.2',
    full: false, complete: true, days: [makeDay(day2, { tokens: 9999 })],
  }, 1, now + 500)).status, 426);

  // Verify Device A rows untouched and summed cleanly with Device B
  const rows = f.db.prepare('SELECT device_id, day, tokens FROM daily_totals WHERE user_id=1 ORDER BY device_id, day').all();
  assert.deepEqual(rows.map((r) => [r.device_id, r.day, r.tokens]), [
    ['dev-a', day1, 1000],
    ['dev-a', day2, 1600],
    ['dev-b', day1, 2500],
    ['dev-b', day2, 3500],
  ]);
});

test('migration 0027 upgrades pre-0027 schema preserving rows, triggers, and scoping legacy guards per device', async (t) => {
  // Build pre-0027 schema from current schema.sql by reverting only usage_replacements and usage_rebuild_guard
  const currentSchema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  const pre0027Schema = currentSchema
    .replace(
      /CREATE TABLE IF NOT EXISTS usage_replacements \([\s\S]*?\);/,
      `CREATE TABLE IF NOT EXISTS usage_replacements (
  user_id INTEGER PRIMARY KEY,
  id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  source_at INTEGER NOT NULL,
  total_days INTEGER NOT NULL,
  batch_count INTEGER NOT NULL,
  client_version TEXT NOT NULL,
  collector_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('collecting','committing','complete')),
  expires_at INTEGER NOT NULL
);`,
    )
    .replace(
      /CREATE TABLE IF NOT EXISTS usage_rebuild_guard \([\s\S]*?\);/,
      `CREATE TABLE IF NOT EXISTS usage_rebuild_guard (
  user_id INTEGER PRIMARY KEY,
  client_version TEXT NOT NULL,
  collector_version TEXT NOT NULL,
  source_at INTEGER NOT NULL
);`,
    );

  const f = createFixture(t, { schemaSql: pre0027Schema });
  const now = Date.now() - 5000;
  const day = beijingDaysAgo(1, now);

  // Seed legacy data before migration 0027
  f.db.prepare('INSERT INTO usage_sync_state VALUES(?,?,?,?)').run(1, 'dev-legacy-a', now - 2000, now - 2000);
  f.db.prepare("INSERT INTO usage_replacements VALUES(1,?,'dev-legacy-a',?,1,1,'0.2.30','1.9.0','complete',?)")
    .run('e'.repeat(32), now - 2000, now + 60_000);
  f.db.prepare("INSERT INTO usage_rebuild_guard VALUES(1,'0.2.30','1.9.0',?)").run(now - 2000);
  // User 2 has guard WITHOUT usage_sync_state -> device_id should become ''
  f.db.prepare("INSERT INTO usage_rebuild_guard VALUES(2,'0.2.30','1.9.0',?)").run(now - 2000);

  // Run migration 0027
  f.db.exec(readFileSync(new URL('../migrations/0027_per_device_rebuild.sql', import.meta.url), 'utf8'));

  // Verify migrated rows
  const guards = f.db.prepare('SELECT user_id, device_id, client_version, collector_version, source_at FROM usage_rebuild_guard ORDER BY user_id').all().map((r) => ({ ...r }));
  assert.deepEqual(guards, [
    { user_id: 1, device_id: 'dev-legacy-a', client_version: '0.2.30', collector_version: '1.9.0', source_at: now - 2000 },
    { user_id: 2, device_id: '', client_version: '0.2.30', collector_version: '1.9.0', source_at: now - 2000 },
  ]);
  const repls = f.db.prepare('SELECT user_id, device_id, status FROM usage_replacements').all().map((r) => ({ ...r }));
  assert.deepEqual(repls, [{ user_id: 1, device_id: 'dev-legacy-a', status: 'complete' }]);

  // Verify legacy guard blocks dev-legacy-a on older collector_version (426), but allows dev-new-b (200)
  assert.equal((await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: 'dev-legacy-a', source_at: now, client_version: '0.2.20', collector_version: '1.8.2',
    full: true, complete: true, days: [makeDay(day, { tokens: 100 })],
  }, 1, now)).status, 426);

  assert.equal((await f.report({
    v: 2, timezone: 'Asia/Shanghai', token_basis: 'upstream_total',
    device_id: 'dev-new-b', source_at: now, client_version: '0.2.20', collector_version: '1.8.2',
    full: true, complete: true, days: [makeDay(day, { tokens: 500 })],
  }, 1, now)).status, 200);

  // Verify ACCOUNT_NOT_FOUND triggers survived migration 0027
  assert.throws(
    () => f.db.prepare("INSERT INTO usage_replacements VALUES(999,'x','d',1,1,1,'0.2.30','1.9.0','collecting',9)").run(),
    /ACCOUNT_NOT_FOUND/,
  );
  assert.throws(
    () => f.db.prepare("INSERT INTO usage_rebuild_guard VALUES(999,'d','0.2.30','1.9.0',1)").run(),
    /ACCOUNT_NOT_FOUND/,
  );
});
