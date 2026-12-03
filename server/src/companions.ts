/**
 * 伙伴：带 Live2D 形象的聊天机器人，加上「饭碗」和养成。
 *
 * - 饭：用紫水晶买（RICE_PACKS）。每人每天和聊天机器人聊天有免费额度（所有机器人共用，Pro 更多），
 *   用完后每聊一句吃一碗饭；Kirk 的每日次数用完后也是一次一碗。没饭了只提醒一次。
 * - 亲密度：每个同学和每个伙伴单独算。聊天、摸头、喂饭、每天来看看都加，有每日上限。
 *   等级会写进伙伴的提示词（越熟说话越亲近），也解锁小屋的家具。
 * - 小屋：每个同学和每个伙伴各一间，按等级解锁家具，家具加舒适度，舒适度高每天来看看时多加亲密度。
 * - 主人分成：别人在你的伙伴身上花的饭，每碗给主人 1 颗紫水晶（每天最多 100 颗）。一碗饭至少花 1.6 颗，自己刷不划算。
 *
 * 这里的写操作都不开事务，调用方负责（路由里用 tx 包起来）。
 */
import { z } from 'zod';
import { all, get, now, run, tx } from './db.ts';
import { dayOf } from './levels.ts';
import { record, spend, sumToday } from './crystals.ts';
import { isPro } from './pro.ts';
import { HttpError } from './util.ts';
import type { SessionUser } from './auth.ts';

/** 内置 Live2D 形象（前端 web/src/live2d/catalog.ts 里有同样的列表） */
export const LIVE2D_MODELS = ['hiyori', 'haru', 'mao', 'natori', 'rice', 'mark', 'wanko'] as const;

export const RICE_PACKS = [
  { n: 10, price: 20 },
  { n: 50, price: 90 },
  { n: 120, price: 200 },
] as const;
export const OWNER_SHARE = { perRice: 1, dailyCap: 100 };

export const BOND = {
  chatXp: 1,
  chatXpDailyCap: 30,
  patXp: 2,
  patsPerDay: 3,
  feedXp: 5,
  feedsPerDay: 20,
};
const LEVEL_XP = [0, 10, 30, 60, 100, 160, 240, 350, 500, 700];
const TITLES = ['初次见面', '认识了', '聊得来', '朋友', '好朋友', '亲密', '挚友', '知心', '形影不离', '最好的伙伴'];

export function levelOf(xp: number) {
  let level = 1;
  while (level < LEVEL_XP.length && xp >= LEVEL_XP[level]) level++;
  return {
    level,
    title: TITLES[level - 1],
    xp,
    /** 本级起点、下一级要多少（满级时 null） */
    from: LEVEL_XP[level - 1],
    next: level < LEVEL_XP.length ? LEVEL_XP[level] : null,
  };
}

/** 写进提示词的关系说明 */
export function bondPrompt(xp: number, name: string) {
  const { level, title } = levelOf(xp);
  const tone =
    level <= 2 ? '你们刚认识，友好、有礼貌，不要装熟。'
    : level <= 4 ? '你们已经聊过不少了，可以轻松随意一点。'
    : level <= 7 ? '你们是朋友了，说话自然亲近，可以开玩笑，记得关心对方。'
    : '你们是非常亲密的伙伴，语气温暖亲昵，但始终保持健康的友谊分寸。';
  return `和你聊天的同学叫「${name}」，你们的亲密度是 Lv${level}「${title}」。${tone}`;
}

/* ---------------- 小屋 ---------------- */

