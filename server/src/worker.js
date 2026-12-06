import { loadGroupInsights } from './group-insights.js';
import { rankingsOverview } from './rankings.js';
import { analyticsBundle } from './analytics-bundle.js';
import {
  hexToken, groupId, beijingDay, beijingDaysAgo as daysAgo, sanitizeName, sanitizeGroupName,
  jsonError, bearerToken,
} from './lib.js';
import { storeTotalReport } from './report.js';
import { USAGE_PERIODS, usageWindow, buildUsage, buildActivity } from './usage.js';
import { shareCode } from './wx-code.js';
import { readShare, createShare, groupShareStanding, saveShare } from './shares.js';
import { profileBody, parseAvatar, avatarResponse } from './avatar.js';
import { deleteAccount } from './account.js';
import { heartbeat, syncHealth } from './sync-health.js';
import { analyticsRows, aggregateAnalytics, communityAudience, analyticsQuery } from './analytics.js';
import { insightPolicy, requireInsightAccess } from './insight-access.js';
import { groupPk, rankSnapshot } from './group-pk.js';
import { calendarReport, weeklyReport, dailyReport, validDay } from './history.js';
import { trendQuery, trendReport } from './trends.js';
import { connectionReminderMeta, reminderMeta, reminderStatus, acknowledgeReminderPrompt, reserveReminder, cancelReminder, runReminders } from './reminders.js';
import { emailRegistrationStatus, saveEmailRegistration, removeEmailRegistration } from './email-registration.js';
import { listSubscriptions, createSubscription, updateSubscription, deleteSubscription, getRates } from './subscriptions.js';
import { createTopup, updateTopup, deleteTopup } from './topups.js';
import { feishu } from './feishu.js';
import { createFeishuWebService } from './feishu-web.js';
import { loadAchievements, claimAchievements, achievementShare, prepareAchievementDisplay, confirmAchievementDisplay, releaseAchievementDisplay } from './achievements.js';

/**
 * 「Token 群排名」Cloudflare Worker。
 *
 * 绑定（wrangler.toml）：
 *   DB       — D1（schema.sql）
 * vars：
 *   WX_APPID             — 小程序 appid
 *   ALLOW_DEV_LOGIN      — "1" 时允许开发登录（未配 WX_APPSECRET 的联调模式，上线必须移除）
 * secrets（wrangler secret put）：
 *   WX_APPSECRET         — 小程序密钥；配置后 /api/wx/session 走真实 code2session
 *
 * 安全模型：
 *   - 小程序接口：Bearer = mp_sessions.token（wx.login 换发）
 *   - 采集上报：Bearer = connect_tokens.token（接入码即凭证，可重置）
 *   - 只存聚合数字；原版总量日桶按来源快照更新，允许历史纠正
 */

const MP_SESSION_TTL_MS = 30 * 86_400_000;
const REPORT_MIN_INTERVAL_MS = 20_000;
const MAX_REPORT_BODY = 512 * 1024;
const LEADERBOARD_LIMIT = 50;
// 新建群榜的默认名；仍是默认名时视为“未起名”，所有成员都可以起一次名。
const DEFAULT_GROUP_NAME = '本群 Token 排名';
const completeProfile = user => !!(sanitizeName(user?.nickname) && (user?.avatar_path || user?.avatar_url));
const profileRequired = () => Response.json({ error: '请先保存微信头像和昵称，再参与群排名', code: 'PROFILE_REQUIRED' }, { status: 428 });
// Profile completion is an onboarding step, not a filter on existing members' usage.
// Members who hid themselves in this group do not count in its rankings.
const groupMembers = parameter => `SELECT user_id FROM rank_group_members WHERE group_id=${parameter} AND hidden=0`;

// 反代场景下回源 Host 是 workers.dev，request.url 的 origin 不是用户可见域名；
// 用 PUBLIC_BASE_URL 指定正式域名（生成接入命令等用户可见 URL 时优先用它）。
function userOrigin(env, request) {
  return env.PUBLIC_BASE_URL || new URL(request.url).origin;
}

/** 安装命令从本服务下载，不再依赖 npm 公网源。 */
function installCommands(env, request, token) {
  const base = String(userOrigin(env, request)).replace(/\/+$/, '');
  return {
    install_command: `curl -fsSL ${base}/install.sh | sh -s ${base} ${token}`,
    install_command_windows: `& ([scriptblock]::Create((irm '${base}/install.ps1'))) '${base}' '${token}'`,
  };
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};
// CORS 默认不放开：小程序和命令行同步器都不依赖 CORS。需要浏览器直连时，
// 在 CORS_ORIGIN 里显式列出允许的来源（逗号分隔），不要使用 *。
function corsHeaders(request, env) {
  const headers = {
    'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
    'access-control-allow-headers': 'authorization,content-type',
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
  };
  const origin = request.headers.get('origin');
  const allowed = String(env.CORS_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (origin && allowed.includes(origin)) {
    headers['access-control-allow-origin'] = origin;
    headers.vary = 'origin';
  }
  return headers;
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(runReminders(env)); },
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    const started = performance.now();
    const timed = response => {
      const headers = new Headers(response.headers);
      headers.set('Server-Timing', `app;dur=${(performance.now()-started).toFixed(1)}`);
      return new Response(response.body,{status:response.status,headers});
    };
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      return timed(await route(request, env, url, path, ctx) ?? jsonError(404, 'not found'));
    } catch (err) {
      if (err?.message?.includes('ACCOUNT_DISABLED')) return timed(Response.json({error:'账号已停用',code:'ACCOUNT_DISABLED'},{status:403,headers:corsHeaders(request,env)}));
      // Database guards also reject requests authenticated just before deletion.
      if (err?.message?.includes('ACCOUNT_NOT_FOUND')) return timed(Response.json({ error: '账号已注销，请重新登录', code: 'ACCOUNT_DELETED' }, { status: 410, headers: corsHeaders(request, env) }));
      if (err?.message?.includes('GROUP_NOT_FOUND')) return timed(new Response(JSON.stringify({ error: '群榜已变化，请重新进入' }), { status: 409, headers: { ...corsHeaders(request, env), 'content-type': 'application/json' } }));
      console.error('unhandled:', err?.message);
      return timed(Response.json({ error: 'internal error' }, { status: 500, headers: corsHeaders(request, env) }));
    }
  },
};

