/**
 * 吧的频道：频道栏（吧首页公告下面）和频道管理（吧主、吧务）。
 * 默认的「帖子」区不算频道，永远在最前面；论坛频道在吧首页里切换，文字频道打开聊天页。
 */
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Hash, LayoutList, Lock, Megaphone, MessageSquareText, Pencil, Plus, Settings2, Trash2, UserMinus } from 'lucide-react';
import { Avatar, Field, Modal, Spinner, Switch, toast } from '../components/ui';
import { api, type BoardChannel, type BoardDetail, type User } from '../lib/api';
import { useMe } from '../lib/auth';
import './channels.css';

export const channelIcon = (c: Pick<BoardChannel, 'kind' | 'locked'>, size = 16) =>
  c.locked ? <Megaphone size={size} aria-hidden /> : c.kind === 'text' ? <Hash size={size} aria-hidden /> : <MessageSquareText size={size} aria-hidden />;

/** 公告下面的一排频道。current：正在看的论坛频道 id（null 是默认帖子区） */
export function ChannelBar({ b, current, onSelect }: { b: BoardDetail; current: number | null; onSelect: (id: number | null) => void }) {
  const [managing, setManaging] = useState(false);
  const channels = b.channels ?? [];
  const manager = !!b.myRole;
  if (!channels.length && !manager) return null;
  return (
    <>
      <nav className="channel-bar" aria-label="频道">
        <button className={`channel-chip${current === null ? ' on' : ''}`} onClick={() => onSelect(null)} aria-current={current === null || undefined}>
          <LayoutList size={16} aria-hidden /> 帖子
        </button>
        {channels.map((c) =>
          c.kind === 'text' ? (
            <Link key={c.id} to={`/b/${b.slug}/chat/${c.id}`} className={`channel-chip${c.unread ? ' unread' : ''}`} title={c.topic || undefined}>
              {channelIcon(c)} {c.name}
              {c.private && <Lock size={12} className="channel-lock" aria-label="私密" />}
              {c.unread && <i className="channel-dot" aria-label="有新消息" />}
            </Link>
          ) : (
            <button
              key={c.id}
              className={`channel-chip${current === c.id ? ' on' : ''}`}
              onClick={() => onSelect(c.id)}
              aria-current={current === c.id || undefined}
              title={c.topic || undefined}
            >
              {channelIcon(c)} {c.name}
              {c.private && <Lock size={12} className="channel-lock" aria-label="私密" />}
            </button>
          ),
        )}
        {manager && (
          <button className="channel-chip manage" onClick={() => setManaging(true)} aria-label="管理频道" title="管理频道">
            {channels.length ? <Settings2 size={16} /> : <><Plus size={16} /> 加频道</>}
          </button>
        )}
      </nav>
      {managing && <ChannelsModal b={b} onClose={() => setManaging(false)} />}
    </>
  );
}

/** 当前频道的说明（论坛频道） */
export function ChannelIntro({ c }: { c: BoardChannel }) {
  if (!c.topic && !c.private && !c.locked) return null;
  return (
    <div className="channel-intro">
      {channelIcon(c, 18)}
      <div>
        <b>{c.name}</b>
        {c.topic && <p>{c.topic}</p>}
        <p className="muted small">
          {[c.private && '私密频道：只有吧主、吧务和被加进来的同学能看到，帖子不会上首页', c.locked && '只有吧主和吧务能发帖'].filter(Boolean).join('；')}
        </p>
      </div>
    </div>
  );
}

/* ---------- 管理频道 ---------- */

