/**
 * 私密群聊：和私信同一套界面。群不会出现在任何公开的地方，
 * 群主把群号（或 /groups/群号 链接）和密码发给想拉进来的人，对方输对密码就能加入。
 */
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, ArrowLeft, Camera, Check, Clock, Copy, Crown, Flag, ImagePlus, Lock, LogOut, Minus, Plus, Search, Send, Settings, ShieldAlert, ShieldCheck, Trash2, Undo2, Users, X } from 'lucide-react';
import { EmojiPicker } from '../components/EmojiPicker';
import { ImageCropper } from '../components/ImageCropper';
import { ReportDialog } from '../components/Safety';
import { PlainText } from '../components/PostCard';
import { JumboEmoji, jumboEmoji } from '../components/AnimatedEmoji';
import { Avatar, Empty, Field, Modal, Spinner, Tabs, toast, Verified } from '../components/ui';
import { api, thumb, uploadImage, type GroupInfo, type GroupMember, type GroupMessage, type GroupMessagesPage, type GroupPreview, type GroupSummary, type Page, type User } from '../lib/api';
import { useMe } from '../lib/auth';
import { useEscape } from '../lib/escape';
import { dayKey, dayLabel, hm } from './chat-time';
import { DmImage, DM_IMAGE_LIMIT, DM_IMAGE_MAX_BYTES, DM_IMAGE_TYPES } from './DmImage';
import './dm-media.css';

const MESSAGE_MAX_LENGTH = 2000;

/** 群头像：群主上传了就用图，没有就是群名第一个字 */
export function GroupAvatar({ name, avatar, size }: { name: string; avatar: string | null | undefined; size?: 'md' | 'lg' }) {
  return avatar ? (
    <img className={`group-ava img ${size ?? ''}`} src={thumb(avatar, 'avatar')} alt="" draggable={false} />
  ) : (
    <span className={`group-ava ${size ?? ''}`} aria-hidden>
      {name.slice(0, 1)}
    </span>
  );
}

type LocalMessage = GroupMessage & { pending?: boolean; failed?: boolean; localImages?: File[] };

const inviteLink = (id: number) => `${location.origin}/groups/${id}`;

function merge(list: LocalMessage[], incoming: GroupMessage[]) {
  const map = new Map(list.map((m) => [m.id, m]));
  for (const m of incoming) map.set(m.id, m);
  return [...map.values()].sort((a, b) => (a.id < 0) === (b.id < 0) ? (a.id < 0 ? b.id - a.id : a.id - b.id) : a.id < 0 ? 1 : -1);
}

/** 同一个人、同一天、连着发的普通消息分成一组（系统提示单独成组） */
function runs(msgs: LocalMessage[]) {
  const out: number[][] = [];
  msgs.forEach((m, i) => {
    const prev = msgs[i - 1];
    const cont =
      prev && m.kind === 'text' && prev.kind === 'text' && prev.sender?.id === m.sender?.id && dayKey(prev.createdAt) === dayKey(m.createdAt);
    if (cont) out[out.length - 1].push(i);
    else out.push([i]);
  });
  return out;
}

export function useGroups() {
  return useQuery({
    queryKey: ['groups'],
    queryFn: () => api<GroupSummary[]>('/groups'),
    refetchInterval: 8000,
  });
}

/* ---------- 建群 / 用群号加入 ---------- */

