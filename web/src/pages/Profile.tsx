import { useEffect, useRef, useState, type ChangeEvent, type CSSProperties } from 'react';
import { NameText, ProTags } from '../components/ProName';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarDays, Camera, Flag, GraduationCap, Mail, MoreHorizontal, School, Settings, UserX } from 'lucide-react';
import { LevelBadge } from '../components/Level';
import { Feed } from '../components/Feed';
import { ImageCropper } from '../components/ImageCropper';
import { FollowButton } from '../components/FollowButton';
import { useMediaResource } from '../components/MediaImage';
import { ReportDialog, useBlockToggle } from '../components/Safety';
import { Avatar, Empty, Field, Modal, PostSkeleton, Tabs, toast, toneFor, TopBar, useModalClose, usePopover, Verified } from '../components/ui';
import { api, uploadImage, type CompanionBrief, type Profile as ProfileT, type User } from '../lib/api';
import { CompanionArt } from './Companions';
import { DECORATIONS } from '../lib/decorations';
import { useAuth, useMe } from '../lib/auth';

type Tab = 'posts' | 'replies' | 'likes';


/** 别人主页右上角的 ⋯：举报、拉黑 */
function ProfileMenu({ u }: { u: ProfileT }) {
  const { open, setOpen, ref } = usePopover();
  const [reporting, setReporting] = useState(false);
  const toggleBlock = useBlockToggle();
  return (
    <div ref={ref} className="post-menu profile-menu">
      <button className="icon-btn outlined" onClick={() => setOpen((o) => !o)} aria-label="更多" aria-expanded={open} title="更多">
        <MoreHorizontal size={19} />
      </button>
      {open && (
        <div className="menu" role="menu">
          <button role="menuitem" onClick={() => { setOpen(false); setReporting(true); }}>
            <Flag size={18} /> 举报 @{u.username}
          </button>
          <button role="menuitem" className={u.blocked ? '' : 'danger'} onClick={() => { setOpen(false); void toggleBlock(u, u.blocked); }}>
            <UserX size={18} /> {u.blocked ? '取消拉黑' : `拉黑 @${u.username}`}
          </button>
        </div>
      )}
      {reporting && <ReportDialog targetType="user" targetId={u.id} onClose={() => setReporting(false)} />}
    </div>
  );
}

