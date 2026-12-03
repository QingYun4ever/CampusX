/**
 * 聊天里的大号动态表情（像 Telegram 那样）：一条消息只有 1～3 个 emoji 时放大显示，
 * 有动画的（Noto Emoji Animation，CC BY 4.0，见 anim-emoji/LICENSE.md）出现时播两遍，点一下再播；
 * 没有动画的用原生字形，配一个弹出来的小动作。
 *
 * 动画文件随前端一起打包（App 里在本地，不走网络），播放器 lottie_light 按需加载。
 */
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { AnimationItem } from 'lottie-web';
import './AnimatedEmoji.css';

const FILES = import.meta.glob('../anim-emoji/*.json', { query: '?url', import: 'default', eager: true }) as Record<string, string>;
const URLS = new Map(Object.entries(FILES).map(([path, url]) => [path.slice(path.lastIndexOf('/') + 1, -5), url]));

/** 文件名：码点小写十六进制，去掉 FE0F，用下划线连 */
const keyOf = (e: string) =>
  [...e]
    .map((c) => c.codePointAt(0)!.toString(16))
    .filter((h) => h !== 'fe0f')
    .join('_');
export const hasAnimation = (e: string) => URLS.has(keyOf(e));

const segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter('zh', { granularity: 'grapheme' }) : null;
const PICTO = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator})/u;

/** 只有 1～3 个 emoji（中间可以有空格）时返回它们，否则 null */
export function jumboEmoji(text: string | null | undefined): string[] | null {
  const t = text?.trim();
  if (!t || t.length > 40 || !segmenter || !/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(t)) return null;
  const out: string[] = [];
  for (const { segment } of segmenter.segment(t)) {
    if (/^\s+$/.test(segment)) continue;
    if (!PICTO.test(segment) || out.length >= 3) return null;
    out.push(segment);
  }
  return out.length ? out : null;
}

let player: Promise<typeof import('lottie-web').default> | null = null;
const loadPlayer = () => (player ??= import('lottie-web/build/player/lottie_light').then((m) => m.default as typeof import('lottie-web').default));
const data = new Map<string, Promise<string>>();
const loadData = (url: string) => {
  let p = data.get(url);
  if (!p) {
    p = fetch(url).then((r) => {
      if (!r.ok) throw new Error(String(r.status));
      return r.text();
    });
    p.catch(() => data.delete(url));
    data.set(url, p);
  }
  return p;
};

const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

function LottieEmoji({ emoji, size }: { emoji: string; size: number }) {
  const box = useRef<HTMLSpanElement>(null);
  const anim = useRef<AnimationItem | null>(null);
  const [ready, setReady] = useState(false);
  const url = URLS.get(keyOf(emoji))!;

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let dead = false;
    let plays = 0;
    let visible = false;
    const start = async () => {
      if (anim.current || dead) return;
      try {
        const [lottie, json] = await Promise.all([loadPlayer(), loadData(url)]);
        if (dead || anim.current) return;
        const a = lottie.loadAnimation({
          container: el,
          renderer: 'svg',
          loop: false,
          autoplay: false,
          // 播放器会改动传进去的数据，每个实例各解析一份
          animationData: JSON.parse(json),
          rendererSettings: { preserveAspectRatio: 'xMidYMid meet', progressiveLoad: true },
        });
        anim.current = a;
        a.addEventListener('DOMLoaded', () => {
          if (dead) return;
          setReady(true);
          if (reduced()) a.goToAndStop(0, true);
          else if (visible) a.play();
        });
        // 出现时播两遍，然后停在第一帧
        a.addEventListener('complete', () => {
          plays++;
          if (plays < 2 && visible) a.goToAndPlay(0, true);
          else a.goToAndStop(0, true);
        });
      } catch {
        /* 加载不到就一直显示原生字形 */
      }
    };
    const io = new IntersectionObserver(
      ([entry]) => {
        visible = entry.isIntersecting;
        if (visible) void start();
        else anim.current?.pause();
      },
      { rootMargin: '120px' },
    );
    io.observe(el);
    return () => {
      dead = true;
      io.disconnect();
      anim.current?.destroy();
      anim.current = null;
    };
  }, [url]);

  const replay = () => {
    const a = anim.current;
    if (!a) return;
    a.goToAndPlay(0, true);
  };

  return (
    <span
      className={`anim-emoji ${ready ? 'ready' : ''}`}
      style={{ '--s': `${size}px` } as CSSProperties}
      role="img"
      aria-label={emoji}
      onClick={(e) => {
        if (!anim.current) return;
        e.stopPropagation();
        replay();
      }}
      onMouseEnter={() => anim.current?.isPaused && replay()}
    >
      <span ref={box} className="anim-emoji-canvas" aria-hidden />
      {!ready && <span className="anim-emoji-glyph">{emoji}</span>}
    </span>
  );
}

/** 没有动画的 emoji：原生字形，弹出来，点一下跳一下 */
function GlyphEmoji({ emoji, size }: { emoji: string; size: number }) {
  const [n, setN] = useState(0);
  return (
    <span
      key={n}
      className={`anim-emoji glyph ${n ? 'again' : ''}`}
      style={{ '--s': `${size}px` } as CSSProperties}
      role="img"
      aria-label={emoji}
      onClick={(e) => {
        e.stopPropagation();
        setN((x) => x + 1);
      }}
    >
      <span className="anim-emoji-glyph">{emoji}</span>
    </span>
  );
}

export function JumboEmoji({ list }: { list: string[] }) {
  const size = list.length === 1 ? 112 : list.length === 2 ? 84 : 68;
  return (
    <span className="jumbo-emoji" data-n={list.length}>
      {list.map((e, i) => (hasAnimation(e) ? <LottieEmoji key={i} emoji={e} size={size} /> : <GlyphEmoji key={i} emoji={e} size={size} />))}
    </span>
  );
}

/** 单个 emoji：有动画的用动画，没有的用原生字形（小屋家具用） */
export function Emoji({ emoji, size }: { emoji: string; size: number }) {
  return hasAnimation(emoji) ? <LottieEmoji emoji={emoji} size={size} /> : <GlyphEmoji emoji={emoji} size={size} />;
}
