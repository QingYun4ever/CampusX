/**
 * Pixiv 日榜机器人（管理员专用，机器人 kind = 'pixiv'）。
 *
 * 每天到点（或者管理员手动点）去取 Pixiv 排行榜，挑前几名的图下载下来，存成站点图片（会自动传到对象存储），
 * 放进待审列表（pixiv_items）。管理员在机器人页面里一张张看：通过的以机器人的身份发到指定的吧（可以一张一帖，
 * 也可以几张合成一帖），不要的丢掉。管理员已经人工看过，所以发帖不再走 AI 审核。
 *
 * 网络：广州服务器连不上 pixiv.net 和 i.pximg.net，默认用 HibiAPI（hibiapi.getloli.com）取榜单、
 * i.pixiv.re 镜像取图。两个地址都能在页面里改（比如换成香港服务器上的代理）。
 * 榜单接口支持两种格式：HibiAPI / Pixiv App 接口的 { illusts: [...] }，和 Pixiv 网页 ranking.php?format=json 的 { contents: [...] }。
 *
 * 过滤：R-18 一律不要；默认跳过漫画、动图、AI 生成和 sanity_level 高于 4 的；已经取过的（不管发没发）不再取。
 * 待审的图放 3 天（可以改）没人管就过期，图片交给上传清理任务删掉。
 */
import { z } from 'zod';
import { all, get, now, run } from './db.ts';
import { dayOf } from './levels.ts';
import { hasImageSignature, imageTypes } from './image-upload.ts';
import { queueRemoteUpload, storeSiteUpload } from './site-uploads.ts';
import { checkUrl, FetchError, safeFetch } from './safe-fetch.ts';
import { botRow, ownedBot, type BotRow } from './bots.ts';
import { createBotPost } from './routes/posts.ts';
import { publicMaintenance } from './routes/site.ts';
import { HttpError, parse } from './util.ts';
import type { SessionUser } from './auth.ts';

export const PIXIV_MODES = ['day', 'week', 'month', 'day_male', 'day_female', 'week_original', 'week_rookie'] as const;
const MODE_NAME: Record<(typeof PIXIV_MODES)[number], string> = {
  day: '日榜', week: '周榜', month: '月榜', day_male: '男性向日榜', day_female: '女性向日榜', week_original: '原创周榜', week_rookie: '新人周榜',
};

export const pixivConfigSchema = z.object({
  /** 发到哪个吧（地址） */
  boardSlug: z.string().trim().max(64).default(''),
  /** 每天自动取 */
  auto: z.boolean().default(true),
  /** 北京时间几点取。Pixiv 日榜大约北京时间 11 点更新 */
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '时间格式是 HH:MM').default('12:00'),
  /** 每次最多取几张新图 */
  count: z.number().int().min(1).max(50).default(15),
  mode: z.enum(PIXIV_MODES).default('day'),
  includeManga: z.boolean().default(false),
  skipAi: z.boolean().default(true),
  /** sanity_level 超过这个就跳过（2 正常，4 有点擦边，6 更露骨） */
  maxSanity: z.number().int().min(2).max(6).default(4),
  /** 榜单接口，{mode} 和 {page} 会被替换 */
  rankUrl: z.string().trim().min(1, '请填写榜单接口').max(300).default('https://hibiapi.getloli.com/api/pixiv/rank?mode={mode}&page={page}'),
  /** 图片镜像域名，替换掉 i.pximg.net；留空用原地址（要能连上 pixiv） */
  imageHost: z.string().trim().max(100).regex(/^[a-z0-9.-]*$/i, '只填域名，比如 i.pixiv.re').default('i.pixiv.re'),
  /** regular：长边 1200 的大图；small：600×1200 以内的中图（更省流量） */
  quality: z.enum(['regular', 'small']).default('regular'),
  /** 一张一帖时的帖子文字，可以用 {mode} {rank} {title} {author} {url} {tags} */
  caption: z.string().trim().max(500).default('Pixiv {mode}第 {rank} 名《{title}》\n画师：{author}\n{url}'),
  /** 待审的图放几天 */
  keepDays: z.number().int().min(1).max(14).default(3),
});
export type PixivConfig = z.infer<typeof pixivConfigSchema>;

