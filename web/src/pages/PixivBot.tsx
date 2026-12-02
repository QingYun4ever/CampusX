import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Download, ExternalLink, Layers, Send, X } from 'lucide-react';
import { Field, Spinner, Switch, Tabs, toast } from '../components/ui';
import { api, siteMediaUrl, thumb, type Bot, type PixivConfig, type PixivItem, type PixivPanel } from '../lib/api';
import { timeAgo } from '../lib/format';

type Status = PixivItem['status'];

/** Pixiv 日榜机器人：设置 + 待审的图 */
export function PixivSection({ bot }: { bot: Bot }) {
  const qc = useQueryClient();
  const [status, setStatus] = useState<Status>('pending');
  const key = ['bots', bot.id, 'pixiv', status];
  const q = useQuery({ queryKey: key, queryFn: () => api<PixivPanel>(`/bots/${bot.id}/pixiv?status=${status}`) });
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [text, setText] = useState('');
  useEffect(() => setPicked(new Set()), [status]);

  const apply = (p: PixivPanel) => {
    qc.setQueryData(['bots', bot.id, 'pixiv', 'pending'], p);
    void qc.invalidateQueries({ queryKey: ['bots', bot.id, 'pixiv'] });
    setPicked(new Set());
  };
  const act = async <T,>(name: string, fn: () => Promise<T>) => {
    setBusy(name);
    try {
      return await fn();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };
  const fetchNow = () =>
    act('fetch', async () => {
      const r = await api<{ added: number; panel: PixivPanel }>(`/bots/${bot.id}/pixiv/fetch`, { body: {} });
      apply(r.panel);
      setStatus('pending');
      toast(r.added ? `取到 ${r.added} 张新图` : '没有新图（榜上的都取过了）');
    });
  const reject = () =>
    act('reject', async () => {
      apply(await api<PixivPanel>(`/bots/${bot.id}/pixiv/reject`, { body: { ids: [...picked] } }));
      toast('已丢掉');
    });
  const post = (mode: 'each' | 'one') =>
    act(mode, async () => {
      if (mode === 'each' && picked.size > 1 && !confirm(`发 ${picked.size} 条帖子？`)) return;
      const r = await api<{ posts: number[]; board: string; panel: PixivPanel }>(`/bots/${bot.id}/pixiv/post`, { body: { ids: [...picked], mode, text } });
      apply(r.panel);
      setText('');
      toast(`已发 ${r.posts.length} 条帖子`);
    });

  if (q.isPending) return <section className="bot-section"><Spinner /></section>;
  if (q.isError) return <section className="bot-section"><p className="bot-err">{(q.error as Error).message}</p></section>;
  const p = q.data;
  const board = p.boards.find((x) => x.slug === p.config.boardSlug);
  const toggle = (id: number) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };
  const n = (s: Status) => p.counts[s] ?? 0;

  return (
    <>
      <section className="bot-section">
        <h2>Pixiv 日榜</h2>
        <div className="pixiv-state small">
          <div>
            发到：{board ? <Link to={`/b/${board.slug}`}>{board.name}</Link> : <span className="bot-err">还没选吧</span>}
            {' · '}
            {p.config.auto ? `每天 ${p.config.time} 自动取 ${p.config.count} 张` : '只手动取'}
          </div>
          <div className="muted">
            {p.state.running
              ? '正在取…'
              : p.state.lastRunAt
                ? `上次 ${timeAgo(p.state.lastRunAt)}，新增 ${p.state.lastAdded} 张`
                : '还没取过'}
          </div>
          {p.state.lastError && <div className="bot-err">出错：{p.state.lastError}</div>}
        </div>
        <div className="bot-row-actions">
          <button className="btn btn-primary sm" disabled={busy !== null || p.state.running} onClick={() => void fetchNow()}>
            <Download size={15} />{busy === 'fetch' ? '正在取，大概要一分钟…' : '现在取一次'}
          </button>
        </div>
        <PixivSettings bot={bot} panel={p} onSaved={apply} />
      </section>

      <section className="bot-section">
        <Tabs
          value={status}
          onChange={setStatus}
          items={[
            ['pending', `待审 ${n('pending')}`],
            ['posted', `已发 ${n('posted')}`],
            ['rejected', `不要 ${n('rejected')}`],
            ['expired', `过期 ${n('expired')}`],
          ]}
        />
        {status === 'pending' && p.items.length > 0 && (
          <p className="muted small">
            点图选中，可以多选。「一张一帖」每张发一条帖子；「合成一帖」把选中的放进同一条。没人管的图 {p.config.keepDays} 天后过期。
          </p>
        )}
        {!p.items.length ? (
          <p className="faint small pixiv-empty">{status === 'pending' ? '没有待审的图。' : '这里是空的。'}</p>
        ) : (
          <div className="pixiv-grid">
            {p.items.map((it) => (
              <PixivCard key={it.id} it={it} picked={picked.has(it.id)} onToggle={status === 'pending' ? () => toggle(it.id) : undefined} />
            ))}
          </div>
        )}
        {status === 'pending' && picked.size > 0 && (
          <div className="pixiv-bar">
            <div className="pixiv-bar-top">
              <b>已选 {picked.size} 张</b>
              <button className="btn-text" onClick={() => setPicked(new Set())}>取消选择</button>
              <button className="btn-text" onClick={() => setPicked(new Set(p.items.map((x) => x.id)))}>全选</button>
            </div>
            {picked.size > 1 && (
              <Field label="合成一帖时的开头（选填）" value={text} onChange={setText} maxLength={1000} placeholder="今天的 Pixiv 精选" />
            )}
            <div className="bot-row-actions">
              <button className="btn btn-primary sm" disabled={busy !== null || !board} onClick={() => void post('each')}>
                <Send size={15} />{picked.size > 1 ? '一张一帖' : '发出去'}
              </button>
              {picked.size > 1 && (
                <button className="btn btn-outline sm" disabled={busy !== null || !board} onClick={() => void post('one')}>
                  <Layers size={15} />合成一帖
                </button>
              )}
              <button className="btn btn-outline sm danger" disabled={busy !== null} onClick={() => void reject()}>
                <X size={15} />不要
              </button>
            </div>
          </div>
        )}
      </section>
    </>
  );
}

