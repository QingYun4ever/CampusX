import { useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Copy, Plus, RotateCw, Trash2 } from 'lucide-react';
import { Avatar, Empty, Field, Modal, Spinner, Switch, toast, TopBar } from '../components/ui';
import {
  api, API_BASE, uploadImage, WEB_ORIGIN,
  type Bot, type BotCommand, type BotJob, type BotQuota, type BotReplies, type BotRule,
} from '../lib/api';
import { fullTime, timeAgo } from '../lib/format';
import './bots.css';

type Mine = { quota: BotQuota; ai: boolean; bots: Bot[] };

const apiOrigin = () => API_BASE || WEB_ORIGIN;

async function copy(text: string, what = '已复制') {
  try {
    await navigator.clipboard.writeText(text);
    toast(what);
  } catch {
    prompt('复制下面的内容', text);
  }
}

/** 令牌只显示这一次 */
function TokenModal({ token, onClose }: { token: string; onClose: () => void }) {
  return (
    <Modal title="机器人令牌" onClose={onClose}>
      <div className="bot-token-modal">
        <p>用这个令牌调用机器人接口。<b>它只显示这一次</b>，关掉后就看不到了，丢了只能重新生成。不要发给别人，拿到它的人可以用机器人的身份发消息。</p>
        <code className="bot-token">{token}</code>
        <div className="bot-row-actions">
          <button className="btn btn-primary" onClick={() => void copy(token, '令牌已复制')}><Copy size={16} />复制令牌</button>
          <button className="btn btn-outline" onClick={onClose}>我存好了</button>
        </div>
      </div>
    </Modal>
  );
}

export function BotsPage() {
  const q = useQuery({ queryKey: ['bots', 'mine'], queryFn: () => api<Mine>('/bots/mine') });
  const [creating, setCreating] = useState(false);
  const [token, setToken] = useState<{ id: number; token: string } | null>(null);
  const nav = useNavigate();
  const quota = q.data?.quota;
  const block = !quota
    ? null
    : !quota.enabled
      ? '管理员暂时关闭了创建机器人'
      : quota.readyAt
        ? `注册满 ${quota.minDays} 天后才能创建，${fullTime(quota.readyAt)} 以后再来`
        : quota.used >= quota.max
          ? quota.max < quota.proMax ? `最多建 ${quota.max} 个，开通 Pro 可以建 ${quota.proMax} 个` : `最多建 ${quota.max} 个`
          : null;
  return (
    <>
      <TopBar
        back
        title="我的机器人"
        right={
          <button className="btn btn-outline sm" onClick={() => (block ? toast(block, 'error') : setCreating(true))}>
            <Plus size={16} /> 新建
          </button>
        }
      />
      {q.isPending ? (
        <Spinner />
      ) : q.isError ? (
        <Empty title="加载失败">{(q.error as Error).message}</Empty>
      ) : (
        <div className="bots-page">
          <p className="muted bots-intro">
            机器人是一个特殊账号：同学私聊它，它按你设的命令和自动回复回答；也可以每天定时去你管理的吧发图。会写代码的话，还能用和 Telegram Bot API 差不多的接口自己控制它。
          </p>
          {q.data.bots.length === 0 ? (
            <Empty title="还没有机器人" action={!block && <button className="btn btn-primary" onClick={() => setCreating(true)}>新建机器人</button>}>
              {block ?? `你可以建 ${quota!.max} 个。`}
            </Empty>
          ) : (
            <div className="bot-list">
              {q.data.bots.map((b) => (
                <Link key={b.id} to={`/bots/${b.id}`} className="bot-item">
                  <Avatar src={b.avatar} name={b.displayName} size={44} />
                  <div className="grow">
                    <b>{b.displayName}</b> <span className="muted">@{b.username}</span>
                    <div className="muted small">
                      {b.disabled ? '已被管理员停用 · ' : ''}
                      {b.chats} 人私聊过 · {b.commands.length} 个命令 · {b.jobs.length} 个定时任务
                    </div>
                  </div>
                  <ChevronRight size={18} className="faint" />
                </Link>
              ))}
            </div>
          )}
          {quota && <p className="muted small">已建 {quota.used} / {quota.max} 个{quota.max < quota.proMax ? `，Pro 可以建 ${quota.proMax} 个` : ''}。</p>}
        </div>
      )}
      {creating && (
        <CreateBot
          onClose={() => setCreating(false)}
          onCreated={(id, t) => {
            setCreating(false);
            setToken({ id, token: t });
          }}
        />
      )}
      {token && (
        <TokenModal
          token={token.token}
          onClose={() => {
            setToken(null);
            nav(`/bots/${token.id}`);
          }}
        />
      )}
    </>
  );
}