interface PixivState {
  lastRunAt: number | null;
  lastAdded: number;
  lastError: string;
  /** 自动取过的那天，一天只自动取一次 */
  autoDay: string;
}

function readStore(b: BotRow): { config: PixivConfig; state: PixivState } {
  let raw: { config?: unknown; state?: Partial<PixivState> } = {};
  try {
    raw = JSON.parse(b.config);
  } catch {
    // 坏了就用默认
  }
  const parsed = pixivConfigSchema.safeParse(raw.config ?? {});
  return {
    config: parsed.success ? parsed.data : pixivConfigSchema.parse({}),
    state: { lastRunAt: null, lastAdded: 0, lastError: '', autoDay: '', ...(raw.state ?? {}) },
  };
}
function writeStore(botId: number, config: PixivConfig, state: PixivState) {
  run('UPDATE bots SET config = $c WHERE user_id = $id', { c: JSON.stringify({ config, state }), id: botId });
}

function pixivBot(user: SessionUser, botId: number) {
  if (user.role !== 'admin') throw new HttpError(403, '需要管理员权限');
  const b = ownedBot(user, botId);
  if (b.kind !== 'pixiv') throw new HttpError(400, '这不是 Pixiv 日榜机器人');
  return b;
}

/* ---------------- 取榜单 ---------------- */

interface Entry {
  id: number;
  rank: number;
  title: string;
  author: string;
  authorId: number;
  tags: string[];
  pages: number;
  width: number;
  height: number;
  kind: 'illust' | 'manga' | 'ugoira';
  r18: boolean;
  ai: boolean;
  sanity: number;
  image: string;
}

const num = (v: unknown) => (typeof v === 'number' ? v : Number(v) || 0);
const text = (v: unknown) => (typeof v === 'string' ? v : '');

/** 两种格式都转成一样的 */
function entriesOf(json: unknown, pageStart: number): Entry[] {
  const o = (json ?? {}) as Record<string, unknown>;
  if (Array.isArray(o.illusts)) {
    return (o.illusts as Record<string, unknown>[]).map((x, i) => {
      const urls = (x.image_urls ?? {}) as Record<string, string>;
      const user = (x.user ?? {}) as Record<string, unknown>;
      return {
        id: num(x.id),
        rank: pageStart + i + 1,
        title: text(x.title),
        author: text(user.name),
        authorId: num(user.id),
        tags: Array.isArray(x.tags) ? (x.tags as { name?: string }[]).map((t) => text(t.name)).filter(Boolean) : [],
        pages: num(x.page_count) || 1,
        width: num(x.width),
        height: num(x.height),
        kind: x.type === 'manga' ? 'manga' : x.type === 'ugoira' ? 'ugoira' : 'illust',
        r18: num(x.x_restrict) > 0,
        ai: num(x.illust_ai_type) === 2,
        sanity: num(x.sanity_level),
        image: urls.large || urls.medium || '',
      };
    });
  }
  if (Array.isArray(o.contents)) {
    return (o.contents as Record<string, unknown>[]).map((x, i) => ({
      id: num(x.illust_id),
      rank: num(x.rank) || pageStart + i + 1,
      title: text(x.title),
      author: text(x.user_name),
      authorId: num(x.user_id),
      tags: Array.isArray(x.tags) ? (x.tags as unknown[]).map(text).filter(Boolean) : [],
      pages: num(x.illust_page_count) || 1,
      width: num(x.width),
      height: num(x.height),
      kind: x.illust_type === '1' ? 'manga' : x.illust_type === '2' ? 'ugoira' : 'illust',
      r18: !!(x.illust_content_type as Record<string, unknown> | undefined)?.sexual || (Array.isArray(x.tags) && (x.tags as string[]).includes('R-18')),
      ai: num(x.illust_ai_type) === 2,
      sanity: 2,
      image: text(x.url),
    }));
  }
  const err = text((o.error as Record<string, unknown> | undefined)?.message) || text(o.error) || text(o.message);
  throw new FetchError(err ? `榜单接口出错：${err.slice(0, 200)}` : '榜单接口返回的格式不认识');
}

