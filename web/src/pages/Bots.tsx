import { lazy, Suspense, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, ChevronRight, Code2, Copy, Eye, EyeOff, Images, LogOut, MessageCircle, Plus, RotateCw, Trash2 } from 'lucide-react';
import { Avatar, Empty, Field, Modal, Spinner, toast, TopBar } from '../components/ui';
import { api, uploadImage, type Bot, type BotKind, type BotQuota } from '../lib/api';
import { fullTime, timeAgo } from '../lib/format';
import { PixivSection } from './PixivBot';
import { MODEL_LIST, MODELS, previewOf } from '../live2d/catalog';
import './bots.css';

type Mine = { quota: BotQuota; ai: boolean; bots: Bot[] };

export async function copy(text: string, what = '已复制') {
  try {
    await navigator.clipboard.writeText(text);
    toast(what);
  } catch {
    prompt('复制下面的内容', text);
  }
}

const KINDS: Record<BotKind, { name: string; icon: typeof MessageCircle; text: string }> = {
  chat: { name: '聊天机器人', icon: MessageCircle, text: '写一段提示词，它就按这个人设和同学私聊。不用写代码。' },
  dev: { name: '开发者机器人', icon: Code2, text: '用接口自己写程序控制：命令、按钮、私聊、在吧里发帖。和 Telegram Bot 差不多。' },
  pixiv: { name: 'Pixiv 日榜机器人', icon: Images, text: '每天取 Pixiv 排行榜的图，管理员审过后发到吧里。' },
};

/** 这种机器人现在能不能建；不能时返回原因 */
function blockOf(q: BotQuota, kind: BotKind) {
  if (!q.enabled) return '管理员暂时关闭了创建机器人';
  if (q.readyAt) return `注册满 ${q.minDays} 天后才能创建，${fullTime(q.readyAt)} 以后再来`;
  if (kind === 'pixiv') return !q.pixiv ? '只有管理员能建' : q.pixiv.used >= q.pixiv.max ? '已经建过了' : null;
  const k = q[kind];
  if (k.used < k.max) return null;
  if (kind === 'dev' && !q.pro) return 'Pro 专属';
  if (kind === 'chat' && !q.pro) return `普通账号 1 个，Pro 可以建 ${q.proChat} 个`;
  return `最多 ${k.max} 个`;
}

