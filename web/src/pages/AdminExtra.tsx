/** 管理后台：备份、Pro、机器人 */
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CloudUpload, Download, HardDrive, KeyRound, RotateCcw, Trash2 } from 'lucide-react';
import { Avatar, Field, Modal, PostSkeleton, Switch, toast, useModalClose, useModalLeaving } from '../components/ui';
import { api, API_BASE } from '../lib/api';
import { fullTime, timeAgo } from '../lib/format';
import './admin-extra.css';

type Head = (right?: ReactNode) => ReactNode;

const size = (n: number) =>
  n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(2)} GB` : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

function AdminLoadError({ error, fetching, retry }: { error: Error; fetching: boolean; retry: () => void }) {
  return (
    <div className="admin-card admin-load-error">
      <div role="alert">
        <div className="name">加载失败</div>
        <div className="muted small">{error.message}</div>
      </div>
      <button className="btn btn-outline sm" disabled={fetching} onClick={() => retry()}>{fetching ? '正在重试…' : '重试'}</button>
    </div>
  );
}

/* ---------------- 备份 ---------------- */

interface BackupSettings { enabled: boolean; hour: number; keepLocal: number; keepRemote: number; remote: boolean }
interface BackupOverview {
  settings: BackupSettings;
  status: {
    lastRunAt: number | null; lastOk: boolean | null; lastError: string; lastSize: number; lastRemoteKey: string | null;
    lastDurationMs: number; lastTrigger: string; uploadedImages: number;
  };
  running: boolean;
  progress: string;
  remoteEnabled: boolean;
  remote: { key: string; size: number; createdAt: number }[] | null;
  remoteError: string;
  remoteImages: number;
  local: { name: string; size: number; createdAt: number; hasKey: boolean; images: number; kind: 'normal' | 'prerestore' }[];
  key: { fingerprint: string; source: 'env' | 'file' | string };
  lastRestore: { source: string; by: string; preparedAt: number; appliedAt: number; savedAs: string | null } | null;
  pendingRestore?: { source: string; by: string; preparedAt: number } | null;
}

type RestoreTarget = { type: 'local' | 'remote'; name: string; label: string };
type RestoreResult = { ok: true; users: number; restartScheduled: boolean; serverStartedAt: number };
type RestoreFlow = { target: RestoreTarget } & (
  | { status: 'confirm' | 'submitting' }
  | { status: 'error'; message: string }
  | { status: 'ready'; result: RestoreResult }
);

export function BackupAdminPage({ head }: { head: Head }) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['admin-backups'],
    queryFn: () => api<BackupOverview>('/admin/backups'),
    refetchInterval: (query) => (query.state.data?.running ? 2000 : false),
  });
  const [f, setF] = useState<BackupSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [restore, setRestore] = useState<RestoreFlow | null>(null);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [showKey, setShowKey] = useState(false);
  useEffect(() => {
    if (q.data && !f) setF(q.data.settings);
  }, [q.data, f]);
  const refresh = () => qc.invalidateQueries({ queryKey: ['admin-backups'] });

  const loadError = q.isError && <AdminLoadError error={q.error} fetching={q.isFetching} retry={q.refetch} />;
  if (!q.data || !f) return <>{head()}{loadError || <PostSkeleton n={2} />}</>;
  const d = q.data;
  const changed = JSON.stringify(f) !== JSON.stringify(d.settings);

  const restoreLocked = !!d.pendingRestore || restore?.status === 'submitting' || restore?.status === 'ready';
  const openRestore = (target: RestoreTarget) => {
    if (restoreLocked) return;
    setRestore({ target, status: 'confirm' });
    setRestoreOpen(true);
  };
  const submitRestore = async (password: string, key: string) => {
    if (!restore || restoreLocked) return;
    const { target } = restore;
    setRestore({ target, status: 'submitting' });
    try {
      const result = await api<RestoreResult>('/admin/backups/restore', {
        body: { type: target.type, name: target.name, password, key: key.trim() || undefined },
      });
      setRestore({ target, status: 'ready', result });
      toast(`备份检查通过（${result.users} 个用户），${result.restartScheduled ? '正在等待服务器重启' : '需要手动重启服务器'}`);
    } catch (e) {
      const message = (e as Error).message;
      setRestore({ target, status: 'error', message });
      toast(message, 'error');
    }
  };

  const runNow = async () => {
    setBusy(true);
    const t = setInterval(refresh, 1500);
    try {
      const s = await api<BackupOverview['status']>('/admin/backups/run', { body: {} });
      toast(`备份完成，${size(s.lastSize)}${s.lastRemoteKey ? '，已上传到对象存储' : ''}`);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      clearInterval(t);
      setBusy(false);
      void refresh();
    }
  };
  const save = async () => {
    setBusy(true);
    try {
      const s = await api<BackupSettings>('/admin/backups/settings', { method: 'PUT', body: f });
      setF(s);
      void refresh();
      toast('已保存');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const delLocal = async (name: string) => {
    if (!confirm(`删除本机备份 ${name}？`)) return;
    try {
      await api(`/admin/backups/local/${encodeURIComponent(name)}`, { method: 'DELETE' });
      void refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const delRemote = async (key: string) => {
    if (!confirm(`从对象存储删除 ${key.split('/').pop()}？`)) return;
    try {
      await api('/admin/backups/remote/delete', { body: { key } });
      void refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const s = d.status;

  return (
    <>
      {head(
        <button className="btn btn-primary sm" disabled={busy || d.running} onClick={runNow}>
          <CloudUpload size={16} /> {d.running ? `备份中…${d.progress ? `（${d.progress}）` : ''}` : '立即备份'}
        </button>,
      )}
      <div className="admin-form">
        {loadError}
        {restore && restore.status !== 'confirm' && (
          <div className="admin-card setting-row">
            <div>
              <div className="name">恢复备份</div>
              <div className="muted small">{restore.target.label}</div>
            </div>
            <button className="btn btn-outline sm" onClick={() => setRestoreOpen(true)}>查看恢复状态</button>
          </div>
        )}
        {d.pendingRestore && restore?.status !== 'ready' && (
          <div className="admin-card" role="status">
            <div className="name">备份已准备，等待服务器重启</div>
            <div className="muted small">{d.pendingRestore.source} · {fullTime(d.pendingRestore.preparedAt)}。若服务未自动重启，请手动重启。</div>
          </div>
        )}
        <div className="admin-card">
          <div className="name">上次备份</div>
          {s.lastRunAt ? (
            <div className={`backup-status ${s.lastOk ? 'ok' : 'bad'}`}>
              {s.lastOk ? '成功' : '失败'} · {fullTime(s.lastRunAt)}（{timeAgo(s.lastRunAt)}）· {s.lastTrigger}
              {s.lastOk && <> · {size(s.lastSize)} · 用时 {(s.lastDurationMs / 1000).toFixed(1)} 秒{s.uploadedImages ? ` · 新传图片 ${s.uploadedImages} 张` : ''}</>}
              {!s.lastOk && s.lastError && <div className="small">{s.lastError}</div>}
            </div>
          ) : (
            <p className="muted small">还没备份过。</p>
          )}
          {d.lastRestore && (
            <p className="muted small">
              上次恢复：{fullTime(d.lastRestore.appliedAt)}，由 {d.lastRestore.by} 从「{d.lastRestore.source}」恢复
              {d.lastRestore.savedAs && <>，恢复前的数据库存为 {d.lastRestore.savedAs}</>}
            </p>
          )}
        </div>

        <div className="admin-card setting-row">
          <div>
            <div className="name">每天自动备份</div>
            <div className="muted small">北京时间每天这个钟点之后做一次；失败了一小时后重试</div>
          </div>
          <Switch on={f.enabled} onChange={(v) => setF({ ...f, enabled: v })} label="每天自动备份" />
        </div>
        <div className="admin-card">
          <div className="row">
            <label className="backup-num">
              <span className="muted small">几点（北京时间）</span>
              <select value={f.hour} onChange={(e) => setF({ ...f, hour: Number(e.target.value) })}>
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
              </select>
            </label>
            <label className="backup-num">
              <span className="muted small">本机保留几份</span>
              <input type="number" min={1} max={60} value={f.keepLocal} onChange={(e) => setF({ ...f, keepLocal: Number(e.target.value) || 1 })} />
            </label>
            <label className="backup-num">
              <span className="muted small">对象存储保留几份</span>
              <input type="number" min={1} max={365} value={f.keepRemote} onChange={(e) => setF({ ...f, keepRemote: Number(e.target.value) || 1 })} />
            </label>
          </div>
          <div className="setting-row">
            <div>
              <div className="name">上传到对象存储</div>
              <div className="muted small">
                {d.remoteEnabled
                  ? '数据库和私信、群聊图片加密后上传（AES-256-GCM），存储桶公开也看不到内容。公开帖子的图片本来就在存储桶里，不重复备份'
                  : '服务器没有配置对象存储（S3_*），只备份在本机'}
              </div>
            </div>
            <Switch on={f.remote} onChange={(v) => setF({ ...f, remote: v })} label="上传到对象存储" disabled={!d.remoteEnabled} />
          </div>
          <div>
            <button className="btn btn-primary sm" disabled={!changed || busy} onClick={save}>保存设置</button>
          </div>
        </div>

        <div className="admin-card">
          <div className="name"><KeyRound size={16} /> 备份密钥</div>
          <p className="muted small">
            对象存储里的备份用这把密钥加密。服务器整个丢了的时候，要用它才能从对象存储恢复，<b>请导出一份存在服务器以外的地方</b>。
            {d.key.source === 'env' ? '现在用的是环境变量 BACKUP_KEY。' : '现在用的是数据目录里自动生成的 backup.key，它和数据库在同一台机器上，建议在 .env 里设置 BACKUP_KEY。'}
          </p>
          <div className="muted small mono">指纹 {d.key.fingerprint}</div>
          <div><button className="btn btn-outline sm" onClick={() => setShowKey(true)}>查看密钥</button></div>
        </div>

        <div className="admin-card">
          <div className="name"><CloudUpload size={16} /> 对象存储（{d.remote?.length ?? 0} 份{d.remoteImages ? `，加密图片 ${d.remoteImages} 张` : ''}）</div>
          {!d.remoteEnabled ? (
            <p className="muted small">没有配置对象存储。</p>
          ) : d.remoteError ? (
            <p className="small backup-err">读取失败：{d.remoteError}</p>
          ) : !d.remote?.length ? (
            <p className="muted small">还没有。</p>
          ) : (
            <div className="backup-list">
              {d.remote.map((b) => (
                <div className="backup-item" key={b.key}>
                  <div className="grow">
                    <div className="mono small">{b.key.split('/').pop()}</div>
                    <div className="muted small">{fullTime(b.createdAt)} · {size(b.size)}</div>
                  </div>
                  <button className="btn btn-outline sm" disabled={restoreLocked} onClick={() => openRestore({ type: 'remote', name: b.key, label: `对象存储里 ${fullTime(b.createdAt)} 的备份` })}>
                    <RotateCcw size={14} /> 恢复
                  </button>
                  <button className="icon-btn" aria-label="删除" onClick={() => void delRemote(b.key)}><Trash2 size={16} /></button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="admin-card">
          <div className="name"><HardDrive size={16} /> 本机（{d.local.length} 份）</div>
          <p className="muted small">在服务器的数据目录 backups/ 里。「恢复前」是每次恢复时自动留下的原数据库，可以用它撤销恢复。</p>
          {!d.local.length ? (
            <p className="muted small">还没有。</p>
          ) : (
            <div className="backup-list">
              {d.local.map((b) => (
                <div className="backup-item" key={b.name}>
                  <div className="grow">
                    <div className="mono small">
                      {b.name}
                      {b.kind === 'prerestore' && <span className="tag">恢复前</span>}
                    </div>
                    <div className="muted small">{fullTime(b.createdAt)} · {size(b.size)}{b.images ? ` · 私信图片 ${b.images} 张` : ''}</div>
                  </div>
                  <button className="btn btn-outline sm" disabled={restoreLocked} onClick={() => openRestore({ type: 'local', name: b.name, label: `本机 ${fullTime(b.createdAt)} 的备份` })}>
                    <RotateCcw size={14} /> 恢复
                  </button>
                  <button className="icon-btn" aria-label="删除" onClick={() => void delLocal(b.name)}><Trash2 size={16} /></button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      {restore && restoreOpen && <RestoreModal flow={restore} onSubmit={submitRestore} onClose={() => setRestoreOpen(false)} />}
      {showKey && <KeyModal onClose={() => setShowKey(false)} />}
    </>
  );
}

function KeyModal({ onClose }: { onClose: () => void }) {
  const [pw, setPw] = useState('');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      setKey((await api<{ key: string }>('/admin/backups/key', { body: { password: pw } })).key);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="备份密钥" onClose={onClose}>
      <div className="admin-form backup-modal">
        {key ? (
          <>
            <p>把它存到密码管理器或者打印出来。拿到它和存储桶的人能解开所有备份。</p>
            <code className="backup-key">{key}</code>
            <div className="row-btns">
              <button className="btn btn-primary" onClick={() => navigator.clipboard.writeText(key).then(() => toast('已复制'))}>复制</button>
              <a
                className="btn btn-outline"
                href={`data:text/plain;charset=utf-8,${encodeURIComponent(`BACKUP_KEY=${key}\n`)}`}
                download="campusx-backup-key.txt"
              >
                <Download size={15} /> 下载
              </a>
            </div>
          </>
        ) : (
          <>
            <Field label="你的登录密码" type="password" value={pw} onChange={setPw} autoComplete="current-password" />
            <button className="btn btn-primary" disabled={!pw || busy} onClick={go}>查看</button>
          </>
        )}
      </div>
    </Modal>
  );
}

function RestoreModal({ flow, onSubmit, onClose }: {
  flow: RestoreFlow;
  onSubmit: (password: string, key: string) => Promise<void>;
  onClose: () => void;
}) {
  const { target } = flow;
  const [pw, setPw] = useState('');
  const [key, setKey] = useState('');
  const [confirmText, setConfirmText] = useState('');
  return (
    <Modal title="恢复备份" onClose={onClose}>
      <div className="admin-form backup-modal">
        {flow.status === 'ready' ? (
          <RestoreStatus result={flow.result} />
        ) : flow.status === 'submitting' ? (
          <>
            <p role="status">正在下载和检查{target.label}…</p>
            <p className="muted small">关闭不会取消恢复。可以在备份页重新打开查看状态。</p>
          </>
        ) : (
          <>
            <p>
              要用 <b>{target.label}</b> 替换现在的数据库。备份之后发的帖子、私信、注册的账号都会<b>消失</b>，恢复需要重启服务器。
            </p>
            <p className="muted small">现在的数据库会先存一份「恢复前」，恢复错了可以再恢复回来。</p>
            {flow.status === 'error' && <p className="backup-err" role="alert">{flow.message}</p>}
            <Field label="你的登录密码" type="password" value={pw} onChange={setPw} autoComplete="current-password" />
            {target.type === 'remote' && (
              <Field label="备份密钥（选填）" value={key} onChange={setKey} hint="备份是用别的密钥加密的（比如换了服务器）才需要填" />
            )}
            <Field label="输入「恢复」确认" value={confirmText} onChange={setConfirmText} />
            <button className="btn btn-primary danger-fill" disabled={!pw || confirmText.trim() !== '恢复'} onClick={() => {
              setConfirmText('');
              void onSubmit(pw, key);
            }}>
              确认恢复
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}

function RestoreStatus({ result }: { result: RestoreResult }) {
  const close = useModalClose();
  const leaving = useModalLeaving();
  const [check, setCheck] = useState<'idle' | 'checking' | 'timedOut'>(result.restartScheduled ? 'checking' : 'idle');

  useEffect(() => {
    if (check !== 'checking' || leaving) return;
    let stopped = false;
    let probe: AbortController | undefined;
    let probeTimeout: number | undefined;
    let nextCheck: number | undefined;
    const stop = () => {
      stopped = true;
      probe?.abort();
      window.clearTimeout(probeTimeout);
      window.clearTimeout(nextCheck);
    };
    const deadline = window.setTimeout(() => {
      stop();
      setCheck('timedOut');
    }, 120_000);

    const poll = async () => {
      const current = new AbortController();
      probe = current;
      probeTimeout = window.setTimeout(() => current.abort(), 8000);
      let restarted = false;
      try {
        const response = await fetch(`${API_BASE}/api/health`, {
          cache: 'no-store',
          credentials: 'omit',
          signal: current.signal,
        });
        if (response.ok) {
          const health = await response.json();
          restarted = !current.signal.aborted && Number.isFinite(health?.serverStartedAt) && health.serverStartedAt !== result.serverStartedAt;
        }
      } catch {
        // 重启期间服务器可能暂时无法连接。
      } finally {
        window.clearTimeout(probeTimeout);
        current.abort();
        probe = undefined;
      }
      if (stopped) return;
      if (restarted) {
        window.clearTimeout(deadline);
        location.reload();
      } else {
        nextCheck = window.setTimeout(poll, 2000);
      }
    };
    void poll();

    return () => {
      window.clearTimeout(deadline);
      stop();
    };
  }, [check, leaving, result.serverStartedAt]);

  return (
    <>
      <p>备份检查通过（{result.users} 个用户），已准备恢复。</p>
      {!result.restartScheduled && <p>需要手动重启服务器才会应用备份。重启后可以重新检查。</p>}
      {check === 'checking' && <p role="status">正在等待服务器重启。检测到重启后，页面会自动刷新。</p>}
      {check === 'timedOut' && (
        <p className="backup-err" role="alert">两分钟内未检测到服务器重启。请检查服务器状态，必要时手动重启，然后重新检查。</p>
      )}
      <div className="row-btns">
        {check !== 'checking' && <button className="btn btn-primary" onClick={() => setCheck('checking')}>重新检查</button>}
        <button className="btn btn-outline" onClick={close}>关闭</button>
      </div>
    </>
  );
}

/* ---------------- Pro ---------------- */

interface ProAdmin {
  config: { enabled: boolean; price: number; days: number };
  members: { id: number; username: string; displayName: string; until: number }[];
}

export function ProAdminPage({ head }: { head: Head }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['admin-pro'], queryFn: () => api<ProAdmin>('/admin/pro') });
  const [f, setF] = useState<ProAdmin['config'] | null>(null);
  const [grant, setGrant] = useState({ username: '', days: '30' });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (q.data && !f) setF(q.data.config);
  }, [q.data, f]);
  const loadError = q.isError && <AdminLoadError error={q.error} fetching={q.isFetching} retry={q.refetch} />;
  if (!q.data || !f) return <>{head()}{loadError || <PostSkeleton n={2} />}</>;
  const save = async () => {
    setBusy(true);
    try {
      const c = await api<ProAdmin['config']>('/admin/pro', { method: 'PUT', body: f });
      setF(c);
      void qc.invalidateQueries({ queryKey: ['admin-pro'] });
      toast('已保存');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const doGrant = async () => {
    setBusy(true);
    try {
      const r = await api<{ until: number }>('/admin/pro/grant', { body: { username: grant.username.trim(), days: Number(grant.days) } });
      void qc.invalidateQueries({ queryKey: ['admin-pro'] });
      toast(r.until > Date.now() ? `已调整，到期 ${fullTime(r.until)}` : '已取消 Pro');
      setGrant({ username: '', days: '30' });
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const clearTitle = async (username: string) => {
    if (!confirm(`清掉 @${username} 的 Pro 头衔？`)) return;
    try {
      await api('/admin/pro/clear-title', { body: { username } });
      toast('已清除');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const revokeVerified = async (username: string) => {
    if (!confirm(`收回 @${username} 的 Pro 蓝 V？收回后 TA 不能再领（以后可以在这里恢复）。`)) return;
    try {
      await api('/admin/pro/revoke-verified', { body: { username } });
      toast('已收回蓝 V');
      void qc.invalidateQueries();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const changed = JSON.stringify(f) !== JSON.stringify(q.data.config);
  return (
    <>
      {head()}
      <div className="admin-form">
        {loadError}
        <div className="admin-card setting-row">
          <div>
            <div className="name">开放购买</div>
            <div className="muted small">关掉后不能新开通和续费，已经开通的照常到期</div>
          </div>
          <Switch on={f.enabled} onChange={(v) => setF({ ...f, enabled: v })} label="开放购买" />
        </div>
        <div className="admin-card">
          <div className="row">
            <label className="backup-num">
              <span className="muted small">价格（紫水晶）</span>
              <input type="number" min={1} value={f.price} onChange={(e) => setF({ ...f, price: Number(e.target.value) || 1 })} />
            </label>
            <label className="backup-num">
              <span className="muted small">每次多少天</span>
              <input type="number" min={1} max={365} value={f.days} onChange={(e) => setF({ ...f, days: Number(e.target.value) || 1 })} />
            </label>
          </div>
          <div><button className="btn btn-primary sm" disabled={!changed || busy} onClick={save}>保存</button></div>
        </div>
        <div className="admin-card">
          <div className="name">赠送 / 调整</div>
          <p className="muted small">给活动获奖的同学送 Pro，或者扣掉天数（填负数）。不花对方的紫水晶。</p>
          <div className="row">
            <Field label="用户名" prefix="@" value={grant.username} onChange={(v) => setGrant({ ...grant, username: v })} />
            <Field label="天数" value={grant.days} onChange={(v) => setGrant({ ...grant, days: v.replace(/[^\d-]/g, '') })} inputMode="numeric" />
          </div>
          <div><button className="btn btn-primary sm" disabled={busy || !grant.username.trim() || !Number(grant.days)} onClick={doGrant}>确定</button></div>
        </div>
        <div className="admin-card">
          <div className="name">Pro 用户（{q.data.members.length}）</div>
          {!q.data.members.length ? (
            <p className="muted small">还没有。</p>
          ) : (
            <div className="backup-list">
              {q.data.members.map((m) => (
                <div className="backup-item" key={m.id}>
                  <div className="grow">
                    <Link to={`/u/${m.username}`}><b>{m.displayName}</b></Link> <span className="muted">@{m.username}</span>
                    <div className="muted small">到 {fullTime(m.until)}</div>
                  </div>
                  <button className="btn btn-outline sm" onClick={() => void clearTitle(m.username)}>清除头衔</button>
                  <button className="btn btn-outline sm" onClick={() => void revokeVerified(m.username)}>收回蓝 V</button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
}

/* ---------------- 机器人 ---------------- */

interface BotsAdmin {
  config: { enabled: boolean; aiEnabled: boolean; aiDailyPerUser: number; aiDailyPro: number; chatDailyFree: number; chatDailyPro: number };
  bots: {
    id: number; username: string; displayName: string; avatar: string | null; disabled: boolean;
    kind: 'chat' | 'dev' | 'pixiv'; boards: { slug: string; name: string }[];
    owner: { username: string; displayName: string } | null; chats: number; lastApiAt: number | null; createdAt: number;
    chatUsage: { used: number; limit: number } | null;
    webhook: { url: string; error: string };
  }[];
}

export function BotsAdminPage({ head }: { head: Head }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['admin-bots'], queryFn: () => api<BotsAdmin>('/admin/bots') });
  const [f, setF] = useState<BotsAdmin['config'] | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (q.data && !f) setF(q.data.config);
  }, [q.data, f]);
  const loadError = q.isError && <AdminLoadError error={q.error} fetching={q.isFetching} retry={q.refetch} />;
  if (!q.data || !f) return <>{head()}{loadError || <PostSkeleton n={2} />}</>;
  const save = async () => {
    setBusy(true);
    try {
      const c = await api<BotsAdmin['config']>('/admin/bots/config', { method: 'PUT', body: f });
      setF(c);
      void qc.invalidateQueries({ queryKey: ['admin-bots'] });
      toast('已保存');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const toggle = async (id: number, disabled: boolean) => {
    try {
      await api(`/admin/bots/${id}`, { method: 'PATCH', body: { disabled } });
      void qc.invalidateQueries({ queryKey: ['admin-bots'] });
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const changed = JSON.stringify(f) !== JSON.stringify(q.data.config);
  return (
    <>
      {head()}
      <div className="admin-form">
        {loadError}
        <div className="admin-card setting-row">
          <div>
            <div className="name">允许创建机器人</div>
            <div className="muted small">注册满 3 天才能建。聊天机器人普通账号 1 个、Pro 2 个；开发者机器人只有 Pro 能建，1 个。关掉后已有的照常工作</div>
          </div>
          <Switch on={f.enabled} onChange={(v) => setF({ ...f, enabled: v })} label="允许创建机器人" />
        </div>
        <div className="admin-card">
          <div className="setting-row">
            <div>
              <div className="name">聊天机器人用 AI 回复</div>
              <div className="muted small">用的是「内容审核」里配置的模型和密钥，会消耗你的额度。关掉后聊天机器人只回一句「暂时不能聊」。免费次数用完后，同学一碗饭（紫水晶买）聊一句，机器人每天的上限也一样可以用饭突破</div>
            </div>
            <Switch on={f.aiEnabled} onChange={(v) => setF({ ...f, aiEnabled: v })} label="机器人 AI 聊天" />
          </div>
          <div className="row">
            <label className="backup-num">
              <span className="muted small">每个同学每天免费聊几句（所有伙伴合计）</span>
              <input type="number" min={0} max={500} value={f.aiDailyPerUser} onChange={(e) => setF({ ...f, aiDailyPerUser: Math.max(0, Number(e.target.value) || 0) })} />
            </label>
            <label className="backup-num">
              <span className="muted small">Pro 同学每天免费聊几句</span>
              <input type="number" min={0} max={1000} value={f.aiDailyPro} onChange={(e) => setF({ ...f, aiDailyPro: Math.max(0, Number(e.target.value) || 0) })} />
            </label>
            <label className="backup-num">
              <span className="muted small">每个机器人每天最多回几句（普通）</span>
              <input type="number" min={1} max={10000} value={f.chatDailyFree} onChange={(e) => setF({ ...f, chatDailyFree: Number(e.target.value) || 1 })} />
            </label>
            <label className="backup-num">
              <span className="muted small">主人是 Pro 时</span>
              <input type="number" min={1} max={10000} value={f.chatDailyPro} onChange={(e) => setF({ ...f, chatDailyPro: Number(e.target.value) || 1 })} />
            </label>
          </div>
          <div><button className="btn btn-primary sm" disabled={!changed || busy} onClick={save}>保存</button></div>
        </div>
        <div className="admin-card setting-row">
          <div>
            <div className="name">Pixiv 日榜机器人</div>
            <div className="muted small">每天取 Pixiv 排行榜的图，你审过后发到指定的吧。设置和审图都在机器人自己的页面里</div>
          </div>
          {(() => {
            const px = q.data.bots.find((b) => b.kind === 'pixiv');
            return <Link className="btn btn-outline sm" to={px ? `/bots/${px.id}` : '/bots'}>{px ? '去审图' : '去创建'}</Link>;
          })()}
        </div>
        <div className="admin-card">
          <div className="name">所有机器人（{q.data.bots.length}）</div>
          {!q.data.bots.length ? (
            <p className="muted small">还没有人建机器人。</p>
          ) : (
            <div className="backup-list">
              {q.data.bots.map((b) => (
                <div className="backup-item" key={b.id}>
                  <Avatar src={b.avatar} name={b.displayName} size={36} />
                  <div className="grow">
                    <Link to={`/u/${b.username}`}><b>{b.displayName}</b></Link> <span className="muted">@{b.username}</span>
                    {b.disabled && <span className="tag">已停用</span>}
                    <div className="muted small">
                      {{ chat: '聊天', dev: '开发者', pixiv: 'Pixiv' }[b.kind]} · 主人 {b.owner ? <Link to={`/u/${b.owner.username}`}>@{b.owner.username}</Link> : '—'} · {b.chats} 人私聊过
                      {b.chatUsage ? ` · 今天 ${b.chatUsage.used}/${b.chatUsage.limit} 句` : ''}
                      {b.boards.length ? ` · 在 ${b.boards.length} 个吧` : ''}
                      {b.webhook.url ? ' · Webhook' : ''}
                      {b.lastApiAt ? ` · 接口 ${timeAgo(b.lastApiAt)}` : ''}
                    </div>
                  </div>
                  <Link to={`/bots/${b.id}`} className="btn btn-outline sm">查看</Link>
                  <button className={`btn sm ${b.disabled ? 'btn-primary' : 'btn-outline danger'}`} onClick={() => void toggle(b.id, !b.disabled)}>
                    {b.disabled ? '恢复' : '停用'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