async function route(request, env, url, path, ctx) {
  const method = request.method;
  const withCors = (res) => new Response(res.body, { status: res.status, headers: { ...corsHeaders(request, env), ...Object.fromEntries(res.headers) } });

  if (method === 'GET' && path === '/healthz') {
    await env.DB.prepare('SELECT 1 FROM users LIMIT 1').first();
    return withCors(Response.json({ ok: true, day: beijingDay() }));
  }

  // Central write gate: public/anonymous GETs and explicit account deletion remain available.
  if (!['GET','HEAD','OPTIONS'].includes(method) && path.startsWith('/api/') && path !== '/api/account' && !path.endsWith('/session')) {
    const actor=await sessionUser(request,env);
    if (actor?.disabled_at) return withCors(jsonError(403,'账号已停用'));
  }

  // ---- 飞书机器人事件回调（回调处理放 waitUntil，先回 200 防飞书重试风暴） ----
  if (method === 'POST' && path === '/feishu/event') return withCors(await feishu.handle(request, env, ctx));

  // ---- 飞书网页应用登录：GET 取授权配置，POST 用授权码换会话（复用 users/mp_sessions） ----
  if (path === '/api/feishu/session') {
    const web = createFeishuWebService();
    if (method === 'GET') return withCors(Response.json(web.webConfig(env, userOrigin(env, request))));
    if (method !== 'POST') return withCors(jsonError(405, 'method not allowed'));
    if (!env.FEISHU_APP_ID || !env.FEISHU_APP_SECRET) return withCors(jsonError(503, '登录服务未配置'));
    const body = await readJson(request, 4096);
    const code = String(body?.code ?? '').trim();
    if (!code || code.length > 512) return withCors(jsonError(400, 'code required'));
    let identity;
    try { identity = await web.userInfo(env, await web.exchangeCode(env, code)); }
    catch (err) { return withCors(jsonError(401, err?.message || '飞书登录失败')); }
    // 与机器人共用同一账号锚点（openid='feishu:<open_id>'），昵称/头像随登录刷新
    const { user } = await feishu._internals.bindAccount(env, identity.openId);
    const fallbackNick = `飞书用户-${String(identity.openId).replace(/[^a-zA-Z0-9]/g, '').slice(-4).padStart(4, '0')}`;
    await env.DB.prepare(`UPDATE users SET
      nickname = CASE WHEN NOT EXISTS(SELECT 1 FROM user_profile_preferences p WHERE p.user_id=users.id AND p.nickname_custom=1) AND ?2 != '' THEN ?2 ELSE COALESCE(nickname, ?3) END,
      avatar_url = CASE WHEN avatar_path IS NULL AND ?4 != '' THEN ?4 ELSE COALESCE(avatar_url, '') END,
      updated_at = ?5
      WHERE id = ?1 AND openid = ?6`)
      .bind(user.id, sanitizeName(identity.name)||'', fallbackNick, String(identity.avatarUrl||'').startsWith('https://')?identity.avatarUrl:'', Date.now(), `feishu:${identity.openId}`).run();
    const token = crypto.randomUUID();
    await env.DB.prepare('INSERT INTO mp_sessions (token, user_id, expires_at) VALUES (?1, ?2, ?3)')
      .bind(token, user.id, Date.now() + MP_SESSION_TTL_MS).run();
    return withCors(Response.json({ token, user: await publicUser(env, user.id, userOrigin(env, request)) }));
  }

  if (/^\/api\/my\/achievements(?:\/(claim|prepare|confirm|release))?$/.test(path)) {
    const user = await sessionUser(request, env);
    if (!user) return withCors(jsonError(401, '请先登录'));
    if (user.disabled_at) return withCors(jsonError(403, '账号已停用'));
    if (method === 'POST' && path.endsWith('/prepare')) return withCors(await prepareAchievementDisplay(env,user.id));
    if (method === 'POST' && path.endsWith('/confirm')) return withCors(await confirmAchievementDisplay(env,user.id,await readJson(request)));
    if (method === 'POST' && path.endsWith('/release')) return withCors(await releaseAchievementDisplay(env,user.id,await readJson(request)));
    if (path.endsWith('/claim') && method === 'POST') return withCors(await claimAchievements(env,user.id));
    if (path === '/api/my/achievements' && method === 'GET') return withCors(Response.json((await loadAchievements(env,user.id)).data));
    return withCors(jsonError(405,'method not allowed'));
  }

  const subscriptionPath = path.match(/^\/api\/subscriptions(?:\/([a-f0-9]{32}))?$/);
  if (subscriptionPath) {
    const user = await sessionUser(request, env);
    if (!user) return withCors(jsonError(401, '请先登录'));
    if (user.disabled_at) return withCors(jsonError(403, '账号已停用'));
    const id = subscriptionPath[1];
    if (!id && method === 'GET') return withCors(Response.json(await listSubscriptions(env, user.id, Date.now(), await getRates())));
    if (id && method === 'DELETE') return withCors(await deleteSubscription(env, user.id, id));
    if (method !== 'POST') return withCors(jsonError(405, 'method not allowed'));
    const text = await request.text();
    if (new TextEncoder().encode(text).length > 2048) return withCors(jsonError(413, '订阅内容过长'));
    let body;
    try { body = JSON.parse(text); } catch { return withCors(jsonError(400, '订阅内容格式有误')); }
    return withCors(await (id ? updateSubscription(env, user.id, id, body) : createSubscription(env, user.id, body)));
  }

  const topupPath = path.match(/^\/api\/topups(?:\/([a-f0-9]{32}))?$/);
  if (topupPath) {
    const user = await sessionUser(request, env);
    if (!user) return withCors(jsonError(401, '请先登录'));
    if (user.disabled_at) return withCors(jsonError(403, '账号已停用'));
    const id = topupPath[1], now = Date.now(), fx = await getRates();
    const list = () => listSubscriptions(env, user.id, now, fx);
    if (id && method === 'DELETE') return withCors(await deleteTopup(env, user.id, id, list));
    if (method !== 'POST') return withCors(jsonError(405, 'method not allowed'));
    const text = await request.text();
    if (new TextEncoder().encode(text).length > 2048) return withCors(jsonError(413, '充值内容过长'));
    let body;
    try { body = JSON.parse(text); } catch { return withCors(jsonError(400, '充值内容格式有误')); }
    return withCors(await (id ? updateTopup(env, user.id, id, body, now, list) : createTopup(env, user.id, body, now, list)));
  }

  if (path === '/api/email-registration') {
    const user = await sessionUser(request, env);
    if (!user) return withCors(jsonError(401, '请先登录'));
    if (user.disabled_at) return withCors(jsonError(403, '账号已停用'));
    if (method === 'GET') return withCors(Response.json(await emailRegistrationStatus(env,user.id)));
    if (!['POST','DELETE'].includes(method)) return withCors(jsonError(405, 'method not allowed'));
    const text = await request.text();
    if (new TextEncoder().encode(text).length > 2048) return withCors(jsonError(413, '登记内容过长'));
    let body;
    try { body = JSON.parse(text); } catch { return withCors(jsonError(400, '登记内容格式有误')); }
    return withCors(await (method === 'POST' ? saveEmailRegistration : removeEmailRegistration)(env,user.id,body));
  }

  if (path === '/api/reminders' || path.startsWith('/api/reminders/')) {
    const user = await sessionUser(request, env);
    if (!user) return withCors(jsonError(401, '请先登录'));
    if (method === 'GET' && path === '/api/reminders') return withCors(Response.json(await reminderStatus(env,user.id)));
    if (method === 'POST' && path === '/api/reminders/prompt-seen') return withCors(await acknowledgeReminderPrompt(env,user.id));
    const kind=path.slice('/api/reminders/'.length), body=await readJson(request);
    if (method === 'POST') return withCors(await reserveReminder(env,user.id,kind,body));
    if (method === 'DELETE') return withCors(await cancelReminder(env,user.id,kind,body));
    return withCors(jsonError(405,'method not allowed'));
  }

  if (method === 'POST' && /^\/api\/groups\/[^/]+\/compare$/.test(path)) {
    const user = await sessionUser(request, env);
    if (!user) return withCors(jsonError(401, '请先登录'));
    if (!completeProfile(user)) return withCors(profileRequired());
    return withCors(await groupPk(env, user, path.split('/')[3], await readJson(request), userOrigin(env, request)));
  }

  if (method === 'GET' && ['/api/my/calendar', '/api/my/weekly', '/api/my/daily'].includes(path)) {
    const user = await sessionUser(request, env);
    if (!user) return withCors(jsonError(401, '请先登录'));
    if (path === '/api/my/daily') return withCors(await dailyReport(env,user.id,url.searchParams.get('day')));
    return withCors(await (path === '/api/my/calendar' ? calendarReport(env, user.id, url.searchParams.get('month'))
      : weeklyReport(env, user.id, url.searchParams.get('week'))));
  }
  if (method === 'GET' && path === '/api/insights/trends') {
    const query = trendQuery(url);
    return withCors(query ? await trendReport(env, query) : jsonError(400, '趋势榜参数无效'));
  }

  if (method === 'GET' && ['/api/my/analysis', '/api/insights'].includes(path)) {
    const query = analyticsQuery(url);
    if (!query) return withCors(jsonError(400, '分析参数无效'));
    const mine = path === '/api/my/analysis';
    const user = mine ? await sessionUser(request, env) : null;
    if (mine && !user) return withCors(jsonError(401, '请先登录'));
    if (mine) {
      const ready = await env.DB.prepare('SELECT 1 AS ready WHERE EXISTS(SELECT 1 FROM usage_device_state WHERE user_id=?1 AND active=1) OR EXISTS(SELECT 1 FROM usage_sync_state WHERE user_id=?1)').bind(user.id).first();
      if (!ready && await env.DB.prepare('SELECT 1 AS found FROM daily_stats WHERE user_id=?1 LIMIT 1').bind(user.id).first())
        return withCors(jsonError(409, '请先在电脑更新同步程序，以查看含缓存的总用量'));
    }
    if (url.searchParams.get('bundle') === '1' && !query.tool) {
      const bundle=await analyticsBundle(env,{scope:mine?'mine':'public',userId:user?.id,...query});
      if (!mine) for (const data of Object.values(bundle)) data.access=insightPolicy(env,'community_audience');
      return withCors(Response.json(bundle));
    }
    const rows = await analyticsRows(env, { scope: mine ? 'mine' : 'public', userId: user?.id, ...query });
    return withCors(Response.json({ ...aggregateAnalytics(rows).data,
      ...(mine ? {} : { access: insightPolicy(env, 'community_audience') }) }));
  }
  if (method === 'GET' && path === '/api/insights/users') {
    const denied = requireInsightAccess(env, 'community_audience');
    if (denied) return withCors(denied);
    const query = analyticsQuery(url), name = url.searchParams.get('name') || '';
    const offsetText = url.searchParams.get('offset') || '0', snapshot = url.searchParams.get('snapshot') || '';
    const offset = Number(offsetText);
    if (!query || !name.trim() || name.length > 100 || !/^\d{1,8}$/.test(offsetText) ||
      (offset > 0 && !/^[a-f0-9]{64}$/.test(snapshot))) return withCors(jsonError(400, '数据参数无效，请重新选择'));
    return withCors(await communityAudience(env, { ...query, name, offset, snapshot }, userOrigin(env, request)));
  }

  if (method === 'GET' && ['/api/my/overview','/api/my/groups-overview'].includes(path)) {
    const user = await sessionUser(request, env);
    if (!user) return withCors(jsonError(401,'请先登录'));
    if (user.disabled_at) return withCors(jsonError(403,'账号已停用'));
    const profileTask = publicUser(env,user.id,userOrigin(env,request));
    if (path.endsWith('/groups-overview')) {
      const [profile,rankings] = await Promise.all([profileTask,rankingsOverview(env,user,url.searchParams.get('period'))]);
      return withCors(Response.json({user:profile,rankings}));
    }
    const [profile,response] = await Promise.all([profileTask,myUsage(request,env,url,null,user)]), data = await response.json();
    return withCors(Response.json({user:profile,...(response.ok ? {usage:data} : {usage:null,usage_error:{...data,statusCode:response.status}})}));
  }
  if (method === 'GET' && /^\/api\/groups\/[a-z0-9]+\/page$/.test(path)) {
    const user = await sessionUser(request, env);
    if (!user) return withCors(jsonError(401,'请先登录'));
    if (user.disabled_at) return withCors(jsonError(403,'账号已停用'));
    const id = path.split('/')[3], response = await groupInfo(request,env,'/api/groups/'+id,user);
    if (!response.ok) return withCors(response);
    const group = await response.json(), profileTask = publicUser(env,user.id,userOrigin(env,request));
    if (!group.joined || !completeProfile(user)) return withCors(Response.json({user:await profileTask,group,board:null,insights:null}));
    const boardUrl = new URL(request.url);boardUrl.searchParams.set('scope','group');boardUrl.searchParams.set('id',id);
    const [profile,boardResponse,analysis] = await Promise.all([profileTask,leaderboard(request,env,boardUrl,{user,group}), (async()=>{
      try { const loaded=await loadGroupInsights(env,user.id,id,usageWindow(url.searchParams.get('period')).period,Date.now(),group);
        return loaded instanceof Response ? {insights:null,insights_error:(await loaded.json()).error} : {insights:loaded.report,insights_error:''};
      } catch { return {insights:null,insights_error:'群数据暂不可用，请重试'}; }
    })()]);
    if (!boardResponse.ok) return withCors(boardResponse);
    return withCors(Response.json({user:profile,group,board:await boardResponse.json(),...analysis}));
  }

  // ---- 小程序身份 ----
  if (method === 'POST' && path === '/api/wx/session') return withCors(await wxSession(request, env));
  if (method === 'GET' && path === '/api/wx/share-code') {
    const id = url.searchParams.get('share');
    if (id && !await readShare(env, id)) return withCors(jsonError(404, '分享记录已失效或已被取消'));
    return withCors(await shareCode(env, url.origin, typeof caches === 'undefined' ? null : caches.default, id || null, url.searchParams.get('mode') || 'achievement'));
  }
  if (method === 'POST' && path === '/api/shares') {
    const user = await sessionUser(request, env);
    if (!user) return withCors(jsonError(401, '请先登录'));
    const body = await readJson(request);
    let milestone = null;
    if (body?.style === 'milestone') {
      if (user.disabled_at) return withCors(jsonError(403,'账号已停用'));
      milestone = await achievementShare(env,user.id,body);
      if (milestone instanceof Response) return withCors(milestone);
    }
    const usageUrl = new URL(request.url); usageUrl.searchParams.set('period', milestone ? 'all' : body?.period || 'day');
    if (body?.style === 'daily' && !validDay(body.day)) return withCors(jsonError(400,'日报分享日期无效'));
    if (body?.style === 'calendar') {
      if (typeof body.month !== 'string' || (body.show_amount !== undefined && typeof body.show_amount !== 'boolean')) return withCors(jsonError(400,'日历分享参数无效'));
      const response = await calendarReport(env,user.id,body.month);
      if (!response.ok) return withCors(response);
      const calendar = await response.json();
      if (body.calendar_snapshot !== undefined && body.calendar_snapshot !== calendar.snapshot)
        return withCors(Response.json({error:'日历数据已有更新，请刷新后重新分享',code:'CALENDAR_CHANGED'},{status:409}));
      if (!calendar.summary.reported_days) return withCors(Response.json({error:'先同步一份用量，再生成分享记录',code:'NO_USAGE'},{status:400}));
      calendar.show_amount = body.show_amount === true;
      const usage = {period:'month',from:calendar.month+'-01',to:calendar.heatmap.to,timezone:calendar.timezone,token_basis:calendar.token_basis,
        summary:{tokens:calendar.summary.tokens,requests:calendar.daily.reduce((sum,row)=>sum+(row.requests||0),0),active_days:calendar.summary.active_days},tools:[],calendar};
      return withCors(await createShare(env,await publicUser(env,user.id,userOrigin(env,request)),usage,'calendar'));
    }
    const result = body?.style === 'daily' ? await dailyReport(env,user.id,body.day)
      : body?.style === 'weekly' ? await weeklyReport(env, user.id, body.week) : await myUsage(request, env, usageUrl, null, user);
    if (!result.ok) return withCors(result);
    const usage = await result.json();
    if (body?.style === 'weekly' && body.week_snapshot !== usage.snapshot)
      return withCors(Response.json({ error: '周报数据已有更新，请刷新后重新分享', code: 'WEEK_CHANGED' }, { status: 409 }));
    if (body?.style === 'daily' && body.day_snapshot !== usage.snapshot)
      return withCors(Response.json({ error: '日报数据已有更新，请刷新后重新分享', code: 'DAY_CHANGED' }, { status: 409 }));
    if (!usage.has_history && !milestone) return withCors(Response.json({error:'先同步一份用量，再生成分享记录',code:'NO_USAGE'},{status:400}));
    if (milestone) usage.milestone = milestone;
    if (body?.group_id !== undefined) {
      if (typeof body.group_id !== 'string' || !body.group_id || body.group_id.length > 128)
        return withCors(jsonError(400, '群榜参数无效'));
      const group = await groupShareStanding(env, user, usage, body.group_id);
      if (group instanceof Response) return withCors(group);
      usage.group_standing = group;
    }
    let ranking=null;
    if (body?.include_ranking === true) {
      if (body.style && body.style !== 'usage') return withCors(jsonError(400,'排行榜分享类型无效'));
      const boardUrl = new URL(request.url);boardUrl.searchParams.set('scope','global');boardUrl.searchParams.set('period',usage.period);
      const response=await leaderboard(request,env,boardUrl,{user});if (!response.ok) return withCors(response);
      ranking=await response.json();
      if (usage.standing.rank != null && (ranking.me?.rank !== usage.standing.rank || ranking.me?.tokens !== usage.summary.tokens))
        return withCors(jsonError(409,'榜单已有更新，请重新生成'));
      ranking.entries=ranking.entries.slice(0,5);
    }
    const response=await createShare(env,await publicUser(env,user.id,userOrigin(env,request)),usage,
      ['receipt','tools','weekly','daily','milestone'].includes(body?.style) ? body.style : 'usage');
    if (!ranking || !response.ok) return withCors(response);
    return withCors(Response.json({...await response.json(),ranking}));
  }
  if (method === 'POST' && /^\/api\/shares\/[0-9a-f]{24}\/compare$/.test(path)) {
    const user = await sessionUser(request, env);
    if (!user) return withCors(jsonError(401, '请先登录'));
    let source = await readShare(env, path.split('/')[3]);
    if (source?.style === 'comparison') source = await readShare(env, source.comparison.source_id);
    if (!source) return withCors(jsonError(404, '分享记录已失效或已被取消'));
    const owner = await env.DB.prepare('SELECT user_id FROM usage_shares WHERE id=?1').bind(source.id).first();
    if (owner?.user_id === user.id) return withCors(Response.json({ error: '这是你自己的用量记录', code: 'SELF_COMPARISON' }, { status: 409 }));
    if (!source.usage) return withCors(jsonError(400,'群数据不能用于个人 PK'));
    if (source.usage.token_basis !== 'upstream_total' || source.usage.timezone !== 'Asia/Shanghai')
      return withCors(Response.json({ error: '这份记录的统计口径较早，请使用新分享卡对比', code: 'INCOMPATIBLE_USAGE' }, { status: 409 }));
    if (!USAGE_PERIODS.includes(source.usage.period) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(source.usage.from) || !/^\d{4}-\d{2}-\d{2}$/.test(source.usage.to) ||
      source.usage.from > source.usage.to || source.usage.to > beijingDay())
      return withCors(jsonError(400, '这份记录的日期范围无效'));
    const usageUrl = new URL(request.url);
    usageUrl.searchParams.set('period', source.usage.period);
    const result = await myUsage(request, env, usageUrl, source.usage);
    if (!result.ok) return withCors(result);
    const usage = await result.json();
    if (!usage.reported_days) return withCors(Response.json({ error: '这段日期还没有同步记录', code: 'NO_PERIOD_USAGE',
      from: source.usage.from, to: source.usage.to }, { status: 422 }));
    return withCors(await createShare(env, await publicUser(env, user.id, userOrigin(env, request)), usage, 'comparison', source));
  }
  if (method === 'GET' && path.startsWith('/api/shares/')) {
    const shared = await readShare(env, path.slice('/api/shares/'.length));
    return withCors(shared ? Response.json(shared) : jsonError(404, '分享记录已失效或已被取消'));
  }
  if (method === 'POST' && /^\/api\/shares\/[0-9a-f]{24}\/revoke$/.test(path)) {
    const user = await sessionUser(request, env);
    if (!user) return withCors(jsonError(401, '请先登录'));
    const id = path.split('/')[3];
    const row = await env.DB.prepare('SELECT user_id FROM usage_shares WHERE id=?1').bind(id).first();
    if (!row || row.user_id !== user.id) return withCors(jsonError(404, '分享记录不存在'));
    await env.DB.prepare('UPDATE usage_shares SET revoked_at=?1 WHERE id=?2').bind(Date.now(), id).run();
    return withCors(Response.json({ ok: true }));
  }
  if (method === 'GET' && path === '/api/me') return withCors(await me(request, env));
  if (method === 'DELETE' && path === '/api/account') {
    const user = await sessionUser(request, env);
    if (!user) return withCors(jsonError(401, '登录已失效，请重新登录后核对账号状态'));
    const body = await readJson(request);
    if (body?.confirm !== 'DELETE_ACCOUNT') return withCors(jsonError(400, '请确认注销账号'));
    await deleteAccount(env, user.id);
    return withCors(Response.json({ deleted: true }));
  }
  if (method === 'POST' && path === '/api/profile') return withCors(await setProfile(request, env));
  if (method === 'POST' && path === '/api/profile/ranking') return withCors(await setRanking(request, env));
  if (method === 'GET' && path.startsWith('/avatars/')) return withCors(await avatarResponse(env, path.slice('/avatars/'.length)));

  // ---- 采集接入 ----
  if (method === 'GET' && path === '/api/connect/token') return withCors(await getConnectToken(request, env));
  if (method === 'POST' && path === '/api/connect/token') return withCors(await createConnectToken(request, env));
  if (method === 'POST' && path === '/agent/heartbeat') return withCors(await heartbeat(request, env));
  if (method === 'GET' && path === '/report/capabilities') return withCors(Response.json({ atomic_replace: 1 }));
  if (method === 'POST' && path === '/report') return withCors(await report(request, env));

  // ---- 群 ----
  if (method === 'POST' && /^\/api\/groups\/[a-z0-9]+\/leave$/.test(path)) {
    const user = await sessionUser(request,env);
    if (!user) return withCors(jsonError(401,'请先登录'));
    await env.DB.prepare('DELETE FROM rank_group_members WHERE group_id=?1 AND user_id=?2').bind(path.split('/')[3],user.id).run();
    return withCors(Response.json({ok:true}));
  }
  if (method === 'POST' && path === '/api/groups') return withCors(await createGroup(request, env));
  if (method === 'POST' && path === '/api/groups/resolve') return withCors(await resolveGroup(request, env));
  if (method === 'POST' && path === '/api/groups/join') return withCors(await joinGroup(request, env));
  if (method === 'POST' && /^\/api\/groups\/[a-z0-9]+\/rename$/.test(path)) return withCors(await renameGroup(request, env, path));
  if (method === 'POST' && /^\/api\/groups\/[a-z0-9]+\/visibility$/.test(path)) return withCors(await setGroupVisibility(request, env, path));
  if (method === 'GET' && path === '/api/groups/mine') return withCors(await myGroups(request, env));
  if (['GET','POST'].includes(method) && /^\/api\/groups\/[a-z0-9]+\/insights(?:\/share)?$/.test(path)) {
    const user=await sessionUser(request,env);
    if (!user) return withCors(jsonError(401,'请先登录'));
    const sharing=path.endsWith('/share');
    if ((sharing && method!=='POST') || (!sharing && method!=='GET')) return withCors(jsonError(405,'method not allowed'));
    const body=sharing ? await readJson(request) : null;
    const loaded=await loadGroupInsights(env,user.id,path.split('/')[3],sharing ? body?.period : url.searchParams.get('period') || 'day');
    if (loaded instanceof Response) return withCors(loaded);
    if (!sharing) return withCors(Response.json(loaded.report));
    if (!body?.snapshot || body.snapshot !== loaded.report.snapshot) return withCors(jsonError(409,'群数据已更新，请刷新后再分享'));
    return withCors(await saveShare(env,user.id,{style:'group-insights',report:loaded.report,_group:loaded.guard}));
  }
  if (method === 'GET' && path.startsWith('/api/groups/')) return withCors(await groupInfo(request, env, path));

  // ---- 榜单 ----
  if (method === 'GET' && path === '/api/my/usage') return withCors(await myUsage(request, env, url));
  if (method === 'GET' && path === '/api/my/rankings') return withCors(await myRankings(request, env, url));
  if (method === 'GET' && path === '/api/leaderboard') return withCors(await leaderboard(request, env, url));

  return null;
}

