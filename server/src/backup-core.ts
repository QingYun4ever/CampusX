/**
 * 备份的底层：本机快照、加密打包、开机时换上待恢复的数据库。
 * 这个文件不能 import db.ts——恢复要在数据库打开之前完成（db.ts 第一行就 import 了这里）。
 *
 * 本机备份放在 DATA_DIR/backups：forum-<时间>.db，加上同名的 .key（账号安全密钥）和 .dm-uploads / .group-uploads（私信、群聊图片，硬链接，不占额外空间）。
 * 传到对象存储的是加密包（存储桶是匿名只读的，必须加密）：
 *   CXB1 | 密钥指纹 8 字节 | IV 12 字节 | GCM tag 16 字节 | 密文
 *   明文 = gzip( 头部长度 4 字节 | 头部 JSON | 数据库文件 )
 * 私信图片单独加密上传（CXF1，同样格式、明文不压缩），每张只传一次。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite';
import { accountSecurityKeyPath, config } from './config.ts';

export const backupDir = path.join(config.dataDir, 'backups');
export const restoreDir = path.join(config.dataDir, 'restore');
export const dmUploadsDir = path.join(config.dataDir, 'dm-uploads');

/** 不公开的图片：私信图片、群聊图片。公开的图片已经在对象存储里有一份（object-store.ts），不在这里 */
export const PRIVATE_MEDIA = [
  { kind: 'dm', table: 'dm_message_images', dir: dmUploadsDir },
  { kind: 'group', table: 'chat_group_message_images', dir: path.join(config.dataDir, 'group-uploads') },
] as const;
export type MediaKind = (typeof PRIVATE_MEDIA)[number]['kind'];
const dbPath = path.join(config.dataDir, 'forum.db');
const restoreLog = path.join(config.dataDir, 'restore-log.json');

/* ---------------- 加密密钥 ---------------- */

const keyFile = path.join(config.dataDir, 'backup.key');

/** BACKUP_KEY（base64 的 32 字节）优先；没有就用 DATA_DIR/backup.key，第一次用时生成 */
export function backupKey(): { key: Buffer; source: 'env' | 'file' } {
  const env = process.env.BACKUP_KEY?.trim();
  if (env) {
    const key = Buffer.from(env, 'base64');
    if (key.length !== 32) throw new Error('BACKUP_KEY 必须是 base64 编码的 32 字节');
    return { key, source: 'env' };
  }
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
  const key = Buffer.from(b64.trim(), 'base64');
  if (key.length !== 32) throw new Error('密钥格式不对（应该是 44 个字符的 base64）');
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
}

export function packBundle(key: Buffer, header: BundleHeader, dbBytes: Buffer) {
  const h = Buffer.from(JSON.stringify(header));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(h.length);
  return seal('CXB1', key, zlib.gzipSync(Buffer.concat([len, h, dbBytes]), { level: 6 }));
}

export function unpackBundle(key: Buffer, blob: Buffer) {
  const plain = zlib.gunzipSync(open('CXB1', key, blob));
  const n = plain.readUInt32BE(0);
  const header = JSON.parse(plain.subarray(4, 4 + n).toString()) as BundleHeader;
  return { header, db: plain.subarray(4 + n) };
}

export const sealFile = (key: Buffer, data: Buffer) => seal('CXF1', key, data);
export const openFile = (key: Buffer, blob: Buffer) => open('CXF1', key, blob);
/** 私信 / 群聊图片在存储桶里的名字：不暴露原文件名 */
export const mediaObjectName = (key: Buffer, kind: MediaKind, filename: string) =>
  crypto.createHmac('sha256', key).update(`${kind}:${filename}`).digest('hex').slice(0, 40);

/* ---------------- 本机快照 ---------------- */

const validDmName = (f: unknown): f is string =>
  typeof f === 'string' && /^[\w-]{16}\.(jpg|png|webp|gif)$/.test(f);

export interface LocalBackup {
  stem: string;
  db: string;
  size: number;
  media: Record<MediaKind, string[]>;
  securityKey: Buffer | null;
}