export type Slot = 'theme' | 'wall' | 'window' | 'left' | 'right' | 'desk' | 'rug';
export const SLOTS: Slot[] = ['theme', 'wall', 'window', 'left', 'right', 'desk', 'rug'];
export interface Furniture { id: string; slot: Slot; name: string; emoji: string; level: number; comfort: number }
export const FURNITURE: Furniture[] = [
  { id: 'cream', slot: 'theme', name: '奶油墙纸', emoji: '', level: 1, comfort: 0 },
  { id: 'mint', slot: 'theme', name: '薄荷墙纸', emoji: '', level: 3, comfort: 2 },
  { id: 'sakura', slot: 'theme', name: '樱花墙纸', emoji: '', level: 5, comfort: 3 },
  { id: 'night', slot: 'theme', name: '星夜墙纸', emoji: '', level: 7, comfort: 4 },
  { id: 'ocean', slot: 'theme', name: '海底墙纸', emoji: '', level: 9, comfort: 5 },
  { id: 'frame', slot: 'wall', name: '小画框', emoji: '🖼️', level: 2, comfort: 2 },
  { id: 'clock', slot: 'wall', name: '挂钟', emoji: '🕰️', level: 4, comfort: 3 },
  { id: 'lantern', slot: 'wall', name: '灯笼', emoji: '🏮', level: 6, comfort: 4 },
  { id: 'star', slot: 'wall', name: '星星', emoji: '🌟', level: 8, comfort: 5 },
  { id: 'sun', slot: 'window', name: '晴天', emoji: '☀️', level: 1, comfort: 1 },
  { id: 'rainbow', slot: 'window', name: '彩虹', emoji: '🌈', level: 3, comfort: 2 },
  { id: 'moon', slot: 'window', name: '月亮', emoji: '🌙', level: 5, comfort: 3 },
  { id: 'snow', slot: 'window', name: '下雪', emoji: '❄️', level: 7, comfort: 4 },
  { id: 'fireworks', slot: 'window', name: '烟花', emoji: '🎆', level: 9, comfort: 5 },
  { id: 'plant', slot: 'left', name: '盆栽', emoji: '🪴', level: 1, comfort: 1 },
  { id: 'books', slot: 'left', name: '书堆', emoji: '📚', level: 3, comfort: 2 },
  { id: 'guitar', slot: 'left', name: '吉他', emoji: '🎸', level: 6, comfort: 4 },
  { id: 'tree', slot: 'left', name: '圣诞树', emoji: '🎄', level: 9, comfort: 5 },
  { id: 'bear', slot: 'right', name: '小熊', emoji: '🧸', level: 2, comfort: 2 },
  { id: 'sofa', slot: 'right', name: '沙发', emoji: '🛋️', level: 4, comfort: 3 },
  { id: 'piano', slot: 'right', name: '钢琴', emoji: '🎹', level: 7, comfort: 5 },
  { id: 'fish', slot: 'right', name: '大肥鱼抱枕', emoji: '🐟', level: 10, comfort: 6 },
  { id: 'tea', slot: 'desk', name: '热茶', emoji: '🍵', level: 1, comfort: 1 },
  { id: 'cake', slot: 'desk', name: '蛋糕', emoji: '🍰', level: 3, comfort: 2 },
  { id: 'onigiri', slot: 'desk', name: '饭团', emoji: '🍙', level: 5, comfort: 3 },
  { id: 'gift', slot: 'desk', name: '礼物', emoji: '🎁', level: 8, comfort: 4 },
  { id: 'round', slot: 'rug', name: '圆地毯', emoji: '', level: 2, comfort: 2 },
  { id: 'starry', slot: 'rug', name: '星星地毯', emoji: '', level: 6, comfort: 3 },
];
const FURNITURE_BY_ID = new Map(FURNITURE.map((f) => [f.id, f]));
/** 新小屋的默认摆设 */
const DEFAULT_ROOM: Partial<Record<Slot, string>> = { theme: 'cream', window: 'sun', left: 'plant', desk: 'tea' };

function parseRoom(s: string): Partial<Record<Slot, string>> {
  try {
    const r = JSON.parse(s) as Record<string, string>;
    return Object.keys(r).length ? r : { ...DEFAULT_ROOM };
  } catch {
    return { ...DEFAULT_ROOM };
  }
}
const comfortOf = (room: Partial<Record<Slot, string>>) =>
  Object.values(room).reduce((n, id) => n + (FURNITURE_BY_ID.get(id ?? '')?.comfort ?? 0), 0);
