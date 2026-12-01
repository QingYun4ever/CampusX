/**
 * 浏览数：帖子在屏幕上露出一半以上（长帖占满半个屏幕）就算看过，攒一批每 2.5 秒报给服务器。
 * 服务器按「每人每帖一次」去重（作者自己看也算），这里只是少发重复请求。
 */
import { useEffect, type RefObject } from 'react';
import { api } from './api';

const sent = new Set<number>();
const queue = new Set<number>();
let timer = 0;

function flush() {
  timer = 0;
  if (!queue.size) return;
  const ids = [...queue].slice(0, 50);
  ids.forEach((id) => queue.delete(id));
  api('/posts/views', { body: { ids } }).catch(() => ids.forEach((id) => sent.delete(id)));
  if (queue.size) schedule();
}
function schedule() {
  if (!timer) timer = window.setTimeout(flush, 2500);
}

export function markViewed(id: number) {
  if (sent.has(id)) return;
  sent.add(id);
  queue.add(id);
  schedule();
}

const io =
  typeof IntersectionObserver === 'undefined'
    ? null
    : new IntersectionObserver(
        (entries) => {
          for (const e of entries) {
            if (!e.isIntersecting) continue;
            // 露出一半，或者（比屏幕还高的长帖）占满半个屏幕，都算看过
            const screen = e.rootBounds?.height ?? window.innerHeight;
            if (e.intersectionRatio < 0.5 && e.intersectionRect.height < screen * 0.5) continue;
            markViewed(Number((e.target as HTMLElement).dataset.viewId));
            io!.unobserve(e.target);
          }
        },
        // 长帖露出的比例一直很小，阈值要细一点才能在滚动中收到回调
        { threshold: Array.from({ length: 21 }, (_, i) => i / 20) },
      );

document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flush());

export function useViewTracking(ref: RefObject<HTMLElement | null>, id: number, enabled = true) {
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled || !io || sent.has(id)) return;
    el.dataset.viewId = String(id);
    io.observe(el);
    return () => io.unobserve(el);
  }, [ref, id, enabled]);
}
