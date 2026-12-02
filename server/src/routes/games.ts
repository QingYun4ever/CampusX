/**
 * 小游戏：目前只有「晶牌」（规则见 games/crystal-cards.ts）。
 *
 * 房间和对局都在内存里（单进程），前端每秒轮询一次 /games/rooms/:id?v=<版本>，没变化只回 { same: true }。
 *
 * 和紫水晶的关系（紫水晶只能靠签到、被赞、活动等获得，不能充值）：
 * - 开房可以设押注 0 / 5 / 10 / 20 颗，进房时扣，赢家拿走奖池；每天押注最多 100 颗
 * - 开局前退出、房间解散、服务重启：押注原样退回（启动时按 crystal_log 对账）
 * - 打到一半退出：押注不退，座位交给机器人代打；机器人赢了，奖池给还在场、手牌最少的人
 * - 每天前 5 次获胜有奖励：看机器人难度（简单 2、普通 5、困难 10 颗），两个以上真人开局至少 8 颗
 * - 赢了还记胜利榜积分（简单 1、普通 2、困难 3、真人局 3），有本周榜和总榜
 */
import { randomInt } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { markDaily, record, spend, sumToday } from '../crystals.ts';
import { all, get, now, run, tx } from '../db.ts';
import { BOT_LEVELS, cardName, CrystalCards, GEMS, type BotLevel, type CardView, type Gem } from '../games/crystal-cards.ts';
import { dayOf } from '../levels.ts';
import { HttpError, me, parse } from '../util.ts';

const GAME = 'crystal-cards';
export const GAME_RULES = {
  stakes: [0, 5, 10, 20] as const,
  stakeDailyCap: 100,
  /** 旧版 App 显示用（普通难度的奖励） */
  winReward: 5,
  /** 胜利奖励：看机器人难度；开局时有两个以上真人按 pvp 算（取两者大的） */
  winRewards: { easy: 2, normal: 5, hard: 10, pvp: 8 },
  /** 每天前几次胜利有奖励 */
  winRewardDaily: 5,
  /** 胜利榜积分 */
  points: { easy: 1, normal: 2, hard: 3, pvp: 3 },
  maxSeats: 6,
  turnMs: 25_000,
};
const BOT_NAMES = ['小晶', '阿紫', '晶晶', '紫宝', '水水', '石头'];
const WAIT_TTL = 15 * 60_000;
const DONE_TTL = 10 * 60_000;

interface Seat {
  userId: number | null;
  name: string;
  username: string | null;
  avatar: string | null;
  decoration: string;
  bot: boolean;
  /** 托管：连续超时两次，或者人走了，由机器人代打 */
  auto: boolean;
  left: boolean;
  timeouts: number;
  stakeRef: string | null;
}
interface Result {
  winnerSeat: number;
  payeeSeat: number | null;
  pot: number;
  reward: number;
  points: number;
}
/** 前端拿来放动画的事件：谁出了什么、谁被罚摸、谁被跳过…… */
export type GameEventKind = 'start' | 'play' | 'draw' | 'penalty' | 'skip' | 'reverse' | 'pass' | 'yell' | 'catch' | 'timeout' | 'auto' | 'win' | 'leave';
interface GameEvent {
  seq: number;
  kind: GameEventKind;
  seat: number;
  card?: CardView;
  n?: number;
  target?: number;
}
interface Room {
  id: number;
  hostId: number;
  stake: number;
  solo: boolean;
  /** 机器人难度（托管的座位总是普通） */
  level: BotLevel;
  /** 开局时有几个真人 */
  humans: number;
  status: 'waiting' | 'playing' | 'finished' | 'cancelled';
  seats: Seat[];
  match: CrystalCards | null;
  version: number;
  deadline: number;
  botAt: number;
  catchAt: number;
  log: string[];
  events: GameEvent[];
  seq: number;
  /** 最近出的几张牌（弃牌堆上面那几张，画成一摞） */
  recent: { seat: number; card: CardView; seq: number }[];
  last: { seat: number; card: CardView } | null;
  result: Result | null;
  /** 房主开的下一局 */
  next: number | null;
  touchedAt: number;
  joins: Map<number, number>;
}

const rooms = new Map<number, Room>();
/** 每人同时只能在一个没打完的房间里 */
const userRoom = new Map<number, number>();

