/**
 * 私信，仿 Telegram：左边聊天列表，右边对话。手机上一次只显示一边。
 * 新消息靠轮询（打开的对话 2.5 秒，列表 8 秒），对方读过的消息显示双勾。
 */
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle, ArrowLeft, Check, CheckCheck, Clock, Copy, ImagePlus, MessageSquarePlus, Search, Send, Sparkles, Trash2, Undo2, Users, ExternalLink, SquareSlash,
} from 'lucide-react';
import { EmojiPicker } from '../components/EmojiPicker';
import { PlainText } from '../components/PostCard';
import { JumboEmoji, jumboEmoji } from '../components/AnimatedEmoji';
import { useBlockToggle } from '../components/Safety';
import { emojiText } from '../lib/customEmoji';
import { Avatar, Empty, Modal, Spinner, toast, Verified } from '../components/ui';
import { isAndroid } from '../lib/android';
import { api, type BotInfo, type ChatPage, type Conversation, type DmMessage, type DmUser, type GroupSummary, type Page, type User } from '../lib/api';
import { useMe } from '../lib/auth';
import { confirmBotInteraction } from '../lib/bot-disclosure';
import { CompanionArt, useMyCompanions } from './Companions';
import { useEscape } from '../lib/escape';
import { DmImage, DM_IMAGE_LIMIT, DM_IMAGE_MAX_BYTES, DM_IMAGE_TYPES } from './DmImage';
import './dm-media.css';
import { dayKey, dayLabel, hm, listTime } from './chat-time';
import { GroupAvatar, GroupChatView, GroupStart, useGroups } from './GroupChat';

