/**
 * 显示一个 Live2D 模型。父组件通过 ref 让它做表情、动作、说话（嘴巴跟着动）。
 *
 * - 帧率限制在 30，页面切到后台、滑出屏幕时暂停
 * - 「减少动态效果」时只做表情，不自动播放待机动作
 */
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { loadLive2D, modelSettings } from './runtime';
import { FRAMINGS, MODELS, type Emotion, type Framing, type FramingName, type ModelInfo } from './catalog';
import './live2d.css';

export interface Live2DHandle {
  /** 做一个表情（有对应动作的同时播动作） */
  emote(e: Emotion): void;
  /** 张嘴说话 ms 毫秒 */
  talk(ms: number): void;
  /** 随机播一个点身体的动作 */
  poke(): void;
}

type Model = import('untitled-pixi-live2d-engine/cubism').Live2DModel;

const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export const Live2DStage = forwardRef<Live2DHandle, {
  model: string;
  framing?: FramingName;
  /** 直接指定取景（盖过 framing） */
  frame?: Framing;
  className?: string;
  /** 点到了模型：区域名（Head / Body，没有命中区就是 Body） */
  onHit?: (area: string) => void;
  onError?: (msg: string) => void;
}>(function Live2DStage({ model: id, framing = 'stage', frame, className, onHit, onError }, ref) {
  const box = useRef<HTMLDivElement>(null);
  const modelRef = useRef<Model | null>(null);
  const talkUntil = useRef(0);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const hitRef = useRef(onHit);
  hitRef.current = onHit;
  const errRef = useRef(onError);
  errRef.current = onError;
  const frameRef = useRef(frame);
  frameRef.current = frame;
  const info = MODELS[id];

  useImperativeHandle(ref, () => ({
    emote(e) {
      const m = modelRef.current;
      if (!m || !info) return;
      const act = info.emotions[e] ?? info.emotions.calm;
      // 注意 expression() 不带参数是随机表情，没有就不调
      if (act?.exp) void m.expression(act.exp);
      if (act?.motion && !reduced()) void m.motion(act.motion[0], act.motion[1], 2);
    },
    talk(ms) {
      talkUntil.current = Math.max(talkUntil.current, performance.now() + ms);
    },
    poke() {
      const m = modelRef.current;
      if (!m || !info || reduced()) return;
      const g = info.tapGroup;
      const n = g ? (m.internalModel.motionManager.definitions[g]?.length ?? 0) : 0;
      if (g && n) void m.motion(g, Math.floor(Math.random() * n), 2);
    },
  }), [info]);

  useEffect(() => {
    const el = box.current;
    if (!el || !info) return;
    let dead = false;
    let app: import('pixi.js').Application | null = null;
    let ro: ResizeObserver | null = null;
    let io: IntersectionObserver | null = null;
    const onVis = () => {
      if (!app) return;
      if (document.hidden) app.ticker.stop();
      else app.ticker.start();
    };
    setState('loading');
    (async () => {
      const { PIXI, L2D } = await loadLive2D();
      if (dead) return;
      const a = new PIXI.Application();
      await a.init({
        backgroundAlpha: 0,
        antialias: true,
        autoDensity: true,
        resolution: Math.min(window.devicePixelRatio || 1, 2),
        preference: 'webgl',
        width: el.clientWidth || 300,
        height: el.clientHeight || 300,
      });
      if (dead) {
        a.destroy(true);
        return;
      }
      app = a;
      a.ticker.maxFPS = 30;
      a.canvas.className = 'l2d-canvas';
      el.appendChild(a.canvas);
      const settings = await modelSettings(id);
      if (dead) return;
      const m = await L2D.Live2DModel.from(settings, { autoFocus: true, autoHitTest: false, checkMocConsistency: true, ticker: a.ticker });
      if (dead) {
        // 清理时 app 已经销毁，模型从已销毁的 ticker 上摘自己会抛错
        quietly(() => m.destroy());
        return;
      }
      modelRef.current = m;
      a.stage.addChild(m);
      const fit = () => {
        if (!app) return;
        const w = el.clientWidth;
        const h = el.clientHeight;
        if (!w || !h) return;
        app.renderer.resize(w, h);
        place(m, w, h, info, frameRef.current ?? info.framing?.[framing] ?? FRAMINGS[framing][info.chibi ? 1 : 0]);
      };
      fit();
      ro = new ResizeObserver(fit);
      ro.observe(el);
      // 嘴巴：说话期间每帧给一个起伏的开口值（盖过动作里的值）
      const mouth = info.mouth;
      const core = m.internalModel.coreModel as unknown as { setParameterValueById(id: string, v: number): void };
      m.internalModel.on('beforeModelUpdate', () => {
        const t = performance.now();
        if (!mouth || t > talkUntil.current) return;
        const v = 0.15 + 0.85 * Math.abs(Math.sin(t / 95) * Math.sin(t / 233 + 1));
        core.setParameterValueById(mouth, v);
      });
      if (reduced()) m.internalModel.motionManager.stopAllMotions();
      // 点模型
      a.stage.eventMode = 'static';
      a.stage.hitArea = a.screen;
      a.stage.on('pointertap', (ev) => {
        const p = ev.global;
        const b = m.getBounds();
        if (p.x < b.x || p.x > b.x + b.width || p.y < b.y || p.y > b.y + b.height) return;
        const areas = m.hitTest(p.x, p.y);
        hitRef.current?.(areas.find((x) => /head/i.test(x)) ? 'Head' : 'Body');
      });
      io = new IntersectionObserver(([e]) => {
        if (!app) return;
        if (e.isIntersecting && !document.hidden) app.ticker.start();
        else app.ticker.stop();
      });
      io.observe(el);
      document.addEventListener('visibilitychange', onVis);
      setState('ready');
    })().catch((e) => {
      if (dead) return;
      console.error('[live2d]', e);
      setState('error');
      errRef.current?.(e instanceof Error ? e.message : '形象加载失败');
    });
    return () => {
      dead = true;
      ro?.disconnect();
      io?.disconnect();
      document.removeEventListener('visibilitychange', onVis);
      // 先销毁模型（它要从 app 的 ticker 上摘掉自己），再销毁 app。
      // 顺序反了 ticker 已经清空，会抛错；清理阶段抛错会让整个页面白屏，所以都兜住。
      const m = modelRef.current;
      modelRef.current = null;
      if (m) {
        quietly(() => m.parent?.removeChild(m));
        quietly(() => m.destroy());
      }
      if (app) {
        const a = app;
        app = null;
        quietly(() => a.destroy(true, { children: true }));
      }
    };
  }, [id, framing, info]);

  return (
    <div ref={box} className={`l2d-stage ${state} ${className ?? ''}`}>
      {state === 'loading' && <div className="l2d-loading" aria-label="形象加载中" />}
      {state === 'error' && <div className="l2d-error">形象加载失败</div>}
    </div>
  );
});

function quietly(f: () => unknown) {
  try {
    f();
  } catch (e) {
    console.warn('[live2d] cleanup', e);
  }
}

/** 按取景放模型：角色的 from～to 段落在容器的 top～bottom 之间，水平居中 */
function place(m: Model, w: number, h: number, info: ModelInfo, f: Framing) {
  m.scale.set(1);
  const mw = m.internalModel.width;
  const mh = m.internalModel.height;
  const [b0, b1] = info.box;
  const ch = (b1 - b0) * mh;
  let s = ((f.bottom - f.top) * h) / ((f.to - f.from) * ch);
  // 横屏太矮时别让模型宽过容器太多
  s = Math.min(s, (w * 2.2) / mw);
  m.scale.set(s);
  m.x = w / 2 - mw * s * (info.cx ?? 0.5);
  m.y = f.top * h - (b0 * mh + f.from * ch) * s;
}
