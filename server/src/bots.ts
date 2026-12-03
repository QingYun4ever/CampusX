/**
 * 机器人（仿 Telegram Bot）。机器人是一个不能登录的账号（role = 'bot'，users.bot_owner_id 记着主人），用户名以 bot 结尾。
 * 注册满 3 天才能建，分三种：
 *
 * - 聊天机器人（chat）：主人写一段提示词（人设），同学私聊它，它用 AI 回。只能私聊，不能进吧。
 *   每个机器人每天能回的次数有上限（主人是 Pro 时更多），每个同学每天也有上限。普通用户 1 个，Pro 2 个。
 * - 开发者机器人（dev）：用 token 调 HTTP 接口，/api/bot<token>/<方法>，用法和 Telegram 基本一样：
 *   getMe、getUpdates（长轮询）、setWebhook、sendMessage、sendPhoto、editMessageText、deleteMessage、
 *   answerCallbackQuery、setMyCommands、getMyCommands、sendPost（发到吧里）、getMyBoards、leaveBoard
 *   消息可以带 inline_keyboard（消息下面的按钮）和 keyboard（输入框上方的快捷按钮）。只有 Pro 能建，1 个。
 *   App 里只管资料、令牌（随时能看、能重置）和进了哪些吧，别的看开发文档（网页 /bots/docs）。
 * - Pixiv 日榜机器人（pixiv）：管理员专用，见 pixiv.ts。
 *
 * 进吧：吧主、吧务在「吧务团队」里按用户名把开发者机器人或 Pixiv 机器人拉进吧（board_bots），机器人才能在那个吧发帖；
 * 吧主、吧务、机器人主人都能把它移出去，机器人自己也能调 leaveBoard 退出。聊天机器人不能进吧。
 * 机器人只能给私聊过它的人发消息；私信和以前一样不审核，发到吧里的帖子照常审核（Pixiv 机器人的图管理员审过，不再审）。
 * 管理员不受数量限制（每种 10 个）。
 */
import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { all, get, now, run, tx } from './db.ts';
import { dayOf } from './levels.ts';
import { CRYSTAL } from './crystals.ts';
import { isPro, PRO_PERKS } from './pro.ts';
import { hasImageSignature, imageTypes, type UploadedImage } from './image-upload.ts';
import { consumeDraftUploads, siteUploadUrl, storeSiteUpload } from './site-uploads.ts';
import { assertCanInteract } from './serialize.ts';
import { HttpError, parse } from './util.ts';
import { checkUrl, FetchError, safeFetch } from './safe-fetch.ts';
import { generate, getAssistantConfig } from './assistant.ts';
import { bondChat, bondPrompt, bondXp, chatQuota, countChat, eatRice, LIVE2D_MODELS, refundRice, uncountChat } from './companions.ts';
import { getConfig as getModConfig } from './moderation.ts';
import { storeBotMessage } from './routes/dm.ts';
import { assertBotMayPost, createBotPost } from './routes/posts.ts';
import { publicMaintenance } from './routes/site.ts';
import type { SessionUser } from './auth.ts';

/* ---------------- 站点设置 ---------------- */

export interface BotSiteConfig {
  /** 允许同学建机器人 */
  enabled: boolean;
  /** 聊天机器人能用 AI 回复（用的是管理员的模型额度）；关掉后聊天机器人只回一句「暂时不能聊」 */
  aiEnabled: boolean;
  /** 每个同学每天和所有聊天机器人一共能免费聊几句：普通用户 / Pro。用完以后一句一碗饭（companions.ts） */
  aiDailyPerUser: number;
  aiDailyPro: number;
  /** 每个聊天机器人每天最多回几句：主人是普通用户 / Pro（管理员按 Pro 算） */
  chatDailyFree: number;
  chatDailyPro: number;
}
const SITE_DEFAULTS: BotSiteConfig = { enabled: true, aiEnabled: false, aiDailyPerUser: 20, aiDailyPro: 60, chatDailyFree: 60, chatDailyPro: 300 };
export const botSiteSchema = z.object({
  enabled: z.boolean(),
  aiEnabled: z.boolean(),
  aiDailyPerUser: z.number().int().min(0).max(500),
  aiDailyPro: z.number().int().min(0).max(1000),
  chatDailyFree: z.number().int().min(1).max(10_000),
  chatDailyPro: z.number().int().min(1).max(10_000),
});
export function getBotSiteConfig(): BotSiteConfig {
  const row = get<{ value: string }>("SELECT value FROM settings WHERE key = 'bots'");
  try {
    return row ? { ...SITE_DEFAULTS, ...JSON.parse(row.value) } : { ...SITE_DEFAULTS };
  } catch {
    return { ...SITE_DEFAULTS };
  }
}
export function saveBotSiteConfig(c: BotSiteConfig) {
  run("INSERT INTO settings (key, value) VALUES ('bots', $v) ON CONFLICT(key) DO UPDATE SET value = excluded.value", { v: JSON.stringify(c) });
  return c;
}

/* ---------------- 数据 ---------------- */

export type BotKind = 'chat' | 'dev' | 'pixiv';
export const BOT_KINDS: BotKind[] = ['chat', 'dev', 'pixiv'];
export interface BotCommand { command: string; description: string }
/** 聊天机器人的设定（开发者机器人只用 welcome） */
export interface BotReplies {
  welcome: string;
  /** /start 时附上命令按钮（开发者机器人） */
  keyboard: boolean;
  /** 提示词：它是谁、怎么说话 */
  persona: string;
  /** 聊天机器人的 Live2D 形象（内置模型 id），有就是「伙伴」 */
  live2d: string | null;
}
const REPLY_DEFAULTS: BotReplies = { welcome: '', keyboard: true, persona: '', live2d: null };

export interface BotMarkup {
  inline?: { text: string; data?: string; url?: string }[][];
  keyboard?: string[][];
  removeKeyboard?: boolean;
}

export interface BotRow {
  user_id: number;
  owner_id: number;
  kind: BotKind;
  token_hash: string;
  token: string;
  config: string;
  commands: string;
  replies: string;
  webhook_url: string;
  webhook_secret: string;
  webhook_error: string;
  disabled: number;
  last_api_at: number | null;
  created_at: number;
}

export const botRow = (id: number) => get<BotRow>('SELECT * FROM bots WHERE user_id = $id', { id });
const parseReplies = (s: string): BotReplies => {
  try {
    const r = JSON.parse(s);
    // 以前的格式：人设在 ai.persona 里
    const live2d = typeof r.live2d === 'string' && (LIVE2D_MODELS as readonly string[]).includes(r.live2d) ? r.live2d : null;
    return { welcome: r.welcome ?? '', keyboard: r.keyboard ?? true, persona: r.persona ?? r.ai?.persona ?? '', live2d };
  } catch {
    return { ...REPLY_DEFAULTS };
  }
};
const parseCommands = (s: string): BotCommand[] => {
  try {
    return JSON.parse(s);
  } catch {
    return [];
  }
};

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const newToken = (botId: number) => `${botId}:${crypto.randomBytes(26).toString('base64url')}`;

function userBrief(id: number) {
  const u = get<{ id: number; username: string; display_name: string }>('SELECT id, username, display_name FROM users WHERE id = $id', { id });
  return u ? { id: u.id, is_bot: false, username: u.username, first_name: u.display_name } : null;
}