/** 缩略图地址换成要下载的尺寸和镜像域名 */
function imageUrlOf(raw: string, c: PixivConfig) {
  let url = raw;
  if (c.quality === 'regular') url = url.replace(/\/c\/[^/]+\/img-master\//, '/img-master/');
  else url = url.replace(/\/c\/[^/]+\/img-master\//, '/c/600x1200_90/img-master/');
  if (c.imageHost) url = url.replace(/^https?:\/\/i\.pximg\.net\//, `https://${c.imageHost}/`);
  return url;
}

const running = new Set<number>();

/** 取一次。返回新加了几张 */
export async function fetchRanking(botId: number) {
  if (running.has(botId)) throw new HttpError(409, '正在取，等一会儿');
  const b = botRow(botId);
  if (!b || b.kind !== 'pixiv') throw new HttpError(404, '没有这个机器人');
  if (b.disabled) throw new HttpError(400, '机器人已被停用');
  const { config: c } = readStore(b);
  running.add(botId);
  let added = 0;
  try {
    const seen = new Set(all<{ illust_id: number }>('SELECT illust_id FROM pixiv_items WHERE bot_id = $b', { b: botId }).map((r) => r.illust_id));
    const picked: Entry[] = [];
    for (let page = 1; page <= 4 && picked.length < c.count; page++) {
      const url = c.rankUrl.replaceAll('{mode}', c.mode).replaceAll('{page}', String(page));
      checkUrl(url);
      const res = await safeFetch(url, { timeoutMs: 30_000, maxBytes: 8 * 1024 * 1024, headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.pixiv.net/' } });
      if (res.status !== 200) throw new FetchError(`榜单接口返回 ${res.status}`);
      let json: unknown;
      try {
        json = JSON.parse(res.body.toString('utf8'));
      } catch {
        throw new FetchError('榜单接口返回的不是 JSON');
      }
      const list = entriesOf(json, (page - 1) * 30);
      if (!list.length) break;
      for (const e of list) {
        if (picked.length >= c.count) break;
        if (!e.id || !e.image || seen.has(e.id)) continue;
        if (e.r18 || e.kind === 'ugoira' || (e.kind === 'manga' && !c.includeManga) || (e.ai && c.skipAi) || e.sanity > c.maxSanity) continue;
        seen.add(e.id);
        picked.push(e);
      }
      // 接口不支持翻页（每页都一样）时别重复取
      if (!c.rankUrl.includes('{page}')) break;
    }
    let lastError = '';
    for (const e of picked) {
      if (publicMaintenance()) break;
      try {
        const img = await safeFetch(imageUrlOf(e.image, c), { timeoutMs: 40_000, maxBytes: 8 * 1024 * 1024, headers: { referer: 'https://www.pixiv.net/' } });
        if (img.status !== 200) throw new FetchError(`图片返回 ${img.status}`);
        const ext = (Object.keys(imageTypes) as (keyof typeof imageTypes)[]).find((x) => hasImageSignature(img.body, x));
        if (!ext) throw new FetchError('下载到的不是图片');
        const image = storeSiteUpload(botId, img.body, ext);
        run(
          `INSERT OR IGNORE INTO pixiv_items (bot_id, illust_id, rank, mode, title, author, author_id, tags, pages, width, height, image, created_at)
           VALUES ($b, $id, $rank, $mode, $title, $author, $aid, $tags, $pages, $w, $h, $img, $t)`,
          {
            b: botId, id: e.id, rank: e.rank, mode: c.mode, title: e.title.slice(0, 200), author: e.author.slice(0, 100), aid: e.authorId,
            tags: JSON.stringify(e.tags.slice(0, 12)), pages: e.pages, w: e.width, h: e.height, img: image, t: now(),
          },
        );
        queueRemoteUpload(image);
        added++;
      } catch (err) {
        lastError = `第 ${e.rank} 名（${e.id}）：${(err as Error).message}`.slice(0, 300);
      }
    }
    if (picked.length && !added) throw new FetchError(lastError || '一张都没下载下来');
    writeStore(botId, c, { ...readStore(botRow(botId) ?? b).state, lastRunAt: now(), lastAdded: added, lastError });
    return added;
  } catch (e) {
    const fresh = botRow(botId);
    if (fresh) writeStore(botId, c, { ...readStore(fresh).state, lastRunAt: now(), lastAdded: added, lastError: (e as Error).message.slice(0, 300) });
    throw e;
  } finally {
    running.delete(botId);
  }
}

/* ---------------- 页面 ---------------- */

interface ItemRow {
  id: number; illust_id: number; rank: number; mode: string; title: string; author: string; author_id: number; tags: string;
  pages: number; width: number; height: number; image: string; status: string; post_id: number | null; created_at: number;
}
const itemDTO = (r: ItemRow) => ({
  id: r.id,
  illustId: r.illust_id,
  rank: r.rank,
  mode: r.mode,
  title: r.title,
  author: r.author,
  authorId: r.author_id,
  tags: JSON.parse(r.tags) as string[],
  pages: r.pages,
  width: r.width,
  height: r.height,
  image: r.image,
  status: r.status,
  postId: r.post_id,
  createdAt: r.created_at,
});

export function pixivPanel(user: SessionUser, botId: number, status: string) {
  const b = pixivBot(user, botId);
  const { config, state } = readStore(b);
  const st = ['pending', 'posted', 'rejected', 'expired'].includes(status) ? status : 'pending';
  const counts = Object.fromEntries(all<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM pixiv_items WHERE bot_id = $b GROUP BY status', { b: botId }).map((r) => [r.status, r.n]));
  return {
    config,
    state: { ...state, running: running.has(botId) },
    counts,
    modes: PIXIV_MODES.map((m) => ({ value: m, label: MODE_NAME[m] })),
    boards: all<{ slug: string; name: string }>('SELECT slug, name FROM boards ORDER BY name'),
    items: all<ItemRow>(
      `SELECT * FROM pixiv_items WHERE bot_id = $b AND status = $s ORDER BY ${st === 'pending' ? "date(created_at / 1000 + 8 * 3600, 'unixepoch') DESC, rank" : 'COALESCE(decided_at, created_at) DESC'} LIMIT 120`,
      { b: botId, s: st },
    ).map(itemDTO),
  };
}

/** 保存设置。选了吧就顺手把机器人拉进那个吧（管理员对所有吧都有权限） */
export function savePixivConfig(user: SessionUser, botId: number, raw: unknown) {
  const b = pixivBot(user, botId);
  const c = parse(pixivConfigSchema, raw);
  checkUrl(c.rankUrl.replaceAll('{mode}', 'day').replaceAll('{page}', '1'));
  if (c.boardSlug) {
    const board = get<{ id: number }>('SELECT id FROM boards WHERE slug = $s', { s: c.boardSlug });
    if (!board) throw new HttpError(404, '没有这个吧');
    run('INSERT OR IGNORE INTO board_bots (board_id, bot_id, added_by, created_at) VALUES ($b, $bot, $by, $t)', { b: board.id, bot: botId, by: user.id, t: now() });
  }
  const { state } = readStore(b);
  writeStore(botId, c, state);
  return pixivPanel(user, botId, 'pending');
}

export async function fetchNow(user: SessionUser, botId: number) {
  pixivBot(user, botId);
  try {
    const added = await fetchRanking(botId);
    return { added, panel: pixivPanel(user, botId, 'pending') };
  } catch (e) {
    if (e instanceof FetchError) throw new HttpError(400, e.message);
    throw e;
  }
}

export function rejectItems(user: SessionUser, botId: number, ids: number[]) {
  pixivBot(user, botId);
  for (const id of ids) {
    run("UPDATE pixiv_items SET status = 'rejected', decided_at = $t WHERE id = $id AND bot_id = $b AND status = 'pending'", { t: now(), id, b: botId });
  }
  return pixivPanel(user, botId, 'pending');
}

const fill = (tpl: string, r: ItemRow) =>
  tpl
    .replaceAll('{mode}', MODE_NAME[r.mode as keyof typeof MODE_NAME] ?? r.mode)
    .replaceAll('{rank}', String(r.rank))
    .replaceAll('{title}', r.title)
    .replaceAll('{author}', r.author)
    .replaceAll('{url}', `https://www.pixiv.net/artworks/${r.illust_id}`)
    .replaceAll('{tags}', (JSON.parse(r.tags) as string[]).slice(0, 5).join(' '))
    .trim();

export const postSchema = z.object({
  ids: z.array(z.number().int()).min(1, '先选图').max(20, '一次最多 20 张'),
  /** each：一张一帖；one：合成一帖 */
  mode: z.enum(['each', 'one']),
  /** 合成一帖时的开头文字 */
  text: z.string().trim().max(1000).default(''),
});

/** 管理员通过：以机器人身份发到设置里的吧 */
export async function postItems(user: SessionUser, botId: number, raw: unknown) {
  const b = pixivBot(user, botId);
  const body = parse(postSchema, raw);
  const { config: c } = readStore(b);
  const board = c.boardSlug ? get<{ id: number; name: string }>('SELECT id, name FROM boards WHERE slug = $s', { s: c.boardSlug }) : undefined;
  if (!board) throw new HttpError(400, '先在设置里选要发到哪个吧');
  const rows = body.ids
    .map((id) => get<ItemRow>("SELECT * FROM pixiv_items WHERE id = $id AND bot_id = $b AND status = 'pending'", { id, b: botId }))
    .filter((r): r is ItemRow => !!r)
    .sort((x, y) => x.rank - y.rank);
  if (!rows.length) throw new HttpError(400, '选的图已经处理过了');
  if (body.mode === 'each' && rows.length > 10) throw new HttpError(400, '一张一帖一次最多 10 张，免得刷屏');
  const check = () => {
    const bot = botRow(botId);
    if (!bot || bot.disabled) throw new HttpError(400, '机器人已被停用');
  };
  const mark = (ids: number[], postId: number) => {
    for (const id of ids) run("UPDATE pixiv_items SET status = 'posted', post_id = $p, decided_at = $t WHERE id = $id", { p: postId, t: now(), id });
  };
  const posts: number[] = [];
  if (body.mode === 'one') {
    const head = body.text || `今天的 Pixiv ${MODE_NAME[c.mode]}精选`;
    const lines = rows.map((r) => `${r.rank}.《${r.title}》 画师：${r.author}  pixiv.net/artworks/${r.illust_id}`);
    const id = await createBotPost(botId, board.id, `${head}\n\n${lines.join('\n')}`, rows.map((r) => r.image), check, true);
    mark(rows.map((r) => r.id), id);
    posts.push(id);
  } else {
    for (const r of rows) {
      const id = await createBotPost(botId, board.id, fill(c.caption, r), [r.image], check, true);
      mark([r.id], id);
      posts.push(id);
    }
  }
  return { posts, board: c.boardSlug, panel: pixivPanel(user, botId, 'pending') };
}

/* ---------------- 定时 ---------------- */

let ticking = false;
async function tick() {
  if (ticking || publicMaintenance()) return;
  ticking = true;
  try {
    const t = now();
    // 过期：待审太久没人管
    for (const b of all<BotRow>("SELECT * FROM bots WHERE kind = 'pixiv'")) {
      const { config: c, state } = readStore(b);
      run(
        "UPDATE pixiv_items SET status = 'expired', decided_at = $t WHERE bot_id = $b AND status = 'pending' AND created_at < $cut",
        { t, b: b.user_id, cut: t - c.keepDays * 86_400_000 },
      );
      // 很久以前的记录删掉（只是用来去重，排行榜两个月后基本不会再出现同一张）
      run("DELETE FROM pixiv_items WHERE bot_id = $b AND status <> 'pending' AND created_at < $cut", { b: b.user_id, cut: t - 60 * 86_400_000 });
      if (b.disabled || !c.auto) continue;
      const today = dayOf(t);
      const hhmm = new Date(t + 8 * 3600_000).toISOString().slice(11, 16);
      if (state.autoDay === today || hhmm < c.time) continue;
      writeStore(b.user_id, c, { ...state, autoDay: today });
      try {
        const added = await fetchRanking(b.user_id);
        console.log(`[Pixiv] @${b.user_id} 取到 ${added} 张新图`);
      } catch (e) {
        console.error('[Pixiv] 自动取图失败', (e as Error).message);
      }
    }
  } finally {
    ticking = false;
  }
}

export function startPixiv() {
  setInterval(() => void tick(), 60_000).unref();
  setTimeout(() => void tick(), 20_000).unref();
}
