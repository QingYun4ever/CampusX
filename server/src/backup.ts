/**
 * 定时备份：每天在设定的钟点（北京时间）做一份本机备份，再加密传一份到对象存储。
 * 管理后台可以改设置、手动备份、从本机或对象存储恢复（恢复要重启，见 backup-core.ts 的 applyPendingRestore）。
 *
 * 对象存储里的布局（都在 S3_PREFIX 下面）：
 *   backups/campusx-<时间>-<随机>.cxb   数据库 + 账号安全密钥，整包加密
 *   backups/media/<hmac>                私信 / 群聊图片，每张单独加密，只传一次
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  backupKey, createLocalBackup, fingerprint, lastRestore, listLocalBackups, localBackupFiles, markRestoreReady,
  mediaObjectName, openFile, packBundle, parseKey, PRIVATE_MEDIA, pruneLocalBackups, removeLocalBackup, restoreDir,
  sealFile, unpackBundle, verifyDatabase, type MediaKind,
} from './backup-core.ts';
import { db, get, now, run } from './db.ts';
import { dayOf } from './levels.ts';
import { backupRemote } from './object-store.ts';

db.exec(`CREATE TABLE IF NOT EXISTS backup_media_gone (object TEXT PRIMARY KEY, gone_at INTEGER NOT NULL) WITHOUT ROWID;`);

export interface BackupSettings {
  /** 每天自动备份 */
  enabled: boolean;
  /** 几点开始（北京时间，0–23） */
  hour: number;
  /** 本机留几份 */
  keepLocal: number;
  /** 对象存储留几份 */
  keepRemote: number;
  /** 传一份到对象存储 */
  remote: boolean;
}

const DEFAULTS: BackupSettings = { enabled: true, hour: 4, keepLocal: 7, keepRemote: 30, remote: true };

export const backupSettingsSchema = z.object({
  enabled: z.boolean(),
  hour: z.number().int().min(0).max(23),
  keepLocal: z.number().int().min(1).max(60),
  keepRemote: z.number().int().min(1).max(365),
  remote: z.boolean(),
});

interface BackupStatus {
  lastRunAt: number | null;
  lastOk: boolean | null;
  lastError: string;
  lastSize: number;
  lastRemoteKey: string | null;
  lastDurationMs: number;
  lastTrigger: string;
  /** 最后一次成功的日子（北京时间），自动备份每天只做一次 */
  lastOkDay: string | null;
  uploadedImages: number;
}

const readJson = <T>(key: string, fallback: T): T => {
  const row = get<{ value: string }>('SELECT value FROM settings WHERE key = $k', { k: key });
  try {
    return row ? { ...fallback, ...JSON.parse(row.value) } : { ...fallback };
  } catch {
    return { ...fallback };
  }
};
const writeJson = (key: string, value: unknown) =>
  run('INSERT INTO settings (key, value) VALUES ($k, $v) ON CONFLICT(key) DO UPDATE SET value = excluded.value', { k: key, v: JSON.stringify(value) });

export const getBackupSettings = () => readJson<BackupSettings>('backup', DEFAULTS);
export function saveBackupSettings(s: BackupSettings) {
  writeJson('backup', s);
  return s;
}
const getStatus = () => readJson<BackupStatus>('backup_status', {
  lastRunAt: null, lastOk: null, lastError: '', lastSize: 0, lastRemoteKey: null, lastDurationMs: 0, lastTrigger: '', lastOkDay: null, uploadedImages: 0,
});

/* ---------------- 做一次备份 ---------------- */

let running: Promise<BackupStatus> | null = null;
let progress = '';

