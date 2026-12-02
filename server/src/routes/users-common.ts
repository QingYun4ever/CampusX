import { get, type Row } from '../db.ts';
import { proFields } from '../pro.ts';

export const USER_COLS = `u.id, u.username, u.display_name, u.bio, u.avatar, u.avatar_decoration, u.banner, u.class_name, u.grad_year, u.role, u.verified, u.verified_note, u.created_at,
  u.pro_until, u.name_color, u.name_font, u.pro_title, u.pro_verified, u.bot_owner_id`;

export function userPublic(r: Row) {
  return {
    id: r.id as number,
    username: r.username as string,
    displayName: r.display_name as string,
    bio: r.bio as string,
    avatar: (r.avatar as string | null) ?? null,
    avatarDecoration: r.avatar_decoration as string,
    banner: (r.banner as string | null) ?? null,
    className: r.class_name as string,
    gradYear: (r.grad_year as number | null) ?? null,
    role: r.role as 'user' | 'admin' | 'bot',
    verified: !!r.verified,
    verifiedNote: (r.verified_note as string) ?? '',
    createdAt: r.created_at as number,
    ...proFields(r),
    /** 用户自己建的机器人（AI 助手不算） */
    appBot: r.bot_owner_id != null,
  };
}

export function userById(id: number) {
  const r = get(`SELECT ${USER_COLS} FROM users u WHERE u.id = $id`, { id });
  return r ? userPublic(r) : undefined;
}
