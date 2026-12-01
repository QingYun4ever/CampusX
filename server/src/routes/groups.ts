/**
 * 私密群聊。
 *
 * - 群不出现在任何列表、搜索里；只有成员能看到成员和消息
 * - 群号是随机 7 位数；知道群号的人能看到群名和人数，可以申请加入：设了密码要输对密码，没设密码直接加入
 * - 输错密码有次数限制（每人每群 15 分钟 5 次，每人每小时总共 20 次），防止撞库
 * - 群主：改名、改简介、设置 / 修改 / 取消密码、移出成员（移出后不能再用群号加回来）、解散
 * - 群主退群：群交给最早入群的成员；最后一个人走了群就删掉
 * - 前端轮询 /groups/:id/messages?after=<最后一条 id> 拿新消息（和私信一样）
 * - 文字、自定义表情、图片（每条最多 4 张，和私信一样存在本地，只有群成员能看）；被我拉黑的人的消息只显示「已拉黑」
 * - 审核：开了 AI 审核时，群名 / 简介 / 头像改之前先审；群消息先发出去再在后台审，不通过就撤回并给发的人记警告
 * - 拉人：成员可以把同学直接拉进群（双方没拉黑）；被群主移出的只有群主能拉回来；自己退群的别人不能再拉，只能自己用群号回来
 */
import { randomBytes, randomInt } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.ts';
import { hasImageSignature, imageTypes } from '../image-upload.ts';
import { blockState } from '../serialize.ts';
import { readImageMessage } from './dm.ts';
import { setTimeout as wait } from 'node:timers/promises';
import { describeError, getConfig, review, reviewChat, warnChatAuthor } from '../moderation.ts';
import { AttachmentError, consumeDraftUploads, siteUploadUrl } from '../site-uploads.ts';
import { z } from 'zod';
import { hashPassword, verifyPassword } from '../auth.ts';
import { all, get, now, run, tx, type Row } from '../db.ts';
import { plainEmojiFiles } from '../emoji-tokens.ts';
import { assertEmojis, markEmojisSent } from '../moderation.ts';
import { HttpError, me, parse } from '../util.ts';
import { USER_COLS, userPublic } from './users-common.ts';

const PAGE = 50;
const MAX_LEN = 2000;
const MAX_MEMBERS = 200;
const MAX_OWNED = 5;
const MAX_JOINED = 50;
/** 自己发的消息多久内能撤回（群主随时能删任何消息） */
const RECALL_MS = 24 * 3_600_000;
const MAX_IMAGES = 4;
const MAX_PULL = 20;
const groupUploads = path.join(config.dataDir, 'group-uploads');
const imageUrl = (id: number, position: number) => `/groups/messages/${id}/images/${position}`;
const imageMissing = () => new HttpError(404, '图片不存在');

function imagesFor(ids: number[]) {
  const images = new Map<number, string[]>();
  if (!ids.length) return images;
  const rows = all<{ message_id: number; position: number }>(
    `SELECT message_id, position FROM chat_group_message_images
     WHERE message_id IN (SELECT value FROM json_each($ids)) ORDER BY message_id, position`,
    { ids: JSON.stringify(ids) },
  );
  for (const { message_id, position } of rows) {
    const list = images.get(message_id) ?? [];
    list.push(imageUrl(message_id, position));
    images.set(message_id, list);
  }
  return images;
}
function imageExt(filename: string) {
  return /^[\w-]{16}\.(jpg|png|webp|gif)$/.exec(filename)?.[1] as keyof typeof imageTypes | undefined;
}
/** 删图片文件（撤回、解散时）；文件名不对的直接跳过 */
async function removeImages(filenames: string[]) {
  await Promise.allSettled(filenames.filter(imageExt).map((f) => fs.rm(path.join(groupUploads, f), { force: true })));
}
const filesOfMessages = (where: string, params: Record<string, number>) =>
  all<{ filename: string }>(
    `SELECT i.filename FROM chat_group_message_images i JOIN chat_group_messages m ON m.id = i.message_id WHERE ${where}`,
    params,
  ).map((r) => r.filename);

const nameSchema = z.string().trim().min(1, '请填写群名').max(30, '群名最多 30 字');
const aboutSchema = z.string().trim().max(200, '群简介最多 200 字');
const passwordSchema = z.string().min(4, '密码至少 4 位').max(32, '密码最多 32 位');

/* ---------- 输错密码的次数限制（内存里，重启清零就算了） ---------- */
const attempts = new Map<string, number[]>();
function tooManyAttempts(userId: number, groupId: number) {
  const t = now();
  const recent = (key: string, windowMs: number) => (attempts.get(key) ?? []).filter((x) => t - x < windowMs);
  return recent(`${userId}:${groupId}`, 15 * 60_000).length >= 5 || recent(`${userId}`, 3_600_000).length >= 20;
}
function recordFailure(userId: number, groupId: number) {
  const t = now();
  for (const [key, windowMs] of [[`${userId}:${groupId}`, 15 * 60_000], [`${userId}`, 3_600_000]] as const) {
    attempts.set(key, [...(attempts.get(key) ?? []).filter((x) => t - x < windowMs), t]);
  }
  if (attempts.size > 10_000) attempts.clear();
}