function PixivCard({ it, picked, onToggle }: { it: PixivItem; picked: boolean; onToggle?: () => void }) {
  const full = siteMediaUrl(it.image);
  return (
    <div className={`pixiv-card ${picked ? 'picked' : ''}`}>
      <button className="pixiv-img" onClick={onToggle} disabled={!onToggle} aria-pressed={picked} aria-label={`第 ${it.rank} 名 ${it.title}`}>
        <img src={siteMediaUrl(thumb(it.image))} alt="" loading="lazy" style={{ aspectRatio: it.width && it.height ? `${it.width} / ${it.height}` : undefined }} />
        <span className="pixiv-rank">#{it.rank}</span>
        {it.pages > 1 && <span className="pixiv-pages">共 {it.pages} 张</span>}
        {onToggle && <span className="pixiv-check">{picked && <Check size={16} strokeWidth={3} />}</span>}
      </button>
      <div className="pixiv-meta">
        <div className="ellipsis" title={it.title}><b>{it.title}</b></div>
        <div className="muted small ellipsis">{it.author}</div>
        <div className="pixiv-links small">
          {full && <a href={full} target="_blank" rel="noreferrer">原图</a>}
          <a href={`https://www.pixiv.net/artworks/${it.illustId}`} target="_blank" rel="noreferrer">Pixiv<ExternalLink size={11} /></a>
          {it.postId && <Link to={`/post/${it.postId}`}>帖子</Link>}
        </div>
      </div>
    </div>
  );
}