/** 在线备份（网站不用停）。返回这份备份的文件 */
export async function createLocalBackup(tag = ''): Promise<LocalBackup> {
  if (!fs.existsSync(dbPath)) throw new Error(`找不到数据库：${dbPath}`);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace('.', '-').slice(0, 19);
  const stem = `forum-${stamp}-${process.pid}${tag ? `-${tag}` : ''}`;
  const out = path.join(backupDir, `${stem}.db`);
  const stage = fs.mkdtempSync(path.join(backupDir, '.backup-'));
  const snapshot = path.join(stage, `${stem}.db`);
  const sidecars: string[] = [];
  const published: string[] = [];
  const media: Record<MediaKind, string[]> = { dm: [], group: [] };
  let securityKey: Buffer | null = null;
  try {
    const src = new DatabaseSync(dbPath, { readOnly: true });
    try {
      await sqliteBackup(src, snapshot);
    } finally {
      src.close();
    }
    fs.chmodSync(snapshot, 0o600);

    const saved = new DatabaseSync(snapshot, { readOnly: true });
    try {
      const hasTable = saved.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
      const needsKey = hasTable.get('account_security') && (
        saved.prepare('SELECT 1 FROM account_security WHERE totp_secret IS NOT NULL LIMIT 1').get()
        || saved.prepare('SELECT 1 FROM account_totp_setup LIMIT 1').get()
        || saved.prepare('SELECT 1 FROM account_email_pending LIMIT 1').get()
      );
      if (fs.existsSync(accountSecurityKeyPath)) {
        const file = `${stem}.key`;
        const fd = fs.openSync(accountSecurityKeyPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size !== 32) {
            throw new Error('账号安全密钥文件无效或权限不安全，无法备份');
          }
          securityKey = fs.readFileSync(fd);
          fs.writeFileSync(path.join(stage, file), securityKey, { mode: 0o600, flush: true });
        } finally {
          fs.closeSync(fd);
        }
        sidecars.push(file);
      } else if (needsKey) {
        throw new Error('账号安全密钥缺失，无法完成备份');
      }

      for (const m of PRIVATE_MEDIA) {
        if (!hasTable.get(m.table)) continue;
        for (const row of saved.prepare(`SELECT filename FROM ${m.table}`).iterate()) {
          if (!validDmName(row.filename)) throw new Error('图片文件名无效，无法完成备份');
          media[m.kind].push(row.filename);
        }
        if (!media[m.kind].length) continue;
        const folder = `${stem}.${m.kind}-uploads`;
        const images = path.join(stage, folder);
        fs.mkdirSync(images, { mode: 0o700 });
        sidecars.push(folder);
        for (const filename of media[m.kind]) {
          const source = path.join(m.dir, filename);
          const dest = path.join(images, filename);
          try {
            if (!fs.lstatSync(source).isFile()) throw new Error();
            // 图片写好就不会再改，硬链接就够了；跨文件系统时退回复制
            try {
              fs.linkSync(source, dest);
            } catch {
              fs.copyFileSync(source, dest);
              fs.chmodSync(dest, 0o600);
            }
          } catch {
            throw new Error(`${m.kind === 'dm' ? '私信' : '群聊'}图片缺失或无法读取（${filename}），未发布不完整的备份`);
          }
        }
      }
    } finally {
      saved.close();
    }

    // 先发布附属文件，最后发布数据库；看得到的数据库备份都有配套文件
    for (const file of sidecars) {
      const dest = path.join(backupDir, file);
      fs.renameSync(path.join(stage, file), dest);
      published.push(dest);
    }
    fs.renameSync(snapshot, out);
  } catch (error) {
    for (const file of published) fs.rmSync(file, { recursive: true, force: true });
    throw error;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return { stem, db: out, size: fs.statSync(out).size, media, securityKey };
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
      const count = (kind: MediaKind) => {
        const dir = path.join(backupDir, `${stem}.${kind}-uploads`);
        return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
      };
      return {
        name: stem,
        size: stat.size,
        createdAt: stat.mtimeMs,
        hasKey: fs.existsSync(path.join(backupDir, `${stem}.key`)),
        images: count('dm') + count('group'),
        kind: stem.endsWith('-prerestore') ? 'prerestore' : 'normal',
      };
    });
}

