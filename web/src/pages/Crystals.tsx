import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CalendarCheck, Check, ChevronRight, Undo2, UserPlus } from 'lucide-react';
import { CrystalIcon } from '../components/Crystal';
import { ProBadge } from '../components/ProName';
import { InfiniteList, useInfiniteList } from '../components/Feed';
import { Empty, Spinner, toast, TopBar } from '../components/ui';
import { api, ApiError, type CampusEvent, type CrystalEntry, type Wallet } from '../lib/api';
import { EventRow } from './Events';
import { useMe } from '../lib/auth';
import { useSetWallet, useWallet } from '../lib/crystals';
import { DECORATIONS } from '../lib/decorations';
import { fullTime, timeAgo } from '../lib/format';


/** 新手任务没完成时去哪儿做 */
const TASK_LINK: Record<string, (username: string) => string | null> = {
  avatar: (u) => `/u/${u}`,
  bio: (u) => `/u/${u}`,
  post: () => '/',
  board: () => '/boards',
  follow: () => '/search',
  checkin: () => null,
};

const DAILY_NAMES: Record<string, string> = { post: '发帖或回复', like: '点赞', game: '玩一局晶牌' };
const DAILY_LINK: Record<string, string> = { post: '/', like: '/', game: '/games' };

const decorationName = (id: string) => DECORATIONS.find((d) => d.id === id)?.name ?? id;

function entryText(e: CrystalEntry, tasks: Wallet['tasks']) {
  switch (e.kind) {
    case 'checkin': return '每日签到';
    case 'liked': return '帖子被赞或回应';
    case 'task': return `新手任务：${tasks.find((t) => t.id === e.ref)?.title ?? e.ref}`;
    case 'buy': return `解锁装扮：${decorationName(e.ref.replace(/^decoration:/, ''))}`;
    case 'tip_in': return '收到打赏';
    case 'tip_out': return '打赏';
    case 'revoke': return e.ref.startsWith('event:') ? `帖子被删，扣回活动奖励${e.note ? `：${e.note}` : ''}` : '帖子被删，扣回被赞所得';
    case 'boost': return '推流';
    case 'boost_refund': return '推流结束，退回没用完的';
    case 'event': return `活动奖励${e.note ? `：${e.note}` : ''}`;
    case 'invite': return `邀请同学${e.note ? `：${e.note}` : ''}`;
    case 'admin': return '管理员调整';
    case 'game_stake': return `晶牌押注（房间 #${e.ref.split(':')[0]}）`;
    case 'game_refund': return `晶牌押注退回（房间 #${e.ref.split(':')[0]}）`;
    case 'game_win': return `晶牌赢得奖池（房间 #${e.ref}）`;
    case 'game_reward': return '晶牌每日胜利奖励';
    case 'pro': return '开通 / 续费校墙 Pro';
    case 'board': return `创建吧${e.ref ? `：${e.ref.split(':')[0]}` : ''}`;
    case 'makeup': return e.delta === 0 ? '补签（Pro 免费）' : '补签';
    case 'rice': return '买饭（伙伴、Kirk 聊天用）';
    case 'companion': return '你的伙伴被喂饭、陪聊的分成';
    case 'daily': return `每日任务：${DAILY_NAMES[e.ref.split('@')[0]] ?? e.ref}`;
    default: return e.kind;
  }
}

