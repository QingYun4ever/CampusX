/**
 * 紫水晶：全站通用、可以花的点数。和吧内等级经验分开——经验只涨不花，表示在某个吧的资历；
 * 紫水晶奖励「被别人认可」，用来解锁头像装扮、给好帖子打赏。
 *
 * - 每一笔都写进 crystal_log（只追加），users.crystals 是余额，两者在同一个事务里更新
 * - 赚：每日签到、被不同的人赞或回应（每天有上限）、新手任务、每日任务、邀请同学（invites.ts）
 * - 花：解锁头像装扮、打赏、推流（boosts.ts）、开通 Pro（pro.ts）、创建吧、补签
 * - 紫水晶只能在站内获得和使用，不能用钱买，也不能换成钱
 * - 活动（events.ts）：带话题发帖得紫水晶，活动期间签到翻倍
 * - 帖子因违规被删时，扣回这条帖子被赞赚到的紫水晶（余额不够就扣到 0）
 *
 * 这里的函数都不开事务，调用方负责。
 */
import { z } from 'zod';
import { all, get, now, run } from './db.ts';
import { dayOf } from './levels.ts';
import { HttpError } from './util.ts';
import { inviteRewardAfterCheckin } from './invites.ts';
import { isPro, PRO_PERKS, proUntilOf } from './pro.ts';

export const CRYSTAL = {
  checkinBase: 8,
  /** 每连续签到 7 天多 1 颗，最多多 5 颗（签到最多 +13） */
  checkinStreakMax: 5,
  liked: 2,
  likedDailyCap: 40,
  /** 注册不满这么多天的账号：赞别人不给对方加，也不能打赏 */
  newAccountDays: 3,
  tipAmounts: [1, 5, 10, 20, 50] as const,
  tipDailyCap: 100,
  /** 断签一天可以补签，花这么多 */
  makeupPrice: 30,
  /** 创建一个吧花多少（routes/boards.ts） */
  boardPrice: 80,
  /** 注册满几天才能创建吧、机器人 */
  createMinDays: 3,
};

/** 头像装扮的价格；'' 是不戴，免费 */
export const DECORATION_PRICES: Record<string, number> = {
  halo: 30,
  rose: 30,
  aurora: 40,
  neon: 100,
  stars: 100,
  sakura: 120,
  snow: 120,
  prism: 150,
  neko: 150,
  maple: 100,
  bubble: 100,
  orbit: 150,
  hearts: 150,
  flame: 200,
  thunder: 200,
  crown: 300,
};

export const balanceOf = (userId: number) =>
  get<{ n: number }>('SELECT crystals AS n FROM users WHERE id = $u', { u: userId })?.n ?? 0;

/** 记一笔。同一笔（kind + ref）只记一次；返回实际记的数，没记返回 null */
export function record(userId: number, kind: string, ref: string, delta: number, postId: number | null = null, t = now()) {
  const r = run(
    `INSERT OR IGNORE INTO crystal_log (user_id, kind, ref, delta, post_id, day, created_at)
     VALUES ($u, $k, $ref, $d, $p, $day, $t)`,
    { u: userId, k: kind, ref, d: delta, p: postId, day: dayOf(t), t },
  );
  if (!r.changes) return null;
  if (delta) run('UPDATE users SET crystals = crystals + $d WHERE id = $u', { d: delta, u: userId });
  return delta;
}

/** 花紫水晶：余额不够直接报错 */
export function spend(userId: number, kind: string, ref: string, amount: number, postId: number | null = null) {
  if (balanceOf(userId) < amount) throw new HttpError(400, `紫水晶不够（需要 ${amount} 颗）`);
  if (record(userId, kind, ref, -amount, postId) === null) throw new HttpError(409, '这笔已经处理过了');
}

export const sumToday = (userId: number, kind: string, day: string) =>
  get<{ n: number }>('SELECT COALESCE(SUM(delta), 0) AS n FROM crystal_log WHERE user_id = $u AND kind = $k AND day = $d', {
    u: userId, k: kind, d: day,
  })!.n;

export const isNewAccount = (u: { created_at: number }) => now() - u.created_at < CRYSTAL.newAccountDays * 86_400_000;

/* ---------------- 签到 ---------------- */