const nameOf = (userId: number) => get<{ n: string }>('SELECT display_name AS n FROM users WHERE id = $u', { u: userId })?.n ?? '';

type GroupRow = { id: number; name: string; about: string; avatar: string | null; owner_id: number; password_hash: string | null; created_at: number };

function groupOr404(id: number) {
  const g = get<GroupRow>('SELECT id, name, about, avatar, owner_id, password_hash, created_at FROM chat_groups WHERE id = $id', { id });
  if (!g) throw new HttpError(404, '群不存在或已解散');
  return g;
}
const memberCount = (groupId: number) => get<{ n: number }>('SELECT COUNT(*) AS n FROM chat_group_members WHERE group_id = $g', { g: groupId })!.n;
const isMember = (groupId: number, userId: number) => !!get('SELECT 1 FROM chat_group_members WHERE group_id = $g AND user_id = $u', { g: groupId, u: userId });

/** 只有成员能访问；不是成员时和群不存在一样报 404，不透露内容 */
function memberGroup(id: number, userId: number) {
  const g = groupOr404(id);
  if (!isMember(id, userId)) throw new HttpError(404, '你不在这个群里');
  return g;
}
function ownerGroup(id: number, userId: number) {
  const g = memberGroup(id, userId);
  if (g.owner_id !== userId) throw new HttpError(403, '只有群主可以这样做');
  return g;
}

function systemMessage(groupId: number, actorId: number, content: string) {
  const t = now();
  const { lastId } = run(
    `INSERT INTO chat_group_messages (group_id, sender_id, kind, content, created_at) VALUES ($g, $u, 'system', $c, $t)`,
    { g: groupId, u: actorId, c: content, t },
  );
  run('UPDATE chat_groups SET last_message_at = $t WHERE id = $g', { g: groupId, t });
  return lastId;
}

function addMember(groupId: number, userId: number, displayName: string) {
  if (memberCount(groupId) >= MAX_MEMBERS) throw new HttpError(400, `群已满（最多 ${MAX_MEMBERS} 人）`);
  const joined = get<{ n: number }>('SELECT COUNT(*) AS n FROM chat_group_members WHERE user_id = $u', { u: userId })!.n;
  if (joined >= MAX_JOINED) throw new HttpError(400, `最多加入 ${MAX_JOINED} 个群`);
  run('INSERT INTO chat_group_members (group_id, user_id, joined_at) VALUES ($g, $u, $t)', { g: groupId, u: userId, t: now() });
  run('DELETE FROM chat_group_left WHERE group_id = $g AND user_id = $u', { g: groupId, u: userId });
  const id = systemMessage(groupId, userId, `${displayName} 加入了群聊`);
  // 新成员从入群这条开始算未读，以前的消息照样能往上翻
  run('UPDATE chat_group_members SET last_read_id = $id WHERE group_id = $g AND user_id = $u', { id, g: groupId, u: userId });
}

/** 有人离开（退群或被移出）：群主走了就交给最早入群的人；没人了就删群 */
function removeMember(groupId: number, userId: number) {
  run('DELETE FROM chat_group_members WHERE group_id = $g AND user_id = $u', { g: groupId, u: userId });
  const g = get<{ owner_id: number }>('SELECT owner_id FROM chat_groups WHERE id = $g', { g: groupId });
  if (!g) return;
  if (!memberCount(groupId)) {
    const files = filesOfMessages('m.group_id = $g', { g: groupId });
    run('DELETE FROM chat_groups WHERE id = $g', { g: groupId });
    // 等这个事务提交后再删文件
    setImmediate(() => void removeImages(files));
    return;
  }
  if (g.owner_id === userId) {
    const next = get<{ user_id: number; display_name: string }>(
      `SELECT m.user_id, u.display_name FROM chat_group_members m JOIN users u ON u.id = m.user_id
       WHERE m.group_id = $g ORDER BY m.joined_at, m.user_id LIMIT 1`,
      { g: groupId },
    )!;
    run('UPDATE chat_groups SET owner_id = $u WHERE id = $g', { u: next.user_id, g: groupId });
    systemMessage(groupId, next.user_id, `${next.display_name} 成为了新群主`);
  }
}

function message(r: Row, meId: number, images: Map<number, string[]>) {
  const deleted = !!r.deleted;
  const blocked = !!r.blocked && r.sender_id !== meId;
  return {
    moderated: r.review === 2,
    images: deleted || blocked ? [] : (images.get(r.m_id as number) ?? []),
    id: r.m_id as number,
    kind: r.kind as 'text' | 'system',
    sender: r.sender_id ? userPublic(r) : null,
    content: deleted || blocked ? '' : (r.content as string),
    deleted,
    blocked,
    createdAt: r.m_created_at as number,
  };
}

