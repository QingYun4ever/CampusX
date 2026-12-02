/**
 * 吧的频道（db.ts 里 board_channels 那段有说明）。
 *
 * 每个吧默认有一个「帖子」区（posts.channel_id 为 NULL），吧主、吧务可以再建：
 *   论坛频道 forum：一串帖子，和默认帖子区一样发帖、回复
 *   文字频道 text：实时聊天，不送审核，靠吧务删除和举报
 * 私密频道只有吧主、吧务、站点管理员和被加进来的人能看到；私密吧、私密频道里的东西都不进首页。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { SessionUser } from '../auth.ts';
import { all, get, now, run, tx, type Row } from '../db.ts';
import { plainEmojiFiles } from '../emoji-tokens.ts';
import { assertEmojis, markEmojisSent } from '../moderation.ts';
import { boardRole, canViewBoard, canViewChannel, HIDDEN_CHANNELS } from '../serialize.ts';
import { consumeDraftUploads, siteUploadUrl } from '../site-uploads.ts';
import { HttpError, me, parse } from '../util.ts';
import { removePost } from './posts.ts';
import { USER_COLS, userPublic } from './users-common.ts';

export const MAX_CHANNELS = 20;
const MAX_LEN = 2000;
const MAX_IMAGES = 4;
const PAGE = 50;
/** 自己发的消息多久之内可以撤回（吧主、吧务删别人的不限时） */
const RECALL_MS = 24 * 3_600_000;

export type ChannelKind = 'forum' | 'text';

const fields = {
  name: z.string().trim().min(1, '请填写频道名').max(20, '频道名最多 20 字')
    .refine((s) => !/[\n\r]/.test(s), '频道名不能换行'),
  kind: z.enum(['forum', 'text']),
  topic: z.string().trim().max(100, '频道说明最多 100 字'),
  private: z.boolean(),
  locked: z.boolean(),
};
const createSchema = z.object({
  name: fields.name,
  kind: fields.kind.default('forum'),
  topic: fields.topic.default(''),
  private: fields.private.default(false),
  locked: fields.locked.default(false),
});
const patchSchema = z.object({ name: fields.name, topic: fields.topic, private: fields.private, locked: fields.locked }).partial();

type ChannelRow = { id: number; board_id: number; kind: ChannelKind; name: string; topic: string; private: number; locked: number; position: number };

function boardBySlug(slug: string, user: SessionUser) {
  const b = get<{ id: number; slug: string; owner_id: number | null; visibility: string }>(
    'SELECT id, slug, owner_id, visibility FROM boards WHERE slug = $s', { s: slug },
  );
  if (!b || !canViewBoard(b.id, user)) throw new HttpError(404, '吧不存在');
  return b;
}
function requireManager(boardId: number, user: SessionUser) {
  if (!boardRole(boardId, user)) throw new HttpError(403, '只有吧主和吧务可以管理频道');
}
function channelOf(boardId: number, id: number) {
  const c = get<ChannelRow>('SELECT * FROM board_channels WHERE id = $id AND board_id = $b', { id, b: boardId });
  if (!c) throw new HttpError(404, '频道不存在');
  return c;
}
/** 按 id 找频道，看不到时和不存在一样 */
function visibleChannel(id: number, user: SessionUser) {
  const c = get<ChannelRow>('SELECT * FROM board_channels WHERE id = $id', { id });
  if (!c || !canViewChannel(c.id, user)) throw new HttpError(404, '频道不存在');
  return c;
}

/** 我能看到的频道（吧详情、频道列表用）。文字频道带未读标记 */
export function boardChannels(boardId: number, user: SessionUser) {
  const rows = all(
    `SELECT c.id, c.kind, c.name, c.topic, c.private, c.locked, c.position, c.last_message_at,
       (SELECT COUNT(*) FROM board_channel_members m WHERE m.channel_id = c.id) AS member_count,
       (c.kind = 'text' AND EXISTS (SELECT 1 FROM board_members bm WHERE bm.board_id = c.board_id AND bm.user_id = $me)
         AND COALESCE((SELECT MAX(id) FROM board_channel_messages x WHERE x.channel_id = c.id AND x.deleted = 0
                         AND (x.sender_id IS NULL OR x.sender_id <> $me)), 0)
             > COALESCE((SELECT r.last_read_id FROM board_channel_reads r WHERE r.channel_id = c.id AND r.user_id = $me), 0)) AS unread
     FROM board_channels c
     WHERE c.board_id = $b AND c.id NOT IN ${HIDDEN_CHANNELS}
     ORDER BY c.position, c.id`,
    { b: boardId, me: user.id },
  );
  return rows.map((r) => ({
    id: r.id as number,
    kind: r.kind as ChannelKind,
    name: r.name as string,
    topic: r.topic as string,
    private: !!r.private,
    locked: !!r.locked,
    memberCount: r.member_count as number,
    lastMessageAt: (r.last_message_at as number | null) ?? null,
    unread: !!r.unread,
  }));
}