export const checkinReward = (streak: number, bonus = 1) =>
  (CRYSTAL.checkinBase + Math.min(CRYSTAL.checkinStreakMax, Math.floor(streak / 7))) * bonus;

/** 正在进行的活动里最大的签到倍数（没有活动是 1） */
export function checkinBonus(t = now()) {
  return get<{ n: number | null }>(
    'SELECT MAX(checkin_bonus) AS n FROM events WHERE ended = 0 AND starts_at <= $t AND ends_at > $t', { t },
  )?.n ?? 1;
}

const canMakeup = (u: { crystal_day: string | null; crystal_streak: number } | null | undefined, t: number) =>
  !!u && u.crystal_streak > 0 && u.crystal_day === dayOf(t - 2 * 86_400_000);

function streakState(userId: number, t = now()) {
  const u = get<{ crystal_day: string | null; crystal_streak: number }>(
    'SELECT crystal_day, crystal_streak FROM users WHERE id = $u', { u: userId },
  );
  const today = dayOf(t);
  const checkedIn = u?.crystal_day === today;
  const alive = checkedIn || u?.crystal_day === dayOf(t - 86_400_000);
  return { today, checkedIn, streak: alive ? (u?.crystal_streak ?? 0) : 0, canMakeup: !alive && canMakeup(u, t) };
}

/** 签到倍数：活动倍数 × Pro 倍数 */
const checkinMultiplier = (userId: number, t = now()) => checkinBonus(t) * (isPro(userId, t) ? PRO_PERKS.checkinMultiplier : 1);

export const checkinIntentSchema = z.object({ skipMakeup: z.boolean().optional() });

/** 每天第一次签到（全站签到，或者任何一个吧的签到）。今天签过返回 null */
export function crystalCheckin(userId: number, skipMakeup = false, t = now()) {
  const s = streakState(userId, t);
  if (s.checkedIn) return null;
  if (s.canMakeup && !skipMakeup) {
    throw new HttpError(409, '昨天还可以补签，请先补签，或确认放弃连签后再签到', { code: 'MAKEUP_AVAILABLE' });
  }
  const streak = s.streak + 1;
  run('UPDATE users SET crystal_day = $d, crystal_streak = $s WHERE id = $u', { d: s.today, s: streak, u: userId });
  const gained = record(userId, 'checkin', s.today, checkinReward(streak, checkinMultiplier(userId, t)), null, t);
  if (gained !== null) inviteRewardAfterCheckin(userId);
  return gained === null ? null : { gained, streak };
}

/* ---------------- 被赞 ---------------- */

export const likedCapOf = (userId: number, t = now()) => (isPro(userId, t) ? PRO_PERKS.likedDailyCap : CRYSTAL.likedDailyCap);

/** 被赞或被回应：同一个人每天只给你算一次，每次 2 颗，每天最多 40 颗；新账号和 AI 的赞不算 */
export function crystalForLike(post: { id: number; author_id: number }, likerId: number) {
  if (post.author_id === likerId) return;
  const [author, liker] = [post.author_id, likerId].map((id) =>
    get<{ role: string; created_at: number }>('SELECT role, created_at FROM users WHERE id = $id', { id }),
  );
  if (!author || !liker || author.role === 'bot' || liker.role === 'bot' || isNewAccount(liker)) return;
  const t = now();
  const day = dayOf(t);
  const room = likedCapOf(post.author_id, t) - sumToday(post.author_id, 'liked', day);
  if (room <= 0) return;
  record(post.author_id, 'liked', `${likerId}@${day}`, Math.min(CRYSTAL.liked, room), post.id, t);
}

/** 帖子因违规被撤下：扣回它被赞、参加活动赚到的。余额不够就扣到 0；每笔只扣一次 */
export function revokeCrystalsForPost(postId: number) {
  const rows = all<{ id: number; user_id: number; kind: string; delta: number }>(
    "SELECT id, user_id, kind, delta FROM crystal_log WHERE post_id = $p AND kind IN ('liked', 'event') AND delta > 0", { p: postId },
  );
  for (const r of rows) {
    const take = Math.min(r.delta, balanceOf(r.user_id));
    record(r.user_id, 'revoke', `${r.kind}:${r.id}`, -take, postId);
  }
}

/* ---------------- 新手任务 ---------------- */

type Task = { id: string; title: string; reward: number; done: (userId: number) => boolean };

