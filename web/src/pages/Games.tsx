/**
 * 小游戏大厅和「晶牌」牌桌。
 * 牌桌每秒轮询一次房间（带版本号，没变化服务器只回 same），倒计时按服务器时间算。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftRight, Ban, Bot, Copy, Crown, DoorOpen, Hand, LogOut, Minus, Play, Plus, RefreshCw, RotateCcw, RotateCw, Sparkles, Trophy, Users } from 'lucide-react';
import { CrystalIcon } from '../components/Crystal';
import { Avatar, Empty, Modal, Spinner, toast, TopBar } from '../components/ui';
import { api, type GameCard, type GameLobby, type GameRoomView, type Gem } from '../lib/api';
import './games.css';

const GEMS: Gem[] = ['rose', 'violet', 'teal', 'amber'];
const GEM_NAMES: Record<Gem, string> = { rose: '蔷薇', violet: '紫晶', teal: '青玉', amber: '琥珀' };
const FACE_ORDER = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'skip', 'reverse', 'draw2', 'wild', 'wild4'];

/* ---------------- 牌面（自己画的，不用任何现成游戏的样子） ---------------- */

function FaceMark({ face, small }: { face: GameCard['face']; small?: boolean }) {
  const size = small ? 11 : 22;
  if (face === 'skip') return <Ban size={size} strokeWidth={2.6} />;
  if (face === 'reverse') return <ArrowLeftRight size={size} strokeWidth={2.6} />;
  if (face === 'draw2') return <>+2</>;
  if (face === 'wild4') return <>+4</>;
  if (face === 'wild') return <Sparkles size={size} strokeWidth={2.4} />;
  return <>{face}</>;
}

export function CardFace({ card, size = 'md', dim, lift, onClick, title }: {
  card: GameCard;
  size?: 'sm' | 'md' | 'lg';
  dim?: boolean;
  lift?: boolean;
  onClick?: () => void;
  title?: string;
}) {
  const wild = card.face === 'wild' || card.face === 'wild4';
  const label = wild ? (card.face === 'wild' ? '变色' : '变色 +4') : `${GEM_NAMES[card.gem!]} ${card.face === 'draw2' ? '+2' : card.face === 'skip' ? '跳过' : card.face === 'reverse' ? '反转' : card.face}`;
  const cls = `ccard ccard-${size} ${wild ? 'ccard-wild' : `gem-${card.gem}`} ${wild && card.gem ? `picked gem-${card.gem}` : ''} ${dim ? 'dim' : ''} ${lift ? 'lift' : ''}`;
  const body = (
    <>
      <span className="ccard-corner tl">
        <FaceMark face={card.face} small />
      </span>
      <span className="ccard-gem">
        <span className="ccard-mark">
          <FaceMark face={card.face} />
        </span>
      </span>
      <span className="ccard-corner br">
        <FaceMark face={card.face} small />
      </span>
    </>
  );
  return onClick ? (
    <button type="button" className={cls} onClick={onClick} aria-label={title ?? label} title={title ?? label}>
      {body}
    </button>
  ) : (
    <span className={cls} role="img" aria-label={label}>
      {body}
    </span>
  );
}

function CardBack({ size = 'md', count }: { size?: 'sm' | 'md'; count?: number }) {
  return (
    <span className={`ccard ccard-${size} ccard-back`} aria-hidden>
      <span className="ccard-back-gem">
        <CrystalIcon size={size === 'sm' ? 12 : 22} />
      </span>
      {count !== undefined && <b className="ccard-count">{count}</b>}
    </span>
  );
}

/* ---------------- 大厅 ---------------- */

