/**
 * 伙伴广场（/companions）：我的伙伴 + 大家建的聊天机器人。点进去是伙伴页。
 */
import { useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { api, type CompanionBrief, type ExploreCompanions, type MyCompanions } from '../lib/api';
import { previewOf } from '../live2d/catalog';
import { Avatar, Empty, Spinner, TopBar } from '../components/ui';
import { RiceModal, useRice } from '../components/RiceBowl';
import './companion.css';

/** 伙伴卡片上的形象：有 Live2D 用静态预览图，没有用头像 */
export function CompanionArt({ c, size = 'md' }: { c: Pick<CompanionBrief, 'live2d' | 'avatar' | 'displayName'>; size?: 'sm' | 'md' }) {
  const src = previewOf(c.live2d);
  return (
    <span className={`cp-art ${size}`}>
      {src ? <img src={src} alt="" loading="lazy" draggable={false} /> : <Avatar src={c.avatar} name={c.displayName} size={size === 'sm' ? 48 : 72} />}
    </span>
  );
}

export function useMyCompanions(enabled = true) {
  return useQuery({ queryKey: ['companions-mine'], queryFn: () => api<MyCompanions>('/companions/mine'), enabled, staleTime: 30_000 });
}

export default function Companions() {
  const [sort, setSort] = useState<'hot' | 'new'>('hot');
  const [riceOpen, setRiceOpen] = useState(false);
  const mine = useMyCompanions();
  const rice = useRice();
  const explore = useQuery({
    queryKey: ['companions-explore', sort],
    queryFn: () => api<ExploreCompanions>(`/companions/explore?sort=${sort}`),
    staleTime: 30_000,
  });

  return (
    <div className="cps">
      <TopBar
        title="伙伴"
        right={
          <button className="cp-rice-btn" onClick={() => setRiceOpen(true)} title="饭碗">
            <span aria-hidden>🍚</span> {rice.data?.rice ?? mine.data?.rice ?? 0}
          </button>
        }
      />
      <p className="cps-intro muted">
        和同学们做的 AI 伙伴聊天，摸摸头、喂喂饭，一起慢慢变熟。每天有免费聊天次数，用完了可以用紫水晶买饭接着聊。
      </p>

      {!!mine.data?.items.length && (
        <section className="cps-section">
          <h2>我的伙伴</h2>
          <div className="cps-mine">
            {mine.data.items.map((c) => (
              <Link key={c.id} to={`/c/${c.username}`} className="cps-mine-item">
                <CompanionArt c={c} size="sm" />
                <span className="ellipsis">{c.displayName}</span>
                <small>
                  <i className="cp-heart">♥</i> Lv{c.level}
                  {!c.visitedToday && <i className="cps-dot" title="今天还没来看它" />}
                </small>
              </Link>
            ))}
          </div>
        </section>
      )}

      <section className="cps-section">
        <div className="cps-section-head">
          <h2>广场</h2>
          <span className="seg">
            <button className={sort === 'hot' ? 'on' : ''} onClick={() => setSort('hot')}>
              热门
            </button>
            <button className={sort === 'new' ? 'on' : ''} onClick={() => setSort('new')}>
              最新
            </button>
          </span>
          <Link to="/bots" className="btn btn-outline sm cps-create">
            <Plus size={15} /> 做一个
          </Link>
        </div>
        {explore.isPending ? (
          <Spinner />
        ) : !explore.data?.items.length ? (
          <Empty title="还没有伙伴">在「设置 → 机器人」里建一个聊天机器人，选一个形象，它就会出现在这里。</Empty>
        ) : (
          <div className="cps-grid">
            {explore.data.items.map((c, i) => (
              <Link key={c.id} to={`/c/${c.username}`} className="cps-card" style={{ '--i': i } as CSSProperties}>
                <CompanionArt c={c} />
                <span className="cps-card-body">
                  <b className="ellipsis">{c.displayName}</b>
                  <span className="cps-bio">{c.bio || '一个聊天伙伴'}</span>
                  <span className="cps-meta">
                    {c.owner && <span className="ellipsis">by {c.owner.displayName}</span>}
                    {c.myLevel != null ? (
                      <span className="cps-my">
                        <i className="cp-heart">♥</i> Lv{c.myLevel}
                      </span>
                    ) : (
                      c.chatters > 0 && <span>{c.chatters} 人在聊</span>
                    )}
                  </span>
                </span>
              </Link>
            ))}
          </div>
        )}
      </section>
      {riceOpen && <RiceModal onClose={() => setRiceOpen(false)} />}
    </div>
  );
}