function CreateBot({ onClose, onCreated }: { onClose: () => void; onCreated: (id: number, token: string) => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ displayName: '', username: '' });
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      const r = await api<{ bot: Bot; token: string }>('/bots', { body: f });
      void qc.invalidateQueries({ queryKey: ['bots'] });
      onCreated(r.bot.id, r.token);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="新建机器人" onClose={onClose}>
      <div className="bot-form">
        <Field label="名字" value={f.displayName} onChange={(v) => setF({ ...f, displayName: v })} maxLength={20} counter placeholder="例如：每日一猫" />
        <Field
          label="用户名"
          prefix="@"
          value={f.username}
          onChange={(v) => setF({ ...f, username: v.replace(/[^A-Za-z0-9_]/g, '') })}
          maxLength={24}
          hint="要以 bot 结尾，比如 dailycat_bot。创建后不能改"
        />
        <button className="btn btn-primary" disabled={busy || !f.displayName.trim() || !/bot$/i.test(f.username)} onClick={submit}>创建</button>
      </div>
    </Modal>
  );
}

/* ---------------- 编辑一个机器人 ---------------- */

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
      <TopBar back title={b.displayName} sub={`@${b.username}`} />
      <div className="bots-page">
        {b.disabled && <div className="bot-warn">这个机器人已被管理员停用：不会回复消息，也不会定时发帖。</div>}
        <div className="bot-links">
          <Link to={`/messages/${b.username}`} className="btn btn-outline sm">私聊试试</Link>
          <Link to={`/u/${b.username}`} className="btn btn-outline sm">主页</Link>
        </div>
        <ProfileSection b={b} onSaved={set} />
        <CommandsSection b={b} onSaved={set} />
        <RepliesSection b={b} ai={mine.data?.ai ?? false} onSaved={set} />
        <JobsSection b={b} onSaved={set} />
        <DevSection b={b} onSaved={set} />
        <DangerSection b={b} />
      </div>
    </>
  );
}

type SectionProps = { b: Bot; onSaved: (b: Bot) => void };

async function patch(b: Bot, body: object) {
  return api<Bot>(`/bots/${b.id}`, { method: 'PATCH', body });
}

