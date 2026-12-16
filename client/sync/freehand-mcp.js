/**
 * Freehand Local MCP 用量补充采集。
 *
 * 数据源：Freehand Local MCP 本机代理的数据目录（默认 Windows 为 %LOCALAPPDATA%\FreeHand\data，
 * macOS / Linux 为 ~/.freehand/data，亦可通过 MCP_DATA_DIR 指定）：
 *   1) calls.jsonl.1 与 calls.jsonl —— 每次 MCP tools/call 的逐请求记录，含唯一 id、ISO 时间戳 t、
 *      OAuth 客户端名 client、工具名 tool、估算 tokens（{ input, output }）及裁剪后的请求/响应报文。
 *      按时间戳精确切分北京时间（UTC+8）自然日；旧版尚未落 tokens 字段的记录按同口径从请求参数与
 *      响应文本即时估算补齐。
 *   2) usage.json —— 服务维护的近 400 天按日累计（tokensByDay[day][client] = { input, output, calls }）。
 *      仅用于补齐早于当前 calls.jsonl(.1) 最早记录日期的历史日，避免日志轮转后丢失早期统计，同时
 *      消除 UTC 与北京时间跨日边界上的重复计数。
 *
 * 模型归因：
 *   优先提取真实具体模型名：显式 model / _meta.model 字段 → freehand_run 子任务回报的
 *   `[freehand] ... | model <name> |` → client 字段中明确的具体模型标识；
 *   MCP OAuth 动态注册仅提供平台名（如 Google / Gemini）而无法获知具体模型时，默认归为 `gemini-web`。
 *   部署自检脚本（FreeHand public-check 等）产生的合成调用自动跳过，不计入个人用量。
 *
 * 安全与容错：只读访问 calls.jsonl(.1) 与 usage.json，绝不读取 control.json、machine.json、state.json
 * 等凭据文件；不记录原始路径或工具输入输出正文；目录缺失、文件轮转或单行半写均静默容错。
 */
import { statSync, realpathSync, readFileSync, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { TOKEN_DETAIL_LIMITS } from './details.js';

export const TOOL_NAME = 'Freehand Local MCP';
export const DEFAULT_MODEL = 'gemini-web';

const MAX = { tokens: 1e13, requests: 1e7 };
const MIN_TS = Date.parse('2020-01-01T00:00:00Z');
const beijingDayOf = (ms) => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);

const canonical = (path) => {
  let found;
  try { found = realpathSync(path); } catch { found = resolve(path); }
  return process.platform === 'win32' ? found.toLowerCase() : found;
};
const isFile = (path) => { try { return statSync(path).isFile(); } catch { return false; } };
const isDirectory = (path) => { try { return statSync(path).isDirectory(); } catch { return false; } };

const clamp = (value, max = MAX.tokens) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(max, Math.round(n));
};

const cleanName = (value) => (typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
  : '');

const PLACEHOLDER_MODELS = new Set(['unknown', 'auto', 'default', 'none', 'null', 'undefined', '-']);
const NON_MODEL_CLIENTS = new Set([
  'gemini-app', 'gemini-apps', 'gemini-cli', 'claude-code', 'claude-desktop',
  'chatgpt-web', 'chatgpt-app', 'openai-client', 'mcp-client', 'mcp-inspector',
  'freehand-mcp', 'freehand-local-mcp',
]);
const CONCRETE_MODEL_RE = /^(?:[a-z0-9_-]+\/)?(?:gemini|claude|gpt|o[134]|chatgpt|codex|deepseek|qwen|kimi|moonshot|glm|grok|minimax|mistral|llama|gemma)[-_./][a-z0-9._-]+$/i;

/** 部署连通性自测脚本（如 test/public-check.mjs）的合成客户端，不计入真实用户用量。 */
export function isSyntheticClient(client) {
  const name = cleanName(client);
  return /(?:^|[\s_-])(?:public-check|smoke-test|test-client)(?:$|[\s_-])/i.test(name);
}

