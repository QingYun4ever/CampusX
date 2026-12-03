const mode = import.meta.env.MODE;
export const IS_APP_BUILD = mode === 'app' || mode === 'app-debug';
export const ALLOWS_HTTP_SERVER = mode === 'app-debug';
const SERVER_KEY = 'txq_app_server';

function serverOrigin(value?: string | null) {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && !(ALLOWS_HTTP_SERVER && url.protocol === 'http:')) return null;
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
  return url.origin;
}

/** App 默认连接的服务器；打包时可以用 VITE_API_BASE 换成别的站点，用户也能在登录页自己改 */
export const DEFAULT_APP_SERVER = 'https://www.cjlwall.cc';
const defaultBase = import.meta.env.VITE_API_BASE;
export let API_BASE = IS_APP_BUILD
  ? serverOrigin(safeGet(SERVER_KEY)) ?? serverOrigin(defaultBase) ?? DEFAULT_APP_SERVER
  : (defaultBase ?? '').replace(/\/$/, '');

/** 分享链接指向站点，而不是 App 内 WebView 的地址。 */
export let WEB_ORIGIN = API_BASE || window.location.origin;

// 不把一个站点签发的 token 发给另一个站点。
const TOKEN_KEY = IS_APP_BUILD ? `txq_token:${API_BASE}` : 'txq_token';
let token: string | null = safeGet(TOKEN_KEY);
let mediaSession = new AbortController();

function safeGet(k: string) {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}

export function getToken() {
  return token;
}

export function setToken(t: string | null) {
  const changed = token !== t;
  token = t;
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
  if (changed) {
    const previous = mediaSession;
    mediaSession = new AbortController();
    previous.abort();
    window.dispatchEvent(new Event('auth:media-session'));
  }
}

const NOT_CAMPUS = '这个地址不是校墙服务器，请检查服务器地址或反向代理配置';

function parseServer(value: string) {
  const origin = serverOrigin(value);
  if (!origin) {
    throw new Error(ALLOWS_HTTP_SERVER ? '请输入完整的 HTTP 或 HTTPS 地址，不带路径' : '请输入完整的 HTTPS 地址，不带路径');
  }
  return origin;
}

/** 保存前先确认这个地址真的是校墙：/api/health 要返回 { ok: true } */
export async function probeServer(value: string) {
  const origin = parseServer(value);
  let res: Response;
  try {
    res = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(8000) });
  } catch {
    // 别的网站一般不带校墙的跨域头，在 App 里同样表现为请求失败
    throw new Error('连不上这个地址，或者它不是校墙服务器');
  }
  const data = await res.json().catch(() => null);
  if (data?.ok !== true) throw new Error(res.status >= 500 ? `服务器暂时不可用（${res.status}）` : NOT_CAMPUS);
  return origin;
}

export function setAppServerAddress(value: string) {
  const origin = parseServer(value);
  if (origin === API_BASE) return false;
  try {
    localStorage.setItem(SERVER_KEY, origin);
  } catch {
    throw new Error('无法保存服务器地址');
  }
  setToken(null);
  API_BASE = WEB_ORIGIN = origin;
  return true;
}

