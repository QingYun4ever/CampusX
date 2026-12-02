/**
 * 备份的底层：本机快照、加密打包、开机时换上待恢复的数据库。
 * 这个文件不能 import db.ts——恢复要在数据库打开之前完成（db.ts 第一行就 import 了这里）。
 *
 * 本机备份放在 DATA_DIR/backups：forum-<时间>.db、同名 .key（账号安全密钥）及媒体目录。
 * 传到对象存储的是加密包（存储桶是匿名只读的，必须加密）：
 *   CXB1 | 密钥指纹 8 字节 | IV 12 字节 | GCM tag 16 字节 | 密文
 *   明文 = gzip( 头部长度 4 字节 | 头部 JSON | 数据库文件 )
 * 媒体文件单独加密上传（CXF1，同样格式、明文不压缩），不依赖公有镜像。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite';
import { accountSecurityKeyPath, config, uploadsDir, videosDir } from './config.ts';
import { hasImageSignature } from './image-upload.ts';

export const backupDir = path.join(config.dataDir, 'backups');
export const restoreDir = path.join(config.dataDir, 'restore');
export const dmUploadsDir = path.join(config.dataDir, 'dm-uploads');

const PRIVATE_MEDIA = [
  { kind: 'dm', table: 'dm_message_images', dir: dmUploadsDir, suffix: 'dm-uploads' },
  { kind: 'group', table: 'chat_group_message_images', dir: path.join(config.dataDir, 'group-uploads'), suffix: 'group-uploads' },
] as const;
export const BACKUP_MEDIA = [
  ...PRIVATE_MEDIA,
  { kind: 'uploads', dir: uploadsDir, suffix: 'uploads' },
  { kind: 'video', dir: videosDir, suffix: 'videos' },
] as const;
export type MediaKind = (typeof BACKUP_MEDIA)[number]['kind'];
export type MediaManifest = Record<MediaKind, string[]>;
const completeMediaApplicationId = 0x43584231; // CXB1; identifies complete local snapshots even if sidecars go missing.
const readyFile = 'READY.json';
const stagedKeyFile = 'account-security.key';
const dbPath = path.join(config.dataDir, 'forum.db');
const restoreLog = path.join(config.dataDir, 'restore-log.json');

/* ---------------- 加密密钥 ---------------- */

const keyFile = path.join(config.dataDir, 'backup.key');

/** BACKUP_KEY（base64 的 32 字节）优先；没有就用 DATA_DIR/backup.key，第一次用时生成 */
export function backupKey(): { key: Buffer; source: 'env' | 'file' } {
  const env = process.env.BACKUP_KEY?.trim();
  if (env) return { key: parseKey(env), source: 'env' };
  if (!fs.existsSync(keyFile)) {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(keyFile, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' });
  }
  const key = fs.readFileSync(keyFile);
  if (key.length !== 32) throw new Error('backup.key 文件损坏');
  return { key, source: 'file' };
}

export const fingerprint = (key: Buffer) => crypto.createHash('sha256').update(key).digest().subarray(0, 8);

export function parseKey(b64: string) {
  const text = b64.trim().replace(/-/g, '+').replace(/_/g, '/');
  const key = Buffer.from(text, 'base64');
  const canonical = key.toString('base64');
  if (key.length !== 32 || (canonical !== text && canonical !== `${text}=`)) throw new Error('密钥格式不对（需要 32 字节的 base64）');
  return key;
}

function seal(magic: 'CXB1' | 'CXF1', key: Buffer, plain: Buffer) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([Buffer.from(magic), fingerprint(key), iv, cipher.getAuthTag(), body]);
}

function open(magic: 'CXB1' | 'CXF1', key: Buffer, blob: Buffer) {
  if (blob.length < 40 || blob.toString('latin1', 0, 4) !== magic) throw new Error('不是校墙的备份文件');
  if (!blob.subarray(4, 12).equals(fingerprint(key))) throw new Error('备份是用另一把密钥加密的，请填写当时的备份密钥');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(12, 24));
  decipher.setAuthTag(blob.subarray(24, 40));
  try {
    return Buffer.concat([decipher.update(blob.subarray(40)), decipher.final()]);
  } catch {
    throw new Error('备份文件损坏或被改动过，解不开');
  }
}

