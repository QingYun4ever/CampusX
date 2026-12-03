/**
 * 伙伴页（/c/:username）：带 Live2D 形象的聊天机器人。
 *
 * - 陪伴：上面是形象，下面浮着最近几句对话和输入框。回复带情绪，形象跟着做表情、动嘴
 * - 小屋：养成。摸头、喂饭、摆家具，亲密度升级解锁家具
 * - 记录：完整聊天记录（就是私信）
 *
 * 没设形象的聊天机器人也能用这个页面，舞台上显示头像。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Hand, Lock, Paintbrush, Send } from 'lucide-react';
import { api, type ChatPage, type CompanionBond, type CompanionDetail, type DmMessage, type Furniture, type RoomSlot } from '../lib/api';
import { useMe } from '../lib/auth';
import { confirmBotInteraction } from '../lib/bot-disclosure';
import { isAndroid } from '../lib/android';
import { Live2DStage, type Live2DHandle } from '../live2d/Live2DStage';
import { EMOTIONS, MODELS, type Emotion } from '../live2d/catalog';
import { Avatar, Empty, Modal, Spinner, toast } from '../components/ui';
import { RiceModal } from '../components/RiceBowl';
import { Emoji } from '../components/AnimatedEmoji';
import { PlainText } from '../components/PostCard';
import { ChatView } from './Messages';
import './companion.css';

type Tab = 'stage' | 'room' | 'log';
const TABS: { id: Tab; name: string }[] = [
  { id: 'stage', name: '陪伴' },
  { id: 'room', name: '小屋' },
  { id: 'log', name: '记录' },
];

const isEmotion = (e: unknown): e is Emotion => typeof e === 'string' && (EMOTIONS as readonly string[]).includes(e);

export default function CompanionPage() {
  const { username = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const me = useMe();
  // 小屋还在测试，只有管理员能看到
  const tabs = me.role === 'admin' ? TABS : TABS.filter((t) => t.id !== 'room');
  const tab = (tabs.find((t) => t.id === params.get('t'))?.id ?? 'stage') as Tab;
  const nav = useNavigate();
  const qc = useQueryClient();
  const [riceOpen, setRiceOpen] = useState(false);
  const q = useQuery({
    queryKey: ['companion', username],
    queryFn: () => api<CompanionDetail>(`/companions/c/${username}`),
    staleTime: 10_000,
  });
  const setBond = useCallback(
    (bond: CompanionBond, rice?: number) =>
      qc.setQueryData<CompanionDetail>(['companion', username], (d) => (d ? { ...d, bond, rice: rice ?? d.rice } : d)),
    [qc, username],
  );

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

  // 每天第一次来看看：加亲密度
  const visited = useRef('');
  useEffect(() => {
    if (!q.data || visited.current === username) return;
    visited.current = username;
    if (q.data.bond.visitedToday) return;
    api<{ gained: number; bond: CompanionBond }>(`/companions/c/${username}/visit`, { method: 'POST' })
      .then((r) => {
        setBond(r.bond);
        if (r.gained) toast(`今天来看 ${q.data.companion.displayName} 了，亲密度 +${r.gained}`);
      })
      .catch(() => {});
  }, [q.data, username, setBond]);

  if (q.isError) {
    return (
      <div className="cp-page">
        <header className="cp-head">
          <button className="icon-btn" onClick={() => (window.history.state?.idx > 0 ? nav(-1) : nav('/companions'))} aria-label="返回">
            <ArrowLeft size={20} />
          </button>
        </header>
        <Empty title="打不开这个伙伴">{(q.error as Error).message}</Empty>
      </div>
    );
  }
  if (!q.data) {
    return (
      <div className="cp-page">
        <Spinner />
      </div>
    );
  }
  const d = q.data;
  const c = d.companion;
  const b = d.bond;
  const pct = b.next ? Math.round(((b.xp - b.from) / (b.next - b.from)) * 100) : 100;

  return (
    <div className={`cp-page tab-${tab}`}>
      <header className="cp-head">
        <button className="icon-btn" onClick={() => (window.history.state?.idx > 0 ? nav(-1) : nav('/companions'))} aria-label="返回">
          <ArrowLeft size={20} />
        </button>
        <Link to={`/u/${c.username}`} className="cp-who">
          <Avatar src={c.avatar} name={c.displayName} size={36} />
          <span className="cp-who-text">
            <b className="ellipsis">{c.displayName}</b>
            <span className="cp-level" title={`亲密度 ${b.xp}${b.next ? ` / ${b.next}` : ''}`}>
              <i className="cp-heart" aria-hidden>♥</i> Lv{b.level} {b.title}
              <span className="cp-xp" aria-hidden>
                <span style={{ width: `${pct}%` }} />
              </span>
            </span>
          </span>
        </Link>
        <button className="cp-rice-btn" onClick={() => setRiceOpen(true)} aria-label={`饭碗，${d.rice} 碗饭`} title="饭碗">
          <span aria-hidden>🍚</span> {d.rice}
        </button>
      </header>
      <nav className="cp-tabs" role="tablist">
        {tabs.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            className={tab === t.id ? 'on' : ''}
            onClick={() => setParams(t.id === 'stage' ? {} : { t: t.id }, { replace: true })}
          >
            {t.name}
          </button>
        ))}
      </nav>
      <div className="cp-body">
        {c.disabled ? (
          <Empty title="这个伙伴已停用">管理员停用了它，暂时不能聊天。</Empty>
        ) : tab === 'stage' ? (
          <StageTab d={d} username={username} onRice={() => setRiceOpen(true)} setBond={setBond} />
        ) : tab === 'room' ? (
          <RoomTab d={d} username={username} onRice={() => setRiceOpen(true)} setBond={setBond} />
        ) : (
          <div className="cp-log">
            <ChatView username={username} embedded />
          </div>
        )}
      </div>
      {riceOpen && <RiceModal onClose={() => setRiceOpen(false)} />}
    </div>
  );
}

/* ---------------- 陪伴 ---------------- */

