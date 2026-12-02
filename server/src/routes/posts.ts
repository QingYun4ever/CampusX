import type { FastifyInstance } from 'fastify';
import type { SessionUser } from '../auth.ts';
import { z } from 'zod';
import { config } from '../config.ts';
import { all, get, now, run, tx } from '../db.ts';
import { assertEmojis, markEmojisSent, enqueue, getConfig, logReview, reviewContext, screen, warnAuthor, type ReviewResult } from '../moderation.ts';
import { postEmojiFiles } from '../post-markdown.ts';
import { type PostDTO, assertCanInteract, boardRole, extractTags, hydrate, normalizeTag, notify, postById, postSelect, publicPost, publishEffects, REACTIONS, unnotify, canViewBoard, canViewChannel, onHome, publicPlace, visibleTo } from '../serialize.ts';
import { consumeDraftUploads, holdDraftUploads, MAX_POST_IMAGES, MAX_REVIEW_IMAGE_BYTES, siteUploadUrl, warmThumbs, type UploadSnapshots } from '../site-uploads.ts';
import { USER_COLS, userPublic } from './users-common.ts';
import { grantForLike, revokeForPost } from '../levels.ts';
import { crystalForLike, revokeCrystalsForPost } from '../crystals.ts';
import { confirmBoostView, takeBoost } from '../boosts.ts';
import { rankedFeed } from '../ranking.ts';
import { cursorNum, HttpError, me, parse } from '../util.ts';
import { getAssistantConfig } from '../assistant.ts';
import { assertVideoUsable, consumeVideo } from '../videos.ts';

const PAGE = 20;

const createSchema = z.object({
  content: z.string().max(config.maxPostLength, `内容最多 ${config.maxPostLength} 字`).default(''),
  images: z
    .array(z.string().regex(siteUploadUrl, '图片地址无效'))
    .max(MAX_POST_IMAGES, `最多 ${MAX_POST_IMAGES} 张图片`)
    .default([]),
  /** 视频 id（videos.ts）。一条帖子一个视频，不能和图片一起发 */
  video: z.string().regex(/^[\w-]{16}$/, '视频无效').nullish(),
  boardSlug: z.string().nullish(),
  /** 吧里的论坛频道；不填是默认的「帖子」区 */
  channelId: z.number().int().positive().nullish(),
  /** false：不上首页（只在吧里、个人主页里能看到） */
  home: z.boolean().default(true),
  parentId: z.number().int().positive().nullish(),
  quoteOfId: z.number().int().positive().optional(),
  tags: z.array(z.string().max(30)).max(5, '最多 5 个标签').default([]),
});

function page<T extends { id: number }>(items: T[], cursorOf: (x: T) => string = (x) => String(x.id)) {
  return { items, nextCursor: items.length >= PAGE ? cursorOf(items[items.length - 1]) : null };
}

/**
 * 首页穿插：同一个人连着发的几条帖子（常见是一口气发好几条带图的）不挨在一起，
 * 中间插进别人的帖子。只在一页之内调整，整体仍然按时间倒序；分页游标用这一页里最小的 id。
 */
export function spreadAuthors<T extends { author: { id: number } }>(items: T[]): T[] {
  const out: T[] = [];
  const waiting: T[] = [];
  const last = () => out[out.length - 1]?.author.id;
  const flush = () => {
    for (let i = 0; i < waiting.length; i++) {
      if (waiting[i].author.id !== last()) {
        out.push(waiting.splice(i, 1)[0]);
        i = -1;
      }
    }
  };
  for (const item of items) {
    if (item.author.id === last()) waiting.push(item);
    else {
      out.push(item);
      flush();
    }
  }
  // 剩下的实在没有别人可以插，按原顺序放在最后
  return out.concat(waiting);
}

/**
 * 删除一条帖子（在事务里调用）。普通帖子软删除，保留楼中楼结构；转发行硬删除。
 * byOther：吧务 / 管理员删的算违规，扣回这条帖子给的经验；自己删的不扣
 */
export function removePost(id: number, byOther: boolean) {
  const p = get<{ parent_id: number | null; repost_of: number | null; status: string; deleted: number }>(
    'SELECT parent_id, repost_of, status, deleted FROM posts WHERE id = $id', { id },
  );
  if (!p || p.deleted) return false;
  if (p.repost_of !== null) {
    run('DELETE FROM posts WHERE id = $id', { id });
    return true;
  }
  if (byOther) {
    revokeForPost(id);
    revokeCrystalsForPost(id);
  }
  run(`UPDATE posts SET deleted = 1, content = '', images = '[]', video = NULL, pinned_at = NULL WHERE id = $id`, { id });
  run('DELETE FROM site_pins WHERE post_id = $id', { id });
  run('DELETE FROM posts WHERE repost_of = $id', { id });
  run('DELETE FROM notifications WHERE post_id = $id', { id });
  if (p.parent_id && p.status === 'ok') {
    run('UPDATE posts SET reply_count = MAX(reply_count - 1, 0) WHERE id = $pid', { pid: p.parent_id });
  }
  return true;
}

