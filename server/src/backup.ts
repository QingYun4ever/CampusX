/**
 * 定时备份：每天在设定的钟点（北京时间）做一份本机备份，再加密传一份到对象存储。
 * 管理后台可以改设置、手动备份、从本机或对象存储恢复（恢复要重启，见 backup-core.ts 的 applyPendingRestore）。
 *
 * 对象存储里的布局（都在 S3_PREFIX 下面）：
 *   backups/campusx-<时间>-<随机>.cxb   数据库 + 账号安全密钥，整包加密
 *   backups/media/<hmac>                各类媒体单独加密、跨备份去重
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  addVideoFrames, BACKUP_MEDIA, backupDir, backupKey, copyMediaFile, createLocalBackup, fingerprint, lastRestore,
  listLocalBackups, localBackupFiles, markRestoreReady, mediaObjectName, openMediaFile, packBundle, parseKey,
  pendingRestore, pruneLocalBackups, readMediaDirectory, readSnapshotKey, removeLocalBackup, restoreDir,
  sealMediaFile, snapshotMedia, unpackBundle, verifyDatabase, verifyMediaFile, verifySnapshotMedia,
  type LocalBackup, type MediaKind, type SnapshotMedia,
} from './backup-core.ts';
import { db, get, now, run } from './db.ts';
import { videosDir } from './config.ts';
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
let restoring = false;
let progress = '';

const REMOTE_DIR = 'backups/';
const BUNDLE_PREFIX = `${REMOTE_DIR}campusx-`;
const MEDIA_DIR = 'backups/media/';
const remoteName = (t: number) => {
  const stamp = new Date(t + 8 * 3600_000).toISOString().replace(/[-:]/g, '').replace('T', '-').replace('.', '-').slice(0, 19);
  return `${BUNDLE_PREFIX}${stamp}-${crypto.randomBytes(6).toString('hex')}.cxb`;
};
const BUNDLE_RE = /^backups\/campusx-(\d{8})-(\d{6})(?:-(\d{3}))?-[0-9a-f]{12}\.cxb$/;

type ListedBundle = { key: string; modified: number };
function compareBundles(a: ListedBundle, b: ListedBundle) {
  const time = ({ key, modified }: ListedBundle) => {
    const match = BUNDLE_RE.exec(key)!;
    const [, day, clock, millis = '000'] = match;
    // 老包的名字只有秒精度；同时支持没有 LastModified 的兼容存储。
    const stamped = Date.parse(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}T${clock.slice(0, 2)}:${clock.slice(2, 4)}:${clock.slice(4)}.${millis}+08:00`);
    return [modified || stamped, stamped];
  };
  const [aTime, aStamp] = time(a);
  const [bTime, bStamp] = time(b);
  return bTime - aTime || bStamp - aStamp || b.key.localeCompare(a.key);
}

async function uploadMedia(key: Buffer, snapshot: LocalBackup) {
  const existing = new Map((await backupRemote.list(MEDIA_DIR)).map((o) => [o.key, o.size]));
  let uploaded = 0;
  const current = new Set<string>();
  const temp = fs.mkdtempSync(path.join(backupDir, '.encrypted-'));
  const encrypted = path.join(temp, 'media.cxf');
  try {
    for (const { kind } of BACKUP_MEDIA) {
      for (const filename of snapshot.media[kind]) {
        const file = path.join(snapshot.dirs[kind], filename);
        // 不能从当前站点目录读取，也不能因远端已有同名文件而掩盖本机快照不完整。
        const size = verifyMediaFile(file);
        const object = MEDIA_DIR + mediaObjectName(key, kind, filename);
        current.add(object);
        run('DELETE FROM backup_media_gone WHERE object = $o', { o: object });
        if (existing.get(object) === size + 40) continue;
        progress = `上传媒体 ${uploaded + 1}`;
        await sealMediaFile(key, file, encrypted);
        await backupRemote.putFile(object, encrypted);
        fs.unlinkSync(encrypted);
        uploaded++;
      }
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  return { uploaded, existing: existing.keys(), current };
}

/**
 * 存储桶里有、但当前快照没有引用的媒体：先记下第一次发现的时间，
 * 等留着的备份里最老的一份也比这个时间新，就没有备份再用得到它了，可以删掉。
 */
