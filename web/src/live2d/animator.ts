/**
 * 让 Live2D 形象「活」起来的那一层（参考 airi 的做法）：
 *
 * - 动作只播一次：官方示例的动作文件全都标了 Loop，引擎照着循环，表情动作会一直重复。这里统一改成播完就回到待机，
 *   待机也是一段播完随机换下一段
 * - 动作之间交叉淡化：引擎开始新动作前会先把旧动作直接停掉，画面会跳一下。改回 Cubism 原本的做法：旧的淡出、新的淡入
 * - 点它、情绪变化：在头和身体的角度上叠一个「冲一下再慢慢回来」的小反应（不重播整段动作），连点也很顺
 * - 说话：按文字的节奏生成开口目标，平滑过渡，说完收嘴；说话时轻轻点头
 * - 眨眼、视线：每隔几秒眨一次眼；指针不动的时候眼睛自己四处看看
 *
 * 所有叠加都在 beforeModelUpdate 里做：引擎每帧会把参数恢复到「动作算完」的状态，叠加不会越积越多。
 */
import type { Emotion, ModelInfo } from './catalog';

type Model = import('untitled-pixi-live2d-engine/cubism').Live2DModel;

/** 参数 ID 句柄：引擎只认 getIdSafe() 给的对象，直接传字符串会写到一个不存在的参数上 */
type Id = object;
interface Core {
  getParameterIndex(id: Id): number;
  getParameterCount(): number;
  getParameterValueById(id: Id): number;
  setParameterValueById(id: Id, v: number, weight?: number): void;
  addParameterValueById(id: Id, v: number, weight?: number): void;
}

interface Offsets {
  angleX: number;
  angleY: number;
  angleZ: number;
  bodyX: number;
  bodyY: number;
  squint: number;
}
const ZERO: Offsets = { angleX: 0, angleY: 0, angleZ: 0, bodyX: 0, bodyY: 0, squint: 0 };
interface Impulse {
  at: number;
  attack: number;
  decay: number;
  peak: Partial<Offsets>;
}

/** 情绪对应的一下小反应（秒、角度） */
const EMOTION_IMPULSE: Partial<Record<Emotion, Omit<Impulse, 'at'>>> = {
  happy: { attack: 0.12, decay: 0.6, peak: { angleY: 6, bodyY: 3, squint: 0.35 } },
  shy: { attack: 0.25, decay: 1.2, peak: { angleY: -6, angleZ: 8, angleX: -6, squint: 0.3 } },
  sad: { attack: 0.4, decay: 1.6, peak: { angleY: -10, angleZ: -4, bodyY: -3 } },
  angry: { attack: 0.12, decay: 0.5, peak: { angleY: -4, angleX: 7, bodyX: 3 } },
  surprised: { attack: 0.1, decay: 0.5, peak: { angleY: 8, bodyY: 4 } },
  thinking: { attack: 0.35, decay: 1.4, peak: { angleZ: -8, angleX: 5 } },
};

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const envelope = (i: Impulse, t: number) => {
  const e = t - i.at;
  if (e < 0) return 0;
  if (e < i.attack) return Math.sin((e / i.attack) * (Math.PI / 2));
  return Math.exp(-(e - i.attack) / i.decay);
};
const smoothstep = (x: number) => x * x * (3 - 2 * x);

/** 眼球扫视的间隔（毫秒），和 airi 一样按人眼的统计分布取 */
function saccadeInterval() {
  const P = [0.075, 0.185, 0.31, 0.45, 0.575, 0.625, 0.665, 0.695, 0.715, 1];
  const r = Math.random();
  const i = P.findIndex((p) => r <= p);
  return 800 + i * 400 + Math.random() * 400;
}

interface QueueEntry {
  getEndTime(): number;
  _motion?: { getFadeOutTime?(): number; getLoopDuration?(): number };
}

export interface Animator {
  emote(e: Emotion): void;
  /** 开始说一段话（按文字节奏动嘴） */
  speak(text: string): void;
  /** 被点了一下：side 是点在左边（-1）还是右边（1） */
  touch(side: number, head: boolean): void;
  /** 等回复时：歪头看着上面想事情 */
  think(on: boolean): void;
  destroy(): void;
}