// ================= 小程序身份 =================

async function wxSession(request, env) {
  const body = await readJson(request);
  if (!body) return jsonError(400, 'invalid json');
  const code = String(body.code ?? '').trim();
  if (!code || code.length > 256) return jsonError(400, 'code required');

  let openid;
  let sessionKey = null;
  if (env.WX_APPID && env.WX_APPSECRET) {
    const api = new URL('https://api.weixin.qq.com/sns/jscode2session');
    api.searchParams.set('appid', env.WX_APPID);
    api.searchParams.set('secret', env.WX_APPSECRET);
    api.searchParams.set('js_code', code);
    api.searchParams.set('grant_type', 'authorization_code');
    const res = await fetch(api);
    const data = await res.json().catch(() => ({}));
    if (!data.openid) return jsonError(401, `微信登录失败：${data.errcode ?? ''} ${data.errmsg ?? 'unknown'}`);
    openid = data.openid;
    sessionKey = data.session_key ?? null;
  } else if (env.ALLOW_DEV_LOGIN === '1') {
    // 联调模式：code 即 openid（上线前必须配置 WX_APPSECRET 并移除 ALLOW_DEV_LOGIN）
    openid = 'dev:' + code.replace(/[^\w-]/g, '').slice(0, 64);
    if (!openid.slice(4)) return jsonError(400, 'code required');
  } else {
    return jsonError(503, '登录服务未配置（缺少 WX_APPID/WX_APPSECRET）');
  }

  const now = Date.now();
  const existing = await env.DB.prepare('SELECT id,disabled_at FROM users WHERE openid = ?1').bind(openid).first();
  // A stale session on another phone must not silently recreate a deleted account.
  if (!existing && body.existing_only === true) return Response.json({ error: '账号已注销，请重新登录', code: 'ACCOUNT_DELETED' }, { status: 410 });
  if (existing?.disabled_at) return jsonError(403, '账号已停用');
  let userId;
  if (existing) {
    userId = existing.id;
    await env.DB.prepare('UPDATE users SET updated_at = ?1, session_key = ?2 WHERE id = ?3').bind(now, sessionKey, userId).run();
  } else {
    // ⚠️ D1 把每个 ?N 占位符当独立参数：复用 ?1 必须 bind 对应个数的值，
    // 否则 openid 列会被写入时间戳（真实事故：每次登录都新建用户）
    const ins = await env.DB.prepare('INSERT INTO users (openid, session_key, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)').bind(openid, sessionKey, now).run();
    userId = ins.meta.last_row_id;
  }

  // 登录即发放采集接入码（幂等）：用户不该有任何"手动获取接入码"的动作
  await ensureConnectToken(env, userId);

  const token = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO mp_sessions (token, user_id, expires_at) VALUES (?1, ?2, ?3)')
    .bind(token, userId, now + MP_SESSION_TTL_MS).run();
  return Response.json({ token, user: await publicUser(env, userId, userOrigin(env, request)) });
}