/** 与 freehand-mcp/lib/calls.mjs 保持一致的字符级 Token 估算（兼容旧版未落 tokens 字段的调用行）。 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || !text) return 0;
  let wide = 0;
  for (const ch of text) if (ch.codePointAt(0) >= 0x2e80) wide += 1;
  const narrow = text.length - wide;
  return wide + Math.ceil(Math.max(0, narrow) / 4);
}

function responseText(record) {
  const content = record?.response?.result?.content;
  if (!Array.isArray(content)) return '';
  return content.map((item) => (typeof item?.text === 'string' ? item.text : '')).join('\n');
}

function cleanExplicitModel(raw) {
  const cleaned = cleanName(raw);
  if (!cleaned || PLACEHOLDER_MODELS.has(cleaned.toLowerCase())) return '';
  return cleaned;
}

function modelFromClient(client) {
  const cleaned = cleanName(client);
  if (!cleaned) return '';
  const lower = cleaned.toLowerCase();
  if (lower === DEFAULT_MODEL) return DEFAULT_MODEL;
  if (NON_MODEL_CLIENTS.has(lower)) return '';
  if (CONCRETE_MODEL_RE.test(cleaned)) return cleaned;
  return '';
}

/**
 * 提取单条调用对应的具体模型名；无法从报文、子任务输出或客户端标识中确认具体模型时，
 * 按约定统一回退为 `gemini-web`。
 */
export function resolveModel(record) {
  for (const candidate of [
    record?.model,
    record?.request?.params?._meta?.model,
    record?.request?.params?.meta?.model,
    record?.response?.result?._meta?.model,
    record?.response?.result?.meta?.model,
  ]) {
    const explicit = cleanExplicitModel(candidate);
    if (explicit) return explicit;
  }
  if (record?.tool === 'freehand_run') {
    const text = responseText(record);
    const match = text.match(/\[freehand\]\s+[^|\r\n]+\|\s*model\s+([^|\r\n]+?)\s*\|/i);
    const delegated = cleanExplicitModel(match?.[1]);
    if (delegated) return delegated;
  }
  const fromClient = modelFromClient(record?.client);
  if (fromClient) return fromClient;
  return DEFAULT_MODEL;
}

