import { useEffect, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { AtSign, Heart, MessageCircle, Quote, PartyPopper, Repeat2, ShieldAlert, ShieldCheck, Smile, TrendingUp, UserPlus } from 'lucide-react';
import { InfiniteList, useInfiniteList } from '../components/Feed';
import { PostCard } from '../components/PostCard';
import { Avatar, Emoji, Empty, TopBar } from '../components/ui';
import { api, NOTIFICATION_QUERY, type Notification } from '../lib/api';
import { PushAsk } from './AppSettings';
import { CrystalIcon } from '../components/Crystal';
import { timeAgo } from '../lib/format';

const META: Record<Notification['type'], { icon: ReactNode; text: string }> = {
  like: { icon: <Heart size={24} fill="var(--like)" color="var(--like)" />, text: '喜欢了你的帖子' },
  repost: { icon: <Repeat2 size={24} color="var(--repost)" strokeWidth={2.4} />, text: '转发了你的帖子' },
  quote: { icon: <Quote size={24} color="var(--accent)" />, text: '引用了你的帖子' },
  follow: { icon: <UserPlus size={24} color="var(--accent)" fill="var(--accent)" />, text: '关注了你' },
  reply: { icon: <MessageCircle size={24} color="var(--accent)" />, text: '回复了你' },
  mention: { icon: <AtSign size={24} color="var(--accent)" />, text: '提到了你' },
  reaction: { icon: null, text: '回应了你的帖子' },
  moderation: { icon: null, text: '' },
  report: { icon: null, text: '' },
  tip: { icon: <CrystalIcon size={26} />, text: '打赏了你的帖子' },
  event: { icon: null, text: '' },
  boost: { icon: <TrendingUp size={24} color="var(--crystal-text)" strokeWidth={2.4} />, text: '帮你的帖子推流了' },
  invite: { icon: <UserPlus size={24} color="var(--accent)" />, text: '用你的邀请码加入了校墙' },
  pack: { icon: null, text: '' },
};

/** 举报处理完成 */
function ReportItem({ n }: { n: Notification }) {
  let info: { targetType?: string; status?: string } = {};
  try {
    info = JSON.parse(n.extra || '{}');
  } catch {
    /* 忽略 */
  }
  return (
    <div className={`notif notif-system ${n.read ? '' : 'unread'}`}>
      <div className="notif-icon">
        <ShieldCheck size={24} color="var(--accent)" />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div>
          {info.status === 'dismissed' ? (
            <>
              <b>举报结果</b>：你举报的{info.targetType === 'user' ? '用户' : '帖子'}，管理员看过了，暂时没有发现违规。还是谢谢你的反馈
            </>
          ) : (
            <>
              <b>举报已处理</b>：你举报的{info.targetType === 'user' ? '用户' : '帖子'}，管理员已经处理。感谢你帮校墙变得更好
            </>
          )}
          <span className="faint"> · {timeAgo(n.createdAt)}</span>
        </div>
      </div>
    </div>
  );
}

/** 内容没通过审核：系统通知，带理由和警告次数 */
function ModerationItem({ n }: { n: Notification }) {
  let info: { reason?: string; excerpt?: string; warnings?: number; where?: string } = {};
  try {
    info = JSON.parse(n.extra || '{}');
  } catch {
    /* 忽略 */
  }
  return (
    <div className={`notif notif-system ${n.read ? '' : 'unread'}`}>
      <div className="notif-icon">
        <ShieldAlert size={24} color="var(--danger)" />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div>
          <b>内容警告</b>：{info.where ? `你在${info.where}发的内容没有通过审核，已被撤回` : '你的帖子没有通过审核，没有发布'}
          <span className="faint"> · {timeAgo(n.createdAt)}</span>
        </div>
        {info.excerpt && <div className="muted clamp notif-excerpt">{info.excerpt}</div>}
        {info.reason && <div className="notif-reason">原因：{info.reason}</div>}
        {!!info.warnings && <div className="faint small">这是第 {info.warnings} 次警告，多次违规可能会被限制账号。</div>}
      </div>
    </div>
  );
}

/** 活动参与审核结果 */
function EventItem({ n }: { n: Notification }) {
  let info: { title?: string; eventId?: number; gained?: number; rejected?: boolean; note?: string } = {};
  try {
    info = JSON.parse(n.extra || '{}');
  } catch {
    /* 忽略 */
  }
  const body = (
    <>
      <div className="notif-icon">
        <PartyPopper size={24} color="var(--crystal-text)" />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div>
          {info.rejected ? (
            <><b>活动「{info.title}」</b>：你的参与没有通过{info.note ? '' : '，可以再发一条重新参加'}</>
          ) : (
            <><b>活动「{info.title}」</b>：审核通过，紫水晶 +{info.gained}</>
          )}
          <span className="faint"> · {timeAgo(n.createdAt)}</span>
        </div>
        {info.rejected && info.note && <div className="notif-reason">理由：{info.note}</div>}
      </div>
    </>
  );
  return info.eventId ? (
    <Link to={`/events/${info.eventId}`} className={`notif notif-system ${n.read ? '' : 'unread'}`}>{body}</Link>
  ) : (
    <div className={`notif notif-system ${n.read ? '' : 'unread'}`}>{body}</div>
  );
}

/** 表情包审核结果 */
function PackItem({ n }: { n: Notification }) {
  let info: { packId?: number; name?: string; rejected?: boolean; note?: string; first?: boolean; listed?: boolean } = {};
  try {
    info = JSON.parse(n.extra || '{}');
  } catch {
    /* 忽略 */
  }
  const body = (
    <>
      <div className="notif-icon">
        <Smile size={24} color={info.rejected ? 'var(--danger)' : 'var(--accent)'} />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div>
          {info.rejected ? (
            <><b>表情包「{info.name}」</b>：{info.listed ? '新加的表情' : '这次'}没有通过审核，改一改可以再提交</>
          ) : (
            <><b>表情包「{info.name}」</b>：{info.first === false ? '新加的表情审核通过了' : '审核通过，已经在商场上架'}</>
          )}
          <span className="faint"> · {timeAgo(n.createdAt)}</span>
        </div>
        {info.rejected && info.note && <div className="notif-reason">理由：{info.note}</div>}
      </div>
    </>
  );
  const cls = `notif notif-system ${n.read ? '' : 'unread'}`;
  return info.packId ? <Link to={info.rejected ? `/stickers/${info.packId}/edit` : `/stickers/${info.packId}`} className={cls}>{body}</Link> : <div className={cls}>{body}</div>;
}

/** 邀请：TA 刚注册，或者 TA 签到满 3 天、奖励到账 */
function inviteText(extra?: string | null) {
  try {
    const x = JSON.parse(extra || '{}') as { gained?: number };
    if (x.gained) return `签到满 3 天，你的邀请奖励到账了，紫水晶 +${x.gained}`;
  } catch {
    /* 忽略 */
  }
  return '用你的邀请码加入了校墙，TA 签到满 3 天你会得到紫水晶';
}

function Item({ n }: { n: Notification }) {
  const nav = useNavigate();
  if (n.type === 'moderation') return <ModerationItem n={n} />;
  if (n.type === 'event') return <EventItem n={n} />;
  if (n.type === 'report') return <ReportItem n={n} />;
  if (n.type === 'pack') return <PackItem n={n} />;
  // 回复和 @ 直接展示完整帖子，可以就地互动
  if ((n.type === 'reply' || n.type === 'mention') && n.post) {
    return (
      <div className={n.read ? '' : 'unread-wrap'}>
        <PostCard post={n.post} />
      </div>
    );
  }
  // 万一服务器发来不认识的类型：跳过这一条，不要让整个列表崩掉
  const m = META[n.type] as (typeof META)[Notification['type']] | undefined;
  if (!m) return null;
  return (
    <div
      className={`notif ${n.read ? '' : 'unread'}`}
      onClick={() => nav(n.post ? `/post/${n.post.id}` : `/u/${n.actor.username}`)}
    >
      <div className="notif-icon">{m.icon ?? (n.extra ? <Emoji e={n.extra} size={26} /> : null)}</div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <Link to={`/u/${n.actor.username}`} onClick={(e) => e.stopPropagation()}>
          <Avatar src={n.actor.avatar} name={n.actor.displayName} size={32} decoration={n.actor.avatarDecoration} />
        </Link>
        <div style={{ marginTop: 8 }}>
          <Link to={`/u/${n.actor.username}`} className="name" onClick={(e) => e.stopPropagation()}>
            {n.actor.displayName}
          </Link>{' '}
          {n.type === 'tip' ? `打赏了你 ${n.extra} 颗紫水晶` : n.type === 'boost' ? `帮你的帖子推流了，会多 ${n.extra} 个人看到` : n.type === 'invite' ? inviteText(n.extra) : m.text}
          <span className="faint"> · {timeAgo(n.createdAt)}</span>
        </div>
        {n.post && (
          n.type === 'quote' ? (
            <Link to={`/post/${n.post.id}`} className="muted clamp" style={{ marginTop: 4 }} onClick={(e) => e.stopPropagation()}>
              {n.post.content || (n.post.video ? '[视频]' : '[图片]')}
            </Link>
          ) : (
            <div className="muted clamp" style={{ marginTop: 4 }}>
              {n.post.content || (n.post.images.length ? '[图片]' : n.post.video ? '[视频]' : '')}
            </div>
          )
        )}
      </div>
    </div>
  );
}

export function Notifications() {
  const qc = useQueryClient();
  const q = useInfiniteList<Notification>(['notifications'], `/notifications?${NOTIFICATION_QUERY}`);

  // 进入页面后把未读标记为已读（列表里的高亮保留到下次进入）
  useEffect(() => {
    if (!q.isSuccess) return;
    api('/notifications/read-all', { method: 'POST' })
      .then(() => qc.setQueryData(['unread'], { count: 0 }))
      .catch(() => {});
  }, [q.isSuccess, qc]);

  return (
    <>
      <TopBar title="通知" />
      <PushAsk />
      <InfiniteList
        q={q}
        empty={<Empty title="暂无通知">别人回复、点赞、回应、转发、引用或关注你时会显示在这里。</Empty>}
        getKey={(n) => n.id}
        render={(n) => <Item n={n} />}
      />
    </>
  );
}