export function BotsPage() {
  const q = useQuery({ queryKey: ['bots', 'mine'], queryFn: () => api<Mine>('/bots/mine') });
  const [creating, setCreating] = useState<BotKind | null>(null);
  const nav = useNavigate();
  const quota = q.data?.quota;
  const kinds: BotKind[] = quota?.pixiv ? ['chat', 'dev', 'pixiv'] : ['chat', 'dev'];
  return (
    <>
      <TopBar back title="我的机器人" />
      {q.isPending ? (
        <Spinner />
      ) : q.isError ? (
        <Empty title="加载失败">{(q.error as Error).message}</Empty>
      ) : (
        <div className="bots-page">
          <p className="muted bots-intro">机器人是一个特殊账号，同学可以私聊它。选一种来建：</p>
          <div className="bot-kinds">
            {kinds.map((k) => {
              const { name, icon: Icon, text } = KINDS[k];
              const block = blockOf(quota!, k);
              const count = k === 'pixiv' ? quota!.pixiv! : quota![k];
              const upsell = block && !quota!.pro && k !== 'pixiv' && quota!.enabled && !quota!.readyAt;
              return (
                <div className="bot-kind" key={k}>
                  <span className={`bot-kind-ico ${k}`}><Icon size={20} /></span>
                  <div className="grow">
                    <div className="bot-kind-name">
                      <b>{name}</b>
                      <span className="tag">{count.max ? `${count.used} / ${count.max}` : 'Pro 专属'}</span>
                    </div>
                    <div className="muted small">{text}</div>
                    {k === 'chat' && <div className="faint small">每天能回 {quota!.chatDaily} 句{!quota!.pro && `（Pro ${quota!.chatDailyPro} 句）`}</div>}
                  </div>
                  {!block ? (
                    <button className="btn btn-primary sm" onClick={() => setCreating(k)}><Plus size={15} />建</button>
                  ) : upsell ? (
                    <Link className="btn btn-outline sm" to="/pro">开通 Pro</Link>
                  ) : (
                    <span className="faint small bot-kind-block">{block}</span>
                  )}
                </div>
              );
            })}
          </div>

          {q.data.bots.length > 0 && (
            <>
              <h3 className="bots-h">我建的</h3>
              <div className="bot-list">
                {q.data.bots.map((b) => (
                  <Link key={b.id} to={`/bots/${b.id}`} className="bot-item">
                    <Avatar src={b.avatar} name={b.displayName} size={44} />
                    <div className="grow" style={{ minWidth: 0 }}>
                      <div className="ellipsis">
                        <b>{b.displayName}</b> <span className="muted">@{b.username}</span>
                      </div>
                      <div className="muted small">
                        <span className={`tag bot-tag ${b.kind}`}>{KINDS[b.kind].name}</span>
                        {b.disabled ? ' 已被管理员停用 ·' : ''} {b.chats} 人私聊过
                        {b.chatUsage && ` · 今天回了 ${b.chatUsage.used} / ${b.chatUsage.limit} 句`}
                        {b.kind !== 'chat' && ` · 在 ${b.boards.length} 个吧`}
                      </div>
                    </div>
                    <ChevronRight size={18} className="faint" />
                  </Link>
                ))}
              </div>
            </>
          )}
          <Link to="/bots/docs" className="bot-docs-link">
            <BookOpen size={18} />
            <span className="grow">开发文档<span className="muted small">接口、进吧、示例代码</span></span>
            <ChevronRight size={18} className="faint" />
          </Link>
        </div>
      )}
      {creating && (
        <CreateBot
          kind={creating}
          onClose={() => setCreating(null)}
          onCreated={(id) => {
            setCreating(null);
            nav(`/bots/${id}`);
          }}
        />
      )}
    </>
  );
}

function CreateBot({ kind, onClose, onCreated }: { kind: BotKind; onClose: () => void; onCreated: (id: number) => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ displayName: kind === 'pixiv' ? 'Pixiv 日榜' : '', username: kind === 'pixiv' ? 'pixiv_daily_bot' : '', persona: '' });
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      const r = await api<{ bot: Bot }>('/bots', { body: { ...f, kind } });
      void qc.invalidateQueries({ queryKey: ['bots'] });
      toast('已创建');
      onCreated(r.bot.id);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={`新建${KINDS[kind].name}`} onClose={onClose}>
      <div className="bot-form">
        <Field label="名字" value={f.displayName} onChange={(v) => setF({ ...f, displayName: v })} maxLength={20} counter placeholder={kind === 'chat' ? '例如：橘猫学长' : '例如：每日一猫'} />
        <Field
          label="用户名"
          prefix="@"
          value={f.username}
          onChange={(v) => setF({ ...f, username: v.replace(/[^A-Za-z0-9_]/g, '') })}
          maxLength={24}
          hint="要以 bot 结尾，比如 dailycat_bot。创建后不能改"
        />
        {kind === 'chat' && (
          <Field
            label="提示词（人设）"
            multiline
            value={f.persona}
            onChange={(v) => setF({ ...f, persona: v })}
            maxLength={2000}
            counter
            hint="告诉它是谁、怎么说话，以后可以改。例如：你是一只爱吐槽的橘猫，回答简短，喜欢用「喵」结尾"
          />
        )}
        {kind === 'dev' && <p className="muted small">建好后在机器人页面能看到令牌，照着开发文档写程序就行。</p>}
        <button className="btn btn-primary" disabled={busy || !f.displayName.trim() || !/bot$/i.test(f.username)} onClick={submit}>创建</button>
      </div>
    </Modal>
  );
}

/* ---------------- 一个机器人 ---------------- */

