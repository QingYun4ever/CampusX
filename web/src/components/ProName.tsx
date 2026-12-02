import type { ReactNode } from 'react';
import type { UserLite } from '../lib/api';
import './pro.css';

type Styled = Pick<UserLite, 'displayName' | 'pro' | 'nameColor' | 'nameFont' | 'proTitle'>;

/** 名字文字：Pro 的颜色和字体（过期后服务器返回空的，就是普通名字） */
export function NameText({ user, children }: { user: Styled; children?: ReactNode }) {
  const cls = [user.nameColor ? `nc-${user.nameColor}` : '', user.nameFont ? `nf-${user.nameFont}` : ''].filter(Boolean).join(' ');
  return <span className={cls ? `pname ${cls}` : undefined}>{children ?? user.displayName}</span>;
}

export function ProBadge({ title = '校墙 Pro' }: { title?: string }) {
  return (
    <span className="pro-badge" title={title} aria-label={title} role="img">
      Pro
    </span>
  );
}

/** 名字后面的 Pro 标识和自定义头衔 */
export function ProTags({ user }: { user: Styled }) {
  if (!user.pro) return null;
  return (
    <>
      <ProBadge />
      {user.proTitle && <span className="tag pro-title">{user.proTitle}</span>}
    </>
  );
}