async function sessionUser(request, env) {
  const token = bearerToken(request);
  if (!token) return null;
  const row = await env.DB.prepare(
    'SELECT u.* FROM mp_sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?1 AND s.expires_at > ?2')
    .bind(token, Date.now()).first();
  return row ?? null;
}

async function publicUser(env, userId, origin = '') {
  const [u,health] = await Promise.all([env.DB.prepare(`SELECT u.id, u.openid, u.nickname, u.avatar_path, u.avatar_url, u.rank_hidden,
    c.user_id AS connected_user_id, c.last_report_at,p.awaiting_first_report,p.prompt_seen_at FROM users u
    LEFT JOIN connect_tokens c ON c.user_id=u.id LEFT JOIN reminder_preferences p ON p.user_id=u.id WHERE u.id=?1`).bind(userId).first(),syncHealth(env,userId)]);
  if (!u) throw new Error('ACCOUNT_NOT_FOUND');
  return {
    user_id: u.id,
    ...reminderMeta(u.openid.startsWith('feishu:')?{...env,__feishuReminder:true}:env,u,u.last_report_at),
    nickname: u.nickname,
    avatar_url: u.avatar_path ? `${origin}/avatars/${u.avatar_path}` : (u.avatar_url || null),
    profile_complete: completeProfile(u),
    connected: !!u.connected_user_id,
    // 接入状态三态的依据：connected=有码；last_report_at=数据确实到达过
    last_report_at: u.last_report_at ?? null,
    rank_hidden: !!u.rank_hidden,
    sync_health: health,
  };
}