export function createAnimator(m: Model, info: ModelInfo, eyeIds: string[], reduced: boolean): Animator {
  const im = m.internalModel as unknown as {
    coreModel: Core;
    motionManager: {
      startMotion: (g: string, i: number, p?: number, o?: Record<string, unknown>) => Promise<boolean>;
      startRandomMotion: (g: string, p?: number) => Promise<boolean>;
      stopAllMotions(): void;
      update: (model: unknown, now: number) => boolean;
      _startMotion?: (motion: unknown, onFinish: unknown, ignore: unknown, loop: boolean | undefined) => unknown;
      queueManager?: {
        startMotion(motion: unknown, autoDelete: boolean): unknown;
        _motions: { getSize(): number; at(i: number): QueueEntry | null };
      };
      state: { currentPriority: number; reservePriority: number; currentGroup?: string; currentIndex?: number; complete(): void };
      definitions: Record<string, unknown[] | undefined>;
      motionGroups?: Record<string, ({ getLoopDuration?(): number } | null | undefined)[] | undefined>;
      groups: { idle: string };
    };
    focusController: { focus(x: number, y: number, instant?: boolean): void };
    getIdSafe(id: string): Id;
    on(ev: string, f: () => void): void;
    off(ev: string, f: () => void): void;
  };
  const core = im.coreModel;
  const mm = im.motionManager;
  const idOf = (s: string): Id | null => {
    try {
      const h = im.getIdSafe(s);
      return core.getParameterIndex(h) < core.getParameterCount() ? h : null;
    } catch {
      return null;
    }
  };
  // 新旧两种参数命名（旺仔是老模型）
  const pick = (...ids: string[]) => ids.map(idOf).find((h) => h) ?? null;
  const P = {
    angleX: pick('ParamAngleX', 'PARAM_ANGLE_X'),
    angleY: pick('ParamAngleY', 'PARAM_ANGLE_Y'),
    angleZ: pick('ParamAngleZ', 'PARAM_ANGLE_Z'),
    bodyX: pick('ParamBodyAngleX', 'PARAM_BODY_ANGLE_X'),
    bodyY: pick('ParamBodyAngleY', 'PARAM_BODY_ANGLE_Y'),
    mouth: info.mouth ? idOf(info.mouth) : null,
  };
  const eyes = eyeIds.map(idOf).filter((h): h is Id => !!h);

  /* ---- 动作：只播一次 + 交叉淡化 ---- */
  const origStart = mm.startMotion.bind(mm);
  mm.startMotion = (g, i, p, o = {}) => origStart(g, i, p, { ...o, loop: (o.loop as boolean | undefined) ?? false });
  const queue = mm.queueManager;
  if (queue && mm._startMotion) {
    mm._startMotion = (motion, onFinish, _ignore, loop) => {
      const mo = motion as { setFinishedMotionHandler(f: unknown): void; setLoop(l: boolean): void };
      mo.setFinishedMotionHandler(onFinish);
      mo.setLoop(loop ?? false);
      // 不先 stopAllMotions：队列里的旧动作会按自己的淡出时间淡掉
      return queue.startMotion(motion, false);
    };
  }
  // 一段动作快结束时（进入它的淡出）就接上下一段待机，两段叠着过渡，不会先回到默认姿势再起来
  const handed = new WeakSet<object>();
  const origUpdate = mm.update.bind(mm);
  mm.update = (model, t) => {
    const list = queue?._motions;
    const n = list?.getSize() ?? 0;
    const e = n ? list!.at(n - 1) : null;
    if (e && !handed.has(e) && mm.state.reservePriority === 0) {
      const end = e.getEndTime();
      const dur = e._motion?.getLoopDuration?.() ?? 0;
      const fade = Math.min(clamp(e._motion?.getFadeOutTime?.() ?? 0.5, 0.3, 1), dur > 0 ? dur * 0.3 : 1);
      if (end > 0 && t >= end - fade) {
        handed.add(e);
        const { currentGroup: g0, currentIndex: i0 } = mm.state;
        mm.state.complete();
        // 下一段待机：跳过太短的（那些是一两秒的小动作，连着播会显得很忙），尽量和上一段不同
        const idle = mm.groups.idle;
        const all = [...Array(mm.definitions[idle]?.length ?? 0).keys()];
        const dOf = (i: number) => mm.motionGroups?.[idle]?.[i]?.getLoopDuration?.() ?? 0;
        let pool = all.filter((i) => dOf(i) === 0 || dOf(i) >= 3);
        if (!pool.length) pool = all;
        if (pool.length > 1 && g0 === idle) pool = pool.filter((i) => i !== i0);
        if (!reduced && pool.length) void mm.startMotion(idle, pool[Math.floor(Math.random() * pool.length)], 1);
      }
    }
    return origUpdate(model, t);
  };
  // 加载时自动开始的待机是按原来的循环设置开的，停掉重来（还没显示出来，看不到跳变）
  mm.stopAllMotions();
  // 引擎自带的眨眼只在没有动作时生效，和下面的眨眼会叠在一起，关掉
  (im as { eyeBlink?: unknown }).eyeBlink = undefined;

  /* ---- 每帧叠加 ---- */
  let impulses: Impulse[] = [];
  const now = () => performance.now() / 1000;
  const push = (imp: Omit<Impulse, 'at'>, delay = 0) => {
    impulses.push({ ...imp, at: now() + delay });
    if (impulses.length > 8) impulses = impulses.slice(-8);
  };

  // 眨眼
  let blinkAt = now() + 2 + Math.random() * 4;
  const blinkValue = (t: number) => {
    const e = t - blinkAt;
    if (e < 0) return 1;
    const close = 0.075;
    const open = 0.18;
    if (e < close) return 1 - e / close;
    if (e < close + open) return smoothstep((e - close) / open);
    blinkAt = t + 3 + Math.random() * 5;
    // 偶尔连眨两下
    if (Math.random() < 0.15) blinkAt = t + 0.25;
    return 1;
  };

  // 视线：指针最近没动过才自己看
  let pointerAt = 0;
  const onPointer = () => {
    pointerAt = performance.now();
  };
  window.addEventListener('pointermove', onPointer, { passive: true });
  let nextSaccade = 0;
  let thinking = false;

  // 说话：一串开口目标 [时间(秒), 开口]
  let script: [number, number][] = [];
  let mouth = 0;
  /** 嘴巴归我们管的程度：0 完全交给动作，1 完全按说话来；开始、结束都渐变，不会一下子把嘴拉开或合上 */
  let own = 0;
  let speakingUntil = 0;
  let last = now();

  const frame = () => {
    const t = now();
    const dt = Math.min(0.1, Math.max(0, t - last));
    last = t;

    // 视线
    if (!reduced && performance.now() - pointerAt > 2500 && t >= nextSaccade) {
      nextSaccade = t + saccadeInterval() / 1000;
      if (thinking) im.focusController.focus(-0.35 + Math.random() * 0.15, 0.45 + Math.random() * 0.1);
      else im.focusController.focus((Math.random() * 2 - 1) * 0.35, (Math.random() * 1.6 - 0.9) * 0.3);
    }

    // 冲击
    impulses = impulses.filter((i) => t - i.at < i.attack + i.decay * 6);
    const o: Offsets = { ...ZERO };
    for (const i of impulses) {
      const w = envelope(i, t);
      for (const k of Object.keys(i.peak) as (keyof Offsets)[]) o[k] += (i.peak[k] ?? 0) * w;
    }

    // 说话
    let target = 0;
    if (script.length) {
      while (script.length > 1 && script[1][0] <= t) script.shift();
      target = script[0][0] <= t ? script[0][1] : 0;
      if (t > speakingUntil) script = [];
    }
    // 张嘴快、闭嘴慢一点（120ms / 200ms 的平滑窗口）
    const win = target > mouth ? 0.09 : 0.16;
    mouth += (target - mouth) * Math.min(1, dt / win);
    if (t < speakingUntil) o.angleY += Math.sin(t * 7.5) * 1.6 * mouth;

    if (P.angleX && o.angleX) core.addParameterValueById(P.angleX, clamp(o.angleX, -12, 12));
    if (P.angleY && o.angleY) core.addParameterValueById(P.angleY, clamp(o.angleY, -12, 12));
    if (P.angleZ && o.angleZ) core.addParameterValueById(P.angleZ, clamp(o.angleZ, -14, 14));
    if (P.bodyX && o.bodyX) core.addParameterValueById(P.bodyX, clamp(o.bodyX, -6, 6));
    if (P.bodyY && o.bodyY) core.addParameterValueById(P.bodyY, clamp(o.bodyY, -6, 6));
    if (P.mouth) {
      // 说完以后再按住一小会儿（嘴先合上），再慢慢交还给动作
      const want = t < speakingUntil + 0.35 ? 1 : 0;
      own += (want - own) * Math.min(1, dt / (want ? 0.12 : 0.35));
      if (own > 0.002) {
        const base = core.getParameterValueById(P.mouth);
        core.setParameterValueById(P.mouth, base + (clamp(mouth, 0, 1) - base) * own);
      } else own = 0;
    }
    if (eyes.length) {
      const k = (reduced ? 1 : blinkValue(t)) * (1 - clamp(o.squint, 0, 0.7));
      if (k < 0.999) for (const id of eyes) core.setParameterValueById(id, core.getParameterValueById(id) * k);
    }
  };
  im.on('beforeModelUpdate', frame);

  const playing = () => mm.state.currentPriority >= 2;
  const play = (g: string, i: number, priority: number) => {
    if (reduced || !mm.definitions[g]?.[i]) return;
    void mm.startMotion(g, i, priority);
  };

  return {
    emote(e) {
      const act = info.emotions[e] ?? (e === 'calm' ? undefined : info.emotions.calm);
      // expression() 不带参数是随机表情，没有就不调
      if (act?.exp) void m.expression(act.exp);
      else if (e === 'calm' && act === undefined) {
        const em = (m.internalModel.motionManager as { expressionManager?: { resetExpression(): void } }).expressionManager;
        em?.resetExpression();
      }
      if (act?.motion) play(act.motion[0], act.motion[1], 3);
      const imp = EMOTION_IMPULSE[e];
      if (imp && !reduced) push(imp);
    },
    speak(text) {
      const t0 = now() + 0.05;
      const out: [number, number][] = [];
      let t = t0;
      for (const ch of [...text]) {
        if (/[，。！？!?,.、；;：:…~～\n]/.test(ch)) {
          out.push([t, 0]);
          t += /[，,、]/.test(ch) ? 0.18 : 0.32;
        } else if (/\s/.test(ch)) {
          t += 0.05;
        } else {
          // 一个字一个开合：张开到 0.45～0.95，字尾稍微合上
          const d = 0.12 + Math.random() * 0.05;
          out.push([t, 0.45 + Math.random() * 0.5], [t + d * 0.6, 0.15 + Math.random() * 0.15]);
          t += d;
        }
        if (t - t0 > 12) break;
      }
      out.push([t, 0]);
      script = out;
      speakingUntil = t;
    },
    touch(side, head) {
      if (reduced) return;
      const s = clamp(side, -1, 1);
      push(head
        ? { attack: 0.15, decay: 0.6, peak: { angleY: -6, angleZ: s * 9, angleX: -s * 3, squint: 0.6 } }
        : { attack: 0.1, decay: 0.35, peak: { angleY: 5, bodyX: -s * 4, bodyY: -3 } });
      // 点身体时偶尔做个动作；正在做别的动作就不打断
      const g = info.tapGroup;
      const n = g ? mm.definitions[g]?.length ?? 0 : 0;
      if (!head && g && n && !playing() && Math.random() < 0.6) play(g, Math.floor(Math.random() * n), 2);
    },
    think(on) {
      thinking = on;
      nextSaccade = 0;
      if (on && !reduced) push({ attack: 0.4, decay: 2.5, peak: { angleZ: -7, angleX: 4 } });
    },
    destroy() {
      window.removeEventListener('pointermove', onPointer);
      try {
        im.off('beforeModelUpdate', frame);
      } catch {
        /* 模型已经销毁 */
      }
    },
  };
}