export function removeLocalBackup(stem: string) {
  if (!LOCAL_RE.test(`${stem}.db`)) throw new Error('备份名无效');
  fs.rmSync(path.join(backupDir, `${stem}.db`), { force: true });
  fs.rmSync(path.join(backupDir, `${stem}.key`), { force: true });
  for (const m of PRIVATE_MEDIA) fs.rmSync(path.join(backupDir, `${stem}.${m.kind}-uploads`), { recursive: true, force: true });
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
  if (!fs.existsSync(db)) throw new Error('没有这份备份');
  const key = path.join(backupDir, `${stem}.key`);
  const dirs = Object.fromEntries(PRIVATE_MEDIA.map((m) => {
    const dir = path.join(backupDir, `${stem}.${m.kind}-uploads`);
    return [m.kind, fs.existsSync(dir) ? dir : null];
  })) as Record<MediaKind, string | null>;
  return { db, key: fs.existsSync(key) ? key : null, dirs };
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

export function markRestoreReady(marker: RestoreMarker) {
  fs.writeFileSync(path.join(restoreDir, 'READY.json'), JSON.stringify(marker), { mode: 0o600 });
}

export function lastRestore(): (RestoreMarker & { appliedAt: number; savedAs: string | null }) | null {
  try {
    return JSON.parse(fs.readFileSync(restoreLog, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 开机时（数据库还没打开）：有准备好的恢复就换上。
 * 现在的数据库先合并 WAL，再存成 backups/forum-<时间>-prerestore.db，可以再恢复回来。
 */
export function applyPendingRestore() {
  const ready = path.join(restoreDir, 'READY.json');
  if (!fs.existsSync(ready)) return;
  const marker = JSON.parse(fs.readFileSync(ready, 'utf8')) as RestoreMarker;
  const staged = path.join(restoreDir, 'forum.db');
  try {
    verifyDatabase(staged);
  } catch (e) {
    console.error('[恢复] 准备好的数据库不能用，放弃恢复：', (e as Error).message);
    fs.rmSync(restoreDir, { recursive: true, force: true });
    return;
  }
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  let savedAs: string | null = null;
  if (fs.existsSync(dbPath)) {
    const current = new DatabaseSync(dbPath);
    try {
      current.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      current.close();
    }
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace('.', '-').slice(0, 19);
    savedAs = `forum-${stamp}-${process.pid}-prerestore`;
    fs.renameSync(dbPath, path.join(backupDir, `${savedAs}.db`));
    if (fs.existsSync(accountSecurityKeyPath)) fs.copyFileSync(accountSecurityKeyPath, path.join(backupDir, `${savedAs}.key`));
  }
  for (const ext of ['-wal', '-shm']) fs.rmSync(dbPath + ext, { force: true });
  fs.renameSync(staged, dbPath);
  const key = path.join(restoreDir, 'account-security.key');
  if (fs.existsSync(key)) {
    fs.copyFileSync(key, accountSecurityKeyPath);
    fs.chmodSync(accountSecurityKeyPath, 0o600);
  }
  for (const m of PRIVATE_MEDIA) {
    const staged = path.join(restoreDir, m.kind);
    if (!fs.existsSync(staged)) continue;
    fs.mkdirSync(m.dir, { recursive: true, mode: 0o700 });
    for (const f of fs.readdirSync(staged)) {
      const dest = path.join(m.dir, f);
      if (!fs.existsSync(dest)) fs.renameSync(path.join(staged, f), dest);
    }
  }
  fs.rmSync(restoreDir, { recursive: true, force: true });
  fs.writeFileSync(restoreLog, JSON.stringify({ ...marker, appliedAt: Date.now(), savedAs }));
  console.log(`[恢复] 已换上 ${marker.source}${savedAs ? `，原来的数据库存为 ${savedAs}` : ''}`);
}