async function pruneRemote(keep: number, published: string, existingMedia: Iterable<string>, currentMedia: Set<string>) {
  const bundles = (await backupRemote.list(BUNDLE_PREFIX)).filter((o) => BUNDLE_RE.test(o.key)).sort(compareBundles);
  const newest = bundles.findIndex((b) => b.key === published);
  if (newest === -1) return; // 对象列表未反映刚完成的上传；现在不清理。
  const [justPublished] = bundles.splice(newest, 1);
  for (const b of bundles.slice(keep - 1)) await backupRemote.del(b.key);
  const kept = [justPublished, ...bundles.slice(0, keep - 1)];
  // 没有可靠的远端时间时不清理媒体；跨主机的时钟差也不能让较旧的备份失去对象。
  if (!kept.length || kept.some((b) => !b.modified)) return;
  const oldestKept = Math.min(...kept.map((b) => b.modified));
  const t = Math.max(now(), ...kept.map((b) => b.modified));
  for (const object of existingMedia) {
    if (currentMedia.has(object)) continue;
    run('INSERT OR IGNORE INTO backup_media_gone (object, gone_at) VALUES ($o, $t)', { o: object, t });
    const gone = get<{ gone_at: number }>('SELECT gone_at FROM backup_media_gone WHERE object = $o', { o: object })!.gone_at;
    if (gone < oldestKept) {
      await backupRemote.del(object);
      run('DELETE FROM backup_media_gone WHERE object = $o', { o: object });
    }
  }
}

export function runBackup(trigger: string) {
  if (running) return running;
  if (restoring) throw new Error('正在准备恢复，等它做完再备份');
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
          publicMedia: { uploads: local.media.uploads, video: local.media.video },
        }, fs.readFileSync(local.db));
        const media = await uploadMedia(key, local);
        status.uploadedImages = media.uploaded;
        progress = '上传数据库';
        const name = remoteName(now());
        await backupRemote.put(name, bundle);
        status.lastRemoteKey = name;
        status.lastSize = bundle.length;
        progress = '清理旧备份';
        await pruneRemote(settings.keepRemote, name, media.existing, media.current);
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
  if (!s.enabled || running || restoring) return;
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
        .sort(compareBundles)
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
    pendingRestore: pendingRestore(),
  };
}

export const exportBackupKey = () => backupKey().key.toString('base64');

export function deleteLocal(name: string) {
  if (running || restoring) throw new Error('正在备份或准备恢复，暂不能删除备份');
  removeLocalBackup(name);
}

export async function deleteRemote(key: string) {
  if (running || restoring) throw new Error('正在备份或准备恢复，暂不能删除备份');
  if (!BUNDLE_RE.test(key)) throw new Error('备份名无效');
  await backupRemote.del(key);
}

function requireManifest(values: unknown): string[] {
  if (!Array.isArray(values) || !values.every((value) => typeof value === 'string') || new Set(values).size !== values.length) {
    throw new Error('加密备份的媒体清单无效');
  }
  return values;
}

function verifyManifest(expected: string[], declared: string[]) {
  const names = new Set(declared);
  if (names.size !== expected.length || !expected.every((name) => names.has(name))) {
    throw new Error('加密备份的媒体清单与数据库不一致');
  }
}

