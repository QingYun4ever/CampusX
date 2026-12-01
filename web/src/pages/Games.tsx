/**
 * 小游戏大厅。牌桌在 game/GameTable.tsx。
 */
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Play, Trophy, Users } from 'lucide-react';
import { CrystalIcon } from '../components/Crystal';
import { Avatar, Modal, Spinner, toast, TopBar } from '../components/ui';
import { api, type GameLobby, type GameRoomView } from '../lib/api';
import { CardFace } from './game/cards';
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

