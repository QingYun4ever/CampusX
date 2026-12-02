/**
 * 校墙 Pro：用紫水晶买（默认 500 颗 / 30 天，管理后台可以改），可以续，续费从到期时间往后加。
 *
 * Pro 有的：
 * - 名字前的 Pro 标识；名字颜色、名字字体、自定义头衔（到期后自动不显示，设置保留，续费后回来）
 * - 3 个 Pro 专属头像框（到期后自动取下）
 * - 签到收益翻倍；被赞每天最多 80 颗（普通 40）
 * - 每 30 天一次免费补签
 * - 蓝 V 认证：自己领（要有头像、注册满 3 天），Pro 期间名字后面显示蓝 V；管理员可以收回
 * - 机器人：2 个聊天机器人 + 1 个开发者机器人，聊天机器人每天能回的次数更多（普通用户 1 个聊天机器人）
 *
 * 紫水晶只能在站内获得和使用，Pro 也只能用紫水晶买，不收钱。
 */
import { z } from 'zod';
import { all, get, now, run } from './db.ts';
import { spend } from './crystals.ts';
import { HttpError } from './util.ts';

export interface ProConfig {
  enabled: boolean;
  price: number;
  days: number;
}
const DEFAULTS: ProConfig = { enabled: true, price: 500, days: 30 };
export const proConfigSchema = z.object({
  enabled: z.boolean(),
  price: z.number().int().min(1).max(100_000),
  days: z.number().int().min(1).max(365),
});

export function getProConfig(): ProConfig {
  const row = get<{ value: string }>("SELECT value FROM settings WHERE key = 'pro'");
  try {
    return row ? { ...DEFAULTS, ...JSON.parse(row.value) } : { ...DEFAULTS };
  } catch {
    return { ...DEFAULTS };
  }
}
export function saveProConfig(c: ProConfig) {
  run("INSERT INTO settings (key, value) VALUES ('pro', $v) ON CONFLICT(key) DO UPDATE SET value = excluded.value", { v: JSON.stringify(c) });
  return c;
}

export const PRO_PERKS = {
  checkinMultiplier: 2,
  likedDailyCap: 80,
  /** 每多少天一次免费补签 */
  freeMakeupDays: 30,
  /** 聊天机器人、开发者机器人各能建几个（普通用户 1 个聊天机器人，不能建开发者机器人） */
  chatBots: 2,
  devBots: 1,
};

/** Pro 专属头像框（不卖，Pro 期间随便戴） */
export const PRO_DECORATIONS = ['amethyst', 'goldleaf', 'galaxy'] as const;
export const NAME_COLORS = ['amethyst', 'gold', 'aurora', 'sunset'] as const;
export const NAME_FONTS = ['song', 'kai', 'round'] as const;
const TITLE_MAX = 6;
/** 头衔里不能冒充身份 */
const RESERVED = /管理|官方|吧主|吧务|认证|客服|系统|admin|staff/i;

export const proUntilOf = (userId: number) =>
  get<{ t: number }>('SELECT pro_until AS t FROM users WHERE id = $u', { u: userId })?.t ?? 0;
export const isPro = (userId: number, t = now()) => proUntilOf(userId) > t;
export const isProDecoration = (id: string) => (PRO_DECORATIONS as readonly string[]).includes(id);

export const PRO_VERIFIED_NOTE = '校墙 Pro 认证';

/**
 * 序列化用户时用：到期了就不显示 Pro 的东西。
 * 领了 Pro 蓝 V、又没有管理员给的认证时，直接把 verified 置上（放在 verified 后面展开），
 * 这样所有显示蓝 V 的地方不用改；管理员给的认证优先，说明不变。
 */
export function proFields(r: { pro_until?: unknown; name_color?: unknown; name_font?: unknown; pro_title?: unknown; pro_verified?: unknown; verified?: unknown }, t = now()) {
  const pro = Number(r.pro_until ?? 0) > t;
  const proVerified = pro && Number(r.pro_verified ?? 0) === 1;
  return {
    pro,
    nameColor: pro ? String(r.name_color ?? '') : '',
    nameFont: pro ? String(r.name_font ?? '') : '',
    proTitle: pro ? String(r.pro_title ?? '') : '',
    ...(proVerified && !r.verified ? { verified: true, verifiedNote: PRO_VERIFIED_NOTE } : {}),
  };
}
/** 只要认证的两个字段（引用卡片这类只显示名字和蓝 V 的地方） */
export function proVerifiedOf(r: { verified?: unknown; verified_note?: unknown; pro_until?: unknown; pro_verified?: unknown }) {
  if (r.verified) return { verified: true, verifiedNote: String(r.verified_note ?? '') };
  const on = Number(r.pro_until ?? 0) > now() && Number(r.pro_verified ?? 0) === 1;
  return { verified: on, verifiedNote: on ? PRO_VERIFIED_NOTE : '' };
}
export const PRO_COLS = 'u.pro_until, u.name_color, u.name_font, u.pro_title, u.pro_verified';