/** 如果是转发行，取它的原帖 id。审核中/未通过的帖子、看不到的私密吧里的帖子，对别人来说都不存在 */
export function resolveTarget(id: number, meId: number) {
  const p = get<{ id: number; author_id: number; repost_of: number | null; deleted: number; board_id: number | null }>(
    `SELECT id, author_id, repost_of, deleted, board_id FROM posts
     WHERE id = $id AND (status = 'ok' OR (status = 'pending' AND author_id = $me)) AND ${visibleTo()}`,
    { id, me: meId },
  );
  if (!p) throw new HttpError(404, '帖子不存在');
  if (p.repost_of) return resolveTarget(p.repost_of, meId);
  if (p.deleted) throw new HttpError(404, '帖子已删除');
  return p;
}

async function writePost(user: { id: number; role: string }, raw: unknown, botBoard?: { id: number; authorize: () => void; reviewed?: boolean }) {
  const body = parse(createSchema, raw);
  const content = body.content.trim();
  if (body.parentId && body.quoteOfId) throw new HttpError(400, '引用和回复不能同时使用');
  const video = body.video ?? null;
  if (!content && !body.images.length && !video) throw new HttpError(400, '写点什么吧');
  if (video && body.images.length) throw new HttpError(400, '视频不能和图片一起发');
  if (video) assertVideoUsable(video, user.id);
  const emojis = postEmojiFiles(content);
  assertEmojis(emojis);

  let boardId: number | null = botBoard?.id ?? null;
  let channelId: number | null = null;
  let parent: { id: number; author_id: number; root_id: number | null; board_id: number | null; channel_id: number | null } | undefined;
  if (body.parentId) {
    const target = resolveTarget(body.parentId, user.id);
    assertCanInteract(user.id, target.author_id);
    parent = get('SELECT id, author_id, root_id, board_id, channel_id FROM posts WHERE id = $id', { id: target.id }) as typeof parent;
    boardId = parent!.board_id;
    // 回复跟着楼主的频道走：私密频道里的回复也只有频道里的人能看到
    channelId = parent!.channel_id;
  } else if (body.boardSlug) {
    const b = get<{ id: number }>('SELECT id FROM boards WHERE slug = $s', { s: body.boardSlug });
    if (!b || !canViewBoard(b.id, user)) throw new HttpError(404, '吧不存在');
    boardId = b.id;
    if (body.channelId) {
      const c = get<{ id: number; kind: string; locked: number }>(
        'SELECT id, kind, locked FROM board_channels WHERE id = $c AND board_id = $b', { c: body.channelId, b: b.id },
      );
      if (!c || !canViewChannel(c.id, user)) throw new HttpError(404, '频道不存在');
      if (c.kind !== 'forum') throw new HttpError(400, '文字频道里不能发帖，直接发消息就行');
      if (c.locked && !boardRole(b.id, user)) throw new HttpError(403, '这个频道只有吧主和吧务能发帖');
      channelId = c.id;
    }
  } else if (body.channelId) {
    throw new HttpError(400, '频道要和吧一起选');
  }

  const privatePlace = !!boardId && !!get(
    `SELECT 1 FROM boards b WHERE b.id = $b AND (b.visibility = 'private'
       OR EXISTS (SELECT 1 FROM board_channels c WHERE c.id = $ch AND c.private = 1))`,
    { b: boardId, ch: channelId },
  );

  // 开启审核时先审再发：通过才公开；不通过就不发布，并警告作者。审核接口太慢或出错时先存为 pending 交给后台
  const moderation = botBoard?.reviewed ? { ...getConfig(), enabled: false } : getConfig();
  const imageLimit = moderation.enabled && moderation.reviewImages ? MAX_REVIEW_IMAGE_BYTES : undefined;
  let status: 'ok' | 'pending' | 'rejected' = 'ok';
  let verdict: ReviewResult | null = null;
  let snapshots: UploadSnapshots | undefined;
  if (moderation.enabled) {
    holdDraftUploads(body.images, user.id, imageLimit);
    const board = boardId ? (get<{ name: string }>('SELECT name FROM boards WHERE id = $id', { id: boardId })?.name ?? null) : null;
    const parentText = parent ? (get<{ content: string }>('SELECT content FROM posts WHERE id = $id', { id: parent.id })?.content ?? '') : null;
    ({ verdict, snapshots } = await screen(content, body.images, emojis, reviewContext(board, parentText), moderation, video));
    status = !verdict ? 'pending' : verdict.verdict === 'pass' ? 'ok' : 'rejected';
  }

  const t = now();
  const tags = extractTags(content, body.tags);
  const id = tx(() => {
    botBoard?.authorize();
    // 审核要等一会儿：写入前再查一次，这段时间里可能被楼主拉黑了
    if (parent) assertCanInteract(user.id, parent.author_id);
    consumeDraftUploads(body.images, user.id, imageLimit, snapshots);
    if (video) consumeVideo(video, user.id);
    markEmojisSent(emojis);
    const quote = body.quoteOfId === undefined ? undefined : get<{ id: number }>(
      `SELECT s.id FROM posts p JOIN posts s ON s.id = COALESCE(p.repost_of, p.id)
       WHERE p.id = $id AND ${publicPost('p')} AND ${publicPost('s')} AND s.repost_of IS NULL`,
      { id: body.quoteOfId },
    );
    if (body.quoteOfId !== undefined && !quote) throw new HttpError(404, '原帖不可引用');
    if (quote) assertCanInteract(user.id, get<{ author_id: number }>('SELECT author_id FROM posts WHERE id = $id', { id: quote.id })!.author_id);
    const { lastId } = run(
      `INSERT INTO posts (author_id, board_id, channel_id, home, parent_id, root_id, content, images, video, status, last_activity_at, created_at)
       VALUES ($a, $b, $ch, $home, $parent, $root, $c, $img, $video, $status, $t, $t)`,
      {
        a: user.id,
        b: boardId,
        ch: channelId,
        // 私密吧、私密频道里的帖子永远不上首页（以后频道改成公开也不会一下子涌上首页）
        home: body.home && !privatePlace ? 1 : 0,
        parent: parent?.id ?? null,
        root: parent ? (parent.root_id ?? parent.id) : null,
        c: content,
        img: JSON.stringify(body.images),
        video,
        status,
        t,
      },
    );
    if (quote) {
      run('INSERT INTO post_quotes (post_id, quoted_id) VALUES ($p, $q)', { p: lastId, q: quote.id });
    }
    for (const tag of tags) run('INSERT OR IGNORE INTO post_tags (post_id, tag) VALUES ($p, $tag)', { p: lastId, tag });
    if (status === 'ok') publishEffects(lastId);
    return lastId;
  });
  if (verdict) logReview(id, moderation, verdict.verdict, verdict);
  if (status === 'pending') enqueue(id);
  if (status !== 'rejected' && body.images.length > 4) void warmThumbs(body.images);
  if (status === 'rejected') {
    const warnings = warnAuthor(id, verdict!.reason);
    throw new HttpError(422, `没有发出去：${verdict!.reason}`, { moderation: { reason: verdict!.reason, warnings } });
  }
  return id;
}

