/**
 * 晶牌的牌面，全部自己画：深色丝绒底 + 一颗切割宝石，数字 / 图案压在宝石上。
 * 四种颜色的宝石切法也不一样（圆钻、六角、祖母绿切、三角），色弱的同学看形状也能分出来。
 */
import type { CSSProperties, ReactNode } from 'react';
import { ArrowLeftRight, Ban, Sparkles } from 'lucide-react';
import { CrystalIcon } from '../../components/Crystal';
import type { GameCard, Gem } from '../../lib/api';

export const GEMS: Gem[] = ['rose', 'violet', 'teal', 'amber'];
export const GEM_NAMES: Record<Gem, string> = { rose: '蔷薇', violet: '紫晶', teal: '青玉', amber: '琥珀' };
export const GEM_COLORS: Record<Gem, string> = { rose: '#fb7185', violet: '#a78bfa', teal: '#2dd4bf', amber: '#fbbf24' };
export const FACE_ORDER = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'skip', 'reverse', 'draw2', 'wild', 'wild4'];

export const isWild = (c: GameCard) => c.face === 'wild' || c.face === 'wild4';
export function cardLabel(c: GameCard) {
  if (c.face === 'wild') return c.gem ? `变色（${GEM_NAMES[c.gem]}）` : '变色';
  if (c.face === 'wild4') return c.gem ? `变色 +4（${GEM_NAMES[c.gem]}）` : '变色 +4';
  const f = c.face === 'draw2' ? '+2' : c.face === 'skip' ? '跳过' : c.face === 'reverse' ? '反转' : c.face;
  return `${GEM_NAMES[c.gem!]} ${f}`;
}

/* ---------- 宝石形状 ---------- */

type Pt = [number, number];
const SHAPES: Record<Gem | 'prism', Pt[]> = {
  // 圆钻：八边形
  rose: [[50, 4], [83, 17], [96, 50], [83, 83], [50, 96], [17, 83], [4, 50], [17, 17]],
  // 六角
  violet: [[50, 3], [92, 27], [92, 73], [50, 97], [8, 73], [8, 27]],
  // 祖母绿切：切角长方形
  teal: [[28, 4], [72, 4], [90, 20], [90, 80], [72, 96], [28, 96], [10, 80], [10, 20]],
  // 三角
  amber: [[50, 5], [96, 88], [4, 88]],
  // 变色牌：菱形棱镜
  prism: [[50, 2], [94, 50], [50, 98], [6, 50]],
};
const CENTER: Record<Gem | 'prism', Pt> = { rose: [50, 50], violet: [50, 50], teal: [50, 50], amber: [50, 62], prism: [50, 50] };
const FACET_ALPHA = [0.34, 0.12, 0.22, 0.04, 0.28, 0.08, 0.18, 0.02];

function inner(points: Pt[], c: Pt, k: number): Pt[] {
  return points.map(([x, y]) => [c[0] + (x - c[0]) * k, c[1] + (y - c[1]) * k]);
}
const poly = (p: Pt[]) => p.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');

const TONES: Record<Gem, [string, string, string]> = {
  rose: ['#be123c', '#fb7185', '#ffe4e6'],
  violet: ['#6d28d9', '#a78bfa', '#ede9fe'],
  teal: ['#0f766e', '#2dd4bf', '#ccfbf1'],
  amber: ['#b45309', '#fbbf24', '#fef3c7'],
};

/**
 * 一颗切割宝石（SVG）。prism 是变色牌用的四色棱镜。
 * 不用渐变（url(#id) 在隐藏的元素里会失效），靠一圈明暗不同的刻面做出立体感。
 */
