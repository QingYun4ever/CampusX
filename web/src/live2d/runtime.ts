/**
 * Live2D 运行时：Cubism Core（Live2D 官方，专有许可，见 LICENSE.md）+ PixiJS v8 + untitled-pixi-live2d-engine。
 * 都很大，只在打开伙伴页面时才加载。
 *
 * 模型文件随前端一起打包（构建后在 /assets/ 下、带哈希），所以 model3.json 里的相对路径要换成打包后的地址。
 */
import coreUrl from './live2dcubismcore.min.js?url';

const FILES = import.meta.glob('./models/**/*', { query: '?url', import: 'default', eager: true }) as Record<string, string>;

let corePromise: Promise<void> | null = null;
function loadCore() {
  if ((window as unknown as { Live2DCubismCore?: unknown }).Live2DCubismCore) return Promise.resolve();
  return (corePromise ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = coreUrl;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      corePromise = null;
      s.remove();
      reject(new Error('Live2D 运行库加载失败'));
    };
    document.head.appendChild(s);
  }));
}

let libPromise: Promise<{ PIXI: typeof import('pixi.js'); L2D: typeof import('untitled-pixi-live2d-engine/cubism') }> | null = null;
/** 先装好 Core，再加载引擎（引擎初始化时要用到全局的 Live2DCubismCore） */
export function loadLive2D() {
  return (libPromise ??= loadCore()
    .then(() => Promise.all([import('pixi.js'), import('untitled-pixi-live2d-engine/cubism')]))
    .then(([PIXI, L2D]) => {
      PIXI.extensions.add(L2D.Live2DPlugin);
      return { PIXI, L2D };
    })
    .catch((e) => {
      libPromise = null;
      throw e;
    }));
}

type Ref = { File: string } & Record<string, unknown>;
interface Model3 {
  FileReferences: {
    Moc: string;
    Textures: string[];
    Physics?: string;
    Pose?: string;
    Expressions?: ({ Name: string } & Ref)[];
    Motions?: Record<string, Ref[]>;
  };
  [k: string]: unknown;
}

const settingsCache = new Map<string, Promise<Model3 & { url: string }>>();
/** 读 model3.json，把里面的文件换成打包后的地址 */
export function modelSettings(id: string) {
  let p = settingsCache.get(id);
  if (!p) {
    const base = `./models/${id}/`;
    const urlOf = (f: string) => {
      const u = FILES[base + f];
      if (!u) throw new Error(`模型缺文件：${id}/${f}`);
      return u;
    };
    const jsonUrl = urlOf('model.model3.json');
    p = fetch(jsonUrl)
      .then((r) => {
        if (!r.ok) throw new Error(`模型加载失败（${r.status}）`);
        return r.json() as Promise<Model3>;
      })
      .then((m) => {
        const r = m.FileReferences;
        r.Moc = urlOf(r.Moc);
        r.Textures = r.Textures.map(urlOf);
        if (r.Physics) r.Physics = urlOf(r.Physics);
        if (r.Pose) r.Pose = urlOf(r.Pose);
        for (const e of r.Expressions ?? []) e.File = urlOf(e.File);
        for (const list of Object.values(r.Motions ?? {})) for (const mo of list) mo.File = urlOf(mo.File);
        // 小文件会被内联成 data: 地址，不能当基准；文件都已经是完整地址，基准随便给一个页面地址
        return { ...m, url: new URL(import.meta.env.BASE_URL, location.href).href };
      });
    p.catch(() => settingsCache.delete(id));
    settingsCache.set(id, p);
  }
  return p;
}

export const hasModel = (id: string) => !!FILES[`./models/${id}/model.model3.json`];