/** 每天第一次来看看加的亲密度 */
const visitXp = (comfort: number) => Math.min(5, 1 + Math.floor(comfort / 8));

export const roomSchema = z.partialRecord(z.enum(SLOTS as [Slot, ...Slot[]]), z.string().max(20).nullable());

/* ---------------- 饭碗 ---------------- */

export const riceOf = (userId: number) => get<{ n: number }>('SELECT rice AS n FROM users WHERE id = $u', { u: userId })?.n ?? 0;

function addRice(userId: number, delta: number, kind: string, botId: number | null = null) {
  run('UPDATE users SET rice = rice + $d WHERE id = $u', { d: delta, u: userId });
  return Number(run('INSERT INTO rice_log (user_id, delta, kind, bot_id, created_at) VALUES ($u, $d, $k, $b, $t)', {
    u: userId, d: delta, k: kind, b: botId, t: now(),
  }).lastId);
}

export const buyRiceSchema = z.object({ pack: z.number().int().min(0).max(RICE_PACKS.length - 1), price: z.number().int() });
export function buyRice(userId: number, body: z.infer<typeof buyRiceSchema>) {
  const pack = RICE_PACKS[body.pack];
  if (pack.price !== body.price) throw new HttpError(409, '价格变了，请刷新后再买');
  const id = addRice(userId, pack.n, 'buy');
  // rice_log 的 id 可能被复用（删用户会级联删记录），流水编号再带上时间，保证不撞
  spend(userId, 'rice', `${id}@${now()}`, pack.price);
  return { rice: riceOf(userId) };
}

/**
 * 吃一碗饭（聊天超额、Kirk 超额、喂饭）。没饭返回 false。
 * 吃在别人的伙伴身上时给主人分成。
 */
export function eatRice(userId: number, kind: 'chat' | 'kirk' | 'feed', botId: number | null = null) {
  const r = run('UPDATE users SET rice = rice - 1 WHERE id = $u AND rice > 0', { u: userId });
  if (!r.changes) return false;
  const logId = Number(run('INSERT INTO rice_log (user_id, delta, kind, bot_id, created_at) VALUES ($u, -1, $k, $b, $t)', {
    u: userId, k: kind, b: botId, t: now(),
  }).lastId);
  if (botId) {
    const owner = get<{ owner_id: number }>('SELECT owner_id FROM bots WHERE user_id = $b', { b: botId })?.owner_id;
    if (owner && owner !== userId) {
      const today = sumToday(owner, 'companion', dayOf(now()));
      if (today < OWNER_SHARE.dailyCap) record(owner, 'companion', `rice:${logId}@${now()}`, Math.min(OWNER_SHARE.perRice, OWNER_SHARE.dailyCap - today));
    }
  }
  return true;
}

/** 吃了饭但没回出东西：退回去 */
export function refundRice(userId: number, botId: number | null = null) {
  tx(() => addRice(userId, 1, 'refund', botId));
}

/* ---------------- 聊天额度 ---------------- */

export function chatQuota(userId: number, freeLimit: number, proLimit: number) {
  const day = dayOf(now());
  const r = get<{ chat_free: number; chat_paid: number }>('SELECT chat_free, chat_paid FROM ai_daily WHERE user_id = $u AND day = $d', { u: userId, d: day });
  const pro = isPro(userId);
  return { used: r?.chat_free ?? 0, paid: r?.chat_paid ?? 0, limit: pro ? proLimit : freeLimit, freeLimit, proLimit, pro };
}
export function countChat(userId: number, paid: boolean) {
  run(
    `INSERT INTO ai_daily (user_id, day, chat_free, chat_paid) VALUES ($u, $d, $f, $p)
     ON CONFLICT DO UPDATE SET chat_free = chat_free + $f, chat_paid = chat_paid + $p`,
    { u: userId, d: dayOf(now()), f: paid ? 0 : 1, p: paid ? 1 : 0 },
  );
}

