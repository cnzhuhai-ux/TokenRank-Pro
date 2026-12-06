import { bearerToken, beijingDay, jsonError } from './lib.js';
import { trackReminderFailure } from './reminders.js';
import client from '../../client/package.json' with { type: 'json' };

// The release being served from /dl. The mini program reads `update_available` from here, so a new
// client release only needs a Worker deploy to start prompting older computers.
export const LATEST_CLIENT = client.version;
export function olderThan(version, target = LATEST_CLIENT) {
  const a = String(version || '').split('-')[0].split('.').map(Number), b = target.split('.').map(Number);
  if (a.length !== 3 || a.some(n => !Number.isInteger(n))) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

export const STALE_AFTER_MS = 15 * 60_000;
const STATES = new Set(['starting', 'checking', 'idle', 'uploaded', 'error', 'stopped']);
const ERRORS = new Set(['SOURCE_READ_FAILED', 'COLLECTOR_OUTDATED', 'UPLOAD_FAILED', 'AUTH_INVALID',
  'ACCOUNT_DISABLED', 'SYNC_CONFLICT', 'UPGRADE_REQUIRED', 'RATE_LIMITED', 'CHECK_TIMEOUT', 'PROCESS_EXIT',
  'USER_DISABLED', 'USER_UNINSTALLED', 'SERVICE_STOPPED']);
const VERSION = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]{1,40})?$/;
const FIELDS = new Set(['v','device_id','client_version','collector_version','platform','state','error_code',
  'source_day','check_started_at','checked_at','event_at']);

async function readHeartbeat(request) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error('invalid heartbeat');
  let size = 0; const parts = [];
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 4096) { await reader.cancel(); throw new Error('heartbeat too large'); }
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(await new Blob(parts).text());
}

export async function heartbeat(request, env, now = Date.now()) {
  const token = bearerToken(request);
  if (!token) return jsonError(401, 'missing connect token');
  const conn = await env.DB.prepare(`SELECT c.user_id,u.disabled_at FROM connect_tokens c
    JOIN users u ON u.id=c.user_id WHERE c.token=?1`).bind(token).first();
  if (!conn) return jsonError(401, 'invalid connect token');
  if (conn.disabled_at) return jsonError(403, '账号已停用');
  let b;
  try { b = await readHeartbeat(request); } catch { return jsonError(400, 'invalid heartbeat'); }
  const time = value => value == null || (Number.isSafeInteger(value) && value>0 && value<=now+300000);
  if (!b || Object.keys(b).some(k=>!FIELDS.has(k)) || b.v!==1
    || typeof b.device_id!=='string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(b.device_id) || typeof b.client_version!=='string' || b.client_version.length>64 || !VERSION.test(b.client_version)
    || (b.collector_version!=null && (typeof b.collector_version!=='string' || b.collector_version.length>64 || !VERSION.test(b.collector_version)))
    || !['darwin','win32','linux','other'].includes(b.platform) || !STATES.has(b.state)
    || (b.error_code!=null && !ERRORS.has(b.error_code))
    || ((b.state==='error' || b.state==='stopped') !== !!b.error_code)
    || (b.state==='stopped' && !['USER_DISABLED','USER_UNINSTALLED','SERVICE_STOPPED'].includes(b.error_code))
    || (b.state==='error' && ['USER_DISABLED','USER_UNINSTALLED','SERVICE_STOPPED'].includes(b.error_code))
    || !time(b.check_started_at) || !time(b.checked_at) || !time(b.event_at) || !b.event_at
    || (b.source_day!=null && (!/^\d{4}-\d{2}-\d{2}$/.test(b.source_day) || !Number.isFinite(Date.parse(b.source_day+'T00:00Z'))
      || new Date(b.source_day+'T00:00Z').toISOString().slice(0,10)!==b.source_day))) return jsonError(400, 'invalid heartbeat');
  // Re-check the credential inside the write. Deletion/rotation can race auth.
  const result = await env.DB.prepare(`INSERT INTO sync_agents
    (user_id,device_id,client_version,collector_version,platform,state,error_code,source_day,check_started_at,checked_at,event_at,last_seen_at)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12
    WHERE EXISTS(SELECT 1 FROM connect_tokens c JOIN users u ON u.id=c.user_id WHERE c.token=?13 AND c.user_id=?1 AND u.disabled_at IS NULL)
    ON CONFLICT(user_id,device_id) DO UPDATE SET client_version=excluded.client_version,
      collector_version=excluded.collector_version,platform=excluded.platform,state=excluded.state,error_code=excluded.error_code,
      source_day=excluded.source_day,check_started_at=excluded.check_started_at,checked_at=excluded.checked_at,
      event_at=excluded.event_at,last_seen_at=excluded.last_seen_at
    WHERE excluded.event_at>sync_agents.event_at OR
      (excluded.event_at=sync_agents.event_at AND (sync_agents.state!='stopped' OR excluded.state='stopped'))`)
    .bind(conn.user_id,b.device_id,b.client_version,b.collector_version??null,b.platform,b.state,b.error_code??null,
      b.source_day??null,b.check_started_at??null,b.checked_at??null,b.event_at,now,token).run();
  if (result.meta?.changes) {
    try { await trackReminderFailure(env,conn.user_id,b.device_id); }
    catch { console.error('REMINDER_TRACK_FAILED'); } // A reminder failure must not fail an accepted heartbeat.
  }
  return Response.json({ ok:true, accepted:!!result.meta?.changes, server_time:now });
}

