/**
 * 晶牌的牌面：白边 + 纯色底，中间一颗白色六边形宝石，数字 / 图案写在宝石上，角上小字。
 * 平面印刷的样子，不加光泽和发光。
 */
import type { CSSProperties, ReactNode } from 'react';
import { ArrowLeftRight, Ban, Sparkles } from 'lucide-react';
import { CrystalIcon } from '../../components/Crystal';
import type { GameCard, Gem } from '../../lib/api';

export const GEMS: Gem[] = ['rose', 'violet', 'teal', 'amber'];
export const GEM_NAMES: Record<Gem, string> = { rose: '蔷薇', violet: '紫晶', teal: '青玉', amber: '琥珀' };
export const FACE_ORDER = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'skip', 'reverse', 'draw2', 'wild', 'wild4'];

export const isWild = (c: GameCard) => c.face === 'wild' || c.face === 'wild4';
export function cardLabel(c: GameCard) {
  if (c.face === 'wild') return c.gem ? `变色（${GEM_NAMES[c.gem]}）` : '变色';
  if (c.face === 'wild4') return c.gem ? `变色 +4（${GEM_NAMES[c.gem]}）` : '变色 +4';
  const f = c.face === 'draw2' ? '+2' : c.face === 'skip' ? '跳过' : c.face === 'reverse' ? '反转' : c.face;
  return `${GEM_NAMES[c.gem!]} ${f}`;
}

function FaceMark({ face, size }: { face: GameCard['face']; size: number }) {
  if (face === 'skip') return <Ban size={size} strokeWidth={2.8} />;
  if (face === 'reverse') return <ArrowLeftRight size={size} strokeWidth={2.8} />;
  if (face === 'draw2') return <>+2</>;
  if (face === 'wild4') return <>+4</>;
  if (face === 'wild') return <Sparkles size={size} strokeWidth={2.4} />;
  return <>{face}</>;
}

export type CardSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';
const MARK: Record<CardSize, number> = { xs: 6, sm: 9, md: 20, lg: 26, xl: 32 };

/** 一个颜色小圆点（颜色提示、选颜色用） */
export function GemDot({ gem, size = 12 }: { gem: Gem; size?: number }) {
  return <span className={`gem-dot gem-${gem}`} style={{ width: size, height: size }} aria-hidden />;
}

export function CardFace({ card, size = 'md', className = '', style, children }: { card: GameCard; size?: CardSize; className?: string; style?: CSSProperties; children?: ReactNode }) {
  const wild = isWild(card);
  const cls = `ccard ccard-${size} ${wild ? 'ccard-wild' : ''} ${card.gem ? `gem-${card.gem}` : ''} ${wild && card.gem ? 'picked' : ''} ${className}`;
  const small = size === 'xs' || size === 'sm';
  return (
    <span className={cls} style={style} role="img" aria-label={cardLabel(card)}>
      <span className="ccard-panel">
        <span className="ccard-gem">
          <FaceMark face={card.face} size={MARK[size]} />
        </span>
        {!small && (
          <>
            <span className="ccard-corner tl">
              <FaceMark face={card.face} size={MARK[size] * 0.5} />
            </span>
            <span className="ccard-corner br">
              <FaceMark face={card.face} size={MARK[size] * 0.5} />
            </span>
          </>
        )}
      </span>
      {children}
    </span>
  );
}

export function CardBack({ size = 'md', className = '', style }: { size?: CardSize; className?: string; style?: CSSProperties }) {
  return (
    <span className={`ccard ccard-${size} ccard-back ${className}`} style={style} aria-hidden>
      <span className="ccard-panel">
        {size !== 'xs' && (
          <span className="ccard-back-gem">
            <CrystalIcon size={MARK[size] * 0.9} />
          </span>
        )}
      </span>
    </span>
  );
}