export function BotEditor() {
  const id = Number(useParams().id);
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['bots', id], queryFn: () => api<Bot>(`/bots/${id}`) });
  const mine = useQuery({ queryKey: ['bots', 'mine'], queryFn: () => api<Mine>('/bots/mine') });
  const set = (b: Bot) => {
    qc.setQueryData(['bots', id], b);
    void qc.invalidateQueries({ queryKey: ['bots', 'mine'] });
  };
  if (q.isPending) return <><TopBar back title="机器人" /><Spinner /></>;
  if (q.isError) return <><TopBar back title="机器人" /><Empty title="加载失败">{(q.error as Error).message}</Empty></>;
  const b = q.data;
  return (
    <>
      <TopBar back title={b.displayName} sub={`${KINDS[b.kind].name} · @${b.username}`} />
      <div className="bots-page">
        {b.disabled && <div className="bot-warn">这个机器人已被管理员停用：不会回复消息，也不能发帖。</div>}
        <div className="bot-links">
          <Link to={`/messages/${b.username}`} className="btn btn-outline sm">私聊试试</Link>
          {b.kind === 'chat' && <Link to={`/c/${b.username}`} className="btn btn-outline sm">伙伴页</Link>}
          <Link to={`/u/${b.username}`} className="btn btn-outline sm">主页</Link>
          {b.kind === 'dev' && <Link to="/bots/docs" className="btn btn-outline sm"><BookOpen size={15} />开发文档</Link>}
        </div>
        {b.kind === 'pixiv' && <PixivSection bot={b} />}
        <ProfileSection b={b} onSaved={set} />
        {b.kind === 'chat' && <Live2DSection b={b} onSaved={set} />}
        {b.kind === 'chat' && <ChatSection b={b} ai={mine.data?.ai ?? true} onSaved={set} />}
        {b.kind === 'dev' && <TokenSection b={b} onSaved={set} />}
        {b.kind !== 'chat' && <BoardsSection b={b} onSaved={set} />}
        {b.kind === 'dev' && <DevStateSection b={b} onSaved={set} />}
        <DangerSection b={b} />
      </div>
    </>
  );
}

type SectionProps = { b: Bot; onSaved: (b: Bot) => void };

async function patch(b: Bot, body: object) {
  return api<Bot>(`/bots/${b.id}`, { method: 'PATCH', body });
}

