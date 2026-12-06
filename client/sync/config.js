import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { arch as osArch, homedir, hostname as osHostname, platform as osPlatform } from 'node:os';
import { join, resolve, dirname, basename, relative, isAbsolute } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, lstatSync, realpathSync } from 'node:fs';

export const SYNC_DIR = join(homedir(), '.tokenrank');
export const DEFAULT_DB = join(homedir(), '.tokenmeter', 'tokenmeter.db');

let cachedOsMachineId;
function readOsMachineId(plat) {
  try {
    if (plat === 'linux') {
      for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        if (existsSync(file)) {
          const id = readFileSync(file, 'utf8').trim();
          if (id) return id;
        }
      }
      return '';
    }
    if (plat === 'win32') {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const match = /MachineGuid\s+REG_\w+\s+([^\r\n]+)/i.exec(out);
      return match ? match[1].trim() : '';
    }
    if (plat === 'darwin') {
      const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out);
      return match ? match[1].trim() : '';
    }
  } catch {}
  return '';
}

/** One-way SHA-256 local machine fingerprint. Stored ONLY locally; never uploaded. */
export function machineFingerprint({
  hostname = osHostname(),
  platform = osPlatform(),
  arch = osArch(),
  home = homedir(),
  machineId,
} = {}) {
  const resolvedMachineId = machineId !== undefined
    ? String(machineId)
    : (platform === process.platform
        ? (cachedOsMachineId ??= readOsMachineId(platform))
        : readOsMachineId(platform));
  const material = JSON.stringify([
    'tokenrank-machine-v1',
    String(platform || ''),
    String(arch || ''),
    String(hostname || ''),
    String(home || ''),
    resolvedMachineId,
  ]);
  return createHash('sha256').update(material).digest('hex');
}

export function ensureDeviceIdentity(config, { fingerprint = machineFingerprint(), forceNew = false, log = () => {} } = {}) {
  const base = config && typeof config === 'object' ? config : {};
  const hasDeviceId = typeof base.device_id === 'string' && base.device_id.trim().length > 0;
  const machineChanged = Boolean(base.machine_fingerprint && base.machine_fingerprint !== fingerprint);

  if (forceNew === true || !hasDeviceId || machineChanged) {
    const reason = forceNew === true ? 'forced' : !hasDeviceId ? 'missing' : 'machine-changed';
    const next = {
      ...base,
      device_id: crypto.randomUUID(),
      machine_fingerprint: fingerprint,
      synced_days: {},
      initial_sync_pending: true,
      replace_pending: false,
    };
    const shortId = next.device_id.slice(0, 8);
    if (reason === 'machine-changed') {
      log(`检测到配置来自另一台电脑，已为本机分配新设备标识 ${shortId}，将独立上报并避免覆盖原设备数据。`);
    } else if (reason === 'forced') {
      log(`已为本机生成新设备标识 ${shortId}，将按独立设备上报。`);
    }
    return { config: next, rotated: true, reason };
  }

  if (!base.machine_fingerprint) {
    const next = { ...base, machine_fingerprint: fingerprint };
    return { config: next, rotated: false, upgraded: true };
  }

  return { config: base, rotated: false };
}
export function normalizeUrl(raw) {
  const url = new URL(String(raw || ''));
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash)
    throw new Error('服务器地址需使用 HTTPS，且不含凭据、查询或片段');
  return url.href.replace(/\/+$/, '');
}
export function normalizeToken(raw) {
  const value = String(raw || '').trim();
  if (!/^[0-9a-f]{32}$/.test(value)) throw new Error('接入码应为 32 位十六进制码');
  return value;
}
export function readConfig(dir = SYNC_DIR) {
  const file = join(dir, 'config.json');
  if (!existsSync(file)) return {};
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw new Error('TokenRank 配置无法读取，请先备份 ~/.tokenrank/config.json 后重新接入'); }
}
export function writeConfig(config, dir = SYNC_DIR) {
  // Never follow a symlink into another application's files.
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) throw new Error('同步器目录不能是符号链接');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'config.json');
  if (existsSync(file) && lstatSync(file).isSymbolicLink()) throw new Error('配置文件不能是符号链接');
  const temp = join(dir, `.config-${crypto.randomUUID()}.tmp`);
  writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temp, file);
  if (process.platform !== 'win32') chmodSync(file, 0o600);
}
export function sourcePath(raw = DEFAULT_DB) { return resolve(raw); }
export function isInside(root, candidate) {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) && rel !== '..' && !isAbsolute(rel));
}
export function rejectSharedDirectory(dbPath, dir = SYNC_DIR) {
  const real = existsSync(dbPath) ? realpathSync(dbPath) : resolve(dbPath);
  const canonical = path => existsSync(path) ? realpathSync(path) : resolve(canonical(dirname(path)), basename(path));
  const own = canonical(resolve(dir));
  if (isInside(own, real)) throw new Error('原版统计库必须位于同步器目录之外，避免卸载或升级影响它');
  if (own === dirname(real)) throw new Error('同步器配置不能写入原版数据目录');
  return real;
}