export const TASKS: Task[] = [
  { id: 'avatar', title: '换一个头像', reward: 15, done: (u) => !!get("SELECT 1 FROM users WHERE id = $u AND avatar IS NOT NULL AND avatar <> ''", { u }) },
  { id: 'bio', title: '写一句个人简介', reward: 15, done: (u) => !!get("SELECT 1 FROM users WHERE id = $u AND bio <> ''", { u }) },
  {
    id: 'post', title: '发第一条帖子', reward: 30,
    done: (u) => !!get("SELECT 1 FROM posts WHERE author_id = $u AND parent_id IS NULL AND repost_of IS NULL AND deleted = 0 AND status = 'ok'", { u }),
  },
  { id: 'board', title: '加入一个吧', reward: 15, done: (u) => !!get('SELECT 1 FROM board_members WHERE user_id = $u', { u }) },
  { id: 'follow', title: '关注 3 个人', reward: 15, done: (u) => get<{ n: number }>('SELECT COUNT(*) AS n FROM follows WHERE follower_id = $u', { u })!.n >= 3 },
  { id: 'checkin', title: '签到一次', reward: 15, done: (u) => !!get("SELECT 1 FROM crystal_log WHERE user_id = $u AND kind = 'checkin'", { u }) },
];

export function taskList(userId: number) {
  const claimed = new Set(
    all<{ ref: string }>("SELECT ref FROM crystal_log WHERE user_id = $u AND kind = 'task'", { u: userId }).map((r) => r.ref),
  );
  return TASKS.map((t) => ({ id: t.id, title: t.title, reward: t.reward, claimed: claimed.has(t.id), done: claimed.has(t.id) || t.done(userId) }));
}

export function claimTask(userId: number, id: string) {
  const task = TASKS.find((t) => t.id === id);
  if (!task) throw new HttpError(404, '没有这个任务');
  if (!task.done(userId)) throw new HttpError(400, '这个任务还没完成');
  if (record(userId, 'task', id, task.reward) === null) throw new HttpError(409, '已经领过了');
  return task.reward;
}

/* ---------------- 每日任务 ---------------- */

/** 北京时间某天 0 点的时间戳 */
export const dayStart = (t = now()) => Date.parse(`${dayOf(t)}T00:00:00+08:00`);

type Daily = { id: string; title: string; reward: number; done: (userId: number, since: number, day: string) => boolean };
export const DAILY: Daily[] = [
  {
    id: 'post', title: '发一条帖子或回复', reward: 6,
    done: (u, since) => !!get("SELECT 1 FROM posts WHERE author_id = $u AND created_at >= $s AND deleted = 0 AND status = 'ok' AND repost_of IS NULL", { u, s: since }),
  },
  {
    id: 'like', title: '给别人点 3 个赞', reward: 4,
    done: (u, since) => get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM likes l JOIN posts p ON p.id = l.post_id WHERE l.user_id = $u AND l.created_at >= $s AND p.author_id <> $u', { u, s: since },
    )!.n >= 3,
  },
  { id: 'game', title: '玩完一局晶牌', reward: 6, done: (u, _s, day) => !!get("SELECT 1 FROM daily_marks WHERE user_id = $u AND day = $d AND kind = 'game'", { u, d: day }) },
];

export function markDaily(userId: number, kind: string, t = now()) {
  run('INSERT OR IGNORE INTO daily_marks (user_id, day, kind) VALUES ($u, $d, $k)', { u: userId, d: dayOf(t), k: kind });
}

export function dailyList(userId: number, t = now()) {
  const day = dayOf(t);
  const since = dayStart(t);
  const claimed = new Set(
    all<{ ref: string }>("SELECT ref FROM crystal_log WHERE user_id = $u AND kind = 'daily' AND day = $d", { u: userId, d: day }).map((r) => r.ref),
  );
  return DAILY.map((x) => {
    const c = claimed.has(`${x.id}@${day}`);
    return { id: x.id, title: x.title, reward: x.reward, claimed: c, done: c || x.done(userId, since, day) };
  });
}