/** 没回出东西：把这一句的额度（免费次数或付费计数）还回去 */
export function uncountChat(userId: number, paid: boolean) {
  run(
    'UPDATE ai_daily SET chat_free = MAX(0, chat_free - $f), chat_paid = MAX(0, chat_paid - $p) WHERE user_id = $u AND day = $d',
    { u: userId, d: dayOf(now()), f: paid ? 0 : 1, p: paid ? 1 : 0 },
  );
}

/* ---------------- 亲密度 ---------------- */

interface BondRow {
  user_id: number;
  bot_id: number;
  xp: number;
  chats: number;
  fed: number;
  day: string;
  chat_xp: number;
  pats: number;
  feeds: number;
  visited: number;
  room: string;
  created_at: number;
  updated_at: number;
}

/** 取（没有就建）一条亲密度记录，顺便把每日计数归零 */
function bond(userId: number, botId: number): BondRow {
  const t = now();
  const day = dayOf(t);
  run(
    `INSERT INTO companion_bonds (user_id, bot_id, day, created_at, updated_at) VALUES ($u, $b, $d, $t, $t)
     ON CONFLICT DO NOTHING`,
    { u: userId, b: botId, d: day, t },
  );
  run(
    "UPDATE companion_bonds SET day = $d, chat_xp = 0, pats = 0, feeds = 0, visited = 0 WHERE user_id = $u AND bot_id = $b AND day <> $d",
    { u: userId, b: botId, d: day },
  );
  return get<BondRow>('SELECT * FROM companion_bonds WHERE user_id = $u AND bot_id = $b', { u: userId, b: botId })!;
}
export const bondXp = (userId: number, botId: number) =>
  get<{ xp: number }>('SELECT xp FROM companion_bonds WHERE user_id = $u AND bot_id = $b', { u: userId, b: botId })?.xp ?? 0;

/** 聊了一句（AI 回复后调用） */
export function bondChat(userId: number, botId: number) {
  const b = bond(userId, botId);
  const add = b.chat_xp < BOND.chatXpDailyCap ? BOND.chatXp : 0;
  run('UPDATE companion_bonds SET chats = chats + 1, chat_xp = chat_xp + $a, xp = xp + $a, updated_at = $t WHERE user_id = $u AND bot_id = $b', {
    a: add, t: now(), u: userId, b: botId,
  });
}

/* ---------------- 伙伴 ---------------- */

interface CompanionRow {
  id: number;
  username: string;
  display_name: string;
  bio: string;
  avatar: string | null;
  owner_id: number;
  replies: string;
  disabled: number;
}

const live2dOf = (replies: string) => {
  try {
    const m = (JSON.parse(replies) as { live2d?: string | null }).live2d;
    return m && (LIVE2D_MODELS as readonly string[]).includes(m) ? m : null;
  } catch {
    return null;
  }
};

function companionByName(username: string) {
  const r = get<CompanionRow>(
    `SELECT u.id, u.username, u.display_name, u.bio, u.avatar, b.owner_id, b.replies, b.disabled
     FROM users u JOIN bots b ON b.user_id = u.id WHERE u.username = $n AND b.kind = 'chat'`,
    { n: username },
  );
  if (!r) throw new HttpError(404, '没有这个伙伴');
  return r;
}

function ownerBrief(id: number) {
  const o = get<{ username: string; display_name: string }>('SELECT username, display_name FROM users WHERE id = $id', { id });
  return o ? { username: o.username, displayName: o.display_name } : null;
}

function brief(r: CompanionRow) {
  return {
    id: r.id,
    username: r.username,
    displayName: r.display_name,
    bio: r.bio,
    avatar: r.avatar,
    live2d: live2dOf(r.replies),
    disabled: !!r.disabled,
  };
}

function bondView(b: BondRow) {
  const room = parseRoom(b.room);
  const comfort = comfortOf(room);
  return {
    ...levelOf(b.xp),
    chats: b.chats,
    fed: b.fed,
    patsLeft: Math.max(0, BOND.patsPerDay - b.pats),
    feedsLeft: Math.max(0, BOND.feedsPerDay - b.feeds),
    /** 今天的饱腹度：喂一碗 +25 */
    full: Math.min(100, b.feeds * 25),
    visitedToday: !!b.visited,
    room,
    comfort,
    visitXp: visitXp(comfort),
  };
}