/** 可以在文字频道发言：加入了这个吧，或者是吧主、吧务、私密频道成员；锁住的频道只有吧主、吧务 */
function assertCanSpeak(c: ChannelRow, user: SessionUser) {
  const role = boardRole(c.board_id, user);
  if (c.locked && !role) throw new HttpError(403, '这个频道只有吧主和吧务能发言');
  if (role) return;
  if (c.private && get('SELECT 1 FROM board_channel_members WHERE channel_id = $c AND user_id = $u', { c: c.id, u: user.id })) return;
  if (!get('SELECT 1 FROM board_members WHERE board_id = $b AND user_id = $u', { b: c.board_id, u: user.id })) {
    throw new HttpError(403, '先加入这个吧才能在频道里发言');
  }
}

const MESSAGE_SELECT = `
  SELECT m.id AS m_id, m.channel_id, m.sender_id, m.content, m.images, m.reply_to, m.deleted, m.deleted_by, m.created_at AS m_created_at,
    ${USER_COLS},
    EXISTS(SELECT 1 FROM blocks b WHERE b.blocker_id = $me AND b.blocked_id = m.sender_id) AS blocked,
    rm.id AS reply_id, rm.content AS reply_content, rm.deleted AS reply_deleted, rm.images AS reply_images, ru.display_name AS reply_name,
    EXISTS(SELECT 1 FROM blocks rb WHERE rb.blocker_id = $me AND rb.blocked_id = rm.sender_id) AS reply_blocked
  FROM board_channel_messages m
  LEFT JOIN users u ON u.id = m.sender_id
  LEFT JOIN board_channel_messages rm ON rm.id = m.reply_to AND rm.channel_id = m.channel_id
  LEFT JOIN users ru ON ru.id = rm.sender_id`;

function messageDTO(r: Row, meId: number, manager: boolean) {
  const deleted = !!r.deleted;
  const mine = r.sender_id === meId;
  const blocked = !!r.blocked && !mine;
  const hide = deleted || blocked;
  let reply: { id: number; name: string; content: string } | null = null;
  if (r.reply_id) {
    const images = JSON.parse((r.reply_images as string | null) ?? '[]') as string[];
    reply = {
      id: r.reply_to as number,
      name: (r.reply_name as string | null) ?? '已注销',
      content: r.reply_deleted ? '消息已删除' : r.reply_blocked ? '已拉黑的人的消息' : ((r.reply_content as string | null) || (images.length ? '[图片]' : '')).slice(0, 80),
    };
  }
  return {
    id: r.m_id as number,
    sender: r.sender_id ? userPublic(r) : null,
    content: hide ? '' : (r.content as string),
    images: hide ? [] : (JSON.parse(r.images as string) as string[]),
    reply: hide ? null : reply,
    deleted,
    /** 被吧主、吧务删的（不是自己撤回的） */
    removed: deleted && r.deleted_by != null && r.deleted_by !== r.sender_id,
    blocked,
    mine,
    canDelete: !deleted && (manager || (mine && now() - (r.m_created_at as number) < RECALL_MS)),
    createdAt: r.m_created_at as number,
  };
}