/** 拉最近的对话、轮询新消息、发消息。机器人有新回复时调 onBot */
function useChat(username: string, onBot: (m: DmMessage) => void) {
  const me = useMe();
  const qc = useQueryClient();
  const [msgs, setMsgs] = useState<DmMessage[]>([]);
  const [ready, setReady] = useState(false);
  const [waiting, setWaiting] = useState(0);
  const cursor = useRef(0);
  const mutations = useRef(0);
  const botRef = useRef(onBot);
  botRef.current = onBot;
  const localId = useRef(0);

  const markRead = useCallback(() => {
    api(`/dm/with/${username}/read`, { method: 'POST' })
      .then(() => {
        void qc.invalidateQueries({ queryKey: ['dm-unread'] });
        void qc.invalidateQueries({ queryKey: ['dm-convs'] });
      })
      .catch(() => {});
  }, [username, qc]);

  useEffect(() => {
    let alive = true;
    api<ChatPage>(`/dm/with/${username}`)
      .then((r) => {
        if (!alive) return;
        cursor.current = r.messages.at(-1)?.id ?? 0;
        mutations.current = r.mutationCursor;
        setMsgs(r.messages);
        setReady(true);
        markRead();
      })
      .catch((e) => toast((e as Error).message, 'error'));
    return () => {
      alive = false;
    };
  }, [username, markRead]);

  useEffect(() => {
    if (!ready) return;
    let alive = true;
    let busy = false;
    const tick = async () => {
      if (busy || document.visibilityState === 'hidden') return;
      busy = true;
      try {
        const r = await api<ChatPage>(`/dm/with/${username}?after=${cursor.current}&mutationsAfter=${mutations.current}`);
        if (!alive) return;
        mutations.current = r.mutationCursor;
        if (r.messages.length) {
          cursor.current = r.messages.at(-1)!.id;
          setMsgs((old) => {
            const ids = new Set(old.map((m) => m.id));
            return [...old.filter((m) => m.id > 0 || !r.messages.some((x) => x.senderId === me.id && x.content === m.content)), ...r.messages.filter((m) => !ids.has(m.id))];
          });
          const fromBot = r.messages.filter((m) => m.senderId !== me.id);
          if (fromBot.length) {
            setWaiting(0);
            botRef.current(fromBot[fromBot.length - 1]);
            markRead();
          }
        }
        if (r.deletedIds.length) setMsgs((old) => old.map((m) => (r.deletedIds.includes(m.id) ? { ...m, deleted: true, content: '' } : m)));
      } catch {
        /* 下次再试 */
      } finally {
        busy = false;
      }
    };
    const t = setInterval(tick, waiting ? 1200 : 2500);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [ready, username, me.id, waiting, markRead]);

  // 等太久就不显示「正在输入」了
  useEffect(() => {
    if (!waiting) return;
    const t = setTimeout(() => setWaiting(0), 45_000);
    return () => clearTimeout(t);
  }, [waiting]);

  const send = async (text: string) => {
    const temp: DmMessage = { id: --localId.current, senderId: me.id, content: text, images: [], deleted: false, createdAt: Date.now(), mutationVersion: 0, pending: true };
    setMsgs((m) => [...m, temp]);
    setWaiting(Date.now());
    try {
      const real = await api<DmMessage>(`/dm/with/${username}`, { body: { content: text } });
      setMsgs((m) => (m.some((x) => x.id === real.id) ? m.filter((x) => x.id !== temp.id) : m.map((x) => (x.id === temp.id ? real : x))));
      void qc.invalidateQueries({ queryKey: ['dm-convs'] });
    } catch (e) {
      setWaiting(0);
      setMsgs((m) => m.map((x) => (x.id === temp.id ? { ...x, pending: false, failed: true } : x)));
      toast((e as Error).message, 'error');
    }
  };
  return { msgs, ready, waiting: !!waiting, send };
}

/** 说话时长：按字数估 */
const talkMs = (text: string) => Math.min(12000, 500 + [...text].length * 160);

function StageTab({ d, username, onRice, setBond }: { d: CompanionDetail; username: string; onRice: () => void; setBond: (b: CompanionBond, rice?: number) => void }) {
  const me = useMe();
  const qc = useQueryClient();
  const stage = useRef<Live2DHandle>(null);
  const [draft, setDraft] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const bubbles = useRef<HTMLDivElement>(null);
  const calmTimer = useRef(0);
  const c = d.companion;
  const live2d = c.live2d && MODELS[c.live2d] ? c.live2d : null;

  const react = useCallback((emotion: Emotion, text: string) => {
    stage.current?.think(false);
    stage.current?.emote(emotion);
    stage.current?.say(text);
    window.clearTimeout(calmTimer.current);
    // 说完过一会儿表情慢慢回到平常（本来就是平常就不动）
    if (emotion !== 'calm') calmTimer.current = window.setTimeout(() => stage.current?.emote('calm'), talkMs(text) + 5000);
  }, []);
  useEffect(() => () => window.clearTimeout(calmTimer.current), []);

  const chat = useChat(username, (m) => {
    react(isEmotion(m.emotion) ? m.emotion : 'calm', m.content);
    // 额度、饭、亲密度都可能变了
    void qc.invalidateQueries({ queryKey: ['companion', username] });
  });
  useEffect(() => {
    stage.current?.think(chat.waiting);
  }, [chat.waiting]);

  // 新消息时滚到底
  useLayoutEffect(() => {
    const el = bubbles.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat.msgs.length, chat.waiting]);
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [draft]);

  const q = d.quota;
  const freeLeft = Math.max(0, q.limit - q.used);
  const out = freeLeft === 0 && d.rice === 0;

  const send = () => {
    const text = draft.trim();
    if (!text) return;
    if (out) {
      toast('今天的免费次数用完了，买点饭再聊吧', 'error');
      onRice();
      return;
    }
    if (!confirmBotInteraction(me.id, c)) return;
    setDraft('');
    void chat.send(text);
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  // 点到它就算摸摸（不少模型没有头部判定区；每天次数服务端限制）
  const hit = async () => {
    if (!d.bond.patsLeft) return;
    try {
      const r = await api<{ gained: number; bond: CompanionBond }>(`/companions/c/${username}/pat`, { method: 'POST' });
      setBond(r.bond);
      if (r.gained) {
        stage.current?.emote('happy');
        floatText(`亲密度 +${r.gained}`);
      }
    } catch {
      /* 不打扰 */
    }
  };
  const [floats, setFloats] = useState<{ id: number; text: string }[]>([]);
  const floatText = (text: string) => {
    const id = Date.now() + Math.random();
    setFloats((f) => [...f, { id, text }]);
    window.setTimeout(() => setFloats((f) => f.filter((x) => x.id !== id)), 1600);
  };

  const recent = chat.msgs.filter((m) => !m.deleted && (m.content || m.images.length)).slice(-6);

  return (
    <div className="cp-stage">
      <div className={`cp-stage-art ${live2d ? '' : 'no-model'}`}>
        {live2d ? (
          <Live2DStage ref={stage} model={live2d} framing="stage" onHit={() => void hit()} />
        ) : (
          <button className="cp-avatar-stage" onClick={() => void hit()} aria-label={`摸摸 ${c.displayName}`}>
            <Avatar src={c.avatar} name={c.displayName} size={148} />
          </button>
        )}
        {floats.map((f) => (
          <span key={f.id} className="cp-float">♥ {f.text}</span>
        ))}
      </div>
      <div className="cp-talk">
        <div className="cp-bubbles" ref={bubbles} aria-live="polite">
          {!chat.ready ? null : !recent.length ? (
            <p className="cp-hello">{c.bio || `和 ${c.displayName} 说点什么吧`}</p>
          ) : (
            recent.map((m, i) => (
              <div
                key={m.id}
                className={`cp-bubble ${m.senderId === me.id ? 'mine' : 'theirs'} ${m.failed ? 'failed' : ''}`}
                style={{ '--age': recent.length - 1 - i } as CSSProperties}
              >
                {m.content ? <PlainText text={m.content} /> : <span className="muted">[图片]</span>}
              </div>
            ))
          )}
          {chat.waiting && (
            <div className="cp-bubble theirs typing" aria-label="正在输入">
              <i />
              <i />
              <i />
            </div>
          )}
        </div>
        <div className="cp-quota">
          {freeLeft > 0 ? (
            <span>今天还能免费聊 {freeLeft} 句{!q.pro && <> · Pro 每天 {q.proLimit} 句</>}</span>
          ) : d.rice > 0 ? (
            <span>免费次数用完了，接下来一句吃一碗饭（还有 {d.rice} 碗）</span>
          ) : (
            <span>
              免费次数用完了 ·{' '}
              <button className="link" onClick={onRice}>
                买点饭接着聊
              </button>
            </span>
          )}
        </div>
        <div className="cp-input">
          <textarea
            ref={input}
            rows={1}
            value={draft}
            maxLength={2000}
            placeholder={`和 ${c.displayName} 说…`}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKey}
            aria-label="消息"
          />
          <button className="cp-send" onClick={send} disabled={!draft.trim()} aria-label="发送">
            <Send size={19} />
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------- 小屋 ---------------- */

const SLOT_NAMES: Record<RoomSlot, string> = { theme: '墙纸', wall: '墙上', window: '窗外', left: '左边', right: '右边', desk: '小桌', rug: '地毯' };
const SLOT_ORDER: RoomSlot[] = ['theme', 'window', 'wall', 'left', 'right', 'desk', 'rug'];
const NIGHT = new Set(['moon', 'snow', 'fireworks']);

function RoomTab({ d, username, onRice, setBond }: { d: CompanionDetail; username: string; onRice: () => void; setBond: (b: CompanionBond, rice?: number) => void }) {
  const stage = useRef<Live2DHandle>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [floats, setFloats] = useState<{ id: number; text: string; kind: 'heart' | 'rice' }[]>([]);
  const c = d.companion;
  const b = d.bond;
  const live2d = c.live2d && MODELS[c.live2d] ? c.live2d : null;
  const byId = new Map(d.furniture.map((f) => [f.id, f]));
  const item = (slot: RoomSlot) => byId.get(b.room[slot] ?? '');
  const theme = b.room.theme ?? 'cream';
  const windowItem = item('window');

  const float = (text: string, kind: 'heart' | 'rice' = 'heart') => {
    const id = Date.now() + Math.random();
    setFloats((f) => [...f, { id, text, kind }]);
    window.setTimeout(() => setFloats((f) => f.filter((x) => x.id !== id)), 1700);
  };

  const pat = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await api<{ gained: number; bond: CompanionBond }>(`/companions/c/${username}/pat`, { method: 'POST' });
      setBond(r.bond);
      if (r.gained) {
        stage.current?.emote('happy');
        float(`亲密度 +${r.gained}`);
      } else {
        stage.current?.emote('shy');
        toast('今天已经摸过好几次啦，明天再来');
      }
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const feed = async () => {
    if (busy) return;
    if (d.rice <= 0) {
      onRice();
      return;
    }
    setBusy(true);
    try {
      const r = await api<{ gained: number; bond: CompanionBond; rice: number }>(`/companions/c/${username}/feed`, { method: 'POST' });
      setBond(r.bond, r.rice);
      float('🍚', 'rice');
      window.setTimeout(() => {
        stage.current?.emote('happy');
        stage.current?.say('嗯嗯，好吃！');
        float(`亲密度 +${r.gained}`);
      }, 650);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const pct = b.next ? Math.round(((b.xp - b.from) / (b.next - b.from)) * 100) : 100;
  return (
    <div className="cp-room-wrap">
      <div className={`cp-room theme-${theme}`}>
        <div className="cp-wall">
          <div className={`cp-window ${windowItem && NIGHT.has(windowItem.id) ? 'night' : ''}`}>
            {windowItem && <span className="cp-window-item"><Emoji emoji={windowItem.emoji} size={34} /></span>}
          </div>
          {item('wall') && <span className="cp-wall-item"><Emoji emoji={item('wall')!.emoji} size={40} /></span>}
        </div>
        <div className="cp-floor">{item('rug') && <span className={`cp-rug rug-${item('rug')!.id}`} />}</div>
        {item('left') && <span className="cp-item left"><Emoji emoji={item('left')!.emoji} size={64} /></span>}
        {item('right') && <span className="cp-item right"><Emoji emoji={item('right')!.emoji} size={64} /></span>}
        <span className="cp-desk">
          {item('desk') && <span className="cp-desk-item"><Emoji emoji={item('desk')!.emoji} size={30} /></span>}
        </span>
        <div className="cp-room-model">
          {live2d ? (
            <Live2DStage ref={stage} model={live2d} framing="room" onHit={() => void pat()} />
          ) : (
            <button className="cp-room-avatar" onClick={() => void pat()} aria-label={`摸摸 ${c.displayName}`}>
              <Avatar src={c.avatar} name={c.displayName} size={96} />
            </button>
          )}
        </div>
        {floats.map((f) => (
          <span key={f.id} className={`cp-float ${f.kind}`}>{f.kind === 'heart' ? `♥ ${f.text}` : f.text}</span>
        ))}
        <span className="cp-full" title="今天的饱腹度">
          🍚 <span className="cp-full-bar"><span style={{ width: `${b.full}%` }} /></span>
        </span>
      </div>
      <div className="cp-actions">
        <button className="cp-act" onClick={() => void pat()} disabled={busy}>
          <Hand size={20} />
          <span>摸摸头</span>
          <small>{b.patsLeft ? `今天还能 ${b.patsLeft} 次` : '明天再来'}</small>
        </button>
        <button className="cp-act rice" onClick={() => void feed()} disabled={busy || b.feedsLeft === 0}>
          <span className="cp-act-emoji" aria-hidden>🍚</span>
          <span>喂一碗饭</span>
          <small>{d.rice ? `饭碗里还有 ${d.rice} 碗` : '饭碗空了，去买'}</small>
        </button>
        <button className="cp-act" onClick={() => setEditing(true)}>
          <Paintbrush size={20} />
          <span>布置</span>
          <small>舒适度 {b.comfort}</small>
        </button>
      </div>
      <section className="cp-bond">
        <div className="cp-bond-top">
          <b>
            <i className="cp-heart" aria-hidden>♥</i> Lv{b.level} {b.title}
          </b>
          <span className="muted small">{b.next ? `${b.xp} / ${b.next}` : `${b.xp} · 满级`}</span>
        </div>
        <div className="cp-bond-bar">
          <span style={{ width: `${pct}%` }} />
        </div>
        <ul className="cp-bond-rules">
          <li>聊一句 +{d.xpRules.chatXp}（每天最多 {d.xpRules.chatXpDailyCap}）</li>
          <li>摸摸头 +{d.xpRules.patXp}（每天 {d.xpRules.patsPerDay} 次）</li>
          <li>喂一碗饭 +{d.xpRules.feedXp}</li>
          <li>每天来看看 +{b.visitXp}（家具越舒适越多）</li>
        </ul>
        <p className="muted small">亲密度越高，{c.displayName} 和你说话越亲近，还能解锁更多家具。聊过 {b.chats} 句，喂过 {b.fed} 碗饭。</p>
      </section>
      {editing && <FurnishModal d={d} username={username} onClose={() => setEditing(false)} setBond={setBond} />}
    </div>
  );
}

function FurnishModal({ d, username, onClose, setBond }: { d: CompanionDetail; username: string; onClose: () => void; setBond: (b: CompanionBond) => void }) {
  const [busy, setBusy] = useState(false);
  const b = d.bond;
  const choose = async (slot: RoomSlot, f: Furniture | null) => {
    if (f && f.level > b.level) {
      toast(`亲密度到 Lv${f.level} 才能摆「${f.name}」`);
      return;
    }
    setBusy(true);
    try {
      const r = await api<{ bond: CompanionBond }>(`/companions/c/${username}/room`, { method: 'PUT', body: { [slot]: f?.id ?? null } });
      setBond(r.bond);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="布置小屋" onClose={onClose} className="cp-furnish">
      <div className="cp-furnish-body">
      <p className="muted small">亲密度升级会解锁新家具。家具越舒适，每天来看看时加的亲密度越多。现在舒适度 {b.comfort}。</p>
      {SLOT_ORDER.map((slot) => {
        const items = d.furniture.filter((f) => f.slot === slot);
        return (
          <div key={slot} className="cp-slot">
            <h4>{SLOT_NAMES[slot]}</h4>
            <div className="cp-slot-items">
              {slot !== 'theme' && (
                <button className={`cp-fur ${!b.room[slot] ? 'on' : ''}`} disabled={busy} onClick={() => void choose(slot, null)}>
                  <span className="cp-fur-art none">—</span>
                  <span>不放</span>
                </button>
              )}
              {items.map((f) => {
                const locked = f.level > b.level;
                return (
                  <button key={f.id} className={`cp-fur ${b.room[slot] === f.id ? 'on' : ''} ${locked ? 'locked' : ''}`} disabled={busy} onClick={() => void choose(slot, f)}>
                    <span className={`cp-fur-art ${slot === 'theme' ? `swatch theme-${f.id}` : ''} ${slot === 'rug' ? `swatch rug-${f.id}` : ''}`}>{f.emoji}</span>
                    <span>{f.name}</span>
                    {locked ? (
                      <small>
                        <Lock size={11} /> Lv{f.level}
                      </small>
                    ) : (
                      f.comfort > 0 && <small>舒适 +{f.comfort}</small>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
      </div>
    </Modal>
  );
}
