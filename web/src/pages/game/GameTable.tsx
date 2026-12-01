/**
 * 「晶牌」牌桌。
 *
 * 数据：每秒轮询一次房间（带版本号，没变化服务器只回 same），倒计时按服务器时间算。
 * 动画：服务器给一串带序号的事件（谁出了什么、谁被罚摸、谁被跳过……），
 * 前端记住看过的序号，新事件按顺序排开播放：
 * - 出牌：牌从那个人的座位（或者我手里那张的位置）飞到弃牌堆，落地之前弃牌堆先不显示它；
 * - 摸牌 / 罚摸：牌背从牌堆飞过去，我摸到的会在半路翻成正面；
 * - 变色：从弃牌堆扩散一圈那个颜色的光，整张桌子的环境光跟着换色（CSS @property 过渡）；
 * - 跳过 / 报单 / 抓 / 超时：座位上冒气泡，被罚的人头像抖一下；
 * - 赢了：撒一把四色晶片（canvas）。
 * 飞行动画用 Web Animations API，倒计时圈用注册过的 CSS 自定义属性 + 负延迟，不用每帧 setState。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Bot, Copy, Crown, DoorOpen, Hand, History, LogOut, Minus, Play, Plus, RefreshCw, RotateCcw, RotateCw, Trophy, Volume2, VolumeX } from 'lucide-react';
import { CrystalIcon } from '../../components/Crystal';
import { Avatar, Empty, Modal, Spinner, toast, TopBar } from '../../components/ui';
import { api, type GameCard, type GameEvent, type GameRoomView, type Gem } from '../../lib/api';
import { CardBack, CardFace, cardLabel, FACE_ORDER, GEM_COLORS, GEM_NAMES, GemShape, GEMS, isWild, type CardSize } from './cards';
import { buzz, reducedMotion, setSoundOn, sfx, shardBurst, soundOn } from './fx';
import '../games.css';
import './table.css';

/* ---------------- 数据 ---------------- */