/** 测试时 GAME_FAST=1 让机器人几乎立刻出牌 */
const FAST = process.env.GAME_FAST === '1';
const rand = (a: number, b: number) => (FAST ? 30 : a + randomInt(b - a + 1));

function bump(room: Room) {
  room.version++;
  room.touchedAt = now();
}
function say(room: Room, text: string) {
  room.log.push(text);
  if (room.log.length > 8) room.log.shift();
}
function emit(room: Room, e: Omit<GameEvent, 'seq'>) {
  room.events.push({ ...e, seq: ++room.seq });
  if (room.events.length > 30) room.events.shift();
}

function seatFor(userId: number): Seat {
  const u = get<{ display_name: string; username: string; avatar: string | null; avatar_decoration: string }>(
    'SELECT display_name, username, avatar, avatar_decoration FROM users WHERE id = $id',
    { id: userId },
  );
  if (!u) throw new HttpError(404, '用户不存在');
  return { userId, name: u.display_name, username: u.username, avatar: u.avatar, decoration: u.avatar_decoration ?? '', bot: false, auto: false, left: false, timeouts: 0, stakeRef: null };
}
function botSeat(room: Room): Seat {
  const used = new Set(room.seats.map((s) => s.name));
  const name = BOT_NAMES.find((n) => !used.has(n)) ?? `机器人 ${room.seats.length + 1}`;
  return { userId: null, name, username: null, avatar: null, decoration: '', bot: true, auto: true, left: false, timeouts: 0, stakeRef: null };
}

function roomOr404(id: number) {
  const r = rooms.get(id);
  if (!r) throw new HttpError(404, '房间不存在或已经结束');
  return r;
}
function mySeatIndex(room: Room, userId: number) {
  return room.seats.findIndex((s) => s.userId === userId && !s.left);
}

/* ---------------- 押注 ---------------- */

function payStake(room: Room, seat: Seat) {
  if (!room.stake) return;
  const uid = seat.userId!;
  const spent = -sumToday(uid, 'game_stake', dayOf(now())) - sumToday(uid, 'game_refund', dayOf(now()));
  if (spent + room.stake > GAME_RULES.stakeDailyCap) {
    throw new HttpError(400, `今天的押注已经到上限（每天最多 ${GAME_RULES.stakeDailyCap} 颗），可以玩不押注的房间`);
  }
  const n = (room.joins.get(uid) ?? 0) + 1;
  room.joins.set(uid, n);
  const ref = `${room.id}:${uid}:${n}`;
  spend(uid, 'game_stake', ref, room.stake);
  seat.stakeRef = ref;
}
function refundStake(seat: Seat, stake: number) {
  if (!seat.stakeRef || !seat.userId) return;
  record(seat.userId, 'game_refund', seat.stakeRef, stake);
  seat.stakeRef = null;
}

function saveRoom(room: Room, extra: { winner?: number | null; pot?: number; points?: number } = {}) {
  run(
    `UPDATE game_rooms SET status = $s, players = $p, winner_id = COALESCE($w, winner_id), pot = COALESCE($pot, pot),
       bot_level = $lv, humans = $h, points = COALESCE($pts, points),
       finished_at = CASE WHEN $s IN ('finished', 'cancelled') THEN $t ELSE finished_at END WHERE id = $id`,
    {
      id: room.id, s: room.status, t: now(),
      p: JSON.stringify(room.seats.filter((s) => s.userId).map((s) => s.userId)),
      w: extra.winner ?? null, pot: extra.pot ?? null, lv: room.level, h: room.humans, pts: extra.points ?? null,
    },
  );
}

/** 今天已经拿了几次胜利奖励 */
const rewardsToday = (uid: number) =>
  get<{ n: number }>("SELECT COUNT(*) AS n FROM crystal_log WHERE user_id = $u AND kind = 'game_reward' AND day = $d", { u: uid, d: dayOf(now()) })!.n;
const pvp = (room: Room) => room.humans >= 2;
export const winRewardOf = (room: Pick<Room, 'level' | 'humans'>) =>
  room.humans >= 2 ? Math.max(GAME_RULES.winRewards.pvp, GAME_RULES.winRewards[room.level]) : GAME_RULES.winRewards[room.level];
const pointsOf = (room: Room) => (pvp(room) ? Math.max(GAME_RULES.points.pvp, GAME_RULES.points[room.level]) : GAME_RULES.points[room.level]);