export class ApiError extends Error {
  status: number;
  /** 服务端随错误返回的其他字段 */
  data: Record<string, unknown>;
  constructor(message: string, status: number, data: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

type Opts = { method?: string; body?: unknown; form?: FormData };

export async function api<T = unknown>(path: string, opts: Opts = {}): Promise<T> {
  if (IS_APP_BUILD && !API_BASE) throw new ApiError('请先在登录页设置服务器地址', 0);
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let body: BodyInit | undefined;
  if (opts.form) body = opts.form;
  else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  let res: Response;
  const t0 = performance.now();
  try {
    res = await fetch(`${API_BASE}/api${path}`, { method: opts.method ?? (body ? 'POST' : 'GET'), headers, body });
  } catch {
    perf.fail++;
    // App 里连到别的网站（没有校墙的跨域头）也会落到这里，所以一并提示检查地址
    throw new ApiError(IS_APP_BUILD ? '连不上服务器，请检查网络和服务器地址' : '网络连接失败，请检查网络', 0);
  }
  const text = await res.text().catch(() => '');
  // 传文件的请求主要看带宽，不算进响应时间
  if (!opts.form) notePerf(performance.now() - t0, res);
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // 拿到的不是 JSON（常见是一整页 HTML）：地址指到了别的网站，或者反向代理把 /api 转错了地方
    throw new ApiError(res.status >= 500 ? `服务器暂时不可用（${res.status}）` : NOT_CAMPUS, res.status);
  }
  if (!res.ok) {
    if (res.status === 401 && token) {
      setToken(null);
      window.dispatchEvent(new Event('auth:expired'));
    }
    // 服务器在维护：App 换成维护页，直到解除
    if (res.status === 503 && data?.maintenance) {
      window.dispatchEvent(new CustomEvent('site:maintenance', { detail: data.maintenance }));
    }
    throw new ApiError(data?.error ?? `请求失败 (${res.status})`, res.status, data ?? {});
  }
  return data as T;
}

/* ---------- 负载统计：记下每个请求花了多久，攒一批交给服务器 ----------
 * 服务器在响应头 X-Server-Time 里给出它自己处理了多久，总时间减去它就是网络（和反代）花的时间。
 * 只在登录后上报，不记地址和内容。 */
const perf = { samples: [] as { d: number; s: number | null }[], fail: 0, page: undefined as number | undefined, timer: 0 };

function notePerf(ms: number, res: Response) {
  if (!token || document.visibilityState === 'hidden') return;
  const h = res.headers.get('X-Server-Time');
  const s = h === null ? NaN : Number(h);
  perf.samples.push({ d: Math.min(120_000, Math.round(ms)), s: Number.isFinite(s) ? Math.min(120_000, Math.round(s)) : null });
  if (perf.samples.length >= 60) flushPerf();
  else if (!perf.timer) perf.timer = window.setTimeout(flushPerf, 60_000);
}

function connLabel() {
  const c = (navigator as Navigator & { connection?: { type?: string; effectiveType?: string } }).connection;
  if (!c) return '';
  return [c.type, c.effectiveType].filter(Boolean).join(' ').slice(0, 24);
}

function pageLoadMs() {
  if (IS_APP_BUILD) return undefined;
  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  return nav && nav.loadEventEnd > 0 ? Math.min(120_000, Math.round(nav.loadEventEnd)) : undefined;
}

function flushPerf() {
  clearTimeout(perf.timer);
  perf.timer = 0;
  if (!token || (!perf.samples.length && !perf.fail)) return;
  // 页面打开时间每次打开只报一次；load 事件还没结束就留到下一批
  const page = perf.page === undefined ? pageLoadMs() : undefined;
  const body = {
    app: IS_APP_BUILD,
    conn: connLabel(),
    samples: perf.samples.splice(0, 60),
    fail: Math.min(60, perf.fail),
    ...(page !== undefined ? { page } : {}),
  };
  perf.fail = 0;
  if (page !== undefined) perf.page = page;
  // keepalive：切到后台、关页面时也能发出去
  void fetch(`${API_BASE}/api/metrics/client`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive: true,
  }).catch(() => {});
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPerf();
  });
}

export function getMediaSession() {
  return mediaSession.signal;
}

export function subscribeMediaSession(listener: () => void) {
  window.addEventListener('auth:media-session', listener);
  return () => window.removeEventListener('auth:media-session', listener);
}

/** 本站上传的图片地址；App 内的相对路径指向所选站点。 */
export function siteMediaUrl(source?: string | null) {
  if (!source) return undefined;
  try {
    const { origin } = new URL(API_BASE || window.location.origin, window.location.href);
    const url = new URL(source, `${origin}/`);
    if (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      (url.origin === origin || url.origin === window.location.origin) &&
      !url.username && !url.password && url.pathname.startsWith('/uploads/')
    ) {
      return origin + url.pathname + (url.pathname.startsWith('/uploads/s/') ? url.search : '');
    }
  } catch {
    return undefined;
  }
}

/** 站内图片按需生成缩略图；正文 GIF 保留动画，头像 GIF 可用静态预览。 */
export function thumb(source: string, kind: 'post' | 'avatar' = 'post') {
  const match = siteMediaUrl(source)?.match(/\/uploads\/([\w-]+\.(jpg|png|webp|gif))$/);
  if (!match) return source;
  if (kind === 'avatar') return `/uploads/a/${match[1]}`;
  // 旧地址可能已经把并发时退回的原图缓存一年。
  return match[2] === 'gif' ? source : `/uploads/s/${match[1]}?v=2`;
}

export async function uploadImage(file: File): Promise<string> {
  const { prepareImage } = await import('./image');
  const prepared = await prepareImage(file);
  // 一次传几十张时可能碰上频率限制（429）或服务器正忙着处理别的图（503）：等一会儿再试
  for (let attempt = 0; ; attempt++) {
    const form = new FormData();
    form.append('file', prepared);
    try {
      const r = await api<{ url: string }>('/upload', { form });
      return r.url;
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      if ((status !== 429 && status !== 503) || attempt >= 5) throw e;
      await new Promise((r) => setTimeout(r, (status === 429 ? 8000 : 1500) * (attempt + 1)));
    }
  }
}