function useSave(b: Bot, onSaved: (b: Bot) => void) {
  const [busy, setBusy] = useState(false);
  const save = async (body: object, ok = '已保存') => {
    setBusy(true);
    try {
      onSaved(await patch(b, body));
      if (ok) toast(ok);
      return true;
    } catch (e) {
      toast((e as Error).message, 'error');
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, save };
}

function ProfileSection({ b, onSaved }: SectionProps) {
  const [f, setF] = useState({ displayName: b.displayName, bio: b.bio });
  const { busy, save } = useSave(b, onSaved);
  const [uploading, setUploading] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  return (
    <section className="bot-section">
      <h2>资料</h2>
      <div className="bot-avatar-row">
        <Avatar src={b.avatar} name={b.displayName} size={64} />
        <button className="btn btn-outline sm" disabled={busy || uploading} onClick={() => file.current?.click()}>换头像</button>
        {b.avatar && <button className="btn btn-outline sm" disabled={busy} onClick={() => void save({ avatar: null })}>去掉</button>}
        <input
          ref={file}
          type="file"
          accept="image/*"
          hidden
          onChange={async (e) => {
            const f0 = e.target.files?.[0];
            e.target.value = '';
            if (!f0) return;
            setUploading(true);
            try {
              await save({ avatar: await uploadImage(f0) }, '');
            } catch (err) {
              toast((err as Error).message, 'error');
            } finally {
              setUploading(false);
            }
          }}
        />
      </div>
      <Field label="名字" value={f.displayName} onChange={(v) => setF({ ...f, displayName: v })} maxLength={20} counter />
      <Field label="简介" multiline value={f.bio} onChange={(v) => setF({ ...f, bio: v })} maxLength={160} counter hint="显示在机器人主页上，可以写它能做什么" />
      <button className="btn btn-primary" disabled={busy || (f.displayName === b.displayName && f.bio === b.bio)} onClick={() => void save(f)}>保存</button>
    </section>
  );
}

function ChatSection({ b, ai, onSaved }: SectionProps & { ai: boolean }) {
  const [f, setF] = useState({ persona: b.persona, welcome: b.welcome });
  const { busy, save } = useSave(b, onSaved);
  const u = b.chatUsage;
  return (
    <section className="bot-section">
      <h2>人设</h2>
      {!ai && <div className="bot-warn">管理员暂时关闭了 AI 聊天，机器人现在只会回一句「暂时不能聊」。</div>}
      {u && (
        <div className="bot-usage">
          <div className="bot-usage-bar"><span style={{ width: `${Math.min(100, (u.used / u.limit) * 100)}%` }} /></div>
          <span className="muted small">今天回了 {u.used} / {u.limit} 句，北京时间 0 点重置。只能私聊用。</span>
        </div>
      )}
      <Field
        label="提示词"
        multiline
        value={f.persona}
        onChange={(v) => setF({ ...f, persona: v })}
        maxLength={2000}
        counter
        hint="它是谁、怎么说话、知道什么。站点的规矩（不编造、不帮作弊、不输出违规内容）始终优先"
      />
      <Field label="欢迎语" multiline value={f.welcome} onChange={(v) => setF({ ...f, welcome: v })} maxLength={1000} hint="同学点「开始」时发，留空用默认的" />
      <button className="btn btn-primary" disabled={busy || (f.persona === b.persona && f.welcome === b.welcome)} onClick={() => void save(f)}>保存</button>
    </section>
  );
}

/** 聊天机器人的 Live2D 形象：选了以后有伙伴页（形象 + 对话 + 小屋），回复带表情 */
function Live2DSection({ b, onSaved }: SectionProps) {
  const { busy, save } = useSave(b, onSaved);
  const [preview, setPreview] = useState<string | null>(null);
  return (
    <section className="bot-section">
      <h2>形象</h2>
      <p className="muted small">选一个 Live2D 形象，同学在它的伙伴页能看到它动起来、做表情。不选就用头像。</p>
      <div className="bot-l2d-grid">
        <button className={`bot-l2d ${!b.live2d ? 'on' : ''}`} disabled={busy} onClick={() => void save({ live2d: null })}>
          <span className="bot-l2d-art"><Avatar src={b.avatar} name={b.displayName} size={56} /></span>
          <span>用头像</span>
        </button>
        {MODEL_LIST.map((m) => (
          <button key={m.id} className={`bot-l2d ${b.live2d === m.id ? 'on' : ''}`} disabled={busy} onClick={() => void save({ live2d: m.id })}>
            <span className="bot-l2d-art"><img src={previewOf(m.id) ?? ''} alt="" loading="lazy" /></span>
            <span>{m.name}</span>
            <small className="muted">{m.desc}</small>
          </button>
        ))}
      </div>
      {b.live2d && (
        <button className="btn btn-outline sm" onClick={() => setPreview(b.live2d)}>看看动起来的样子</button>
      )}
      <p className="muted small">形象来自 Live2D 官方示例模型（Live2D Free Material License）。</p>
      {preview && (
        <Modal title={MODELS[preview]?.name ?? '形象'} onClose={() => setPreview(null)} className="bot-l2d-preview">
          <Suspense fallback={<Spinner />}>
            <LazyStage model={preview} framing="stage" />
          </Suspense>
        </Modal>
      )}
    </section>
  );
}

const LazyStage = lazy(() => import('../live2d/Live2DStage').then((m) => ({ default: m.Live2DStage })));

function TokenSection({ b, onSaved }: SectionProps) {
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();
  const reset = async () => {
    if (b.token && !confirm('重新生成令牌？旧令牌马上失效，用着它的程序要换成新的，Webhook 也会被清掉。')) return;
    setBusy(true);
    try {
      await api<{ token: string }>(`/bots/${b.id}/token`, { body: {} });
      onSaved(await api<Bot>(`/bots/${b.id}`));
      void qc.invalidateQueries({ queryKey: ['bots', 'mine'] });
      setShow(true);
      toast('已生成新令牌');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="bot-section">
      <h2>令牌</h2>
      <p className="muted small">程序用它以机器人的身份调用接口。不要发给别人，泄露了就重新生成。</p>
      {b.token ? (
        <div className="bot-token-row">
          <code className="bot-token">{show ? b.token : `${b.token.split(':')[0]}:${'•'.repeat(24)}`}</code>
          <button className="icon-btn" aria-label={show ? '隐藏' : '显示'} onClick={() => setShow(!show)}>{show ? <EyeOff size={18} /> : <Eye size={18} />}</button>
          <button className="icon-btn" aria-label="复制令牌" onClick={() => void copy(b.token!, '令牌已复制')}><Copy size={18} /></button>
        </div>
      ) : (
        <p className="small">这个机器人是以前建的，令牌没有保存。点下面重新生成一个，之后就能随时查看。</p>
      )}
      <button className="btn btn-outline sm" disabled={busy} onClick={reset}><RotateCw size={15} />{b.token ? '重新生成' : '生成令牌'}</button>
    </section>
  );
}

function BoardsSection({ b, onSaved }: SectionProps) {
  const [busy, setBusy] = useState<string | null>(null);
  const leave = async (slug: string, name: string) => {
    if (!confirm(`让 @${b.username} 退出「${name}」？之后它不能再在这个吧发帖，要吧主或吧务重新拉进来。`)) return;
    setBusy(slug);
    try {
      onSaved(await api<Bot>(`/bots/${b.id}/boards/${slug}`, { method: 'DELETE' }));
      toast('已退出');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="bot-section">
      <h2>进了哪些吧</h2>
      <p className="muted small">
        机器人要被拉进吧才能在吧里发帖：请吧主或吧务打开吧页面的「吧务团队」，在「机器人」里输入 <b>@{b.username}</b> 添加。
        {b.kind === 'pixiv' && '在上面的设置里选了吧会自动加进去。'}
      </p>
      {b.boards.length === 0 ? (
        <p className="faint small">还没进任何吧。</p>
      ) : (
        <div className="bot-list">
          {b.boards.map((x) => (
            <div className="bot-item" key={x.slug}>
              <Link to={`/b/${x.slug}`} className="grow"><b>{x.name}</b> <span className="muted small">/{x.slug}</span></Link>
              <button className="btn btn-outline sm" disabled={busy !== null} onClick={() => void leave(x.slug, x.name)}><LogOut size={15} />退出</button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function DevStateSection({ b, onSaved }: SectionProps) {
  const { busy, save } = useSave(b, onSaved);
  return (
    <section className="bot-section">
      <h2>运行状态</h2>
      <div className="bot-dev-state small">
        <div>接收消息：{b.webhook.url ? <>Webhook <span className="mono">{b.webhook.url}</span></> : '长轮询（getUpdates）'}</div>
        {b.webhook.error && <div className="bot-err">Webhook 出错：{b.webhook.error}</div>}
        <div className="muted">等着取的消息 {b.pendingUpdates} 条 · {b.lastApiAt ? `上次调用接口 ${timeAgo(b.lastApiAt)}` : '还没调用过接口'}</div>
        {b.commands.length > 0 && (
          <div className="muted">命令：{b.commands.map((c) => `/${c.command}`).join('  ')}（用 setMyCommands 设置）</div>
        )}
      </div>
      {b.webhook.url && <button className="btn btn-outline sm" disabled={busy} onClick={() => void save({ clearWebhook: true }, '已删除 Webhook')}>删除 Webhook</button>}
    </section>
  );
}

function DangerSection({ b }: { b: Bot }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const del = async () => {
    if (prompt(`删除机器人会同时删掉它发过的帖子和私信，不能恢复。确定的话输入它的用户名 ${b.username}`)?.trim() !== b.username) return;
    try {
      await api(`/bots/${b.id}`, { method: 'DELETE' });
      void qc.invalidateQueries({ queryKey: ['bots'] });
      toast('已删除');
      nav('/bots', { replace: true });
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return (
    <section className="bot-section">
      <button className="btn btn-outline danger" onClick={del}><Trash2 size={15} />删除机器人</button>
    </section>
  );
}