function cancelRoom(room: Room) {
  tx(() => {
    for (const s of room.seats) refundStake(s, room.stake);
    room.status = 'cancelled';
    saveRoom(room);
  });
  for (const s of room.seats) if (s.userId && userRoom.get(s.userId) === room.id) userRoom.delete(s.userId);
  bump(room);
}

/** 启动时：上次没打完的押注房间全部退款作废 */
function recoverRooms() {
  const stale = all<{ id: number }>("SELECT id FROM game_rooms WHERE status IN ('waiting', 'playing')");
  if (!stale.length) return;
  tx(() => {
    for (const { id } of stale) {
      const stakes = all<{ user_id: number; ref: string; delta: number }>(
        "SELECT user_id, ref, delta FROM crystal_log WHERE kind = 'game_stake' AND ref LIKE $p",
        { p: `${id}:%` },
      );
      for (const s of stakes) record(s.user_id, 'game_refund', s.ref, -s.delta);
      run("UPDATE game_rooms SET status = 'cancelled', finished_at = $t WHERE id = $id", { id, t: now() });
    }
  });
}

/* ---------------- 对局推进 ---------------- */

function startMatch(room: Room) {
  room.match = new CrystalCards(room.seats.length);
  room.status = 'playing';
  room.humans = room.seats.filter((s) => s.userId).length;
  room.log = [];
  room.recent = [{ seat: -1, card: room.match.top, seq: room.seq }];
  say(room, `开局！${room.seats[room.match.turn].name} 先出`);
  emit(room, { kind: 'start', seat: room.match.turn, n: 7 });
  saveRoom(room);
  armTurn(room);
  bump(room);
}

/** 轮到新的人：人类给 25 秒，机器人 / 托管 1～2 秒后出 */
function armTurn(room: Room) {
  const m = room.match!;
  const seat = room.seats[m.turn];
  room.deadline = now() + GAME_RULES.turnMs;
  room.botAt = now() + (seat.bot || seat.auto ? rand(900, 2000) : 0);
}

function finish(room: Room) {
  const m = room.match!;
  const w = m.winner!;
  const left = m.remaining();
  const staked = room.seats.filter((s) => s.stakeRef).length;
  const pot = staked * room.stake;
  const winner = room.seats[w];
  const active = (s: Seat) => !!s.userId && !s.left;
  let payee: number | null = active(winner) ? w : null;
  if (payee === null) {
    const humans = room.seats.map((s, i) => ({ s, i })).filter(({ s }) => active(s)).sort((a, b) => left[a.i] - left[b.i] || a.i - b.i);
    payee = humans[0]?.i ?? null;
  }
  let reward = 0;
  const points = active(winner) ? pointsOf(room) : 0;
  tx(() => {
    if (pot > 0 && payee !== null) record(room.seats[payee].userId!, 'game_win', String(room.id), pot);
    if (active(winner) && rewardsToday(winner.userId!) < GAME_RULES.winRewardDaily) {
      reward = record(winner.userId!, 'game_reward', String(room.id), winRewardOf(room)) ?? 0;
    }
    for (const s of room.seats) s.stakeRef = null;
    // 每日任务「玩完一局晶牌」：打到最后、没中途离开的人都算
    for (const s of room.seats) if (active(s) && !s.bot) markDaily(s.userId!, 'game');
    room.status = 'finished';
    saveRoom(room, { winner: winner.userId, pot, points });
  });
  room.result = { winnerSeat: w, payeeSeat: pot > 0 ? payee : null, pot, reward, points };
  say(room, `${winner.name} 出完了手牌，赢了！`);
  emit(room, { kind: 'win', seat: w });
  for (const s of room.seats) if (s.userId && userRoom.get(s.userId) === room.id) userRoom.delete(s.userId);
}

type Action = { type: 'play'; index: number; gem?: Gem } | { type: 'draw' } | { type: 'pass' };