export function GemShape({ gem, className, style }: { gem: Gem | 'prism'; className?: string; style?: CSSProperties }) {
  const outer = SHAPES[gem];
  const c = CENTER[gem];
  const table = inner(outer, c, 0.56);
  const prism = gem === 'prism';
  const [dark, mid, light] = prism ? ['#000', '#fff', '#fff'] : TONES[gem];
  return (
    <svg viewBox="0 0 100 100" className={className} style={style} aria-hidden>
      {prism ? (
        outer.map((p, i) => {
          const q = outer[(i + 1) % outer.length];
          const fill = [GEM_COLORS.rose, GEM_COLORS.amber, GEM_COLORS.teal, GEM_COLORS.violet][i];
          return <polygon key={i} points={poly([p, q, c])} fill={fill} />;
        })
      ) : (
        <polygon points={poly(outer)} fill={mid} />
      )}
      {outer.map((p, i) => {
        const q = outer[(i + 1) % outer.length];
        // 上半边的刻面亮一些，下半边暗一些
        const lower = (p[1] + q[1]) / 2 > c[1];
        return (
          <polygon
            key={`f${i}`}
            points={poly([p, q, table[(i + 1) % table.length], table[i]])}
            fill={lower ? dark : '#fff'}
            fillOpacity={lower ? 0.18 + FACET_ALPHA[i % FACET_ALPHA.length] * 0.6 : FACET_ALPHA[i % FACET_ALPHA.length]}
          />
        );
      })}
      <polygon points={poly(table)} fill={prism ? '#1b1530' : light} fillOpacity={prism ? 0.6 : 0.32} />
      <polygon points={poly(outer)} fill="none" stroke="#fff" strokeOpacity={0.6} strokeWidth={1.6} strokeLinejoin="round" />
      <path d="M30 24 l7 -3 l-3 7 z" fill="#fff" fillOpacity={0.85} />
    </svg>
  );
}

/* ---------- 牌 ---------- */

function FaceMark({ face, size }: { face: GameCard['face']; size: number }) {
  if (face === 'skip') return <Ban size={size} strokeWidth={2.8} />;
  if (face === 'reverse') return <ArrowLeftRight size={size} strokeWidth={2.8} />;
  if (face === 'draw2') return <>+2</>;
  if (face === 'wild4') return <>+4</>;
  if (face === 'wild') return <Sparkles size={size} strokeWidth={2.4} />;
  return <>{face}</>;
}

export type CardSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';
const MARK: Record<CardSize, number> = { xs: 8, sm: 12, md: 22, lg: 30, xl: 36 };

export function CardFace({ card, size = 'md', className = '', style, children }: { card: GameCard; size?: CardSize; className?: string; style?: CSSProperties; children?: ReactNode }) {
  const wild = isWild(card);
  const cls = `ccard ccard-${size} ${wild ? 'ccard-wild' : ''} ${card.gem ? `gem-${card.gem}` : ''} ${wild && card.gem ? 'picked' : ''} ${className}`;
  return (
    <span className={cls} style={style} role="img" aria-label={cardLabel(card)}>
      <span className="ccard-frame" />
      <GemShape gem={wild ? 'prism' : card.gem!} className="ccard-gem" />
      <span className={`ccard-mark ${card.face.length > 1 && /\d/.test(card.face) ? 'wide' : ''}`}>
        <FaceMark face={card.face} size={MARK[size]} />
      </span>
      {size !== 'xs' && size !== 'sm' && (
        <>
          <span className="ccard-corner tl">
            <FaceMark face={card.face} size={MARK[size] * 0.45} />
          </span>
          <span className="ccard-corner br">
            <FaceMark face={card.face} size={MARK[size] * 0.45} />
          </span>
        </>
      )}
      {wild && <span className="ccard-holo" />}
      {wild && card.gem && <GemShape gem={card.gem} className="ccard-picked-gem" />}
      {children}
    </span>
  );
}

export function CardBack({ size = 'md', className = '', style }: { size?: CardSize; className?: string; style?: CSSProperties }) {
  return (
    <span className={`ccard ccard-${size} ccard-back ${className}`} style={style} aria-hidden>
      <span className="ccard-frame" />
      <span className="ccard-back-emblem">
        <CrystalIcon size={MARK[size] * 0.9} />
      </span>
    </span>
  );
}