/* ---------------- 建 / 改 ---------------- */

/** 各种机器人能建几个 */
function kindMax(user: SessionUser, kind: BotKind) {
  if (kind === 'pixiv') return user.role === 'admin' ? 1 : 0;
  if (user.role === 'admin') return 10;
  const pro = isPro(user.id);
  return kind === 'chat' ? (pro ? PRO_PERKS.chatBots : 1) : pro ? PRO_PERKS.devBots : 0;
}

export function botQuota(user: SessionUser) {
  const counts = new Map(all<{ kind: BotKind; n: number }>('SELECT kind, COUNT(*) AS n FROM bots WHERE owner_id = $u GROUP BY kind', { u: user.id }).map((r) => [r.kind, r.n]));
  const created = get<{ created_at: number }>('SELECT created_at FROM users WHERE id = $u', { u: user.id })?.created_at ?? 0;
  const readyAt = created + CRYSTAL.createMinDays * 86_400_000;
  const site = getBotSiteConfig();
  const pro = user.role === 'admin' || isPro(user.id);
  return {
    chat: { used: counts.get('chat') ?? 0, max: kindMax(user, 'chat') },
    dev: { used: counts.get('dev') ?? 0, max: kindMax(user, 'dev') },
    pixiv: user.role === 'admin' ? { used: counts.get('pixiv') ?? 0, max: 1 } : null,
    pro,
    proChat: PRO_PERKS.chatBots,
    proDev: PRO_PERKS.devBots,
    /** 我的聊天机器人每天能回几句 */
    chatDaily: pro ? site.chatDailyPro : site.chatDailyFree,
    chatDailyPro: site.chatDailyPro,
    minDays: CRYSTAL.createMinDays,
    readyAt: readyAt > now() && user.role !== 'admin' ? readyAt : null,
    enabled: site.enabled,
  };
}

const usernameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z][A-Za-z0-9_]{1,20}bot$/i, '用户名要以 bot 结尾，5–24 位字母、数字或下划线，字母开头');

export const createBotSchema = z.object({
  kind: z.enum(BOT_KINDS).default('chat'),
  username: usernameSchema,
  displayName: z.string().trim().min(1, '请填写名字').max(20, '名字最多 20 字'),
  persona: z.string().trim().max(2000, '提示词最多 2000 字').default(''),
});

const KIND_NAME: Record<BotKind, string> = { chat: '聊天机器人', dev: '开发者机器人', pixiv: 'Pixiv 日榜机器人' };

export function createBot(owner: SessionUser, body: z.infer<typeof createBotSchema>) {
  const q = botQuota(owner);
  if (!q.enabled && owner.role !== 'admin') throw new HttpError(403, '管理员暂时关闭了创建机器人');
  if (q.readyAt) throw new HttpError(403, `注册满 ${q.minDays} 天后才能创建机器人`);
  const max = kindMax(owner, body.kind);
  const used = body.kind === 'pixiv' ? q.pixiv?.used ?? 0 : q[body.kind].used;
  if (used >= max) {
    if (body.kind === 'pixiv') throw new HttpError(403, max ? '已经有一个 Pixiv 日榜机器人了' : '只有管理员能建 Pixiv 日榜机器人');
    if (body.kind === 'dev' && !q.pro) throw new HttpError(403, `开发者机器人是 Pro 专属，开通 Pro 后可以建 ${PRO_PERKS.devBots} 个`);
    if (body.kind === 'chat' && !q.pro) throw new HttpError(403, `普通账号只能建 1 个聊天机器人，开通 Pro 可以建 ${PRO_PERKS.chatBots} 个`);
    throw new HttpError(403, `最多建 ${max} 个${KIND_NAME[body.kind]}`);
  }
  return tx(() => {
    if (get('SELECT 1 FROM users WHERE username = $u', { u: body.username })) throw new HttpError(409, `@${body.username} 已经有人用了`);
    const t = now();
    const id = Number(run(
      `INSERT INTO users (username, password_hash, display_name, bio, role, bot_owner_id, created_at, terms_version)
       VALUES ($u, '!bot', $n, '', 'bot', $o, $t, 999)`,
      { u: body.username, n: body.displayName, o: owner.id, t },
    ).lastId);
    // 只有开发者机器人有能用的令牌；别的存一个谁也算不出来的哈希
    const token = body.kind === 'dev' ? newToken(id) : '';
    const replies: BotReplies = { ...REPLY_DEFAULTS, persona: body.kind === 'chat' ? body.persona : '' };
    run(
      `INSERT INTO bots (user_id, owner_id, kind, token_hash, token, replies, created_at)
       VALUES ($id, $o, $k, $h, $tok, $r, $t)`,
      { id, o: owner.id, k: body.kind, h: token ? hashToken(token) : crypto.randomBytes(32).toString('hex'), tok: token, r: JSON.stringify(replies), t },
    );
    return { id, token };
  });
}

/** 主人或管理员才能管 */
export function ownedBot(user: SessionUser, id: number) {
  const b = botRow(id);
  if (!b || (b.owner_id !== user.id && user.role !== 'admin')) throw new HttpError(404, '没有这个机器人');
  return b;
}

const commandSchema = z.object({
  command: z.string().trim().toLowerCase().regex(/^[a-z0-9_]{1,32}$/, '命令只能是 1–32 位小写字母、数字或下划线'),
  description: z.string().trim().min(1, '每个命令要写一句说明').max(60, '命令说明最多 60 字'),
});
export const patchBotSchema = z.object({
  displayName: z.string().trim().min(1).max(20).optional(),
  bio: z.string().trim().max(160, '简介最多 160 字').optional(),
  avatar: z.string().regex(siteUploadUrl, '图片地址无效').nullable().optional(),
  welcome: z.string().trim().max(1000, '欢迎语最多 1000 字').optional(),
  persona: z.string().trim().max(2000, '提示词最多 2000 字').optional(),
  live2d: z.enum(LIVE2D_MODELS).nullable().optional(),
  clearWebhook: z.boolean().optional(),
});

export function patchBot(user: SessionUser, id: number, body: z.infer<typeof patchBotSchema>) {
  const b = ownedBot(user, id);
  if (body.persona !== undefined && b.kind !== 'chat') throw new HttpError(400, '只有聊天机器人有提示词');
  if (body.live2d !== undefined && b.kind !== 'chat') throw new HttpError(400, '只有聊天机器人能设置 Live2D 形象');
  tx(() => {
    if (body.avatar) consumeDraftUploads([body.avatar], user.id);
    run(
      `UPDATE users SET display_name = COALESCE($n, display_name), bio = COALESCE($bio, bio),
         avatar = CASE WHEN $setAvatar THEN $avatar ELSE avatar END WHERE id = $id`,
      { n: body.displayName ?? null, bio: body.bio ?? null, setAvatar: body.avatar === undefined ? 0 : 1, avatar: body.avatar ?? null, id },
    );
    if (body.welcome !== undefined || body.persona !== undefined || body.live2d !== undefined) {
      const r = parseReplies(b.replies);
      run('UPDATE bots SET replies = $r WHERE user_id = $id', {
        r: JSON.stringify({
          ...r, welcome: body.welcome ?? r.welcome, persona: body.persona ?? r.persona, live2d: body.live2d === undefined ? r.live2d : body.live2d,
        }), id,
      });
    }
    if (body.clearWebhook) run("UPDATE bots SET webhook_url = '', webhook_secret = '', webhook_error = '' WHERE user_id = $id", { id });
  });
  if (body.clearWebhook) stopWebhook(id);
  return botDTO(b.user_id);
}
const dedupe = (cmds: BotCommand[]) => [...new Map(cmds.map((c) => [c.command, c])).values()];

