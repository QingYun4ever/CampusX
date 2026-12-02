/**
 * 吧里的文字频道：像 Discord 一样，头像 + 名字 + 一串消息。
 * 不做内容审核；自己的消息 24 小时内能撤回，吧主、吧务能删任何一条、清理刷屏的人。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Ban, Flag, ImagePlus, Lock, Reply, Send, Trash2, X } from 'lucide-react';
import { EmojiPicker } from '../components/EmojiPicker';
import { PlainText } from '../components/PostCard';
import { JumboEmoji, jumboEmoji } from '../components/AnimatedEmoji';
import { ReportDialog } from '../components/Safety';
import { Avatar, Empty, openGallery, Spinner, toast, Verified } from '../components/ui';
import { NameText } from '../components/ProName';
import { api, thumb, uploadImage, type BoardDetail, type ChannelMessage, type ChannelMessagesPage } from '../lib/api';
import { isAndroid } from '../lib/android';
import { channelIcon } from './BoardChannels';
import { dayKey, dayLabel, hm } from './chat-time';
import './channels.css';

const MAX_LEN = 2000;
const MAX_IMAGES = 4;
const POLL_MS = 4000;
/** 同一个人 5 分钟内连着发的消息合成一组，只显示一次头像和名字 */
const GROUP_MS = 5 * 60_000;

type Draft = { key: string; file: File; url: string | null };
let draftSeq = 0;