/* ---------------- 类型 ---------------- */

export type AvatarDecoration =
  | '' | 'halo' | 'aurora' | 'rose' | 'prism' | 'neon' | 'stars' | 'sakura' | 'neko' | 'snow'
  | 'maple' | 'bubble' | 'orbit' | 'hearts' | 'flame' | 'thunder' | 'crown'
  /* Pro 专属 */
  | 'amethyst' | 'goldleaf' | 'galaxy';

export interface UserLite {
  id: number;
  username: string;
  displayName: string;
  avatar: string | null;
  avatarDecoration: AvatarDecoration;
  role: 'user' | 'admin' | string;
  className: string;
  verified?: boolean;
  verifiedNote?: string;
  /** 作者在帖子所在吧的身份（只在帖子里有） */
  boardRole?: 'owner' | 'mod' | null;
  /** 作者在帖子所在吧的等级（只在帖子里有；退出了吧或不在吧里时为 null） */
  level?: LevelInfo | null;
  /** 我拉黑了作者（只在帖子里有） */
  blocked?: boolean;
  /** 校墙 Pro 和它的名字样式、头衔（过期后服务器返回空的；老服务器没有） */
  pro?: boolean;
  nameColor?: string;
  nameFont?: string;
  proTitle?: string;
  /** 同学建的机器人（AI 助手不算） */
  appBot?: boolean;
}

export interface LevelInfo {
  level: number;
  title: string;
}

/** 我在某个吧的经验和签到 */
export interface MyLevel extends LevelInfo {
  exp: number;
  /** 当前等级的起点和下一级门槛（满级时 nextExp 为 null） */
  levelExp: number;
  nextExp: number | null;
  checkedIn: boolean;
  streak: number;
  checkinTotal: number;
  nextCheckinExp: number;
}

export interface User extends UserLite {
  bio: string;
  banner: string | null;
  gradYear: number | null;
  createdAt: number;
  isFollowing?: boolean;
  /** 只有 /auth/me 返回：还没同意最新的用户协议 */
  termsPending?: boolean;
}

export interface Profile extends User {
  /** 机器人的主人（只有同学建的机器人有） */
  botOwner?: { username: string; display_name: string } | null;
  /** 聊天机器人：有伙伴页 */
  companion?: boolean;
  followers: number;
  following: number;
  postsCount: number;
  followsYou: boolean;
  isFollowing: boolean;
  /** 我拉黑了他 */
  blocked: boolean;
  /** 等级最高的几个吧 */
  boardLevels: (LevelInfo & { slug: string; name: string; icon: string; avatar: string | null; exp: number })[];
}

export interface BoardRef {
  slug: string;
  name: string;
  icon: string;
}

export interface Board extends BoardRef {
  id: number;
  description: string;
  avatar: string | null;
  createdBy: number | null;
  ownerId: number | null;
  visibility: 'public' | 'private';
  memberCount: number;
  postCount: number;
  joined: boolean;
  /** 加入了才有 */
  myLevel: (LevelInfo & { checkedIn: boolean }) | null;
}

/** 吧详情页：吧主、吧务、公告、我的身份 */
export interface BoardDetail extends Board {
  owner: User | null;
  mods: User[];
  /** 拉进吧的机器人；botOwner 是主人的用户名 */
  bots: (User & { botOwner: string | null })[];
  viewerCount: number;
  /** 包括回复和未公开的帖子，仅删除人可见 */
  deletePostCount: number | null;
  announcement: { text: string; updatedAt: number; by: User | null } | null;
  /** owner 吧主 / mod 吧务 / admin 站点管理员 / null 普通成员 */
  myRole: 'owner' | 'mod' | 'admin' | null;
  /** 18 个等级的经验门槛和头衔；custom 是吧主改过的（空字符串 = 默认） */
  levels: { exp: number[]; titles: string[]; defaults: string[]; custom: string[] };
  /** 没加入时为 null */
  me: MyLevel | null;
  /** 吧里的频道（默认的「帖子」区不在里面），只有我能看到的；旧服务器没有 */
  channels?: BoardChannel[];
}

/** 吧里的频道：forum 论坛（帖子），text 文字（聊天） */
export interface BoardChannel {
  id: number;
  kind: 'forum' | 'text';
  name: string;
  topic: string;
  /** 私密频道：只有吧主、吧务和被加进来的人能看到 */
  private: boolean;
  /** 只有吧主、吧务能发 */
  locked: boolean;
  memberCount: number;
  lastMessageAt: number | null;
  /** 文字频道有我没看过的消息（加入了吧才算） */
  unread: boolean;
}