function ChannelsModal({ b, onClose }: { b: BoardDetail; onClose: () => void }) {
  const me = useMe();
  const qc = useQueryClient();
  const [editing, setEditing] = useState<BoardChannel | 'new' | null>(null);
  const [busy, setBusy] = useState(false);
  const channels = b.channels ?? [];
  const canDelete = b.myRole === 'owner' || me.role === 'admin';
  const refresh = () => qc.invalidateQueries({ queryKey: ['board', b.slug] });

  const move = async (i: number, d: -1 | 1) => {
    const ids = channels.map((c) => c.id);
    [ids[i], ids[i + d]] = [ids[i + d], ids[i]];
    setBusy(true);
    try {
      await api(`/boards/${b.slug}/channels/order`, { method: 'PUT', body: { ids } });
      await refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const remove = async (c: BoardChannel) => {
    const what = c.kind === 'text'
      ? '频道里的聊天记录会一起删掉。'
      : c.private
        ? '这是私密频道，里面的帖子会一起删掉（不会变成公开的）。'
        : '里面的帖子会移回默认的「帖子」区。';
    if (!confirm(`删除频道「${c.name}」？${what}删除后不能恢复。`)) return;
    setBusy(true);
    try {
      await api(`/boards/${b.slug}/channels/${c.id}`, { method: 'DELETE' });
      toast('已删除频道');
      qc.invalidateQueries({ queryKey: ['board-posts', b.slug] });
      await refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    return <ChannelForm b={b} channel={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onDone={refresh} />;
  }
  return (
    <Modal title="频道" onClose={onClose} className="channels-modal">
      <div className="modal-body">
        <p className="muted small">
          像 Discord 的频道：<b>论坛频道</b>里发帖子，<b>文字频道</b>里直接聊天。私密频道只有吧主、吧务和你加进来的同学能看到，内容不会上首页。
          文字频道不做内容审核，有问题靠吧务删除和同学举报。
        </p>
        <div className="channel-rows">
          <div className="channel-row fixed">
            <LayoutList size={16} aria-hidden />
            <span className="grow">
              <b>帖子</b>
              <small className="muted">默认的帖子区，不能删</small>
            </span>
          </div>
          {channels.map((c, i) => (
            <div className="channel-row" key={c.id}>
              {channelIcon(c)}
              <span className="grow">
                <b>{c.name}</b>
                <small className="muted">
                  {[c.kind === 'text' ? '文字' : '论坛', c.private && `私密 · ${c.memberCount} 人`, c.locked && '仅吧务发言'].filter(Boolean).join(' · ')}
                </small>
              </span>
              <button className="icon-btn" disabled={busy || i === 0} onClick={() => move(i, -1)} aria-label="上移">
                <ArrowUp size={16} />
              </button>
              <button className="icon-btn" disabled={busy || i === channels.length - 1} onClick={() => move(i, 1)} aria-label="下移">
                <ArrowDown size={16} />
              </button>
              <button className="icon-btn" disabled={busy} onClick={() => setEditing(c)} aria-label={`编辑 ${c.name}`}>
                <Pencil size={16} />
              </button>
              {canDelete && (
                <button className="icon-btn danger" disabled={busy} onClick={() => remove(c)} aria-label={`删除 ${c.name}`}>
                  <Trash2 size={16} />
                </button>
              )}
            </div>
          ))}
        </div>
        <button className="btn btn-primary" onClick={() => setEditing('new')} disabled={channels.length >= 20}>
          <Plus size={16} /> 新建频道
        </button>
        {channels.length >= 20 && <p className="muted small">一个吧最多 20 个频道。</p>}
      </div>
    </Modal>
  );
}

function ChannelForm({ b, channel, onClose, onDone }: { b: BoardDetail; channel: BoardChannel | null; onClose: () => void; onDone: () => void }) {
  const nav = useNavigate();
  const [kind, setKind] = useState<'forum' | 'text'>(channel?.kind ?? 'forum');
  const [name, setName] = useState(channel?.name ?? '');
  const [topic, setTopic] = useState(channel?.topic ?? '');
  const [priv, setPriv] = useState(channel?.private ?? false);
  const [locked, setLocked] = useState(channel?.locked ?? false);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (channel && channel.private && !priv && !confirm('改成公开频道？以后所有能进这个吧的同学都能看到里面的内容（以前的帖子仍然不上首页）。')) return;
    setBusy(true);
    try {
      const body = { name: name.trim(), topic: topic.trim(), private: priv, locked };
      const c = channel
        ? await api<BoardChannel>(`/boards/${b.slug}/channels/${channel.id}`, { method: 'PATCH', body })
        : await api<BoardChannel>(`/boards/${b.slug}/channels`, { body: { ...body, kind } });
      onDone();
      toast(channel ? '已保存' : '已建好频道');
      if (!channel && c && kind === 'text') nav(`/b/${b.slug}/chat/${c.id}`);
      onClose();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={channel ? `编辑「${channel.name}」` : '新建频道'} onClose={onClose} className="channels-modal">
      <div className="modal-body channel-form">
        {!channel && (
          <div className="radio-list" role="radiogroup" aria-label="频道类型">
            <h4 className="team-h">类型</h4>
            {([
              ['forum', '论坛频道', '发帖子、回帖，和吧里的帖子区一样，可以上首页'],
              ['text', '文字频道', '像群聊一样实时聊天，不做内容审核，靠吧务管理'],
            ] as const).map(([value, label, description]) => (
              <label key={value} className={`radio-item${kind === value ? ' on' : ''}`}>
                <input type="radio" name="kind" checked={kind === value} onChange={() => setKind(value)} />
                <span><b>{label}</b><small className="muted">{description}</small></span>
              </label>
            ))}
          </div>
        )}
        <Field label="频道名" autoFocus maxLength={20} counter value={name} onChange={setName} placeholder={kind === 'text' ? '比如：闲聊' : '比如：作业互助'} />
        <Field label="说明（可不填）" maxLength={100} counter value={topic} onChange={setTopic} />
        <div className="setting-row">
          <span className="grow">
            私密频道
            <span className="muted small">只有吧主、吧务和你加进来的同学能看到；内容不会上首页，帖子不能转发</span>
          </span>
          <Switch on={priv} onChange={setPriv} label="私密频道" />
        </div>
        <div className="setting-row">
          <span className="grow">
            只有吧主和吧务能发言
            <span className="muted small">适合做公告频道；其他人可以看、可以回帖</span>
          </span>
          <Switch on={locked} onChange={setLocked} label="只有吧主和吧务能发言" />
        </div>
        {channel?.private && priv && <ChannelMembers b={b} channel={channel} />}
        {!channel && priv && <p className="muted small">建好之后，在这里编辑频道就能添加成员。</p>}
        <div className="row-actions">
          <button className="btn btn-outline" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className="btn btn-primary" onClick={save} disabled={busy || !name.trim()}>
            {busy ? <Spinner size={16} inline /> : channel ? '保存' : '建频道'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function ChannelMembers({ b, channel }: { b: BoardDetail; channel: BoardChannel }) {
  const qc = useQueryClient();
  const key = ['channel-members', channel.id];
  const q = useQuery({ queryKey: key, queryFn: () => api<User[]>(`/boards/${b.slug}/channels/${channel.id}/members`) });
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const add = async () => {
    const usernames = input.split(/[\s,，、]+/).map((s) => s.trim().replace(/^@/, '')).filter(Boolean);
    if (!usernames.length) return;
    setBusy(true);
    try {
      const r = await api<{ added: number; missing: string[] }>(`/boards/${b.slug}/channels/${channel.id}/members`, { body: { usernames } });
      toast(r.missing.length ? `加了 ${r.added} 人，没找到：${r.missing.join('、')}` : `加了 ${r.added} 人`);
      setInput('');
      qc.invalidateQueries({ queryKey: key });
      qc.invalidateQueries({ queryKey: ['board', b.slug] });
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const remove = async (u: User) => {
    try {
      await api(`/boards/${b.slug}/channels/${channel.id}/members/${u.username}`, { method: 'DELETE' });
      qc.invalidateQueries({ queryKey: key });
      qc.invalidateQueries({ queryKey: ['board', b.slug] });
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return (
    <div className="channel-members">
      <h4 className="team-h">成员（吧主、吧务不用加，本来就能看到）</h4>
      <form
        className="channel-add"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <Field label="用户名，多个用空格隔开" value={input} onChange={setInput} />
        <button className="btn btn-primary" disabled={busy || !input.trim()}>添加</button>
      </form>
      {q.isPending ? (
        <Spinner />
      ) : !q.data?.length ? (
        <p className="muted small">还没有成员。</p>
      ) : (
        q.data.map((u) => (
          <div className="channel-member" key={u.id}>
            <Avatar src={u.avatar} name={u.displayName} size={36} />
            <span className="grow">
              <b>{u.displayName}</b> <span className="muted">@{u.username}</span>
            </span>
            <button className="icon-btn" onClick={() => remove(u)} aria-label={`移出 ${u.displayName}`} title="移出频道">
              <UserMinus size={16} />
            </button>
          </div>
        ))
      )}
    </div>
  );
}
