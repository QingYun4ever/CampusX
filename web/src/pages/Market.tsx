import { useState, type CSSProperties } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Lock } from 'lucide-react';
import { CrystalAmount } from '../components/Crystal';
import { EmojiGlyph } from '../components/EmojiPicker';
import { Avatar, Tabs, toast, TopBar } from '../components/ui';
import { api, type AvatarDecoration, type User, type Wallet } from '../lib/api';
import { useSetWallet, useWallet } from '../lib/crystals';
import { useAuth, useMe } from '../lib/auth';
import { DECORATIONS } from '../lib/decorations';
import { EMOJI_PACKS, setEmojiPackInstalled, useInstalledEmojiPacks } from '../lib/emojiPacks';
import { StickerPackList } from './Stickers';
import './market.css';

type Tab = 'emoji' | 'halo';

function EmojiPacks() {
  const installed = useInstalledEmojiPacks();
  const toggle = (id: string, name: string, on: boolean) => {
    if (!setEmojiPackInstalled(id, on)) return toast('无法保存安装记录', 'error');
    toast(on ? `已安装「${name}」` : `已移除「${name}」`);
  };
  return (
    <>
      <StickerPackList />
      <h2 className="market-subhead">Emoji 表情</h2>
      <p className="market-intro">系统自带的 Emoji 按主题分好的组，安装记录只保存在这台设备上。</p>
      <div className="market-list">
        {EMOJI_PACKS.map((pack, i) => {
          const on = installed.includes(pack.id);
          return (
            <article className="market-pack enter" style={{ '--i': i } as CSSProperties} key={pack.id}>
              <header>
                <div className="grow">
                  <h3>
                    {pack.name}
                    {on && <span className="market-owned"><Check size={13} strokeWidth={3} />已安装</span>}
                  </h3>
                  <p>{pack.description}</p>
                </div>
                <button
                  className={`btn sm ${on ? 'btn-outline' : 'btn-primary'}`}
                  onClick={() => toggle(pack.id, pack.name, !on)}
                  aria-label={`${on ? '移除' : '安装'}${pack.name}`}
                >
                  {on ? '移除' : '安装'}
                </button>
              </header>
              <div className="market-emoji" aria-label={`${pack.name}，${pack.emoji.length} 个表情`}>
                {pack.emoji.map((e) => <EmojiGlyph key={e} emoji={e} />)}
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}

function Halos() {
  const me = useMe();
  const { setUser } = useAuth();
  const qc = useQueryClient();
  const w = useWallet();
  const setWallet = useSetWallet();
  const [busy, setBusy] = useState<AvatarDecoration | null>(null);
  const prices = w.data?.decorations.prices ?? {};
  const owned = new Set(w.data?.decorations.owned ?? []);
  const wear = async (id: AvatarDecoration, name: string) => {
    if (busy !== null) return;
    setBusy(id);
    try {
      const u = await api<User>('/me', { method: 'PATCH', body: { avatarDecoration: id } });
      setUser(u);
      // 光环出现在动态、回复、私信等各处缓存里
      void qc.invalidateQueries();
      toast(id ? `已佩戴「${name}」` : '已取下装扮');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };
  const unlock = async (id: AvatarDecoration, name: string, price: number) => {
    if (busy !== null) return;
    if (!confirm(`用 ${price} 颗紫水晶解锁「${name}」？`)) return;
    setBusy(id);
    try {
      const r = await api<{ wallet: Wallet }>(`/me/decorations/${id}/buy`, { method: 'POST', body: {} });
      setWallet(r.wallet);
      toast(`已解锁「${name}」`);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <p className="market-intro">
        光环和头像框显示在你的头像周围，在动态、回复和私信里都看得到，所有人看到的都一样。动画在个人主页和这里的大头像上播放，时间线里保持安静。用紫水晶解锁，解锁后随时换着戴。
      </p>
      <div className="market-halos">
        {DECORATIONS.map((d, i) => {
          const on = me.avatarDecoration === d.id;
          const price = prices[d.id] ?? 0;
          // 老服务器没有价格：都当作已解锁。Pro 专属的：开着 Pro 就能戴
          const has = d.pro ? !!me.pro : !d.id || owned.has(d.id) || !w.data || prices[d.id] === undefined;
          return (
            <article className={`market-halo enter ${on ? 'on' : ''}`} style={{ '--i': i } as CSSProperties} key={d.id || 'none'}>
              <div className="market-halo-stage">
                <Avatar src={me.avatar} name={me.displayName} size={72} decoration={d.id} />
              </div>
              <h3>{d.name}</h3>
              <p>{d.description}</p>
              {d.pro && <span className="market-price pro-only">Pro 专属</span>}
              {!has && !d.pro && <span className="market-price"><CrystalAmount n={price} size={14} /></span>}
              {!has && d.pro ? (
                <Link className="btn sm btn-outline" to="/pro">开通 Pro</Link>
              ) : has ? (
                <button
                  className={`btn sm ${on ? 'btn-outline' : 'btn-primary'}`}
                  disabled={on || busy !== null || w.isPending}
                  onClick={() => wear(d.id, d.name)}
                >
                  {on ? <><Check size={15} strokeWidth={2.5} />{d.id ? '佩戴中' : '当前'}</> : busy === d.id ? '…' : d.id ? '佩戴' : '取下装扮'}
                </button>
              ) : (
                <button
                  className="btn sm btn-outline"
                  disabled={busy !== null || (w.data?.balance ?? 0) < price}
                  onClick={() => unlock(d.id, d.name, price)}
                  title={(w.data?.balance ?? 0) < price ? '紫水晶不够' : undefined}
                >
                  <Lock size={14} /> {busy === d.id ? '…' : '解锁'}
                </button>
              )}
            </article>
          );
        })}
      </div>
    </>
  );
}

function WalletPill() {
  const w = useWallet();
  if (!w.data) return null;
  return (
    <Link to="/crystals" className="market-wallet" aria-label={`我有 ${w.data.balance} 颗紫水晶`}>
      <CrystalAmount n={w.data.balance} />
    </Link>
  );
}

export function Market() {
  const [params, setParams] = useSearchParams();
  const tab: Tab = params.get('tab') === 'halo' ? 'halo' : 'emoji';
  return (
    <>
      <TopBar back title="商场" right={<WalletPill />} />
      <Tabs<Tab>
        value={tab}
        onChange={(t) => setParams(t === 'emoji' ? {} : { tab: t }, { replace: true })}
        items={[
          ['emoji', '表情包'],
          ['halo', '头像装扮'],
        ]}
      />
      <div className="market" key={tab}>{tab === 'emoji' ? <EmojiPacks /> : <Halos />}</div>
    </>
  );
}