function useRoom(id: number) {
  const [room, setRoom] = useState<GameRoomView | null>(null);
  const [error, setError] = useState('');
  const offset = useRef(0);
  const version = useRef(0);
  const apply = useCallback((r: GameRoomView) => {
    offset.current = r.serverNow - Date.now();
    // 自己动作的返回和轮询可能交错，旧版本不要盖掉新版本
    if (r.version < version.current) return;
    version.current = r.version;
    setRoom(r);
  }, []);
  useEffect(() => {
    let alive = true;
    let busy = false;
    version.current = 0;
    setRoom(null);
    setError('');
    const load = async () => {
      if (busy || document.visibilityState === 'hidden') return;
      busy = true;
      try {
        const r = await api<GameRoomView | { same: true; serverNow: number }>(`/games/rooms/${id}?v=${version.current}`);
        if (!alive) return;
        if ('same' in r) offset.current = r.serverNow - Date.now();
        else apply(r);
      } catch (e) {
        if (alive) setError((e as Error).message);
      } finally {
        busy = false;
      }
    };
    load();
    const t = setInterval(load, 1000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [id, apply]);
  return { room, error, apply, offset };
}

/** 牌按颜色、点数排好看，但出牌时要用服务器给的原始下标 */
function sortedHand(room: GameRoomView) {
  return room.hand
    .map((card, index) => ({ card, index, ok: room.playable[index] }))
    .sort((a, b) => {
      const ga = a.card.gem ? GEMS.indexOf(a.card.gem) : 9;
      const gb = b.card.gem ? GEMS.indexOf(b.card.gem) : 9;
      return ga - gb || FACE_ORDER.indexOf(a.card.face) - FACE_ORDER.indexOf(b.card.face);
    });
}

const cardKey = (c: GameCard) => `${c.gem ?? 'x'}:${c.face}`;
/** 手里新多出来的牌（按种类数，不管顺序） */
function newCards(before: GameCard[], after: GameCard[]) {
  const left = new Map<string, number>();
  for (const c of before) left.set(cardKey(c), (left.get(cardKey(c)) ?? 0) + 1);
  const out: GameCard[] = [];
  for (const c of after) {
    const n = left.get(cardKey(c)) ?? 0;
    if (n > 0) left.set(cardKey(c), n - 1);
    else out.push(c);
  }
  return out;
}

/** 由序号算出来的固定小抖动：弃牌堆里每张牌歪一点，刷新也不会变 */
const jitter = (seq: number, k: number, range: number) => ((((seq * 9301 + k * 49297) % 233280) / 233280) * 2 - 1) * range;

/* ---------------- 特效状态 ---------------- */

type Pt = { x: number; y: number };
interface Flight {
  id: number;
  card: GameCard | null;
  flip: boolean;
  from: Pt;
  to: Pt;
  delay: number;
  size: CardSize;
  spin: number;
  seq?: number;
}
interface Bubble {
  id: number;
  seat: number;
  text: string;
  tone: 'info' | 'bad' | 'warn' | 'good';
}
interface Wave {
  id: number;
  at: Pt;
  color: string;
  delay: number;
}

const centerOf = (el: Element | null | undefined): Pt | null => {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (!r.width && !r.height) return null;
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
};

function FlyingCard({ f, onDone }: { f: Flight; onDone: (f: Flight) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const dx = f.to.x - f.from.x;
    const dy = f.to.y - f.from.y;
    const lift = Math.min(90, Math.hypot(dx, dy) * 0.28);
    const at = (x: number, y: number, r: number, s: number) => `translate(${x}px, ${y}px) translate(-50%, -50%) rotate(${r}deg) scale(${s})`;
    const anim = el.animate(
      [
        { transform: at(f.from.x, f.from.y, -f.spin * 0.6, 0.85), opacity: 0.9 },
        { transform: at(f.from.x + dx * 0.5, f.from.y + dy * 0.5 - lift, f.spin * 0.4, 1.12), opacity: 1, offset: 0.5 },
        { transform: at(f.to.x, f.to.y, f.spin, 1), opacity: 1 },
      ],
      { duration: 460, delay: f.delay, easing: 'cubic-bezier(.22,.7,.2,1)', fill: 'both' },
    );
    anim.onfinish = () => onDone(f);
    return () => anim.cancel();
    // 只在挂载时起飞一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div ref={ref} className="fx-card">
      {f.flip && f.card ? (
        <span className="fx-flip" style={{ animationDelay: `${f.delay + 140}ms` }}>
          <CardBack size={f.size} className="back" />
          <CardFace card={f.card} size={f.size} className="front" />
        </span>
      ) : f.card ? (
        <CardFace card={f.card} size={f.size} />
      ) : (
        <CardBack size={f.size} />
      )}
    </div>
  );
}

/* ---------------- 牌桌 ---------------- */

export function GameRoom() {
  const id = Number(useParams().roomId);
  const nav = useNavigate();
  const qc = useQueryClient();
  const { room, error, apply, offset } = useRoom(id);
  const [picking, setPicking] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [sound, setSound] = useState(soundOn);
  const [showLog, setShowLog] = useState(false);

  const roomRef = useRef(room);
  roomRef.current = room;
  const seatEls = useRef(new Map<number, HTMLElement>());
  const pileEl = useRef<HTMLButtonElement>(null);
  const discardEl = useRef<HTMLDivElement>(null);
  const handEl = useRef<HTMLDivElement>(null);
  const playedFrom = useRef<Pt | null>(null);
  const [flights, setFlights] = useState<Flight[]>([]);
  const [bubbles, setBubbles] = useState<Bubble[]>([]);
  const [waves, setWaves] = useState<Wave[]>([]);
  const [flying, setFlying] = useState<Set<number>>(() => new Set());
  const [shakes, setShakes] = useState<Record<number, number>>({});
  const [spins, setSpins] = useState(0);
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  const lastSeq = useRef<number | null>(null);
  const prevHand = useRef<GameCard[]>([]);
  const prevTurn = useRef(-1);
  const fxId = useRef(0);
  const timers = useRef<number[]>([]);

  useEffect(() => {
    document.title = '晶牌 · 校墙';
    return () => {
      document.title = '校墙';
      for (const t of timers.current) clearTimeout(t);
    };
  }, []);
  // 换房间（再来一局）时重新开始记事件
  useEffect(() => {
    lastSeq.current = null;
    setFlights([]);
    setFlying(new Set());
  }, [id]);

  const later = (ms: number, fn: () => void) => {
    timers.current.push(window.setTimeout(fn, ms));
  };

  /** 座位上牌的位置；我的就是手牌区 */
  const seatPoint = (seat: number) => {
    const r = roomRef.current;
    if (r && seat === r.mySeat) return centerOf(handEl.current);
    const el = seatEls.current.get(seat);
    return centerOf(el?.querySelector('.seat-hand') ?? el);
  };

  /* 新事件 → 动画 */
  useEffect(() => {
    if (!room) return;
    const events = room.events ?? [];
    const maxSeq = events.at(-1)?.seq ?? 0;
    const before = prevHand.current;
    prevHand.current = room.hand;
    if (lastSeq.current === null || maxSeq < lastSeq.current) {
      lastSeq.current = maxSeq;
      return;
    }
    const news = events.filter((e) => e.seq > lastSeq.current!);
    lastSeq.current = maxSeq;
    if (!news.length) return;
    const reduce = reducedMotion();
    const me = room.mySeat;
    let delay = 0;
    const hide = new Set<number>();
    const added: Flight[] = [];
    const drawnForMe = me >= 0 ? newCards(before, room.hand) : [];
    if (drawnForMe.length) {
      const keys = new Set(drawnForMe.map(cardKey));
      setFresh(keys);
      later(1800, () => setFresh(new Set()));
    }
    const fly = (f: Omit<Flight, 'id'>) => {
      if (reduce || !f.from || !f.to) return;
      added.push({ ...f, id: ++fxId.current });
    };
    const bubble = (seat: number, text: string, tone: Bubble['tone'], at: number) =>
      later(at, () => {
        const b = { id: ++fxId.current, seat, text, tone };
        setBubbles((l) => [...l.slice(-8), b]);
        later(1700, () => setBubbles((l) => l.filter((x) => x.id !== b.id)));
      });
    const shake = (seat: number, at: number) => later(at, () => setShakes((s) => ({ ...s, [seat]: (s[seat] ?? 0) + 1 })));
    const pile = centerOf(pileEl.current);
    const discard = centerOf(discardEl.current);
    let mine = 0;
    const takeMine = () => drawnForMe[mine++] ?? null;

    for (const e of news as GameEvent[]) {
      switch (e.kind) {
        case 'start': {
          later(delay, sfx.deal);
          const seats = room.seats.length;
          for (let round = 0; round < 3; round++) {
            for (let s = 0; s < seats; s++) {
              const to = seatPoint(s);
              if (pile && to) fly({ card: null, flip: false, from: pile, to, delay: delay + (round * seats + s) * 70, size: 'sm', spin: jitter(s, round, 20) });
            }
          }
          delay += 3 * seats * 70 + 200;
          break;
        }
        case 'play': {
          const card = e.card!;
          const from = e.seat === me ? (playedFrom.current ?? centerOf(handEl.current)) : seatPoint(e.seat);
          if (e.seat === me) playedFrom.current = null;
          if (from && discard && !reduce) {
            hide.add(e.seq);
            fly({ card, flip: false, from, to: discard, delay, size: 'lg', spin: jitter(e.seq, 1, 14), seq: e.seq });
          }
          const at = delay + (reduce ? 0 : 420);
          later(at, () => {
            if (isWild(card)) sfx.wild();
            else sfx.play();
          });
          if (isWild(card) && card.gem && discard) {
            const w = { id: ++fxId.current, at: discard, color: GEM_COLORS[card.gem], delay: at };
            setWaves((l) => [...l, w]);
            later(at + 1000, () => setWaves((l) => l.filter((x) => x.id !== w.id)));
          }
          delay += 340;
          break;
        }
        case 'draw': {
          if (!e.n) {
            bubble(e.seat, '没牌可摸', 'info', delay);
            break;
          }
          const to = seatPoint(e.seat);
          const card = e.seat === me ? takeMine() : null;
          if (pile && to) fly({ card, flip: !!card, from: pile, to, delay, size: e.seat === me ? 'md' : 'sm', spin: jitter(e.seq, 2, 10) });
          later(delay, sfx.draw);
          delay += 280;
          break;
        }
        case 'penalty': {
          const n = e.n ?? 2;
          bubble(e.seat, `+${n}`, 'bad', delay);
          shake(e.seat, delay);
          later(delay, sfx.penalty);
          const to = seatPoint(e.seat);
          for (let i = 0; i < n; i++) {
            const card = e.seat === me ? takeMine() : null;
            if (pile && to) fly({ card, flip: !!card, from: pile, to, delay: delay + 120 + i * 120, size: e.seat === me ? 'md' : 'sm', spin: jitter(e.seq, i, 12) });
          }
          delay += 120 + n * 120 + 120;
          break;
        }
        case 'skip':
          bubble(e.seat, '⊘ 跳过', 'warn', delay);
          later(delay, sfx.skip);
          delay += 160;
          break;
        case 'reverse':
          later(delay, () => {
            setSpins((n) => n + 1);
            sfx.reverse();
          });
          delay += 160;
          break;
        case 'pass':
          bubble(e.seat, '过', 'info', delay);
          delay += 120;
          break;
        case 'yell':
          bubble(e.seat, '报单！', 'warn', delay);
          later(delay, sfx.yell);
          delay += 160;
          break;
        case 'catch': {
          const target = e.target ?? -1;
          bubble(e.seat, '抓到了！', 'good', delay);
          bubble(target, '没报单 +2', 'bad', delay + 160);
          shake(target, delay + 160);
          later(delay, sfx.penalty);
          const to = seatPoint(target);
          for (let i = 0; i < 2; i++) {
            const card = target === me ? takeMine() : null;
            if (pile && to) fly({ card, flip: !!card, from: pile, to, delay: delay + 200 + i * 120, size: target === me ? 'md' : 'sm', spin: jitter(e.seq, i, 12) });
          }
          delay += 500;
          break;
        }
        case 'timeout':
          bubble(e.seat, '超时', 'warn', delay);
          break;
        case 'auto':
          bubble(e.seat, '托管中', 'info', delay + 200);
          break;
        case 'leave':
          bubble(e.seat, '离开了', 'info', delay);
          break;
        case 'win': {
          const at = delay + 500;
          later(at, () => {
            const p = e.seat === me ? centerOf(handEl.current) : seatPoint(e.seat);
            if (p) shardBurst(p.x, p.y, Object.values(GEM_COLORS));
            if (e.seat === me) sfx.win();
            else if (me >= 0) sfx.lose();
          });
          break;
        }
      }
    }
    if (added.length) setFlights((l) => [...l, ...added]);
    if (hide.size) setFlying((s) => new Set([...s, ...hide]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room?.version]);

  // 轮到我：提示音 + 轻震
  useEffect(() => {
    if (!room || room.status !== 'playing') return;
    if (room.turn === room.mySeat && prevTurn.current !== room.turn) {
      sfx.turn();
      buzz(35);
    }
    prevTurn.current = room.turn;
  }, [room?.turn, room?.status, room?.mySeat, room]);

  // 最后 5 秒滴答
  const [, setClock] = useState(0);
  useEffect(() => {
    if (room?.status !== 'playing') return;
    const t = setInterval(() => {
      setClock((n) => n + 1);
      const r = roomRef.current;
      if (!r || r.turn !== r.mySeat) return;
      const left = Math.ceil((r.deadline - (Date.now() + offset.current)) / 1000);
      if (left > 0 && left <= 5) sfx.tick();
    }, 1000);
    return () => clearInterval(t);
  }, [room?.status, offset]);

  const landed = useCallback((f: Flight) => {
    setFlights((l) => l.filter((x) => x.id !== f.id));
    if (f.seq !== undefined) {
      setFlying((s) => {
        const n = new Set(s);
        n.delete(f.seq!);
        return n;
      });
    }
  }, []);

  const post = async (path: string, body: object = {}) => {
    setSending(true);
    try {
      const r = await api<GameRoomView | { ok: true } | { id: number }>(`/games/rooms/${id}/${path}`, { body });
      if ('version' in r) apply(r);
      return r;
    } catch (e) {
      toast((e as Error).message, 'error');
      return null;
    } finally {
      setSending(false);
    }
  };
  const move = (body: object) => post('move', body);

  const hand = useMemo(() => (room ? sortedHand(room) : []), [room]);

  if (error && !room) {
    return (
      <div className="games-page">
        <TopBar title="晶牌" back />
        <Empty title="进不去这个房间">{error}</Empty>
        <div className="center" style={{ marginTop: 12 }}>
          <Link to="/games" className="btn btn-outline">
            回大厅
          </Link>
        </div>
      </div>
    );
  }
  if (!room) {
    return (
      <div className="games-page">
        <TopBar title="晶牌" back />
        <Spinner />
      </div>
    );
  }

  const me = room.mySeat;
  const inRoom = me >= 0;
  const playing = room.status === 'playing';
  const myTurn = playing && room.turn === me;
  const now = Date.now() + offset.current;
  const leftMs = room.deadline ? Math.max(0, room.deadline - now) : 0;
  const left = Math.ceil(leftMs / 1000);
  const n = room.seats.length;
  const nextSeat = inRoom ? (me + (room.clockwise ? 1 : n - 1)) % n : -1;

  const leave = async () => {
    if (playing && !confirm(room.stake ? '打到一半退出，押注不退，由机器人代打。确定退出？' : '退出后由机器人代打。确定退出？')) return;
    const r = await post('leave');
    if (r) {
      qc.invalidateQueries({ queryKey: ['games'] });
      nav('/games');
    }
  };
  const playCard = (index: number, from?: Element) => {
    const card = room.hand[index];
    playedFrom.current = centerOf(from);
    if (isWild(card)) setPicking(index);
    else move({ type: 'play', index });
  };
  const toggleSound = () => {
    setSoundOn(!sound);
    setSound(!sound);
    if (!sound) sfx.turn();
  };

  // 对手按出牌顺序从我的下家开始，沿着桌子上半圈摆
  const order = room.seats.map((_, i) => i);
  const others = inRoom ? [...order.slice(me + 1), ...order.slice(0, me)] : order;
  const spread = others.length === 1 ? 0 : 220;
  const ambient = room.top?.gem ? GEM_COLORS[room.top.gem] : '#a78bfa';
  const recent = (room.recent ?? []).filter((r) => !flying.has(r.seq));
  const turnName = room.turn >= 0 ? room.seats[room.turn]?.name : '';
  const lastLog = room.log.at(-1);
  const myBubbles = bubbles.filter((b) => b.seat === me);
  const canDraw = myTurn && !room.hasDrawn && !sending;

  return (
    <div className="games-page game-room">
      <TopBar
        title={`晶牌 · #${room.id}`}
        sub={room.stake ? `每人押 ${room.stake} 颗 · 奖池 ${room.stake * room.seats.filter((s) => !s.bot).length}` : room.solo ? '和机器人' : '不押注'}
        back
        right={
          <span className="table-top-actions">
            <button className="icon-btn" onClick={toggleSound} aria-label={sound ? '关掉音效' : '打开音效'} title={sound ? '关掉音效' : '打开音效'}>
              {sound ? <Volume2 size={20} /> : <VolumeX size={20} />}
            </button>
            {room.status !== 'waiting' && (
              <button className={`icon-btn ${showLog ? 'on' : ''}`} onClick={() => setShowLog((v) => !v)} aria-label="战况" title="战况">
                <History size={20} />
              </button>
            )}
            {inRoom && room.status !== 'finished' && room.status !== 'cancelled' && (
              <button className="icon-btn" onClick={leave} aria-label="退出房间" title="退出房间">
                <LogOut size={20} />
              </button>
            )}
          </span>
        }
      />

      {room.status === 'waiting' ? (
        <WaitingRoom room={room} sending={sending} post={post} />
      ) : room.status === 'cancelled' ? (
        <Empty title="房间已经解散">押注已原样退回。</Empty>
      ) : (
        <>
          <div className="felt" style={{ '--amb': ambient } as CSSProperties}>
            <div className="felt-rim" aria-hidden />
            <svg className={`dir-ring ${room.clockwise ? 'cw' : 'ccw'}`} viewBox="0 0 200 120" preserveAspectRatio="none" aria-hidden key={`ring-${spins}`}>
              <ellipse cx="100" cy="60" rx="96" ry="56" className="dir-track" />
              <ellipse cx="100" cy="60" rx="96" ry="56" className="dir-flow" pathLength={100} />
            </svg>

            {others.map((i, k) => {
              const angle = others.length === 1 ? 270 : 160 + ((k + 1) * spread) / (others.length + 1);
              const rad = (angle * Math.PI) / 180;
              const s = room.seats[i];
              const active = playing && room.turn === i;
              return (
                <div
                  key={i}
                  ref={(el) => {
                    if (el) seatEls.current.set(i, el);
                    else seatEls.current.delete(i);
                  }}
                  className={`seat ${active ? 'active' : ''} ${s.left ? 'gone' : ''} ${s.cards === 1 && playing ? 'last-card' : ''}`}
                  style={{ left: `${50 + 41 * Math.cos(rad)}%`, top: `${47 + 34 * Math.sin(rad)}%` }}
                >
                  <div className="seat-ava">
                    {active && <TimerRing leftMs={leftMs} totalMs={Math.max(room.turnMs, leftMs)} deadline={room.deadline} />}
                    <span key={shakes[i] ?? 0} className={shakes[i] ? 'shake' : ''}>
                      <Avatar src={s.avatar} name={s.name} size={44} decoration={s.decoration} />
                    </span>
                    {s.bot && (
                      <span className="seat-bot" title="机器人">
                        <Bot size={11} />
                      </span>
                    )}
                  </div>
                  <span className="seat-name ellipsis">
                    {i === nextSeat && <i className="seat-next">下家</i>}
                    {s.name}
                  </span>
                  <span className="seat-hand" aria-label={`${s.cards} 张牌`}>
                    {Array.from({ length: Math.min(s.cards, 7) }, (_, c) => (
                      <CardBack key={c} size="xs" style={{ '--c': c - (Math.min(s.cards, 7) - 1) / 2 } as CSSProperties} />
                    ))}
                    <b className="seat-count">{s.cards}</b>
                  </span>
                  <span className="seat-tags">
                    {s.cards === 1 && s.yelled && <span className="seat-tag yell">报单</span>}
                    {s.auto && !s.bot && <span className="seat-tag">{s.left ? '已离开' : '托管'}</span>}
                  </span>
                  {playing && inRoom && room.catchable.includes(i) && (
                    <button className="seat-catch" disabled={sending} onClick={() => move({ type: 'catch', seat: i })}>
                      <Hand size={13} /> 抓
                    </button>
                  )}
                  {bubbles
                    .filter((b) => b.seat === i)
                    .map((b) => (
                      <span key={b.id} className={`bubble ${b.tone}`}>
                        {b.text}
                      </span>
                    ))}
                </div>
              );
            })}

            <div className="felt-center">
              <button
                ref={pileEl}
                className={`pile ${canDraw ? 'ready' : ''}`}
                disabled={!canDraw}
                onClick={() => move({ type: 'draw' })}
                aria-label={`摸一张牌（牌堆剩 ${room.pile} 张）`}
                title={canDraw ? '摸一张' : `牌堆剩 ${room.pile} 张`}
              >
                {Array.from({ length: Math.max(1, Math.min(5, Math.ceil(room.pile / 12))) }, (_, k) => (
                  <CardBack key={k} size="lg" className="pile-card" style={{ '--k': k } as CSSProperties} />
                ))}
                <span className="pile-count">{room.pile}</span>
                {canDraw && <span className="pile-hint">摸牌</span>}
              </button>
              <div className="discard" ref={discardEl}>
                {recent.map((r, k) => (
                  <CardFace
                    key={r.seq}
                    card={r.card}
                    size="lg"
                    className={`discard-card ${k === recent.length - 1 ? 'top' : ''}`}
                    style={{ '--r': `${jitter(r.seq, 1, 14)}deg`, '--dx': `${jitter(r.seq, 2, 6)}px`, '--dy': `${jitter(r.seq, 3, 5)}px`, zIndex: k } as CSSProperties}
                  />
                ))}
              </div>
            </div>

            <div className="felt-hud">
              {room.top?.gem && (
                <span className={`hud-chip color gem-${room.top.gem}`} key={room.top.gem}>
                  <GemShape gem={room.top.gem} className="hud-gem" />
                  {GEM_NAMES[room.top.gem]}色
                </span>
              )}
              <span className="hud-chip" title={room.clockwise ? '顺时针' : '逆时针'}>
                {room.clockwise ? <RotateCw size={14} /> : <RotateCcw size={14} />}
                {room.clockwise ? '顺时针' : '逆时针'}
              </span>
            </div>
            {lastLog && (
              <div className="felt-ticker" key={room.log.length + lastLog} aria-live="polite">
                {lastLog}
              </div>
            )}

            {showLog && (
              <div className="felt-log">
                {room.log
                  .slice()
                  .reverse()
                  .map((l, k) => (
                    <span key={k}>{l}</span>
                  ))}
              </div>
            )}
          </div>

          {inRoom && playing && (
            <div className={`me-area ${myTurn ? 'my-turn' : ''}`}>
              {myBubbles.map((b) => (
                <span key={b.id} className={`bubble me ${b.tone}`}>
                  {b.text}
                </span>
              ))}
              <div className="me-bar">
                <span className="me-status">
                  {myTurn ? (
                    <>
                      <span className={`me-clock ${left <= 5 ? 'hurry' : ''}`}>
                        <TimerRing leftMs={leftMs} totalMs={Math.max(room.turnMs, leftMs)} deadline={room.deadline} />
                        <b>{left}</b>
                      </span>
                      <span className="me-turn-text">
                        <b>轮到你了</b>
                        <span className="muted small me-hint">
                          {room.hasDrawn ? '刚摸到的能出就出，不出就跳过' : room.playable.some(Boolean) ? '点一下或往上拖出牌' : '没有能接的，摸一张吧'}
                        </span>
                      </span>
                    </>
                  ) : (
                    <span className="muted">
                      等 <b className="me-wait">{turnName}</b> 出牌…
                    </span>
                  )}
                </span>
                <span className="me-actions">
                  {room.canYell && (
                    <button className={`btn sm yell-btn ${room.hand.length <= 2 ? 'urgent' : ''}`} disabled={sending} onClick={() => move({ type: 'yell' })}>
                      报单
                    </button>
                  )}
                  {room.seats[me].yelled && room.hand.length <= 2 && <span className="seat-tag yell">已报单</span>}
                  {myTurn && room.hasDrawn && (
                    <button className="btn btn-outline sm" disabled={sending} onClick={() => move({ type: 'pass' })}>
                      跳过
                    </button>
                  )}
                  {myTurn && !room.hasDrawn && !room.playable.some(Boolean) && (
                    <button className="btn btn-primary sm" disabled={sending} onClick={() => move({ type: 'draw' })}>
                      摸一张
                    </button>
                  )}
                </span>
              </div>
              <HandFan
                hand={hand}
                myTurn={myTurn}
                disabled={sending}
                fresh={fresh}
                innerRef={handEl}
                onPlay={playCard}
                shake={shakes[me] ?? 0}
              />
            </div>
          )}

          {room.status === 'finished' && <Finished room={room} post={post} />}
        </>
      )}

      <div className="fx-layer" aria-hidden>
        {flights.map((f) => (
          <FlyingCard key={f.id} f={f} onDone={landed} />
        ))}
        {waves.map((w) => (
          <span key={w.id} className="fx-wave" style={{ left: w.at.x, top: w.at.y, '--c': w.color, animationDelay: `${w.delay}ms` } as CSSProperties} />
        ))}
      </div>

      {picking !== null && (
        <GemPicker
          hand={room.hand}
          onClose={() => setPicking(null)}
          onPick={(g) => {
            const index = picking;
            setPicking(null);
            move({ type: 'play', index, gem: g });
          }}
        />
      )}
    </div>
  );
}

/** 倒计时圈：注册过的 --p 属性做动画，用负延迟从当前进度接着走，不用每帧刷新 */
function TimerRing({ leftMs, totalMs, deadline }: { leftMs: number; totalMs: number; deadline: number }) {
  return (
    <span
      key={deadline}
      className="timer-ring"
      style={{ animationDuration: `${totalMs}ms`, animationDelay: `${-(totalMs - leftMs)}ms` } as CSSProperties}
      aria-hidden
    />
  );
}

/* ---------------- 手牌：扇形，点一下或往上拖出牌 ---------------- */

function HandFan({
  hand,
  myTurn,
  disabled,
  fresh,
  innerRef,
  onPlay,
  shake,
}: {
  hand: { card: GameCard; index: number; ok: boolean }[];
  myTurn: boolean;
  disabled: boolean;
  fresh: Set<string>;
  innerRef: React.RefObject<HTMLDivElement | null>;
  onPlay: (index: number, from: Element) => void;
  shake: number;
}) {
  const [width, setWidth] = useState(360);
  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, [innerRef]);
  const drag = useRef<{ index: number; x: number; y: number; moved: boolean; el: HTMLElement } | null>(null);
  const suppressClick = useRef(false);

  const n = hand.length;
  const cw = width >= 560 ? 82 : 66;
  const mid = (n - 1) / 2;
  const step = Math.min(5, 36 / Math.max(n, 1));
  // 两边的牌转过去会往外偏一点，留出这段距离
  const swing = Math.sin((mid * step * Math.PI) / 180) * cw * 1.4 * 1.1;
  const pad = 12 + swing;
  const avail = width - pad * 2;
  let gap = n > 1 ? (avail - cw) / (n - 1) : 0;
  gap = Math.max(cw * 0.34, Math.min(gap, cw * 0.82));
  const total = cw + gap * Math.max(0, n - 1);
  const start = total > avail ? pad : (width - total) / 2;

  const down = (e: ReactPointerEvent<HTMLButtonElement>, index: number, ok: boolean) => {
    if (!myTurn || !ok || disabled || e.button !== 0) return;
    drag.current = { index, x: e.clientX, y: e.clientY, moved: false, el: e.currentTarget };
  };
  const moveDrag = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) > 8 && dy < 0 && Math.abs(dy) > Math.abs(dx) * 0.8) {
      d.moved = true;
      d.el.setPointerCapture(e.pointerId);
      d.el.classList.add('dragging');
    }
    if (d.moved) {
      d.el.style.setProperty('--dx', `${dx}px`);
      d.el.style.setProperty('--dy', `${Math.min(0, dy)}px`);
    }
  };
  const up = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d || !d.moved) return;
    suppressClick.current = true;
    d.el.classList.remove('dragging');
    const dy = e.clientY - d.y;
    if (dy < -70) onPlay(d.index, d.el);
    d.el.style.removeProperty('--dx');
    d.el.style.removeProperty('--dy');
  };

  return (
    <div className={`hand ${myTurn ? 'live' : ''}`} ref={innerRef} style={{ '--cw': `${cw}px` } as CSSProperties}>
      <div key={shake} className={`hand-inner ${shake ? 'shake' : ''}`} style={{ width: Math.max(total + pad * 2, width) }}>
        {hand.map(({ card, index, ok }, i) => {
          const off = i - mid;
          const style = {
            left: start + i * gap,
            '--rot': `${off * step}deg`,
            '--ty': `${Math.abs(off) * Math.abs(off) * step * 0.32}px`,
            zIndex: i + 1,
          } as CSSProperties;
          const can = myTurn && ok && !disabled;
          return (
            <button
              key={`${index}-${cardKey(card)}`}
              type="button"
              className={`hand-card ${myTurn ? (ok ? 'ok' : 'dim') : ''} ${fresh.has(cardKey(card)) ? 'fresh' : ''}`}
              style={style}
              disabled={!can}
              aria-label={`${cardLabel(card)}${myTurn && !ok ? '（接不上）' : ''}`}
              onPointerDown={(e) => down(e, index, ok)}
              onPointerMove={moveDrag}
              onPointerUp={up}
              onPointerCancel={() => {
                const d = drag.current;
                drag.current = null;
                if (d) {
                  d.el.classList.remove('dragging');
                  d.el.style.removeProperty('--dx');
                  d.el.style.removeProperty('--dy');
                }
              }}
              onClick={(e) => {
                if (suppressClick.current) {
                  suppressClick.current = false;
                  return;
                }
                if (can) onPlay(index, e.currentTarget);
              }}
            >
              <CardFace card={card} size={cw >= 80 ? 'lg' : 'md'} style={{ '--w': `${cw}px` } as CSSProperties} />
            </button>
          );
        })}
      </div>
    </div>
  );
}