/* ---------- 时间显示 ---------- */
const ONLINE = 5 * 60_000;
const isOnline = (u: DmUser) => !!u.lastSeenAt && Date.now() - u.lastSeenAt < ONLINE;
function lastSeen(u: DmUser) {
  if (!u.lastSeenAt) return '很久没上线';
  const diff = Date.now() - u.lastSeenAt;
  if (diff < ONLINE) return '在线';
  const m = Math.floor(diff / 60000);
  if (m < 60) return `${m} 分钟前在线`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前在线`;
  return `${dayLabel(u.lastSeenAt)}在线`;
}

/* ---------- 聊天列表 ---------- */
function useConversations() {
  return useQuery({
    queryKey: ['dm-convs'],
    queryFn: () => api<Conversation[]>('/dm/conversations'),
    refetchInterval: 8000,
  });
}

function NewChat({ onClose }: { onClose: () => void }) {
  const nav = useNavigate();
  const me = useMe();
  const [q, setQ] = useState('');
  const kw = q.trim();
  const r = useQuery({
    queryKey: ['dm-user-search', kw],
    queryFn: () => api<Page<User>>(`/search?type=users&q=${encodeURIComponent(kw)}`),
    enabled: !!kw,
  });
  const users = (r.data?.items ?? []).filter((u) => u.id !== me.id);
  return (
    <Modal title="新的私信" onClose={onClose} className="new-chat">
      <div className="modal-body" style={{ paddingBottom: 8 }}>
        <label className="search-box">
          <Search size={18} />
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索名字、用户名或班级" aria-label="搜索同学" />
        </label>
      </div>
      {!kw ? (
        <p className="muted center small" style={{ padding: '12px 16px 24px' }}>
          输入名字找到要私信的同学
        </p>
      ) : r.isPending ? (
        <Spinner />
      ) : !users.length ? (
        <Empty title="没找到" />
      ) : (
        users.map((u) => (
          <button
            key={u.id}
            className="user-row"
            style={{ width: '100%', textAlign: 'left' }}
            onClick={() => {
              onClose();
              nav(`/messages/${u.username}`);
            }}
          >
            <Avatar src={u.avatar} name={u.displayName} size={40} decoration={u.avatarDecoration} />
            <div style={{ minWidth: 0 }}>
              <div className="name">
                <span className="ellipsis" data-admin={u.role === 'admin' || undefined}>{u.displayName}</span>
                <Verified user={u} size={15} />
              </div>
              <div className="muted small ellipsis">
                @{u.username}
                {u.className && ` · ${u.className}`}
              </div>
            </div>
          </button>
        ))
      )}
    </Modal>
  );
}

function GroupItem({ g, active, i }: { g: GroupSummary; active: boolean; i: number }) {
  const last = g.last;
  return (
    <Link to={`/groups/${g.id}`} className={`dm-item ${active ? 'active' : ''}`} style={{ '--i': i } as CSSProperties}>
      <span className="dm-ava">
        <GroupAvatar name={g.name} avatar={g.avatar} size="md" />
      </span>
      <span className="dm-item-main">
        <span className="dm-item-top">
          <span className="name">
            <Users size={14} className="group-icon" aria-label="群聊" />
            <span className="ellipsis">{g.name}</span>
          </span>
          <span className="dm-time">{listTime(g.lastActivityAt)}</span>
        </span>
        <span className="dm-item-bottom">
          <span className="dm-preview">
            {!last ? (
              ''
            ) : last.kind === 'system' ? (
              <i>{last.content}</i>
            ) : (
              <>
                <span className="dm-you">{last.senderName}：</span>
                {last.deleted ? <i>{last.moderated ? '消息违规，已被系统撤回' : '消息已撤回'}</i> : last.blocked ? <i>已拉黑</i> : emojiText(last.content) || (last.images ? '[图片]' : '')}
              </>
            )}
          </span>
          {g.unread > 0 && <span className="dm-unread">{g.unread > 99 ? '99+' : g.unread}</span>}
        </span>
      </span>
    </Link>
  );
}

function ChatList({ active, activeGroup }: { active?: string; activeGroup?: number }) {
  const me = useMe();
  const q = useConversations();
  const groups = useGroups();
  const [filter, setFilter] = useState('');
  const [picking, setPicking] = useState(false);
  const [grouping, setGrouping] = useState(false);
  const f = filter.trim().toLowerCase();
  const items = (q.data ?? []).filter(
    (c) => !f || c.peer.displayName.toLowerCase().includes(f) || c.peer.username.toLowerCase().includes(f),
  );
  const groupItems = (groups.data ?? []).filter((g) => !f || g.name.toLowerCase().includes(f));
  // 私信和群聊按最后活动时间混排
  const rows = [
    ...items.map((c) => ({ t: c.last.createdAt, c, g: undefined })),
    ...groupItems.map((g) => ({ t: g.lastActivityAt, c: undefined, g })),
  ].sort((a, b) => b.t - a.t);
  return (
    <aside className="dm-list">
      <div className="dm-list-head">
        <h1>私信</h1>
        <span className="dm-list-actions">
          <button className="icon-btn" onClick={() => setGrouping(true)} aria-label="群聊" title="建群 / 加入群聊">
            <Users size={20} />
          </button>
          <button className="icon-btn" onClick={() => setPicking(true)} aria-label="新的私信" title="新的私信">
            <MessageSquarePlus size={20} />
          </button>
        </span>
      </div>
      <div className="dm-search">
        <label className="search-box">
          <Search size={16} />
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="搜索" aria-label="搜索聊天" />
        </label>
      </div>
      {!f && <CompanionStrip />}
      <div className="dm-items">
        {q.isPending ? (
          <Spinner />
        ) : !rows.length ? (
          f ? (
            <p className="muted center small" style={{ padding: 24 }}>
              没有匹配的聊天
            </p>
          ) : (
            <div className="dm-list-empty">
              <p>还没有私信</p>
              <button className="btn btn-primary sm" onClick={() => setPicking(true)}>
                给同学发一条
              </button>
            </div>
          )
        ) : (
          rows.map(({ c, g }, i) => {
            if (g) return <GroupItem key={`g${g.id}`} g={g} i={i} active={activeGroup === g.id} />;
            if (!c) return null;
            const mine = c.last.senderId === me.id;
            return (
              <Link
                key={c.peer.id}
                to={`/messages/${c.peer.username}`}
                className={`dm-item ${active === c.peer.username ? 'active' : ''}`}
                style={{ '--i': i } as CSSProperties}
              >
                <span className="dm-ava">
                  <Avatar src={c.peer.avatar} name={c.peer.displayName} size={50} decoration={c.peer.avatarDecoration} />
                  {isOnline(c.peer) && <i className="online-dot" />}
                </span>
                <span className="dm-item-main">
                  <span className="dm-item-top">
                    <span className="name">
                      <span className="ellipsis" data-admin={c.peer.role === 'admin' || undefined}>{c.peer.displayName}</span>
                      <Verified user={c.peer} size={15} />
                    </span>
                    <span className="dm-time">
                      {mine && !c.last.deleted && (c.last.read ? <CheckCheck size={15} className="tick read" /> : <Check size={15} className="tick" />)}
                      {listTime(c.last.createdAt)}
                    </span>
                  </span>
                  <span className="dm-item-bottom">
                    <span className="dm-preview">
                      {mine && <span className="dm-you">你：</span>}
                      {c.last.deleted ? <i>消息已撤回</i> : emojiText(c.last.content) || (c.last.images?.length ? '[图片]' : '')}
                    </span>
                    {c.unread > 0 && <span className="dm-unread">{c.unread > 99 ? '99+' : c.unread}</span>}
                  </span>
                </span>
              </Link>
            );
          })
        )}
      </div>
      {picking && <NewChat onClose={() => setPicking(false)} />}
      {grouping && <GroupStart onClose={() => setGrouping(false)} />}
    </aside>
  );
}

/** 私信列表顶部：我的伙伴（没有就不显示） */
function CompanionStrip() {
  const q = useMyCompanions();
  const items = q.data?.items.filter((c) => !c.disabled) ?? [];
  if (!items.length) return null;
  return (
    <div className="dm-companions" aria-label="我的伙伴">
      {items.slice(0, 12).map((c) => (
        <Link key={c.id} to={`/c/${c.username}`} className="dm-companion" title={`${c.displayName} · Lv${c.level}`}>
          <CompanionArt c={c} size="sm" />
          <span className="ellipsis">{c.displayName}</span>
        </Link>
      ))}
      <Link to="/companions" className="dm-companion more">
        <span className="cp-art sm"><Sparkles size={22} /></span>
        <span>广场</span>
      </Link>
    </div>
  );
}

/* ---------- 对话 ---------- */

const MESSAGE_MAX_LENGTH = 2000;
type ChatMessage = DmMessage & { localImages?: File[] };

const recalled = (m: ChatMessage): ChatMessage => ({ ...m, deleted: true, content: '', images: [], markup: null, localImages: undefined });

/** 已发出的按 id 排序，发送中 / 失败的放在最后 */
const normalize = (list: ChatMessage[]) => [
  ...list.filter((m) => !m.pending && !m.failed).sort((a, b) => a.id - b.id),
  ...list.filter((m) => m.pending || m.failed),
];
function merge(list: ChatMessage[], incoming: DmMessage[], edited: DmMessage[] = [], deletedIds: number[] = []) {
  const byId = new Map(list.map((m) => [m.id, m]));
  let changed = false;
  const update = (m: DmMessage, existing: ChatMessage | undefined) => {
    if (existing?.deleted || (existing && !m.deleted && m.mutationVersion <= existing.mutationVersion)) return;
    byId.set(m.id, m.deleted ? recalled(m) : m);
    changed = true;
  };
  for (const m of incoming) update(m, byId.get(m.id));
  for (const m of edited) {
    const existing = byId.get(m.id);
    if (existing) update(m, existing);
  }
  for (const id of deletedIds) {
    const existing = byId.get(id);
    if (!existing || existing.deleted) continue;
    byId.set(id, recalled(existing));
    changed = true;
  }
  return changed ? normalize([...byId.values()]) : list;
}

type Ctx = { id: number; x: number; y: number } | null;

/** 一个私信对话。embedded：嵌在伙伴页「记录」里，不显示头部 */
export function ChatView({ username, embedded }: { username: string; embedded?: boolean }) {
  const me = useMe();
  const qc = useQueryClient();
  const nav = useNavigate();
  const [peer, setPeer] = useState<DmUser | null>(null);
  const [block, setBlock] = useState<ChatPage['block'] | null>(null);
  const toggleBlock = useBlockToggle();
  const [msgs, setMsgs] = useState<ChatMessage[]>([]);
  const [readUpTo, setReadUpTo] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [ctx, setCtx] = useState<Ctx>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const emojiRange = useRef<[number, number] | null>(null);
  const localId = useRef(0);
  const stick = useRef(true);
  const prepend = useRef<{ height: number; top: number } | null>(null);
  const loadingOlder = useRef(false);
  // 发送响应可能先收到更大的 id；轮询只推进自己读过的游标。
  const pollCursor = useRef(0);
  const mutationCursor = useRef(0);
  const [cmdOpen, setCmdOpen] = useState(false);
  const isBot = peer?.role === 'bot' && !!peer.appBot;
  const isBlocked = !!(block?.iBlocked || block?.blockedMe);
  const botInfo = useQuery({
    queryKey: ['bot-info', username],
    queryFn: () => api<BotInfo>(`/bots/info/${username}`),
    enabled: isBot,
    staleTime: 60_000,
  });
  const commands = botInfo.data?.commands ?? [];

  const markRead = useCallback(() => {
    api(`/dm/with/${username}/read`, { method: 'POST' })
      .then(() => {
        qc.invalidateQueries({ queryKey: ['dm-unread'] });
        qc.invalidateQueries({ queryKey: ['dm-convs'] });
      })
      .catch(() => {});
  }, [username, qc]);

  // 首次加载
  useEffect(() => {
    let alive = true;
    stick.current = true;
    api<ChatPage>(`/dm/with/${username}`)
      .then((r) => {
        if (!alive) return;
        pollCursor.current = r.messages.at(-1)?.id ?? 0;
        mutationCursor.current = r.mutationCursor;
        setPeer(r.peer);
        setBlock(r.block);
        setMsgs(r.messages);
        setHasMore(r.hasMore);
        setReadUpTo(r.peerReadUpTo);
        setLoading(false);
        markRead();
      })
      .catch((e) => alive && (setError((e as Error).message), setLoading(false)));
    return () => {
      alive = false;
    };
  }, [username, markRead]);

  // 轮询新消息
  useEffect(() => {
    if (loading || error) return;
    let alive = true;
    let polling = false;
    const tick = async () => {
      if (polling) return;
      polling = true;
      try {
        // 不在旧消息加载期间推进游标：否则可能漏掉尚未加载的消息的变更。
        while (alive && !loadingOlder.current && document.visibilityState !== 'hidden') {
          const r = await api<ChatPage>(`/dm/with/${username}?after=${pollCursor.current}&mutationsAfter=${mutationCursor.current}`);
          if (!alive || loadingOlder.current) return;
          pollCursor.current = r.messages.at(-1)?.id ?? pollCursor.current;
          mutationCursor.current = r.mutationCursor;
          setPeer(r.peer);
          setBlock(r.block);
          setReadUpTo(r.peerReadUpTo);
          if (r.messages.length || r.edited.length || r.deletedIds.length) {
            setMsgs((m) => merge(m, r.messages, r.edited, r.deletedIds));
          }
          if (r.messages.some((x) => x.senderId !== me.id)) markRead();
          if (!r.hasMoreMutations) break;
        }
      } catch {
        /* 网络抖动，下次再试 */
      } finally {
        polling = false;
      }
    };
    const t = setInterval(tick, 2500);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [username, loading, error, me.id, markRead]);

  // 滚动：往上加载旧消息时保持位置；在底部时跟随新消息
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (prepend.current != null) {
      el.scrollTop = prepend.current.top + el.scrollHeight - prepend.current.height;
      prepend.current = null;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [msgs, loading]);

  // 输入栏或键盘改变可见高度时，原本在底部的会话继续显示最新消息。
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !('ResizeObserver' in window)) return;
    const observer = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [error]);

  const onScroll = async () => {
    const el = scroller.current!;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (el.scrollTop < 120 && hasMore && !loadingOlder.current && msgs.length) {
      loadingOlder.current = true;
      try {
        const first = msgs.find((m) => m.id > 0)?.id ?? 0;
        const r = await api<ChatPage>(`/dm/with/${username}?before=${first}`);
        prepend.current = { height: el.scrollHeight, top: el.scrollTop };
        setHasMore(r.hasMore);
        setMsgs((m) => merge(m, r.messages));
      } finally {
        loadingOlder.current = false;
      }
    }
  };

  const confirmBot = () => !isBot || !peer || confirmBotInteraction(me.id, peer);

  const send = async (retry?: ChatMessage, quick?: string) => {
    if (!peer || isBlocked) return;
    const text = retry ? retry.content : quick ?? draft.trim();
    const attachments = retry ? retry.localImages : quick ? undefined : files;
    if ((!text && !attachments?.length) || !confirmBot()) return;
    if (!retry && quick == null) {
      setDraft('');
      setFiles([]);
      emojiRange.current = null;
    }
    const temp: ChatMessage = {
      id: retry?.id ?? --localId.current,
      senderId: me.id,
      content: text,
      images: [],
      localImages: attachments?.length ? attachments : undefined,
      deleted: false,
      createdAt: retry?.createdAt ?? Date.now(),
      mutationVersion: 0,
      pending: true,
    };
    stick.current = true;
    setMsgs((m) => normalize(retry ? m.map((x) => (x.id === retry.id ? temp : x)) : [...m, temp]));
    try {
      let form: FormData | undefined;
      if (attachments?.length) {
        form = new FormData();
        form.set('content', text);
        for (const file of attachments) form.append('images', file);
      }
      const real = await api<DmMessage>(`/dm/with/${username}`, form ? { form } : { body: { content: text } });
      setMsgs((m) => normalize(m.some((x) => x.id === real.id) ? m.filter((x) => x.id !== temp.id) : m.map((x) => (x.id === temp.id ? real : x))));
      qc.invalidateQueries({ queryKey: ['dm-convs'] });
    } catch (e) {
      setMsgs((m) => m.map((x) => (x.id === temp.id ? { ...x, pending: false, failed: true } : x)));
      toast((e as Error).message, 'error');
    }
  };

  /** 点了机器人消息下面的按钮 */
  const press = async (m: DmMessage, b: { text: string; data?: string; url?: string }) => {
    if (!isBot || isBlocked) return;
    if (b.url) {
      window.open(b.url, '_blank', 'noopener');
      return;
    }
    if (b.data === undefined || !confirmBot()) return;
    try {
      const r = await api<{ text: string; alert: boolean }>(`/dm/messages/${m.id}/callback`, { body: { data: b.data } });
      if (r.text) (r.alert ? alert(r.text) : toast(r.text));
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  // 机器人最近一条带键盘的消息：键盘一直显示在输入框上面，直到它发了 removeKeyboard
  const replyKeyboard = (() => {
    if (!isBot) return null;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const mk = !msgs[i].deleted && msgs[i].senderId !== me.id ? msgs[i].markup : null;
      if (mk?.removeKeyboard) return null;
      if (mk?.keyboard?.length) return mk.keyboard;
    }
    return null;
  })();

  const chooseImages = (e: ChangeEvent<HTMLInputElement>) => {
    const chosen = Array.from(e.currentTarget.files ?? []);
    e.currentTarget.value = '';
    const accepted = chosen.filter((file) => DM_IMAGE_TYPES.includes(file.type) && file.size > 0 && file.size <= DM_IMAGE_MAX_BYTES);
    const slots = DM_IMAGE_LIMIT - files.length;
    if (accepted.length) setFiles([...files, ...accepted.slice(0, slots)]);
    if (accepted.length < chosen.length) toast('请选择不超过 8 MiB 的 JPG、PNG、WebP 或 GIF 图片', 'error');
    if (accepted.length > slots) toast(`每条消息最多可发 ${DM_IMAGE_LIMIT} 张图片`, 'error');
  };

  const saveEmojiRange = () => {
    const el = input.current;
    if (el) emojiRange.current = [el.selectionStart, el.selectionEnd];
  };
  const insertEmoji = (emoji: string) => {
    const el = input.current;
    if (!el) return;
    const [start, end] = emojiRange.current ?? [el.selectionStart, el.selectionEnd];
    emojiRange.current = null;
    if (el.value.length - (end - start) + emoji.length > MESSAGE_MAX_LENGTH) return;
    // 保持表情面板或输入框当前的焦点，不主动弹出键盘。
    el.setRangeText(emoji, start, end, 'end');
    setDraft(el.value);
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  // 输入框随内容长高
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft]);

  useEscape(() => setCtx(null), ctx !== null);
  useEffect(() => {
    if (!ctx) return;
    const close = () => setCtx(null);
    const otherKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') close();
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', otherKey);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', otherKey);
    };
  }, [ctx]);

  const recall = async (m: DmMessage) => {
    setCtx(null);
    if (!confirm('撤回这条消息？双方都将看不到内容。')) return;
    try {
      await api(`/dm/messages/${m.id}`, { method: 'DELETE' });
      setMsgs((l) => l.map((x) => (x.id === m.id ? recalled(x) : x)));
      qc.invalidateQueries({ queryKey: ['dm-convs'] });
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const openCtx = (e: MouseEvent, m: DmMessage) => {
    if (m.deleted || m.pending || m.failed || (!m.content && m.senderId !== me.id)) return;
    e.preventDefault();
    setCtx({ id: m.id, x: Math.min(e.clientX, window.innerWidth - 180), y: Math.min(e.clientY, window.innerHeight - 110) });
  };
  const contextMessage = ctx ? msgs.find((m) => m.id === ctx.id && !m.deleted) : undefined;
  const canSend = !loading && (!!draft.trim() || files.length > 0);

  if (error) {
    return (
      <section className="dm-chat">
        {!embedded && <header className="dm-chat-head">
          <button className="icon-btn dm-back" onClick={() => nav('/messages')} aria-label="返回">
            <ArrowLeft size={20} />
          </button>
        </header>}
        <Empty title="打不开这个对话">{error}</Empty>
      </section>
    );
  }

  return (
    <section className={`dm-chat ${embedded ? 'embedded' : ''}`}>
      {!embedded && <header className="dm-chat-head">
        <button className="icon-btn dm-back" onClick={() => nav('/messages')} aria-label="返回聊天列表">
          <ArrowLeft size={20} />
        </button>
        {peer && (
          <Link to={`/u/${peer.username}`} className="dm-peer">
            <span className="dm-ava">
              <Avatar src={peer.avatar} name={peer.displayName} size={40} decoration={peer.avatarDecoration} />
              {isOnline(peer) && <i className="online-dot" />}
            </span>
            <span style={{ minWidth: 0 }}>
              <span className="name">
                <span className="ellipsis" data-admin={peer.role === 'admin' || undefined}>{peer.displayName}</span>
                <Verified user={peer} size={15} />
                {isBot && <span className="tag bot">机器人</span>}
              </span>
              <span className={`dm-status ${isOnline(peer) ? 'on' : ''}`}>
                {isBot ? (botInfo.data?.disabled ? '已停用' : `@${peer.username}`) : lastSeen(peer)}
              </span>
            </span>
          </Link>
        )}
        {botInfo.data?.live2d && (
          <Link to={`/c/${username}`} className="btn btn-outline sm dm-companion-btn" title="去陪伴页，和它面对面聊">
            <Sparkles size={15} /> 陪伴
          </Link>
        )}
      </header>}

      <div className="dm-scroll" ref={scroller} onScroll={onScroll}>
        {loading ? (
          <Spinner />
        ) : !msgs.length ? (
          <div className="dm-hello">
            <Avatar src={peer?.avatar} name={peer?.displayName ?? ''} size={72} decoration={peer?.avatarDecoration} />
            <b data-admin={peer?.role === 'admin' || undefined}>{peer?.displayName}</b>
            {isBot ? (
              <>
                <span>{peer?.bio || '这是一个机器人。'}</span>
                <button type="button" className="btn btn-primary" disabled={isBlocked} onClick={() => void send(undefined, '/start')}>开始</button>
              </>
            ) : (
              <span>还没有消息，打个招呼吧 👋</span>
            )}
          </div>
        ) : (
          <div className="dm-msgs">
            {hasMore && <Spinner size={22} />}
            {dmRuns(msgs).map((run) => {
              const theirs = msgs[run[0]].senderId !== me.id;
              const head = msgs[run[0]];
              const prevMsg = msgs[run[0] - 1];
              const bubbles = run.map((i) => {
                const m = msgs[i];
                const prev = msgs[i - 1];
                const next = msgs[i + 1];
                const newDay = !prev || dayKey(prev.createdAt) !== dayKey(m.createdAt);
                const near = (a?: DmMessage) => !!a && a.senderId === m.senderId && Math.abs(a.createdAt - m.createdAt) < 5 * 60_000;
                const first = newDay || !near(prev);
                const last = !near(next) || (!!next && dayKey(next.createdAt) !== dayKey(m.createdAt));
                const mine = m.senderId === me.id;
                const images = m.localImages ?? m.images;
                const jumbo = !m.deleted && !images?.length ? jumboEmoji(m.content) : null;
                return (
                  <div
                    key={m.id}
                    className={`dm-bubble ${mine ? 'mine' : 'theirs'} ${first ? 'first' : ''} ${last ? 'last' : ''} ${m.deleted ? 'deleted' : ''} ${m.pending ? 'pending' : ''} ${jumbo ? 'jumbo' : ''}`}
                    onContextMenu={(e) => openCtx(e, m)}
                  >
                    {m.deleted ? (
                      <span className="dm-text">
                        <Undo2 size={14} /> 消息已撤回
                      </span>
                    ) : (
                      <>
                        {!!images?.length && (
                          <div className="dm-image-grid" data-single={images.length === 1 || undefined}>
                            {images.map((source, index) => (
                              <DmImage key={index} source={source} number={index + 1} />
                            ))}
                          </div>
                        )}
                        {jumbo ? <JumboEmoji list={jumbo} /> : m.content && <PlainText text={m.content} />}
                        {!mine && !!m.markup?.inline?.length && (
                          <div className="dm-inline-kb">
                            {m.markup.inline.map((row, ri) => (
                              <div className="dm-inline-row" key={ri}>
                                {row.map((b, bi) => (
                                  <button type="button" key={bi} disabled={isBlocked} onClick={() => void press(m, b)}>
                                    {b.text}
                                    {b.url && <ExternalLink size={12} />}
                                  </button>
                                ))}
                              </div>
                            ))}
                          </div>
                        )}
                      </>
                    )}
                    <span className="dm-meta">
                      {m.editedAt && !m.deleted ? '已编辑 ' : ''}
                      {hm(m.createdAt)}
                      {mine &&
                        (m.failed ? (
                          <button className="dm-retry" disabled={isBlocked} onClick={() => send(m)} title="发送失败，点击重试" aria-label="重试">
                            <AlertCircle size={14} />
                          </button>
                        ) : m.pending ? (
                          <Clock size={13} />
                        ) : readUpTo >= m.id ? (
                          <CheckCheck size={15} className="read" />
                        ) : (
                          <Check size={15} />
                        ))}
                      {mine && !m.deleted && !m.pending && !m.failed && !!images?.length && (
                        <button
                          type="button"
                          className="dm-image-recall"
                          onClick={() => recall(m)}
                          aria-label="撤回图片消息"
                          title="撤回消息"
                        >
                          <Undo2 size={15} />
                        </button>
                      )}
                    </span>
                  </div>
                );
              });
              return (
                <Fragment key={head.id}>
                  {(!prevMsg || dayKey(prevMsg.createdAt) !== dayKey(head.createdAt)) && (
                    <div className="dm-day">
                      <span>{dayLabel(head.createdAt)}</span>
                    </div>
                  )}
                  {theirs && peer ? (
                    // 对方连着发的一组：左边一个头像，往上滑时停在顶部，下一组上来再把它顶走（像 Telegram）
                    <div className="dm-run">
                      <Link to={`/u/${peer.username}`} className="dm-run-ava" aria-label={peer.displayName}>
                        <Avatar src={peer.avatar} name={peer.displayName} size={32} decoration={peer.avatarDecoration} />
                      </Link>
                      <div className="dm-run-col">{bubbles}</div>
                    </div>
                  ) : (
                    bubbles
                  )}
                </Fragment>
              );
            })}
          </div>
        )}
      </div>

      {block?.iBlocked || block?.blockedMe ? (
        <div className="dm-compose dm-blocked">
          {block.iBlocked ? (
            <>
              <span>你已拉黑对方，不能互发消息</span>
              <button
                type="button"
                className="btn btn-outline sm"
                onClick={async () => {
                  if (peer && (await toggleBlock(peer, true)) === false) setBlock({ iBlocked: false, blockedMe: block.blockedMe });
                }}
              >
                解除拉黑
              </button>
            </>
          ) : (
            <span>对方设置了不接受你的消息</span>
          )}
        </div>
      ) : (
      <form
        className="dm-compose"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSend) send();
        }}
      >
        {files.length > 0 && (
          <div className="dm-draft-images" aria-label="待发送图片">
            {files.map((file, index) => (
              <DmImage
                key={index}
                source={file}
                number={index + 1}
                onRemove={() => setFiles((list) => list.filter((_, i) => i !== index))}
              />
            ))}
          </div>
        )}
        {replyKeyboard && (
          <div className="dm-reply-kb">
            {replyKeyboard.map((row, ri) => (
              <div className="dm-reply-row" key={ri}>
                {row.map((t, ti) => (
                  <button type="button" key={ti} onClick={() => void send(undefined, t)}>{t}</button>
                ))}
              </div>
            ))}
          </div>
        )}
        {cmdOpen && commands.length > 0 && (
          <div className="dm-cmd-menu" role="menu">
            {commands.map((c) => (
              <button
                type="button"
                key={c.command}
                onClick={() => {
                  setCmdOpen(false);
                  void send(undefined, `/${c.command}`);
                }}
              >
                <b>/{c.command}</b>
                <span className="muted">{c.description}</span>
              </button>
            ))}
          </div>
        )}
        <div className="dm-compose-row">
          {isBot && commands.length > 0 && (
            <button
              type="button"
              className={`icon-btn accent dm-cmd-btn ${cmdOpen ? 'on' : ''}`}
              onClick={() => setCmdOpen((v) => !v)}
              aria-label="命令菜单"
              aria-expanded={cmdOpen}
              title="命令菜单"
            >
              <SquareSlash size={20} />
            </button>
          )}
          <input ref={fileInput} type="file" accept={DM_IMAGE_TYPES.join(',')} multiple hidden onChange={chooseImages} />
          <button
            type="button"
            className="icon-btn accent"
            disabled={loading || files.length >= DM_IMAGE_LIMIT}
            onClick={() => fileInput.current?.click()}
            aria-label="添加图片"
            title="添加图片"
          >
            <ImagePlus size={20} />
          </button>
          <EmojiPicker className="icon-btn accent" disabled={loading} onOpen={saveEmojiRange} onPick={insertEmoji} />
          <textarea
            ref={input}
            rows={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKey}
            placeholder="发消息…"
            aria-label="消息"
            maxLength={MESSAGE_MAX_LENGTH}
            disabled={loading}
          />
          <button className={`dm-send ${canSend ? 'ready' : ''}`} disabled={!canSend} aria-label="发送" title="发送（Enter）">
            <Send size={20} />
          </button>
        </div>
      </form>
      )}

      {ctx && contextMessage && (
        <div className="menu dm-ctx" style={{ left: ctx.x, top: ctx.y }} onPointerDown={(e) => e.stopPropagation()} role="menu">
          {contextMessage.content && (
            <button
              onClick={() => {
                navigator.clipboard.writeText(contextMessage.content).then(() => toast('已复制'));
                setCtx(null);
              }}
            >
              <Copy size={17} /> 复制
            </button>
          )}
          {contextMessage.senderId === me.id && (
            <button className="danger" onClick={() => recall(contextMessage)}>
              <Trash2 size={17} /> 撤回
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/** 把消息按「同一个人、同一天、连着发」分组，返回每组的下标 */
function dmRuns(msgs: DmMessage[]) {
  const runs: number[][] = [];
  msgs.forEach((m, i) => {
    const prev = msgs[i - 1];
    if (prev && prev.senderId === m.senderId && dayKey(prev.createdAt) === dayKey(m.createdAt)) runs[runs.length - 1].push(i);
    else runs.push([i]);
  });
  return runs;
}

export function Messages() {
  const { username, groupId } = useParams();
  const gid = groupId ? Number(groupId) : undefined;
  const open = !!username || !!gid;
  useLayoutEffect(() => {
    const root = document.documentElement;
    const viewport = window.visualViewport;
    if (!isAndroid || !viewport) return;
    // 一些 WebView 的 IME 只缩小 VisualViewport，100dvh 不会跟着变。
    const resize = () => {
      root.style.setProperty('--dm-viewport-height', `${viewport.height}px`);
    };
    resize();
    viewport.addEventListener('resize', resize);
    return () => {
      viewport.removeEventListener('resize', resize);
      root.style.removeProperty('--dm-viewport-height');
    };
  }, []);
  useEffect(() => {
    document.title = '私信 · 校墙';
    return () => {
      document.title = '校墙';
    };
  }, []);
  return (
    <div className={`dm ${open ? 'has-chat' : ''}`}>
      <ChatList active={username} activeGroup={gid} />
      {gid ? (
        <GroupChatView key={gid} groupId={gid} />
      ) : username ? (
        <ChatView key={username} username={username} />
      ) : (
        <section className="dm-chat dm-placeholder">
          <span>选择一个聊天开始发消息</span>
        </section>
      )}
    </div>
  );
}