/** 执行一个动作（人或机器人），处理结束和换人 */
function act(room: Room, seatIndex: number, a: Action) {
  const m = room.match!;
  const seat = room.seats[seatIndex];
  const before = m.turn;
  if (a.type === 'play') {
    const victim = (seatIndex + (m.clockwise ? 1 : room.seats.length - 1)) % room.seats.length;
    const victimCards = m.handSize(victim);
    const card = m.play(seatIndex, a.index, a.gem);
    room.last = { seat: seatIndex, card };
    say(room, `${seat.name} 出了 ${cardName(card)}${card.face === 'wild' || card.face === 'wild4' ? `，换成${gemLabel(card.gem!)}` : ''}`);
    emit(room, { kind: 'play', seat: seatIndex, card });
    room.recent.push({ seat: seatIndex, card, seq: room.seq });
    if (room.recent.length > 6) room.recent.shift();
    // 受影响的是出牌人的下家（座位按出牌后的方向，顺时针 +1、逆时针 -1）
    const n = room.seats.length;
    const victimIndex = (seatIndex + (m.clockwise ? 1 : n - 1)) % n;
    if ((card.face === 'draw2' || card.face === 'wild4') && m.winner === null) {
      const k = m.handSize(victimIndex) - victimCards;
      say(room, `${room.seats[victimIndex].name} 摸 ${k} 张，跳过一轮`);
      emit(room, { kind: 'penalty', seat: victimIndex, n: k });
    } else if (m.winner === null && (card.face === 'skip' || (card.face === 'reverse' && n === 2))) {
      emit(room, { kind: 'skip', seat: victimIndex });
    }
    if (card.face === 'reverse' && m.winner === null) emit(room, { kind: 'reverse', seat: seatIndex });
  } else if (a.type === 'draw') {
    const got = m.draw(seatIndex);
    say(room, got ? `${seat.name} 摸了一张${got.playable ? '' : '，接不上，跳过'}` : `${seat.name} 没牌可摸，跳过`);
    emit(room, { kind: 'draw', seat: seatIndex, n: got ? 1 : 0 });
  } else {
    m.pass(seatIndex);
    say(room, `${seat.name} 跳过`);
    emit(room, { kind: 'pass', seat: seatIndex });
  }
  if (m.winner !== null) finish(room);
  else if (a.type !== 'draw' || m.turn !== before) armTurn(room);
  else {
    // 摸完还是自己的回合：再给 10 秒决定出不出
    room.deadline = Math.max(room.deadline, now() + 10_000);
    if (seat.bot || seat.auto) room.botAt = now() + rand(600, 1200);
  }
  bump(room);
}
const LEVEL_NAMES: Record<BotLevel, string> = { easy: '简单', normal: '普通', hard: '困难' };
/** 这周一 0 点（北京时间） */
function weekStart(t: number) {
  const d = new Date(t + 8 * 3600_000);
  const back = (d.getUTCDay() + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back) - 8 * 3600_000;
}
const gemLabel = (g: Gem) => ({ rose: '蔷薇色', violet: '紫晶色', teal: '青玉色', amber: '琥珀色' })[g];

/** 机器人（和托管的座位）走一步 */
function botStep(room: Room) {
  const m = room.match!;
  const s = m.turn;
  const seat = room.seats[s];
  const level: BotLevel = seat.bot ? room.level : 'normal';
  // 困难：机器人联手对付真人（托管的座位也算真人）
  const foes = level === 'hard' ? new Set(room.seats.flatMap((x, i) => (x.userId ? [i] : []))) : undefined;
  const choice = m.botChoice(s, level, foes);
  const yellChance = !seat.bot ? 100 : level === 'easy' ? 50 : level === 'hard' ? 100 : 85;
  if (choice.type === 'play' && m.handSize(s) === 2 && randomInt(100) < yellChance) {
    m.yell(s);
    say(room, `${room.seats[s].name}：报单！`);
    emit(room, { kind: 'yell', seat: s });
  }
  act(room, s, choice);
}

