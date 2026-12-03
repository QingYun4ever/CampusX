import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BadgeCheck, Bot, CalendarCheck, Check, Heart, MessageCircle, Palette, Sparkles, Undo2 } from 'lucide-react';
import { CrystalAmount } from '../components/Crystal';
import { NameText, ProBadge } from '../components/ProName';
import { Avatar, Empty, Field, Spinner, Switch, toast, TopBar, Verified } from '../components/ui';
import { api, ApiError, type AvatarDecoration, type ProStatus, type User, type Wallet } from '../lib/api';
import { useAuth, useMe } from '../lib/auth';
import { useSetWallet, useWallet } from '../lib/crystals';
import { DECORATIONS } from '../lib/decorations';
import { fullTime } from '../lib/format';
import './pro-page.css';

const COLOR_NAMES: Record<string, string> = { '': '默认', amethyst: '紫晶', gold: '鎏金', aurora: '极光', sunset: '晚霞' };
const FONT_NAMES: Record<string, string> = { '': '默认', song: '宋体', kai: '楷体', round: '圆体' };

export function ProPage() {
  const me = useMe();
  const { setUser } = useAuth();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['pro'], queryFn: () => api<ProStatus>('/me/pro'), staleTime: 10_000 });
  const w = useWallet();
  const setWallet = useSetWallet();
  const [busy, setBusy] = useState(false);

  if (q.isPending) return <><TopBar back title="校墙 Pro" /><Spinner /></>;
  if (q.isError) return <><TopBar back title="校墙 Pro" /><Empty title="加载失败">{(q.error as Error).message}</Empty></>;
  const p = q.data;
  const balance = w.data?.balance ?? 0;

  const buy = async () => {
    if (!confirm(`用 ${p.price} 颗紫水晶${p.active ? '续费' : '开通'} ${p.days} 天 Pro？`)) return;
    setBusy(true);
    try {
      const r = await api<{ pro: ProStatus; wallet: Wallet; user: User }>('/me/pro/buy', {
        method: 'POST', body: { price: p.price, days: p.days },
      });
      qc.setQueryData<ProStatus>(['pro'], (old) => ({ ...old, ...r.pro }));
      setWallet(r.wallet);
      setUser({ ...me, ...r.user });
      void qc.invalidateQueries({ queryKey: ['posts'] });
      toast(p.active ? `已续费，到期时间 ${fullTime(r.pro.until!)}` : '已开通 Pro');
    } catch (e) {
      toast((e as Error).message, 'error');
      if (e instanceof ApiError && e.data.code === 'PRO_QUOTE_CHANGED') await q.refetch();
    } finally {
      setBusy(false);
    }
  };

  const perks = [
    { icon: BadgeCheck, title: '蓝 V 认证', text: '名字后面的蓝色对勾，自己一键领取' },
    { icon: Palette, title: 'Pro 标识、名字颜色和字体、自定义头衔', text: '发帖、回复、主页上都看得到，所有人看到的都一样' },
    { icon: Sparkles, title: '3 个专属头像框', text: '紫晶簇、鎏金枝、星河，只有 Pro 能戴' },
    { icon: CalendarCheck, title: `签到收益 ×${p.perks.checkinMultiplier}`, text: '和活动的签到翻倍叠加' },
    { icon: Heart, title: `被赞每天最多 ${p.perks.likedDailyCap} 颗`, text: '普通账号是 40 颗' },
    { icon: Undo2, title: `每 ${p.perks.freeMakeupDays} 天一次免费补签`, text: '断签一天，保住连签天数' },
    { icon: Bot, title: `${p.perks.chatBots} 个聊天机器人 + ${p.perks.devBots} 个开发者机器人`, text: '聊天机器人每天能回的话更多；普通账号 1 个聊天机器人' },
    ...(p.ai
      ? [{
          icon: MessageCircle,
          title: `和伙伴每天免费聊 ${p.ai.chat[1]} 句${p.ai.kirk ? `，问 ${p.ai.kirkName} ${p.ai.kirk[1]} 次` : ''}`,
          text: `普通账号 ${p.ai.chat[0]} 句${p.ai.kirk ? `、${p.ai.kirk[0]} 次` : ''}；用完以后都是一碗饭一句`,
        }]
      : []),
  ];

  return (
    <>
      <TopBar back title="校墙 Pro" />
      <div className="pro-page">
        <section className="pro-hero">
          <ProBadge />
          <h1>校墙 Pro</h1>
          {p.active ? (
            <p className="muted">已开通，到 {fullTime(p.until!)} 到期。续费从到期时间往后加。</p>
          ) : p.until ? (
            <p className="muted">已于 {fullTime(p.until)} 到期。名字样式和头衔都还留着，续费后马上回来。</p>
          ) : (
            <p className="muted">用紫水晶开通，不收钱。</p>
          )}
          <div className="pro-price">
            <CrystalAmount n={p.price} size={18} /> <span className="muted">/ {p.days} 天</span>
          </div>
          <button className="btn btn-primary" disabled={busy || !p.enabled || balance < p.price} onClick={buy}>
            {!p.enabled ? '暂不开放' : p.active ? '续费' : '开通 Pro'}
          </button>
          <Link to="/crystals" className="small muted">
            我有 {balance.toLocaleString('zh-CN')} 颗紫水晶{balance < p.price ? `，还差 ${p.price - balance} 颗` : ''}
          </Link>
        </section>

        <section className="pro-perks">
          {perks.map(({ icon: Icon, title, text }) => (
            <div className="pro-perk" key={title}>
              <Icon size={20} />
              <div>
                <b>{title}</b>
                <div className="muted small">{text}</div>
              </div>
            </div>
          ))}
        </section>

        {p.verify && <ProVerify p={p} />}
        <ProStyleEditor p={p} />
        <ProFrames active={p.active} />

        <p className="muted small pro-note">紫水晶只能在校墙里通过签到、被赞、任务和活动获得，不能用钱买，也不能换成钱。</p>
      </div>
    </>
  );
}