const REMOTE_DIR = 'backups/';
const MEDIA_DIR = 'backups/media/';
const remoteName = (t: number) => {
  const stamp = new Date(t + 8 * 3600_000).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${REMOTE_DIR}campusx-${stamp}-${crypto.randomBytes(6).toString('hex')}.cxb`;
};
const BUNDLE_RE = /^backups\/campusx-(\d{8})-(\d{6})-[0-9a-f]{12}\.cxb$/;

async function uploadMedia(key: Buffer, media: Record<MediaKind, string[]>) {
  const existing = new Set((await backupRemote.list(MEDIA_DIR)).map((o) => o.key));
  let uploaded = 0;
  const current = new Set<string>();
  for (const m of PRIVATE_MEDIA) {
    for (const filename of media[m.kind]) {
      const object = MEDIA_DIR + mediaObjectName(key, m.kind, filename);
      current.add(object);
      if (existing.has(object)) continue;
      progress = `上传图片 ${uploaded + 1}`;
      const file = path.join(m.dir, filename);
      if (!fs.existsSync(file)) continue;
      await backupRemote.put(object, sealFile(key, fs.readFileSync(file)));
      uploaded++;
    }
  }
  return { uploaded, existing, current };
}

/**
 * 存储桶里有、但现在的数据库里已经没有的图片（撤回、删掉了）：先记下第一次发现的时间，
 * 等留着的备份里最老的一份也比这个时间新，就没有备份再用得到它了，可以删掉。
 */
async function pruneRemote(keep: number, existingMedia: Set<string>, currentMedia: Set<string>) {
  const bundles = (await backupRemote.list(REMOTE_DIR))
    .filter((o) => BUNDLE_RE.test(o.key))
    .sort((a, b) => (a.key < b.key ? 1 : -1));
  const drop = bundles.slice(keep);
  for (const b of drop) await backupRemote.del(b.key);
  const kept = bundles.slice(0, keep);
  const oldestKept = kept.length ? Math.min(...kept.map((b) => b.modified || now())) : now();
  const t = now();
  for (const object of existingMedia) {
    if (currentMedia.has(object)) {
      run('DELETE FROM backup_media_gone WHERE object = $o', { o: object });
      continue;
    }
    run('INSERT OR IGNORE INTO backup_media_gone (object, gone_at) VALUES ($o, $t)', { o: object, t });
    const gone = get<{ gone_at: number }>('SELECT gone_at FROM backup_media_gone WHERE object = $o', { o: object })!.gone_at;
    if (gone < oldestKept) {
      await backupRemote.del(object);
      run('DELETE FROM backup_media_gone WHERE object = $o', { o: object });
    }
  }
  return drop.length;
}

export function runBackup(trigger: string) {
  if (running) return running;
  running = (async () => {
    const settings = getBackupSettings();
    const status = getStatus();
    const started = now();
    status.lastRunAt = started;
    status.lastTrigger = trigger;
    progress = '本机备份';
    try {
      const local = await createLocalBackup();
      status.lastSize = local.size;
      status.lastRemoteKey = null;
      status.uploadedImages = 0;
      if (settings.remote && backupRemote.enabled()) {
        const { key } = backupKey();
        progress = '加密打包';
        const bundle = packBundle(key, {
          v: 1,
          createdAt: started,
          dbSize: local.size,
          securityKey: local.securityKey?.toString('base64') ?? null,
          dm: local.media.dm,
          group: local.media.group,
        }, fs.readFileSync(local.db));
        const media = await uploadMedia(key, local.media);
        status.uploadedImages = media.uploaded;
        progress = '上传数据库';
        const name = remoteName(started);
        await backupRemote.put(name, bundle);
        status.lastRemoteKey = name;
        status.lastSize = bundle.length;
        progress = '清理旧备份';
        await pruneRemote(settings.keepRemote, media.existing, media.current);
      }
      pruneLocalBackups(settings.keepLocal);
      status.lastOk = true;
      status.lastError = '';
      status.lastOkDay = dayOf(started);
    } catch (e) {
      status.lastOk = false;
      status.lastError = (e as Error).message.slice(0, 300);
      console.error('[备份] 失败：', e);
    } finally {
      status.lastDurationMs = now() - started;
      writeJson('backup_status', status);
      progress = '';
    }
    return status;
  })().finally(() => {
    running = null;
  });
  return running;
}

/* ---------------- 定时 ---------------- */

let lastAttempt = 0;
function tick() {
  const s = getBackupSettings();
  if (!s.enabled || running) return;
  const t = now();
  const bjHour = new Date(t + 8 * 3600_000).getUTCHours();
  if (bjHour < s.hour) return;
  if (getStatus().lastOkDay === dayOf(t)) return;
  // 失败了一小时后再试
  if (t - lastAttempt < 3600_000) return;
  lastAttempt = t;
  void runBackup('定时');
}

export function startBackups() {
  setTimeout(tick, Number(process.env.BACKUP_FIRST_CHECK_MS) || 120_000).unref();
  setInterval(tick, 5 * 60_000).unref();
}

/* ---------------- 管理后台 ---------------- */

export async function backupOverview() {
  const { key, source } = backupKey();
  let remote: { key: string; size: number; createdAt: number }[] | null = null;
  let remoteError = '';
  let mediaCount = 0;
  if (backupRemote.enabled()) {
    try {
      const objects = await backupRemote.list(REMOTE_DIR);
      remote = objects
        .filter((o) => BUNDLE_RE.test(o.key))
        .sort((a, b) => (a.key < b.key ? 1 : -1))
        .map((o) => ({ key: o.key, size: o.size, createdAt: o.modified }));
      mediaCount = objects.filter((o) => o.key.startsWith(MEDIA_DIR)).length;
    } catch (e) {
      remoteError = (e as Error).message;
    }
  }
  return {
    settings: getBackupSettings(),
    status: getStatus(),
    running: !!running,
    progress,
    remoteEnabled: backupRemote.enabled(),
    remote,
    remoteError,
    remoteImages: mediaCount,
    local: listLocalBackups(),
    key: { fingerprint: fingerprint(key).toString('hex'), source },
    lastRestore: lastRestore(),
  };
}

export const exportBackupKey = () => backupKey().key.toString('base64');

export function deleteLocal(name: string) {
  removeLocalBackup(name);
}

export async function deleteRemote(key: string) {
  if (!BUNDLE_RE.test(key)) throw new Error('备份名无效');
  await backupRemote.del(key);
}

let restoring = false;

/** 准备恢复：下载 / 复制到 DATA_DIR/restore，检查过数据库能用再写 READY。调用方随后重启进程 */
export async function prepareRestore(source: { type: 'local' | 'remote'; name: string; key?: string }, by: string) {
  if (restoring) throw new Error('已经在准备恢复了');
  if (running) throw new Error('正在备份，等它做完再恢复');
  restoring = true;
  try {
    fs.rmSync(restoreDir, { recursive: true, force: true });
    fs.mkdirSync(restoreDir, { recursive: true, mode: 0o700 });
    const db = path.join(restoreDir, 'forum.db');
    if (source.type === 'local') {
      const files = localBackupFiles(source.name);
      fs.copyFileSync(files.db, db);
      if (files.key) fs.copyFileSync(files.key, path.join(restoreDir, 'account-security.key'));
      for (const m of PRIVATE_MEDIA) {
        const dir = files.dirs[m.kind];
        if (!dir) continue;
        const target = path.join(restoreDir, m.kind);
        fs.mkdirSync(target, { mode: 0o700 });
        for (const f of fs.readdirSync(dir)) {
          // 本机还有的不用再拷
          if (!fs.existsSync(path.join(m.dir, f))) fs.copyFileSync(path.join(dir, f), path.join(target, f));
        }
      }
    } else {
      if (!BUNDLE_RE.test(source.name)) throw new Error('备份名无效');
      if (!backupRemote.enabled()) throw new Error('没有配置对象存储');
      const key = source.key ? parseKey(source.key) : backupKey().key;
      const { header, db: bytes } = unpackBundle(key, await backupRemote.get(source.name));
      fs.writeFileSync(db, bytes, { mode: 0o600 });
      if (header.securityKey) {
        fs.writeFileSync(path.join(restoreDir, 'account-security.key'), Buffer.from(header.securityKey, 'base64'), { mode: 0o600 });
      }
      const lists: Record<MediaKind, string[]> = { dm: header.dm ?? [], group: header.group ?? [] };
      for (const m of PRIVATE_MEDIA) {
        const missing = lists[m.kind].filter((f) => /^[\w-]{16}\.(jpg|png|webp|gif)$/.test(f) && !fs.existsSync(path.join(m.dir, f)));
        if (!missing.length) continue;
        const target = path.join(restoreDir, m.kind);
        fs.mkdirSync(target, { mode: 0o700 });
        for (const f of missing) {
          try {
            const blob = await backupRemote.get(MEDIA_DIR + mediaObjectName(key, m.kind, f));
            fs.writeFileSync(path.join(target, f), openFile(key, blob), { mode: 0o600 });
          } catch {
            // 个别图片取不回来不影响恢复数据库，图片会显示为不存在
          }
        }
      }
    }
    const users = verifyDatabase(db);
    markRestoreReady({ source: source.type === 'local' ? `本机备份 ${source.name}` : `对象存储 ${source.name}`, by, preparedAt: now() });
    return { users };
  } catch (e) {
    fs.rmSync(restoreDir, { recursive: true, force: true });
    throw e;
  } finally {
    restoring = false;
  }
}

/** 准备好以后退出进程，Docker 会把它拉起来（restart: unless-stopped），开机时换上 */
export function restartForRestore() {
  setTimeout(() => {
    console.log('[恢复] 重启以换上备份的数据库');
    process.exit(0);
  }, 800).unref();
}