function tick() {
  const t = now();
  for (const room of rooms.values()) {
    try {
      if (room.status === 'waiting' && t - room.touchedAt > WAIT_TTL) cancelRoom(room);
      if ((room.status === 'finished' || room.status === 'cancelled') && t - room.touchedAt > DONE_TTL) rooms.delete(room.id);
      if (room.status !== 'playing') continue;
      const m = room.match!;
      const seat = room.seats[m.turn];
      if (seat.bot || seat.auto) {
        if (t >= room.botAt) botStep(room);
      } else if (t >= room.deadline) {
        // 超时：没摸就替他摸一张，然后跳过；连续两次超时进入托管
        seat.timeouts++;
        const s = m.turn;
        if (!m.hasDrawn) act(room, s, { type: 'draw' });
        if (room.status === 'playing' && m.turn === s && m.hasDrawn) act(room, s, { type: 'pass' });
        say(room, `${seat.name} 超时了`);
        emit(room, { kind: 'timeout', seat: s });
        if (seat.timeouts >= 2) {
          seat.auto = true;
          say(room, `${seat.name} 连续超时，先由机器人托管（出一张牌就能拿回来）`);
          emit(room, { kind: 'auto', seat: s });
        }
        bump(room);
      }
      // 机器人抓报单：有人剩一张没报，1.5～4 秒后随机一个机器人去抓
      if (room.status === 'playing') {
        const targets = m.catchable();
        const catchers = room.seats.filter((x) => x.bot || x.auto);
        if (!targets.length || !catchers.length) room.catchAt = 0;
        else if (!room.catchAt) room.catchAt = t + (room.level === 'hard' ? rand(700, 1600) : room.level === 'easy' ? rand(3000, 6000) : rand(1500, 4000));
        else if (t >= room.catchAt) {
          room.catchAt = 0;
          // 简单难度的机器人一半时候看不见
          if (room.level === 'easy' && randomInt(100) < 50 && !catchers.some((x) => x.auto && !x.bot)) {
            room.catchAt = t + 60_000;
            continue;
          }
          const target = targets[0];
          const catcher = room.seats.find((x, i) => (x.bot || x.auto) && i !== target);
          const caught = catcher ? m.catch(target) : 0;
          if (catcher && caught) {
            say(room, `${catcher.name} 抓到 ${room.seats[target].name} 没报单，罚摸 ${caught} 张`);
            emit(room, { kind: 'catch', seat: room.seats.indexOf(catcher), target, n: caught });
            bump(room);
          }
        }
      }
    } catch (e) {
      // 一个房间出错不能拖垮别的房间：直接作废并退押注
      console.error('game tick error', room.id, e);
      cancelRoom(room);
    }
  }
}

/* ---------------- 给前端的视图 ---------------- */

function roomView(room: Room, userId: number) {
  const m = room.match;
  const mine = mySeatIndex(room, userId);
  const catchable = m && room.status === 'playing' ? m.catchable() : [];
  return {
    id: room.id,
    version: room.version,
    status: room.status,
    stake: room.stake,
    solo: room.solo,
    level: room.level,
    winReward: winRewardOf({ level: room.level, humans: room.status === 'waiting' ? room.seats.filter((s) => s.userId).length : room.humans }),
    isHost: room.hostId === userId,
    mySeat: mine,
    seats: room.seats.map((s, i) => ({
      name: s.name,
      username: s.username,
      avatar: s.avatar,
      decoration: s.decoration,
      bot: s.bot,
      auto: s.auto,
      left: s.left,
      host: s.userId === room.hostId,
      cards: m ? m.handSize(i) : 0,
      yelled: m ? m.hasYelled(i) : false,
    })),
    turn: m && room.status === 'playing' ? m.turn : -1,
    clockwise: m?.clockwise ?? true,
    top: m?.top ?? null,
    pile: m?.pileCount ?? 0,
    deadline: room.status === 'playing' ? room.deadline : 0,
    hasDrawn: !!m && m.turn === mine && m.hasDrawn,
    hand: m && mine >= 0 ? m.hand(mine) : [],
    playable: m && mine >= 0 ? m.playable(mine) : [],
    catchable: catchable.filter((i) => i !== mine),
    canYell: !!m && room.status === 'playing' && mine >= 0 && m.handSize(mine) <= 2 && !m.hasYelled(mine),
    last: room.last,
    log: room.log,
    events: room.events,
    recent: room.recent,
    discard: m?.discardCount ?? 0,
    turnMs: GAME_RULES.turnMs,
    result: room.result,
    next: room.next,
    serverNow: now(),
  };
}

/* ---------------- 路由 ---------------- */

const idOf = (req: { params: unknown }) => Number((req.params as { id: string }).id);