function PixivSettings({ bot, panel, onSaved }: { bot: Bot; panel: PixivPanel; onSaved: (p: PixivPanel) => void }) {
  const [f, setF] = useState<PixivConfig>(panel.config);
  const [busy, setBusy] = useState(false);
  useEffect(() => setF(panel.config), [panel.config]);
  const set = <K extends keyof PixivConfig>(k: K, v: PixivConfig[K]) => setF({ ...f, [k]: v });
  const changed = JSON.stringify(f) !== JSON.stringify(panel.config);
  const save = async () => {
    setBusy(true);
    try {
      onSaved(await api<PixivPanel>(`/bots/${bot.id}/pixiv/config`, { method: 'PUT', body: f }));
      toast('已保存');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="pixiv-settings" open={!panel.config.boardSlug}>
      <summary>设置</summary>
      <div className="bot-form">
        <label className="bot-select">
          <span className="muted small">发到哪个吧（保存时会自动把机器人拉进去）</span>
          <select value={f.boardSlug} onChange={(e) => set('boardSlug', e.target.value)}>
            <option value="">（选一个吧）</option>
            {panel.boards.map((x) => <option key={x.slug} value={x.slug}>{x.name}</option>)}
          </select>
        </label>
        <div className="pixiv-row">
          <label className="bot-select">
            <span className="muted small">榜单</span>
            <select value={f.mode} onChange={(e) => set('mode', e.target.value)}>
              {panel.modes.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </select>
          </label>
          <label className="bot-select">
            <span className="muted small">每次取几张新图</span>
            <input type="number" min={1} max={50} value={f.count} onChange={(e) => set('count', Math.max(1, Math.min(50, Number(e.target.value) || 1)))} />
          </label>
        </div>
        <label className="bot-toggle">
          <span className="grow">每天自动取<div className="muted small">北京时间，Pixiv 日榜大约 11 点更新</div></span>
          {f.auto && <input type="time" className="pixiv-time" value={f.time} onChange={(e) => set('time', e.target.value)} />}
          <Switch on={f.auto} onChange={(v) => set('auto', v)} label="每天自动取" />
        </label>
        <label className="bot-select">
          <span className="muted small">尺度（sanity_level 超过的跳过；R-18 一律不要）</span>
          <select value={f.maxSanity} onChange={(e) => set('maxSanity', Number(e.target.value))}>
            <option value={2}>只要全年龄</option>
            <option value={4}>允许轻微擦边（推荐）</option>
            <option value={6}>都要</option>
          </select>
        </label>
        <label className="bot-toggle">
          <span className="grow">也要漫画</span>
          <Switch on={f.includeManga} onChange={(v) => set('includeManga', v)} label="也要漫画" />
        </label>
        <label className="bot-toggle">
          <span className="grow">跳过 AI 生成的作品</span>
          <Switch on={f.skipAi} onChange={(v) => set('skipAi', v)} label="跳过 AI 作品" />
        </label>
        <Field
          label="一张一帖时的文字"
          multiline
          value={f.caption}
          onChange={(v) => set('caption', v)}
          maxLength={500}
          hint="可以用 {mode} {rank} {title} {author} {url} {tags}"
        />
        <details className="pixiv-adv">
          <summary className="muted small">网络和存储</summary>
          <div className="bot-form">
            <Field label="榜单接口" value={f.rankUrl} onChange={(v) => set('rankUrl', v)} maxLength={300} hint="{mode} 和 {page} 会被替换。默认用 HibiAPI，服务器连不上 pixiv.net 也能用" />
            <Field label="图片镜像域名" value={f.imageHost} onChange={(v) => set('imageHost', v.trim())} maxLength={100} hint="替换 i.pximg.net，默认 i.pixiv.re；留空直连" />
            <div className="pixiv-row">
              <label className="bot-select">
                <span className="muted small">图片大小</span>
                <select value={f.quality} onChange={(e) => set('quality', e.target.value as PixivConfig['quality'])}>
                  <option value="regular">大图（长边 1200）</option>
                  <option value="small">中图（省流量）</option>
                </select>
              </label>
              <label className="bot-select">
                <span className="muted small">待审保留几天</span>
                <input type="number" min={1} max={14} value={f.keepDays} onChange={(e) => set('keepDays', Math.max(1, Math.min(14, Number(e.target.value) || 1)))} />
              </label>
            </div>
          </div>
        </details>
        <button className="btn btn-primary" disabled={busy || !changed} onClick={() => void save()}>保存设置</button>
      </div>
    </details>
  );
}