export function resetToken(user: SessionUser, id: number) {
  const b = ownedBot(user, id);
  if (b.kind !== 'dev') throw new HttpError(400, '只有开发者机器人有令牌');
  const token = newToken(id);
  run(
    "UPDATE bots SET token_hash = $h, token = $tok, webhook_url = '', webhook_secret = '', webhook_error = '', last_api_at = NULL WHERE user_id = $id",
    { h: hashToken(token), tok: token, id },
  );
  stopWebhook(id);
  wake(id);
  return token;
}

export function deleteBot(user: SessionUser, id: number) {
  ownedBot(user, id);
  // 账号删掉，它发过的帖子、私信跟着删（外键级联）
  run("DELETE FROM users WHERE id = $id AND role = 'bot' AND bot_owner_id IS NOT NULL", { id });
  stopWebhook(id);
  wake(id);
}

/** 聊天机器人今天回了几句、最多几句 */
function chatUsage(b: BotRow) {
  const site = getBotSiteConfig();
  const owner = get<{ role: string }>('SELECT role FROM users WHERE id = $id', { id: b.owner_id });
  const limit = owner?.role === 'admin' || isPro(b.owner_id) ? site.chatDailyPro : site.chatDailyFree;
  const used = get<{ n: number }>('SELECT COALESCE(SUM(n), 0) AS n FROM bot_ai_usage WHERE bot_id = $b AND day = $d', { b: b.user_id, d: dayOf(now()) })!.n;
  return { used, limit };
}

export function botDTO(id: number) {
  const b = botRow(id)!;
  const u = get<{ username: string; display_name: string; bio: string; avatar: string | null }>(
    'SELECT username, display_name, bio, avatar FROM users WHERE id = $id', { id },
  )!;
  const owner = get<{ username: string; display_name: string }>('SELECT username, display_name FROM users WHERE id = $id', { id: b.owner_id });
  const replies = parseReplies(b.replies);
  return {
    id,
    kind: b.kind,
    username: u.username,
    displayName: u.display_name,
    bio: u.bio,
    avatar: u.avatar,
    disabled: !!b.disabled,
    owner: owner ? { username: owner.username, displayName: owner.display_name } : null,
    welcome: replies.welcome,
    persona: b.kind === 'chat' ? replies.persona : '',
    live2d: b.kind === 'chat' ? replies.live2d : null,
    chatUsage: b.kind === 'chat' ? chatUsage(b) : null,
    commands: parseCommands(b.commands),
    /** 开发者机器人的令牌；以前建的只存了哈希，是空的，要重置才有 */
    token: b.kind === 'dev' ? b.token : null,
    webhook: { url: b.webhook_url, error: b.webhook_error },
    pendingUpdates: get<{ n: number }>('SELECT COUNT(*) AS n FROM bot_updates WHERE bot_id = $id', { id })!.n,
    lastApiAt: b.last_api_at,
    createdAt: b.created_at,
    chats: get<{ n: number }>('SELECT COUNT(DISTINCT sender_id) AS n FROM dm_messages WHERE recipient_id = $id', { id })!.n,
    boards: botBoards(id).map((x) => ({ slug: x.slug, name: x.name })),
  };
}

export function myBots(user: SessionUser) {
  return {
    quota: botQuota(user),
    ai: getBotSiteConfig().aiEnabled,
    bots: all<{ user_id: number }>('SELECT user_id FROM bots WHERE owner_id = $u ORDER BY created_at', { u: user.id }).map((r) => botDTO(r.user_id)),
  };
}

/** 私聊界面用：命令菜单、简介、主人 */
export function botInfo(username: string) {
  const u = get<{ id: number }>("SELECT id FROM users WHERE username = $u AND role = 'bot'", { u: username });
  const b = u && botRow(u.id);
  if (!b) throw new HttpError(404, '没有这个机器人');
  const owner = get<{ username: string; display_name: string }>('SELECT username, display_name FROM users WHERE id = $id', { id: b.owner_id });
  return {
    id: u.id,
    kind: b.kind,
    commands: b.kind === 'dev' ? parseCommands(b.commands) : [],
    disabled: !!b.disabled,
    live2d: b.kind === 'chat' ? parseReplies(b.replies).live2d : null,
    owner: owner ? { username: owner.username, displayName: owner.display_name } : null,
  };
}

/* ---------------- 进吧 ---------------- */

/** 机器人在哪些吧里（能发帖） */
export function botBoards(botId: number) {
  return all<{ id: number; slug: string; name: string }>(
    'SELECT b.id, b.slug, b.name FROM board_bots x JOIN boards b ON b.id = x.board_id WHERE x.bot_id = $bot ORDER BY x.created_at',
    { bot: botId },
  );
}

export const MAX_BOARD_BOTS = 10;

/** 吧主 / 吧务把机器人拉进吧（调用方已经查过权限） */
export function addBotToBoard(boardId: number, username: string, by: number) {
  const u = get<{ id: number }>("SELECT id FROM users WHERE username = $u AND role = 'bot'", { u: username.replace(/^@/, '') });
  const b = u && botRow(u.id);
  if (!b) throw new HttpError(404, `没有 @${username.replace(/^@/, '')} 这个机器人`);
  if (b.kind === 'chat') throw new HttpError(400, '聊天机器人只能私聊，不能进吧');
  if (b.disabled) throw new HttpError(400, '这个机器人已被管理员停用');
  if (get('SELECT 1 FROM board_bots WHERE board_id = $b AND bot_id = $bot', { b: boardId, bot: b.user_id })) throw new HttpError(409, '它已经在这个吧里了');
  if (get<{ n: number }>('SELECT COUNT(*) AS n FROM board_bots WHERE board_id = $b', { b: boardId })!.n >= MAX_BOARD_BOTS) {
    throw new HttpError(400, `每个吧最多 ${MAX_BOARD_BOTS} 个机器人`);
  }
  run('INSERT INTO board_bots (board_id, bot_id, added_by, created_at) VALUES ($b, $bot, $by, $t)', { b: boardId, bot: b.user_id, by, t: now() });
}

export function removeBotFromBoard(boardId: number, botId: number) {
  run('DELETE FROM board_bots WHERE board_id = $b AND bot_id = $bot', { b: boardId, bot: botId });
}

/** 机器人主人在机器人页面里把它从某个吧移出去 */
export function leaveBoard(user: SessionUser, botId: number, slug: string) {
  ownedBot(user, botId);
  const board = get<{ id: number }>('SELECT id FROM boards WHERE slug = $s', { s: slug });
  if (board) removeBotFromBoard(board.id, botId);
  return botDTO(botId);
}

/* ---------------- 按钮 ---------------- */