export function claimDaily(userId: number, id: string, t = now()) {
  const task = DAILY.find((x) => x.id === id);
  if (!task) throw new HttpError(404, '没有这个任务');
  const day = dayOf(t);
  if (!task.done(userId, dayStart(t), day)) throw new HttpError(400, '这个任务今天还没完成');
  if (record(userId, 'daily', `${id}@${day}`, task.reward, null, t) === null) throw new HttpError(409, '今天已经领过了');
  // 旧的标记没用了，顺手清掉
  run('DELETE FROM daily_marks WHERE day < $d', { d: dayOf(t - 7 * 86_400_000) });
  return task.reward;
}

/* ---------------- 补签 ---------------- */

/** 只断了昨天一天、今天还没签：可以补签，保住连签天数 */
export function makeupState(userId: number, t = now()) {
  const u = get<{ crystal_day: string | null; crystal_streak: number }>('SELECT crystal_day, crystal_streak FROM users WHERE id = $u', { u: userId });
  const available = canMakeup(u, t);
  const pro = isPro(userId, t);
  const usedFree = !!get(
    "SELECT 1 FROM crystal_log WHERE user_id = $u AND kind = 'makeup' AND delta = 0 AND created_at > $since",
    { u: userId, since: t - PRO_PERKS.freeMakeupDays * 86_400_000 },
  );
  return { available, streak: u?.crystal_streak ?? 0, price: CRYSTAL.makeupPrice, free: pro && !usedFree };
}

export function makeupCheckin(userId: number, t = now()) {
  const m = makeupState(userId, t);
  if (!m.available) throw new HttpError(400, '现在不需要补签（只能补昨天一天，而且要在今天签到之前）');
  const yesterday = dayOf(t - 86_400_000);
  if (m.free) {
    if (record(userId, 'makeup', yesterday, 0, null, t) === null) throw new HttpError(409, '已经补签过了');
  } else {
    spend(userId, 'makeup', yesterday, CRYSTAL.makeupPrice);
  }
  run('UPDATE users SET crystal_day = $d, crystal_streak = crystal_streak + 1 WHERE id = $u', { d: yesterday, u: userId });
  return { free: m.free, streak: m.streak + 1 };
}

/* ---------------- 头像装扮 ---------------- */

export const ownedDecorations = (userId: number) =>
  all<{ decoration: string }>('SELECT decoration FROM user_decorations WHERE user_id = $u', { u: userId }).map((r) => r.decoration);

export function ownsDecoration(userId: number, id: string) {
  return id === '' || !!get('SELECT 1 FROM user_decorations WHERE user_id = $u AND decoration = $d', { u: userId, d: id });
}

export function buyDecoration(userId: number, id: string) {
  const price = DECORATION_PRICES[id];
  if (price === undefined) throw new HttpError(404, '没有这个装扮');
  if (ownsDecoration(userId, id)) throw new HttpError(409, '已经解锁了');
  spend(userId, 'buy', `decoration:${id}`, price);
  run('INSERT INTO user_decorations (user_id, decoration, created_at) VALUES ($u, $d, $t)', { u: userId, d: id, t: now() });
  return price;
}

/* ---------------- 打赏 ---------------- */

export function tipPost(fromId: number, post: { id: number; author_id: number }, amount: number) {
  if (!(CRYSTAL.tipAmounts as readonly number[]).includes(amount)) throw new HttpError(400, '打赏数量无效');
  if (post.author_id === fromId) throw new HttpError(400, '不能打赏自己');
  const [from, to] = [fromId, post.author_id].map((id) =>
    get<{ role: string; created_at: number }>('SELECT role, created_at FROM users WHERE id = $id', { id }),
  );
  if (!from || !to) throw new HttpError(404, '用户不存在');
  if (to.role === 'bot') throw new HttpError(400, 'AI 助手不收紫水晶');
  if (isNewAccount(from)) throw new HttpError(403, `注册满 ${CRYSTAL.newAccountDays} 天后才能打赏`);
  const t = now();
  const sent = -sumToday(fromId, 'tip_out', dayOf(t));
  if (sent + amount > CRYSTAL.tipDailyCap) throw new HttpError(400, `每天最多打赏 ${CRYSTAL.tipDailyCap} 颗，今天还能打赏 ${Math.max(0, CRYSTAL.tipDailyCap - sent)} 颗`);
  const tipId = Number(
    run('INSERT INTO tips (post_id, from_id, to_id, amount, created_at) VALUES ($p, $f, $to, $a, $t)', {
      p: post.id, f: fromId, to: post.author_id, a: amount, t,
    }).lastId,
  );
  spend(fromId, 'tip_out', String(tipId), amount, post.id);
  record(post.author_id, 'tip_in', String(tipId), amount, post.id, t);
  run('UPDATE posts SET tip_total = tip_total + $a WHERE id = $p', { a: amount, p: post.id });
  // 不走 notify() 的去重：同一个人可以给同一条帖子打赏多次
  if (!get('SELECT 1 FROM blocks WHERE blocker_id = $u AND blocked_id = $a', { u: post.author_id, a: fromId })) {
    run(`INSERT INTO notifications (user_id, actor_id, type, post_id, extra, created_at) VALUES ($u, $a, 'tip', $p, $x, $t)`, {
      u: post.author_id, a: fromId, p: post.id, x: String(amount), t,
    });
  }
  return { balance: balanceOf(fromId) };
}