export function companionDetail(user: SessionUser, username: string, quota: { free: number; pro: number }) {
  const r = companionByName(username);
  const b = bond(user.id, r.id);
  return {
    companion: { ...brief(r), owner: ownerBrief(r.owner_id), mine: r.owner_id === user.id },
    bond: bondView(b),
    rice: riceOf(user.id),
    quota: chatQuota(user.id, quota.free, quota.pro),
    furniture: FURNITURE,
    xpRules: BOND,
  };
}

/** 打开伙伴页：每天第一次来看看加亲密度 */
export function visit(user: SessionUser, username: string) {
  const r = companionByName(username);
  const b = bond(user.id, r.id);
  let gained = 0;
  if (!b.visited) {
    gained = visitXp(comfortOf(parseRoom(b.room)));
    run('UPDATE companion_bonds SET visited = 1, xp = xp + $g, updated_at = $t WHERE user_id = $u AND bot_id = $b', {
      g: gained, t: now(), u: user.id, b: r.id,
    });
  }
  return { gained, bond: bondView(bond(user.id, r.id)) };
}

export function pat(user: SessionUser, username: string) {
  const r = companionByName(username);
  const b = bond(user.id, r.id);
  if (b.pats >= BOND.patsPerDay) return { gained: 0, bond: bondView(b) };
  run('UPDATE companion_bonds SET pats = pats + 1, xp = xp + $g, updated_at = $t WHERE user_id = $u AND bot_id = $b', {
    g: BOND.patXp, t: now(), u: user.id, b: r.id,
  });
  return { gained: BOND.patXp, bond: bondView(bond(user.id, r.id)) };
}

export function feed(user: SessionUser, username: string) {
  const r = companionByName(username);
  if (r.disabled) throw new HttpError(400, '这个伙伴已被管理员停用');
  const b = bond(user.id, r.id);
  if (b.feeds >= BOND.feedsPerDay) throw new HttpError(400, `今天已经喂了 ${BOND.feedsPerDay} 碗，吃不下啦`);
  if (!eatRice(user.id, 'feed', r.id)) throw new HttpError(400, '饭碗空了，先用紫水晶买点饭吧');
  run('UPDATE companion_bonds SET feeds = feeds + 1, fed = fed + 1, xp = xp + $g, updated_at = $t WHERE user_id = $u AND bot_id = $b', {
    g: BOND.feedXp, t: now(), u: user.id, b: r.id,
  });
  return { gained: BOND.feedXp, bond: bondView(bond(user.id, r.id)), rice: riceOf(user.id) };
}

export function setRoom(user: SessionUser, username: string, body: z.infer<typeof roomSchema>) {
  const r = companionByName(username);
  const b = bond(user.id, r.id);
  const { level } = levelOf(b.xp);
  const room = parseRoom(b.room);
  for (const [slot, id] of Object.entries(body) as [Slot, string | null][]) {
    if (!id) {
      if (slot === 'theme') room.theme = 'cream';
      else delete room[slot];
      continue;
    }
    const f = FURNITURE_BY_ID.get(id);
    if (!f || f.slot !== slot) throw new HttpError(400, '没有这件家具');
    if (f.level > level) throw new HttpError(403, `亲密度到 Lv${f.level} 才能摆「${f.name}」`);
    room[slot] = id;
  }
  run('UPDATE companion_bonds SET room = $r, updated_at = $t WHERE user_id = $u AND bot_id = $b', {
    r: JSON.stringify(room), t: now(), u: user.id, b: r.id,
  });
  return { bond: bondView(bond(user.id, r.id)) };
}