function CheckinCard({ w, refresh }: { w: Wallet; refresh: () => void }) {
  const setWallet = useSetWallet();
  const [busy, setBusy] = useState(false);
  const skipMakeup = !!w.makeup?.available;
  const run = async () => {
    if (skipMakeup && !confirm('确定放弃之前的连签记录，直接签到吗？签到后就不能补签昨天了。')) return;
    setBusy(true);
    try {
      const r = await api<{ gained: number; wallet: Wallet }>('/me/crystals/checkin', { method: 'POST', body: { skipMakeup } });
      setWallet(r.wallet);
      if (r.gained) toast(`签到成功，紫水晶 +${r.gained}`);
    } catch (e) {
      toast((e as Error).message, 'error');
      if (e instanceof ApiError && e.data.code === 'MAKEUP_AVAILABLE') refresh();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="crystal-checkin">
      <CalendarCheck size={22} />
      <div className="grow">
        <b>
          {w.checkedIn ? '今天已签到' : `今天签到 +${w.checkinReward}`}
          {(w.eventBonus ?? w.checkinBonus ?? 1) > 1 && <span className="crystal-bonus">活动 ×{w.eventBonus ?? w.checkinBonus}</span>}
          {w.pro?.active && <span className="crystal-bonus pro">Pro ×2</span>}
        </b>
        <div className="muted small">
          {w.streak ? `已连续签到 ${w.streak} 天` : '每天签到一次'}
          {' · '}每连签 7 天多 1 颗，最多 +{w.rules.checkinBase + w.rules.checkinStreakMax}
        </div>
      </div>
      <button className={`btn sm ${w.checkedIn || skipMakeup ? 'btn-outline' : 'btn-primary'}`} disabled={w.checkedIn || busy} onClick={run}>
        {w.checkedIn ? <><Check size={15} strokeWidth={2.5} />已签到</> : skipMakeup ? '不补签，直接签到' : '签到'}
      </button>
    </div>
  );
}

/** 昨天断签了：补签保住连签天数 */
function MakeupCard({ w }: { w: Wallet }) {
  const setWallet = useSetWallet();
  const [busy, setBusy] = useState(false);
  const m = w.makeup;
  if (!m?.available) return null;
  const run = async () => {
    if (!m.free && !confirm(`花 ${m.price} 颗紫水晶补签昨天？`)) return;
    setBusy(true);
    try {
      const r = await api<{ streak: number; wallet: Wallet }>('/me/crystals/makeup', { method: 'POST', body: {} });
      setWallet(r.wallet);
      toast(`已补签，连签 ${r.streak} 天。记得今天也签到`);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="crystal-checkin crystal-makeup">
      <Undo2 size={22} />
      <div className="grow">
        <b>昨天忘了签到</b>
        <div className="muted small">
          补签后连签从 {m.streak} 天接上，{m.free ? 'Pro 本月免费一次' : `花 ${m.price} 颗`}。只能补昨天
        </div>
      </div>
      <button className="btn sm btn-primary" disabled={busy || (!m.free && w.balance < m.price)} onClick={run}>
        {m.free ? '免费补签' : `补签 ${m.price}`}
      </button>
    </div>
  );
}

function ProCard({ w }: { w: Wallet }) {
  const active = w.pro?.active;
  return (
    <Link to="/pro" className="crystal-checkin crystal-pro">
      <ProBadge />
      <div className="grow">
        <b>{active ? '校墙 Pro 已开通' : '校墙 Pro'}</b>
        <div className="muted small">
          {active && w.pro?.until ? `到 ${fullTime(w.pro.until)}` : '签到翻倍、专属头像框、名字颜色和头衔'}
        </div>
      </div>
      <ChevronRight size={18} className="faint" />
    </Link>
  );
}

function DailyTasks({ w }: { w: Wallet }) {
  const setWallet = useSetWallet();
  const [busy, setBusy] = useState<string | null>(null);
  if (!w.daily?.length) return null;
  const claim = async (id: string) => {
    setBusy(id);
    try {
      const r = await api<{ gained: number; wallet: Wallet }>(`/me/crystals/daily/${id}/claim`, { method: 'POST', body: {} });
      setWallet(r.wallet);
      toast(`紫水晶 +${r.gained}`);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="crystal-section">
      <h2>每日任务</h2>
      <div className="crystal-tasks">
        {w.daily.map((t) => (
          <div className={`crystal-task ${t.claimed ? 'claimed' : ''}`} key={t.id}>
            <span className="grow">{t.title}</span>
            <span className="crystal-reward">+{t.reward}</span>
            {t.claimed ? (
              <span className="crystal-task-state"><Check size={15} strokeWidth={2.5} />已领取</span>
            ) : t.done ? (
              <button className="btn sm btn-primary" disabled={busy !== null} onClick={() => claim(t.id)}>领取</button>
            ) : (
              <Link className="btn sm btn-outline" to={DAILY_LINK[t.id] ?? '/'}>去完成</Link>
            )}
          </div>
        ))}
      </div>
      <p className="muted small">每天 0 点（北京时间）刷新，做完要手动领取。</p>
    </section>
  );
}

function Tasks({ w }: { w: Wallet }) {
  const me = useMe();
  const setWallet = useSetWallet();
  const [busy, setBusy] = useState<string | null>(null);
  const left = w.tasks.filter((t) => !t.claimed);
  if (!left.length) return null;
  const claim = async (id: string) => {
    setBusy(id);
    try {
      const r = await api<{ gained: number; wallet: Wallet }>(`/me/crystals/tasks/${id}/claim`, { method: 'POST', body: {} });
      setWallet(r.wallet);
      toast(`紫水晶 +${r.gained}`);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="crystal-section">
      <h2>新手任务</h2>
      <div className="crystal-tasks">
        {w.tasks.map((t) => {
          const link = TASK_LINK[t.id]?.(me.username);
          return (
            <div className={`crystal-task ${t.claimed ? 'claimed' : ''}`} key={t.id}>
              <span className="grow">{t.title}</span>
              <span className="crystal-reward">+{t.reward}</span>
              {t.claimed ? (
                <span className="crystal-task-state"><Check size={15} strokeWidth={2.5} />已领取</span>
              ) : t.done ? (
                <button className="btn sm btn-primary" disabled={busy !== null} onClick={() => claim(t.id)}>领取</button>
              ) : link ? (
                <Link className="btn sm btn-outline" to={link}>去完成</Link>
              ) : (
                <span className="crystal-task-state muted">未完成</span>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function Rules({ w }: { w: Wallet }) {
  const r = w.rules;
  return (
    <section className="crystal-section">
      <h2>怎么获得</h2>
      <ul className="crystal-rules">
        <li><b>每日签到</b>：+{r.checkinBase}，连签越久越多。在这里签，或者在任意一个吧签到都算</li>
        <li><b>每日任务</b>：发帖、点赞、玩一局晶牌，每天都能领</li>
        <li><b>帖子被赞或回应</b>：每个人每天给你算 1 次，每天最多 +{w.likedCap ?? r.likedDailyCap}（今天已得 {w.likedToday}）。注册不满 {r.newAccountDays} 天的账号点的赞不算</li>
        <li><b>新手任务</b>：每项领一次</li>
        <li><b>别人打赏</b>：好帖子会收到别人送的紫水晶</li>
        <li><b>参加活动</b>：活动期间带话题发帖，管理员审核通过后发放；有的活动签到还翻倍</li>
        <li><b>邀请同学</b>：同学用你的邀请码注册、签到满 3 天，你得 20 颗，最多算 10 个人。<Link to="/invite">我的邀请码</Link></li>
        <li><b>晶牌</b>：每天前 3 局赢了各 +2；开了押注的房间，赢家拿走全部押注</li>
      </ul>
      <h2>怎么用</h2>
      <ul className="crystal-rules">
        <li><b>解锁头像装扮</b>：<Link to="/market?tab=halo">去商场看看</Link></li>
        <li><b>打赏</b>：在帖子的「…」菜单里送给作者，每天最多 {r.tipDailyCap} 颗</li>
        <li><b>推流</b>：在帖子的「…」菜单里选「推流」，1 颗紫水晶多 {r.boostReachPer ?? 2} 个人在首页看到。可以推自己的，也可以帮别人推好帖子；72 小时内没推完的退回</li>
        <li><b>校墙 Pro</b>：签到翻倍、专属头像框、名字颜色和头衔。<Link to="/pro">看看</Link></li>
        <li><b>创建吧</b>：注册满 {r.createMinDays ?? 3} 天后可以建，每个人最多 2 个，每个 {r.boardPrice ?? 80} 颗</li>
        <li><b>补签</b>：昨天忘了签到，花 {r.makeupPrice ?? 30} 颗补上，连签不断</li>
        <li><b>晶牌押注</b>：开房间时可以设押注，赢家拿走全部</li>
      </ul>
      <p className="muted small">帖子因为违规被删除，它被赞和参加活动得到的紫水晶会扣回。</p>
      <p className="muted small">紫水晶只能在校墙里获得和使用，不能用钱买，也不能换成钱。</p>
    </section>
  );
}

function Events() {
  const q = useQuery({ queryKey: ['events', 'current'], queryFn: () => api<CampusEvent[]>('/events/current'), staleTime: 60_000, retry: false });
  return (
    <section className="crystal-section">
      <h2 className="crystal-section-head">
        活动
        <Link to="/events" className="small">全部活动</Link>
      </h2>
      {q.data?.length ? (
        <div className="crystal-events">{q.data.map((e) => <EventRow key={e.id} e={e} />)}</div>
      ) : (
        <p className="muted small">现在没有进行中的活动。管理员办活动时，这里和首页顶部都会显示。</p>
      )}
    </section>
  );
}

function History({ w }: { w: Wallet }) {
  const q = useInfiniteList<CrystalEntry>(['crystal-log'], '/me/crystals/log');
  return (
    <section className="crystal-section">
      <h2>明细</h2>
      <InfiniteList
        q={q}
        getKey={(e) => e.id}
        empty={<Empty title="还没有记录">签到或者发帖被赞，就会有紫水晶。</Empty>}
        render={(e) => {
          const body = (
            <>
              <div className="grow">
                <div>{entryText(e, w.tasks)}</div>
                <div className="faint small">{timeAgo(e.createdAt)}</div>
              </div>
              <b className={e.delta > 0 ? 'plus' : e.delta < 0 ? 'minus' : 'muted'}>{e.delta > 0 ? `+${e.delta}` : e.delta}</b>
            </>
          );
          return e.postId && e.kind !== 'revoke' && e.kind !== 'boost_refund' ? (
            <Link className="crystal-entry" to={`/post/${e.postId}`}>{body}<ChevronRight size={16} className="faint" /></Link>
          ) : (
            <div className="crystal-entry">{body}</div>
          );
        }}
      />
    </section>
  );
}

export function Crystals() {
  const q = useWallet();
  return (
    <>
      <TopBar back title="紫水晶" />
      {q.isPending ? (
        <Spinner />
      ) : q.isError ? (
        <Empty title="加载失败">{(q.error as Error).message}</Empty>
      ) : (
        <div className="crystals">
          <div className="crystal-hero">
            <CrystalIcon size={44} />
            <div className="crystal-balance">{q.data.balance.toLocaleString('zh-CN')}</div>
            <div className="muted">颗紫水晶 · 全站通用，可以开通 Pro、解锁头像装扮、打赏、推流</div>
          </div>
          <MakeupCard w={q.data} />
          <CheckinCard w={q.data} refresh={() => { void q.refetch(); }} />
          <ProCard w={q.data} />
          <Link to="/invite" className="crystal-checkin crystal-invite">
            <UserPlus size={22} />
            <div className="grow">
              <b>邀请同学</b>
              <div className="muted small">同学注册后签到满 3 天，你得 20 颗紫水晶</div>
            </div>
            <ChevronRight size={18} className="faint" />
          </Link>
          <DailyTasks w={q.data} />
          <Tasks w={q.data} />
          <Events />
          <Rules w={q.data} />
          <History w={q.data} />
        </div>
      )}
    </>
  );
}