/* ---------------- 钱包 ---------------- */

export function wallet(userId: number) {
  const s = streakState(userId);
  const bonus = checkinMultiplier(userId);
  const proUntil = proUntilOf(userId);
  const today = s.checkedIn
    ? get<{ d: number }>("SELECT delta AS d FROM crystal_log WHERE user_id = $u AND kind = 'checkin' AND ref = $r", { u: userId, r: s.today })?.d
    : undefined;
  return {
    balance: balanceOf(userId),
    checkedIn: s.checkedIn,
    streak: s.streak,
    /** 今天签到能拿多少（已签到时是今天拿到的） */
    checkinReward: today ?? checkinReward(s.checkedIn ? s.streak : s.streak + 1, bonus),
    /** 签到的倍数（活动 × Pro） */
    checkinBonus: bonus,
    /** 活动的签到倍数 */
    eventBonus: checkinBonus(),
    likedToday: sumToday(userId, 'liked', dayOf(now())),
    likedCap: likedCapOf(userId),
    rules: { ...CRYSTAL, boostAmounts: BOOST.amounts, boostReachPer: BOOST.reachPer, boostDailyCap: BOOST.dailyCap },
    pro: { active: proUntil > now(), until: proUntil || null },
    makeup: s.checkedIn ? null : makeupState(userId),
    daily: dailyList(userId),
    tasks: taskList(userId),
    decorations: { prices: DECORATION_PRICES, owned: ownedDecorations(userId) },
  };
}

export function history(userId: number, before: number | null) {
  return all<{ id: number; kind: string; ref: string; delta: number; post_id: number | null; created_at: number }>(
    `SELECT id, kind, ref, delta, post_id, created_at FROM crystal_log
     WHERE user_id = $u AND ($before IS NULL OR id < $before) AND (delta <> 0 OR kind = 'makeup') ORDER BY id DESC LIMIT 30`,
    { u: userId, before },
  ).map((r) => ({ id: r.id, kind: r.kind, ref: r.ref, delta: r.delta, postId: r.post_id, createdAt: r.created_at, note: noteOf(r.kind, r.ref) }));
}

/** 明细里要显示名字的：活动标题 */
function noteOf(kind: string, ref: string) {
  if (kind === 'invite') return get<{ n: string }>('SELECT display_name AS n FROM users WHERE id = $id', { id: Number(ref) })?.n ?? null;
  if (kind === 'event') return get<{ title: string }>('SELECT title FROM events WHERE id = $id', { id: Number(ref) })?.title ?? null;
  if (kind === 'revoke' && ref.startsWith('event:')) {
    return get<{ title: string }>(
      "SELECT e.title FROM crystal_log l JOIN events e ON e.id = CAST(l.ref AS INTEGER) WHERE l.id = $id", { id: Number(ref.slice(6)) },
    )?.title ?? null;
  }
  return null;
}

/* ---------------- 推流的价格（逻辑在 boosts.ts） ---------------- */

export const BOOST = {
  /** 可选的档位（站点一两百人，档位按这个量级定） */
  amounts: [10, 25, 50] as const,
  /** 1 颗紫水晶让多少人看到 */
  reachPer: 2,
  /** 每人每天最多花多少在推流上 */
  dailyCap: 100,
  /** 能推给的人：最近这么多天上过线的 */
  activeDays: 14,
  /** 推流最多持续多久，到期退回没用完的 */
  hours: 72,
  /** 只能推发出来不超过这么多天的帖子 */
  maxPostAgeDays: 7,
};
