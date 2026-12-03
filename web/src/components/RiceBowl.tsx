/**
 * 饭碗：用紫水晶买饭。和 AI 聊天（伙伴、Kirk）的免费次数用完以后，一碗饭聊一句；也能在小屋里喂伙伴。
 */
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type RiceWallet } from '../lib/api';
import { useSetWallet, useWallet } from '../lib/crystals';
import { CrystalIcon } from './Crystal';
import { Modal, Spinner, toast } from './ui';
import { listTime } from '../pages/chat-time';

export function useRice(enabled = true) {
  return useQuery({ queryKey: ['rice'], queryFn: () => api<RiceWallet>('/companions/rice'), enabled, staleTime: 15_000 });
}

export function RiceModal({ onClose }: { onClose: () => void }) {
  const q = useRice();
  const wallet = useWallet();
  const setWallet = useSetWallet();
  const qc = useQueryClient();
  const [busy, setBusy] = useState<number | null>(null);
  const balance = wallet.data?.balance ?? 0;

  const buy = async (i: number, price: number, n: number) => {
    if (!confirm(`花 ${price} 颗紫水晶买 ${n} 碗饭？`)) return;
    setBusy(i);
    try {
      await api('/companions/rice/buy', { body: { pack: i, price } });
      toast(`买了 ${n} 碗饭 🍚`);
      void qc.invalidateQueries({ queryKey: ['rice'] });
      void qc.invalidateQueries({ queryKey: ['companion'] });
      void qc.invalidateQueries({ queryKey: ['companions-mine'] });
      const w = await api<Parameters<typeof setWallet>[0]>('/me/crystals');
      setWallet(w);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal title="饭碗" onClose={onClose} className="rice-modal">
      {!q.data ? (
        <Spinner />
      ) : (
        <div className="rice-body">
          <div className="rice-head">
            <span className="rice-bowl" aria-hidden>🍚</span>
            <span>
              <b>{q.data.rice}</b> 碗饭
              <small>
                紫水晶 <CrystalIcon size={13} /> {balance}
              </small>
            </span>
          </div>
          <p className="rice-tip">
            每天和伙伴聊天有免费次数，用完以后<b>一碗饭聊一句</b>；问 Kirk 也一样。也可以去伙伴的小屋里喂它，涨亲密度。
          </p>
          <div className="rice-quota">
            <div>
              <span>今天和伙伴聊天</span>
              <b>{Math.min(q.data.chat.used, q.data.chat.limit)}/{q.data.chat.limit}</b>
              <small>免费{q.data.chat.pro ? '（Pro）' : `，Pro 每天 ${q.data.chat.proLimit}`}</small>
            </div>
            {q.data.kirk && (
              <div>
                <span>24 小时内问 {q.data.kirk.name}</span>
                <b>{Math.min(q.data.kirk.used, q.data.kirk.limit)}/{q.data.kirk.limit}</b>
                <small>免费{q.data.chat.pro ? '（Pro）' : `，Pro 每天 ${q.data.kirk.proLimit}`}</small>
              </div>
            )}
          </div>
          <div className="rice-packs">
            {q.data.packs.map((p, i) => (
              <button key={i} className="rice-pack" disabled={busy !== null || balance < p.price} onClick={() => buy(i, p.price, p.n)}>
                <span className="rice-pack-n">🍚 × {p.n}</span>
                <span className="rice-pack-price">
                  <CrystalIcon size={14} /> {p.price}
                </span>
                {i > 0 && <span className="rice-pack-save">省 {Math.round((1 - p.price / p.n / (q.data!.packs[0].price / q.data!.packs[0].n)) * 100)}%</span>}
              </button>
            ))}
          </div>
          {balance < q.data.packs[0].price && <p className="muted small center">紫水晶不够了，签到、发帖被赞、玩晶牌都能赚。</p>}
          {q.data.log.length > 0 && (
            <>
              <h4 className="rice-log-title">最近</h4>
              <ul className="rice-log">
                {q.data.log.map((l) => (
                  <li key={l.id}>
                    <span>{l.label}</span>
                    <span className="muted">{listTime(l.createdAt)}</span>
                    <b className={l.delta > 0 ? 'plus' : ''}>{l.delta > 0 ? `+${l.delta}` : l.delta}</b>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