export interface ChannelMessage {
  id: number;
  sender: User | null;
  content: string;
  images: string[];
  reply: { id: number; name: string; content: string } | null;
  deleted: boolean;
  /** 被吧主、吧务删掉的 */
  removed: boolean;
  blocked: boolean;
  mine: boolean;
  canDelete: boolean;
  createdAt: number;
}

export interface ChannelMessagesPage {
  items: ChannelMessage[];
  hasMore: boolean;
  deletedIds: number[];
  canSpeak: boolean;
}

export interface RankingItem extends LevelInfo {
  rank: number;
  user: User;
  exp: number;
}

export interface SiteStats {
  online: number;
  onlineUsers: User[];
  users: number;
  posts: number;
  postsToday: number;
  boards: number;
}

/** 帖子里的视频（处理好的 H.264 MP4 和封面） */
export interface Video {
  url: string;
  poster: string;
  width: number;
  height: number;
  /** 秒 */
  duration: number;
}

export interface QuotePreview {
  id: number;
  content: string;
  images: string[];
  video?: Video | null;
  createdAt: number;
  author: Pick<UserLite, 'id' | 'username' | 'displayName' | 'avatar' | 'avatarDecoration' | 'role' | 'verified' | 'verifiedNote'>;
  /** 原帖作者被我拉黑了 */
  blocked?: boolean;
}

export interface Post {
  id: number;
  author: UserLite;
  board: BoardRef | null;
  /** 吧里的论坛频道；默认的「帖子」区是 null（旧服务器没有） */
  channel?: { id: number; name: string; private: boolean } | null;
  /** false：发帖时选了不上首页（旧服务器没有） */
  home?: boolean;
  parentId: number | null;
  rootId: number | null;
  parentUsername: string | null;
  content: string;
  images: string[];
  /** 视频（和图片二选一）；旧版服务器没有这个字段 */
  video?: Video | null;
  likeCount: number;
  replyCount: number;
  /** 详情页回复列表里：楼主（和 AI 助手）在这条评论下的回复，最多 2 条 */
  opReplies?: Post[];
  repostCount: number;
  viewCount: number;
  /** 收到的紫水晶打赏（老服务器没有） */
  tipTotal?: number;
  liked: boolean;
  reposted: boolean;
  /** 自己加了书签 */
  bookmarked: boolean;
  deleted: boolean;
  createdAt: number;
  tags: string[];
  reactions: Reaction[];
  pinned: boolean;
  /** 首页里插进来的推流帖子 */
  boosted?: boolean;
  /** 正在全站置顶 */
  sitePin?: boolean;
  /** 首页最上面放的全站置顶帖（我还没看过） */
  sitePinned?: boolean;
  /** 刚发的帖子参加了活动（已提交审核），审核通过后能拿到的紫水晶 */
  eventEntries?: { title: string; reward: number }[];
  /** 我是这条帖子所在吧的吧主 / 吧务 */
  canModerate: boolean;
  repostOf: Post | null;
  canQuote: boolean;
  quote: { post: QuotePreview | null } | null;
}

export interface Reaction {
  /** emoji 本身 */
  key: string;
  count: number;
  me: boolean;
  /** 最近回应的几个人 */
  users: { username: string; displayName: string; avatar: string | null }[];
}

/**
 * Telegram 式表情回应：每人每帖一个，换一个会替换。顺序就是选择面板里的顺序，前 7 个是快捷栏。
 * 服务端 serialize.ts 里有同样的列表。
 */
export const REACTIONS = [
  '👍', '👎', '❤️', '🔥', '🥰', '👏', '😁', '🤔', '🤯', '😱', '😢', '🎉', '🤩', '🙏', '👌', '😍',
  '🤣', '💯', '⚡', '🏆', '💔', '🤨', '😐', '😭', '🤓', '👻', '👀', '🙈', '😇', '😨', '🤝', '✍️',
  '🤗', '🫡', '💅', '🤪', '🗿', '🆒', '💘', '🦄', '😘', '😎', '🤷', '😡', '🥱', '🥴', '🌚', '🐳',
  '🍓', '🍾', '🎃', '❤️‍🔥',
];
export const QUICK_REACTIONS = REACTIONS.slice(0, 7);