export function Profile() {
  const { username = '' } = useParams();
  const me = useMe();
  const [tab, setTab] = useState<Tab>('posts');
  const [editing, setEditing] = useState(false);
  // 拉黑了也想看他的帖子时，点「仍然查看」
  const [peek, setPeek] = useState(false);
  const toggleBlock = useBlockToggle();
  const q = useQuery({ queryKey: ['profile', username], queryFn: () => api<ProfileT>(`/users/${username}`) });
  const { url: banner } = useMediaResource(q.data?.banner);
  // 名字滚出视野后，顶栏才显示名字
  const nameRef = useRef<HTMLDivElement>(null);
  const [nameVisible, setNameVisible] = useState(true);
  useEffect(() => {
    const el = nameRef.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setNameVisible(e.isIntersecting), { rootMargin: '-60px 0px 0px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [q.isSuccess]);

  if (q.isPending) return <><TopBar back title="个人主页" /><div className="banner" /><PostSkeleton n={3} /></>;
  if (q.isError) return <><TopBar back title="个人主页" /><Empty title="没有这个用户">换个用户名搜搜看。</Empty></>;
  const u = q.data;
  const isMe = u.id === me.id;
  const joined = new Date(u.createdAt);

  return (
    <>
      <TopBar
        back
        title={u.displayName}
        sub={`${u.postsCount} 帖`}
        titleHidden={nameVisible}
        right={
          isMe && (
            <Link to="/settings" className="icon-btn mobile-only" aria-label="设置">
              <Settings size={20} />
            </Link>
          )
        }
      />
      <div
        className="banner"
        style={
          banner
            ? { backgroundImage: `url(${banner})` }
            : ({ '--tone': toneFor(u.username) } as CSSProperties)
        }
      />
      <div className="profile-head">
        <div className="profile-actions">
          {isMe ? (
            <button className="btn btn-outline" onClick={() => setEditing(true)}>
              编辑资料
            </button>
          ) : (
            <>
              <ProfileMenu u={u} />
              {u.blocked ? (
                <button className="btn btn-outline blocked-btn" onClick={() => void toggleBlock(u, true)} aria-label="已拉黑，点击取消拉黑">
                  <span>已拉黑</span>
                  <span>取消拉黑</span>
                </button>
              ) : (
                <>
                  <Link to={`/messages/${u.username}`} className="icon-btn outlined" aria-label="发私信" title="发私信">
                    <Mail size={19} />
                  </Link>
                  <FollowButton username={u.username} initial={u.isFollowing} />
                </>
              )}
            </>
          )}
        </div>
        <div className="profile-avatar avatar" style={{ width: 'min(134px, 25vw)', height: 'min(134px, 25vw)' }}>
          <Avatar src={u.avatar} name={u.displayName} size={134} decoration={u.avatarDecoration} original />
        </div>
        <div className="profile-name" ref={nameRef}>
          <span data-admin={u.role === 'admin' || undefined}><NameText user={u} /></span>
          <Verified user={u} size={22} />
          {u.role === 'admin' && <span className="tag">管理员</span>}
          {u.role === 'bot' && <span className="tag bot">{u.appBot ? '机器人' : 'AI'}</span>}
          <ProTags user={u} />
        </div>
        <div className="muted">
          <span data-admin={u.role === 'admin' || undefined}>@{u.username}</span>
          {u.followsYou && <span className="follows-you">关注了你</span>}
        </div>
        {u.bio && <div className="content" style={{ marginTop: 10 }}>{u.bio}</div>}
        {u.botOwner && (
          <div className="profile-bot muted">
            机器人 · 由 <Link to={`/u/${u.botOwner.username}`}>{u.botOwner.display_name}</Link> 创建 ·{' '}
            <Link to={`/messages/${u.username}`}>私聊它</Link>
            {u.companion && <> · <Link to={`/c/${u.username}`}>伙伴页</Link></>}
          </div>
        )}
        <div className="profile-meta">
          {u.verified && (
            <span className="verified-line">
              <Verified user={u} size={16} /> {u.verifiedNote ? `已认证 · ${u.verifiedNote}` : '已认证'}
            </span>
          )}
          {u.className && (
            <span>
              <School size={16} /> {u.className}
            </span>
          )}
          {u.gradYear && (
            <span>
              <GraduationCap size={16} /> {u.gradYear} 届
            </span>
          )}
          <span>
            <CalendarDays size={16} /> {joined.getFullYear()}年{joined.getMonth() + 1}月加入
          </span>
        </div>
        {u.boardLevels?.length > 0 && (
          <div className="profile-levels" aria-label="吧等级">
            {u.boardLevels.map((b) => (
              <Link key={b.slug} to={`/b/${b.slug}`} className="profile-level" title={`${b.name}吧 ${b.level} 级 · ${b.title} · 经验 ${b.exp}`}>
                <LevelBadge level={b.level} title={b.title} compact />
                <span className="ellipsis">{b.name}</span>
              </Link>
            ))}
          </div>
        )}
        {u.role !== 'bot' && <ProfileCompanions username={u.username} isMe={isMe} />}
        <div className="profile-stats">
          <Link to={`/u/${u.username}/following`}>
            <b>{u.following}</b> 正在关注
          </Link>
          <Link to={`/u/${u.username}/followers`}>
            <b>{u.followers}</b> 关注者
          </Link>
        </div>
      </div>
      <div style={{ borderBottom: '1px solid var(--line)' }}>
        <Tabs
          value={tab}
          onChange={setTab}
          items={[
            ['posts', '帖子'],
            ['replies', '回复'],
            ['likes', '喜欢'],
          ]}
        />
      </div>
      {u.blocked && !peek && tab !== 'likes' ? (
        <Empty title={`你已拉黑 @${u.username}`} action={<button className="btn btn-outline" onClick={() => setPeek(true)}>仍然查看帖子</button>}>
          对方不能回复、赞你的帖子，也不能关注你、给你发私信；你在时间线里也不会再看到他。
        </Empty>
      ) : (
        <Feed
          key={`${username}-${tab}-${peek}`}
          queryKey={['user-posts', username, tab, peek]}
          path={`/users/${username}/posts?tab=${tab}${peek ? '&blocked=1' : ''}`}
          empty={<Empty title={tab === 'likes' ? '还没有喜欢过帖子' : tab === 'replies' ? '还没有回复过' : '还没有发过帖子'} />}
        />
      )}
      {isMe && editing && <EditProfile user={u} onClose={() => setEditing(false)} />}
    </>
  );
}

/** 放在弹窗里，这样保存后能带动画关闭 */
function SaveButton({ disabled, onClick }: { disabled: boolean; onClick: (close: () => void) => void }) {
  const close = useModalClose();
  return (
    <button className="btn btn-light" disabled={disabled} onClick={() => onClick(close)}>
      保存
    </button>
  );
}

function EditProfile({ user, onClose }: { user: User; onClose: () => void }) {
  const { setUser } = useAuth();
  const qc = useQueryClient();
  const [f, setF] = useState({
    displayName: user.displayName,
    bio: user.bio,
    className: user.className,
    gradYear: user.gradYear ? String(user.gradYear) : '',
    avatar: user.avatar,
    avatarDecoration: user.avatarDecoration,
    banner: user.banner,
  });
  const initialImages = useRef({ avatar: user.avatar, banner: user.banner });
  const { url: banner } = useMediaResource(f.banner);
  const [busy, setBusy] = useState(false);
  const avatarRef = useRef<HTMLInputElement>(null);
  const bannerRef = useRef<HTMLInputElement>(null);

  // 选好图片先裁剪，裁完再上传
  const [crop, setCrop] = useState<{ kind: 'avatar' | 'banner'; file: File } | null>(null);
  const pick = (k: 'avatar' | 'banner') => (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) return toast('请选择图片文件', 'error');
    setCrop({ kind: k, file });
  };
  const upload = async (k: 'avatar' | 'banner', file: File) => {
    try {
      const url = await uploadImage(file);
      setF((x) => ({ ...x, [k]: url }));
      setCrop(null);
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  };

  const save = async (close: () => void) => {
    setBusy(true);
    try {
      const u = await api<User>('/me', {
        method: 'PATCH',
        body: {
          ...f,
          avatar: f.avatar !== initialImages.current.avatar ? f.avatar : undefined,
          banner: f.banner !== initialImages.current.banner ? f.banner : undefined,
          gradYear: f.gradYear ? Number(f.gradYear) : null,
        },
      });
      setUser(u);
      qc.setQueryData<ProfileT>(['profile', user.username], (current) => current && { ...current, ...u });
      if (u.avatar !== user.avatar || u.avatarDecoration !== user.avatarDecoration) {
        // 头像资料同时出现在动态、回复、用户列表和私信等缓存中。
        void qc.invalidateQueries();
      } else {
        void qc.invalidateQueries({ queryKey: ['profile', user.username] });
        void qc.invalidateQueries({ queryKey: ['user-posts', user.username] });
      }
      toast('已保存');
      close();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="编辑个人资料"
      onClose={onClose}
      right={
        <SaveButton disabled={busy || !f.displayName.trim()} onClick={save} />
      }
    >
      <div
        className="banner"
        style={{
          position: 'relative',
          ...(banner ? { backgroundImage: `url(${banner})` } : ({ '--tone': toneFor(user.username) } as CSSProperties)),
        }}
      >
        <button
          className="icon-btn"
          style={{ position: 'absolute', inset: 0, margin: 'auto', background: 'rgba(0,0,0,.5)', color: '#fff', width: 44, height: 44 }}
          onClick={() => bannerRef.current?.click()}
          aria-label="更换背景图"
        >
          <Camera size={20} />
        </button>
      </div>
      <div style={{ padding: '0 16px', marginTop: -44, position: 'relative', width: 'fit-content' }}>
        <div className="edit-avatar">
          <Avatar src={f.avatar} name={f.displayName} size={96} decoration={f.avatarDecoration} original />
        </div>
        <button
          className="icon-btn"
          style={{ position: 'absolute', inset: 0, margin: 'auto', background: 'rgba(0,0,0,.5)', color: '#fff', width: 44, height: 44 }}
          onClick={() => avatarRef.current?.click()}
          aria-label="更换头像"
        >
          <Camera size={20} />
        </button>
      </div>
      {crop && (
        <ImageCropper
          file={crop.file}
          title={crop.kind === 'avatar' ? '裁剪头像' : '裁剪背景图'}
          aspect={crop.kind === 'avatar' ? 1 : 3}
          round={crop.kind === 'avatar'}
          output={crop.kind === 'avatar' ? { width: 512, height: 512 } : { width: 1500, height: 500 }}
          onCancel={() => setCrop(null)}
          onDone={(file) => upload(crop.kind, file)}
        />
      )}
      <input ref={avatarRef} type="file" accept="image/*" hidden onChange={pick('avatar')} />
      <input ref={bannerRef} type="file" accept="image/*" hidden onChange={pick('banner')} />
      <div className="modal-body" style={{ paddingTop: 16 }}>
        <fieldset className="avatar-decoration-picker">
          <legend>头像装扮</legend>
          <div className="avatar-decoration-options">
            {DECORATIONS.filter((d) => !d.pro || user.pro || f.avatarDecoration === d.id).map(({ id, name }) => (
              <label className="avatar-decoration-option" key={id}>
                <input
                  type="radio"
                  name="avatar-decoration"
                  checked={f.avatarDecoration === id}
                  onChange={() => setF((current) => ({ ...current, avatarDecoration: id }))}
                />
                {name}
              </label>
            ))}
          </div>
          <Link to="/market?tab=halo" className="avatar-decoration-more" onClick={close}>去商场看看效果</Link>
        </fieldset>
        <Field label="昵称" value={f.displayName} maxLength={20} counter onChange={(v) => setF({ ...f, displayName: v })} />
        <Field label="简介" multiline value={f.bio} maxLength={160} counter onChange={(v) => setF({ ...f, bio: v })} />
        <div className="row">
          <Field label="班级" value={f.className} maxLength={20} placeholder="高三(2)班" onChange={(v) => setF({ ...f, className: v })} />
          <Field
            label="毕业年份"
            inputMode="numeric"
            value={f.gradYear}
            placeholder="2020"
            maxLength={4}
            onChange={(v) => setF({ ...f, gradYear: v.replace(/\D/g, '') })}
          />
        </div>
      </div>
    </Modal>
  );
}

export function FollowList() {
  const { username = '', list = 'followers' } = useParams();
  const q = useQuery({
    queryKey: ['follow-list', username, list],
    queryFn: () => api<User[]>(`/users/${username}/${list === 'following' ? 'following' : 'followers'}`),
  });
  const me = useMe();
  const nav = useNavigate();
  return (
    <>
      <TopBar back title={`@${username}`}>
        <Tabs
          value={list}
          onChange={(v) => nav(`/u/${username}/${v}`, { replace: true })}
          items={[
            ['followers', '关注者'],
            ['following', '正在关注'],
          ]}
        />
      </TopBar>
      {q.isPending ? (
        <PostSkeleton n={4} />
      ) : !q.data?.length ? (
        <Empty title={list === 'following' ? '还没有关注任何人' : '还没有关注者'} />
      ) : (
        q.data.map((u, i) => (
          <div key={u.id} className="enter" style={{ '--i': Math.min(i, 10) } as CSSProperties}>
            <UserRow user={u} showFollow={u.id !== me.id} />
          </div>
        ))
      )}
    </>
  );
}

export function UserRow({ user: u, showFollow = true }: { user: User; showFollow?: boolean }) {
  return (
    <Link to={`/u/${u.username}`} className="user-row">
      <Avatar src={u.avatar} name={u.displayName} size={44} decoration={u.avatarDecoration} />
      <div className="info">
        <div className="name">
          <span className="ellipsis">{u.displayName}</span>
          <Verified user={u} size={16} />
        </div>
        <div className="muted ellipsis" style={{ fontSize: 14 }}>
          @{u.username}
          {u.className && ` · ${u.className}`}
        </div>
        {u.bio && <div className="ellipsis" style={{ fontSize: 14 }}>{u.bio}</div>}
      </div>
      {showFollow && <FollowButton username={u.username} initial={!!u.isFollowing} small />}
    </Link>
  );
}


/** 个人主页：TA 建的伙伴（聊天机器人） */
function ProfileCompanions({ username, isMe }: { username: string; isMe: boolean }) {
  const q = useQuery({
    queryKey: ['companions-by', username],
    queryFn: () => api<{ items: CompanionBrief[] }>(`/companions/by/${username}`),
    staleTime: 60_000,
  });
  if (!q.data?.items.length) return null;
  return (
    <div className="profile-companions">
      <span className="muted small">{isMe ? '我的伙伴' : 'TA 的伙伴'}</span>
      <div className="dm-companions">
        {q.data.items.map((c) => (
          <Link key={c.id} to={`/c/${c.username}`} className="dm-companion" title={c.bio || c.displayName}>
            <CompanionArt c={c} size="sm" />
            <span className="ellipsis">{c.displayName}</span>
          </Link>
        ))}
      </div>
    </div>
  );
}