export async function gameRoutes(app: FastifyInstance) {
  recoverRooms();
  const timer = setInterval(tick, 400);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));

  /** 大厅：等人的房间、我所在的房间、今天还剩多少奖励和押注额度、战绩 */
  app.get('/games', async (req) => {
    const user = me(req);
    const day = dayOf(now());
    const stats = get<{ played: number; won: number }>(
      `SELECT COUNT(*) AS played, COALESCE(SUM(winner_id = $u), 0) AS won FROM game_rooms
       WHERE status = 'finished' AND EXISTS (SELECT 1 FROM json_each(players) WHERE value = $u)`,
      { u: user.id },
    )!;
    return {
      rules: GAME_RULES,
      myRoom: userRoom.get(user.id) ?? null,
      rooms: [...rooms.values()]
        .filter((r) => r.status === 'waiting' && !r.solo)
        .map((r) => ({
          id: r.id,
          stake: r.stake,
          host: r.seats.find((s) => s.userId === r.hostId)?.name ?? '',
          level: r.level,
          seats: r.seats.map((s) => ({ name: s.name, avatar: s.avatar, decoration: s.decoration, bot: s.bot })),
        })),
      today: {
        rewardLeft: Math.max(0, GAME_RULES.winRewardDaily - rewardsToday(user.id)),
        stakeLeft: Math.max(0, GAME_RULES.stakeDailyCap + sumToday(user.id, 'game_stake', day) + sumToday(user.id, 'game_refund', day)),
      },
      stats,
    };
  });

  /** 开房。solo：和 3 个机器人马上开打（不能押注） */
  app.post('/games/rooms', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const body = parse(
      z.object({
        stake: z.number().int().refine((n) => (GAME_RULES.stakes as readonly number[]).includes(n), '押注只能是 0、5、10、20'),
        solo: z.boolean().default(false),
        level: z.enum(BOT_LEVELS).default('normal'),
      }),
      req.body,
    );
    const busy = userRoom.get(user.id);
    if (busy && rooms.get(busy)?.status !== 'finished') throw new HttpError(409, '你还在另一个房间里，先退出那边');
    if (body.solo && body.stake) throw new HttpError(400, '和机器人玩不能押注');
    const seat = seatFor(user.id);
    const room = tx(() => {
      const id = Number(run(
        `INSERT INTO game_rooms (game, host_id, stake, status, created_at) VALUES ($g, $h, $s, 'waiting', $t)`,
        { g: GAME, h: user.id, s: body.stake, t: now() },
      ).lastId);
      const r: Room = {
        id, hostId: user.id, stake: body.stake, solo: body.solo, level: body.level, humans: 0, status: 'waiting', seats: [seat], match: null,
        version: 1, deadline: 0, botAt: 0, catchAt: 0, log: [], events: [], seq: 0, recent: [], last: null, result: null, next: null, touchedAt: now(), joins: new Map(),
      };
      payStake(r, seat);
      return r;
    });
    rooms.set(room.id, room);
    userRoom.set(user.id, room.id);
    if (body.solo) {
      for (let i = 0; i < 3; i++) room.seats.push(botSeat(room));
      startMatch(room);
    }
    return roomView(room, user.id);
  });

  app.get('/games/rooms/:id', async (req) => {
    const user = me(req);
    const room = roomOr404(idOf(req));
    const v = Number((req.query as { v?: string }).v);
    if (v === room.version) return { same: true, serverNow: now() };
    return roomView(room, user.id);
  });

  app.post('/games/rooms/:id/join', async (req) => {
    const user = me(req);
    const room = roomOr404(idOf(req));
    if (mySeatIndex(room, user.id) >= 0) return roomView(room, user.id);
    if (room.status !== 'waiting') throw new HttpError(400, '这局已经开始了');
    if (room.solo) throw new HttpError(403, '这是别人和机器人的单人局');
    if (room.seats.length >= GAME_RULES.maxSeats) throw new HttpError(400, `房间满了（最多 ${GAME_RULES.maxSeats} 人）`);
    const busy = userRoom.get(user.id);
    if (busy && busy !== room.id) throw new HttpError(409, '你还在另一个房间里，先退出那边');
    const seat = seatFor(user.id);
    tx(() => payStake(room, seat));
    room.seats.push(seat);
    userRoom.set(user.id, room.id);
    say(room, `${seat.name} 进了房间`);
    bump(room);
    return roomView(room, user.id);
  });

  /** 退出：开局前退押注；打到一半退出押注不退，由机器人代打 */
  app.post('/games/rooms/:id/leave', async (req) => {
    const user = me(req);
    const room = roomOr404(idOf(req));
    const i = mySeatIndex(room, user.id);
    if (i < 0) return { ok: true };
    const seat = room.seats[i];
    if (userRoom.get(user.id) === room.id) userRoom.delete(user.id);
    if (room.status === 'waiting') {
      tx(() => refundStake(seat, room.stake));
      room.seats.splice(i, 1);
      if (!room.seats.some((s) => s.userId)) {
        cancelRoom(room);
        return { ok: true };
      }
      if (room.hostId === user.id) room.hostId = room.seats.find((s) => s.userId)!.userId!;
      say(room, `${seat.name} 走了`);
    } else if (room.status === 'playing') {
      seat.left = true;
      seat.auto = true;
      if (room.match!.turn === i) room.botAt = now() + 800;
      say(room, `${seat.name} 离开了，机器人代打`);
      emit(room, { kind: 'leave', seat: i });
      if (!room.seats.some((s) => s.userId && !s.left)) {
        // 人都走光了：直接结束，不发奖池
        room.status = 'finished';
        room.result = null;
        tx(() => saveRoom(room));
      }
    }
    bump(room);
    return { ok: true };
  });

  /** 房主加 / 去掉机器人（开局前） */
  app.post('/games/rooms/:id/bots', async (req) => {
    const user = me(req);
    const room = roomOr404(idOf(req));
    const { add } = parse(z.object({ add: z.boolean() }), req.body);
    if (room.hostId !== user.id) throw new HttpError(403, '只有房主可以加机器人');
    if (room.status !== 'waiting') throw new HttpError(400, '已经开局了');
    if (add) {
      if (room.seats.length >= GAME_RULES.maxSeats) throw new HttpError(400, '房间满了');
      room.seats.push(botSeat(room));
    } else {
      const i = room.seats.findLastIndex((s) => s.bot);
      if (i < 0) throw new HttpError(400, '没有机器人');
      room.seats.splice(i, 1);
    }
    bump(room);
    return roomView(room, user.id);
  });

  /** 房主改机器人难度（开局前） */
  app.post('/games/rooms/:id/level', async (req) => {
    const user = me(req);
    const room = roomOr404(idOf(req));
    const { level } = parse(z.object({ level: z.enum(BOT_LEVELS) }), req.body);
    if (room.hostId !== user.id) throw new HttpError(403, '只有房主可以改难度');
    if (room.status !== 'waiting') throw new HttpError(400, '已经开局了');
    room.level = level;
    say(room, `机器人难度改成了${LEVEL_NAMES[level]}`);
    bump(room);
    return roomView(room, user.id);
  });

  /** 胜利榜：本周（周一 0 点起，北京时间）或总榜，按积分排 */
  app.get('/games/leaderboard', async (req, reply) => {
    const user = me(req);
    const { range } = parse(z.object({ range: z.enum(['week', 'all']).default('week') }), req.query);
    reply.header('Cache-Control', 'private, max-age=30');
    const since = range === 'week' ? weekStart(now()) : 0;
    const rows = all<{ uid: number; pts: number; wins: number; hard: number; pvp: number }>(
      `SELECT winner_id AS uid, SUM(points) AS pts, COUNT(*) AS wins,
         SUM(bot_level = 'hard' AND humans < 2) AS hard, SUM(humans >= 2) AS pvp, MAX(finished_at) AS last
       FROM game_rooms WHERE status = 'finished' AND points > 0 AND winner_id IS NOT NULL AND finished_at >= $since
       GROUP BY winner_id ORDER BY pts DESC, wins DESC, last ASC`,
      { since },
    );
    const top = rows.slice(0, 30);
    const users = new Map(
      all<{ id: number; username: string; display_name: string; avatar: string | null; avatar_decoration: string; role: string }>(
        'SELECT id, username, display_name, avatar, avatar_decoration, role FROM users WHERE id IN (SELECT value FROM json_each($ids))',
        { ids: JSON.stringify(top.map((r) => r.uid)) },
      ).map((u) => [u.id, u]),
    );
    const item = (r: (typeof rows)[number], rank: number) => {
      const u = users.get(r.uid) ?? get<{ id: number; username: string; display_name: string; avatar: string | null; avatar_decoration: string }>(
        'SELECT id, username, display_name, avatar, avatar_decoration FROM users WHERE id = $id', { id: r.uid },
      );
      return u
        ? { rank, points: r.pts, wins: r.wins, hard: r.hard, pvp: r.pvp, user: { id: u.id, username: u.username, displayName: u.display_name, avatar: u.avatar, avatarDecoration: u.avatar_decoration } }
        : null;
    };
    const mineAt = rows.findIndex((r) => r.uid === user.id);
    return {
      range,
      since,
      items: top.map((r, i) => item(r, i + 1)).filter((x) => x),
      me: mineAt >= 0 ? item(rows[mineAt], mineAt + 1) : null,
      points: GAME_RULES.points,
    };
  });

  app.post('/games/rooms/:id/start', async (req) => {
    const user = me(req);
    const room = roomOr404(idOf(req));
    if (room.hostId !== user.id) throw new HttpError(403, '只有房主可以开局');
    if (room.status !== 'waiting') throw new HttpError(400, '已经开局了');
    if (room.seats.length < 2) throw new HttpError(400, '至少要 2 个人（可以加机器人）');
    startMatch(room);
    return roomView(room, user.id);
  });

  /** 房主再开一局：新房间同样的押注，其他人在结算页点进去 */
  app.post('/games/rooms/:id/again', async (req) => {
    const user = me(req);
    const old = roomOr404(idOf(req));
    if (old.status !== 'finished') throw new HttpError(400, '这局还没打完');
    if (old.next) return { id: old.next };
    if (old.hostId !== user.id && !old.solo) throw new HttpError(403, '等房主开下一局');
    if (old.solo && old.seats[0].userId !== user.id) throw new HttpError(403, '这是别人的单人局');
    if (userRoom.get(user.id)) throw new HttpError(409, '你还在另一个房间里');
    const seat = seatFor(user.id);
    const room = tx(() => {
      const id = Number(run(
        `INSERT INTO game_rooms (game, host_id, stake, status, created_at) VALUES ($g, $h, $s, 'waiting', $t)`,
        { g: GAME, h: user.id, s: old.stake, t: now() },
      ).lastId);
      const r: Room = {
        id, hostId: user.id, stake: old.stake, solo: old.solo, level: old.level, humans: 0, status: 'waiting', seats: [seat], match: null,
        version: 1, deadline: 0, botAt: 0, catchAt: 0, log: [], events: [], seq: 0, recent: [], last: null, result: null, next: null, touchedAt: now(), joins: new Map(),
      };
      payStake(r, seat);
      return r;
    });
    rooms.set(room.id, room);
    userRoom.set(user.id, room.id);
    // 上一局的机器人也带过来
    for (const s of old.seats) if (s.bot && room.seats.length < GAME_RULES.maxSeats) room.seats.push(botSeat(room));
    if (old.solo) startMatch(room);
    old.next = room.id;
    bump(old);
    return { id: room.id };
  });

  /** 出牌 / 摸牌 / 跳过 / 报单 / 抓报单 */
  app.post('/games/rooms/:id/move', async (req) => {
    const user = me(req);
    const room = roomOr404(idOf(req));
    if (room.status !== 'playing') throw new HttpError(400, room.status === 'waiting' ? '还没开局' : '这局已经结束了');
    const i = mySeatIndex(room, user.id);
    if (i < 0) throw new HttpError(403, '你不在这局里');
    const body = parse(
      z.discriminatedUnion('type', [
        z.object({ type: z.literal('play'), index: z.number().int().min(0), gem: z.enum(GEMS).optional(), yell: z.boolean().optional() }),
        z.object({ type: z.literal('draw') }),
        z.object({ type: z.literal('pass') }),
        z.object({ type: z.literal('yell') }),
        z.object({ type: z.literal('catch'), seat: z.number().int().min(0) }),
      ]),
      req.body,
    );
    const m = room.match!;
    const seat = room.seats[i];
    try {
      if (body.type === 'yell') {
        m.yell(i);
        say(room, `${seat.name}：报单！`);
        emit(room, { kind: 'yell', seat: i });
        bump(room);
      } else if (body.type === 'catch') {
        if (body.seat === i || body.seat >= room.seats.length) throw new Error('不能抓自己');
        const caught = m.catch(body.seat);
        if (caught) {
          say(room, `${seat.name} 抓到 ${room.seats[body.seat].name} 没报单，罚摸 ${caught} 张`);
          emit(room, { kind: 'catch', seat: i, target: body.seat, n: caught });
        } else throw new Error('晚了一步，对方已经报单、不是一张或者没有牌可罚摸');
        bump(room);
      } else {
        if (m.turn !== i) throw new Error('还没轮到你');
        // 自己动手了就取消托管
        seat.auto = false;
        seat.timeouts = 0;
        if (body.type === 'play' && body.yell && m.handSize(i) === 2) {
          m.yell(i);
          say(room, `${seat.name}：报单！`);
          emit(room, { kind: 'yell', seat: i });
        }
        act(room, i, body);
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(400, (e as Error).message);
    }
    return roomView(room, user.id);
  });
}