/** 关闭或恢复排名：只影响榜单展示，不删任何用量。 */
async function setRanking(request, env) {
  const user = await sessionUser(request, env);
  if (!user) return jsonError(401, '请先登录');
  const body = await readJson(request);
  if (typeof body?.hidden !== 'boolean') return jsonError(400, 'hidden 必须是布尔值');
  await env.DB.prepare('UPDATE users SET rank_hidden = ?1, updated_at = ?2 WHERE id = ?3').bind(body.hidden ? 1 : 0, Date.now(), user.id).run();
  return Response.json(await publicUser(env, user.id, userOrigin(env, request)));
}

async function me(request, env) {
  const user = await sessionUser(request, env);
  if (!user) return jsonError(401, '请先登录');
  return Response.json(await publicUser(env, user.id, userOrigin(env, request)));
}

async function setProfile(request, env) {
  const user = await sessionUser(request, env);
  if (!user) return jsonError(401, '请先登录');
  let body, avatar;
  try {
    body = await profileBody(request);
    if (body?.avatar) avatar = await parseAvatar(body.avatar);
  } catch (err) { return jsonError(400, err.message || '资料格式无效'); }
  if (!body) return jsonError(400, '资料不能为空');
  const nickname = sanitizeName(body.nickname);
  if (!nickname) return jsonError(400, '昵称不可用：1-16 个字，且不含链接、@、敏感词');
  const now = Date.now();
  if (avatar) {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO user_avatars (user_id, content, mime_type, updated_at) VALUES (?1, ?2, ?3, ?4)
        ON CONFLICT(user_id) DO UPDATE SET content=excluded.content, mime_type=excluded.mime_type, updated_at=excluded.updated_at`)
        .bind(user.id, avatar.data, avatar.type, now),
      env.DB.prepare('INSERT INTO user_profile_preferences(user_id,nickname_custom) VALUES(?1,1) ON CONFLICT(user_id) DO UPDATE SET nickname_custom=1').bind(user.id),
      env.DB.prepare('UPDATE users SET nickname = ?1, avatar_path = ?2, updated_at = ?3 WHERE id = ?4')
        .bind(nickname, avatar.path, now, user.id),
    ]);
  } else {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO user_profile_preferences(user_id,nickname_custom) VALUES(?1,1) ON CONFLICT(user_id) DO UPDATE SET nickname_custom=1').bind(user.id),
      env.DB.prepare('UPDATE users SET nickname = ?1, updated_at = ?2 WHERE id = ?3').bind(nickname, now, user.id),
    ]);
  }
  return Response.json(await publicUser(env, user.id, userOrigin(env, request)));
}


// ================= 采集接入 =================

/** 确保用户有接入码（幂等）：登录即发放，老用户缺码自愈 */
async function ensureConnectToken(env, userId) {
  const existing = await env.DB.prepare('SELECT token FROM connect_tokens WHERE user_id = ?1').bind(userId).first();
  if (existing) return existing.token;
  const token = hexToken(16);
  await env.DB.prepare('INSERT INTO connect_tokens (token, user_id, created_at) VALUES (?1, ?2, ?3)')
    .bind(token, userId, Date.now()).run();
  return token;
}

/** 查看当前接入码；不存在则自动补发（GET 永远有码可复制） */
async function getConnectToken(request, env) {
  const user = await sessionUser(request, env);
  if (!user) return jsonError(401, '请先登录');
  if (user.disabled_at) return jsonError(403,'账号已停用');
  const token = await ensureConnectToken(env, user.id);
  const row = await env.DB.prepare('SELECT last_report_at FROM connect_tokens WHERE user_id = ?1').bind(user.id).first();
  return Response.json({
    connected: true,
    user_id:user.id,
    ...await connectionReminderMeta(env,user.id,row?.last_report_at),
    token,
    last_report_at: row?.last_report_at ?? null,
    sync_health: await syncHealth(env, user.id),
    ...installCommands(env, request, token),
  });
}

/** 创建/重置接入码（每用户一个活跃码；重置即作废旧码） */
async function createConnectToken(request, env) {
  const user = await sessionUser(request, env);
  if (!user) return jsonError(401, '请先登录');
  const token = hexToken(16);
  const now = Date.now();
  const batch = [
    env.DB.prepare("UPDATE reminder_jobs SET state=CASE WHEN state='sending' THEN 'unknown' ELSE 'cancelled' END,error_code='CREDENTIAL_RESET',updated_at=?2 WHERE user_id=?1 AND state IN ('pending','sending')").bind(user.id,now),
    env.DB.prepare('DELETE FROM reminder_failure_runs WHERE user_id=?1').bind(user.id),
    env.DB.prepare('DELETE FROM feishu_reminder_failure_runs WHERE user_id=?1').bind(user.id),
    env.DB.prepare("UPDATE feishu_reminder_jobs SET state=CASE WHEN state='sending' THEN 'unknown' ELSE 'cancelled' END,error_code='CREDENTIAL_RESET',updated_at=?2 WHERE user_id=?1 AND state IN ('pending','sending')").bind(user.id,now),
    env.DB.prepare('DELETE FROM sync_agents WHERE user_id=?1').bind(user.id),
    env.DB.prepare('DELETE FROM connect_tokens WHERE user_id = ?1').bind(user.id),
    env.DB.prepare('INSERT INTO connect_tokens (token, user_id, created_at) VALUES (?1, ?2, ?3)').bind(token, user.id, now),
  ];
  await env.DB.batch(batch);
  return Response.json({ token, ...installCommands(env, request, token) });
}

/** 采集端 v2：原版 total_tokens，北京时间日桶，输入/输出/缓存分别保留。 */
async function report(request, env) {
  const token = bearerToken(request);
  if (!token) return jsonError(401, 'missing bearer token');
  const conn = await env.DB.prepare('SELECT * FROM connect_tokens WHERE token = ?1').bind(token).first();
  if (!conn) return jsonError(401, 'invalid connect token');
  // Accounts disabled in the admin database keep their data but can no longer upload.
  const owner = await env.DB.prepare('SELECT disabled_at FROM users WHERE id = ?1').bind(conn.user_id).first();
  if (!owner) return jsonError(401, 'invalid connect token');
  if (owner?.disabled_at) return jsonError(403, '账号已停用');
  const now = Date.now();
  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_REPORT_BODY) return jsonError(413, 'report too large');
  const body = await readJson(request);
  // 限流按设备而不是按接入码：同一账号的多台电脑可以各自上报，互不挤占。
  const device = typeof body?.device_id === 'string'
    ? await env.DB.prepare('SELECT last_report_at FROM usage_device_state WHERE user_id=?1 AND device_id=?2')
      .bind(conn.user_id, body.device_id).first()
    : null;
  if (device?.last_report_at && now - device.last_report_at < REPORT_MIN_INTERVAL_MS) {
    return Response.json({ error: '上报过于频繁，请稍后重试' }, { status: 429,
      headers: { 'retry-after': String(Math.ceil((REPORT_MIN_INTERVAL_MS - (now - device.last_report_at)) / 1000)) } });
  }
  return storeTotalReport(env, conn, body, now);
}

// ================= 群 =================

// ═══ 群身份识别：预览后明确确认加入，一群一榜 ═══

async function decryptWechatData(sessionKeyB64, encryptedB64, ivB64) {
  const dec = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', dec(sessionKeyB64), { name: 'AES-CBC' }, false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: dec(ivB64) }, key, dec(encryptedB64));
  return JSON.parse(new TextDecoder().decode(plain));
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 卡片进入时的群身份解析：
 * 1. 解密 getGroupEnterInfo → opengid（每小程序群匿名标识）→ 哈希
 * 2. 默认仅查询本群信息，不创建榜单、不加入成员。
 * 3. 用户确认后再次验证群身份，与预览的群一致才加入或创建唯一榜单。
 * 分享卡片的 g 仅是历史链接信息，不能用于决定群归属。
 */
async function resolveGroup(request, env) {
  const user = await sessionUser(request, env);
  if (!user) return jsonError(401, '请先登录');
  const body = await readJson(request);
  if (!body || !body.encrypted_data || !body.iv) return jsonError(400, '缺少加密数据');

  const skRow = await env.DB.prepare('SELECT session_key FROM users WHERE id = ?1').bind(user.id).first();
  if (!skRow?.session_key) return jsonError(400, '缺少会话密钥：请从群聊分享卡片进入小程序');
  let groupOpenId;
  try {
    const data = await decryptWechatData(skRow.session_key, body.encrypted_data, body.iv);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return jsonError(400, '群身份数据格式无效，请重新从群卡片进入');
    }
    // getGroupEnterInfo 的官方开放数据结构包含 opengid，未要求 watermark。
    // 密文仍必须由当前用户在本小程序的 session_key 解密；有水印时严格验证，
    // 不把“未返回水印”误判为“属于其他小程序”。旧字段仍要求有效水印。
    const hasWatermark = Object.prototype.hasOwnProperty.call(data, 'watermark');
    const hasOpenGid = typeof data.opengid === 'string' && !!data.opengid.trim();
    if (hasWatermark && env.WX_APPID && data.watermark?.appid !== env.WX_APPID) {
      return jsonError(400, '群身份不属于当前小程序，请重新从群卡片进入');
    }
    // chat_type 1/2 是单聊（open_single_roomid），没有群身份可绑定。
    if (!hasOpenGid && ([1, 2].includes(Number(data.chat_type)) || data.open_single_roomid)) return jsonError(400, '群榜需要在微信群里打开');
    if (!hasWatermark && !hasOpenGid) return jsonError(400, '群数据缺少有效的群标识，请重新从群卡片进入');
    // getGroupEnterInfo 使用 opengid；旧 getShareInfo 使用 openGId。
    // group_openid 是用户在群内的标识，绝不能据此建群，否则一人一榜。
    const ids = [data.opengid, data.openGId, data.groupOpenId]
      .filter(id => typeof id === 'string' && id.trim());
    if (new Set(ids).size > 1) return jsonError(400, '群身份信息不一致，请重新从群卡片进入');
    groupOpenId = ids[0] || null;
  } catch (e) {
    return jsonError(400, '群标识解密失败（会话密钥过期）：请退出小程序后从群卡片重新进入');
  }
  if (!groupOpenId) return jsonError(400, '未能识别群身份：请从群聊分享卡片进入');
  const hash = await sha256Hex(groupOpenId);

  // 分享路径中的 g/id 不参与绑定；预览和确认必须指向同一个真实群。
  const bound = await env.DB.prepare('SELECT id, name FROM rank_groups WHERE group_openid_hash = ?1 ORDER BY created_at, id LIMIT 1').bind(hash).first();
  if (body.confirm !== true) {
    const member = bound && await env.DB.prepare('SELECT 1 AS joined FROM rank_group_members WHERE group_id=?1 AND user_id=?2').bind(bound.id,user.id).first();
    const count = bound && await env.DB.prepare('SELECT COUNT(*) AS n FROM rank_group_members WHERE group_id=?1').bind(bound.id).first();
    return Response.json({ id: bound?.id || '', name: bound?.name || DEFAULT_GROUP_NAME, exists: !!bound,
      joined: !!member, members: count?.n || 0, group_ref: hash });
  }
  if (body.expected_group_ref !== hash) return jsonError(409, '当前微信群已变化，请重新识别并确认加入');
  if (!completeProfile(user)) return profileRequired();
  if (bound) {
    await env.DB.prepare('INSERT OR IGNORE INTO rank_group_members (group_id, user_id, joined_at) VALUES (?1, ?2, ?3)')
      .bind(bound.id, user.id, Date.now()).run();
    return Response.json({ id: bound.id, name: bound.name, bound: true, joined: true });
  }

  // 建榜时可顺带起名；留空用默认名。名称不合规时不建榜，避免留下半成品。
  let name = DEFAULT_GROUP_NAME;
  if (body.name != null && String(body.name).trim()) {
    name = sanitizeGroupName(body.name);
    if (!name) return jsonError(400, '群名不可用：1-100 个字，且不含链接、@、敏感词');
  }
  // SQLite 的条件 INSERT 是原子的；D1 batch 内再按哈希入群，避免并发首次进入建出两张榜。
  const id = groupId();
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO rank_groups (id, name, owner_user_id, created_at, group_openid_hash)
      SELECT ?1, ?2, ?3, ?4, ?5 WHERE NOT EXISTS (SELECT 1 FROM rank_groups WHERE group_openid_hash = ?5)`)
      .bind(id, name, user.id, Date.now(), hash),
    env.DB.prepare(`INSERT OR IGNORE INTO rank_group_members (group_id, user_id, joined_at)
      SELECT id, ?2, ?3 FROM rank_groups WHERE group_openid_hash = ?1 ORDER BY created_at, id LIMIT 1`)
      .bind(hash, user.id, Date.now()),
  ]);
  const group = await env.DB.prepare('SELECT id, name FROM rank_groups WHERE group_openid_hash = ?1 ORDER BY created_at, id LIMIT 1').bind(hash).first();
  return Response.json({ ...group, created: group.id === id, bound: true, joined: true });
}