export interface BundleHeader {
  v: 1;
  createdAt: number;
  dbSize: number;
  /** 账号安全密钥（两步验证等加密用），base64 */
  securityKey: string | null;
  /** 这份备份里私信图片的文件名 */
  dm: string[];
  /** 群聊图片的文件名 */
  group?: string[];
  /** 新备份另存公开的原图和完整成品视频；旧包没有此字段。 */
  publicMedia?: Pick<MediaManifest, 'uploads' | 'video'>;
}

export function packBundle(key: Buffer, header: BundleHeader, dbBytes: Buffer) {
  const h = Buffer.from(JSON.stringify(header));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(h.length);
  return seal('CXB1', key, zlib.gzipSync(Buffer.concat([len, h, dbBytes]), { level: 6 }));
}

export function unpackBundle(key: Buffer, blob: Buffer) {
  const plain = zlib.gunzipSync(open('CXB1', key, blob));
  if (plain.length < 4) throw new Error('备份包头损坏');
  const n = plain.readUInt32BE(0);
  if (n > plain.length - 4) throw new Error('备份包头损坏');
  const header = JSON.parse(plain.subarray(4, 4 + n).toString()) as BundleHeader;
  const db = plain.subarray(4 + n);
  if (header?.v !== 1 || header.dbSize !== db.length) throw new Error('备份版本未知或数据库长度不对');
  return { header, db };
}

/** 以流处理 CXF1，避免为大视频同时在内存持有明文和密文。 */
export async function sealMediaFile(key: Buffer, source: string, target: string) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const header = Buffer.concat([Buffer.from('CXF1'), fingerprint(key), iv, Buffer.alloc(16)]);
  fs.writeFileSync(target, header, { flag: 'wx', mode: 0o600 });
  await pipeline(fs.createReadStream(source), cipher, fs.createWriteStream(target, { flags: 'a' }));
  const fd = fs.openSync(target, 'r+');
  try {
    const tag = cipher.getAuthTag();
    if (fs.writeSync(fd, tag, 0, tag.length, 24) !== tag.length) throw new Error('无法写入备份媒体的认证标签');
  } finally {
    fs.closeSync(fd);
  }
}

export async function openMediaFile(key: Buffer, source: string, target: string) {
  const header = Buffer.alloc(40);
  const fd = fs.openSync(source, 'r');
  try {
    if (fs.readSync(fd, header) !== header.length || header.toString('latin1', 0, 4) !== 'CXF1') throw new Error('媒体备份文件损坏');
  } finally {
    fs.closeSync(fd);
  }
  if (!header.subarray(4, 12).equals(fingerprint(key))) throw new Error('媒体备份的密钥不匹配');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, header.subarray(12, 24));
  decipher.setAuthTag(header.subarray(24, 40));
  await pipeline(fs.createReadStream(source, { start: 40 }), decipher, fs.createWriteStream(target, { flags: 'wx', mode: 0o600 }));
}

/** 对象名不暴露原文件名，也与旧的私信、群聊对象兼容。 */
export const mediaObjectName = (key: Buffer, kind: MediaKind, filename: string) =>
  crypto.createHmac('sha256', key).update(`${kind}:${filename}`).digest('hex').slice(0, 40);

/* ---------------- 本机快照 ---------------- */

const privateName = /^[\w-]{16}\.(jpg|png|webp|gif)$/;
const uploadName = /^[\w-]+\.(jpg|png|webp|gif)$/;
const videoId = /^[\w-]{16}$/;
const videoFrame = /^([\w-]{16})\.f[1-3]\.jpg$/;
const noFollow = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

const hasTable = (d: DatabaseSync, name: string) =>
  !!d.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
const hasColumn = (d: DatabaseSync, table: string, name: string) =>
  !!d.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, name);