export const PRO_VERIFY_MIN_DAYS = 3;
/** 领 / 取消 Pro 蓝 V */
export function setProVerified(userId: number, on: boolean) {
  const u = get<{ pro_until: number; pro_verified: number; avatar: string | null; created_at: number; verified: number }>(
    'SELECT pro_until, pro_verified, avatar, created_at, verified FROM users WHERE id = $u', { u: userId },
  );
  if (!u) throw new HttpError(404, '用户不存在');
  if (!on) {
    if (u.pro_verified === 1) run('UPDATE users SET pro_verified = 0 WHERE id = $u', { u: userId });
    return;
  }
  if (u.pro_until <= now()) throw new HttpError(403, '开通 Pro 后才能领蓝 V');
  if (u.pro_verified === -1) throw new HttpError(403, '你的蓝 V 被管理员收回了，不能再领');
  if (u.verified) throw new HttpError(400, '你已经有管理员给的认证了');
  if (!u.avatar) throw new HttpError(400, '先设置一个头像再领蓝 V');
  if (now() - u.created_at < PRO_VERIFY_MIN_DAYS * 86_400_000) throw new HttpError(400, `注册满 ${PRO_VERIFY_MIN_DAYS} 天后才能领蓝 V`);
  run('UPDATE users SET pro_verified = 1 WHERE id = $u', { u: userId });
}

export function buyPro(userId: number, quote: Pick<ProConfig, 'price' | 'days'>) {
  const c = getProConfig();
  if (!c.enabled || c.price !== quote.price || c.days !== quote.days) {
    throw new HttpError(409, c.enabled ? 'Pro 价格或天数已变更，请查看后重新确认' : 'Pro 暂时不开放购买', { code: 'PRO_QUOTE_CHANGED' });
  }
  const u = get<{ role: string; pro_until: number }>('SELECT role, pro_until FROM users WHERE id = $u', { u: userId });
  if (!u || u.role === 'bot') throw new HttpError(403, '这个账号不能开通 Pro');
  const t = now();
  spend(userId, 'pro', `${t}`, c.price);
  const until = Math.max(t, u.pro_until) + c.days * 86_400_000;
  run('UPDATE users SET pro_until = $until WHERE id = $u', { until, u: userId });
  return until;
}

/** 管理员送 Pro（活动奖励之类）；days 可以是负数，用来收回 */
export function grantPro(userId: number, days: number) {
  const u = get<{ pro_until: number }>('SELECT pro_until FROM users WHERE id = $u', { u: userId });
  if (!u) throw new HttpError(404, '用户不存在');
  const t = now();
  const until = Math.max(t, u.pro_until) + days * 86_400_000;
  run('UPDATE users SET pro_until = $until WHERE id = $u', { until: Math.max(0, until), u: userId });
  sweepExpiredPro();
  return until;
}

export const proStyleSchema = z.object({
  nameColor: z.enum(['', ...NAME_COLORS]).optional(),
  nameFont: z.enum(['', ...NAME_FONTS]).optional(),
  proTitle: z
    .string()
    .trim()
    .max(TITLE_MAX, `头衔最多 ${TITLE_MAX} 个字`)
    .refine((s) => !RESERVED.test(s), '头衔里不能有「管理」「官方」「吧主」这类字眼')
    .refine((s) => !/[\n\r@#<>]/.test(s), '头衔里不能有换行、@、# 这些符号')
    .optional(),
});

export function setProStyle(userId: number, body: z.infer<typeof proStyleSchema>) {
  if (!isPro(userId)) throw new HttpError(403, '开通 Pro 后才能设置');
  run(
    `UPDATE users SET name_color = COALESCE($c, name_color), name_font = COALESCE($f, name_font), pro_title = COALESCE($t, pro_title) WHERE id = $u`,
    { c: body.nameColor ?? null, f: body.nameFont ?? null, t: body.proTitle ?? null, u: userId },
  );
}

export function proStatus(userId: number) {
  const c = getProConfig();
  const r = get<{ pro_until: number; name_color: string; name_font: string; pro_title: string; pro_verified: number; verified: number }>(
    'SELECT pro_until, name_color, name_font, pro_title, pro_verified, verified FROM users WHERE id = $u', { u: userId },
  )!;
  const t = now();
  return {
    active: r.pro_until > t,
    until: r.pro_until || null,
    price: c.price,
    days: c.days,
    enabled: c.enabled,
    perks: PRO_PERKS,
    // 设置一直保留，到期只是不显示
    style: { nameColor: r.name_color, nameFont: r.name_font, proTitle: r.pro_title },
    /** 蓝 V：claimed 领了，revoked 被收回，admin 已经有管理员给的认证 */
    verify: { claimed: r.pro_verified === 1, revoked: r.pro_verified === -1, admin: !!r.verified, minDays: PRO_VERIFY_MIN_DAYS },
    options: { decorations: PRO_DECORATIONS, nameColors: NAME_COLORS, nameFonts: NAME_FONTS, titleMax: TITLE_MAX },
  };
}

/** 过期的人把 Pro 头像框取下（头像框在很多地方直接读 avatar_decoration，统一在这里清掉） */
export function sweepExpiredPro() {
  run(
    `UPDATE users SET avatar_decoration = '' WHERE pro_until <= $t
     AND avatar_decoration IN (SELECT value FROM json_each($list))`,
    { t: now(), list: JSON.stringify(PRO_DECORATIONS) },
  );
}

export function proMembers() {
  return all<{ id: number; username: string; display_name: string; pro_until: number }>(
    'SELECT id, username, display_name, pro_until FROM users WHERE pro_until > $t ORDER BY pro_until DESC LIMIT 200', { t: now() },
  ).map((r) => ({ id: r.id, username: r.username, displayName: r.display_name, until: r.pro_until }));
}