async function createGroup(request, env) {
  const user = await sessionUser(request, env);
  if (!user) return jsonError(401, '请先登录');
  return jsonError(409, '请分享卡片到微信群，再从群卡片进入创建本群榜单');
}

/** 发起者随时可改名；仍是默认名时任何成员可起一次名。名称不影响真实微信群的唯一绑定。 */
async function renameGroup(request, env, path) {
  const user = await sessionUser(request, env);
  if (!user) return jsonError(401, '请先登录');
  const id = path.split('/')[3];
  const body = await readJson(request);
  const name = sanitizeGroupName(body?.name);
  if (!name) return jsonError(400, '群名不可用：1-100 个字，且不含链接、@、敏感词');
  const g = await env.DB.prepare('SELECT owner_user_id, name FROM rank_groups WHERE id = ?1').bind(id).first();
  if (!g) return jsonError(404, '群不存在或已解散');
  if (g.owner_user_id === user.id) {
    const result = await env.DB.prepare('UPDATE rank_groups SET name = ?1 WHERE id = ?2 AND owner_user_id=?3 AND EXISTS(SELECT 1 FROM users WHERE id=?3)').bind(name, id, user.id).run();
    if (!result.meta?.changes) return jsonError(409, '群榜权限已变化，请重新进入');
    return Response.json({ id, name });
  }
  const member = await env.DB.prepare('SELECT 1 AS x FROM rank_group_members WHERE group_id = ?1 AND user_id = ?2').bind(id, user.id).first();
  if (!member || g.name !== DEFAULT_GROUP_NAME) return jsonError(403, '群榜已有名字，只有发起者可以修改');
  // 条件更新：两名成员同时起名时只有第一个生效。
  const res = await env.DB.prepare('UPDATE rank_groups SET name = ?1 WHERE id = ?2 AND name = ?3 AND EXISTS(SELECT 1 FROM rank_group_members WHERE group_id=?2 AND user_id=?4)').bind(name, id, DEFAULT_GROUP_NAME, user.id).run();
  if (!res.meta?.changes) return jsonError(409, '群榜刚被其他成员起好名字');
  return Response.json({ id, name });
}

/** 成员设置自己在本群是否显示排名；只影响本群榜单。 */
async function setGroupVisibility(request, env, path) {
  const user = await sessionUser(request, env);
  if (!user) return jsonError(401, '请先登录');
  const id = path.split('/')[3];
  const body = await readJson(request);
  if (typeof body?.hidden !== 'boolean') return jsonError(400, 'hidden 必须是布尔值');
  const res = await env.DB.prepare('UPDATE rank_group_members SET hidden = ?1 WHERE group_id = ?2 AND user_id = ?3').bind(body.hidden ? 1 : 0, id, user.id).run();
  if (!res.meta?.changes) return jsonError(403, '你还没有加入这个群');
  return Response.json({ id, my_hidden: body.hidden });
}