export function readSnapshotKey(file: string): Buffer | null {
  let fd: number;
  try {
    fd = fs.openSync(file, noFollow);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size !== 32) {
      throw new Error('账号安全密钥文件无效或权限不安全');
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function verifySecurityKey(d: DatabaseSync, key: Buffer | null) {
  for (const [table, column] of [['account_security', 'totp_secret'], ['account_totp_setup', 'secret']]) {
    if (!hasColumn(d, table, column)) continue;
    for (const row of d.prepare(`SELECT user_id, ${column} AS secret FROM ${table} WHERE ${column} IS NOT NULL`).iterate()) {
      if (!key) throw new Error('备份缺少账号安全密钥');
      try {
        if (typeof row.secret !== 'string') throw new Error();
        // 与账号安全模块使用相同的封装；在数据库启用前验证密钥确实能解开旧的两步验证密钥。
        const sealed = Buffer.from(row.secret, 'base64url');
        if (sealed.length <= 28) throw new Error();
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
        decipher.setAAD(Buffer.from(`totp-v1:${row.user_id}`));
        decipher.setAuthTag(sealed.subarray(-16));
        decipher.update(sealed.subarray(12, -16));
        decipher.final();
      } catch {
        throw new Error('账号安全密钥与备份的两步验证数据不匹配');
      }
    }
  }
  if (!key && hasTable(d, 'account_email_pending') && d.prepare('SELECT 1 FROM account_email_pending LIMIT 1').get()) {
    throw new Error('备份缺少账号安全密钥');
  }
}

export interface SnapshotMedia {
  media: MediaManifest;
  uploadSizes: Map<string, number>;
  videoSizes: Map<string, number>;
  complete: boolean;
}

export function snapshotMedia(file: string, key: Buffer | null): SnapshotMedia {
  const d = new DatabaseSync(file, { readOnly: true });
  try {
    verifySecurityKey(d, key);
    const media: MediaManifest = { dm: [], group: [], uploads: [], video: [] };
    const uploadSizes = new Map<string, number>();
    const videoSizes = new Map<string, number>();
    const uploads = new Set<string>();
    const addUpload = (name: unknown) => {
      if (typeof name !== 'string' || !uploadName.test(name)) throw new Error('备份中的公开图片文件名无效');
      uploads.add(name);
      return name;
    };
    for (const m of PRIVATE_MEDIA) {
      if (!hasTable(d, m.table)) continue;
      for (const { filename } of d.prepare(`SELECT filename FROM ${m.table}`).iterate()) {
        if (typeof filename !== 'string' || !privateName.test(filename)) throw new Error('备份中的私信或群聊图片文件名无效');
        media[m.kind].push(filename);
      }
    }
    if (hasTable(d, 'site_uploads')) {
      for (const { name, size } of d.prepare('SELECT name, size FROM site_uploads').iterate()) {
        const filename = addUpload(name);
        if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) throw new Error(`备份中的图片大小无效：${filename}`);
        uploadSizes.set(filename, size);
      }
    }
    // 历史数据库没有原图登记表，但帖子、头像和表情的引用仍然要完整。
    const addUrl = (url: unknown) => {
      if (typeof url === 'string' && url.startsWith('/uploads/')) addUpload(url.slice('/uploads/'.length));
    };
    if (hasTable(d, 'post_upload_refs')) {
      for (const { url } of d.prepare('SELECT DISTINCT url FROM post_upload_refs').iterate()) addUrl(url);
    } else if (hasColumn(d, 'posts', 'images')) {
      for (const { value } of d.prepare("SELECT DISTINCT j.value FROM posts p, json_each(p.images) j WHERE j.type = 'text'").iterate()) addUrl(value);
    }
    for (const [table, column] of [['users', 'avatar'], ['users', 'banner'], ['boards', 'avatar'], ['chat_groups', 'avatar']]) {
      if (!hasColumn(d, table, column)) continue;
      for (const { url } of d.prepare(`SELECT DISTINCT ${column} AS url FROM ${table} WHERE ${column} LIKE '/uploads/%'`).iterate()) addUrl(url);
    }
    for (const table of ['custom_emojis', 'emoji_pack_items']) {
      if (!hasTable(d, table)) continue;
      const where = hasColumn(d, table, 'sent') ? 'WHERE removed = 0 OR sent = 1' : '';
      for (const { file } of d.prepare(`SELECT file FROM ${table} ${where}`).iterate()) addUpload(file);
    }
    media.uploads = [...uploads];
    if (hasTable(d, 'videos')) {
      for (const { id, size } of d.prepare("SELECT id, size FROM videos WHERE status = 'ready'").iterate()) {
        if (typeof id !== 'string' || !videoId.test(id) || typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
          throw new Error('备份中的成品视频记录无效');
        }
        videoSizes.set(id, size);
        media.video.push(`${id}.mp4`, `${id}.jpg`);
      }
    }
    if (hasColumn(d, 'posts', 'video')) {
      for (const { video } of d.prepare('SELECT DISTINCT video FROM posts WHERE video IS NOT NULL').iterate()) {
        if (typeof video !== 'string' || !videoSizes.has(video)) throw new Error('备份中帖子引用的成品视频缺失');
      }
    }
    const complete = d.prepare('PRAGMA application_id').get()?.application_id === completeMediaApplicationId;
    return { media, uploadSizes, videoSizes, complete };
  } finally {
    d.close();
  }
}

export function addVideoFrames(snapshot: SnapshotMedia, candidates: Iterable<string>) {
  for (const filename of candidates) {
    const frame = videoFrame.exec(filename);
    if (frame && snapshot.videoSizes.has(frame[1])) snapshot.media.video.push(filename);
  }
}

export function readMediaDirectory(dir: string) {
  const info = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return [];
  if (!info.isDirectory()) throw new Error('媒体目录无效');
  return fs.readdirSync(dir);
}

export function verifyMediaFile(file: string, expectedSize?: number) {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, noFollow);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || (expectedSize !== undefined && stat.size !== expectedSize)) throw new Error();
    const header = Buffer.alloc(12);
    const bytes = fs.readSync(fd, header);
    const ext = file.slice(file.lastIndexOf('.') + 1);
    if (ext === 'mp4'
      ? bytes < 12 || header.toString('latin1', 4, 8) !== 'ftyp'
      : !hasImageSignature(header.subarray(0, bytes), ext as Parameters<typeof hasImageSignature>[1])) throw new Error();
    return stat.size;
  } catch {
    throw new Error(`备份媒体缺失、损坏或大小不符：${path.basename(file)}`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function verifySnapshotMedia(snapshot: SnapshotMedia, directory: (kind: MediaKind) => string) {
  const videoSizes = new Map<string, number>();
  for (const { kind } of BACKUP_MEDIA) {
    const dir = directory(kind);
    if (snapshot.media[kind].length && !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`备份媒体目录缺失或无效：${kind}`);
    }
    for (const filename of snapshot.media[kind]) {
      const size = verifyMediaFile(path.join(dir, filename), kind === 'uploads' ? snapshot.uploadSizes.get(filename) : undefined);
      if (kind === 'video') {
        const id = filename.slice(0, 16);
        videoSizes.set(id, (videoSizes.get(id) ?? 0) + size);
      }
    }
  }
  // 截帧有可能只生成一部分，数据库记录了实际生成的所有成品总大小。
  for (const [id, size] of snapshot.videoSizes) {
    if (videoSizes.get(id) !== size) throw new Error(`备份视频或审核截图不完整：${id}`);
  }
}

function syncPath(file: string) {
  const fd = fs.openSync(file, noFollow);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function copyMediaFile(source: string, dest: string) {
  if (!fs.lstatSync(source, { throwIfNoEntry: false })?.isFile()) throw new Error(`备份媒体缺失或不是普通文件：${path.basename(source)}`);
  // 所有成品不可变；跨文件系统时退回到独占复制。
  try {
    fs.linkSync(source, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
    fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(dest, 0o600);
  }
  // 发布快照和 READY 前会统一同步媒体；安装的硬链接指向已经落盘的文件。
}

function newSnapshotStem(tag: string) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace('.', '-').slice(0, 19);
  return `forum-${stamp}-${crypto.randomInt(1_000_000_000)}${tag ? `-${tag}` : ''}`;
}

function snapshotDirectory(root: string, stem: string, suffix: string) {
  return path.join(root, `${stem}.${suffix}`);
}

export interface LocalBackup {
  stem: string;
  db: string;
  size: number;
  dirs: Record<MediaKind, string>;
  media: MediaManifest;
  securityKey: Buffer | null;
}

function publishSnapshot(stage: string, stem: string): LocalBackup {
  const snapshot = path.join(stage, `${stem}.db`);
  fs.chmodSync(snapshot, 0o600);
  const securityKey = readSnapshotKey(accountSecurityKeyPath);
  const contents = snapshotMedia(snapshot, securityKey);
  if (contents.videoSizes.size) addVideoFrames(contents, readMediaDirectory(videosDir));
  const format = new DatabaseSync(snapshot);
  try {
    format.exec(`PRAGMA journal_mode = DELETE; PRAGMA application_id = ${completeMediaApplicationId}`);
  } finally {
    format.close();
  }
  const dirs = {} as Record<MediaKind, string>;
  const stagedDirs = {} as Record<MediaKind, string>;
  const sidecars: string[] = [];
  if (securityKey) {
    sidecars.push(`${stem}.key`);
    fs.writeFileSync(path.join(stage, `${stem}.key`), securityKey, { mode: 0o600, flush: true });
  }
  for (const m of BACKUP_MEDIA) {
    const staged = snapshotDirectory(stage, stem, m.suffix);
    stagedDirs[m.kind] = staged;
    dirs[m.kind] = snapshotDirectory(backupDir, stem, m.suffix);
    if (!contents.media[m.kind].length) continue;
    if (!fs.lstatSync(m.dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`备份媒体目录缺失或无效：${m.kind}`);
    fs.mkdirSync(staged, { mode: 0o700 });
    sidecars.push(path.basename(staged));
    for (const filename of contents.media[m.kind]) {
      const file = path.join(staged, filename);
      copyMediaFile(path.join(m.dir, filename), file);
      syncPath(file);
    }
    syncPath(staged);
  }
  verifySnapshotMedia(contents, (kind) => stagedDirs[kind]);
  syncPath(snapshot);
  const db = path.join(backupDir, `${stem}.db`);
  const size = fs.statSync(snapshot).size;
  const published: string[] = [];
  try {
    // 先发布并持久保存附属文件，最后发布数据库。
    for (const file of sidecars) {
      const dest = path.join(backupDir, file);
      fs.renameSync(path.join(stage, file), dest);
      published.push(dest);
    }
    syncPath(backupDir);
    fs.linkSync(snapshot, db);
    published.push(db);
    syncPath(backupDir);
  } catch (error) {
    for (const file of published.reverse()) fs.rmSync(file, { recursive: true, force: true });
    throw error;
  }
  return { stem, db, size, dirs, media: contents.media, securityKey };
}

/** 在线备份（网站不用停）；媒体缺失时不发布只含数据库的不完整备份。 */
export async function createLocalBackup(): Promise<LocalBackup> {
  if (!fs.existsSync(dbPath)) throw new Error(`找不到数据库：${dbPath}`);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const stem = newSnapshotStem('');
  const stage = fs.mkdtempSync(path.join(backupDir, '.backup-'));
  try {
    const src = new DatabaseSync(dbPath, { readOnly: true });
    try {
      await sqliteBackup(src, path.join(stage, `${stem}.db`));
    } finally {
      src.close();
    }
    return publishSnapshot(stage, stem);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

const LOCAL_RE = /^(forum-\d{8}-\d{6}(?:-\d{3})?(?:-\d+)?(?:-[a-z]+)?)\.db$/;

export function listLocalBackups() {
  if (!fs.existsSync(backupDir)) return [];
  return fs.readdirSync(backupDir)
    .map((f) => LOCAL_RE.exec(f)?.[1])
    .filter((s): s is string => !!s)
    .sort()
    .reverse()
    .map((stem) => {
      const stat = fs.statSync(path.join(backupDir, `${stem}.db`));
      const items = BACKUP_MEDIA.reduce((n, m) => n + readMediaDirectory(snapshotDirectory(backupDir, stem, m.suffix)).length, 0);
      return {
        name: stem,
        size: stat.size,
        createdAt: stat.mtimeMs,
        hasKey: fs.existsSync(path.join(backupDir, `${stem}.key`)),
        images: items,
        kind: stem.endsWith('-prerestore') ? 'prerestore' : 'normal',
      };
    });
}

export function removeLocalBackup(stem: string) {
  if (!LOCAL_RE.test(`${stem}.db`)) throw new Error('备份名无效');
  fs.rmSync(path.join(backupDir, `${stem}.db`), { force: true });
  fs.rmSync(path.join(backupDir, `${stem}.key`), { force: true });
  for (const m of BACKUP_MEDIA) fs.rmSync(snapshotDirectory(backupDir, stem, m.suffix), { recursive: true, force: true });
}

/** 只保留最新的 keep 份普通备份（恢复前自动留的那份不算在内，另外最多留 3 份） */
export function pruneLocalBackups(keep: number) {
  const all = listLocalBackups();
  const normal = all.filter((b) => b.kind === 'normal').slice(Math.max(1, keep));
  const pre = all.filter((b) => b.kind === 'prerestore').slice(3);
  for (const b of [...normal, ...pre]) removeLocalBackup(b.name);
  return normal.length + pre.length;
}

export function localBackupFiles(stem: string) {
  if (!LOCAL_RE.test(`${stem}.db`)) throw new Error('备份名无效');
  const db = path.join(backupDir, `${stem}.db`);
  if (!fs.lstatSync(db, { throwIfNoEntry: false })?.isFile()) throw new Error('没有这份备份');
  const key = path.join(backupDir, `${stem}.key`);
  const dirs = Object.fromEntries(BACKUP_MEDIA.map((m) => [m.kind, snapshotDirectory(backupDir, stem, m.suffix)])) as Record<MediaKind, string>;
  return { db, key, dirs };
}

/* ---------------- 恢复 ---------------- */

/** 检查准备好的数据库能不能用 */
export function verifyDatabase(file: string) {
  const d = new DatabaseSync(file, { readOnly: true });
  try {
    const r = d.prepare('PRAGMA integrity_check').get() as { integrity_check: string } | undefined;
    if (r?.integrity_check !== 'ok') throw new Error('备份的数据库校验没通过');
    if (!d.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'users'").get()) throw new Error('这不是校墙的数据库');
    return (d.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
  } finally {
    d.close();
  }
}

export interface RestoreMarker {
  source: string;
  by: string;
  preparedAt: number;
}

export function pendingRestore(): RestoreMarker | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(restoreDir, readyFile), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const marker = JSON.parse(raw) as RestoreMarker;
  if (typeof marker?.source !== 'string' || typeof marker.by !== 'string' || !Number.isFinite(marker.preparedAt)) {
    throw new Error('待恢复标记无效');
  }
  return marker;
}

/** 只发布完整、已落盘的准备目录；已存在的 READY 目录绝不覆盖。 */
export function markRestoreReady(stage: string, marker: RestoreMarker) {
  syncPath(path.join(stage, 'forum.db'));
  for (const m of BACKUP_MEDIA) {
    const dir = path.join(stage, m.kind);
    if (!fs.existsSync(dir)) continue;
    for (const file of readMediaDirectory(dir)) syncPath(path.join(dir, file));
    syncPath(dir);
  }
  fs.writeFileSync(path.join(stage, readyFile), JSON.stringify(marker), { mode: 0o600, flush: true, flag: 'wx' });
  syncPath(stage);
  try {
    fs.renameSync(stage, restoreDir);
  } catch (error) {
    if (pendingRestore()) throw new Error('已有准备好的恢复，请先重启服务器');
    throw error;
  }
  syncPath(config.dataDir);
}

export function lastRestore(): (RestoreMarker & { appliedAt: number; savedAs: string | null }) | null {
  try {
    return JSON.parse(fs.readFileSync(restoreLog, 'utf8'));
  } catch {
    return null;
  }
}

function saveRollbackSnapshot() {
  if (!fs.existsSync(dbPath)) return null;
  const current = new DatabaseSync(dbPath);
  try {
    if (current.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0) {
      throw new Error('当前数据库的 WAL 正被占用，不能安全恢复');
    }
  } finally {
    current.close();
  }
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const stem = newSnapshotStem('prerestore');
  const stage = fs.mkdtempSync(path.join(backupDir, '.backup-'));
  try {
    fs.copyFileSync(dbPath, path.join(stage, `${stem}.db`), fs.constants.COPYFILE_EXCL);
    publishSnapshot(stage, stem);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  syncPath(config.dataDir);
  return stem;
}

function sanitizeRestoredDatabase(file: string) {
  const d = new DatabaseSync(file);
  try {
    d.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; BEGIN IMMEDIATE');
    for (const table of [
      'account_login_challenges', 'account_totp_setup', 'account_email_pending', 'sessions', 'bot_updates',
      'remote_media', 'remote_media_trash', 'backup_media_gone',
    ]) {
      if (hasTable(d, table)) d.exec(`DELETE FROM ${table}`);
    }
    if (hasTable(d, 'bots')) {
      // API 只匹配 SHA-256 十六进制串；占位值既不可通过认证，也满足 UNIQUE NOT NULL，所有者仍可轮换令牌。
      d.exec(`UPDATE bots SET token_hash = 'restored:' || user_id, webhook_url = '', webhook_secret = '', webhook_error = '', last_api_at = NULL`);
    }
    d.exec('COMMIT');
  } finally {
    d.close();
  }
}

/** 启动时先保全原站，再安装媒体、账号安全密钥和数据库；保留准备目录直到完成。 */
export function applyPendingRestore() {
  const marker = pendingRestore();
  if (!marker) return;
  const staged = path.join(restoreDir, 'forum.db');
  const securityKey = readSnapshotKey(path.join(restoreDir, stagedKeyFile));
  verifyDatabase(staged);
  const contents = snapshotMedia(staged, securityKey);
  if (contents.videoSizes.size) addVideoFrames(contents, readMediaDirectory(path.join(restoreDir, 'video')));
  verifySnapshotMedia(contents, (kind) => path.join(restoreDir, kind));

  // 此记录必须先于任何破坏性步骤持久化，重启后绝不重新备份已换上的数据库。
  const rollback = path.join(restoreDir, 'ROLLBACK.json');
  let savedAs: string | null;
  if (fs.existsSync(rollback)) {
    savedAs = JSON.parse(fs.readFileSync(rollback, 'utf8')).savedAs;
    if (savedAs !== null) localBackupFiles(savedAs);
  } else {
    savedAs = saveRollbackSnapshot();
    const scratch = `${rollback}.new`;
    fs.writeFileSync(scratch, JSON.stringify({ savedAs }), { mode: 0o600, flush: true });
    fs.renameSync(scratch, rollback);
    syncPath(restoreDir);
  }

  const install = path.join(restoreDir, '.install');
  fs.rmSync(install, { recursive: true, force: true });
  fs.mkdirSync(install, { mode: 0o700 });
  const newDb = path.join(install, 'forum.db');
  fs.copyFileSync(staged, newDb, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(newDb, 0o600);
  sanitizeRestoredDatabase(newDb);
  syncPath(newDb);
  for (const m of BACKUP_MEDIA) {
    const dir = path.join(install, m.kind);
    fs.mkdirSync(dir, { mode: 0o700 });
    for (const filename of contents.media[m.kind]) copyMediaFile(path.join(restoreDir, m.kind, filename), path.join(dir, filename));
    syncPath(dir);
  }
  if (securityKey) {
    fs.writeFileSync(path.join(install, stagedKeyFile), securityKey, { mode: 0o600, flush: true });
  }
  syncPath(install);

  // 整个目录替换：恢复前的未登记图片不会在下一次启动时重新导入；缩略图会按需重建。
  for (const m of BACKUP_MEDIA) {
    fs.rmSync(m.dir, { recursive: true, force: true });
    fs.renameSync(path.join(install, m.kind), m.dir);
  }
  if (securityKey) {
    fs.renameSync(path.join(install, stagedKeyFile), accountSecurityKeyPath);
  } else {
    fs.rmSync(accountSecurityKeyPath, { force: true });
  }
  syncPath(config.dataDir);
  for (const ext of ['-wal', '-shm']) fs.rmSync(dbPath + ext, { force: true });
  fs.renameSync(newDb, dbPath);
  syncPath(config.dataDir);

  const log = path.join(install, 'restore-log.json');
  fs.writeFileSync(log, JSON.stringify({ ...marker, appliedAt: Date.now(), savedAs }), { mode: 0o600, flush: true });
  fs.renameSync(log, restoreLog);
  syncPath(config.dataDir);
  // 原子撤下 READY；不能用递归删除直接移走准备目录，否则崩溃可能留下半删的待恢复状态。
  const done = fs.mkdtempSync(path.join(config.dataDir, '.restore-applied-'));
  fs.renameSync(restoreDir, done);
  syncPath(config.dataDir);
  fs.rmSync(done, { recursive: true, force: true });
  console.log(`[恢复] 已换上 ${marker.source}${savedAs ? `，原来的数据库存为 ${savedAs}` : ''}`);
}