export function Games() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['games'], queryFn: () => api<GameLobby>('/games'), refetchInterval: 5000 });
  const [creating, setCreating] = useState(false);
  const [joinId, setJoinId] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    document.title = '小游戏 · 校墙';
    return () => {
      document.title = '校墙';
    };
  }, []);

  const create = async (stake: number, solo: boolean) => {
    setBusy(true);
    try {
      const r = await api<GameRoomView>('/games/rooms', { body: { stake, solo } });
      qc.invalidateQueries({ queryKey: ['games'] });
      nav(`/games/${r.id}`);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const d = q.data;
  return (
    <div className="games-page">
      <TopBar title="小游戏" back />
      {!d ? (
        <Spinner />
      ) : (
        <>
          {d.myRoom && (
            <Link to={`/games/${d.myRoom}`} className="games-resume">
              <Play size={18} /> 你还在房间 #{d.myRoom} 里，点这里回去
            </Link>
          )}
          <section className="game-hero">
            <div className="game-hero-cards" aria-hidden>
              <CardFace card={{ gem: 'violet', face: '7' }} size="lg" />
              <CardFace card={{ gem: 'teal', face: 'reverse' }} size="lg" />
              <CardFace card={{ gem: null, face: 'wild' }} size="lg" />
            </div>
            <div className="game-hero-text">
              <h2>晶牌</h2>
              <p>同色或同点就能接，先把手牌出完的人赢。2～{d.rules.maxSeats} 人，一局三五分钟。</p>
              <div className="game-hero-actions">
                <button className="btn btn-primary" disabled={busy} onClick={() => create(0, true)}>
                  <Bot size={17} /> 和机器人玩
                </button>
                <button className="btn btn-outline" disabled={busy} onClick={() => setCreating(true)}>
                  <Users size={17} /> 开房间
                </button>
              </div>
            </div>
          </section>

          <section className="games-today">
            <div>
              <Trophy size={18} />
              <span>
                今天还有 <b>{d.today.rewardLeft}</b> 次胜利奖励（每次 +{d.rules.winReward} <CrystalIcon size={13} />）
              </span>
            </div>
            <div>
              <CrystalIcon size={16} />
              <span>
                今天还能押注 <b>{d.today.stakeLeft}</b> 颗
              </span>
            </div>
            <div className="muted small">
              打过 {d.stats.played} 局，赢了 {d.stats.won} 局
            </div>
          </section>

          <section className="games-section">
            <div className="games-section-head">
              <h3>等人的房间</h3>
              <form
                className="games-join"
                onSubmit={(e) => {
                  e.preventDefault();
                  const id = Number(joinId.trim().replace(/^.*\//, ''));
                  if (id > 0) nav(`/games/${id}`);
                }}
              >
                <input value={joinId} onChange={(e) => setJoinId(e.target.value)} placeholder="房间号" inputMode="numeric" aria-label="房间号" />
                <button className="btn btn-outline sm" disabled={!joinId.trim()}>
                  进入
                </button>
              </form>
            </div>
            {!d.rooms.length ? (
              <p className="muted small games-empty">现在没有人在等。开一个房间，把房间号发到群里叫同学来吧。</p>
            ) : (
              d.rooms.map((r) => (
                <Link key={r.id} to={`/games/${r.id}`} className="games-room-row">
                  <span className="games-room-seats">
                    {r.seats.slice(0, 4).map((s, i) => (
                      <Avatar key={i} src={s.avatar} name={s.name} size={28} />
                    ))}
                  </span>
                  <span className="games-room-main">
                    <b>{r.host} 的房间</b>
                    <span className="muted small">
                      #{r.id} · {r.seats.length}/{d.rules.maxSeats} 人
                    </span>
                  </span>
                  <span className={`games-stake ${r.stake ? 'on' : ''}`}>
                    {r.stake ? (
                      <>
                        <CrystalIcon size={13} /> {r.stake}
                      </>
                    ) : (
                      '不押注'
                    )}
                  </span>
                </Link>
              ))
            )}
          </section>

          <section className="games-section games-rules">
            <h3>怎么玩</h3>
            <ul>
              <li>每人 7 张牌。轮到你时，出一张和桌上那张<b>同颜色</b>或<b>同点数 / 同图案</b>的牌。</li>
              <li>
                接不上就摸一张：摸到能出可以马上出，不想出就跳过。每回合限时 {d.rules.turnMs / 1000} 秒，超时自动摸牌跳过。
              </li>
              <li>
                <b>跳过</b>：下家停一轮。<b>反转</b>：出牌方向倒过来。<b>+2</b>：下家摸两张并停一轮。
              </li>
              <li>
                <b>变色</b>：任何时候都能出，并指定接下来的颜色。<b>变色 +4</b>：同时让下家摸四张并停一轮。
              </li>
              <li>
                手里剩两张时记得点<b>报单</b>。剩一张还没报单，被别人点了「抓」要罚摸两张。
              </li>
              <li>
                开房间可以设押注（0 / 5 / 10 / 20 颗紫水晶），进房时扣，赢家拿走全部；开局前退出原样退回。每天押注最多 {d.rules.stakeDailyCap} 颗。
              </li>
            </ul>
            <p className="muted small">紫水晶只能靠签到、被赞、活动获得，不能用钱买，也不能换成钱。规则引擎来自开源项目 uno-engine（MIT 协议）。</p>
          </section>
        </>
      )}
      {creating && d && <CreateRoom rules={d.rules} stakeLeft={d.today.stakeLeft} busy={busy} onClose={() => setCreating(false)} onCreate={(s) => create(s, false)} />}
    </div>
  );
}

function CreateRoom({ rules, stakeLeft, busy, onClose, onCreate }: { rules: GameLobby['rules']; stakeLeft: number; busy: boolean; onClose: () => void; onCreate: (stake: number) => void }) {
  const [stake, setStake] = useState(0);
  return (
    <Modal title="开房间" onClose={onClose} className="games-create">
      <div className="modal-body">
        <p className="muted small" style={{ marginTop: 0 }}>
          押注：每个进房的人都押这么多，赢家全拿。不押注就是纯娱乐。
        </p>
        <div className="games-stakes" role="radiogroup" aria-label="押注">
          {rules.stakes.map((s) => (
            <button key={s} role="radio" aria-checked={stake === s} className={stake === s ? 'on' : ''} disabled={s > stakeLeft} onClick={() => setStake(s)}>
              {s ? (
                <>
                  <CrystalIcon size={15} /> {s}
                </>
              ) : (
                '不押注'
              )}
            </button>
          ))}
        </div>
        <button className="btn btn-primary" style={{ width: '100%', marginTop: 16 }} disabled={busy} onClick={() => onCreate(stake)}>
          开房间
        </button>
      </div>
    </Modal>
  );
}

/* ---------------- 牌桌 ---------------- */

function useRoom(id: number) {
  const [room, setRoom] = useState<GameRoomView | null>(null);
  const [error, setError] = useState('');
  const offset = useRef(0);
  const version = useRef(0);
  const apply = useCallback((r: GameRoomView) => {
    offset.current = r.serverNow - Date.now();
    version.current = r.version;
    setRoom(r);
  }, []);
  useEffect(() => {
    let alive = true;
    let busy = false;
    version.current = 0;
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

export function GameRoom() {
  const id = Number(useParams().roomId);
  const nav = useNavigate();
  const qc = useQueryClient();
  const { room, error, apply, offset } = useRoom(id);
  const [picking, setPicking] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [, setClock] = useState(0);

  // 倒计时每 250ms 刷一下
  useEffect(() => {
    if (room?.status !== 'playing') return;
    const t = setInterval(() => setClock((n) => n + 1), 250);
    return () => clearInterval(t);
  }, [room?.status]);
  useEffect(() => {
    document.title = '晶牌 · 校墙';
    return () => {
      document.title = '校墙';
    };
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
  const myTurn = room.status === 'playing' && room.turn === me;
  const left = room.deadline ? Math.max(0, Math.ceil((room.deadline - (Date.now() + offset.current)) / 1000)) : 0;
  const leave = async () => {
    if (room.status === 'playing' && !confirm(room.stake ? '打到一半退出，押注不退，由机器人代打。确定退出？' : '退出后由机器人代打。确定退出？')) return;
    const r = await post('leave');
    if (r) {
      qc.invalidateQueries({ queryKey: ['games'] });
      nav('/games');
    }
  };
  const playCard = (index: number) => {
    const card = room.hand[index];
    if (card.face === 'wild' || card.face === 'wild4') setPicking(index);
    else move({ type: 'play', index });
  };
  // 对手按出牌顺序从我的下家开始排
  const order = room.seats.map((_, i) => i);
  const others = inRoom ? [...order.slice(me + 1), ...order.slice(0, me)] : order;
  const turnName = room.turn >= 0 ? room.seats[room.turn]?.name : '';

  return (
    <div className="games-page game-room">
      <TopBar
        title={`晶牌 · #${room.id}`}
        sub={room.stake ? `押注 ${room.stake} 颗 · 奖池 ${room.stake * room.seats.filter((s) => !s.bot).length}` : room.solo ? '和机器人' : '不押注'}
        back
        right={
          inRoom && room.status !== 'finished' && room.status !== 'cancelled' ? (
            <button className="icon-btn" onClick={leave} aria-label="退出房间" title="退出房间">
              <LogOut size={20} />
            </button>
          ) : undefined
        }
      />

      {room.status === 'waiting' ? (
        <WaitingRoom room={room} sending={sending} post={post} />
      ) : room.status === 'cancelled' ? (
        <Empty title="房间已经解散">押注已原样退回。</Empty>
      ) : (
        <>
          <div className="table-seats">
            {others.map((i) => {
              const s = room.seats[i];
              const active = room.turn === i;
              return (
                <div key={i} className={`table-seat ${active ? 'active' : ''} ${s.left ? 'gone' : ''}`}>
                  <span className="table-seat-ava" style={{ '--p': active ? Math.min(1, left / 25) : 0 } as CSSProperties}>
                    <Avatar src={s.avatar} name={s.name} size={40} decoration={s.decoration} />
                    {s.bot && (
                      <span className="seat-bot" title="机器人">
                        <Bot size={12} />
                      </span>
                    )}
                  </span>
                  <span className="table-seat-name ellipsis">{s.name}</span>
                  <span className="table-seat-cards">
                    <CardBack size="sm" count={s.cards} />
                  </span>
                  {s.cards === 1 && s.yelled && <span className="seat-tag yell">报单</span>}
                  {(s.auto && !s.bot) && <span className="seat-tag">{s.left ? '已离开' : '托管'}</span>}
                  {room.catchable.includes(i) && inRoom && (
                    <button className="seat-catch" disabled={sending} onClick={() => move({ type: 'catch', seat: i })}>
                      <Hand size={13} /> 抓
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          <div className="table-center">
            <span className="table-dir" title={room.clockwise ? '顺时针' : '逆时针'}>
              {room.clockwise ? <RotateCw size={18} /> : <RotateCcw size={18} />}
            </span>
            <button
              className={`table-pile ${myTurn && !room.hasDrawn ? 'ready' : ''}`}
              disabled={!myTurn || room.hasDrawn || sending}
              onClick={() => move({ type: 'draw' })}
              aria-label="摸一张牌"
              title={myTurn ? '摸一张' : undefined}
            >
              <CardBack />
              <span className="muted small">剩 {room.pile}</span>
            </button>
            {room.top && (
              <span className="table-top" key={`${room.last?.seat}:${room.version}`}>
                <CardFace card={room.top} size="lg" />
                {room.top.gem && (
                  <span className={`table-color gem-${room.top.gem}`}>现在是{GEM_NAMES[room.top.gem]}色</span>
                )}
              </span>
            )}
          </div>

          <div className="table-log" aria-live="polite">
            {room.log.slice(-3).map((l, i) => (
              <span key={`${room.version}-${i}`}>{l}</span>
            ))}
          </div>

          {inRoom && room.status === 'playing' && (
            <div className={`table-me ${myTurn ? 'my-turn' : ''}`}>
              <div className="table-me-bar">
                <span className="table-me-status">
                  {myTurn ? (
                    <>
                      轮到你了 <b className={left <= 5 ? 'hurry' : ''}>{left}s</b>
                      {room.hasDrawn && <span className="muted small">（出刚摸的那张，或者跳过）</span>}
                    </>
                  ) : (
                    <>等 {turnName} 出牌…</>
                  )}
                </span>
                <span className="table-me-actions">
                  {room.canYell && (
                    <button className="btn btn-outline sm yell-btn" disabled={sending} onClick={() => move({ type: 'yell' })}>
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
              <div className="table-hand" style={{ '--n': hand.length } as CSSProperties}>
                {hand.map(({ card, index, ok }) => (
                  <CardFace
                    key={`${index}-${card.gem}-${card.face}`}
                    card={card}
                    dim={myTurn && !ok}
                    lift={myTurn && ok}
                    onClick={myTurn && ok && !sending ? () => playCard(index) : undefined}
                  />
                ))}
              </div>
            </div>
          )}

          {room.status === 'finished' && <Finished room={room} post={post} />}
        </>
      )}

      {picking !== null && (
        <Modal title="选一个颜色" onClose={() => setPicking(null)} className="gem-picker">
          <div className="modal-body gem-picker-grid">
            {GEMS.map((g) => (
              <button
                key={g}
                className={`gem-pick gem-${g}`}
                onClick={() => {
                  const index = picking;
                  setPicking(null);
                  move({ type: 'play', index, gem: g });
                }}
              >
                {GEM_NAMES[g]}
              </button>
            ))}
          </div>
        </Modal>
      )}
    </div>
  );
}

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
          <div key={i} className="waiting-seat">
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

function Finished({ room, post }: { room: GameRoomView; post: (path: string, body?: object) => Promise<unknown> }) {
  const nav = useNavigate();
  const r = room.result;
  const me = room.mySeat;
  const won = r && r.winnerSeat === me;
  const got = r && r.payeeSeat === me && me >= 0 ? r.pot : 0;
  return (
    <div className="game-over">
      <div className="game-over-card">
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
        </div>
      </div>
    </div>
  );
}