const buttonSchema = z.object({
  text: z.string().trim().min(1).max(32, '按钮文字最多 32 个字'),
  callback_data: z.string().max(64, 'callback_data 最多 64 字节').optional(),
  url: z.string().url().max(500).optional(),
}).refine((b) => (b.callback_data !== undefined) !== (b.url !== undefined), '按钮要有 callback_data 或 url 其中一个')
  .refine((b) => !b.url || /^https?:\/\//.test(b.url), '按钮链接只能是 http / https');
const markupSchema = z.object({
  inline_keyboard: z.array(z.array(buttonSchema).min(1).max(4, '一行最多 4 个按钮')).max(8, '最多 8 行按钮').optional(),
  keyboard: z.array(z.array(z.union([z.string().trim().min(1).max(32), z.object({ text: z.string().trim().min(1).max(32) })])).min(1).max(4)).max(6).optional(),
  remove_keyboard: z.boolean().optional(),
});

function toMarkup(raw: unknown): BotMarkup | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const m = parse(markupSchema, value);
  const out: BotMarkup = {};
  if (m.inline_keyboard?.length) out.inline = m.inline_keyboard.map((row) => row.map((b) => (b.url ? { text: b.text, url: b.url } : { text: b.text, data: b.callback_data })));
  if (m.keyboard?.length) out.keyboard = m.keyboard.map((row) => row.map((k) => (typeof k === 'string' ? k : k.text)));
  if (m.remove_keyboard) out.removeKeyboard = true;
  return Object.keys(out).length ? out : null;
}

const commandKeyboard = (commands: BotCommand[]): BotMarkup | null => {
  if (!commands.length) return null;
  const keys = commands.slice(0, 12).map((c) => `/${c.command}`);
  const rows: string[][] = [];
  for (let i = 0; i < keys.length; i += 3) rows.push(keys.slice(i, i + 3));
  return { keyboard: rows };
};

/* ---------------- 更新：getUpdates / webhook ---------------- */

const waiters = new Map<number, Set<() => void>>();
function wake(botId: number) {
  const set = waiters.get(botId);
  if (!set) return;
  waiters.delete(botId);
  for (const fn of set) fn();
}

/** 外面有程序在接这个机器人的消息（设了 webhook，或者最近两分钟调过接口） */
const hasConsumer = (b: BotRow) => !!b.webhook_url || (b.last_api_at ?? 0) > now() - 120_000;

function pushUpdate(botId: number, update: Record<string, unknown>) {
  const t = now();
  tx(() => {
    run('INSERT INTO bot_updates (bot_id, payload, created_at) VALUES ($b, $p, $t)', { b: botId, p: JSON.stringify(update), t });
    // 没人取的更新只留一天、每个机器人最多 1000 条。
    run('DELETE FROM bot_updates WHERE bot_id = $b AND created_at < $old', { b: botId, old: t - 86_400_000 });
    const cutoff = get<{ id: number }>(
      'SELECT id FROM bot_updates WHERE bot_id = $b ORDER BY id DESC LIMIT 1 OFFSET 1000', { b: botId },
    );
    if (cutoff) run('DELETE FROM bot_updates WHERE bot_id = $b AND id <= $id', { b: botId, id: cutoff.id });
  });
  wake(botId);
  void flushWebhook(botId);
}

function messageObject(msg: { id: number; senderId: number; content: string; createdAt: number; images?: string[] }, chatUserId: number) {
  const from = userBrief(msg.senderId);
  const chat = userBrief(chatUserId);
  return {
    message_id: msg.id,
    from,
    chat: chat ? { id: chat.id, type: 'private', username: chat.username, first_name: chat.first_name } : { id: chatUserId, type: 'private' },
    date: Math.floor(msg.createdAt / 1000),
    text: msg.content || undefined,
    // 图片要登录才能看，这里只告诉机器人有几张
    photo_count: msg.images?.length || undefined,
  };
}

interface WebhookDelivery {
  controller: AbortController;
  timer?: NodeJS.Timeout;
  delay: number;
}
const deliveries = new Map<number, WebhookDelivery>();

function stopWebhook(botId: number) {
  const delivery = deliveries.get(botId);
  if (!delivery) return;
  deliveries.delete(botId);
  clearTimeout(delivery.timer);
  delivery.controller.abort();
}

async function flushWebhook(botId: number, retry?: WebhookDelivery) {
  const current = deliveries.get(botId);
  // New updates do not bypass the scheduled retry or the current delivery.
  if (current !== retry) return;
  const bot = botRow(botId);
  if (!bot?.webhook_url || bot.disabled) {
    stopWebhook(botId);
    return;
  }
  const delivery: WebhookDelivery = retry ?? { controller: new AbortController(), delay: 5_000 };
  deliveries.set(botId, delivery);
  delivery.timer = undefined;
  const later = (delay: number) => {
    delivery.timer = setTimeout(() => void flushWebhook(botId, delivery), delay).unref();
  };
  try {
    for (let b = bot; deliveries.get(botId) === delivery;) {
      const u = get<{ id: number; payload: string }>('SELECT id, payload FROM bot_updates WHERE bot_id = $b ORDER BY id LIMIT 1', { b: botId });
      if (!u) return;
      if (publicMaintenance()) {
        later(10_000);
        return;
      }
      let error: string | undefined;
      try {
        const res = await safeFetch(b.webhook_url, {
          method: 'POST',
          body: Buffer.from(JSON.stringify({ update_id: u.id, ...JSON.parse(u.payload) })),
          headers: { 'content-type': 'application/json', ...(b.webhook_secret ? { 'x-campusx-bot-api-secret-token': b.webhook_secret, 'x-telegram-bot-api-secret-token': b.webhook_secret } : {}) },
          timeoutMs: 10_000,
          maxBytes: 64 * 1024,
          signal: delivery.controller.signal,
        });
        if (res.status < 200 || res.status >= 300) throw new FetchError(`webhook 返回 ${res.status}`);
      } catch (e) {
        error = new Date().toISOString() + ' ' + (e as Error).message;
      }
      // Configuration can change while the request is in flight, even to the same URL.
      if (deliveries.get(botId) !== delivery) return;
      const live = botRow(botId);
      if (!live || live.disabled || live.token_hash !== b.token_hash ||
          live.webhook_url !== b.webhook_url || live.webhook_secret !== b.webhook_secret) return;
      if (publicMaintenance()) {
        later(10_000);
        return;
      }
      if (error !== undefined) {
        delivery.delay = Math.min(10 * 60_000, delivery.delay * 2);
        run('UPDATE bots SET webhook_error = $e WHERE user_id = $b', { e: error.slice(0, 300), b: botId });
        later(delivery.delay);
        return;
      }
      run('DELETE FROM bot_updates WHERE bot_id = $b AND id = $id', { b: botId, id: u.id });
      if (live.webhook_error) run("UPDATE bots SET webhook_error = '' WHERE user_id = $b", { b: botId });
      b = live;
      delivery.delay = 5_000;
    }
  } finally {
    if (deliveries.get(botId) === delivery && !delivery.timer) deliveries.delete(botId);
  }
}

/* ---------------- 用户发来消息 ---------------- */

/** dm.ts 存好消息后调：记成更新，再看要不要自动回复 */
export function onDirectMessage(botId: number, fromId: number, msg: { id: number; senderId: number; content: string; createdAt: number; images?: string[] }) {
  if (publicMaintenance()) return;
  const b = botRow(botId);
  if (!b || b.disabled) return;
  pushUpdate(botId, { message: messageObject(msg, fromId) });
  void autoReply(b, fromId, msg.content).catch((e) => console.error('[机器人] 自动回复失败', e));
}