/** 机器人继续以自己名义发帖，只继承它当前主人对目标吧的管理权限。 */
/** 机器人要被吧主 / 吧务拉进这个吧（board_bots）才能发帖；停用了不能发 */
export function assertBotMayPost(botId: number, boardId: number) {
  if (!get(
    `SELECT 1 FROM bots b JOIN board_bots x ON x.bot_id = b.user_id AND x.board_id = $board
     WHERE b.user_id = $bot AND b.disabled = 0`,
    { board: boardId, bot: botId },
  )) throw new HttpError(403, '机器人不在这个吧里，请吧主或吧务把它加进去');
}

/** reviewed：管理员已经人工看过（Pixiv 日榜机器人），不再交给 AI 审核 */
export function createBotPost(botId: number, boardId: number, content: string, images: string[], checkBot: () => void, reviewed = false) {
  const authorize = () => {
    checkBot();
    assertBotMayPost(botId, boardId);
  };
  authorize();
  return writePost({ id: botId, role: 'bot' }, { content, images }, { id: boardId, authorize, reviewed });
}

export async function createPost(user: SessionUser, raw: unknown) {
  const id = await writePost(user, raw);
  const post = postById(id, user.id);
  // 参加了活动：告诉前端已经提交审核
  const eventEntries = all<{ title: string; reward: number }>(
    `SELECT e.title, x.reward FROM event_entries x JOIN events e ON e.id = x.event_id WHERE x.post_id = $p`,
    { p: id },
  );
  return eventEntries.length ? { ...post, eventEntries } : post;
}