/** 发现本机 Freehand Local MCP 的 data 目录（仅收含有用量文件的目录并去重）。 */
export function discoverFreehandMcpDirs({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const candidates = [];
  if (env.MCP_DATA_DIR) candidates.push(env.MCP_DATA_DIR);
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    candidates.push(
      join(localAppData, 'FreeHand', 'data'),
      join(localAppData, 'freehand-mcp', 'data'),
      join(appData, 'FreeHand', 'data'),
      join(home, '.freehand', 'data'),
    );
  } else if (platform === 'darwin') {
    candidates.push(
      join(home, '.freehand', 'data'),
      join(home, 'Library', 'Application Support', 'FreeHand', 'data'),
      join(home, 'Library', 'Application Support', 'freehand', 'data'),
      join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'freehand', 'data'),
    );
  } else {
    candidates.push(
      join(home, '.freehand', 'data'),
      join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'freehand', 'data'),
      join(env.XDG_CONFIG_HOME || join(home, '.config'), 'freehand', 'data'),
    );
  }
  const seen = new Set(), out = [];
  for (const dir of candidates) {
    if (!dir || !isDirectory(dir)) continue;
    if (!['calls.jsonl', 'calls.jsonl.1', 'usage.json'].some((f) => isFile(join(dir, f)))) continue;
    const key = canonical(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

/** 对活动 JSONL 取打开时文件大小的有界只读快照，容忍未写完的尾行。 */
function* jsonLines(path) {
  const fd = openSync(path, 'r');
  try {
    const end = fstatSync(fd).size;
    const chunk = Buffer.allocUnsafe(64 * 1024), decoder = new StringDecoder('utf8');
    let position = 0, pending = '';
    while (position < end) {
      const bytes = readSync(fd, chunk, 0, Math.min(chunk.length, end - position), position);
      if (!bytes) break;
      position += bytes;
      pending += decoder.write(chunk.subarray(0, bytes));
      let start = 0, index;
      while ((index = pending.indexOf('\n', start)) !== -1) {
        const line = pending.slice(start, index).trim();
        start = index + 1;
        if (!line) continue;
        let value;
        try { value = JSON.parse(line); } catch { continue; }
        yield value;
      }
      pending = pending.slice(start);
    }
    pending += decoder.end();
    const tail = pending.trim();
    if (!tail) return;
    let value;
    try { value = JSON.parse(tail); } catch { return; }
    yield value;
  } finally {
    closeSync(fd);
  }
}

function emptyBucket(day) {
  return {
    day, tokens: 0, input_tokens: 0, output_tokens: 0, cache_read: 0, cache_write: 0,
    requests: 0, tools: new Map(), models: new Map(), toolModels: new Map(),
  };
}

function addTo(buckets, day, { input = 0, output = 0, cacheRead = 0, cacheWrite = 0, requests = 1, model }) {
  const inTok = clamp(input), outTok = clamp(output), readTok = clamp(cacheRead), writeTok = clamp(cacheWrite);
  const total = inTok + outTok + readTok + writeTok;
  const reqs = clamp(requests, MAX.requests);
  if (total <= 0 || reqs <= 0) return;
  let bucket = buckets.get(day);
  if (!bucket) { bucket = emptyBucket(day); buckets.set(day, bucket); }
  bucket.input_tokens = Math.min(MAX.tokens, bucket.input_tokens + inTok);
  bucket.output_tokens = Math.min(MAX.tokens, bucket.output_tokens + outTok);
  bucket.cache_read = Math.min(MAX.tokens, bucket.cache_read + readTok);
  bucket.cache_write = Math.min(MAX.tokens, bucket.cache_write + writeTok);
  bucket.tokens = Math.min(MAX.tokens, bucket.tokens + total);
  bucket.requests = Math.min(MAX.requests, bucket.requests + reqs);
  bucket.tools.set(TOOL_NAME, (bucket.tools.get(TOOL_NAME) || 0) + total);
  bucket.models.set(model, (bucket.models.get(model) || 0) + total);
  const pairKey = TOOL_NAME + '\u0000' + model;
  bucket.toolModels.set(pairKey, (bucket.toolModels.get(pairKey) || 0) + total);
}

function extractCallTokens(record) {
  const tok = record?.tokens;
  if (tok && typeof tok === 'object') {
    const rawInput = clamp(tok.input ?? tok.input_tokens);
    const output = clamp(tok.output ?? tok.output_tokens);
    const cacheRead = Math.min(rawInput, clamp(tok.cache_read ?? tok.cached_input ?? tok.cached_tokens));
    const cacheWrite = Math.min(rawInput - cacheRead, clamp(tok.cache_write ?? tok.cache_creation_tokens ?? tok.cache_write_tokens));
    return { input: rawInput - cacheRead - cacheWrite, output, cacheRead, cacheWrite };
  }
  if (record?.request || record?.response) {
    const args = record.request?.params?.arguments;
    const text = responseText(record);
    return {
      input: estimateTokens(text),
      output: args !== undefined ? estimateTokens(JSON.stringify(args ?? {})) : 0,
      cacheRead: 0,
      cacheWrite: 0,
    };
  }
  return null;
}

function readDir(dir, seen, buckets, todayBeijing, log) {
  let earliestCallMs = Infinity;
  let hasCallLog = false;
  for (const name of ['calls.jsonl.1', 'calls.jsonl']) {
    const file = join(dir, name);
    if (!isFile(file)) continue;
    hasCallLog = true;
    try {
      for (const record of jsonLines(file)) {
        if (!record || typeof record !== 'object') continue;
        if (isSyntheticClient(record.client)) continue;
        const ms = typeof record.t === 'string' ? Date.parse(record.t) : NaN;
        if (!Number.isFinite(ms) || ms < MIN_TS) continue;
        const day = beijingDayOf(ms);
        if (day > todayBeijing) continue;
        const id = typeof record.id === 'string' && record.id.trim() ? `id:${record.id.trim()}`
          : `ts:${record.t}:${record.session || ''}:${record.request?.id ?? ''}:${record.tool || ''}`;
        if (seen.has(id)) continue;
        if (ms < earliestCallMs) earliestCallMs = ms;
        const extracted = extractCallTokens(record);
        if (!extracted) continue;
        const { input, output, cacheRead, cacheWrite } = extracted;
        if (input + output + cacheRead + cacheWrite <= 0) continue;
        seen.add(id);
        addTo(buckets, day, { input, output, cacheRead, cacheWrite, requests: 1, model: resolveModel(record) });
      }
    } catch (err) {
      log(`freehand-mcp 调用日志读取失败，已跳过（${err?.code || 'READ_FAILED'}）`);
    }
  }

  const usageFile = join(dir, 'usage.json');
  if (!isFile(usageFile)) return;
  let usage;
  try {
    usage = JSON.parse(readFileSync(usageFile, 'utf8'));
  } catch {
    log('freehand-mcp 汇总文件暂不可读，已跳过');
    return;
  }
  const byDay = usage?.tokensByDay;
  if (!byDay || typeof byDay !== 'object' || Array.isArray(byDay)) return;
  // calls.jsonl(.1) 已覆盖 >= earliestCallMs 的全部调用；usage.json 仅补齐已被轮转淘汰的更早日期。
  // 若存在日志文件但其中无有效调用记录（如仅有合成自检记录），不再回退读取当日 usage.json。
  const cutoffUtcDay = Number.isFinite(earliestCallMs)
    ? new Date(earliestCallMs).toISOString().slice(0, 10)
    : hasCallLog ? '' : null;
  if (cutoffUtcDay === '') return;
  for (const [day, clients] of Object.entries(byDay)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    if (day > todayBeijing) continue;
    if (cutoffUtcDay && day >= cutoffUtcDay) continue;
    if (!clients || typeof clients !== 'object' || Array.isArray(clients)) continue;
    for (const [client, entry] of Object.entries(clients)) {
      if (isSyntheticClient(client)) continue;
      if (!entry || typeof entry !== 'object') continue;
      const input = clamp(entry.input ?? entry.input_tokens);
      const output = clamp(entry.output ?? entry.output_tokens);
      if (input + output <= 0) continue;
      const calls = Math.max(1, clamp(entry.calls ?? 1, MAX.requests));
      const dedupKey = `usage:${day}:${client}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      addTo(buckets, day, { input, output, requests: calls, model: resolveModel({ client }) });
    }
  }
}

const topEntries = (map, limit) => [...map.entries()].filter(([, tokens]) => tokens > 0)
  .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, limit);

/** 汇总本机 Freehand Local MCP 的按日用量，输出与上报协议同构的日桶列表。 */
export function collectFreehandMcpDays({ home = homedir(), env = process.env, platform = process.platform,
  dirs = null, now = Date.now(), log = () => {} } = {}) {
  const targets = dirs ?? discoverFreehandMcpDirs({ home, env, platform });
  const todayBeijing = beijingDayOf(now);
  const buckets = new Map(), seen = new Set();
  for (const dir of targets) readDir(dir, seen, buckets, todayBeijing, log);
  return [...buckets.values()].sort((a, b) => a.day.localeCompare(b.day)).map((bucket) => ({
    day: bucket.day,
    tokens: bucket.tokens,
    input_tokens: bucket.input_tokens,
    output_tokens: bucket.output_tokens,
    cache_read: bucket.cache_read,
    cache_write: bucket.cache_write,
    requests: bucket.requests,
    models: topEntries(bucket.models, TOKEN_DETAIL_LIMITS.models),
    tools: topEntries(bucket.tools, TOKEN_DETAIL_LIMITS.tools),
    tool_models: topEntries(bucket.toolModels, TOKEN_DETAIL_LIMITS.tool_models)
      .map(([key, tokens]) => { const [tool, model] = key.split('\u0000'); return [tool, model, tokens]; }),
  }));
}