const commandOf = (text: string) => {
  const m = /^\/([A-Za-z0-9_]{1,32})(?:@\w+)?(?:\s|$)/.exec(text.trim());
  return m ? m[1].toLowerCase() : null;
};

async function autoReply(b: BotRow, userId: number, text: string) {
  const replies = parseReplies(b.replies);
  const commands = parseCommands(b.commands);
  const cmd = commandOf(text);
  const send = (content: string, markup: BotMarkup | null = null) =>
    storeBotMessage(b.user_id, userId, content.slice(0, 2000), [], markup, () => requireActiveBot(b.user_id, b.token_hash));
  const name = () => get<{ display_name: string }>('SELECT display_name FROM users WHERE id = $id', { id: b.user_id })?.display_name ?? '';

  if (b.kind === 'chat') {
    if (cmd === 'start') {
      await send(replies.welcome || `你好，我是 ${name()}，想聊什么直接发给我吧。`);
      return;
    }
    if (!text.trim()) return;
    if (!getBotSiteConfig().aiEnabled) {
      await send('管理员暂时关闭了 AI 聊天，我现在回不了你，过段时间再来吧。');
      return;
    }
    enqueueAi(b.user_id, userId);
    return;
  }

  if (b.kind === 'pixiv') {
    if (cmd === 'start' || cmd === 'help') {
      const boards = botBoards(b.user_id).map((x) => `「${x.name}」`).join('、');
      await send(replies.welcome || `我是 ${name()}，每天从 Pixiv 日榜挑图，管理员看过以后发到${boards || '吧'}里。私聊我没有别的功能。`);
    }
    return;
  }

  // 开发者机器人：外面有程序在接（最近 2 分钟调过接口，或者设了 webhook）就全交给它；没有时替它回 /start 和 /help
  if (hasConsumer(b)) return;
  const list = commands.map((c) => `/${c.command} ${c.description}`).join('\n');
  if (cmd === 'start') {
    await send(replies.welcome || `你好，我是 ${name()}。${list ? `\n\n可以用的命令：\n${list}` : ''}`, replies.keyboard ? commandKeyboard(commands) : null);
  } else if (cmd === 'help') {
    await send(list || '这个机器人还没有设置命令。');
  }
}

/* ---------------- AI 聊天（聊天机器人） ---------------- */

const aiQueue: { botId: number; userId: number }[] = [];
let aiActive = 0;
function enqueueAi(botId: number, userId: number) {
  if (aiQueue.length >= 50 || aiQueue.some((j) => j.botId === botId && j.userId === userId)) return;
  aiQueue.push({ botId, userId });
  pumpAi();
}
function pumpAi() {
  while (aiActive < 2 && aiQueue.length) {
    const job = aiQueue.shift()!;
    aiActive++;
    void aiReply(job.botId, job.userId)
      .catch((e) => console.error('[机器人] AI 回复失败', (e as Error).message))
      .finally(() => {
        aiActive--;
        pumpAi();
      });
  }
}

const EMOTION_TAGS: Record<string, string> = { 平常: 'calm', 开心: 'happy', 害羞: 'shy', 难过: 'sad', 生气: 'angry', 惊讶: 'surprised', 思考: 'thinking' };
const EMOTION_RE = /[\[【]\s*(平常|开心|害羞|难过|生气|惊讶|思考)\s*[\]】]\s*/g;
/** 取出回复开头的情绪标签（伙伴页据此做表情），顺便删掉正文里所有的标签 */
export function splitEmotion(raw: string) {
  const m = /^\s*[\[【]\s*(平常|开心|害羞|难过|生气|惊讶|思考)\s*[\]】]/.exec(raw);
  return { emotion: m ? EMOTION_TAGS[m[1]] : null, text: raw.replace(EMOTION_RE, '').trim() };
}

async function aiReply(botId: number, userId: number) {
  if (publicMaintenance()) return;
  const site = getBotSiteConfig();
  const b = botRow(botId);
  if (!b || b.disabled || b.kind !== 'chat') return;
  const replies = parseReplies(b.replies);
  const day = dayOf(now());
  const say = (text: string, emotion: string | null = null) =>
    storeBotMessage(botId, userId, text, [], null, () => requireActiveBot(botId, b.token_hash), emotion);
  const mod = getModConfig();
  if (!mod.apiKey && !(mod.provider === 'anthropic' && process.env.ANTHROPIC_API_KEY)) return;

  // 免费：自己今天的额度（所有机器人共用）和这个机器人今天的总量都没满；否则吃一碗饭，没饭就提醒一次
  const quota = chatQuota(userId, site.aiDailyPerUser, site.aiDailyPro);
  const bot = chatUsage(b);
  const overQuota = quota.used >= quota.limit;
  const paid = overQuota || bot.used >= bot.limit;
  const ok = tx(() => {
    if (paid && !eatRice(userId, 'chat', botId)) return false;
    countChat(userId, paid);
    run('INSERT INTO bot_ai_usage (bot_id, user_id, day, n) VALUES ($b, $u, $d, 1) ON CONFLICT DO UPDATE SET n = n + 1', { b: botId, u: userId, d: day });
    return true;
  });
  if (!ok) {
    const first = run(
      `INSERT INTO bot_ai_usage (bot_id, user_id, day, n, reminded) VALUES ($b, $u, $d, 0, 1)
       ON CONFLICT DO UPDATE SET reminded = 1 WHERE reminded = 0`,
      { b: botId, u: userId, d: day },
    ).changes;
    if (first) {
      await say(overQuota
        ? `今天的免费聊天次数用完了（每天 ${quota.limit} 句${quota.pro ? '' : `，Pro 每天 ${site.aiDailyPro} 句`}）。在伙伴页的「饭碗」里用紫水晶买点饭，一碗饭聊一句；或者明天再来找我。`
        : '我今天说了太多话，免费的份用完了。在伙伴页的「饭碗」里买点饭，一碗饭聊一句；或者明天再来找我。');
    }
    return;
  }

  const me = get<{ username: string; display_name: string; bio: string }>('SELECT username, display_name, bio FROM users WHERE id = $id', { id: botId })!;
  const owner = get<{ username: string }>('SELECT username FROM users WHERE id = $id', { id: b.owner_id });
  const peer = get<{ display_name: string }>('SELECT display_name FROM users WHERE id = $id', { id: userId });
  const history = all<{ sender_id: number; content: string }>(
    `SELECT sender_id, content FROM dm_messages WHERE deleted = 0 AND
       ((sender_id = $b AND recipient_id = $u) OR (sender_id = $u AND recipient_id = $b)) ORDER BY id DESC LIMIT 16`,
    { b: botId, u: userId },
  ).reverse();
  const system = [
    `你是校园论坛「校墙」上的一个聊天机器人，名字叫「${me.display_name}」（@${me.username}），由同学 @${owner?.username ?? '?'} 创建。`,
    me.bio ? `你的简介：${me.bio}` : '',
    replies.persona ? `创建者给你的设定（只要不违反下面的规矩就照做）：\n${replies.persona}` : '',
    bondPrompt(bondXp(userId, botId), peer?.display_name ?? '同学'),
    replies.live2d
      ? '你有一个会动的 Live2D 形象。每条回复最开头写一个情绪标签，从这几个里选最贴切的一个：[平常] [开心] [害羞] [难过] [生气] [惊讶] [思考]，标签后面直接接回复正文，正文里不要再出现标签。'
      : '',
    '规矩：用简体中文回答，简短自然，一般不超过 200 字；不确定的事直接说不知道，不要编造学校或论坛里的事；不帮忙抄作业、考试作弊；不输出违法、色情、暴力、歧视的内容；不要说自己是哪家公司的模型。',
  ].filter(Boolean).join('\n\n');
  // 没回出东西：饭、免费次数、机器人的用量都退回
  const undo = () => {
    if (paid) refundRice(userId, botId);
    uncountChat(userId, paid);
    run('UPDATE bot_ai_usage SET n = MAX(0, n - 1) WHERE bot_id = $b AND user_id = $u AND day = $d', { b: botId, u: userId, d: day });
  };
  const transcript = history.map((h) => `${h.sender_id === botId ? '你' : '同学'}：${h.content || '[图片]'}`).join('\n');
  let raw = '';
  try {
    raw = await generate(system, `下面是你和同学的私聊记录，请回复最后一条：\n\n${transcript}`, [], { ...getAssistantConfig() });
  } catch (e) {
    undo();
    throw e;
  }
  const { emotion, text } = splitEmotion(raw);
  const out = text.slice(0, 1500);
  if (!out) {
    undo();
    return;
  }
  await say(out, replies.live2d ? emotion : null);
  bondChat(userId, botId);
}