async function joinGroup(request, env) {
  const user = await sessionUser(request, env);
  if (!user) return jsonError(401, '请先登录');
  const body = await readJson(request);
  if (!body) return jsonError(400, 'invalid json');
  const id = String(body.id ?? '').trim();
  const group = await env.DB.prepare('SELECT id, name FROM rank_groups WHERE id = ?1').bind(id).first();
  if (!group) return jsonError(404, '群不存在或已解散');
  const member = await env.DB.prepare('SELECT 1 AS joined FROM rank_group_members WHERE group_id = ?1 AND user_id = ?2').bind(id, user.id).first();
  if (!member) return jsonError(403, '请从所在微信群的分享卡片进入，验证群身份并确认加入');
  return Response.json({ id: group.id, name: group.name });
}

async function myGroups(request, env) {
  const user = await sessionUser(request, env);
  if (!user) return jsonError(401, '请先登录');
  const rows = await env.DB.prepare(`
    SELECT g.id, g.name, mm.hidden AS my_hidden,
           (SELECT COUNT(*) FROM rank_group_members m WHERE m.group_id = g.id) AS members
    FROM rank_groups g
    JOIN rank_group_members mm ON mm.group_id = g.id AND mm.user_id = ?1
    ORDER BY g.created_at DESC LIMIT 50`).bind(user.id).all();
  return Response.json({ groups: rows.results });
}

async function groupInfo(request, env, path, actor = null) {
  const id=path.split('/')[3];if(!id || path.split('/').length!==4)return null;
  const user=actor || await sessionUser(request,env);
  const group=await env.DB.prepare(`SELECT g.id,g.name,g.owner_user_id,g.created_at,
    (SELECT COUNT(*) FROM rank_group_members WHERE group_id=g.id) AS members,
    (SELECT hidden FROM rank_group_members WHERE group_id=g.id AND user_id=?2) AS my_hidden,
    EXISTS(SELECT 1 FROM rank_group_members WHERE group_id=g.id AND user_id=?2) AS joined
    FROM rank_groups g WHERE g.id=?1`).bind(id,user?.id ?? null).first();
  if(!group)return jsonError(404,'群不存在或已解散');
  const joined=user ? !!group.joined : null,named=group.name!==DEFAULT_GROUP_NAME;
  return Response.json({id:group.id,name:group.name,members:group.members,created_at:group.created_at,joined,
    owner_id:group.owner_user_id,named,can_rename:!!user && (group.owner_user_id===user.id || (joined && !named)),my_hidden:!!group.my_hidden});
}

// ================= 榜单 =================

/**
 * GET /api/leaderboard?scope=global|group&id=<群id>&period=day|week|month|all
 * 可选 Authorization: Bearer <会话token> → 响应带 me（我的排名，50 名外也能查到）
 * 群榜和广场榜每页 50 人；续页携带 offset 与首屏 snapshot，数据变化返回 409，避免拼接不同排名。
 */
async function leaderboard(request, env, url, context = {}) {
  const scope = url.searchParams.get('scope') === 'group' ? 'group' : 'global';
  const groupIdParam = String(url.searchParams.get('id') ?? '').trim();
  const period = usageWindow(url.searchParams.get('period')).period;
  const offsetText = url.searchParams.get('offset') || '0';
  const offset = Number(offsetText);
  const previousSnapshot = url.searchParams.get('snapshot') || '';
  if ((!/^\d{1,9}$/.test(offsetText) || !Number.isSafeInteger(offset) ||
    (offset > 0 && !/^[a-f0-9]{64}$/.test(previousSnapshot)))) return jsonError(400, '分页参数无效，请刷新榜单');

  const session = context.user || await sessionUser(request, env);
  let group = null;
  if (scope === 'group') {
    if (!groupIdParam) return jsonError(400, 'scope=group 需要 id 参数');
    group = context.group || await env.DB.prepare(`SELECT id, name,
      (SELECT COUNT(*) FROM rank_group_members WHERE group_id = ?1) AS members
      FROM rank_groups WHERE id = ?1`).bind(groupIdParam).first();
    if (!group) return jsonError(404, '群不存在或已解散');
    const viewer = session;
    if (!viewer) return jsonError(401, '请先登录');
    const member = context.group?.joined ? true : await env.DB.prepare('SELECT 1 AS joined FROM rank_group_members WHERE group_id=?1 AND user_id=?2').bind(group.id,viewer.id).first();
    if (!member) return jsonError(403, '请从微信群卡片进入并确认加入后查看本群排名');
    if (!completeProfile(viewer)) return profileRequired();
  }

  const today = beijingDay();
  const range = usageWindow(period);
  const from = range.from, to = period === 'all' ? '9999-12-31' : range.to;

  const memberFilter = scope === 'group' ? ` AND ds.user_id IN (${groupMembers('?3')})` : '';
  const binds = scope === 'group' ? [from, to, group.id] : [from, to];
  // 双指标榜单：tokens（默认）或 credits（积分计费工具，Qoder 等）
  const metric = url.searchParams.get('metric') === 'credits' ? 'credits' : 'tokens';
  const creditsSum = `SUM(COALESCE(json_extract(ds.credits_json,'$.total'),0))`;
  // 显式聚合表达式：HAVING 里写别名 tokens 会解析到基础列（非聚合），有 0 值日时整组被误过滤
  const metricSql = metric === 'credits' ? creditsSum : 'SUM(ds.tokens)';

  // 广场（全站）连没有上报、0 token 的成员也列出：只要绑定过电脑或加入过群榜。
  // 群榜仍只列本群有用量的人，避免把从未上报的成员塞进群内名次。
  const rowsTask = scope === 'global'
    ? env.DB.prepare(`
        SELECT u.id AS uid, u.nickname, u.avatar_path, u.avatar_url,
               COALESCE(a.tokens, 0) AS tokens, COALESCE(a.requests, 0) AS requests,
               COALESCE(a.cache, 0) AS cache, COALESCE(a.credits, 0) AS credits
        FROM users u
        LEFT JOIN (
          SELECT ds.user_id AS uid, SUM(ds.tokens) AS tokens, SUM(ds.requests) AS requests,
                 SUM(ds.cache_read + ds.cache_write) AS cache, ${creditsSum} AS credits
          FROM public_usage ds
          WHERE ds.day >= ?1 AND ds.day <= ?2
          GROUP BY ds.user_id
        ) a ON a.uid = u.id
        WHERE u.disabled_at IS NULL AND u.rank_hidden = 0
          AND (a.uid IS NOT NULL
               OR EXISTS (SELECT 1 FROM connect_tokens c WHERE c.user_id = u.id)
               OR EXISTS (SELECT 1 FROM rank_group_members m WHERE m.user_id = u.id))
        ORDER BY ${metric === 'credits' ? 'credits' : 'tokens'} DESC, uid ASC`).bind(from, to).all()
    : env.DB.prepare(`
        SELECT u.id AS uid, u.nickname, u.avatar_path, u.avatar_url,
               SUM(ds.tokens) AS tokens, SUM(ds.requests) AS requests,
               SUM(ds.cache_read + ds.cache_write) AS cache,
               ${creditsSum} AS credits
        FROM public_usage ds JOIN users u ON u.id = ds.user_id
        WHERE ds.day >= ?1 AND ds.day <= ?2${memberFilter}
        GROUP BY ds.user_id HAVING ${metricSql} > 0
        ORDER BY ${metricSql} DESC, uid ASC`).bind(...binds).all();

  const modelTask = env.DB.prepare(`
    SELECT ds.user_id AS uid, json_extract(je.value, '$[0]') AS model,
           SUM(json_extract(je.value, '$[1]')) AS t
    FROM public_usage ds, json_each(ds.models_json) je
    WHERE ds.day >= ?1 AND ds.day <= ?2${memberFilter}
    GROUP BY ds.user_id, model`).bind(...binds).all();
  // 使用率最高的工具：与榜单同一统计周期，Token 榜按 tokens、纯积分用户回退到积分口径的计费工具
  const toolTask = env.DB.prepare(`
    SELECT ds.user_id AS uid, json_extract(je.value, '$[0]') AS tool,
           SUM(json_extract(je.value, '$[1]')) AS t
    FROM public_usage ds, json_each(ds.tools_json) je
    WHERE ds.day >= ?1 AND ds.day <= ?2${memberFilter}
    GROUP BY ds.user_id, tool`).bind(...binds).all();
  const creditToolTask = env.DB.prepare(`
    SELECT ds.user_id AS uid, json_extract(je.value, '$[0]') AS tool,
           SUM(json_extract(je.value, '$[1]')) AS t
    FROM public_usage ds, json_each(CASE WHEN json_type(ds.credits_json)='object' THEN ds.credits_json ELSE '{}' END, '$.tools') je
    WHERE ds.day >= ?1 AND ds.day <= ?2${memberFilter}
    GROUP BY ds.user_id, tool`).bind(...binds).all();
  // 更新时间：所选范围内最后一次数据写入
  const updateTask = env.DB.prepare(`SELECT MAX(updated_at) AS ts FROM public_usage ds WHERE ds.day >= ?1 AND ds.day <= ?2${memberFilter}`).bind(...binds).first();

  const globalTask = scope === 'group' ? env.DB.prepare(`SELECT ds.user_id AS uid, SUM(ds.tokens) AS t, ${creditsSum} AS c
    FROM public_usage ds WHERE ds.day >= ?1 AND ds.day <= ?2
    GROUP BY ds.user_id HAVING ${metricSql} > 0
    ORDER BY ${metricSql} DESC, uid ASC`).bind(from, to).all() : Promise.resolve(null);
  const [rows, modelRows, toolRows, creditToolRows, upRow, allRows] = await Promise.all([rowsTask, modelTask, toolTask, creditToolTask, updateTask, globalTask]);
  const globalRankMap = allRows ? new Map(allRows.results.map((r, i) => [r.uid, i + 1])) : null;
  // Group aggregates also supply the total and a stable fingerprint. Only one
  // page is returned to the phone; raw user IDs never leave the server.
  const snapshot = await rankSnapshot(group, period, today, rows.results);
  if (offset > 0 && previousSnapshot !== snapshot) return jsonError(409, '榜单已有更新，请刷新后继续查看');
  const pageRows = rows.results.slice(offset, offset + LEADERBOARD_LIMIT);
  const nextOffset = offset + pageRows.length;

  const topOf = (detailRows, field) => {
    const top = new Map();
    for (const r of detailRows.results) {
      const cur = top.get(r.uid);
      if (!cur || r.t > cur.t) top.set(r.uid, { [field]: r[field], t: r.t });
    }
    return top;
  };
  const topModel = topOf(modelRows, 'model');
  const topTool = topOf(toolRows, 'tool');
  const topCreditTool = topOf(creditToolRows, 'tool');
  const toolOf = (uid) => topTool.get(uid)?.tool ?? topCreditTool.get(uid)?.tool ?? null;

  const origin = userOrigin(env, request);
  const entries = pageRows.map((r, i) => ({
    rank: offset + i + 1,
    nickname: r.nickname || `AI玩家-${String(r.uid).slice(-4).padStart(4, '0')}`,
    avatar_url: r.avatar_path ? `${origin}/avatars/${r.avatar_path}` : (r.avatar_url || null),
    tokens: r.tokens,
    credits: Math.round((r.credits || 0) * 1e6) / 1e6,
    requests: r.requests,
    cache: r.cache || 0,
    top_model: topModel.get(r.uid)?.model ?? null,
    top_tool: toolOf(r.uid),
    global_rank: globalRankMap ? (globalRankMap.get(r.uid) ?? null) : null,
  }));

  // 我的排名：直接取全量聚合里的位置（广场包含 0 用量成员，群榜只含本群有用量的人）
  let me = null;
  if (session) {
    const idx = rows.results.findIndex((r) => r.uid === session.id);
    if (idx >= 0) {
      const mine = rows.results[idx];
      // 群榜时 me.rank 是群内名次，global_rank 是广场名次；全局榜两者相同
      me = { rank: idx + 1, tokens: mine.tokens, credits: Math.round((mine.credits || 0) * 1e6) / 1e6, requests: mine.requests,
        top_model: topModel.get(session.id)?.model ?? null,
        top_tool: toolOf(session.id),
        global_rank: globalRankMap ? (globalRankMap.get(session.id) ?? null) : idx + 1 };
    }
  }

  return Response.json({
    scope, period, metric, day: today,
    group: group ? { id: group.id, name: group.name } : null,
    entries, me,
    ...(group ? { members: group.members } : {}),
    total: rows.results.length, snapshot,
    has_more: nextOffset < rows.results.length,
    next_offset: nextOffset < rows.results.length ? nextOffset : null,
    updated_at: upRow?.ts ?? null,
  });
}