export async function postRoutes(app: FastifyInstance) {
  /* ---------- 首页时间线 ---------- */
  /**
   * tab=all：推荐（按热度排，见 ranking.ts），游标是 r<偏移>；推荐的排完了接着按时间往前翻，游标是帖子 id
   * tab=latest：全站按时间；tab=following：关注的人、加入的吧，按时间
   * 第一页带 newest（这个 tab 里最新一条帖子的 id），前端用来判断「有新帖子」
   */
  app.get('/feed', async (req) => {
    const user = me(req);
    const q = req.query as { tab?: string; cursor?: string; promo?: string };
    const tab = q.tab === 'following' ? 'following' : q.tab === 'latest' ? 'latest' : 'all';
    const ranked = tab === 'all' && (!q.cursor || q.cursor.startsWith('r'));

    let items: PostDTO[];
    let nextCursor: string | null;
    let newest: number | null = null;
    /** 推流不能插这些（已经在这一页或者前面几页里了）；只能插比 before 更旧的 */
    let shown: number[];
    let before = Number.MAX_SAFE_INTEGER;

    if (ranked) {
      const offset = q.cursor ? Math.max(0, Number(q.cursor.slice(1)) || 0) : 0;
      const r = rankedFeed(user.id, offset === 0);
      const slice = r.ids.slice(offset, offset + PAGE);
      const rows = slice.length
        ? all(`${postSelect()} WHERE p.id IN (SELECT value FROM json_each($ids))`, { me: user.id, ids: JSON.stringify(slice) })
        : [];
      const order = new Map(slice.map((id, i) => [id, i]));
      rows.sort((a, b) => order.get(a.id as number)! - order.get(b.id as number)!);
      items = spreadAuthors(hydrate(rows, user.id));
      nextCursor = offset + PAGE < r.ids.length ? `r${offset + PAGE}` : r.oldest ? String(r.oldest) : null;
      if (offset === 0) newest = r.newest;
      shown = r.ids.slice(0, offset + PAGE);
    } else {
      const rows = all(
        `${postSelect()}
         WHERE p.parent_id IS NULL AND p.deleted = 0 AND ${onHome('p')}
           AND ($cursor IS NULL OR p.id < $cursor)
           ${
             tab === 'following'
               ? `AND (p.author_id = $me
                    OR p.author_id IN (SELECT followee_id FROM follows WHERE follower_id = $me)
                    OR p.board_id IN (SELECT board_id FROM board_members WHERE user_id = $me))`
               : ''
           }
         ORDER BY p.id DESC LIMIT $limit`,
        { me: user.id, cursor: cursorNum(q.cursor), limit: PAGE },
      );
      items = spreadAuthors(hydrate(rows, user.id));
      const minId = rows.reduce((m, r) => Math.min(m, r.id as number), Infinity);
      nextCursor = rows.length >= PAGE ? String(minId) : null;
      if (!q.cursor && rows.length) newest = rows.reduce((m, r) => Math.max(m, r.id as number), 0);
      shown = rows.map((r) => r.id as number);
      before = minId;
    }

    // 推流：「推荐」和「最新」里每页最多插 1 条。要前端带 promo=1（「有新帖子」的轮询不带，不算曝光）
    if (tab !== 'following' && q.promo === '1' && items.length) {
      for (const item of items) if (item.repostOf) shown.push(item.repostOf.id);
      const boostedId = tx(() => takeBoost(user.id, before, shown));
      const boosted = boostedId && hydrate(all(`${postSelect()} WHERE p.id = $id`, { me: user.id, id: boostedId }), user.id)[0];
      if (boosted) items.splice(Math.min(4, items.length), 0, { ...boosted, boosted: true });
    }
    // 全站置顶：第一页最上面，每人只出现到看过为止（「有新帖子」的轮询不带 promo，不放）
    if (!q.cursor && q.promo === '1') {
      const pinned = sitePinsFor(user.id);
      if (pinned.length) {
        const ids = new Set(pinned.map((p) => p.id));
        items = [...pinned, ...items.filter((it) => !ids.has(it.id) && !(it.repostOf && ids.has(it.repostOf.id)))];
      }
    }
    return { items, nextCursor, ...(newest ? { newest } : {}) };
  });

  /** 这个人还没看过的全站置顶帖（新置顶的在前） */
  function sitePinsFor(meId: number): PostDTO[] {
    const rows = all(
      `${postSelect()}
       JOIN site_pins sp ON sp.post_id = p.id
       WHERE p.deleted = 0 AND p.status = 'ok' AND ${publicPost('p')}
         AND NOT EXISTS (SELECT 1 FROM site_pin_views v WHERE v.post_id = p.id AND v.user_id = $me)
       ORDER BY sp.created_at DESC`,
      { me: meId },
    );
    return hydrate(rows, meId).map((post) => ({ ...post, sitePinned: true }));
  }

  /* ---------- 全站置顶（管理员）：所有人首页最上面看到一次 ---------- */
  const MAX_SITE_PINS = 3;
  app.post('/posts/:id/site-pin', async (req) => {
    const user = me(req);
    if (user.role !== 'admin') throw new HttpError(403, '只有管理员可以全站置顶');
    const id = Number((req.params as { id: string }).id);
    const p = get<{ id: number }>(
      `SELECT p.id FROM posts p WHERE p.id = $id AND p.parent_id IS NULL AND p.repost_of IS NULL AND ${publicPost('p')}`,
      { id },
    );
    if (!p) throw new HttpError(400, '只能全站置顶公开的主帖（不在私密吧里，不是回复或转发）');
    tx(() => {
      if (get('SELECT 1 FROM site_pins WHERE post_id = $id', { id })) return;
      const n = get<{ n: number }>('SELECT COUNT(*) AS n FROM site_pins')!.n;
      if (n >= MAX_SITE_PINS) throw new HttpError(400, `最多同时全站置顶 ${MAX_SITE_PINS} 条，先取消一条吧`);
      run('INSERT INTO site_pins (post_id, pinned_by, created_at) VALUES ($id, $u, $t)', { id, u: user.id, t: now() });
    });
    return { ok: true };
  });
  app.delete('/posts/:id/site-pin', async (req) => {
    const user = me(req);
    if (user.role !== 'admin') throw new HttpError(403, '只有管理员可以全站置顶');
    const id = Number((req.params as { id: string }).id);
    run('DELETE FROM site_pins WHERE post_id = $id', { id });
    return { ok: true };
  });

  /* ---------- 发帖 / 回复 ---------- */
  app.post('/posts', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => createPost(me(req), req.body));

  /* ---------- 帖子详情：祖先链 + 本帖 ---------- */
  app.get('/posts/:id', async (req) => {
    const user = me(req);
    const id = Number((req.params as { id: string }).id);
    const post = postById(id, user.id);
    if (!post) throw new HttpError(404, '帖子不存在');
    const ancestors = [];
    let pid = post.parentId;
    for (let i = 0; pid && i < 30; i++) {
      const a = postById(pid, user.id);
      if (!a) break;
      ancestors.unshift(a);
      pid = a.parentId;
    }
    return { post, ancestors };
  });

  /* ---------- 回复列表（正序，楼层） ---------- */
  app.get('/posts/:id/replies', async (req) => {
    const user = me(req);
    const id = Number((req.params as { id: string }).id);
    const q = req.query as { cursor?: string };
    const rows = all(
      `${postSelect('', { showBlocked: true })}
       WHERE p.parent_id = $id AND (p.deleted = 0 OR p.reply_count > 0)
         AND ($cursor IS NULL OR p.id > $cursor)
       ORDER BY p.id ASC LIMIT $limit`,
      { me: user.id, id, cursor: cursorNum(q.cursor), limit: PAGE },
    );
    const items = hydrate(rows, user.id);
    return { ...page(items), items: withOpReplies(items, id, user.id) };
  });

  /**
   * 楼中楼预览：每条一级评论下面直接带最多 2 条回复（字段名沿用 opReplies，旧版 App 也能显示）。
   * 楼主和 AI 助手的回复优先，其余按时间先后；显示时按时间排。拉黑的人的回复不带。
   */
  function withOpReplies(items: PostDTO[], postId: number, meId: number) {
    const root = get<{ author_id: number }>('SELECT author_id FROM posts WHERE id = (SELECT COALESCE(root_id, id) FROM posts WHERE id = $id)', { id: postId });
    if (!root || !items.length) return items;
    const bot = getAssistantConfig().botId ?? 0;
    const parents = items.filter((r) => r.replyCount > 0 && !r.author.blocked).map((r) => r.id);
    if (!parents.length) return items;
    const ids = all<{ id: number }>(
      `SELECT id FROM (
         SELECT id, ROW_NUMBER() OVER (PARTITION BY parent_id ORDER BY (author_id IN ($op, $bot)) DESC, id ASC) AS n
         FROM posts
         WHERE parent_id IN (SELECT value FROM json_each($ids)) AND deleted = 0 AND status = 'ok' AND repost_of IS NULL
           AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = $me AND b.blocked_id = posts.author_id)
       ) WHERE n <= 2`,
      { me: meId, ids: JSON.stringify(parents), op: root.author_id, bot },
    ).map((r) => r.id);
    if (!ids.length) return items;
    const rows = all(`${postSelect()} WHERE p.id IN (SELECT value FROM json_each($ids)) ORDER BY p.id ASC`, { me: meId, ids: JSON.stringify(ids) });
    const by = new Map<number, PostDTO[]>();
    for (const r of hydrate(rows, meId)) {
      const list = by.get(r.parentId!) ?? [];
      list.push(r);
      by.set(r.parentId!, list);
    }
    return items.map((r) => (by.has(r.id) ? { ...r, opReplies: by.get(r.id) } : r));
  }

  /* ---------- 删除 ---------- */
  app.delete('/posts/:id', async (req) => {
    const user = me(req);
    const id = Number((req.params as { id: string }).id);
    tx(() => {
      const p = get<{ author_id: number; repost_of: number | null; board_id: number | null; deleted: number }>(
        'SELECT author_id, repost_of, board_id, deleted FROM posts WHERE id = $id', { id },
      );
      if (!p || p.deleted) throw new HttpError(404, '帖子不存在');
      // 作者本人、站点管理员、这个吧的吧主 / 吧务可以删除（转发行在此只能由本人删除）。
      const allowed = p.author_id === user.id || (p.repost_of === null && (user.role === 'admin' || !!boardRole(p.board_id, user)));
      if (!allowed) throw new HttpError(403, '没有权限');
      removePost(id, p.author_id !== user.id);
    });
    return { ok: true };
  });

  /* ---------- 点赞 ---------- */
  /* ---------- 书签（私人收藏，作者不会收到通知） ---------- */
  app.post('/posts/:id/bookmark', async (req) => {
    const user = me(req);
    const target = resolveTarget(Number((req.params as { id: string }).id), user.id);
    run('INSERT OR IGNORE INTO bookmarks (user_id, post_id, created_at) VALUES ($u, $p, $t)', {
      u: user.id,
      p: target.id,
      t: now(),
    });
    return { ok: true };
  });

  app.delete('/posts/:id/bookmark', async (req) => {
    const user = me(req);
    // 原帖已经看不到了（删了、私密吧被移出）也要能取消
    const id = Number((req.params as { id: string }).id);
    const orig = get<{ repost_of: number | null }>('SELECT repost_of FROM posts WHERE id = $id', { id });
    run('DELETE FROM bookmarks WHERE user_id = $u AND post_id = $p', { u: user.id, p: orig?.repost_of ?? id });
    return { ok: true };
  });

  app.get('/bookmarks', async (req) => {
    const user = me(req);
    const q = req.query as { cursor?: string };
    // 游标是「加书签的时间_帖子 id」
    const [ct, cp] = (q.cursor ?? '').split('_').map(Number);
    const rows = all(
      `${postSelect(', bk.created_at AS bk_at')}
       JOIN bookmarks bk ON bk.post_id = p.id AND bk.user_id = $me
       WHERE p.deleted = 0 AND ($ct IS NULL OR (bk.created_at, p.id) < ($ct, $cp))
       ORDER BY bk.created_at DESC, p.id DESC LIMIT $limit`,
      { me: user.id, ct: Number.isFinite(ct) && ct > 0 ? ct : null, cp: Number.isFinite(cp) ? cp : 0, limit: PAGE },
    );
    const at = new Map(rows.map((r) => [r.id as number, r.bk_at as number]));
    const items = hydrate(rows, user.id);
    const last = rows[rows.length - 1];
    return { items, nextCursor: rows.length >= PAGE ? `${last.bk_at}_${last.id}` : null, savedAt: Object.fromEntries(at) };
  });

  app.post('/posts/:id/like', async (req) => {
    const user = me(req);
    const target = resolveTarget(Number((req.params as { id: string }).id), user.id);
    assertCanInteract(user.id, target.author_id);
    tx(() => {
      const r = run('INSERT OR IGNORE INTO likes (user_id, post_id, created_at) VALUES ($u, $p, $t)', {
        u: user.id,
        p: target.id,
        t: now(),
      });
      if (r.changes) {
        run('UPDATE posts SET like_count = like_count + 1 WHERE id = $p', { p: target.id });
        notify(target.author_id, user.id, 'like', target.id);
        grantForLike(target, user.id);
        crystalForLike(target, user.id);
      }
    });
    return { ok: true };
  });

  app.delete('/posts/:id/like', async (req) => {
    const user = me(req);
    const target = resolveTarget(Number((req.params as { id: string }).id), user.id);
    tx(() => {
      const r = run('DELETE FROM likes WHERE user_id = $u AND post_id = $p', { u: user.id, p: target.id });
      if (r.changes) {
        run('UPDATE posts SET like_count = MAX(like_count - 1, 0) WHERE id = $p', { p: target.id });
        unnotify(target.author_id, user.id, 'like', target.id);
      }
    });
    return { ok: true };
  });

  /* ---------- 转发 ---------- */
  app.post('/posts/:id/repost', async (req) => {
    const user = me(req);
    const target = resolveTarget(Number((req.params as { id: string }).id), user.id);
    assertCanInteract(user.id, target.author_id);
    if (target.board_id && get(`SELECT 1 FROM posts p WHERE p.id = $id AND NOT ${publicPlace('p')}`, { id: target.id })) {
      throw new HttpError(400, '私密吧、私密频道里的帖子不能转发');
    }
    tx(() => {
      if (get('SELECT 1 FROM posts WHERE repost_of = $p AND author_id = $u', { p: target.id, u: user.id })) return;
      const t = now();
      run(
        `INSERT INTO posts (author_id, repost_of, last_activity_at, created_at) VALUES ($u, $p, $t, $t)`,
        { u: user.id, p: target.id, t },
      );
      run('UPDATE posts SET repost_count = repost_count + 1 WHERE id = $p', { p: target.id });
      notify(target.author_id, user.id, 'repost', target.id);
    });
    return { ok: true };
  });

  app.delete('/posts/:id/repost', async (req) => {
    const user = me(req);
    const params = req.params as { id: string };
    tx(() => {
      const target = resolveTarget(Number(params.id), user.id);
      const repost = get<{ id: number }>('SELECT id FROM posts WHERE repost_of = $p AND author_id = $u', { p: target.id, u: user.id });
      if (repost) removePost(repost.id, false);
    });
    return { ok: true };
  });

  /* ---------- 表情回应（Telegram 式：每人每帖一个，选别的会替换） ---------- */
  const reactionKey = (raw: string) => {
    if (!(REACTIONS as readonly string[]).includes(raw)) throw new HttpError(400, '不支持这个表情');
    return raw;
  };
  app.put('/posts/:id/reactions/:key', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const params = req.params as { id: string; key: string };
    const emoji = reactionKey(params.key);
    const target = resolveTarget(Number(params.id), user.id);
    assertCanInteract(user.id, target.author_id);
    tx(() => {
      run('DELETE FROM reactions WHERE post_id = $p AND user_id = $u', { p: target.id, u: user.id });
      run('INSERT INTO reactions (post_id, user_id, emoji, created_at) VALUES ($p, $u, $e, $t)', {
        p: target.id,
        u: user.id,
        e: emoji,
        t: now(),
      });
      unnotify(target.author_id, user.id, 'reaction', target.id);
      notify(target.author_id, user.id, 'reaction', target.id, emoji);
      grantForLike(target, user.id);
      crystalForLike(target, user.id);
    });
    return postById(target.id, user.id)?.reactions ?? [];
  });
  app.delete('/posts/:id/reactions/:key', async (req) => {
    const user = me(req);
    const params = req.params as { id: string; key: string };
    const target = resolveTarget(Number(params.id), user.id);
    tx(() => {
      const r = run('DELETE FROM reactions WHERE post_id = $p AND user_id = $u AND emoji = $e', {
        p: target.id,
        u: user.id,
        e: reactionKey(params.key),
      });
      if (r.changes) unnotify(target.author_id, user.id, 'reaction', target.id);
    });
    return postById(target.id, user.id)?.reactions ?? [];
  });
  /** 谁回应了（按时间倒序） */
  app.get('/posts/:id/reactions', async (req) => {
    const user = me(req);
    const target = resolveTarget(Number((req.params as { id: string }).id), user.id);
    const rows = all(
      `SELECT r.emoji, r.created_at AS reacted_at, ${USER_COLS} FROM reactions r JOIN users u ON u.id = r.user_id
       WHERE r.post_id = $p ORDER BY r.created_at DESC LIMIT 500`,
      { p: target.id },
    );
    return rows.map((r) => ({ emoji: r.emoji as string, createdAt: r.reacted_at as number, user: userPublic(r) }));
  });

  /* ---------- 浏览数：前端把看到的帖子批量报上来，每人每帖只算一次（作者自己看也算） ---------- */
  app.post('/posts/views', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const { ids } = parse(z.object({ ids: z.array(z.number().int().positive()).max(50) }), req.body);
    const t = now();
    tx(() => {
      for (const id of new Set(ids)) {
        const p = get(
          `SELECT 1 FROM posts WHERE id = $id AND status = 'ok' AND deleted = 0 AND repost_of IS NULL AND ${visibleTo()}`,
          { id, me: user.id },
        );
        if (!p) continue;
        const r = run('INSERT OR IGNORE INTO post_views (post_id, user_id, created_at) VALUES ($p, $u, $t)', { p: id, u: user.id, t });
        // 全站置顶看过一次就够了（以前看过的人，置顶后也要再看到一次，所以单独记）
        run(
          'INSERT OR IGNORE INTO site_pin_views (post_id, user_id, created_at) SELECT post_id, $u, $t FROM site_pins WHERE post_id = $p',
          { p: id, u: user.id, t },
        );
        if (r.changes) {
          run('UPDATE posts SET view_count = view_count + 1 WHERE id = $id', { id });
          confirmBoostView(user.id, id, t);
        }
      }
    });
    return { ok: true };
  });

  /* ---------- 吧内置顶（吧主 / 吧务 / 管理员） ---------- */
  const MAX_PINNED = 3;
  const pinTarget = (req: { params: unknown }, user: { id: number; role: string }) => {
    const id = Number((req.params as { id: string }).id);
    const p = get<{ id: number; board_id: number | null; channel_id: number | null; parent_id: number | null; repost_of: number | null; deleted: number; status: string; pinned_at: number | null }>(
      'SELECT id, board_id, channel_id, parent_id, repost_of, deleted, status, pinned_at FROM posts WHERE id = $id',
      { id },
    );
    if (!p || p.deleted || p.status !== 'ok') throw new HttpError(404, '帖子不存在');
    if (!p.board_id || p.parent_id || p.repost_of) throw new HttpError(400, '只能置顶吧里的主楼');
    if (!boardRole(p.board_id, user)) throw new HttpError(403, '只有吧主和吧务可以置顶');
    return p;
  };
  /** 作者改主意：这条帖子上不上首页。私密吧、私密频道里的帖子不能上 */
  app.put('/posts/:id/home', async (req) => {
    const user = me(req);
    const { home } = parse(z.object({ home: z.boolean() }), req.body);
    const p = get<{ id: number; author_id: number; parent_id: number | null; repost_of: number | null; deleted: number; public: number }>(
      `SELECT p.id, p.author_id, p.parent_id, p.repost_of, p.deleted, ${publicPlace('p')} AS public FROM posts p WHERE p.id = $id`,
      { id: Number((req.params as { id: string }).id) },
    );
    if (!p || p.deleted || p.author_id !== user.id) throw new HttpError(404, '帖子不存在');
    if (p.parent_id || p.repost_of) throw new HttpError(400, '只有主楼可以设置');
    if (home && !p.public) throw new HttpError(400, '私密吧、私密频道里的帖子不会上首页');
    run('UPDATE posts SET home = $h WHERE id = $id', { h: home ? 1 : 0, id: p.id });
    return { ok: true, home };
  });

  app.post('/posts/:id/pin', async (req) => {
    const user = me(req);
    const p = pinTarget(req, user);
    if (!p.pinned_at) {
      // 每个频道（含默认的帖子区）各自算
      const n = get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM posts WHERE board_id = $b AND channel_id IS $ch AND pinned_at IS NOT NULL AND deleted = 0',
        { b: p.board_id, ch: p.channel_id },
      )!.n;
      if (n >= MAX_PINNED) throw new HttpError(400, `每个频道最多置顶 ${MAX_PINNED} 条，先取消一条吧`);
      run('UPDATE posts SET pinned_at = $t WHERE id = $id', { t: now(), id: p.id });
    }
    return { ok: true };
  });
  app.delete('/posts/:id/pin', async (req) => {
    const user = me(req);
    const p = pinTarget(req, user);
    run('UPDATE posts SET pinned_at = NULL WHERE id = $id', { id: p.id });
    return { ok: true };
  });

  /* ---------- 标签 ---------- */
  app.get('/tags/trending', async (req) => {
    return all<{ tag: string; count: number }>(
      `SELECT t.tag, COUNT(*) AS count FROM post_tags t JOIN posts p ON p.id = t.post_id
       WHERE p.status = 'ok' AND p.deleted = 0 AND p.created_at > $since AND ${visibleTo('p.')}
       GROUP BY t.tag ORDER BY count DESC, MAX(p.id) DESC LIMIT 10`,
      { since: now() - 30 * 86_400_000, me: me(req).id },
    );
  });

  app.get('/tags/:tag/posts', async (req) => {
    const user = me(req);
    const tag = normalizeTag(decodeURIComponent((req.params as { tag: string }).tag));
    const q = req.query as { cursor?: string };
    const rows = all(
      `${postSelect()}
       WHERE p.deleted = 0 AND p.id IN (SELECT post_id FROM post_tags WHERE tag = $tag)
         AND ($cursor IS NULL OR p.id < $cursor)
       ORDER BY p.id DESC LIMIT $limit`,
      { me: user.id, tag, cursor: cursorNum(q.cursor), limit: PAGE },
    );
    const count =
      get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM post_tags t JOIN posts p ON p.id = t.post_id
         WHERE t.tag = $tag AND p.deleted = 0 AND p.status = 'ok' AND ${visibleTo('p.')}`,
        { tag, me: user.id },
      )?.n ?? 0;
    return { ...page(hydrate(rows, user.id)), tag, count };
  });
}