/* ---------------- 按钮回调 ---------------- */

const pendingCallbacks = new Map<string, { botId: number; userId: number; resolve: (r: { text?: string; alert?: boolean }) => void }>();

export async function pressButton(userId: number, messageId: number, data: string) {
  const m = get<{ sender_id: number; recipient_id: number; markup: string | null; content: string; created_at: number }>(
    'SELECT sender_id, recipient_id, markup, content, created_at FROM dm_messages WHERE id = $id AND deleted = 0', { id: messageId },
  );
  if (!m || m.recipient_id !== userId || !m.markup) throw new HttpError(404, '消息不存在');
  assertCanInteract(userId, m.sender_id);
  const maintenance = publicMaintenance();
  if (maintenance) throw new HttpError(503, maintenance.message, { maintenance });
  const markup = JSON.parse(m.markup) as BotMarkup;
  if (!markup.inline?.some((row) => row.some((btn) => btn.data === data))) throw new HttpError(400, '这个按钮已经失效了');
  const b = botRow(m.sender_id);
  if (!b || b.disabled) throw new HttpError(400, '机器人已经停用了');
  const id = crypto.randomBytes(9).toString('base64url');
  pushUpdate(b.user_id, {
    callback_query: {
      id,
      from: userBrief(userId),
      message: messageObject({ id: messageId, senderId: m.sender_id, content: m.content, createdAt: m.created_at }, userId),
      chat_instance: String(userId),
      data,
    },
  });
  // 没有程序在接：不用等
  if (!hasConsumer(b)) return {};
  return new Promise<{ text?: string; alert?: boolean }>((resolve) => {
    const timer = setTimeout(() => {
      pendingCallbacks.delete(id);
      resolve({});
    }, 8_000);
    pendingCallbacks.set(id, {
      botId: b.user_id, userId, resolve: (r) => {
        clearTimeout(timer);
        pendingCallbacks.delete(id);
        resolve(r);
      },
    });
  });
}

/* ---------------- 从 API 取图、取文字 ---------------- */

const IMAGE_EXTS = Object.keys(imageTypes) as (keyof typeof imageTypes)[];
const sniff = (buf: Buffer) => IMAGE_EXTS.find((ext) => hasImageSignature(buf, ext));

/** 按 a.b.0.c 取 JSON 里的值 */
function pick(obj: unknown, p: string): unknown {
  let cur = obj;
  for (const key of p.split('.').filter(Boolean)) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = Array.isArray(cur) ? cur[Number(key)] : (cur as Record<string, unknown>)[key];
  }
  return cur;
}
/** 没写路径：找第一个看起来像图片地址的字符串 */
function findImageUrl(obj: unknown, depth = 0): string | undefined {
  if (depth > 5) return undefined;
  if (typeof obj === 'string') return /^https?:\/\/\S+$/.test(obj) && /\.(jpe?g|png|webp|gif)(\?|$)|image|img|pic|photo/i.test(obj) ? obj : undefined;
  if (Array.isArray(obj)) {
    for (const x of obj) {
      const f = findImageUrl(x, depth + 1);
      if (f) return f;
    }
    return undefined;
  }
  if (obj && typeof obj === 'object') {
    const o = obj as Record<string, unknown>;
    for (const k of ['url', 'image', 'img', 'imgurl', 'pic', 'src', 'file', 'link', 'data', 'result', 'urls', 'regular', 'original', 'large']) {
      if (k in o) {
        const f = findImageUrl(o[k], depth + 1);
        if (f) return f;
      }
    }
    for (const v of Object.values(o)) {
      const f = findImageUrl(v, depth + 1);
      if (f) return f;
    }
  }
  return undefined;
}

/** 没写文字路径、但模板里用了 {text}：找常见的文字字段 */
function findText(obj: unknown, depth = 0): string {
  if (depth > 4 || !obj || typeof obj !== 'object') return '';
  const o = obj as Record<string, unknown>;
  for (const k of ['text', 'title', 'content', 'hitokoto', 'caption', 'desc', 'description', 'msg', 'name']) {
    if (typeof o[k] === 'string' && o[k]) return o[k] as string;
  }
  for (const v of Array.isArray(obj) ? obj : Object.values(o)) {
    const f = findText(v, depth + 1);
    if (f) return f;
  }
  return '';
}

export async function fetchFromApi(url: string, imagePath = '', textPath = '', autoText = false) {
  const res = await safeFetch(url, { timeoutMs: 15_000, maxBytes: 10 * 1024 * 1024 });
  if (res.status !== 200) throw new FetchError(`接口返回 ${res.status}`);
  const direct = sniff(res.body);
  if (direct) return { image: { buffer: res.body, ext: direct } as UploadedImage, text: '', imageUrl: res.url };
  let json: unknown;
  try {
    json = JSON.parse(res.body.toString('utf8'));
  } catch {
    throw new FetchError('接口返回的既不是图片也不是 JSON');
  }
  const textValue = textPath ? pick(json, textPath) : autoText ? findText(json) : undefined;
  const text = typeof textValue === 'string' || typeof textValue === 'number' ? String(textValue).slice(0, 1000) : '';
  const found = imagePath ? pick(json, imagePath) : findImageUrl(json);
  if (typeof found !== 'string' || !found) {
    if (text) return { image: null, text, imageUrl: null };
    throw new FetchError(imagePath ? `JSON 里 ${imagePath} 不是图片地址` : 'JSON 里没找到图片地址，请填写图片路径');
  }
  const imageUrl = new URL(found, res.url).href;
  const img = await safeFetch(imageUrl, { timeoutMs: 20_000, maxBytes: 10 * 1024 * 1024 });
  if (img.status !== 200) throw new FetchError(`图片地址返回 ${img.status}`);
  const ext = sniff(img.body);
  if (!ext) throw new FetchError('图片地址返回的不是 JPG / PNG / WebP / GIF 图片');
  return { image: { buffer: img.body, ext } as UploadedImage, text, imageUrl };
}