/* ---------------- 选颜色 ---------------- */

function GemPicker({ hand, onClose, onPick }: { hand: GameCard[]; onClose: () => void; onPick: (g: Gem) => void }) {
  const count = (g: Gem) => hand.filter((c) => c.gem === g).length;
  const best = [...GEMS].sort((a, b) => count(b) - count(a))[0];
  return (
    <Modal title="换成什么颜色？" onClose={onClose} className="gem-picker">
      <div className="modal-body gem-picker-grid">
        {GEMS.map((g) => (
          <button key={g} className={`gem-pick gem-${g} ${g === best && count(g) ? 'best' : ''}`} onClick={() => onPick(g)}>
            <GemShape gem={g} className="gem-pick-shape" />
            <b>{GEM_NAMES[g]}</b>
            <span>手里 {count(g)} 张</span>
          </button>
        ))}
      </div>
    </Modal>
  );
}

/* ---------------- 等人 ---------------- */

function WaitingRoom({ room, sending, post }: { room: GameRoomView; sending: boolean; post: (path: string, body?: object) => Promise<unknown> }) {
  const inRoom = room.mySeat >= 0;
  const link = `${location.origin}/games/${room.id}`;
  return (
    <div className="waiting">
      <div className="waiting-head">
        <b>房间 #{room.id}</b>
        <span className="muted small">
          {room.seats.length} 人 · {room.stake ? `每人押 ${room.stake} 颗紫水晶，赢家全拿` : '不押注'}
        </span>
        <button className="btn btn-outline sm" onClick={() => navigator.clipboard.writeText(link).then(() => toast('房间链接已复制，发到群里吧'))}>
          <Copy size={14} /> 复制房间链接
        </button>
      </div>
      <div className="waiting-seats">
        {room.seats.map((s, i) => (
          <div key={i} className="waiting-seat" style={{ '--i': i } as CSSProperties}>
            <Avatar src={s.avatar} name={s.name} size={48} decoration={s.decoration} />
            <span className="ellipsis">{s.name}</span>
            {s.host && (
              <span className="seat-tag host">
                <Crown size={11} /> 房主
              </span>
            )}
            {s.bot && (
              <span className="seat-tag">
                <Bot size={11} /> 机器人
              </span>
            )}
          </div>
        ))}
      </div>
      {!inRoom ? (
        <button className="btn btn-primary" disabled={sending} onClick={() => post('join')}>
          <DoorOpen size={17} /> {room.stake ? `押 ${room.stake} 颗进房` : '进房'}
        </button>
      ) : room.isHost ? (
        <div className="waiting-actions">
          <button className="btn btn-outline sm" disabled={sending || room.seats.length >= 6} onClick={() => post('bots', { add: true })}>
            <Plus size={14} /> 机器人
          </button>
          <button className="btn btn-outline sm" disabled={sending || !room.seats.some((s) => s.bot)} onClick={() => post('bots', { add: false })}>
            <Minus size={14} /> 机器人
          </button>
          <button className="btn btn-primary" disabled={sending || room.seats.length < 2} onClick={() => post('start')}>
            <Play size={16} /> 开局
          </button>
        </div>
      ) : (
        <p className="muted">等房主开局…</p>
      )}
      {room.log.length > 0 && <p className="muted small">{room.log.at(-1)}</p>}
    </div>
  );
}