/** 蓝 V：Pro 期间显示；管理员给过认证的人不用领 */
function ProVerify({ p }: { p: ProStatus }) {
  const me = useMe();
  const { setUser } = useAuth();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const v = p.verify!;
  const toggle = async (on: boolean) => {
    setBusy(true);
    try {
      const r = await api<{ pro: ProStatus; user: User }>('/me/pro/verified', { method: 'PUT', body: { on } });
      qc.setQueryData<ProStatus>(['pro'], (old) => ({ ...old, ...r.pro }));
      setUser({ ...me, ...r.user });
      void qc.invalidateQueries();
      toast(on ? '已领取蓝 V' : '已取消蓝 V');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const note = v.admin
    ? `你已经有管理员给的认证${me.verifiedNote ? `「${me.verifiedNote}」` : ''}，不用再领。`
    : v.revoked
      ? '你的蓝 V 被管理员收回了，不能再领。有疑问可以联系管理员。'
      : !p.active
        ? '开通 Pro 后可以领取。'
        : !me.avatar
          ? '先在资料里设置一个头像，再来领取。'
          : `要求：有头像、注册满 ${v.minDays} 天。冒充别人会被收回。`;
  return (
    <section className={`pro-section ${p.active ? '' : 'locked'}`}>
      <h2>蓝 V 认证</h2>
      <div className="setting-row">
        <span className="pro-verify-preview">
          <Avatar src={me.avatar} name={me.displayName} size={40} decoration={me.avatarDecoration} />
          <span>
            <span className="pro-verify-name">
              <NameText user={{ ...me, pro: p.active }} />
              <span className={v.admin || v.claimed ? '' : 'pro-verify-off'}>
                <Verified user={{ verified: true, verifiedNote: v.admin ? me.verifiedNote || '已认证' : '校墙 Pro 认证' }} size={17} />
              </span>
            </span>
            <span className="muted small">{note}</span>
          </span>
        </span>
        {!v.admin && (
          <Switch on={v.claimed} onChange={toggle} label="蓝 V 认证" disabled={busy || v.revoked || (!v.claimed && (!p.active || !me.avatar))} />
        )}
      </div>
    </section>
  );
}

function ProStyleEditor({ p }: { p: ProStatus }) {
  const me = useMe();
  const { setUser } = useAuth();
  const qc = useQueryClient();
  const [f, setF] = useState(p.style);
  const [busy, setBusy] = useState(false);
  const changed = f.nameColor !== p.style.nameColor || f.nameFont !== p.style.nameFont || f.proTitle !== p.style.proTitle;
  const save = async () => {
    setBusy(true);
    try {
      const r = await api<{ pro: ProStatus; user: User }>('/me/pro/style', { method: 'PATCH', body: f });
      qc.setQueryData<ProStatus>(['pro'], (old) => ({ ...old, ...r.pro }));
      setUser({ ...me, ...r.user });
      // 名字出现在各处缓存里
      void qc.invalidateQueries();
      toast('已保存');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const preview = { ...me, pro: true, nameColor: f.nameColor, nameFont: f.nameFont, proTitle: f.proTitle };
  return (
    <section className={`pro-section ${p.active ? '' : 'locked'}`}>
      <h2>名字和头衔</h2>
      <div className="pro-preview">
        <Avatar src={me.avatar} name={me.displayName} size={40} decoration={me.avatarDecoration} />
        <span className="pro-preview-name">
          <b><NameText user={preview} /></b>
          <ProBadge />
          {f.proTitle && <span className="tag pro-title">{f.proTitle}</span>}
        </span>
      </div>
      <div className="pro-label">名字颜色</div>
      <div className="pro-chips">
        {['', ...p.options.nameColors].map((c) => (
          <button key={c || 'none'} className={`pro-chip ${f.nameColor === c ? 'on' : ''}`} disabled={!p.active} onClick={() => setF({ ...f, nameColor: c })}>
            <NameText user={{ ...preview, nameColor: c, nameFont: '' }}>{COLOR_NAMES[c] ?? c}</NameText>
          </button>
        ))}
      </div>
      <div className="pro-label">名字字体</div>
      <div className="pro-chips">
        {['', ...p.options.nameFonts].map((c) => (
          <button key={c || 'none'} className={`pro-chip ${f.nameFont === c ? 'on' : ''}`} disabled={!p.active} onClick={() => setF({ ...f, nameFont: c })}>
            <NameText user={{ ...preview, nameColor: '', nameFont: c }}>{FONT_NAMES[c] ?? c}</NameText>
          </button>
        ))}
      </div>
      <p className="muted small">字体用的是设备自带的，有的手机上没有，会显示成普通字体。</p>
      <Field
        label="头衔（选填）"
        value={f.proTitle}
        onChange={(v) => setF({ ...f, proTitle: v })}
        maxLength={p.options.titleMax}
        counter
        disabled={!p.active}
        hint="显示在名字后面，比如「摸鱼大师」。不能冒充管理员、吧主"
      />
      {p.active ? (
        <button className="btn btn-primary" disabled={!changed || busy} onClick={save}>保存</button>
      ) : (
        <p className="muted small">开通 Pro 后可以设置。</p>
      )}
    </section>
  );
}

function ProFrames({ active }: { active: boolean }) {
  const me = useMe();
  const { setUser } = useAuth();
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const wear = async (id: AvatarDecoration) => {
    setBusy(id);
    try {
      const u = await api<User>('/me', { method: 'PATCH', body: { avatarDecoration: id } });
      setUser(u);
      void qc.invalidateQueries();
      toast(id ? '已佩戴' : '已取下');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className={`pro-section ${active ? '' : 'locked'}`}>
      <h2>专属头像框</h2>
      <div className="pro-frames">
        {DECORATIONS.filter((d) => d.pro).map((d) => {
          const on = me.avatarDecoration === d.id;
          return (
            <div className="pro-frame" key={d.id}>
              <Avatar src={me.avatar} name={me.displayName} size={64} decoration={d.id} original />
              <b>{d.name}</b>
              <button className={`btn sm ${on ? 'btn-outline' : 'btn-primary'}`} disabled={!active || busy !== null} onClick={() => wear(on ? '' : d.id)}>
                {on ? <><Check size={14} strokeWidth={2.5} />取下</> : '佩戴'}
              </button>
            </div>
          );
        })}
      </div>
      <p className="muted small">Pro 到期后会自动取下。其他头像装扮在<Link to="/market?tab=halo">商场</Link>里。</p>
    </section>
  );
}