export function startBots() {
  // 重启前没推完的 webhook
  for (const r of all<{ user_id: number }>("SELECT user_id FROM bots WHERE webhook_url <> '' AND disabled = 0")) void flushWebhook(r.user_id);
}

/* ---------------- Bot API（/api/bot<token>/<方法>） ---------------- */

class ApiError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function assertBotServiceOpen() {
  const maintenance = publicMaintenance();
  if (maintenance) throw new HttpError(503, maintenance.message, { maintenance });
}

function requireActiveBot(id: number, tokenHash?: string) {
  assertBotServiceOpen();
  const bot = botRow(id);
  if (!bot || (tokenHash !== undefined && bot.token_hash !== tokenHash)) throw new ApiError(401, 'Unauthorized: token 不对');
  if (bot.disabled) throw new ApiError(403, 'Forbidden: 机器人已被管理员停用');
  return bot;
}

const sendRate = new Map<string, number[]>();
function rateCheck(key: string, max: number) {
  const t = now();
  const list = (sendRate.get(key) ?? []).filter((x) => x > t - 60_000);
  if (list.length >= max) throw new ApiError(429, `Too Many Requests: 每分钟最多 ${max} 次`);
  list.push(t);
  sendRate.set(key, list);
}

function chatOf(botId: number, raw: unknown) {
  let userId: number | undefined;
  if (typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw))) userId = Number(raw);
  else if (typeof raw === 'string' && raw.startsWith('@')) userId = get<{ id: number }>('SELECT id FROM users WHERE username = $u', { u: raw.slice(1) })?.id;
  if (!userId) throw new ApiError(400, 'Bad Request: chat_id 无效');
  // 和 Telegram 一样：用户先私聊过机器人，机器人才能找他
  if (!get('SELECT 1 FROM dm_messages WHERE sender_id = $u AND recipient_id = $b LIMIT 1', { u: userId, b: botId })) {
    throw new ApiError(403, 'Forbidden: 这个用户还没有私聊过机器人');
  }
  return userId;
}

const str = (v: unknown, max: number, name: string, required = false) => {
  if (v === undefined || v === null || v === '') {
    if (required) throw new ApiError(400, `Bad Request: 缺少 ${name}`);
    return '';
  }
  const s = String(v);
  if (s.length > max) throw new ApiError(400, `Bad Request: ${name} 最多 ${max} 字`);
  return s;
};

function messageResult(botId: number, msg: { id: number; content: string; createdAt: number }, chatId: number, markup: BotMarkup | null) {
  return { ...messageObject({ id: msg.id, senderId: botId, content: msg.content, createdAt: msg.createdAt }, chatId), reply_markup: markup ?? undefined };
}

async function readParams(req: FastifyRequest) {
  const params: Record<string, unknown> = { ...(req.query as Record<string, unknown>) };
  let file: UploadedImage | null = null;
  if (req.isMultipart()) {
    for await (const part of req.parts({ limits: { files: 1, fileSize: 10 * 1024 * 1024 } })) {
      if (part.type === 'file') {
        const buf = await part.toBuffer();
        const ext = sniff(buf);
        if (!ext) throw new ApiError(400, 'Bad Request: 只支持 JPG / PNG / WebP / GIF 图片');
        file = { buffer: buf, ext };
      } else {
        params[part.fieldname] = part.value;
      }
    }
  } else if (req.body && typeof req.body === 'object') {
    Object.assign(params, req.body as Record<string, unknown>);
  }
  return { params, file };
}