const MESSAGE_SELECT = `
  SELECT m.id AS m_id, m.kind, m.sender_id, m.content, m.deleted, m.review, m.created_at AS m_created_at, ${USER_COLS},
    EXISTS(SELECT 1 FROM blocks b WHERE b.blocker_id = $me AND b.blocked_id = m.sender_id) AS blocked
  FROM chat_group_messages m LEFT JOIN users u ON u.id = m.sender_id`;

function groupInfo(g: GroupRow, meId: number) {
  return {
    id: g.id,
    name: g.name,
    about: g.about,
    avatar: g.avatar,
    hasPassword: !!g.password_hash,
    memberCount: memberCount(g.id),
    owner: g.owner_id === meId,
    ownerId: g.owner_id,
    createdAt: g.created_at,
  };
}

/* ---------- AI 审核 ---------- */

const reviewOn = () => {
  const c = getConfig();
  return c.enabled && c.reviewGroups !== false ? c : null;
};

function modLog(groupId: number, groupName: string, senderId: number | null, target: 'message' | 'profile', verdict: string, extra: { category?: string; reason?: string; content?: string; images?: number; latencyMs?: number }) {
  run(
    `INSERT INTO chat_group_mod_logs (group_id, group_name, sender_id, target, verdict, category, reason, content, images, latency_ms, created_at)
     VALUES ($g, $n, $u, $target, $v, $cat, $reason, $content, $images, $lat, $t)`,
    {
      g: groupId, n: groupName, u: senderId, target, v: verdict,
      cat: extra.category ?? '', reason: extra.reason ?? '', content: (extra.content ?? '').slice(0, 2000),
      images: extra.images ?? 0, lat: extra.latencyMs ?? 0, t: now(),
    },
  );
}

/**
 * 群资料（群名、简介、头像）改之前同步审核。没通过直接报错；审核接口出问题时按 failPolicy：
 * hold 就先不让改，pass 就放行。
 */
async function screenProfile(userId: number, group: { id: number; name: string }, fields: { name?: string; about?: string; avatar?: string | null }) {
  const c = reviewOn();
  const text = [fields.name !== undefined ? `群名：${fields.name}` : '', fields.about ? `群简介：${fields.about}` : ''].filter(Boolean).join('\n');
  const avatar = fields.avatar ?? null;
  if (!c || (!text && !avatar)) return;
  const context = '这是同学建的群聊的资料（群名、群简介，如果有图片就是群头像）。群号可以随便分享，知道群号的人都能看到这些资料。';
  const deadline = new AbortController();
  let result: Awaited<ReturnType<typeof review>> | null = null;
  let error = '';
  try {
    result = await Promise.race([review(text, avatar ? [avatar] : [], context, c), wait(20_000, null, { signal: deadline.signal })]);
    if (!result) error = '审核超时';
  } catch (e) {
    if (e instanceof AttachmentError) throw e;
    error = describeError(e);
  } finally {
    deadline.abort();
  }
  const content = [text, avatar ? `[头像] ${avatar}` : ''].filter(Boolean).join('\n');
  if (!result) {
    modLog(group.id, group.name, userId, 'profile', 'error', { reason: error, content, images: avatar ? 1 : 0 });
    if (c.failPolicy === 'hold') throw new HttpError(503, '内容审核暂时不可用，过一会儿再试');
    return;
  }
  if (result.verdict === 'block') {
    modLog(group.id, group.name, userId, 'profile', 'block', { ...result, content, images: avatar ? 1 : 0 });
    throw new HttpError(400, `没有通过内容审核：${result.reason}`);
  }
}

/* 群消息：先发出去，后台排队审核（同时最多审两条） */
const reviewQueue: number[] = [];
const queued = new Set<number>();
let reviewing = 0;

function enqueueReview(id: number) {
  if (queued.has(id)) return;
  queued.add(id);
  reviewQueue.push(id);
  pumpReviews();
}
function pumpReviews() {
  while (reviewing < 2 && reviewQueue.length) {
    const id = reviewQueue.shift()!;
    reviewing++;
    reviewMessage(id)
      .catch((e) => console.error('[groups] 审核消息出错', id, e))
      .finally(() => {
        reviewing--;
        queued.delete(id);
        pumpReviews();
      });
  }
}