/* ---------------- 结算 ---------------- */

function Finished({ room, post }: { room: GameRoomView; post: (path: string, body?: object) => Promise<unknown> }) {
  const nav = useNavigate();
  const [hidden, setHidden] = useState(false);
  const r = room.result;
  const me = room.mySeat;
  const won = r && r.winnerSeat === me;
  const got = r && r.payeeSeat === me && me >= 0 ? r.pot : 0;
  // 名次：赢家第一，其余按剩的牌数
  const ranking = room.seats
    .map((s, i) => ({ s, i }))
    .sort((a, b) => (r && a.i === r.winnerSeat ? -1 : r && b.i === r.winnerSeat ? 1 : a.s.cards - b.s.cards));
  if (hidden) {
    return (
      <button className="btn btn-primary game-over-reopen" onClick={() => setHidden(false)}>
        <Trophy size={16} /> 看结算
      </button>
    );
  }
  return (
    <div className="game-over">
      <div className={`game-over-card ${won ? 'won' : ''}`}>
        {r ? (
          <>
            <span className={`game-over-icon ${won ? 'won' : ''}`}>
              <Trophy size={30} />
            </span>
            <b className="game-over-title">{won ? '你赢了！' : `${room.seats[r.winnerSeat].name} 赢了`}</b>
            {got > 0 && (
              <span className="game-over-prize">
                拿到奖池 <CrystalIcon size={15} /> {got}
                {!won && '（赢家是机器人，奖池归手牌最少的你）'}
              </span>
            )}
            {won && r.reward > 0 && (
              <span className="game-over-prize">
                今日胜利奖励 <CrystalIcon size={15} /> +{r.reward}
              </span>
            )}
          </>
        ) : (
          <b className="game-over-title">这局结束了</b>
        )}
        <ol className="game-rank">
          {ranking.map(({ s, i }, k) => (
            <li key={i} className={`${i === me ? 'me' : ''} ${r && i === r.winnerSeat ? 'winner' : ''}`} style={{ '--k': k } as CSSProperties}>
              <span className="rank-no">{k + 1}</span>
              <Avatar src={s.avatar} name={s.name} size={28} decoration={s.decoration} />
              <span className="ellipsis rank-name">
                {s.name}
                {s.bot && <Bot size={12} className="muted" />}
              </span>
              <span className="rank-cards">{r && i === r.winnerSeat ? <Crown size={14} /> : `剩 ${s.cards} 张`}</span>
            </li>
          ))}
        </ol>
        <div className="game-over-actions">
          {room.next ? (
            <button className="btn btn-primary" onClick={() => nav(`/games/${room.next}`)}>
              <Play size={16} /> 进入下一局
            </button>
          ) : room.isHost || room.solo ? (
            <button
              className="btn btn-primary"
              onClick={async () => {
                const res = (await post('again')) as { id?: number } | null;
                if (res?.id) nav(`/games/${res.id}`);
              }}
            >
              <RefreshCw size={16} /> 再来一局
            </button>
          ) : (
            <span className="muted small">等房主开下一局…</span>
          )}
          <Link to="/games" className="btn btn-outline">
            回大厅
          </Link>
          <button className="btn btn-text sm" onClick={() => setHidden(true)}>
            看看牌桌
          </button>
        </div>
      </div>
    </div>
  );
}