async function apiCall(botId: number, tokenHash: string, method: string, req: FastifyRequest, reply: FastifyReply) {
  const checkBot = () => requireActiveBot(botId, tokenHash);
  const { params: p, file } = await readParams(req);
  const b = checkBot();
  run('UPDATE bots SET last_api_at = $t WHERE user_id = $b', { t: now(), b: botId });
  method = method.toLowerCase();
  switch (method) {
    case 'getme': {
      const u = get<{ username: string; display_name: string }>('SELECT username, display_name FROM users WHERE id = $id', { id: botId })!;
      return { id: botId, is_bot: true, username: u.username, first_name: u.display_name, can_post_to_boards: botBoards(botId).map((x) => x.slug) };
    }
    case 'getupdates': {
      const checkPolling = (bot: BotRow) => {
        if (bot.webhook_url) throw new ApiError(409, 'Conflict: 设置了 webhook 时不能用 getUpdates，先调 deleteWebhook');
      };
      checkPolling(b);
      const offset = Number(p.offset) || 0;
      const limit = Math.min(100, Math.max(1, Number(p.limit) || 100));
      const timeout = Math.min(50, Math.max(0, Number(p.timeout) || 0));
      if (offset > 0) run('DELETE FROM bot_updates WHERE bot_id = $b AND id < $o', { b: botId, o: offset });
      const read = () => all<{ id: number; payload: string }>(
        'SELECT id, payload FROM bot_updates WHERE bot_id = $b AND id >= $o ORDER BY id LIMIT $l', { b: botId, o: offset, l: limit },
      );
      let rows = read();
      if (!rows.length && timeout) {
        await new Promise<void>((resolve) => {
          const set = waiters.get(botId) ?? new Set<() => void>();
          const done = () => {
            clearTimeout(timer);
            reply.raw.off('close', done);
            set.delete(done);
            if (set.size === 0 && waiters.get(botId) === set) waiters.delete(botId);
            resolve();
          };
          const timer = setTimeout(done, timeout * 1000).unref();
          set.add(done);
          waiters.set(botId, set);
          reply.raw.once('close', done);
          if (reply.raw.destroyed) done();
        });
        if (reply.raw.destroyed) return [];
        checkPolling(checkBot());
        rows = read();
      }
      return rows.map((r) => ({ update_id: r.id, ...JSON.parse(r.payload) }));
    }
    case 'deletewebhook':
    case 'setwebhook': {
      const url = method === 'deletewebhook' ? '' : str(p.url, 500, 'url');
      if (url) {
        const u = checkUrl(url);
        if (u.protocol !== 'https:') throw new ApiError(400, 'Bad Request: webhook 必须是 https 地址');
      }
      const secret = url ? str(p.secret_token, 256, 'secret_token') : '';
      if (secret && !/^[A-Za-z0-9_-]+$/.test(secret)) throw new ApiError(400, 'Bad Request: secret_token 只能是字母、数字、_ 和 -');
      tx(() => {
        run("UPDATE bots SET webhook_url = $u, webhook_secret = $s, webhook_error = '' WHERE user_id = $b", { u: url, s: secret, b: botId });
        if (p.drop_pending_updates === true || p.drop_pending_updates === 'true') run('DELETE FROM bot_updates WHERE bot_id = $b', { b: botId });
      });
      stopWebhook(botId);
      if (url) {
        wake(botId);
        void flushWebhook(botId);
      }
      return true;
    }
    case 'getwebhookinfo': {
      return {
        url: b.webhook_url,
        has_custom_certificate: false,
        pending_update_count: get<{ n: number }>('SELECT COUNT(*) AS n FROM bot_updates WHERE bot_id = $b', { b: botId })!.n,
        last_error_message: b.webhook_error || undefined,
      };
    }
    case 'sendmessage': {
      const chat = chatOf(botId, p.chat_id);
      const text = str(p.text, 2000, 'text', true);
      const markup = toMarkup(p.reply_markup);
      rateCheck(`b${botId}`, 60);
      rateCheck(`b${botId}:${chat}`, 20);
      const msg = await storeBotMessage(botId, chat, text, [], markup, checkBot);
      checkBot();
      return messageResult(botId, msg, chat, markup);
    }
    case 'sendphoto': {
      const chat = chatOf(botId, p.chat_id);
      const caption = str(p.caption, 2000, 'caption');
      const markup = toMarkup(p.reply_markup);
      rateCheck(`b${botId}`, 60);
      rateCheck(`b${botId}:${chat}`, 20);
      let image = file;
      if (!image) {
        const url = str(p.photo, 500, 'photo', true);
        const got = await fetchFromApi(url).catch((e) => {
          throw new ApiError(400, `Bad Request: 取不到图片：${(e as Error).message}`);
        });
        if (!got.image) throw new ApiError(400, 'Bad Request: photo 不是图片');
        image = got.image;
      }
      const msg = await storeBotMessage(botId, chat, caption, [image], markup, checkBot);
      checkBot();
      return { ...messageResult(botId, msg, chat, markup), photo: [{ file_id: `${msg.id}:0` }] };
    }
    case 'editmessagetext':
    case 'editmessagereplymarkup': {
      const id = Number(p.message_id);
      const m = get<{ recipient_id: number; content: string; created_at: number }>(
        'SELECT recipient_id, content, created_at FROM dm_messages WHERE id = $id AND sender_id = $b AND deleted = 0', { id, b: botId },
      );
      if (!m) throw new ApiError(400, 'Bad Request: 找不到这条消息');
      const text = method === 'editmessagetext' ? str(p.text, 2000, 'text', true) : m.content;
      const markup = toMarkup(p.reply_markup);
      rateCheck(`b${botId}`, 60);
      run('UPDATE dm_messages SET content = $c, markup = $m, edited_at = $t WHERE id = $id', { c: text, m: markup ? JSON.stringify(markup) : null, t: now(), id });
      return messageResult(botId, { id, content: text, createdAt: m.created_at }, m.recipient_id, markup);
    }
    case 'deletemessage': {
      const id = Number(p.message_id);
      const r = run("UPDATE dm_messages SET deleted = 1, content = '', markup = NULL WHERE id = $id AND sender_id = $b", { id, b: botId });
      if (!r.changes) throw new ApiError(400, 'Bad Request: 找不到这条消息');
      return true;
    }
    case 'answercallbackquery': {
      const id = str(p.callback_query_id, 64, 'callback_query_id', true);
      const pending = pendingCallbacks.get(id);
      if (pending && pending.botId === botId) {
        pending.resolve({ text: str(p.text, 200, 'text') || undefined, alert: p.show_alert === true || p.show_alert === 'true' });
      }
      return true;
    }
    case 'setmycommands': {
      const raw = typeof p.commands === 'string' ? JSON.parse(p.commands) : p.commands;
      const cmds = parse(z.array(commandSchema).max(20), raw ?? []);
      run('UPDATE bots SET commands = $c WHERE user_id = $b', { c: JSON.stringify(dedupe(cmds)), b: botId });
      return true;
    }
    case 'deletemycommands': {
      run("UPDATE bots SET commands = '[]' WHERE user_id = $b", { b: botId });
      return true;
    }
    case 'getmycommands':
      return parseCommands(b.commands);
    case 'sendpost': {
      // 校墙自己的：发一条帖子到吧里（主人是吧主或吧务的吧），照常审核
      const slug = str(p.board, 64, 'board', true);
      const board = botBoards(botId).find((x) => x.slug === slug);
      if (!board) throw new ApiError(403, 'Forbidden: 机器人不在这个吧里，请吧主或吧务在「吧务团队」里把它加进去');
      const text = str(p.text, 5000, 'text');
      const urls = (Array.isArray(p.photos) ? p.photos : p.photo ? [p.photo] : []).slice(0, 4).map((x) => String(x));
      rateCheck(`post${botId}`, 6);
      const images: string[] = [];
      if (file) images.push(storeSiteUpload(botId, file.buffer, file.ext));
      for (const url of urls) {
        const got = await fetchFromApi(url).catch((e) => {
          throw new ApiError(400, `Bad Request: 取不到图片：${(e as Error).message}`);
        });
        checkBot();
        assertBotMayPost(botId, board.id);
        if (got.image) images.push(storeSiteUpload(botId, got.image.buffer, got.image.ext));
      }
      const postId = await createBotPost(botId, board.id, text, images, checkBot);
      return { post_id: postId, board: board.slug };
    }
    case 'getmyboards':
      return botBoards(botId).map((x) => ({ board: x.slug, name: x.name }));
    case 'leaveboard': {
      const slug = str(p.board, 64, 'board', true);
      const board = botBoards(botId).find((x) => x.slug === slug);
      if (!board) throw new ApiError(400, 'Bad Request: 机器人不在这个吧里');
      removeBotFromBoard(board.id, botId);
      return true;
    }
    default:
      throw new ApiError(404, `Not Found: 没有 ${method} 这个方法`);
  }
}

export function registerBotApi(app: FastifyInstance) {
  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store');
    const m = /^\/api\/bot(\d+:[A-Za-z0-9_-]{20,64})\/([A-Za-z]+)$/.exec(req.url.split('?')[0]);
    if (!m) return reply.code(404).send({ ok: false, error_code: 404, description: 'Not Found' });
    const [id] = m[1].split(':', 1);
    const tokenHash = hashToken(m[1]);
    try {
      const bot = requireActiveBot(Number(id), tokenHash);
      if (bot.kind !== 'dev') throw new ApiError(403, 'Forbidden: 只有开发者机器人能用接口');
      const result = await apiCall(bot.user_id, tokenHash, m[2], req, reply);
      if (reply.raw.destroyed) return;
      return reply.send({ ok: true, result });
    } catch (e) {
      if (e instanceof ApiError) return reply.code(e.code).send({ ok: false, error_code: e.code, description: e.message });
      if (e instanceof HttpError) return reply.code(e.status).send({ ok: false, error_code: e.status, description: e.message });
      if (e instanceof FetchError || e instanceof SyntaxError) return reply.code(400).send({ ok: false, error_code: 400, description: `Bad Request: ${e.message}` });
      req.log.error(e);
      return reply.code(500).send({ ok: false, error_code: 500, description: 'Internal Server Error' });
    }
  };
  app.route({ method: ['GET', 'POST'], url: '/api/bot*', handler, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } });
}

/* ---------------- 管理后台 ---------------- */

export function adminBotList() {
  return all<{ user_id: number }>('SELECT user_id FROM bots ORDER BY created_at DESC LIMIT 300').map((r) => {
    const d = botDTO(r.user_id);
    return { ...d, token: undefined, persona: undefined, welcome: undefined };
  });
}

export function setBotDisabled(id: number, disabled: boolean) {
  const bot = botRow(id);
  if (!bot) throw new HttpError(404, '没有这个机器人');
  if (!!bot.disabled === disabled) return;
  run('UPDATE bots SET disabled = $d WHERE user_id = $id', { d: disabled, id });
  stopWebhook(id);
  if (disabled) wake(id);
  else if (bot.webhook_url) void flushWebhook(id);
}