/** 我的伙伴：聊过、来看过的 */
export function myCompanions(user: SessionUser) {
  const day = dayOf(now());
  const rows = all<CompanionRow & { xp: number; bday: string; visited: number; updated_at: number }>(
    `SELECT u.id, u.username, u.display_name, u.bio, u.avatar, b.owner_id, b.replies, b.disabled,
       c.xp, c.day AS bday, c.visited, c.updated_at
     FROM companion_bonds c JOIN users u ON u.id = c.bot_id JOIN bots b ON b.user_id = c.bot_id
     WHERE c.user_id = $u AND b.kind = 'chat' ORDER BY c.updated_at DESC LIMIT 30`,
    { u: user.id },
  );
  return {
    items: rows.map((r) => ({ ...brief(r), level: levelOf(r.xp).level, visitedToday: r.bday === day && !!r.visited })),
    rice: riceOf(user.id),
  };
}

/** 伙伴广场：所有聊天机器人，按最近 7 天的人气排 */
export function exploreCompanions(user: SessionUser, sort: 'hot' | 'new') {
  const since = now() - 7 * 86_400_000;
  const sinceDay = dayOf(since);
  const rows = all<CompanionRow & { chatters: number; fed: number; created_at: number }>(
    `SELECT u.id, u.username, u.display_name, u.bio, u.avatar, b.owner_id, b.replies, b.disabled, b.created_at,
       (SELECT COUNT(DISTINCT a.user_id) FROM bot_ai_usage a WHERE a.bot_id = u.id AND a.day >= $sd) AS chatters,
       (SELECT COALESCE(-SUM(l.delta), 0) FROM rice_log l WHERE l.bot_id = u.id AND l.created_at > $since) AS fed
     FROM bots b JOIN users u ON u.id = b.user_id
     WHERE b.kind = 'chat' AND b.disabled = 0
       AND NOT EXISTS (SELECT 1 FROM blocks x WHERE (x.blocker_id = $me AND x.blocked_id IN (u.id, b.owner_id)) OR (x.blocked_id = $me AND x.blocker_id = b.owner_id))
     ORDER BY ${sort === 'new' ? 'b.created_at DESC' : '(chatters * 3 + fed) DESC, b.created_at DESC'} LIMIT 60`,
    { sd: sinceDay, since, me: user.id },
  );
  const levels = new Map(all<{ bot_id: number; xp: number }>('SELECT bot_id, xp FROM companion_bonds WHERE user_id = $u', { u: user.id }).map((x) => [x.bot_id, x.xp]));
  return {
    items: rows.map((r) => ({
      ...brief(r),
      owner: ownerBrief(r.owner_id),
      chatters: r.chatters,
      fed: r.fed,
      myLevel: levels.has(r.id) ? levelOf(levels.get(r.id)!).level : null,
    })),
  };
}

/** 某人建的伙伴（个人主页） */
export function companionsOf(ownerId: number) {
  return all<CompanionRow>(
    `SELECT u.id, u.username, u.display_name, u.bio, u.avatar, b.owner_id, b.replies, b.disabled
     FROM bots b JOIN users u ON u.id = b.user_id WHERE b.owner_id = $o AND b.kind = 'chat' AND b.disabled = 0 ORDER BY b.created_at`,
    { o: ownerId },
  ).map(brief);
}

/** 饭碗：余额、套餐、最近记录 */
export function riceWallet(userId: number) {
  const names: Record<string, string> = { buy: '买饭', chat: '聊天', kirk: '问 Kirk', feed: '喂饭', refund: '没回出来，退回' };
  return {
    rice: riceOf(userId),
    packs: RICE_PACKS,
    log: all<{ id: number; delta: number; kind: string; created_at: number; name: string | null }>(
      `SELECT l.id, l.delta, l.kind, l.created_at, u.display_name AS name FROM rice_log l LEFT JOIN users u ON u.id = l.bot_id
       WHERE l.user_id = $u ORDER BY l.id DESC LIMIT 30`,
      { u: userId },
    ).map((r) => ({ id: r.id, delta: r.delta, label: `${names[r.kind] ?? r.kind}${r.name ? ` · ${r.name}` : ''}`, createdAt: r.created_at })),
  };
}