// ================= 杂项 =================

async function myUsage(request, env, url, sharedRange = null, actor = null) {
  const user = actor || await sessionUser(request, env);
  if (!user) return jsonError(401, '请先登录');
  const initialized = await env.DB.prepare('SELECT 1 AS ready WHERE EXISTS(SELECT 1 FROM usage_device_state WHERE user_id=?1 AND active=1) OR EXISTS(SELECT 1 FROM usage_sync_state WHERE user_id=?1)').bind(user.id).first();
  if (!initialized) {
    const legacy = await env.DB.prepare('SELECT 1 AS found FROM daily_stats WHERE user_id=?1 LIMIT 1').bind(user.id).first();
    if (legacy) return jsonError(409, '请到管理电脑接入重新运行安装命令，以同步含缓存的总用量');
  }
  const now = sharedRange ? Math.min(Date.now(), Date.parse(sharedRange.to + 'T23:59:59.999+08:00')) : Date.now();
  const range = sharedRange ? { period: sharedRange.period, from: sharedRange.from, to: sharedRange.to } : usageWindow(url.searchParams.get('period'), now);
  // 今日页也返回最近 7 天趋势，趋势范围不改变今日总量。
  const readFrom = range.period === 'day' ? daysAgo(6, now) : range.from;
  const rowsTask = env.DB.prepare(`SELECT day, tokens, input_tokens, output_tokens, requests, cache_read, cache_write,
    models_json, tools_json, updated_at, cost_json, credits_json FROM ranked_usage
    WHERE user_id = ?1 AND day >= ?2 AND day <= ?3 ORDER BY day`).bind(user.id, readFrom, range.to).all();
  const activityTask = env.DB.prepare(`SELECT day, tokens, requests, updated_at,
    COALESCE(json_extract(credits_json,'$.total'),0) AS credits FROM ranked_usage WHERE user_id = ?1 AND day <= ?2 ORDER BY day`)
    .bind(user.id, range.to).all();
  const [rows, activityRows] = await Promise.all([rowsTask, activityTask]);
  const activeRows = activityRows.results.filter(row => row.tokens > 0 || row.requests > 0 || row.credits > 0);
  const history = { credits:Math.round(activeRows.reduce((n,r)=>n+(r.credits || 0),0)*1e6)/1e6, days:activeRows.length,tokens:activeRows.reduce((n,r)=>n+r.tokens,0),first_day:activeRows[0]?.day || null,
    updated_at:activeRows.reduce((n,r)=>Math.max(n,r.updated_at || 0),0) || null };
  const usage = buildUsage(rows.results, range.period, now, sharedRange);
  if (sharedRange) { usage.from = range.from; usage.to = range.to; }
  const ranking = await env.DB.prepare(`SELECT COUNT(*) AS participants,
    SUM(CASE WHEN total > ?3 OR (total = ?3 AND user_id < ?4) THEN 1 ELSE 0 END) AS ahead
    FROM (SELECT user_id, SUM(tokens) AS total FROM public_usage WHERE day >= ?1 AND day <= ?2
      GROUP BY user_id HAVING total > 0)`).bind(range.from, range.to, usage.summary.tokens, user.id).first();
  return Response.json({ ...usage, activity: buildActivity(activityRows.results, now),
    standing: { rank: usage.summary.tokens > 0 && !user.rank_hidden ? (ranking.ahead || 0) + 1 : null,
      participants: ranking.participants || 0, hidden: !!user.rank_hidden },
    has_history: history.days > 0, reported_days: rows.results.filter(r => r.day >= range.from && r.day <= range.to).length, first_day: history.first_day,
    lifetime_tokens: history.tokens || 0,
    lifetime_credits: Math.round((Number(history.credits) || 0) * 1e6) / 1e6,
    last_report_at: history.updated_at || null });
}

/**
 * 我的全部群排名 + 广场对照：
 * N 个群的群内名次、广场名次、我的 tokens、各群榜单更新时间。
 */
async function myRankings(request, env, url) {
  const user = await sessionUser(request, env);
  if (!user) return jsonError(401, '请先登录');
  return Response.json(await rankingsOverview(env,user,url.searchParams.get('period')));
}

async function readJson(request, maxBytes = MAX_REPORT_BODY) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > maxBytes) return null;
  try { return await request.json(); } catch { return null; }
}