/** 先独立准备并校验全部文件，再原子发布 READY；恢复须等到下次启动。 */
export async function prepareRestore(source: { type: 'local' | 'remote'; name: string; key?: string }, by: string) {
  if (restoring) throw new Error('已经在准备恢复了');
  if (running) throw new Error('正在备份，等它做完再恢复');
  if (pendingRestore()) throw new Error('已有准备好的恢复，请先重启服务器');
  if (fs.lstatSync(restoreDir, { throwIfNoEntry: false })?.isDirectory() && fs.readdirSync(restoreDir).length) {
    throw new Error('发现未完成的旧恢复目录，请先确认并移走它');
  }
  restoring = true;
  let stage: string | undefined;
  try {
    const workDir = fs.mkdtempSync(`${restoreDir}-prepare-`);
    stage = workDir;
    const stagedDir = (kind: MediaKind) => path.join(workDir, kind);
    const db = path.join(workDir, 'forum.db');
    let securityKey: Buffer | null;
    let users: number;
    let contents: SnapshotMedia;
    if (source.type === 'local') {
      const files = localBackupFiles(source.name);
      fs.copyFileSync(files.db, db, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(db, 0o600);
      users = verifyDatabase(db);
      securityKey = readSnapshotKey(files.key);
      contents = snapshotMedia(db, securityKey);
      for (const m of BACKUP_MEDIA) {
        const archive = files.dirs[m.kind];
        const unarchived = !contents.complete && (m.kind === 'uploads' || m.kind === 'video' || source.name.endsWith('-prerestore'));
        const dir = unarchived && !fs.lstatSync(archive, { throwIfNoEntry: false }) ? m.dir : archive;
        if (m.kind === 'video' && contents.videoSizes.size) addVideoFrames(contents, readMediaDirectory(dir));
        if (!contents.media[m.kind].length) continue;
        if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`备份媒体目录缺失或无效：${m.kind}`);
        const target = stagedDir(m.kind);
        fs.mkdirSync(target, { mode: 0o700 });
        for (const filename of contents.media[m.kind]) copyMediaFile(path.join(dir, filename), path.join(target, filename));
      }
    } else {
      if (!BUNDLE_RE.test(source.name)) throw new Error('备份名无效');
      if (!backupRemote.enabled()) throw new Error('没有配置对象存储');
      const key = source.key ? parseKey(source.key) : backupKey().key;
      const { header, db: bytes } = unpackBundle(key, await backupRemote.get(source.name));
      fs.writeFileSync(db, bytes, { mode: 0o600 });
      users = verifyDatabase(db);
      if (header.securityKey != null && typeof header.securityKey !== 'string') throw new Error('备份的账号安全密钥无效');
      securityKey = header.securityKey == null ? null : parseKey(header.securityKey);
      contents = snapshotMedia(db, securityKey);
      const publicMedia = header.publicMedia;
      if ((contents.complete || publicMedia !== undefined) && !publicMedia) throw new Error('备份缺少公开媒体清单');
      const declarations: Partial<Record<MediaKind, string[]>> = {
        dm: requireManifest(header.dm),
        group: publicMedia || header.group !== undefined ? requireManifest(header.group) : undefined,
        uploads: publicMedia ? requireManifest(publicMedia.uploads) : undefined,
        video: publicMedia ? requireManifest(publicMedia.video) : undefined,
      };
      if (contents.videoSizes.size) {
        addVideoFrames(contents, declarations.video ?? readMediaDirectory(videosDir));
      }
      // 验证所有清单后再下载。路径只取自数据库验证过的文件名及已知视频的截帧名称。
      for (const { kind } of BACKUP_MEDIA) {
        const declared = declarations[kind];
        if (declared) verifyManifest(contents.media[kind], declared);
      }
      const encrypted = path.join(workDir, 'media.cxf');
      for (const m of BACKUP_MEDIA) {
        if (!contents.media[m.kind].length) continue;
        const archived = declarations[m.kind] !== undefined;
        if (!archived && !fs.lstatSync(m.dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`旧备份需要的本机媒体目录缺失：${m.kind}`);
        const target = stagedDir(m.kind);
        fs.mkdirSync(target, { mode: 0o700 });
        for (const filename of contents.media[m.kind]) {
          const file = path.join(target, filename);
          if (!archived) {
            copyMediaFile(path.join(m.dir, filename), file);
            continue;
          }
          try {
            await backupRemote.getFile(MEDIA_DIR + mediaObjectName(key, m.kind, filename), encrypted);
            await openMediaFile(key, encrypted, file);
            fs.unlinkSync(encrypted);
          } catch {
            throw new Error(`对象存储的备份媒体缺失或无法解密：${filename}`);
          }
        }
      }
    }
    verifySnapshotMedia(contents, stagedDir);
    if (securityKey) fs.writeFileSync(path.join(workDir, 'account-security.key'), securityKey, { mode: 0o600, flush: true });
    markRestoreReady(workDir, { source: source.type === 'local' ? `本机备份 ${source.name}` : `对象存储 ${source.name}`, by, preparedAt: now() });
    return { users };
  } finally {
    restoring = false;
    if (stage) fs.rmSync(stage, { recursive: true, force: true });
  }
}

export function restartForRestore() {
  if (process.env.BACKUP_AUTO_RESTART !== '1') {
    console.log('[恢复] 已准备好，等待手动重启服务器');
    return false;
  }
  setTimeout(() => {
    console.log('[恢复] 重启以换上备份的数据库');
    process.exit(0);
  }, 800).unref();
  return true;
}