export default function ChannelChat() {
  const { slug = '', id = '' } = useParams();
  const channelId = Number(id);
  const nav = useNavigate();
  const qc = useQueryClient();
  const board = useQuery({ queryKey: ['board', slug], queryFn: () => api<BoardDetail>(`/boards/${slug}`) });
  const channel = board.data?.channels?.find((c) => c.id === channelId);

  const [items, setItems] = useState<ChannelMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [canSpeak, setCanSpeak] = useState(false);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [text, setText] = useState('');
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [replyTo, setReplyTo] = useState<ChannelMessage | null>(null);
  const [sending, setSending] = useState(false);
  const [active, setActive] = useState<number | null>(null);
  const [reporting, setReporting] = useState<ChannelMessage | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const stick = useRef(true);
  const lastRead = useRef(0);
  const keepOffset = useRef<number | null>(null);

  // 安卓上输入法只缩小 visualViewport，跟私信一样手动跟着变高
  useLayoutEffect(() => {
    const root = document.documentElement;
    const viewport = window.visualViewport;
    if (!isAndroid || !viewport) return;
    const resize = () => root.style.setProperty('--dm-viewport-height', `${viewport.height}px`);
    resize();
    viewport.addEventListener('resize', resize);
    return () => {
      viewport.removeEventListener('resize', resize);
      root.style.removeProperty('--dm-viewport-height');
    };
  }, []);

  const merge = useCallback((incoming: ChannelMessage[], deletedIds: number[] = []) => {
    setItems((old) => {
      const map = new Map(old.map((m) => [m.id, m]));
      for (const m of incoming) map.set(m.id, m);
      for (const d of deletedIds) {
        const m = map.get(d);
        if (m && !m.deleted) map.set(d, { ...m, deleted: true, content: '', images: [], reply: null, canDelete: false, removed: !m.mine });
      }
      return [...map.values()].sort((a, b) => a.id - b.id);
    });
  }, []);

  const markRead = useCallback((lastId: number) => {
    if (lastId <= lastRead.current) return;
    lastRead.current = lastId;
    void api(`/channels/${channelId}/read`, { body: { id: lastId } }).catch(() => {});
  }, [channelId]);

  // 第一页
  useEffect(() => {
    let dead = false;
    setItems([]);
    setLoaded(false);
    setError('');
    lastRead.current = 0;
    api<ChannelMessagesPage>(`/channels/${channelId}/messages`).then(
      (p) => {
        if (dead) return;
        setItems(p.items);
        setHasMore(p.hasMore);
        setCanSpeak(p.canSpeak);
        setLoaded(true);
        stick.current = true;
      },
      (e) => !dead && setError((e as Error).message),
    );
    return () => {
      dead = true;
      // 回到吧首页时频道的未读点要更新
      void qc.invalidateQueries({ queryKey: ['board', slug] });
    };
  }, [channelId, slug, qc]);

  const lastId = items.length ? items[items.length - 1].id : 0;
  // 轮询新消息（页面在后台时不拉）
  useEffect(() => {
    if (!loaded) return;
    const t = setInterval(() => {
      if (document.hidden) return;
      api<ChannelMessagesPage>(`/channels/${channelId}/messages?after=${lastId}`).then(
        (p) => {
          if (p.items.length || p.deletedIds.length) merge(p.items, p.deletedIds);
          setCanSpeak(p.canSpeak);
        },
        () => {},
      );
    }, POLL_MS);
    return () => clearInterval(t);
  }, [loaded, lastId, channelId, merge]);

  useEffect(() => {
    if (loaded && lastId && !document.hidden) markRead(lastId);
  }, [loaded, lastId, markRead]);

  // 新消息来了、自己在最底下时跟着滚到底；翻出更早的消息时保持当前位置
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (keepOffset.current !== null) {
      el.scrollTop = el.scrollHeight - keepOffset.current;
      keepOffset.current = null;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [items]);

  const older = async () => {
    if (!items.length || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const p = await api<ChannelMessagesPage>(`/channels/${channelId}/messages?before=${items[0].id}`);
      const el = scroller.current;
      if (el) keepOffset.current = el.scrollHeight - el.scrollTop;
      merge(p.items);
      setHasMore(p.hasMore);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setLoadingOlder(false);
    }
  };

  const addFiles = (files: File[]) => {
    const list = files.filter((f) => f.type.startsWith('image/')).slice(0, MAX_IMAGES - drafts.length);
    if (files.length > list.length) toast(`一条消息最多 ${MAX_IMAGES} 张图片`, 'error');
    if (!list.length) return;
    const added = list.map((file) => ({ key: `d${++draftSeq}`, file, url: null }));
    setDrafts((d) => [...d, ...added]);
    for (const d of added) {
      uploadImage(d.file).then(
        (url) => setDrafts((arr) => arr.map((x) => (x.key === d.key ? { ...x, url } : x))),
        (e) => {
          toast((e as Error).message, 'error');
          setDrafts((arr) => arr.filter((x) => x.key !== d.key));
        },
      );
    }
  };

  const uploading = drafts.some((d) => !d.url);
  const ready = (text.trim() || drafts.length) && !uploading && !sending && text.length <= MAX_LEN;
  const send = async () => {
    if (!ready) return;
    setSending(true);
    try {
      const m = await api<ChannelMessage>(`/channels/${channelId}/messages`, {
        body: { content: text.trim(), images: drafts.map((d) => d.url!), replyTo: replyTo?.id ?? null },
      });
      setText('');
      setDrafts([]);
      setReplyTo(null);
      stick.current = true;
      merge([m]);
      ta.current?.focus();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSending(false);
    }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // 电脑上回车发送、Shift+回车换行；手机上回车就是换行，点按钮发送
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && window.matchMedia('(pointer: fine)').matches) {
      e.preventDefault();
      void send();
    }
  };

  const remove = async (m: ChannelMessage) => {
    setActive(null);
    if (!confirm(m.mine ? '撤回这条消息？' : '删除这条消息？')) return;
    try {
      await api(`/channels/${channelId}/messages/${m.id}`, { method: 'DELETE' });
      merge([], [m.id]);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const purge = async (m: ChannelMessage) => {
    setActive(null);
    if (!m.sender || !confirm(`删掉 ${m.sender.displayName} 在这个频道最近 24 小时的全部消息？`)) return;
    try {
      const r = await api<{ removed: number }>(`/channels/${channelId}/purge`, { body: { userId: m.sender.id } });
      toast(`删了 ${r.removed} 条`);
      const p = await api<ChannelMessagesPage>(`/channels/${channelId}/messages?after=${Math.max(0, (items[0]?.id ?? 1) - 1)}`);
      merge(p.items, p.deletedIds);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const manager = !!board.data?.myRole;
  const head = (
    <header className="ch-head">
      <button className="icon-btn" onClick={() => (history.length > 1 ? nav(-1) : nav(`/b/${slug}`))} aria-label="返回">
        <ArrowLeft size={20} />
      </button>
      {channel ? (
        <div className="ch-title">
          <b>
            {channelIcon(channel, 18)} {channel.name}
            {channel.private && <Lock size={14} className="muted" aria-label="私密频道" />}
          </b>
          <Link to={`/b/${slug}`} className="muted small ellipsis">
            {board.data?.name}吧{channel.topic && ` · ${channel.topic}`}
          </Link>
        </div>
      ) : (
        <b>频道</b>
      )}
    </header>
  );

  if (board.isError || error || (board.data && !channel)) {
    return (
      <section className="ch-chat">
        {head}
        <Empty title="进不了这个频道">{error || (board.error as Error | null)?.message || '频道不存在，或者你没有权限查看。'}</Empty>
      </section>
    );
  }

  return (
    <section className="ch-chat">
      {head}
      <div
        className="ch-scroll"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
        onClick={() => setActive(null)}
      >
        {!loaded ? (
          <Spinner />
        ) : (
          <>
            {hasMore ? (
              <button className="ch-older" onClick={older} disabled={loadingOlder}>
                {loadingOlder ? <Spinner size={16} inline /> : '加载更早的消息'}
              </button>
            ) : (
              channel && (
                <div className="ch-welcome">
                  <span className="ch-welcome-icon">{channelIcon(channel, 28)}</span>
                  <h3>欢迎来到 #{channel.name}</h3>
                  <p className="muted">
                    {channel.topic || '这是频道的开头。'}
                    <br />
                    {channel.private ? '私密频道：只有吧主、吧务和被加进来的同学能看到。' : '吧里的同学都能看到这里的消息。'}
                    文字频道不做内容审核，遇到骚扰可以长按（右键）消息举报。
                  </p>
                </div>
              )
            )}
            {items.map((m, i) => {
              const prev = items[i - 1];
              const newDay = !prev || dayKey(prev.createdAt) !== dayKey(m.createdAt);
              const grouped = !newDay && prev && !m.reply && prev.sender?.id === m.sender?.id && m.createdAt - prev.createdAt < GROUP_MS && !prev.deleted && !m.deleted;
              return (
                <div key={m.id}>
                  {newDay && <div className="ch-day"><span>{dayLabel(m.createdAt)}</span></div>}
                  <Message
                    m={m}
                    grouped={!!grouped}
                    active={active === m.id}
                    onToggle={() => setActive((a) => (a === m.id ? null : m.id))}
                    onReply={canSpeak ? () => { setActive(null); setReplyTo(m); ta.current?.focus(); } : undefined}
                    onDelete={m.canDelete ? () => remove(m) : undefined}
                    onReport={!m.mine && m.sender && !m.deleted ? () => { setActive(null); setReporting(m); } : undefined}
                    onPurge={manager && !m.mine && m.sender ? () => purge(m) : undefined}
                    onJump={(rid) => document.getElementById(`ch-m-${rid}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })}
                  />
                </div>
              );
            })}
          </>
        )}
      </div>
      {loaded && (canSpeak ? (
        <div className="ch-compose">
          {replyTo && (
            <div className="ch-replying">
              <Reply size={14} />
              <span className="ellipsis">
                回复 <b>{replyTo.sender?.displayName ?? '已注销'}</b>：{replyTo.content || (replyTo.images.length ? '[图片]' : '')}
              </span>
              <button className="icon-btn" onClick={() => setReplyTo(null)} aria-label="取消回复">
                <X size={14} />
              </button>
            </div>
          )}
          {drafts.length > 0 && (
            <div className="ch-drafts">
              {drafts.map((d) => (
                <div className="ch-draft" key={d.key}>
                  <img src={URL.createObjectURL(d.file)} alt="" onLoad={(e) => URL.revokeObjectURL(e.currentTarget.src)} />
                  {!d.url && <Spinner size={18} />}
                  <button className="thumb-remove" onClick={() => setDrafts((a) => a.filter((x) => x.key !== d.key))} aria-label="移除图片">
                    <X size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="ch-compose-row">
            <input
              ref={fileRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif"
              multiple
              hidden
              onChange={(e) => {
                addFiles([...(e.target.files ?? [])]);
                e.target.value = '';
              }}
            />
            <button className="icon-btn accent" onClick={() => fileRef.current?.click()} disabled={drafts.length >= MAX_IMAGES} aria-label="添加图片">
              <ImagePlus size={20} />
            </button>
            <EmojiPicker onPick={(e) => setText((t) => (t + e).slice(0, MAX_LEN))} />
            <textarea
              ref={ta}
              value={text}
              rows={1}
              maxLength={MAX_LEN}
              placeholder={channel ? `在 #${channel.name} 里说点什么` : '发消息'}
              aria-label="消息"
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKey}
              onPaste={(e) => {
                const files = [...e.clipboardData.files];
                if (files.length) {
                  e.preventDefault();
                  addFiles(files);
                }
              }}
            />
            <button className={`dm-send${ready ? ' ready' : ''}`} onClick={send} disabled={!ready} aria-label="发送">
              {sending ? <Spinner size={18} inline /> : <Send size={20} />}
            </button>
          </div>
        </div>
      ) : (
        <div className="ch-cant">
          {channel?.locked ? '这个频道只有吧主和吧务能发言' : <>加入<Link to={`/b/${slug}`}>{board.data?.name}吧</Link>后才能在频道里发言</>}
        </div>
      ))}
      {reporting?.sender && (
        <ReportDialog
          targetType="user"
          targetId={reporting.sender.id}
          title="举报频道消息"
          context={`${board.data?.name ?? ''}吧 #${channel?.name ?? ''} 里 ${reporting.sender.displayName} 发的消息：${reporting.content.slice(0, 120) || (reporting.images.length ? `[${reporting.images.length} 张图片]` : '')}`}
          onClose={() => setReporting(null)}
        />
      )}
    </section>
  );
}

function Message({
  m,
  grouped,
  active,
  onToggle,
  onReply,
  onDelete,
  onReport,
  onPurge,
  onJump,
}: {
  m: ChannelMessage;
  grouped: boolean;
  active: boolean;
  onToggle: () => void;
  onReply?: () => void;
  onDelete?: () => void;
  onReport?: () => void;
  onPurge?: () => void;
  onJump: (id: number) => void;
}) {
  const [shown, setShown] = useState(false);
  const actions = useRef<HTMLDivElement>(null);
  // 点了最底下的消息，操作按钮会被输入框挡住：滚到能看见
  useEffect(() => {
    if (active) actions.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [active]);
  const hasActions = !m.deleted && (onReply || onDelete || onReport || onPurge);
  const body = m.deleted ? (
    <div className="ch-gone">{m.removed ? '消息已被吧务删除' : '消息已撤回'}</div>
  ) : m.blocked && !shown ? (
    <button className="ch-gone link" onClick={(e) => { e.stopPropagation(); setShown(true); }}>
      已拉黑的人的消息（点一下查看）
    </button>
  ) : (
    <>
      {m.reply && (
        <button className="ch-quote" onClick={(e) => { e.stopPropagation(); onJump(m.reply!.id); }}>
          <Reply size={12} /> <b>{m.reply.name}</b> <span className="ellipsis">{m.reply.content}</span>
        </button>
      )}
      {m.content && (m.images.length === 0 && jumboEmoji(m.content) ? <JumboEmoji list={jumboEmoji(m.content)!} /> : <PlainText text={m.content} />)}
      {m.images.length > 0 && (
        <div className="ch-images">
          {m.images.map((src, i) => (
            <img
              key={src}
              src={thumb(src)}
              alt=""
              loading="lazy"
              onClick={(e) => {
                e.stopPropagation();
                openGallery({ images: m.images, previews: m.images.map((s) => thumb(s)), index: i });
              }}
            />
          ))}
        </div>
      )}
    </>
  );
  return (
    <div
      id={`ch-m-${m.id}`}
      className={`ch-msg${grouped ? ' grouped' : ''}${active ? ' active' : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        if (hasActions) onToggle();
      }}
      onContextMenu={(e) => {
        if (!hasActions) return;
        e.preventDefault();
        onToggle();
      }}
    >
      {grouped ? (
        <time className="ch-side-time">{hm(m.createdAt)}</time>
      ) : m.sender ? (
        <Link to={`/u/${m.sender.username}`} onClick={(e) => e.stopPropagation()} className="ch-avatar">
          <Avatar src={m.sender.avatar} name={m.sender.displayName} size={40} decoration={m.sender.avatarDecoration} />
        </Link>
      ) : (
        <span className="ch-avatar"><Avatar src={null} name="?" size={40} /></span>
      )}
      <div className="ch-body">
        {!grouped && (
          <div className="ch-meta">
            {m.sender ? (
              <Link to={`/u/${m.sender.username}`} className="ch-name" onClick={(e) => e.stopPropagation()}>
                <NameText user={m.sender} />
              </Link>
            ) : (
              <span className="ch-name muted">已注销</span>
            )}
            {m.sender && <Verified user={m.sender} size={15} />}
            <time className="muted">{hm(m.createdAt)}</time>
          </div>
        )}
        {body}
      </div>
      {active && hasActions && (
        <div className="ch-actions" ref={actions} onClick={(e) => e.stopPropagation()}>
          {onReply && (
            <button onClick={onReply}>
              <Reply size={15} /> 回复
            </button>
          )}
          {onReport && (
            <button onClick={onReport}>
              <Flag size={15} /> 举报
            </button>
          )}
          {onDelete && (
            <button className="danger" onClick={onDelete}>
              <Trash2 size={15} /> {m.mine ? '撤回' : '删除'}
            </button>
          )}
          {onPurge && (
            <button className="danger" onClick={onPurge}>
              <Ban size={15} /> 清理 TA 的刷屏
            </button>
          )}
        </div>
      )}
    </div>
  );
}