function ProfileSection({ b, onSaved }: SectionProps) {
  const [f, setF] = useState({ displayName: b.displayName, bio: b.bio });
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const save = async (body: object) => {
    setBusy(true);
    try {
      onSaved(await patch(b, body));
      toast('已保存');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="bot-section">
      <h2>资料</h2>
      <div className="bot-avatar-row">
        <Avatar src={b.avatar} name={b.displayName} size={64} />
        <button className="btn btn-outline sm" disabled={busy} onClick={() => file.current?.click()}>换头像</button>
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
            setBusy(true);
            try {
              const url = await uploadImage(f0);
              onSaved(await patch(b, { avatar: url }));
            } catch (err) {
              toast((err as Error).message, 'error');
            } finally {
              setBusy(false);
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

function CommandsSection({ b, onSaved }: SectionProps) {
  const [list, setList] = useState<BotCommand[]>(b.commands);
  const [busy, setBusy] = useState(false);
  const changed = JSON.stringify(list) !== JSON.stringify(b.commands);
  const save = async () => {
    setBusy(true);
    try {
      const r = await patch(b, { commands: list.filter((c) => c.command.trim()) });
      setList(r.commands);
      onSaved(r);
      toast('已保存');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="bot-section">
      <h2>命令菜单</h2>
      <p className="muted small">私聊时输入框旁边的「/」菜单会列出这些命令。命令要做什么，在下面的自动回复里设，或者用接口自己处理。</p>
      {list.map((c, i) => (
        <div className="bot-cmd" key={i}>
          <span className="bot-slash">/</span>
          <input
            className="bot-input mono"
            value={c.command}
            placeholder="cat"
            maxLength={32}
            onChange={(e) => setList(list.map((x, j) => (j === i ? { ...x, command: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') } : x)))}
          />
          <input
            className="bot-input grow"
            value={c.description}
            placeholder="说明，例如：来一张猫图"
            maxLength={60}
            onChange={(e) => setList(list.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))}
          />
          <button className="icon-btn" aria-label="删除" onClick={() => setList(list.filter((_, j) => j !== i))}><Trash2 size={17} /></button>
        </div>
      ))}
      <div className="bot-row-actions">
        {list.length < 20 && <button className="btn btn-outline sm" onClick={() => setList([...list, { command: '', description: '' }])}><Plus size={15} />加命令</button>}
        <button className="btn btn-primary sm" disabled={!changed || busy} onClick={save}>保存</button>
      </div>
    </section>
  );
}

const emptyRule: BotRule = { trigger: '', text: '', imageUrl: '', imagePath: '', textPath: '' };

function RepliesSection({ b, ai, onSaved }: SectionProps & { ai: boolean }) {
  const [r, setR] = useState<BotReplies>(b.replies);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const changed = JSON.stringify(r) !== JSON.stringify(b.replies);
  const save = async () => {
    setBusy(true);
    try {
      const x = await patch(b, { replies: { ...r, rules: r.rules.filter((y) => y.trigger.trim()) } });
      setR(x.replies);
      onSaved(x);
      toast('已保存');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const setRule = (i: number, v: Partial<BotRule>) => setR({ ...r, rules: r.rules.map((x, j) => (j === i ? { ...x, ...v } : x)) });
  return (
    <section className="bot-section">
      <h2>自动回复</h2>
      <p className="muted small">
        不用写代码也能用。如果你在用接口（最近 2 分钟内调用过，或者设了 Webhook），自动回复里没匹配上的消息交给你的程序处理，不会再回「兜底回复」和 AI。
      </p>
      <Field label="欢迎语（/start）" multiline value={r.welcome} onChange={(v) => setR({ ...r, welcome: v })} maxLength={1000} hint="同学第一次点「开始」时发" />
      <label className="bot-toggle">
        <span className="grow">欢迎语下面显示命令按钮</span>
        <Switch on={r.keyboard} onChange={(v) => setR({ ...r, keyboard: v })} label="显示命令按钮" />
      </label>

      <div className="pro-label">规则</div>
      <p className="muted small">
        触发词以 / 开头时匹配命令（比如 /cat），否则消息里包含这个词就回复。回复可以只写文字，也可以填一个接口地址，每次去取一张图（和一段文字，在回复里用 {'{text}'} 放）。
      </p>
      {r.rules.map((x, i) => (
        <div className="bot-rule" key={i}>
          <button className="bot-rule-head" onClick={() => setOpen(open === i ? null : i)}>
            <code>{x.trigger || '（未填触发词）'}</code>
            <span className="muted grow ellipsis">{x.imageUrl ? '🖼 ' : ''}{x.text}</span>
            <ChevronRight size={16} className="faint" style={{ transform: open === i ? 'rotate(90deg)' : undefined }} />
          </button>
          {open === i && (
            <div className="bot-rule-body">
              <Field label="触发词" value={x.trigger} onChange={(v) => setRule(i, { trigger: v })} maxLength={40} hint="例如 /cat 或 天气" />
              <Field label="回复文字" multiline value={x.text} onChange={(v) => setRule(i, { text: v })} maxLength={1000} />
              <SourceFields
                url={x.imageUrl}
                imagePath={x.imagePath}
                textPath={x.textPath}
                botId={b.id}
                onChange={(v) => setRule(i, { imageUrl: v.url, imagePath: v.imagePath, textPath: v.textPath })}
                optional
              />
              <button className="btn btn-outline sm danger" onClick={() => { setR({ ...r, rules: r.rules.filter((_, j) => j !== i) }); setOpen(null); }}>
                <Trash2 size={15} />删除这条
              </button>
            </div>
          )}
        </div>
      ))}
      {r.rules.length < 30 && (
        <button className="btn btn-outline sm" onClick={() => { setR({ ...r, rules: [...r.rules, { ...emptyRule }] }); setOpen(r.rules.length); }}>
          <Plus size={15} />加规则
        </button>
      )}

      <div className="pro-label">都没匹配上时</div>
      <label className="bot-toggle">
        <span className="grow">
          用 AI 聊天
          <div className="muted small">{ai ? '每个同学每天能聊的次数有限' : '管理员还没开放机器人 AI 聊天'}</div>
        </span>
        <Switch on={r.ai.enabled} onChange={(v) => setR({ ...r, ai: { ...r.ai, enabled: v } })} label="AI 聊天" disabled={!ai && !r.ai.enabled} />
      </label>
      {r.ai.enabled && (
        <Field
          label="AI 人设"
          multiline
          value={r.ai.persona}
          onChange={(v) => setR({ ...r, ai: { ...r.ai, persona: v } })}
          maxLength={1000}
          counter
          hint="告诉 AI 它是谁、怎么说话，例如：你是一只爱吐槽的橘猫，回答简短"
        />
      )}
      <Field label="兜底回复" multiline value={r.fallback} onChange={(v) => setR({ ...r, fallback: v })} maxLength={500} hint="不开 AI、或 AI 用完次数时回复；留空就不回" />
      <button className="btn btn-primary" disabled={!changed || busy} onClick={save}>保存自动回复</button>
    </section>
  );
}

/** 取图地址 + 图片/文字字段 + 试一下 */
function SourceFields({
  url, imagePath, textPath, botId, onChange, optional,
}: {
  url: string; imagePath: string; textPath: string; botId: number; optional?: boolean;
  onChange: (v: { url: string; imagePath: string; textPath: string }) => void;
}) {
  const [test, setTest] = useState<{ preview: string | null; imageUrl: string | null; text: string; imageBytes: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [adv, setAdv] = useState(!!(imagePath || textPath));
  const run = async () => {
    setBusy(true);
    setTest(null);
    try {
      setTest(await api(`/bots/${botId}/test-source`, { body: { url, imagePath, textPath } }));
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="bot-source">
      <Field
        label={optional ? '取图地址（选填）' : '取图地址'}
        value={url}
        onChange={(v) => onChange({ url: v, imagePath, textPath })}
        maxLength={500}
        inputMode="url"
        hint="直接返回图片的地址，或返回 JSON 的接口（会自动找里面的图片链接）"
      />
      {adv ? (
        <div className="bot-source-paths">
          <Field label="图片字段" value={imagePath} onChange={(v) => onChange({ url, imagePath: v, textPath })} maxLength={100} hint="例如 data.0.url，留空自动找" />
          <Field label="文字字段" value={textPath} onChange={(v) => onChange({ url, imagePath, textPath: v })} maxLength={100} hint="例如 data.0.title" />
        </div>
      ) : (
        <button className="btn-text" onClick={() => setAdv(true)}>指定 JSON 里的字段</button>
      )}
      {url && (
        <button className="btn btn-outline sm" disabled={busy} onClick={run}>
          {busy ? '正在取…' : '试一下'}
        </button>
      )}
      {test && (
        <div className="bot-test">
          {test.preview ? <img src={test.preview} alt="" /> : <span className="muted small">{test.imageUrl ? '图片太大，不显示预览' : '没取到图片'}</span>}
          <div className="small">
            {test.imageBytes ? <div className="muted">图片 {(test.imageBytes / 1024).toFixed(0)} KB</div> : null}
            {test.text ? <div>文字：{test.text}</div> : <div className="muted">没取到文字</div>}
          </div>
        </div>
      )}
    </div>
  );
}

function JobsSection({ b, onSaved }: SectionProps) {
  const [editing, setEditing] = useState<BotJob | 'new' | null>(null);
  const boards = useQuery({ queryKey: ['bots', b.id, 'boards'], queryFn: () => api<{ slug: string; name: string }[]>(`/bots/${b.id}/boards`) });
  const [busy, setBusy] = useState<number | null>(null);
  const runNow = async (j: BotJob) => {
    setBusy(j.id);
    try {
      const r = await api<{ postId: number; bot: Bot }>(`/bots/${b.id}/jobs/${j.id}/run`, { body: {} });
      onSaved(r.bot);
      toast('已发帖');
    } catch (e) {
      toast((e as Error).message, 'error');
      void boards.refetch();
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="bot-section">
      <h2>定时发帖</h2>
      <p className="muted small">每天到点去接口取一张图，以机器人的身份发到吧里。只能发到你当吧主或吧务的吧。时间是北京时间。</p>
      {b.jobs.map((j) => (
        <div className="bot-job" key={j.id}>
          <div className="grow">
            <b>{j.board ? j.board.name : '（吧已删除）'}</b>
            <span className="muted"> · 每天 {j.times.join('、')}{j.enabled ? '' : ' · 已暂停'}</span>
            <div className="muted small ellipsis">{j.sourceUrl}</div>
            {j.lastError ? (
              <div className="small bot-err">上次失败：{j.lastError}</div>
            ) : j.lastRunAt ? (
              <div className="faint small">
                上次 {timeAgo(j.lastRunAt)}
                {j.lastPostId && <> · <Link to={`/post/${j.lastPostId}`}>看帖子</Link></>}
              </div>
            ) : null}
          </div>
          <div className="bot-job-actions">
            <button className="btn btn-outline sm" disabled={busy !== null} onClick={() => void runNow(j)}>{busy === j.id ? '发送中…' : '现在发'}</button>
            <button className="btn btn-outline sm" onClick={() => setEditing(j)}>编辑</button>
          </div>
        </div>
      ))}
      {b.jobs.length < 5 &&
        (boards.data?.length === 0 ? (
          <p className="muted small">你还不是任何吧的吧主或吧务，先<Link to="/boards">建一个吧</Link>。</p>
        ) : (
          <button className="btn btn-outline sm" onClick={() => setEditing('new')}><Plus size={15} />新建定时任务</button>
        ))}
      {editing && (
        <JobEditor b={b} job={editing === 'new' ? null : editing} boards={boards.data ?? []} onClose={() => setEditing(null)} onSaved={(x) => { onSaved(x); setEditing(null); }} />
      )}
    </section>
  );
}

function JobEditor({ b, job, boards, onClose, onSaved }: { b: Bot; job: BotJob | null; boards: { slug: string; name: string }[]; onClose: () => void; onSaved: (b: Bot) => void }) {
  const [f, setF] = useState({
    boardSlug: job?.board?.slug ?? boards[0]?.slug ?? '',
    times: job?.times ?? ['08:00'],
    sourceUrl: job?.sourceUrl ?? '',
    imagePath: job?.imagePath ?? '',
    textPath: job?.textPath ?? '',
    caption: job?.caption ?? '',
    enabled: job?.enabled ?? true,
  });
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const r = job
        ? await api<Bot>(`/bots/${b.id}/jobs/${job.id}`, { method: 'PUT', body: f })
        : await api<Bot>(`/bots/${b.id}/jobs`, { body: f });
      onSaved(r);
      toast('已保存');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const del = async () => {
    if (!job || !confirm('删除这个定时任务？')) return;
    try {
      onSaved(await api<Bot>(`/bots/${b.id}/jobs/${job.id}`, { method: 'DELETE' }));
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return (
    <Modal title={job ? '编辑定时任务' : '新建定时任务'} onClose={onClose}>
      <div className="bot-form">
        <label className="bot-select">
          <span className="muted small">发到哪个吧</span>
          <select value={f.boardSlug} onChange={(e) => setF({ ...f, boardSlug: e.target.value })}>
            {boards.map((x) => <option key={x.slug} value={x.slug}>{x.name}</option>)}
          </select>
        </label>
        <div>
          <div className="muted small">每天几点发（最多 6 个）</div>
          <div className="bot-times">
            {f.times.map((t, i) => (
              <span className="bot-time" key={i}>
                <input type="time" value={t} onChange={(e) => setF({ ...f, times: f.times.map((x, j) => (j === i ? e.target.value : x)) })} />
                {f.times.length > 1 && <button className="icon-btn" aria-label="删除" onClick={() => setF({ ...f, times: f.times.filter((_, j) => j !== i) })}><Trash2 size={15} /></button>}
              </span>
            ))}
            {f.times.length < 6 && <button className="btn btn-outline sm" onClick={() => setF({ ...f, times: [...f.times, '20:00'] })}><Plus size={15} /></button>}
          </div>
        </div>
        <SourceFields
          url={f.sourceUrl}
          imagePath={f.imagePath}
          textPath={f.textPath}
          botId={b.id}
          onChange={(v) => setF({ ...f, sourceUrl: v.url, imagePath: v.imagePath, textPath: v.textPath })}
        />
        <Field
          label="帖子文字（选填）"
          multiline
          value={f.caption}
          onChange={(v) => setF({ ...f, caption: v })}
          maxLength={500}
          hint="用 {text} 放接口取到的文字；不写 {text} 时文字接在后面"
        />
        <label className="bot-toggle">
          <span className="grow">启用</span>
          <Switch on={f.enabled} onChange={(v) => setF({ ...f, enabled: v })} label="启用" />
        </label>
        <div className="bot-row-actions">
          <button className="btn btn-primary" disabled={busy || !f.boardSlug || !f.sourceUrl.trim()} onClick={save}>保存</button>
          {job && <button className="btn btn-outline danger" onClick={del}><Trash2 size={15} />删除</button>}
        </div>
      </div>
    </Modal>
  );
}

function DevSection({ b, onSaved }: SectionProps) {
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const base = `${apiOrigin()}/api/bot<令牌>`;
  const reset = async () => {
    if (!confirm('重新生成令牌？旧令牌马上失效，用着它的程序要换成新的。')) return;
    setBusy(true);
    try {
      setToken((await api<{ token: string }>(`/bots/${b.id}/token`, { body: {} })).token);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const clearHook = async () => {
    try {
      onSaved(await patch(b, { clearWebhook: true }));
      toast('已删除 Webhook');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return (
    <section className="bot-section">
      <h2>开发者</h2>
      <p className="muted small">
        接口的用法和 Telegram Bot API 基本一样，很多现成的 Telegram 机器人库改一下地址就能用。地址是：
      </p>
      <code className="bot-code" onClick={() => void copy(base.replace('<令牌>', ''), '地址已复制（后面接上令牌）')}>{base}/方法名</code>
      <div className="bot-dev-state small">
        <div>接收消息：{b.webhook.url ? <>Webhook <span className="mono">{b.webhook.url}</span></> : '长轮询（getUpdates）'}</div>
        {b.webhook.error && <div className="bot-err">Webhook 出错：{b.webhook.error}</div>}
        <div className="muted">等着取的消息 {b.pendingUpdates} 条 · {b.lastApiAt ? `上次调用接口 ${timeAgo(b.lastApiAt)}` : '还没调用过接口'}</div>
      </div>
      <div className="bot-row-actions">
        <button className="btn btn-outline sm" disabled={busy} onClick={reset}><RotateCw size={15} />重新生成令牌</button>
        {b.webhook.url && <button className="btn btn-outline sm" onClick={clearHook}>删除 Webhook</button>}
      </div>
      <details className="bot-docs">
        <summary>支持的方法</summary>
        <ul>
          <li><code>getMe</code>、<code>getUpdates</code>（offset、limit、timeout 最长 50 秒）</li>
          <li><code>setWebhook</code>（只支持 https，可带 secret_token）、<code>deleteWebhook</code>、<code>getWebhookInfo</code></li>
          <li><code>sendMessage</code>（chat_id 是对方的用户 id，可带 reply_markup：inline_keyboard、keyboard、remove_keyboard）</li>
          <li><code>sendPhoto</code>（photo 用图片网址，或者 multipart 上传文件）</li>
          <li><code>editMessageText</code>、<code>editMessageReplyMarkup</code>、<code>deleteMessage</code>、<code>answerCallbackQuery</code></li>
          <li><code>setMyCommands</code>、<code>getMyCommands</code>、<code>deleteMyCommands</code></li>
          <li><code>sendPost</code>（校墙特有）：board（吧的地址）、text、photo 或 photos，发帖到你管理的吧</li>
        </ul>
        <p className="muted small">机器人只能给私聊过它的同学发消息。每个机器人每分钟最多调 60 次发送类接口、发 6 条帖子。</p>
        <pre className="bot-pre">{`curl ${apiOrigin()}/api/bot<令牌>/sendMessage \\
  -H 'content-type: application/json' \\
  -d '{"chat_id": 123, "text": "你好",
       "reply_markup": {"inline_keyboard": [[{"text": "再来一张", "callback_data": "more"}]]}}'`}</pre>
      </details>
      {token && <TokenModal token={token} onClose={() => setToken(null)} />}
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
