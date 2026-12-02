/**
 * 小游戏大厅。牌桌在 game/GameTable.tsx。
 */
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Medal, Play, Trophy, Users } from 'lucide-react';
import { CrystalIcon } from '../components/Crystal';
import { Avatar, Modal, Spinner, toast, TopBar } from '../components/ui';
import { api, type BotLevel, type GameLeaderboard, type GameLobby, type GameRoomView } from '../lib/api';
import { useMe } from '../lib/auth';
import { CardFace } from './game/cards';
import { FALLBACK_REWARDS, LEVEL_NAME, LevelPicker, savedLevel, saveLevel } from './game/levels';
import './games.css';
import './game/table.css';

export { GameRoom } from './game/GameTable';

/* ---------------- 大厅 ---------------- */

export function Games() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['games'], queryFn: () => api<GameLobby>('/games'), refetchInterval: 5000 });
  const [creating, setCreating] = useState(false);
  const [joinId, setJoinId] = useState('');
  const [busy, setBusy] = useState(false);
  const [level, setLevelState] = useState<BotLevel>(savedLevel);
  const setLevel = (v: BotLevel) => {
    setLevelState(v);
    saveLevel(v);
  };
  useEffect(() => {
    document.title = '小游戏 · 校墙';
    return () => {
      document.title = '校墙';
    };
  }, []);

  const create = async (stake: number, solo: boolean) => {
    setBusy(true);
    try {
      const r = await api<GameRoomView>('/games/rooms', { body: { stake, solo, level } });
      qc.invalidateQueries({ queryKey: ['games'] });
      nav(`/games/${r.id}`);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const d = q.data;
  const rewards = d?.rules.winRewards ?? FALLBACK_REWARDS;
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
            </div>
            <div className="game-hero-play">
              <div className="game-hero-level">
                <span className="muted small">机器人难度</span>
                <LevelPicker value={level} onChange={setLevel} rewards={rewards} />
              </div>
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
                今天还有 <b>{d.today.rewardLeft}</b> 次胜利奖励（{LEVEL_NAME[level]} +{rewards[level]} <CrystalIcon size={13} />，和同学打 +{rewards.pvp}）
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

          <Leaderboard />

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
                      #{r.id} · {r.seats.length}/{d.rules.maxSeats} 人{r.level && r.seats.some((x) => x.bot) ? ` · 机器人${LEVEL_NAME[r.level]}` : ''}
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
                机器人分<b>简单、普通、困难</b>三档，越难赢的奖励越多；和同学打奖励更多。每天前 {d.rules.winRewardDaily} 次胜利有紫水晶。
              </li>
              <li>
                每赢一局记胜利榜积分：简单 {d.rules.points?.easy ?? 1} 分、普通 {d.rules.points?.normal ?? 2} 分、困难 {d.rules.points?.hard ?? 3} 分、和同学打 {d.rules.points?.pvp ?? 3} 分。榜单每周一清零，另有总榜。
              </li>
              <li>
                开房间可以设押注（0 / 5 / 10 / 20 颗紫水晶），进房时扣，赢家拿走全部；开局前退出原样退回。每天押注最多 {d.rules.stakeDailyCap} 颗。
              </li>
            </ul>
            <p className="muted small">规则引擎来自开源项目 uno-engine（MIT 协议）。</p>
          </section>
        </>
      )}
      {creating && d && (
        <CreateRoom
          rules={d.rules}
          stakeLeft={d.today.stakeLeft}
          busy={busy}
          level={level}
          onLevel={setLevel}
          onClose={() => setCreating(false)}
          onCreate={(s) => create(s, false)}
        />
      )}
    </div>
  );
}

function CreateRoom({
  rules,
  stakeLeft,
  busy,
  level,
  onLevel,
  onClose,
  onCreate,
}: {
  rules: GameLobby['rules'];
  stakeLeft: number;
  busy: boolean;
  level: BotLevel;
  onLevel: (v: BotLevel) => void;
  onClose: () => void;
  onCreate: (stake: number) => void;
}) {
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
        <p className="muted small" style={{ margin: '16px 0 8px' }}>
          机器人难度（房间里加机器人时用，开局前还能改）
        </p>
        <LevelPicker value={level} onChange={onLevel} compact />
        <button className="btn btn-primary" style={{ width: '100%', marginTop: 16 }} disabled={busy} onClick={() => onCreate(stake)}>
          开房间
        </button>
      </div>
    </Modal>
  );
}


/* ---------------- 胜利榜 ---------------- */

function Leaderboard() {
  const me = useMe();
  const [range, setRange] = useState<'week' | 'all'>('week');
  const q = useQuery({
    queryKey: ['games-leaderboard', range],
    queryFn: () => api<GameLeaderboard>(`/games/leaderboard?range=${range}`),
    staleTime: 30_000,
  });
  const d = q.data;
  const row = (it: GameLeaderboard['items'][number], mine = false) => (
    <Link key={`${mine ? 'me' : 'r'}${it.user.id}`} to={`/u/${it.user.username}`} className={`leader-row ${it.user.id === me.id ? 'me' : ''} rank-${it.rank}`}>
      <span className="leader-rank">{it.rank <= 3 ? <Medal size={18} /> : it.rank}</span>
      <Avatar src={it.user.avatar} name={it.user.displayName} size={32} decoration={it.user.avatarDecoration} />
      <span className="leader-main">
        <b className="ellipsis">{it.user.displayName}</b>
        <span className="muted small">
          赢 {it.wins} 局{it.hard ? ` · 困难 ${it.hard}` : ''}
          {it.pvp ? ` · 真人局 ${it.pvp}` : ''}
        </span>
      </span>
      <span className="leader-points">
        <b>{it.points}</b>
        <span className="muted small">分</span>
      </span>
    </Link>
  );
  return (
    <section className="games-section games-leaders">
      <div className="games-section-head">
        <h3>
          <Trophy size={17} /> 胜利榜
        </h3>
        <div className="leader-tabs" role="tablist">
          {(['week', 'all'] as const).map((r) => (
            <button key={r} role="tab" aria-selected={range === r} className={range === r ? 'on' : ''} onClick={() => setRange(r)}>
              {r === 'week' ? '本周' : '总榜'}
            </button>
          ))}
        </div>
      </div>
      {!d ? (
        <Spinner />
      ) : !d.items.length ? (
        <p className="muted small games-empty">{range === 'week' ? '这周还没有人赢过，第一名等你来拿。' : '还没有人上榜。'}</p>
      ) : (
        <div className="leader-list">
          {d.items.slice(0, 10).map((it) => row(it))}
          {d.me && d.me.rank > 10 && (
            <>
              <div className="leader-gap" aria-hidden>
                ⋯
              </div>
              {row(d.me, true)}
            </>
          )}
        </div>
      )}
      {d && !d.me && d.items.length > 0 && <p className="muted small games-empty">你{range === 'week' ? '这周' : ''}还没上榜，赢一局就有名次。</p>}
    </section>
  );
}