async function reviewMessage(id: number) {
  const m = get<{ group_id: number; sender_id: number | null; content: string; deleted: number; review: number; name: string }>(
    `SELECT m.group_id, m.sender_id, m.content, m.deleted, m.review, g.name FROM chat_group_messages m
     JOIN chat_groups g ON g.id = m.group_id WHERE m.id = $id`,
    { id },
  );
  if (!m || m.review !== 1) return;
  const c = reviewOn();
  if (m.deleted || !c) {
    run('UPDATE chat_group_messages SET review = 0 WHERE id = $id', { id });
    return;
  }
  const files = all<{ filename: string }>('SELECT filename FROM chat_group_message_images WHERE message_id = $id ORDER BY position', { id }).map((r) => r.filename);
  const images: { buffer: Buffer; ext: string }[] = [];
  for (const filename of files) {
    const ext = imageExt(filename);
    const buffer = ext && (await fs.readFile(path.join(groupUploads, filename)).catch(() => null));
    if (ext && buffer) images.push({ buffer, ext });
  }
  const context = `这是群聊「${m.name}」里的一条消息。群聊只有群成员能看到，但群里可能有很多同学，按同样的标准审核。`;
  let result: Awaited<ReturnType<typeof reviewChat>> | null = null;
  let error = '';
  for (let attempt = 0; attempt < 3 && !result; attempt++) {
    try {
      result = await reviewChat(m.content, images, plainEmojiFiles(m.content), context, c);
    } catch (e) {
      error = describeError(e);
      if (attempt < 2) await wait(3000 * (attempt + 1));
    }
  }
  if (!result) {
    // 重试几次还是不行：放行（消息已经发出去了），留一条记录给管理员看
    run('UPDATE chat_group_messages SET review = 0 WHERE id = $id', { id });
    modLog(m.group_id, m.name, m.sender_id, 'message', 'error', { reason: error, content: m.content, images: images.length });
    return;
  }
  if (result.verdict === 'pass') {
    run('UPDATE chat_group_messages SET review = 0 WHERE id = $id AND review = 1', { id });
    return;
  }
  const removed = tx(() => {
    const now_ = get<{ deleted: number; review: number }>('SELECT deleted, review FROM chat_group_messages WHERE id = $id', { id });
    modLog(m.group_id, m.name, m.sender_id, 'message', 'block', { ...result, content: m.content, images: images.length });
    if (!now_ || now_.deleted || now_.review !== 1) return false;
    run(`UPDATE chat_group_messages SET deleted = 1, content = '', review = 2 WHERE id = $id`, { id });
    run('DELETE FROM chat_group_message_images WHERE message_id = $id', { id });
    if (m.sender_id) warnChatAuthor(m.sender_id, result.reason, m.content || (images.length ? '[图片]' : ''), `群聊「${m.name}」`);
    return true;
  });
  if (removed) await removeImages(files);
}

/** 启动时把上次没审完的消息接着审 */
export function resumeGroupReviews() {
  for (const { id } of all<{ id: number }>('SELECT id FROM chat_group_messages WHERE review = 1 ORDER BY id')) enqueueReview(id);
}