export function presentAgent(row, now = Date.now()) {
  const state = row.state==='stopped' ? 'stopped' : now-row.last_seen_at>STALE_AFTER_MS ? 'unreachable'
    : row.state==='error' ? 'error' : row.state==='checking' || row.state==='starting' ? 'checking' : 'online';
  return { device_id:row.device_id, platform:row.platform, state, result:row.state,
    client_version:row.client_version, collector_version:row.collector_version, error_code:row.error_code,
    latest_client:LATEST_CLIENT, update_available:olderThan(row.client_version),
    last_seen_at:row.last_seen_at, last_check_at:row.checked_at, check_started_at:row.check_started_at, source_day:row.source_day };
}

const round6 = n => Math.round((Number(n) || 0) * 1e6) / 1e6;

export async function syncHealth(env, userId, now = Date.now()) {
  // 多台电脑共用一个接入码：主状态取最近联系的一台，devices 是已进入榜单的设备数。
  const today = beijingDay(now);
  const [{ results: agentRows }, { results: deviceRows }] = await Promise.all([
    env.DB.prepare('SELECT * FROM sync_agents WHERE user_id=?1 ORDER BY last_seen_at DESC LIMIT 20').bind(userId).all(),
    env.DB.prepare(`SELECT s.device_id, s.active, s.last_report_at, s.source_at, s.updated_at,
        COALESCE(t.days, 0) AS days,
        COALESCE(t.today_tokens, 0) AS today_tokens,
        COALESCE(t.total_tokens, 0) AS total_tokens,
        COALESCE(t.today_credits, 0) AS today_credits,
        COALESCE(t.total_credits, 0) AS total_credits
      FROM (
        SELECT device_id, active, last_report_at, source_at, updated_at FROM usage_device_state WHERE user_id=?1
        UNION ALL
        SELECT a.device_id, 0 AS active, NULL AS last_report_at, 0 AS source_at, 0 AS updated_at
        FROM sync_agents a
        WHERE a.user_id=?1 AND NOT EXISTS (SELECT 1 FROM usage_device_state d WHERE d.user_id=?1 AND d.device_id=a.device_id)
      ) s
      LEFT JOIN (
        SELECT device_id,
          COUNT(*) AS days,
          SUM(tokens) AS total_tokens,
          SUM(CASE WHEN day=?2 THEN tokens ELSE 0 END) AS today_tokens,
          SUM(CASE WHEN json_valid(credits_json) THEN COALESCE(json_extract(credits_json, '$.total'), 0) ELSE 0 END) AS total_credits,
          SUM(CASE WHEN day=?2 AND json_valid(credits_json) THEN COALESCE(json_extract(credits_json, '$.total'), 0) ELSE 0 END) AS today_credits
        FROM daily_totals
        WHERE user_id=?1
        GROUP BY device_id
      ) t ON t.device_id = s.device_id
      ORDER BY COALESCE(s.last_report_at, s.updated_at) DESC`).bind(userId, today).all(),
  ]);
  const statsMap = new Map(deviceRows.map(row => [row.device_id, row]));
  const devices = deviceRows.filter(row => row.active === 1).length;
  const statsFor = (deviceId) => {
    const st = statsMap.get(deviceId);
    return {
      short_id: String(deviceId || '').slice(0, 8),
      active: !!(st && st.active === 1),
      last_report_at: st?.last_report_at ?? null,
      days: Number(st?.days) || 0,
      today_tokens: Number(st?.today_tokens) || 0,
      total_tokens: Number(st?.total_tokens) || 0,
      today_credits: round6(st?.today_credits),
      total_credits: round6(st?.total_credits),
    };
  };
  const agents = agentRows.map(row => ({ ...presentAgent(row, now), ...statsFor(row.device_id) }));
  const primary = agents[0];
  const seen = new Set(agents.map(a => a.device_id));
  const reportedOnly = deviceRows
    .filter(row => row.active === 1 && !seen.has(row.device_id))
    .map(row => ({
      device_id: row.device_id,
      short_id: String(row.device_id || '').slice(0, 8),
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
      last_report_at: row.last_report_at ?? null,
      days: Number(row.days) || 0,
      today_tokens: Number(row.today_tokens) || 0,
      total_tokens: Number(row.total_tokens) || 0,
      today_credits: round6(row.today_credits),
      total_credits: round6(row.total_credits),
    }));
  const device_list = [...agents, ...reportedOnly]
    .sort((a, b) => Math.max(b.last_seen_at || 0, b.last_report_at || 0) - Math.max(a.last_seen_at || 0, a.last_report_at || 0));
  return { ...(primary || { state:'unknown' }), supported:!!primary, devices, agents, device_list };
}