/* ---------- 私信 ---------- */
export interface DmUser extends User {
  lastSeenAt: number | null;
}
export interface DmMessage {
  id: number;
  senderId: number;
  content: string;
  images: string[];
  deleted: boolean;
  createdAt: number;
  /** 前端发送中 / 发送失败 */
  pending?: boolean;
  failed?: boolean;
  /** 机器人消息上的按钮 */
  markup?: BotMarkup | null;
  editedAt?: number | null;
  mutationVersion: number;
  /** 伙伴回复的情绪（Live2D 做表情） */
  emotion?: string | null;
}
export interface BotMarkup {
  inline?: { text: string; data?: string; url?: string }[][];
  keyboard?: string[][];
  removeKeyboard?: boolean;
}
export interface Conversation {
  peer: DmUser;
  unread: number;
  last: Omit<DmMessage, 'mutationVersion'> & { read: boolean };
}
export interface ChatPage {
  peer: DmUser;
  messages: DmMessage[];
  hasMore: boolean;
  peerReadUpTo: number;
  deletedIds: number[];
  edited: DmMessage[];
  /** 私信编辑和撤回的独立轮询游标。 */
  mutationCursor: number;
  hasMoreMutations: boolean;
  block: { iBlocked: boolean; blockedMe: boolean };
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** 这个版本认识的通知类型。请求时带上，服务器只返回这些（加了新类型的服务器不会让旧版通知页崩掉） */
export const NOTIFICATION_TYPES = [
  'like', 'reply', 'repost', 'quote', 'follow', 'mention', 'reaction', 'moderation', 'report', 'tip', 'boost', 'event', 'invite', 'pack',
] as const;
export const NOTIFICATION_QUERY = `types=${NOTIFICATION_TYPES.join(',')}`;

export interface Notification {
  id: number;
  type: (typeof NOTIFICATION_TYPES)[number];
  read: boolean;
  /** reaction：用的哪个表情；moderation：JSON { reason, excerpt, warnings } */
  extra?: string;
  createdAt: number;
  actor: User;
  post: Post | null;
}

export interface Invite {
  code: string;
  note: string;
  maxUses: number;
  usedCount: number;
  expiresAt: number | null;
  createdAt: number;
  creator: string | null;
}

/* ---------- 拉黑、举报、自定义表情 ---------- */

export interface BlockedUser extends User {
  blockedAt: number;
}

/** 紫水晶钱包 */
export interface Wallet {
  balance: number;
  checkedIn: boolean;
  streak: number;
  checkinReward: number;
  likedToday: number;
  rules: {
    checkinBase: number;
    checkinStreakMax: number;
    liked: number;
    likedDailyCap: number;
    newAccountDays: number;
    tipAmounts: number[];
    tipDailyCap: number;
    boostAmounts?: number[];
    boostReachPer?: number;
    boostDailyCap?: number;
    makeupPrice?: number;
    boardPrice?: number;
    createMinDays?: number;
  };
  /** 签到的倍数：活动 × Pro（老服务器没有） */
  checkinBonus?: number;
  /** 只算活动的签到倍数 */
  eventBonus?: number;
  likedCap?: number;
  pro?: { active: boolean; until: number | null };
  /** 断签一天可以补签；今天已签到时是 null */
  makeup?: { available: boolean; streak: number; price: number; free: boolean } | null;
  daily?: { id: string; title: string; reward: number; done: boolean; claimed: boolean }[];
  tasks: { id: string; title: string; reward: number; done: boolean; claimed: boolean }[];
  decorations: { prices: Record<string, number>; owned: string[] };
}

export interface CrystalEntry {
  id: number;
  kind: 'checkin' | 'liked' | 'task' | 'buy' | 'tip_in' | 'tip_out' | 'revoke' | 'boost' | 'boost_refund' | 'event' | 'invite' | 'admin' | 'game_stake' | 'game_refund' | 'game_win' | 'game_reward'
    | 'pro' | 'board' | 'makeup' | 'daily' | 'rice' | 'companion';
  ref: string;
  /** 活动名 */
  note?: string | null;
  delta: number;
  postId: number | null;
  createdAt: number;
}

/** 一条帖子的推流情况 */
/** 我的邀请码和邀请来的人 */
export interface InviteInfo {
  enabled: boolean;
  canCreate: boolean;
  code: string | null;
  rules: { reward: number; activeDays: number; maxRewarded: number; maxInvites: number };
  earned: number;
  rewardedCount: number;
  people: {
    id: number;
    username: string;
    displayName: string;
    avatar: string | null;
    avatarDecoration: AvatarDecoration;
    joinedAt: number;
    checkinDays: number;
    status: 'waiting' | 'rewarded' | 'none';
    reward: number;
  }[];
}

export interface BoostStatus {
  reach: number;
  shown: number;
  active: boolean;
  /** 还能再推给多少人（最近两周活跃、还没看过的；老服务器没有） */
  room?: number;
  mine: { id: number; amount: number; reach: number; shown: number; createdAt: number; expiresAt: number; endedAt: number | null; refund: number }[];
}

/** 管理员办的活动 */
export interface CampusEvent {
  id: number;
  title: string;
  body: string;
  tag: string;
  postReward: number;
  checkinBonus: number;
  startsAt: number;
  endsAt: number;
  status: 'upcoming' | 'active' | 'ended';
  posts: number;
  people: number;
  me: {
    posted: boolean;
    rewarded: number;
    /** 最近一次提交的审核状态（已经拿到奖励时为 null） */
    review: { status: 'pending' | 'approved' | 'rejected'; note: string } | null;
  };
}

/** 后台：一条待审核的活动参与 */
export interface EventEntry {
  id: number;
  status: 'pending' | 'approved' | 'rejected';
  reward: number;
  note: string;
  createdAt: number;
  reviewedAt: number | null;
  event: { id: number; title: string; tag: string };
  user: User | null;
  post: Post | null;
}

/** 表情包（商场里的、自己做的） */
export interface StickerPack {
  id: number;
  name: string;
  description: string;
  /** 来源和版权说明 */
  credit: string;
  official: boolean;
  /** 同学做的包的作者；官方包为 null */
  owner: User | null;
  status: 'draft' | 'pending' | 'rejected' | 'ok';
  listed: boolean;
  /** 驳回理由（只有作者看得到） */
  note: string;
  cover: string | null;
  /** 公开的表情数 */
  count: number;
  /** 作者和管理员才有 */
  total?: number;
  unreviewed?: number;
  editable?: boolean;
  installs: number;
  installed: boolean;
  preview: string[];
  createdAt: number;
  submittedAt: number | null;
  reviewedAt: number | null;
  items?: StickerItem[];
}

export interface StickerItem {
  id: number;
  file: string;
  group: string;
  animated: boolean;
  /** 管理员看过了；没看过的只有作者和管理员看得到 */
  reviewed: boolean;
}

/** 装上的包（表情面板用） */
export interface InstalledPack {
  id: number;
  name: string;
  official: boolean;
  cover: string | null;
  items: { file: string; group: string }[];
}

export interface CustomEmoji {
  id: number;
  /** 文件名，正文里写成 [e:文件名] */
  file: string;
  /** 从别人那里收藏来的：最初那个表情的文件名 */
  origin?: string | null;
  url: string;
  name: string;
  animated: boolean;
  createdAt: number;
}

export interface ReportGroup {
  /** 老服务器不提供批次版本，不能从后台处理。 */
  batchId?: number;
  revision?: number;
  targetType: 'post' | 'user';
  targetId: number;
  count: number;
  firstAt: number;
  lastAt: number;
  status: 'open' | 'resolved' | 'dismissed';
  handledAt: number | null;
  target:
    | { id: number; excerpt: string; images: string[]; video?: Video | null; deleted: boolean; isReply: boolean; isRepost?: boolean; author: User }
    | { user: User }
    | null;
  /** 当前管理员无权查看举报人、说明或处理这批举报。 */
  involvesMe?: boolean;
  identityUnknown?: boolean;
  reports: { reason: string; reasonText: string; note: string; createdAt: number; reporter: { username: string; displayName: string } | null }[];
}

/* ---------- 维护、公告、AI 助手 ---------- */

export interface Announcement {
  id: number;
  title: string;
  body: string;
  link: string;
  createdAt: number;
  expiresAt: number | null;
  active: boolean;
  author: string | null;
}

export interface MaintenanceConfig {
  enabled: boolean;
  message: string;
  until: number | null;
  since: number | null;
}

export interface AssistantConfig {
  enabled: boolean;
  username: string;
  displayName: string;
  model: string;
  persona: string;
  dailyLimit: number;
  dailyLimitPro: number;
  botId: number | null;
  provider: 'anthropic' | 'openai';
  defaultModel: string;
  hasKey: boolean;
}

/* ---------- 私密群聊 ---------- */
export interface GroupInfo {
  id: number;
  name: string;
  about: string;
  avatar: string | null;
  hasPassword: boolean;
  memberCount: number;
  owner: boolean;
  ownerId: number;
  createdAt: number;
}
export interface GroupPreview {
  id: number;
  name: string;
  about: string;
  avatar: string | null;
  hasPassword: boolean;
  memberCount: number;
  joined: boolean;
  banned: boolean;
}
export interface GroupSummary {
  id: number;
  name: string;
  avatar: string | null;
  members: number;
  unread: number;
  last: { id: number; kind: string; senderName: string; content: string; deleted: boolean; moderated: boolean; blocked: boolean; images: boolean; createdAt: number } | null;
  lastActivityAt: number;
}
export interface GroupMessage {
  id: number;
  images: string[];
  kind: 'text' | 'system';
  sender: User | null;
  content: string;
  deleted: boolean;
  /** 没通过 AI 审核，被系统撤回 */
  moderated: boolean;
  blocked: boolean;
  createdAt: number;
}
export interface GroupMessagesPage {
  group: GroupInfo;
  messages: GroupMessage[];
  hasMore: boolean;
  removed: { id: number; moderated: boolean }[];
}
export type GroupMember = User & { owner: boolean; joinedAt: number; lastSeenAt: number | null };

/* ---------- 小游戏：晶牌 ---------- */
export type Gem = 'rose' | 'violet' | 'teal' | 'amber';
export type CardFace = '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | 'draw2' | 'reverse' | 'skip' | 'wild' | 'wild4';
export interface GameCard {
  gem: Gem | null;
  face: CardFace;
}
export interface GameEvent {
  seq: number;
  kind: 'start' | 'play' | 'draw' | 'penalty' | 'skip' | 'reverse' | 'pass' | 'yell' | 'catch' | 'timeout' | 'auto' | 'win' | 'leave';
  seat: number;
  card?: GameCard;
  n?: number;
  target?: number;
}
export interface GameSeat {
  name: string;
  username: string | null;
  avatar: string | null;
  decoration: AvatarDecoration;
  bot: boolean;
  auto: boolean;
  left: boolean;
  host: boolean;
  cards: number;
  yelled: boolean;
}
export type BotLevel = 'easy' | 'normal' | 'hard';
export interface GameRoomView {
  id: number;
  version: number;
  status: 'waiting' | 'playing' | 'finished' | 'cancelled';
  stake: number;
  solo: boolean;
  /** 旧服务器没有 */
  level?: BotLevel;
  winReward?: number;
  isHost: boolean;
  mySeat: number;
  seats: GameSeat[];
  turn: number;
  clockwise: boolean;
  top: GameCard | null;
  pile: number;
  deadline: number;
  hasDrawn: boolean;
  hand: GameCard[];
  playable: boolean[];
  catchable: number[];
  canYell: boolean;
  last: { seat: number; card: GameCard } | null;
  log: string[];
  events: GameEvent[];
  recent: { seat: number; card: GameCard; seq: number }[];
  discard: number;
  turnMs: number;
  result: { winnerSeat: number; payeeSeat: number | null; pot: number; reward: number; points?: number } | null;
  next: number | null;
  serverNow: number;
}
export interface GameLobby {
  rules: {
    stakes: number[];
    stakeDailyCap: number;
    winReward: number;
    winRewardDaily: number;
    maxSeats: number;
    turnMs: number;
    winRewards?: Record<BotLevel | 'pvp', number>;
    points?: Record<BotLevel | 'pvp', number>;
  };
  myRoom: number | null;
  rooms: { id: number; stake: number; host: string; level?: BotLevel; seats: { name: string; avatar: string | null; decoration: AvatarDecoration; bot: boolean }[] }[];
  today: { rewardLeft: number; stakeLeft: number };
  stats: { played: number; won: number };
}

export interface GameLeaderItem {
  rank: number;
  points: number;
  wins: number;
  hard: number;
  pvp: number;
  user: { id: number; username: string; displayName: string; avatar: string | null; avatarDecoration: AvatarDecoration };
}
export interface GameLeaderboard {
  range: 'week' | 'all';
  since: number;
  items: GameLeaderItem[];
  me: GameLeaderItem | null;
  points: Record<BotLevel | 'pvp', number>;
}

/* ---------- 校墙 Pro ---------- */
export interface ProStatus {
  /** AI 聊天每天的免费次数 [普通, Pro]（只有 /me/pro 带） */
  ai?: { chat: [number, number]; kirk: [number, number] | null; kirkName: string };
  active: boolean;
  until: number | null;
  price: number;
  days: number;
  enabled: boolean;
  perks: { checkinMultiplier: number; likedDailyCap: number; freeMakeupDays: number; chatBots: number; devBots: number };
  style: { nameColor: string; nameFont: string; proTitle: string };
  /** 蓝 V：claimed 领了，revoked 被管理员收回，admin 已经有管理员给的认证（旧服务器没有） */
  verify?: { claimed: boolean; revoked: boolean; admin: boolean; minDays: number };
  options: { decorations: string[]; nameColors: string[]; nameFonts: string[]; titleMax: number };
}

/* ---------- 机器人 ---------- */
export type BotKind = 'chat' | 'dev' | 'pixiv';
export interface BotCommand { command: string; description: string }
export interface Bot {
  id: number;
  kind: BotKind;
  username: string;
  displayName: string;
  bio: string;
  avatar: string | null;
  disabled: boolean;
  owner: { username: string; displayName: string } | null;
  welcome: string;
  persona: string;
  /** 聊天机器人的 Live2D 形象 */
  live2d: string | null;
  /** 聊天机器人今天回了几句 / 最多几句 */
  chatUsage: { used: number; limit: number } | null;
  commands: BotCommand[];
  /** 开发者机器人的令牌；空字符串是以前建的，要重置才看得到 */
  token: string | null;
  webhook: { url: string; error: string };
  pendingUpdates: number;
  lastApiAt: number | null;
  createdAt: number;
  chats: number;
  boards: { slug: string; name: string }[];
}
export interface BotQuota {
  chat: { used: number; max: number };
  dev: { used: number; max: number };
  pixiv: { used: number; max: number } | null;
  pro: boolean;
  proChat: number;
  proDev: number;
  chatDaily: number;
  chatDailyPro: number;
  minDays: number;
  readyAt: number | null;
  enabled: boolean;
}
export interface PixivConfig {
  boardSlug: string;
  auto: boolean;
  time: string;
  count: number;
  mode: string;
  includeManga: boolean;
  skipAi: boolean;
  maxSanity: number;
  rankUrl: string;
  imageHost: string;
  quality: 'regular' | 'small';
  caption: string;
  keepDays: number;
}
export interface PixivItem {
  id: number;
  illustId: number;
  rank: number;
  mode: string;
  title: string;
  author: string;
  authorId: number;
  tags: string[];
  pages: number;
  width: number;
  height: number;
  image: string;
  status: 'pending' | 'posted' | 'rejected' | 'expired';
  postId: number | null;
  createdAt: number;
}
export interface PixivPanel {
  config: PixivConfig;
  state: { lastRunAt: number | null; lastAdded: number; lastError: string; running: boolean };
  counts: Partial<Record<PixivItem['status'], number>>;
  modes: { value: string; label: string }[];
  boards: { slug: string; name: string }[];
  items: PixivItem[];
}
export interface BotInfo {
  id: number;
  kind: BotKind;
  commands: BotCommand[];
  disabled: boolean;
  owner: { username: string; displayName: string } | null;
  live2d: string | null;
}

/* ---------- 伙伴 ---------- */
export interface CompanionBrief {
  id: number;
  username: string;
  displayName: string;
  bio: string;
  avatar: string | null;
  live2d: string | null;
  disabled: boolean;
}
export type RoomSlot = 'theme' | 'wall' | 'window' | 'left' | 'right' | 'desk' | 'rug';
export interface Furniture { id: string; slot: RoomSlot; name: string; emoji: string; level: number; comfort: number }
export interface CompanionBond {
  level: number;
  title: string;
  xp: number;
  from: number;
  next: number | null;
  chats: number;
  fed: number;
  patsLeft: number;
  feedsLeft: number;
  full: number;
  visitedToday: boolean;
  room: Partial<Record<RoomSlot, string>>;
  comfort: number;
  visitXp: number;
}
export interface ChatQuota { used: number; paid: number; limit: number; freeLimit: number; proLimit: number; pro: boolean }
export interface CompanionDetail {
  companion: CompanionBrief & { owner: { username: string; displayName: string } | null; mine: boolean };
  bond: CompanionBond;
  rice: number;
  quota: ChatQuota;
  furniture: Furniture[];
  xpRules: { chatXp: number; chatXpDailyCap: number; patXp: number; patsPerDay: number; feedXp: number; feedsPerDay: number };
}
export interface RiceWallet {
  rice: number;
  packs: { n: number; price: number }[];
  log: { id: number; delta: number; label: string; createdAt: number }[];
  chat: ChatQuota;
  kirk: { name: string; username: string; used: number; limit: number; freeLimit: number; proLimit: number } | null;
}
export interface MyCompanions { items: (CompanionBrief & { level: number; visitedToday: boolean })[]; rice: number }
export interface ExploreCompanions {
  items: (CompanionBrief & { owner: { username: string; displayName: string } | null; chatters: number; fed: number; myLevel: number | null })[];
}