export async function groupRoutes(app: FastifyInstance) {
  /** 管理员：群聊审核记录（拦截的和出错的） */
  app.get('/admin/groups/moderation', async (req) => {
    if (me(req).role !== 'admin') throw new HttpError(403, '需要管理员权限');
    const q = req.query as { filter?: string; cursor?: string };
    const verdict = q.filter === 'error' ? 'error' : 'block';
    const cursor = /^\d+$/.test(q.cursor ?? '') ? Number(q.cursor) : null;
    const rows = all(
      `SELECT l.id AS l_id, l.group_id, l.group_name, l.sender_id, l.target, l.verdict, l.category, l.reason, l.content, l.images, l.created_at AS l_created_at, ${USER_COLS} FROM chat_group_mod_logs l LEFT JOIN users u ON u.id = l.sender_id
       WHERE l.verdict = $v AND ($cursor IS NULL OR l.id < $cursor) ORDER BY l.id DESC LIMIT 30`,
      { v: verdict, cursor },
    );
    return {
      items: rows.map((r) => ({
        id: r.l_id as number,
        groupId: r.group_id as number,
        groupName: r.group_name as string,
        target: r.target as string,
        verdict: r.verdict as string,
        category: r.category as string,
        reason: r.reason as string,
        content: r.content as string,
        images: r.images as number,
        sender: r.sender_id ? userPublic(r) : null,
        createdAt: r.l_created_at as number,
      })),
      nextCursor: rows.length >= 30 ? String(rows[rows.length - 1].l_id) : null,
    };
  });

  /** 我的群：最后一条消息和未读数，按最近活动排 */
  app.get('/groups', async (req) => {
    const user = me(req);
    const rows = all(
      `SELECT g.id, g.name, g.avatar, g.last_message_at, m.last_read_id,
         (SELECT COUNT(*) FROM chat_group_messages x
            WHERE x.group_id = g.id AND x.id > m.last_read_id AND (x.sender_id IS NULL OR x.sender_id <> $me)) AS unread,
         (SELECT COUNT(*) FROM chat_group_members c WHERE c.group_id = g.id) AS members,
         lm.id AS last_id, lm.kind AS last_kind, lm.content AS last_content, lm.deleted AS last_deleted, lm.review AS last_review,
         lm.created_at AS last_at, lu.display_name AS last_sender,
         EXISTS(SELECT 1 FROM chat_group_message_images i WHERE i.message_id = lm.id) AS last_images,
         EXISTS(SELECT 1 FROM blocks b WHERE b.blocker_id = $me AND b.blocked_id = lm.sender_id) AS last_blocked
       FROM chat_group_members m
       JOIN chat_groups g ON g.id = m.group_id
       LEFT JOIN chat_group_messages lm ON lm.id = (SELECT MAX(id) FROM chat_group_messages WHERE group_id = g.id)
       LEFT JOIN users lu ON lu.id = lm.sender_id
       WHERE m.user_id = $me
       ORDER BY g.last_message_at DESC`,
      { me: user.id },
    );
    return rows.map((r) => ({
      id: r.id as number,
      name: r.name as string,
      avatar: (r.avatar as string | null) ?? null,
      members: r.members as number,
      unread: r.unread as number,
      last: r.last_id
        ? {
            id: r.last_id as number,
            kind: r.last_kind as string,
            senderName: (r.last_sender as string | null) ?? '',
            content: r.last_deleted ? '' : r.last_blocked ? '' : (r.last_content as string),
            deleted: !!r.last_deleted,
            moderated: r.last_review === 2,
            blocked: !!r.last_blocked,
            images: !!r.last_images,
            createdAt: r.last_at as number,
          }
        : null,
      lastActivityAt: r.last_message_at as number,
    }));
  });

  /** 建群：建的人是群主；密码可选 */
  app.post('/groups', { config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } }, async (req) => {
    const user = me(req);
    const body = parse(z.object({ name: nameSchema, about: aboutSchema.default(''), password: passwordSchema.nullish() }), req.body);
    const owned = get<{ n: number }>('SELECT COUNT(*) AS n FROM chat_groups WHERE owner_id = $u', { u: user.id })!.n;
    if (owned >= MAX_OWNED) throw new HttpError(400, `每人最多建 ${MAX_OWNED} 个群`);
    await screenProfile(user.id, { id: 0, name: body.name }, { name: body.name, about: body.about });
    const hash = body.password ? await hashPassword(body.password) : null;
    const id = tx(() => {
      const t = now();
      // 群号随机 7 位数，不能挨个猜（没设密码的群知道群号就能进）
      let gid = 0;
      do gid = randomInt(1_000_000, 10_000_000);
      while (get('SELECT 1 FROM chat_groups WHERE id = $id', { id: gid }));
      run(
        `INSERT INTO chat_groups (id, name, about, owner_id, password_hash, created_at, last_message_at) VALUES ($id, $n, $a, $o, $p, $t, $t)`,
        { id: gid, n: body.name, a: body.about, o: user.id, p: hash, t },
      );
      run('INSERT INTO chat_group_members (group_id, user_id, joined_at) VALUES ($g, $u, $t)', { g: gid, u: user.id, t });
      const mid = systemMessage(gid, user.id, `${nameOf(user.id)} 创建了群聊「${body.name}」`);
      run('UPDATE chat_group_members SET last_read_id = $id WHERE group_id = $g AND user_id = $u', { id: mid, g: gid, u: user.id });
      return gid;
    });
    return groupInfo(groupOr404(id), user.id);
  });

  /** 用群号查群：群名、人数、要不要密码（不给看成员和消息） */
  app.get('/groups/:id/preview', async (req) => {
    const user = me(req);
    const g = groupOr404(Number((req.params as { id: string }).id));
    const banned = !!get('SELECT 1 FROM chat_group_bans WHERE group_id = $g AND user_id = $u', { g: g.id, u: user.id });
    return { id: g.id, name: g.name, about: g.about, avatar: g.avatar, hasPassword: !!g.password_hash, memberCount: memberCount(g.id), joined: isMember(g.id, user.id), banned };
  });

  app.post('/groups/:id/join', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const g = groupOr404(Number((req.params as { id: string }).id));
    const { password } = parse(z.object({ password: z.string().max(64).default('') }), req.body ?? {});
    if (isMember(g.id, user.id)) return { ok: true };
    if (get('SELECT 1 FROM chat_group_bans WHERE group_id = $g AND user_id = $u', { g: g.id, u: user.id })) {
      throw new HttpError(403, '你被群主移出了这个群，不能再加入');
    }
    if (g.password_hash) {
      if (tooManyAttempts(user.id, g.id)) throw new HttpError(429, '密码输错太多次了，过一会儿再试');
      if (!password || !(await verifyPassword(password, g.password_hash))) {
        recordFailure(user.id, g.id);
        throw new HttpError(403, '密码不对');
      }
    }
    tx(() => {
      if (!isMember(g.id, user.id)) addMember(g.id, user.id, nameOf(user.id));
    });
    return { ok: true };
  });

  /** 群资料（成员才能看） */
  app.get('/groups/:id', async (req) => {
    const user = me(req);
    return groupInfo(memberGroup(Number((req.params as { id: string }).id), user.id), user.id);
  });

  /** 群主改群名、简介、头像、密码（avatar / password 传 null 是去掉；不传不改） */
  app.patch('/groups/:id', async (req) => {
    const user = me(req);
    const g = ownerGroup(Number((req.params as { id: string }).id), user.id);
    const body = parse(
      z.object({
        name: nameSchema.optional(),
        about: aboutSchema.optional(),
        avatar: z.string().regex(siteUploadUrl, '图片地址无效').nullable().optional(),
        password: passwordSchema.nullable().optional(),
      }),
      req.body,
    );
    const name = body.name !== undefined && body.name !== g.name ? body.name : undefined;
    const about = body.about !== undefined && body.about !== g.about ? body.about : undefined;
    const avatar = body.avatar !== undefined && body.avatar !== g.avatar ? body.avatar : undefined;
    await screenProfile(user.id, g, { name, about, avatar });
    const hash = body.password ? await hashPassword(body.password) : body.password;
    tx(() => {
      if (name !== undefined) {
        run('UPDATE chat_groups SET name = $n WHERE id = $g', { n: name, g: g.id });
        systemMessage(g.id, user.id, `${nameOf(user.id)} 把群名改成了「${name}」`);
      }
      if (about !== undefined) run('UPDATE chat_groups SET about = $a WHERE id = $g', { a: about, g: g.id });
      if (avatar !== undefined) {
        if (avatar) consumeDraftUploads([avatar], user.id);
        run('UPDATE chat_groups SET avatar = $a WHERE id = $g', { a: avatar, g: g.id });
        systemMessage(g.id, user.id, avatar ? `${nameOf(user.id)} 更换了群头像` : `${nameOf(user.id)} 去掉了群头像`);
      }
      if (hash !== undefined) {
        run('UPDATE chat_groups SET password_hash = $p WHERE id = $g', { p: hash, g: g.id });
        systemMessage(g.id, user.id, hash ? `${nameOf(user.id)} 设置了入群密码` : `${nameOf(user.id)} 取消了入群密码`);
      }
    });
    return groupInfo(groupOr404(g.id), user.id);
  });

  /** 解散群：消息和成员一起删掉 */
  app.delete('/groups/:id', async (req) => {
    const user = me(req);
    const g = ownerGroup(Number((req.params as { id: string }).id), user.id);
    const files = filesOfMessages('m.group_id = $g', { g: g.id });
    run('DELETE FROM chat_groups WHERE id = $g', { g: g.id });
    await removeImages(files);
    return { ok: true };
  });

  app.get('/groups/:id/members', async (req) => {
    const user = me(req);
    const g = memberGroup(Number((req.params as { id: string }).id), user.id);
    const rows = all(
      `SELECT ${USER_COLS}, m.joined_at, u.last_seen_at FROM chat_group_members m JOIN users u ON u.id = m.user_id
       WHERE m.group_id = $g ORDER BY (u.id = $owner) DESC, m.joined_at`,
      { g: g.id, owner: g.owner_id },
    );
    return rows.map((r) => ({ ...userPublic(r), owner: r.id === g.owner_id, joinedAt: r.joined_at as number, lastSeenAt: (r.last_seen_at as number | null) ?? null }));
  });

  /** 退群（自己）或移出成员（群主，移出后不能再用群号加回来） */
  app.delete('/groups/:id/members/:userId', async (req) => {
    const user = me(req);
    const params = req.params as { id: string; userId: string };
    const g = memberGroup(Number(params.id), user.id);
    const target = Number(params.userId);
    if (target === user.id) {
      tx(() => {
        systemMessage(g.id, user.id, `${nameOf(user.id)} 退出了群聊`);
        run('INSERT OR IGNORE INTO chat_group_left (group_id, user_id, created_at) VALUES ($g, $u, $t)', { g: g.id, u: user.id, t: now() });
        removeMember(g.id, user.id);
      });
      return { ok: true };
    }
    if (g.owner_id !== user.id) throw new HttpError(403, '只有群主可以移出成员');
    const t = get<{ display_name: string }>(
      'SELECT u.display_name FROM chat_group_members m JOIN users u ON u.id = m.user_id WHERE m.group_id = $g AND m.user_id = $u',
      { g: g.id, u: target },
    );
    if (!t) throw new HttpError(404, '这位同学不在群里');
    tx(() => {
      removeMember(g.id, target);
      run('INSERT OR IGNORE INTO chat_group_bans (group_id, user_id, created_at) VALUES ($g, $u, $t)', { g: g.id, u: target, t: now() });
      systemMessage(g.id, user.id, `${t.display_name} 被移出了群聊`);
    });
    return { ok: true };
  });

  /**
   * 消息：不带参数最近 50 条；before=<id> 更早的 50 条；after=<id> 之后的新消息（轮询）。都按 id 正序返回。
   * 带 after 的轮询顺便返回群资料，前端拿来更新群名、人数（被移出时这里会 404）
   */
  app.get('/groups/:id/messages', async (req) => {
    const user = me(req);
    const g = memberGroup(Number((req.params as { id: string }).id), user.id);
    const q = req.query as { before?: string; after?: string };
    const after = Number(q.after);
    const before = Number(q.before);
    let rows: Row[];
    if (q.after !== undefined && Number.isSafeInteger(after)) {
      rows = all(`${MESSAGE_SELECT} WHERE m.group_id = $g AND m.id > $after ORDER BY m.id LIMIT 200`, { me: user.id, g: g.id, after });
    } else {
      rows = all(
        `SELECT * FROM (${MESSAGE_SELECT} WHERE m.group_id = $g AND ($before IS NULL OR m.id < $before) ORDER BY m.id DESC LIMIT $limit) ORDER BY m_id`,
        { me: user.id, g: g.id, before: Number.isSafeInteger(before) && q.before !== undefined ? before : null, limit: PAGE },
      );
    }
    return {
      group: groupInfo(g, user.id),
      messages: (() => {
        const images = imagesFor(rows.map((r) => r.m_id as number));
        return rows.map((r) => message(r, user.id, images));
      })(),
      hasMore: q.after === undefined && rows.length >= PAGE,
      // 轮询时顺便告诉前端：别人撤回的、审核撤掉的
      removed: q.after !== undefined && Number.isSafeInteger(after)
        ? all<{ id: number; review: number }>(
            'SELECT id, review FROM chat_group_messages WHERE group_id = $g AND deleted = 1 AND id <= $after ORDER BY id DESC LIMIT 100',
            { g: g.id, after },
          ).map((r) => ({ id: r.id, moderated: r.review === 2 }))
        : [],
    };
  });

  app.post('/groups/:id/messages', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const g = memberGroup(Number((req.params as { id: string }).id), user.id);
    let content: string;
    const filenames: string[] = [];
    if (req.isMultipart()) {
      const form = await readImageMessage(req);
      content = form.content;
      if (form.images.length > MAX_IMAGES) throw new HttpError(400, `一条消息最多 ${MAX_IMAGES} 张图片`);
      try {
        await fs.mkdir(groupUploads, { recursive: true, mode: 0o700 });
        for (const { buffer, ext } of form.images) {
          const filename = `${randomBytes(12).toString('base64url')}.${ext}`;
          const handle = await fs.open(path.join(groupUploads, filename), 'wx', 0o600);
          filenames.push(filename);
          try {
            await handle.writeFile(buffer);
          } finally {
            await handle.close();
          }
        }
      } catch (err) {
        await removeImages(filenames);
        throw err;
      }
    } else {
      content = parse(z.object({ content: z.string().trim().min(1, '消息不能为空').max(MAX_LEN, `一条消息最多 ${MAX_LEN} 字`) }), req.body).content;
    }
    const emojis = plainEmojiFiles(content);
    let id: number;
    try {
      assertEmojis(emojis);
      id = tx(() => {
        // 传图片这段时间里可能被移出了
        if (!isMember(g.id, user.id)) throw new HttpError(404, '你不在这个群里');
        markEmojisSent(emojis);
        const t = now();
        const mid = Number(run(
          `INSERT INTO chat_group_messages (group_id, sender_id, kind, content, review, created_at) VALUES ($g, $u, 'text', $c, $r, $t)`,
          { g: g.id, u: user.id, c: content, r: reviewOn() ? 1 : 0, t },
        ).lastId);
        filenames.forEach((filename, position) =>
          run('INSERT INTO chat_group_message_images (message_id, position, filename) VALUES ($id, $p, $f)', { id: mid, p: position, f: filename }),
        );
        run('UPDATE chat_groups SET last_message_at = $t WHERE id = $g', { g: g.id, t });
        run('UPDATE chat_group_members SET last_read_id = MAX(last_read_id, $id) WHERE group_id = $g AND user_id = $u', { id: mid, g: g.id, u: user.id });
        return mid;
      });
    } catch (err) {
      await removeImages(filenames);
      throw err;
    }
    const row = get(`${MESSAGE_SELECT} WHERE m.id = $id`, { me: user.id, id })!;
    if (row.review === 1) enqueueReview(id);
    return message(row, user.id, imagesFor([id]));
  });

  /** 群聊图片：只有现在还在群里的人能看 */
  app.get<{ Params: { id: string; position: string } }>('/groups/messages/:id/images/:position', {
    onRequest: async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (!req.user) throw imageMissing();
    },
  }, async (req, reply) => {
    const user = me(req);
    if (!/^[1-9]\d*$/.test(req.params.id) || !/^\d$/.test(req.params.position)) throw imageMissing();
    const visible = () =>
      get<{ filename: string }>(
        `SELECT i.filename FROM chat_group_message_images i
         JOIN chat_group_messages m ON m.id = i.message_id
         JOIN chat_group_members gm ON gm.group_id = m.group_id AND gm.user_id = $u
         WHERE i.message_id = $id AND i.position = $p AND m.deleted = 0`,
        { id: Number(req.params.id), p: Number(req.params.position), u: user.id },
      );
    const image = visible();
    const ext = image && imageExt(image.filename);
    if (!image || !ext) throw imageMissing();
    const buffer = await fs.readFile(path.join(groupUploads, image.filename)).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') throw imageMissing();
      throw err;
    });
    if (!hasImageSignature(buffer, ext) || visible()?.filename !== image.filename) throw imageMissing();
    reply.header('X-Content-Type-Options', 'nosniff');
    return reply.type(imageTypes[ext]).send(buffer);
  });

  /** 拉人：成员把同学直接拉进群 */
  app.post('/groups/:id/members', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const g = memberGroup(Number((req.params as { id: string }).id), user.id);
    const { userIds } = parse(z.object({ userIds: z.array(z.number().int().positive()).min(1, '请选择要拉的人').max(MAX_PULL, `一次最多拉 ${MAX_PULL} 人`) }), req.body);
    const owner = g.owner_id === user.id;
    const added: string[] = [];
    const skipped: string[] = [];
    tx(() => {
      for (const uid of [...new Set(userIds)]) {
        const u = get<{ display_name: string }>('SELECT display_name FROM users WHERE id = $u', { u: uid });
        if (!u || isMember(g.id, uid)) continue;
        const b = blockState(user.id, uid);
        const banned = !!get('SELECT 1 FROM chat_group_bans WHERE group_id = $g AND user_id = $u', { g: g.id, u: uid });
        const left = !!get('SELECT 1 FROM chat_group_left WHERE group_id = $g AND user_id = $u', { g: g.id, u: uid });
        if (b.iBlocked || b.blockedMe || (banned && !owner) || left) {
          skipped.push(u.display_name);
          continue;
        }
        if (memberCount(g.id) >= MAX_MEMBERS) throw new HttpError(400, `群已满（最多 ${MAX_MEMBERS} 人）`);
        const joined = get<{ n: number }>('SELECT COUNT(*) AS n FROM chat_group_members WHERE user_id = $u', { u: uid })!.n;
        if (joined >= MAX_JOINED) {
          skipped.push(u.display_name);
          continue;
        }
        // 群主把移出的人拉回来，顺便解除禁止
        run('DELETE FROM chat_group_bans WHERE group_id = $g AND user_id = $u', { g: g.id, u: uid });
        run('INSERT INTO chat_group_members (group_id, user_id, joined_at) VALUES ($g, $u, $t)', { g: g.id, u: uid, t: now() });
        added.push(u.display_name);
      }
      if (added.length) {
        const mid = systemMessage(g.id, user.id, `${nameOf(user.id)} 把 ${added.join('、')} 拉进了群聊`);
        // 被拉进来的人从这条开始算未读
        run(
          `UPDATE chat_group_members SET last_read_id = $id WHERE group_id = $g AND last_read_id = 0 AND user_id IN (SELECT value FROM json_each($ids))`,
          { id: mid, g: g.id, ids: JSON.stringify(userIds) },
        );
      }
    });
    return { added, skipped };
  });

  /** 撤回自己 24 小时内的消息；群主可以删任何人的消息 */
  app.delete('/groups/:id/messages/:mid', async (req) => {
    const user = me(req);
    const params = req.params as { id: string; mid: string };
    const g = memberGroup(Number(params.id), user.id);
    const m = get<{ sender_id: number | null; kind: string; created_at: number }>(
      'SELECT sender_id, kind, created_at FROM chat_group_messages WHERE id = $id AND group_id = $g AND deleted = 0',
      { id: Number(params.mid), g: g.id },
    );
    if (!m || m.kind !== 'text') throw new HttpError(404, '消息不存在');
    const mine = m.sender_id === user.id;
    if (!(mine && now() - m.created_at < RECALL_MS) && g.owner_id !== user.id) {
      throw new HttpError(403, mine ? '只能撤回 24 小时内的消息' : '只能撤回自己的消息');
    }
    const files = filesOfMessages('m.id = $id', { id: Number(params.mid) });
    tx(() => {
      run(`UPDATE chat_group_messages SET deleted = 1, content = '' WHERE id = $id`, { id: Number(params.mid) });
      run('DELETE FROM chat_group_message_images WHERE message_id = $id', { id: Number(params.mid) });
    });
    await removeImages(files);
    return { ok: true };
  });

  /** 读到哪一条 */
  app.post('/groups/:id/read', async (req) => {
    const user = me(req);
    const g = memberGroup(Number((req.params as { id: string }).id), user.id);
    const { upTo } = parse(z.object({ upTo: z.number().int().nonnegative() }), req.body);
    run('UPDATE chat_group_members SET last_read_id = MAX(last_read_id, MIN($id, (SELECT COALESCE(MAX(id), 0) FROM chat_group_messages WHERE group_id = $g))) WHERE group_id = $g AND user_id = $u', {
      id: upTo, g: g.id, u: user.id,
    });
    return { ok: true };
  });
}

/** 群聊未读总数（私信角标里一起算） */
export function groupUnreadCount(userId: number) {
  return get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM chat_group_members m JOIN chat_group_messages x ON x.group_id = m.group_id
     WHERE m.user_id = $u AND x.id > m.last_read_id AND (x.sender_id IS NULL OR x.sender_id <> $u)`,
    { u: userId },
  )!.n;
}
