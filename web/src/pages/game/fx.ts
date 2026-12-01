/**
 * 牌桌特效：
 * - 音效：用 Web Audio 现场合成（没有音频文件），默认开，可以关；
 * - 晶片礼花：赢了的时候在 canvas 上撒一把四色碎晶；
 * - 震动：轮到自己时手机轻震一下。
 * 系统开了「减少动态效果」时，礼花和震动都不做。
 */

const SOUND_KEY = 'game-sound';

export const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export function soundOn() {
  try {
    return localStorage.getItem(SOUND_KEY) !== '0';
  } catch {
    return true;
  }
}
export function setSoundOn(on: boolean) {
  try {
    localStorage.setItem(SOUND_KEY, on ? '1' : '0');
  } catch {
    /* 存不了就算了 */
  }
}

let ctx: AudioContext | null = null;
function audio() {
  if (!soundOn()) return null;
  try {
    ctx ??= new AudioContext();
    if (ctx.state === 'suspended') void ctx.resume();
    return ctx;
  } catch {
    return null;
  }
}

function tone(freq: number, dur: number, { type = 'triangle' as OscillatorType, gain = 0.07, at = 0, slide = 0 } = {}) {
  const a = audio();
  if (!a) return;
  const t = a.currentTime + at;
  const o = a.createOscillator();
  const g = a.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  if (slide) o.frequency.exponentialRampToValueAtTime(slide, t + dur);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(a.destination);
  o.start(t);
  o.stop(t + dur + 0.02);
}

function swish(dur: number, { gain = 0.05, at = 0, from = 600, to = 3200 } = {}) {
  const a = audio();
  if (!a) return;
  const t = a.currentTime + at;
  const buffer = a.createBuffer(1, Math.ceil(a.sampleRate * dur), a.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  const src = a.createBufferSource();
  src.buffer = buffer;
  const f = a.createBiquadFilter();
  f.type = 'bandpass';
  f.Q.value = 1.2;
  f.frequency.setValueAtTime(from, t);
  f.frequency.exponentialRampToValueAtTime(to, t + dur);
  const g = a.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + dur * 0.3);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(f).connect(g).connect(a.destination);
  src.start(t);
}

export const sfx = {
  play: () => {
    swish(0.09, { gain: 0.04, from: 2400, to: 900 });
    tone(880, 0.09, { type: 'sine', gain: 0.05, at: 0.05 });
  },
  wild: () => {
    [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.18, { type: 'sine', gain: 0.045, at: i * 0.05 }));
  },
  draw: () => swish(0.14, { gain: 0.05, from: 700, to: 2600 }),
  penalty: () => {
    tone(196, 0.22, { type: 'sawtooth', gain: 0.035, slide: 98 });
    tone(147, 0.25, { type: 'triangle', gain: 0.06, at: 0.05, slide: 80 });
  },
  skip: () => tone(392, 0.16, { type: 'square', gain: 0.025, slide: 196 }),
  reverse: () => {
    tone(330, 0.1, { type: 'triangle', gain: 0.05, slide: 660 });
    tone(660, 0.1, { type: 'triangle', gain: 0.05, at: 0.1, slide: 330 });
  },
  yell: () => {
    tone(988, 0.08, { type: 'square', gain: 0.03 });
    tone(1319, 0.14, { type: 'square', gain: 0.03, at: 0.08 });
  },
  turn: () => {
    tone(659, 0.12, { type: 'sine', gain: 0.06 });
    tone(988, 0.2, { type: 'sine', gain: 0.06, at: 0.11 });
  },
  tick: () => tone(1200, 0.03, { type: 'square', gain: 0.015 }),
  deal: () => {
    for (let i = 0; i < 6; i++) swish(0.06, { gain: 0.03, at: i * 0.07, from: 1200, to: 3600 });
  },
  win: () => {
    [523, 659, 784, 1047, 1319].forEach((f, i) => tone(f, 0.32, { type: 'triangle', gain: 0.05, at: i * 0.09 }));
    tone(1568, 0.6, { type: 'sine', gain: 0.04, at: 0.45 });
  },
  lose: () => {
    [392, 349, 311].forEach((f, i) => tone(f, 0.28, { type: 'triangle', gain: 0.05, at: i * 0.16 }));
  },
};

export function buzz(ms = 30) {
  if (reducedMotion()) return;
  try {
    navigator.vibrate?.(ms);
  } catch {
    /* 不支持就算了 */
  }
}

/** 晶片礼花：从 (x, y) 往上喷一把，落下去消失。返回清理函数 */
export function shardBurst(x: number, y: number, colors: string[], count = 90) {
  if (reducedMotion()) return () => {};
  const canvas = document.createElement('canvas');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = innerWidth * dpr;
  canvas.height = innerHeight * dpr;
  canvas.className = 'fx-canvas';
  document.body.appendChild(canvas);
  const c = canvas.getContext('2d')!;
  c.scale(dpr, dpr);
  const parts = Array.from({ length: count }, () => {
    const angle = -Math.PI / 2 + (Math.random() - 0.5) * 2.2;
    const speed = 6 + Math.random() * 9;
    return {
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      r: Math.random() * Math.PI,
      vr: (Math.random() - 0.5) * 0.4,
      s: 5 + Math.random() * 7,
      color: colors[Math.floor(Math.random() * colors.length)],
      flat: Math.random(),
    };
  });
  let frame = 0;
  let raf = 0;
  const draw = () => {
    frame++;
    c.clearRect(0, 0, innerWidth, innerHeight);
    for (const p of parts) {
      p.vy += 0.32;
      p.vx *= 0.99;
      p.x += p.vx;
      p.y += p.vy;
      p.r += p.vr;
      const fade = Math.max(0, 1 - Math.max(0, frame - 70) / 60);
      c.save();
      c.globalAlpha = fade;
      c.translate(p.x, p.y);
      c.rotate(p.r);
      // 翻转的晶片：宽度随时间变化
      c.scale(Math.abs(Math.cos(frame * 0.12 + p.flat * 6)) * 0.8 + 0.2, 1);
      c.fillStyle = p.color;
      c.beginPath();
      c.moveTo(0, -p.s);
      c.lineTo(p.s * 0.6, 0);
      c.lineTo(0, p.s);
      c.lineTo(-p.s * 0.6, 0);
      c.closePath();
      c.fill();
      c.fillStyle = 'rgba(255,255,255,0.55)';
      c.beginPath();
      c.moveTo(0, -p.s);
      c.lineTo(p.s * 0.6, 0);
      c.lineTo(0, 0);
      c.closePath();
      c.fill();
      c.restore();
    }
    if (frame < 130) raf = requestAnimationFrame(draw);
    else canvas.remove();
  };
  raf = requestAnimationFrame(draw);
  return () => {
    cancelAnimationFrame(raf);
    canvas.remove();
  };
}
