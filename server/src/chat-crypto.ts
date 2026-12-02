/**
 * 群聊加密存储。
 *
 * 群聊的文字和图片用服务器密钥（从账号安全密钥派生，AES-256-GCM）加密后才写进数据库和磁盘。
 * 数据库文件、图片目录或者备份被人拿走，没有密钥也看不到内容；备份里的密钥本身也是加密的。
 * 这不是端到端加密：服务器在发给群成员时会解密，所以对外只说「加密存储」，不说「连管理员也看不到」。
 * 管理后台没有任何查看群聊内容的入口，群聊也不送审核。
 *
 * 文字：enc1:<base64url(12 字节随机数 | 密文 | 16 字节校验)>，附加数据绑定群号，换到别的群就解不开。
 * 图片：文件开头 CXE1 + 随机数 + 密文 + 校验，附加数据绑定文件名。
 * 以前存的明文（没有前缀 / 魔数）照常读取，启动后在后台慢慢加密掉。
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { derivedKey } from './account-security.ts';
import { all, get, run } from './db.ts';

let cached: Buffer | null = null;
const key = () => (cached ??= derivedKey('group-chat'));

const TEXT_PREFIX = 'enc1:';
const FILE_MAGIC = Buffer.from('CXE1');

export function sealGroupText(groupId: number, text: string) {
  if (!text) return text;
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), nonce);
  c.setAAD(Buffer.from(`group:${groupId}`));
  return TEXT_PREFIX + Buffer.concat([nonce, c.update(text, 'utf8'), c.final(), c.getAuthTag()]).toString('base64url');
}

export function openGroupText(groupId: number, value: string) {
  if (!value || !value.startsWith(TEXT_PREFIX)) return value;
  try {
    const sealed = Buffer.from(value.slice(TEXT_PREFIX.length), 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', key(), sealed.subarray(0, 12));
    d.setAAD(Buffer.from(`group:${groupId}`));
    d.setAuthTag(sealed.subarray(-16));
    return Buffer.concat([d.update(sealed.subarray(12, -16)), d.final()]).toString('utf8');
  } catch {
    return '[这条消息无法解密]';
  }
}

export function sealGroupFile(filename: string, data: Buffer) {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), nonce);
  c.setAAD(Buffer.from(`file:${filename}`));
  return Buffer.concat([FILE_MAGIC, nonce, c.update(data), c.final(), c.getAuthTag()]);
}

/** 不是加密文件（以前存的）原样返回；校验不过返回 null */
export function openGroupFile(filename: string, data: Buffer) {
  if (data.length < 32 || !data.subarray(0, 4).equals(FILE_MAGIC)) return data;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key(), data.subarray(4, 16));
    d.setAAD(Buffer.from(`file:${filename}`));
    d.setAuthTag(data.subarray(-16));
    return Buffer.concat([d.update(data.subarray(16, -16)), d.final()]);
  } catch {
    return null;
  }
}

/** 启动后把以前存的明文消息和图片加密掉（一批批来，不卡住服务） */
export async function encryptLegacyGroupData(uploadsDir: string) {
  let done = 0;
  for (;;) {
    const rows = all<{ id: number; group_id: number; content: string }>(
      `SELECT id, group_id, content FROM chat_group_messages WHERE content <> '' AND content NOT LIKE 'enc1:%' LIMIT 500`,
    );
    if (!rows.length) break;
    for (const r of rows) {
      run('UPDATE chat_group_messages SET content = $c WHERE id = $id AND content = $old', { c: sealGroupText(r.group_id, r.content), id: r.id, old: r.content });
    }
    done += rows.length;
    await new Promise((resolve) => setImmediate(resolve));
  }
  let files = 0;
  for (const { filename } of all<{ filename: string }>('SELECT filename FROM chat_group_message_images')) {
    if (!/^[\w-]{16}\.(jpg|png|webp|gif)$/.test(filename)) continue;
    const file = path.join(uploadsDir, filename);
    let data: Buffer;
    try {
      data = await fs.readFile(file);
    } catch {
      continue;
    }
    if (data.subarray(0, 4).equals(FILE_MAGIC)) continue;
    const temp = `${file}.enc-tmp`;
    await fs.writeFile(temp, sealGroupFile(filename, data), { mode: 0o600 });
    await fs.rename(temp, file);
    files++;
  }
  // 记一笔：从此以后丢了密钥就不能自动新建（account-security.ts 会报错让人从备份恢复）
  if (done || files || get('SELECT 1 FROM chat_group_message_images LIMIT 1')) {
    run("INSERT OR IGNORE INTO settings (key, value) VALUES ('group_files_encrypted', '1')");
  }
  if (done || files) console.log(`[群聊加密] 加密了 ${done} 条旧消息、${files} 张旧图片`);
}