export async function channelRoutes(app: FastifyInstance) {
  app.get('/boards/:slug/channels', async (req) => {
    const user = me(req);
    const b = boardBySlug((req.params as { slug: string }).slug, user);
    return boardChannels(b.id, user);
  });

  app.post('/boards/:slug/channels', { config: { rateLimit: { max: 20, timeWindow: '10 minutes' } } }, async (req) => {
    const user = me(req);
    const b = boardBySlug((req.params as { slug: string }).slug, user);
    requireManager(b.id, user);
    const body = parse(createSchema, req.body);
    const id = tx(() => {
      const n = get<{ n: number; p: number }>('SELECT COUNT(*) AS n, COALESCE(MAX(position), 0) AS p FROM board_channels WHERE board_id = $b', { b: b.id })!;
      if (n.n >= MAX_CHANNELS) throw new HttpError(400, `一个吧最多 ${MAX_CHANNELS} 个频道`);
      return Number(run(
        `INSERT INTO board_channels (board_id, kind, name, topic, private, locked, position, created_by, created_at)
         VALUES ($b, $kind, $name, $topic, $private, $locked, $pos, $u, $t)`,
        { b: b.id, kind: body.kind, name: body.name, topic: body.topic, private: body.private ? 1 : 0, locked: body.locked ? 1 : 0, pos: n.p + 1, u: user.id, t: now() },
      ).lastId);
    });
    return boardChannels(b.id, user).find((c) => c.id === id);
  });

  app.patch('/boards/:slug/channels/:id', async (req) => {
    const user = me(req);
    const params = req.params as { slug: string; id: string };
    const b = boardBySlug(params.slug, user);
    requireManager(b.id, user);
    const c = channelOf(b.id, Number(params.id));
    const body = parse(patchSchema, req.body);
    run(
      `UPDATE board_channels SET name = COALESCE($name, name), topic = COALESCE($topic, topic),
         private = COALESCE($private, private), locked = COALESCE($locked, locked) WHERE id = $id`,
      {
        id: c.id,
        name: body.name ?? null,
        topic: body.topic ?? null,
        private: body.private === undefined ? null : body.private ? 1 : 0,
        locked: body.locked === undefined ? null : body.locked ? 1 : 0,
      },
    );
    return boardChannels(b.id, user).find((x) => x.id === c.id) ?? null;
  });

  /** 排序：传这个吧全部频道的 id，按新顺序 */
  app.put('/boards/:slug/channels/order', async (req) => {
    const user = me(req);
    const b = boardBySlug((req.params as { slug: string }).slug, user);
    requireManager(b.id, user);
    const { ids } = parse(z.object({ ids: z.array(z.number().int().positive()).max(MAX_CHANNELS) }), req.body);
    tx(() => {
      const existing = all<{ id: number }>('SELECT id FROM board_channels WHERE board_id = $b', { b: b.id }).map((r) => r.id);
      if (ids.length !== existing.length || new Set(ids).size !== ids.length || ids.some((id) => !existing.includes(id))) {
        throw new HttpError(409, '频道列表变了，刷新一下再排');
      }
      ids.forEach((id, i) => run('UPDATE board_channels SET position = $p WHERE id = $id', { p: i + 1, id }));
    });
    return boardChannels(b.id, user);
  });

  /**
   * 删频道（吧主或站点管理员）。文字频道的消息一起删掉；
   * 公开的论坛频道，帖子回到默认的帖子区；私密的论坛频道，帖子一起删掉（不能让私密内容变公开）。
   */
  app.delete('/boards/:slug/channels/:id', async (req) => {
    const user = me(req);
    const params = req.params as { slug: string; id: string };
    const b = boardBySlug(params.slug, user);
    if (user.role !== 'admin' && boardRole(b.id, user) !== 'owner') throw new HttpError(403, '只有吧主可以删除频道');
    const c = channelOf(b.id, Number(params.id));
    let removed = 0;
    tx(() => {
      if (c.kind === 'forum') {
        if (c.private) {
          // 先删回复再删主帖，楼层数才对得上
          for (const { id } of all<{ id: number }>('SELECT id FROM posts WHERE channel_id = $c ORDER BY parent_id IS NULL, id DESC', { c: c.id })) {
            if (removePost(id, false)) removed++;
          }
          // 都已经删成空壳了，不再挂着一个不存在的频道
          run('UPDATE posts SET channel_id = NULL, home = 0 WHERE channel_id = $c', { c: c.id });
        } else {
          run('UPDATE posts SET channel_id = NULL WHERE channel_id = $c', { c: c.id });
        }
      }
      run('DELETE FROM board_channels WHERE id = $id', { id: c.id });
    });
    return { ok: true, removedPosts: removed, channels: boardChannels(b.id, user) };
  });

  /* ---------- 私密频道的成员 ---------- */
  app.get('/boards/:slug/channels/:id/members', async (req) => {
    const user = me(req);
    const params = req.params as { slug: string; id: string };
    const b = boardBySlug(params.slug, user);
    requireManager(b.id, user);
    const c = channelOf(b.id, Number(params.id));
    return all(
      `SELECT ${USER_COLS} FROM board_channel_members m JOIN users u ON u.id = m.user_id WHERE m.channel_id = $c ORDER BY m.created_at`,
      { c: c.id },
    ).map(userPublic);
  });

  app.post('/boards/:slug/channels/:id/members', async (req) => {
    const user = me(req);
    const params = req.params as { slug: string; id: string };
    const b = boardBySlug(params.slug, user);
    requireManager(b.id, user);
    const c = channelOf(b.id, Number(params.id));
    const { usernames } = parse(z.object({ usernames: z.array(z.string().trim().min(1)).min(1, '请填写用户名').max(100) }), req.body);
    const missing: string[] = [];
    let added = 0;
    tx(() => {
      for (const name of usernames) {
        const u = get<{ id: number }>('SELECT id FROM users WHERE username = $n', { n: name.replace(/^@/, '') });
        if (!u) {
          missing.push(name);
          continue;
        }
        added += run(
          'INSERT OR IGNORE INTO board_channel_members (channel_id, user_id, added_by, created_at) VALUES ($c, $u, $by, $t)',
          { c: c.id, u: u.id, by: user.id, t: now() },
        ).changes as number;
      }
    });
    if (!added && missing.length) throw new HttpError(404, `没有这个用户：${missing.join('、')}`);
    return { added, missing };
  });

  app.delete('/boards/:slug/channels/:id/members/:username', async (req) => {
    const user = me(req);
    const params = req.params as { slug: string; id: string; username: string };
    const b = boardBySlug(params.slug, user);
    requireManager(b.id, user);
    const c = channelOf(b.id, Number(params.id));
    run(
      'DELETE FROM board_channel_members WHERE channel_id = $c AND user_id = (SELECT id FROM users WHERE username = $n)',
      { c: c.id, n: params.username },
    );
    return { ok: true };
  });

  /* ---------- 文字频道的消息 ---------- */

  /** 不带游标：最新的一页；before：往上翻；after：轮询新消息。都按时间正序返回 */
  app.get('/channels/:id/messages', async (req) => {
    const user = me(req);
    const c = visibleChannel(Number((req.params as { id: string }).id), user);
    if (c.kind !== 'text') throw new HttpError(400, '这不是文字频道');
    const q = req.query as { before?: string; after?: string };
    const before = Number(q.before) || null;
    const after = Number(q.after) || null;
    const manager = !!boardRole(c.board_id, user);
    const rows = after
      ? all(`${MESSAGE_SELECT} WHERE m.channel_id = $c AND m.id > $after ORDER BY m.id LIMIT 200`, { me: user.id, c: c.id, after })
      : all(
          `${MESSAGE_SELECT} WHERE m.channel_id = $c AND ($before IS NULL OR m.id < $before) ORDER BY m.id DESC LIMIT $limit`,
          { me: user.id, c: c.id, before, limit: PAGE },
        ).reverse();
    // 轮询时也把这段时间里被删掉的消息告诉前端
    const deletedIds = after
      ? all<{ id: number }>(
          'SELECT id FROM board_channel_messages WHERE channel_id = $c AND deleted = 1 AND id <= $after ORDER BY id DESC LIMIT 100',
          { c: c.id, after },
        ).map((r) => r.id)
      : [];
    return {
      items: rows.map((r) => messageDTO(r, user.id, manager)),
      hasMore: !after && rows.length >= PAGE,
      deletedIds,
      canSpeak: (() => {
        try {
          assertCanSpeak(c, user);
          return true;
        } catch {
          return false;
        }
      })(),
    };
  });

  app.post('/channels/:id/messages', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const c = visibleChannel(Number((req.params as { id: string }).id), user);
    if (c.kind !== 'text') throw new HttpError(400, '论坛频道请发帖');
    assertCanSpeak(c, user);
    const body = parse(
      z.object({
        content: z.string().trim().max(MAX_LEN, `一条消息最多 ${MAX_LEN} 字`).default(''),
        images: z.array(z.string().regex(siteUploadUrl, '图片地址无效')).max(MAX_IMAGES, `一条消息最多 ${MAX_IMAGES} 张图片`).default([]),
        replyTo: z.number().int().positive().nullish(),
      }),
      req.body,
    );
    if (!body.content && !body.images.length) throw new HttpError(400, '消息不能为空');
    const emojis = plainEmojiFiles(body.content);
    assertEmojis(emojis);
    const id = tx(() => {
      if (body.replyTo && !get('SELECT 1 FROM board_channel_messages WHERE id = $r AND channel_id = $c', { r: body.replyTo, c: c.id })) {
        throw new HttpError(404, '要回复的消息不存在');
      }
      consumeDraftUploads(body.images, user.id);
      markEmojisSent(emojis);
      const t = now();
      const mid = Number(run(
        `INSERT INTO board_channel_messages (channel_id, sender_id, content, images, reply_to, created_at)
         VALUES ($c, $u, $content, $images, $reply, $t)`,
        { c: c.id, u: user.id, content: body.content, images: JSON.stringify(body.images), reply: body.replyTo ?? null, t },
      ).lastId);
      for (const url of new Set(body.images)) run('INSERT INTO board_channel_message_images (message_id, url) VALUES ($m, $url)', { m: mid, url });
      run('UPDATE board_channels SET last_message_at = $t WHERE id = $c', { c: c.id, t });
      run(
        `INSERT INTO board_channel_reads (channel_id, user_id, last_read_id) VALUES ($c, $u, $m)
         ON CONFLICT (channel_id, user_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
        { c: c.id, u: user.id, m: mid },
      );
      return mid;
    });
    const row = get(`${MESSAGE_SELECT} WHERE m.id = $id`, { me: user.id, id })!;
    return messageDTO(row, user.id, !!boardRole(c.board_id, user));
  });

  /** 撤回自己 24 小时内的消息；吧主、吧务、站点管理员可以删任何一条 */
  app.delete('/channels/:id/messages/:mid', async (req) => {
    const user = me(req);
    const params = req.params as { id: string; mid: string };
    const c = visibleChannel(Number(params.id), user);
    const m = get<{ id: number; sender_id: number | null; created_at: number; deleted: number }>(
      'SELECT id, sender_id, created_at, deleted FROM board_channel_messages WHERE id = $m AND channel_id = $c',
      { m: Number(params.mid), c: c.id },
    );
    if (!m || m.deleted) throw new HttpError(404, '消息不存在');
    const manager = !!boardRole(c.board_id, user);
    if (!manager) {
      if (m.sender_id !== user.id) throw new HttpError(403, '只能撤回自己的消息');
      if (now() - m.created_at > RECALL_MS) throw new HttpError(403, '超过 24 小时的消息不能撤回了');
    }
    tx(() => {
      run(`UPDATE board_channel_messages SET deleted = 1, content = '', images = '[]', deleted_by = $u WHERE id = $m`, { m: m.id, u: user.id });
      run('DELETE FROM board_channel_message_images WHERE message_id = $m', { m: m.id });
    });
    return { ok: true };
  });

  /** 吧务清理：删掉某个人在这个频道最近 24 小时的全部消息（刷屏时用） */
  app.post('/channels/:id/purge', async (req) => {
    const user = me(req);
    const c = visibleChannel(Number((req.params as { id: string }).id), user);
    requireManager(c.board_id, user);
    const { userId } = parse(z.object({ userId: z.number().int().positive() }), req.body);
    const n = tx(() => {
      const since = now() - RECALL_MS;
      const ids = all<{ id: number }>(
        'SELECT id FROM board_channel_messages WHERE channel_id = $c AND sender_id = $u AND deleted = 0 AND created_at > $s',
        { c: c.id, u: userId, s: since },
      ).map((r) => r.id);
      for (const id of ids) {
        run(`UPDATE board_channel_messages SET deleted = 1, content = '', images = '[]', deleted_by = $by WHERE id = $id`, { id, by: user.id });
        run('DELETE FROM board_channel_message_images WHERE message_id = $id', { id });
      }
      return ids.length;
    });
    return { removed: n };
  });

  app.post('/channels/:id/read', async (req) => {
    const user = me(req);
    const c = visibleChannel(Number((req.params as { id: string }).id), user);
    const { id } = parse(z.object({ id: z.number().int().nonnegative() }), req.body);
    run(
      `INSERT INTO board_channel_reads (channel_id, user_id, last_read_id)
       VALUES ($c, $u, MIN($id, (SELECT COALESCE(MAX(id), 0) FROM board_channel_messages WHERE channel_id = $c)))
       ON CONFLICT (channel_id, user_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
      { c: c.id, u: user.id, id },
    );
    return { ok: true };
  });
}