export function GroupStart({ onClose }: { onClose: () => void }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const [tab, setTab] = useState<'create' | 'join'>('create');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    try {
      const g = await api<GroupInfo>('/groups', { body: { name: name.trim(), password: password || null } });
      qc.invalidateQueries({ queryKey: ['groups'] });
      onClose();
      nav(`/groups/${g.id}`);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const id = Number(/(\d+)\s*$/.exec(code.trim())?.[1]);
  return (
    <Modal title="群聊" onClose={onClose} className="group-start">
      <div className="tabs-wrap">
        <Tabs
          value={tab}
          onChange={setTab}
          items={[
            ['create', '建一个群'],
            ['join', '用群号加入'],
          ]}
        />
      </div>
      <div className="modal-body group-form">
        {tab === 'create' ? (
          <>
            <Field label="群名" autoFocus maxLength={30} counter value={name} onChange={setName} placeholder="比如：高三二班小群" />
            <Field label="入群密码（可不填）" maxLength={32} value={password} onChange={setPassword} hint="4–32 位；不填的话，知道群号就能进" />
            <PrivacyNote />
            <p className="muted small">建好后把群号和密码发给要拉进来的同学就行。</p>
            <button className="btn btn-primary" disabled={busy || !name.trim() || (!!password && password.length < 4)} onClick={create}>
              建群
            </button>
          </>
        ) : (
          <>
            <Field label="群号或邀请链接" autoFocus value={code} onChange={setCode} hint="比如 3851207，或 …/groups/3851207" />
            <button
              className="btn btn-primary"
              disabled={!Number.isSafeInteger(id) || id <= 0}
              onClick={() => {
                onClose();
                nav(`/groups/${id}`);
              }}
            >
              查找
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}

/** 群聊的私密性：建群时高亮提示 */
function PrivacyNote() {
  return (
    <div className="group-privacy" role="note">
      <div className="group-privacy-head">
        <ShieldCheck size={18} />
        <b>私密群聊</b>
      </div>
      <ul>
        <li><b>不做内容审核</b>：群里的消息不会发给任何审核模型，管理后台也没有查看群聊的入口。</li>
        <li><b>加密存储</b>：文字和图片加密后才保存，数据库或备份被拿走也看不到内容。</li>
        <li><b>不公开</b>：群不出现在搜索和任何列表里，只有成员能看到消息。</li>
      </ul>
      <p>密钥由服务器保管，不是端到端加密。有人举报某条消息时，那一条会附在举报里给管理员看。</p>
    </div>
  );
}

/* ---------- 不是成员时：群名片 + 输密码加入 ---------- */

function JoinCard({ id, onJoined }: { id: number; onJoined: () => void }) {
  const nav = useNavigate();
  const [p, setP] = useState<GroupPreview | null>(null);
  const [err, setErr] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<GroupPreview>(`/groups/${id}/preview`).then(setP, (e) => setErr((e as Error).message));
  }, [id]);
  const join = async () => {
    setBusy(true);
    try {
      await api(`/groups/${id}/join`, { body: { password } });
      onJoined();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="dm-chat">
      <header className="dm-chat-head">
        <button className="icon-btn dm-back" onClick={() => nav('/messages')} aria-label="返回聊天列表">
          <ArrowLeft size={20} />
        </button>
      </header>
      {err ? (
        <Empty title="找不到这个群">{err}</Empty>
      ) : !p ? (
        <Spinner />
      ) : (
        <div className="group-join">
          <GroupAvatar name={p.name} avatar={p.avatar} size="lg" />
          <b>{p.name}</b>
          <span className="muted small">
            群号 {p.id} · {p.memberCount} 人{p.hasPassword && ' · 需要密码'}
          </span>
          {p.about && <p className="group-about">{p.about}</p>}
          <span className="group-privacy-chip"><ShieldCheck size={14} />私密群聊 · 加密存储 · 不审核</span>
          {p.banned ? (
            <p className="muted">你被群主移出了这个群，不能再加入。</p>
          ) : (
            <form
              className="group-join-form"
              onSubmit={(e) => {
                e.preventDefault();
                join();
              }}
            >
              {p.hasPassword && (
                <label className="search-box">
                  <Lock size={16} />
                  <input autoFocus type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="入群密码" aria-label="入群密码" />
                </label>
              )}
              <button className="btn btn-primary" disabled={busy || (p.hasPassword && !password)}>
                加入群聊
              </button>
            </form>
          )}
        </div>
      )}
    </section>
  );
}

/* ---------- 群聊信息：上面成员，下面群管理 ---------- */

/** 搜同学、勾选，一次拉进群 */
function PullMembers({ group, memberIds, onDone }: { group: GroupInfo; memberIds: Set<number>; onDone: (added: number) => void }) {
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<User[]>([]);
  const [busy, setBusy] = useState(false);
  const kw = q.trim();
  const r = useQuery({
    queryKey: ['group-pull-search', kw],
    queryFn: () => api<Page<User>>(`/search?type=users&q=${encodeURIComponent(kw)}`),
    enabled: !!kw,
  });
  const toggle = (u: User) => setPicked((l) => (l.some((x) => x.id === u.id) ? l.filter((x) => x.id !== u.id) : l.length >= 20 ? l : [...l, u]));
  const submit = async () => {
    setBusy(true);
    try {
      const res = await api<{ added: string[]; skipped: string[] }>(`/groups/${group.id}/members`, { body: { userIds: picked.map((u) => u.id) } });
      if (res.added.length) toast(`已拉进 ${res.added.length} 人`);
      if (res.skipped.length) toast(`${res.skipped.join('、')} 没拉进来（对方退过群、被移出、拉黑了或加的群太多）`, 'error');
      onDone(res.added.length);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const users = (r.data?.items ?? []).filter((u) => !memberIds.has(u.id));
  return (
    <div className="group-pull">
      <div className="modal-body" style={{ paddingBottom: 8 }}>
        <label className="search-box">
          <Search size={18} />
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索名字、用户名或班级" aria-label="搜索同学" />
        </label>
        {picked.length > 0 && (
          <div className="group-pull-picked">
            {picked.map((u) => (
              <button key={u.id} className="group-pull-chip" onClick={() => toggle(u)} title="取消选择">
                <Avatar src={u.avatar} name={u.displayName} size={22} />
                <span className="ellipsis">{u.displayName}</span>
                <X size={13} />
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="group-pull-list">
        {!kw ? (
          <p className="muted center small" style={{ padding: '12px 16px 20px' }}>
            输入名字找到要拉进群的同学，可以一次选多个
          </p>
        ) : r.isPending ? (
          <Spinner />
        ) : !users.length ? (
          <Empty title="没找到" />
        ) : (
          users.map((u) => {
            const on = picked.some((x) => x.id === u.id);
            return (
              <button key={u.id} className={`user-row group-pull-row ${on ? 'on' : ''}`} onClick={() => toggle(u)} aria-pressed={on}>
                <Avatar src={u.avatar} name={u.displayName} size={40} decoration={u.avatarDecoration} />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="name">
                    <span className="ellipsis" data-admin={u.role === 'admin' || undefined}>{u.displayName}</span>
                    <Verified user={u} size={15} />
                  </div>
                  <div className="muted small ellipsis">
                    @{u.username}
                    {u.className && ` · ${u.className}`}
                  </div>
                </div>
                <i className="group-pull-check" aria-hidden>
                  {on && <Check size={14} strokeWidth={3} />}
                </i>
              </button>
            );
          })
        )}
      </div>
      <div className="modal-body group-pull-foot">
        <button className="btn btn-primary" style={{ width: '100%' }} disabled={busy || !picked.length} onClick={submit}>
          拉进群{picked.length ? `（${picked.length}）` : ''}
        </button>
      </div>
    </div>
  );
}

function GroupSettings({ group, onClose, onChanged }: { group: GroupInfo; onClose: () => void; onChanged: (g: GroupInfo | null) => void }) {
  const me = useMe();
  const nav = useNavigate();
  const qc = useQueryClient();
  const members = useQuery({ queryKey: ['group-members', group.id], queryFn: () => api<GroupMember[]>(`/groups/${group.id}/members`) });
  const [view, setView] = useState<'info' | 'pull'>('info');
  const [removing, setRemoving] = useState(false);
  const [name, setName] = useState(group.name);
  const [about, setAbout] = useState(group.about);
  const [password, setPassword] = useState('');
  const save = async (body: Record<string, unknown>, done = '已保存') => {
    try {
      const g = await api<GroupInfo>(`/groups/${group.id}`, { method: 'PATCH', body });
      onChanged(g);
      qc.invalidateQueries({ queryKey: ['groups'] });
      toast(done);
      return true;
    } catch (e) {
      toast((e as Error).message, 'error');
      return false;
    }
  };
  const leave = async () => {
    if (!confirm(group.owner ? '退出后群主会交给最早入群的成员。确定退出？' : '确定退出这个群？')) return;
    try {
      await api(`/groups/${group.id}/members/${me.id}`, { method: 'DELETE' });
      qc.invalidateQueries({ queryKey: ['groups'] });
      qc.invalidateQueries({ queryKey: ['dm-unread'] });
      nav('/messages');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const dissolve = async () => {
    if (!confirm('解散后所有消息和图片都会删除，不能恢复。确定解散？')) return;
    try {
      await api(`/groups/${group.id}`, { method: 'DELETE' });
      qc.invalidateQueries({ queryKey: ['groups'] });
      nav('/messages');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const kick = async (m: GroupMember) => {
    if (!confirm(`把 ${m.displayName} 移出群聊？移出后对方不能再用群号加回来（你可以再把他拉回来）。`)) return;
    try {
      await api(`/groups/${group.id}/members/${m.id}`, { method: 'DELETE' });
      members.refetch();
      onChanged({ ...group, memberCount: group.memberCount - 1 });
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const list = members.data ?? [];
  const avatarInput = useRef<HTMLInputElement>(null);
  const [crop, setCrop] = useState<File | null>(null);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const uploadAvatar = async (file: File) => {
    setCrop(null);
    setAvatarBusy(true);
    try {
      // 先上传，再交给服务器审核；没过审会直接报错
      await save({ avatar: await uploadImage(file) }, '群头像已更换');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setAvatarBusy(false);
    }
  };
  const avatarPicker = group.owner && (
    <>
      <input
        ref={avatarInput}
        type="file"
        accept="image/*"
        hidden
        aria-label="选择群头像图片"
        onChange={(e) => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = '';
          if (file) setCrop(file);
        }}
      />
      {crop && (
        <ImageCropper file={crop} title="裁剪群头像" aspect={1} round output={{ width: 512, height: 512 }} onCancel={() => setCrop(null)} onDone={uploadAvatar} />
      )}
    </>
  );

  if (view === 'pull') {
    return (
      <Modal title="拉人进群" onClose={onClose} className="group-settings">
        <button className="btn btn-text sm group-back" onClick={() => setView('info')}>
          <ArrowLeft size={15} /> 返回群聊信息
        </button>
        <PullMembers
          group={group}
          memberIds={new Set(list.map((m) => m.id))}
          onDone={(added) => {
            if (!added) return;
            members.refetch();
            onChanged({ ...group, memberCount: group.memberCount + added });
            setView('info');
          }}
        />
      </Modal>
    );
  }

  return (
    <Modal title="群聊信息" onClose={onClose} className="group-settings">
      {avatarPicker}
      <div className="group-info-head">
        {group.owner ? (
          <button className="group-ava-edit" onClick={() => avatarInput.current?.click()} disabled={avatarBusy} aria-label="更换群头像" title="更换群头像">
            <GroupAvatar name={group.name} avatar={group.avatar} size="md" />
            <i>{avatarBusy ? <Clock size={12} /> : <Camera size={12} />}</i>
          </button>
        ) : (
          <GroupAvatar name={group.name} avatar={group.avatar} size="md" />
        )}
        <div style={{ minWidth: 0 }}>
          <b className="ellipsis">{group.name}</b>
          <span className="muted small">
            群号 {group.id} · {group.memberCount} 人{group.hasPassword ? ' · 有入群密码' : ''}
          </span>
        </div>
      </div>

      <section className="group-section">
        <h3 className="group-section-title">
          <Users size={16} /> 成员（{list.length || group.memberCount}）
          {removing && <span className="muted small">点头像移出</span>}
        </h3>
        {members.isPending ? (
          <Spinner />
        ) : (
          <div className="group-grid">
            {list.map((m) =>
              removing && m.id !== me.id ? (
                <button key={m.id} className="group-tile removable" onClick={() => kick(m)} aria-label={`移出 ${m.displayName}`}>
                  <span className="group-tile-ava">
                    <Avatar src={m.avatar} name={m.displayName} size={48} decoration={m.avatarDecoration} />
                    <i className="group-tile-x">
                      <Minus size={12} strokeWidth={3} />
                    </i>
                  </span>
                  <span className="ellipsis">{m.displayName}</span>
                </button>
              ) : (
                <Link key={m.id} to={`/u/${m.username}`} className="group-tile" onClick={onClose}>
                  <span className="group-tile-ava">
                    <Avatar src={m.avatar} name={m.displayName} size={48} decoration={m.avatarDecoration} />
                    {m.owner && (
                      <i className="group-tile-crown" title="群主">
                        <Crown size={11} />
                      </i>
                    )}
                  </span>
                  <span className="ellipsis">{m.displayName}</span>
                </Link>
              ),
            )}
            {!removing && (
              <button className="group-tile" onClick={() => setView('pull')} aria-label="拉人进群">
                <span className="group-tile-add">
                  <Plus size={22} />
                </span>
                <span>拉人</span>
              </button>
            )}
            {group.owner && list.length > 1 && (
              <button className="group-tile" onClick={() => setRemoving((v) => !v)} aria-label={removing ? '完成' : '移出成员'}>
                <span className={`group-tile-add ${removing ? 'on' : ''}`}>{removing ? <Check size={22} /> : <Minus size={22} />}</span>
                <span>{removing ? '完成' : '移出'}</span>
              </button>
            )}
          </div>
        )}
      </section>

      <section className="group-section group-form">
        <h3 className="group-section-title">
          <Settings size={16} /> 群管理
        </h3>
        <div className="group-invite">
          <span>
            群号 <b>{group.id}</b>
            {group.hasPassword ? ' · 已设密码' : ' · 没设密码，知道群号就能进'}
          </span>
          <button className="btn btn-outline sm" onClick={() => navigator.clipboard.writeText(inviteLink(group.id)).then(() => toast('邀请链接已复制'))}>
            <Copy size={15} /> 复制邀请链接
          </button>
        </div>
        {group.owner ? (
          <>
            <div className="group-row-btns">
              <button className="btn btn-outline sm" disabled={avatarBusy} onClick={() => avatarInput.current?.click()}>
                <Camera size={15} /> {group.avatar ? '更换群头像' : '上传群头像'}
              </button>
              {group.avatar && (
                <button className="btn btn-text sm" disabled={avatarBusy} onClick={() => save({ avatar: null }, '已恢复默认头像')}>
                  恢复默认
                </button>
              )}
            </div>
            <Field label="群名" maxLength={30} counter value={name} onChange={setName} />
            <Field label="群简介" multiline maxLength={200} counter value={about} onChange={setAbout} />
            <button
              className="btn btn-primary sm"
              disabled={!name.trim() || (name.trim() === group.name && about.trim() === group.about)}
              onClick={() => save({ name: name.trim(), about: about.trim() })}
            >
              保存群资料
            </button>
            <Field label={group.hasPassword ? '新的入群密码' : '设置入群密码'} type="password" maxLength={32} value={password} onChange={setPassword} hint="4–32 位；改密码不影响已经在群里的人，拉人进群不需要密码" />
            <div className="group-row-btns">
              <button className="btn btn-primary sm" disabled={password.length < 4} onClick={async () => (await save({ password }, '密码已更新')) && setPassword('')}>
                {group.hasPassword ? '修改密码' : '设置密码'}
              </button>
              {group.hasPassword && (
                <button className="btn btn-outline sm" onClick={() => save({ password: null }, '已取消密码')}>
                  取消密码
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            {group.about && <p className="group-about-text">{group.about}</p>}
            <p className="muted small">群名、简介和入群密码由群主管理。</p>
          </>
        )}
        <div className="group-danger">
          <button className="btn btn-outline sm danger" onClick={leave}>
            <LogOut size={15} /> 退出群聊
          </button>
          {group.owner && (
            <button className="btn btn-outline sm danger" onClick={dissolve}>
              <Trash2 size={15} /> 解散群聊
            </button>
          )}
        </div>
      </section>
    </Modal>
  );
}

/* ---------- 群聊对话 ---------- */

type Ctx = { id: number; x: number; y: number } | null;

export function GroupChatView({ groupId }: { groupId: number }) {
  const me = useMe();
  const qc = useQueryClient();
  const nav = useNavigate();
  const [group, setGroup] = useState<GroupInfo | null>(null);
  const [msgs, setMsgs] = useState<LocalMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [notMember, setNotMember] = useState(false);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const [settings, setSettings] = useState(false);
  const [ctx, setCtx] = useState<Ctx>(null);
  const [reporting, setReporting] = useState<GroupMessage | null>(null);
  const [reload, setReload] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const emojiRange = useRef<[number, number] | null>(null);
  const localId = useRef(0);
  const stick = useRef(true);
  const prepend = useRef<{ height: number; top: number } | null>(null);
  const loadingOlder = useRef(false);
  const pollCursor = useRef(0);

  const markRead = useCallback(
    (upTo: number) => {
      if (upTo <= 0) return;
      api(`/groups/${groupId}/read`, { body: { upTo } })
        .then(() => {
          qc.invalidateQueries({ queryKey: ['dm-unread'] });
          qc.invalidateQueries({ queryKey: ['groups'] });
        })
        .catch(() => {});
    },
    [groupId, qc],
  );

  useEffect(() => {
    let alive = true;
    stick.current = true;
    setLoading(true);
    setNotMember(false);
    api<GroupMessagesPage>(`/groups/${groupId}/messages`)
      .then((r) => {
        if (!alive) return;
        pollCursor.current = r.messages.at(-1)?.id ?? 0;
        setGroup(r.group);
        setMsgs(r.messages);
        setHasMore(r.hasMore);
        setLoading(false);
        markRead(pollCursor.current);
      })
      .catch((e) => {
        if (!alive) return;
        if ((e as { status?: number }).status === 404 && /不在/.test((e as Error).message)) setNotMember(true);
        else setError((e as Error).message);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [groupId, markRead, reload]);

  useEffect(() => {
    if (loading || error || notMember) return;
    let alive = true;
    let polling = false;
    const tick = async () => {
      if (polling || document.visibilityState === 'hidden') return;
      polling = true;
      try {
        const r = await api<GroupMessagesPage>(`/groups/${groupId}/messages?after=${pollCursor.current}`);
        if (!alive) return;
        setGroup(r.group);
        if (r.removed.length) {
          const removed = new Map(r.removed.map((x) => [x.id, x.moderated]));
          setMsgs((m) =>
            m.some((x) => removed.has(x.id) && !x.deleted)
              ? m.map((x) => (removed.has(x.id) && !x.deleted ? { ...x, deleted: true, moderated: removed.get(x.id)!, content: '', images: [] } : x))
              : m,
          );
        }
        if (r.messages.length) {
          pollCursor.current = r.messages.at(-1)!.id;
          setMsgs((m) => merge(m, r.messages));
          if (r.messages.some((x) => x.sender?.id !== me.id)) markRead(pollCursor.current);
        }
      } catch (e) {
        // 被移出或群解散了
        if ((e as { status?: number }).status === 404 && alive) {
          toast((e as Error).message, 'error');
          qc.invalidateQueries({ queryKey: ['groups'] });
          nav('/messages');
        }
      } finally {
        polling = false;
      }
    };
    const t = setInterval(tick, 2500);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [groupId, loading, error, notMember, me.id, markRead, nav, qc]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (prepend.current != null) {
      el.scrollTop = prepend.current.top + el.scrollHeight - prepend.current.height;
      prepend.current = null;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [msgs, loading]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !('ResizeObserver' in window)) return;
    const observer = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [loading, error]);

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft]);

  useEscape(() => setCtx(null), ctx !== null);
  useEffect(() => {
    if (!ctx) return;
    const close = () => setCtx(null);
    window.addEventListener('pointerdown', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [ctx]);

  useEffect(() => {
    if (group) document.title = `${group.name} · 校墙`;
  }, [group]);

  const onScroll = async () => {
    const el = scroller.current!;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (el.scrollTop < 120 && hasMore && !loadingOlder.current && msgs.length) {
      loadingOlder.current = true;
      try {
        const first = msgs.find((m) => m.id > 0)?.id ?? 0;
        const r = await api<GroupMessagesPage>(`/groups/${groupId}/messages?before=${first}`);
        prepend.current = { height: el.scrollHeight, top: el.scrollTop };
        setHasMore(r.hasMore);
        setMsgs((m) => merge(m, r.messages));
      } finally {
        loadingOlder.current = false;
      }
    }
  };

  const send = async (retry?: LocalMessage) => {
    const text = retry ? retry.content : draft.trim();
    const attachments = retry ? retry.localImages : files;
    if (!text && !attachments?.length) return;
    if (!retry) {
      setDraft('');
      setFiles([]);
      emojiRange.current = null;
    }
    const temp: LocalMessage = {
      id: retry?.id ?? --localId.current,
      kind: 'text',
      sender: me,
      content: text,
      images: [],
      localImages: attachments?.length ? attachments : undefined,
      deleted: false,
      moderated: false,
      blocked: false,
      createdAt: retry?.createdAt ?? Date.now(),
      pending: true,
    };
    stick.current = true;
    setMsgs((m) => (retry ? m.map((x) => (x.id === retry.id ? temp : x)) : [...m, temp]));
    try {
      let form: FormData | undefined;
      if (attachments?.length) {
        form = new FormData();
        form.set('content', text);
        for (const file of attachments) form.append('images', file);
      }
      const real = await api<GroupMessage>(`/groups/${groupId}/messages`, form ? { form } : { body: { content: text } });
      setMsgs((m) => merge(m.filter((x) => x.id !== temp.id), [real]));
      qc.invalidateQueries({ queryKey: ['groups'] });
    } catch (e) {
      setMsgs((m) => m.map((x) => (x.id === temp.id ? { ...x, pending: false, failed: true } : x)));
      toast((e as Error).message, 'error');
    }
  };

  const chooseImages = (e: ChangeEvent<HTMLInputElement>) => {
    const chosen = Array.from(e.currentTarget.files ?? []);
    e.currentTarget.value = '';
    const accepted = chosen.filter((file) => DM_IMAGE_TYPES.includes(file.type) && file.size > 0 && file.size <= DM_IMAGE_MAX_BYTES);
    const slots = DM_IMAGE_LIMIT - files.length;
    if (accepted.length) setFiles([...files, ...accepted.slice(0, slots)]);
    if (accepted.length < chosen.length) toast('请选择不超过 8 MiB 的 JPG、PNG、WebP 或 GIF 图片', 'error');
    if (accepted.length > slots) toast(`每条消息最多可发 ${DM_IMAGE_LIMIT} 张图片`, 'error');
  };

  const recall = async (m: GroupMessage) => {
    setCtx(null);
    const mine = m.sender?.id === me.id;
    if (!confirm(mine ? '撤回这条消息？' : `删除 ${m.sender?.displayName} 的这条消息？`)) return;
    try {
      await api(`/groups/${groupId}/messages/${m.id}`, { method: 'DELETE' });
      setMsgs((l) => l.map((x) => (x.id === m.id ? { ...x, deleted: true, content: '', images: [] } : x)));
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const openCtx = (e: MouseEvent, m: LocalMessage) => {
    if (m.kind !== 'text' || m.deleted || m.pending || m.failed) return;
    e.preventDefault();
    setCtx({ id: m.id, x: Math.min(e.clientX, window.innerWidth - 180), y: Math.min(e.clientY, window.innerHeight - 110) });
  };
  const contextMessage = ctx ? msgs.find((m) => m.id === ctx.id && !m.deleted) : undefined;

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };
  const insertEmoji = (emoji: string) => {
    const el = input.current;
    if (!el) return;
    const [start, end] = emojiRange.current ?? [el.selectionStart, el.selectionEnd];
    emojiRange.current = null;
    if (el.value.length - (end - start) + emoji.length > MESSAGE_MAX_LENGTH) return;
    el.setRangeText(emoji, start, end, 'end');
    setDraft(el.value);
  };

  if (notMember) return <JoinCard id={groupId} onJoined={() => (qc.invalidateQueries({ queryKey: ['groups'] }), setReload((n) => n + 1))} />;

  if (error) {
    return (
      <section className="dm-chat">
        <header className="dm-chat-head">
          <button className="icon-btn dm-back" onClick={() => nav('/messages')} aria-label="返回">
            <ArrowLeft size={20} />
          </button>
        </header>
        <Empty title="打不开这个群">{error}</Empty>
      </section>
    );
  }

  const canSend = !loading && (!!draft.trim() || files.length > 0);

  return (
    <section className="dm-chat">
      <header className="dm-chat-head">
        <button className="icon-btn dm-back" onClick={() => nav('/messages')} aria-label="返回聊天列表">
          <ArrowLeft size={20} />
        </button>
        {group && (
          <button className="dm-peer group-head" onClick={() => setSettings(true)}>
            <GroupAvatar name={group.name} avatar={group.avatar} />
            <span style={{ minWidth: 0 }}>
              <span className="name">
                <span className="ellipsis">{group.name}</span>
                {group.hasPassword && <Lock size={13} className="muted" aria-label="有入群密码" />}
              </span>
              <span className="dm-status">{group.memberCount} 位成员</span>
            </span>
          </button>
        )}
        {group && (
          <button className="icon-btn" style={{ marginLeft: 'auto' }} onClick={() => setSettings(true)} aria-label="群聊信息" title="群聊信息">
            <Settings size={20} />
          </button>
        )}
      </header>

      <div className="dm-scroll" ref={scroller} onScroll={onScroll}>
        {loading ? (
          <Spinner />
        ) : (
          <div className="dm-msgs">
            {hasMore && <Spinner size={22} />}
            {runs(msgs).map((run) => {
              const head = msgs[run[0]];
              const prevMsg = msgs[run[0] - 1];
              const day = (!prevMsg || dayKey(prevMsg.createdAt) !== dayKey(head.createdAt)) && (
                <div className="dm-day">
                  <span>{dayLabel(head.createdAt)}</span>
                </div>
              );
              if (head.kind === 'system') {
                return (
                  <Fragment key={head.id}>
                    {day}
                    <div className="group-system">
                      <span>{head.content}</span>
                    </div>
                  </Fragment>
                );
              }
              const sender = head.sender;
              const theirs = sender?.id !== me.id;
              const bubbles = run.map((i, k) => {
                const m = msgs[i];
                const mine = !theirs;
                const first = k === 0;
                const last = k === run.length - 1;
                const jumbo = !m.deleted && !m.blocked && !(m.localImages ?? m.images).length ? jumboEmoji(m.content) : null;
                return (
                  <div
                    key={m.id}
                    className={`dm-bubble ${mine ? 'mine' : 'theirs'} ${first ? 'first' : ''} ${last ? 'last' : ''} ${m.deleted ? 'deleted' : ''} ${m.pending ? 'pending' : ''} ${jumbo ? 'jumbo' : ''}`}
                    onContextMenu={(e) => openCtx(e, m)}
                  >
                    {theirs && first && sender && (
                      <span className="group-sender" data-admin={sender.role === 'admin' || undefined}>
                        {sender.displayName}
                        {sender.id === group?.ownerId && <Crown size={11} aria-label="群主" />}
                      </span>
                    )}
                    {m.deleted ? (
                      m.moderated ? (
                        <span className="dm-text">
                          <ShieldAlert size={14} /> 这条消息没有通过审核，已被系统撤回
                        </span>
                      ) : (
                        <span className="dm-text">
                          <Undo2 size={14} /> 消息已撤回
                        </span>
                      )
                    ) : m.blocked ? (
                      <span className="dm-text muted">
                        <i>你已拉黑这位同学，消息不显示</i>
                      </span>
                    ) : (
                      <>
                        {!!(m.localImages ?? m.images).length && (
                          <div className="dm-image-grid" data-single={(m.localImages ?? m.images).length === 1 || undefined}>
                            {(m.localImages ?? m.images).map((source, index) => (
                              <DmImage key={index} source={source} number={index + 1} />
                            ))}
                          </div>
                        )}
                        {jumbo ? <JumboEmoji list={jumbo} /> : m.content && <PlainText text={m.content} />}
                      </>
                    )}
                    <span className="dm-meta">
                      {hm(m.createdAt)}
                      {mine &&
                        (m.failed ? (
                          <button className="dm-retry" onClick={() => send(m)} title="发送失败，点击重试" aria-label="重试">
                            <AlertCircle size={14} />
                          </button>
                        ) : m.pending ? (
                          <Clock size={13} />
                        ) : null)}
                      {(mine || group?.owner) && !m.deleted && !m.pending && !m.failed && !!m.images.length && (
                        <button type="button" className="dm-image-recall" onClick={() => recall(m)} aria-label="撤回图片消息" title={mine ? '撤回消息' : '删除消息'}>
                          <Undo2 size={15} />
                        </button>
                      )}
                    </span>
                  </div>
                );
              });
              return (
                <Fragment key={head.id}>
                  {day}
                  {theirs && sender ? (
                    <div className="dm-run">
                      <Link to={`/u/${sender.username}`} className="dm-run-ava" aria-label={sender.displayName}>
                        <Avatar src={sender.avatar} name={sender.displayName} size={32} decoration={sender.avatarDecoration} />
                      </Link>
                      <div className="dm-run-col">{bubbles}</div>
                    </div>
                  ) : (
                    bubbles
                  )}
                </Fragment>
              );
            })}
          </div>
        )}
      </div>

      <form
        className="dm-compose"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSend) send();
        }}
      >
        {files.length > 0 && (
          <div className="dm-draft-images" aria-label="待发送图片">
            {files.map((file, index) => (
              <DmImage key={index} source={file} number={index + 1} onRemove={() => setFiles((list) => list.filter((_, i) => i !== index))} />
            ))}
          </div>
        )}
        <div className="dm-compose-row">
          <input ref={fileInput} type="file" accept={DM_IMAGE_TYPES.join(',')} multiple hidden onChange={chooseImages} />
          <button
            type="button"
            className="icon-btn accent"
            disabled={loading || files.length >= DM_IMAGE_LIMIT}
            onClick={() => fileInput.current?.click()}
            aria-label="添加图片"
            title="添加图片"
          >
            <ImagePlus size={20} />
          </button>
          <EmojiPicker
            className="icon-btn accent"
            disabled={loading}
            onOpen={() => {
              const el = input.current;
              if (el) emojiRange.current = [el.selectionStart, el.selectionEnd];
            }}
            onPick={insertEmoji}
          />
          <textarea
            ref={input}
            rows={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKey}
            placeholder="发消息…"
            aria-label="消息"
            maxLength={MESSAGE_MAX_LENGTH}
            disabled={loading}
          />
          <button className={`dm-send ${canSend ? 'ready' : ''}`} disabled={!canSend} aria-label="发送" title="发送（Enter）">
            <Send size={20} />
          </button>
        </div>
      </form>

      {ctx && contextMessage && (
        <div className="menu dm-ctx" style={{ left: ctx.x, top: ctx.y }} onPointerDown={(e) => e.stopPropagation()} role="menu">
          {contextMessage.content && (
            <button
              onClick={() => {
                navigator.clipboard.writeText(contextMessage.content).then(() => toast('已复制'));
                setCtx(null);
              }}
            >
              <Copy size={17} /> 复制
            </button>
          )}
          {(contextMessage.sender?.id === me.id || group?.owner) && (
            <button className="danger" onClick={() => recall(contextMessage)}>
              <Trash2 size={17} /> {contextMessage.sender?.id === me.id ? '撤回' : '删除'}
            </button>
          )}
          {contextMessage.sender && contextMessage.sender.id !== me.id && (
            <button
              onClick={() => {
                setReporting(contextMessage);
                setCtx(null);
              }}
            >
              <Flag size={17} /> 举报
            </button>
          )}
        </div>
      )}
      {reporting?.sender && (
        <ReportDialog
          targetType="user"
          targetId={reporting.sender.id}
          title="举报群聊消息"
          context={`群聊「${group?.name ?? ''}」（群号 ${groupId}）里 ${reporting.sender.displayName} 发的消息：${reporting.content.slice(0, 120) || (reporting.images.length ? `[${reporting.images.length} 张图片]` : '（已拉黑，看不到内容）')}${reporting.content && reporting.images.length ? ` [+${reporting.images.length} 张图片]` : ''}`}
          onClose={() => setReporting(null)}
        />
      )}

      {settings && group && (
        <GroupSettings
          group={group}
          onClose={() => setSettings(false)}
          onChanged={(g) => g && setGroup(g)}
        />
      )}
    </section>
  );
}
