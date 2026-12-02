/**
 * 晶牌机器人难度：大厅、开房弹窗、等人的房间都用这个选择器。
 */
import type { BotLevel } from '../../lib/api';
import { CrystalIcon } from '../../components/Crystal';

export const LEVELS: { id: BotLevel; name: string; hint: string }[] = [
  { id: 'easy', name: '简单', hint: '常常看漏能出的牌' },
  { id: 'normal', name: '普通', hint: '先出功能牌，留着变色牌' },
  { id: 'hard', name: '困难', hint: '会记牌，几个机器人联手对付你' },
];
export const LEVEL_NAME: Record<BotLevel, string> = { easy: '简单', normal: '普通', hard: '困难' };
/** 旧服务器没有按难度的奖励，退回普通的 */
export const FALLBACK_REWARDS: Record<BotLevel | 'pvp', number> = { easy: 2, normal: 5, hard: 10, pvp: 8 };

const KEY = 'game_bot_level';
export function savedLevel(): BotLevel {
  try {
    const v = localStorage.getItem(KEY);
    if (v === 'easy' || v === 'normal' || v === 'hard') return v;
  } catch {
    /* 隐私模式 */
  }
  return 'normal';
}
export function saveLevel(v: BotLevel) {
  try {
    localStorage.setItem(KEY, v);
  } catch {
    /* 隐私模式 */
  }
}

export function LevelPicker({
  value,
  onChange,
  rewards,
  disabled,
  compact,
}: {
  value: BotLevel;
  onChange: (v: BotLevel) => void;
  rewards?: Record<BotLevel | 'pvp', number>;
  disabled?: boolean;
  compact?: boolean;
}) {
  return (
    <div className={`level-picker ${compact ? 'compact' : ''}`} role="radiogroup" aria-label="机器人难度">
      {LEVELS.map((l) => (
        <button
          key={l.id}
          type="button"
          role="radio"
          aria-checked={value === l.id}
          className={`level-opt level-${l.id} ${value === l.id ? 'on' : ''}`}
          disabled={disabled}
          onClick={() => onChange(l.id)}
        >
          <b>{l.name}</b>
          {!compact && <span className="level-hint">{l.hint}</span>}
          {rewards && (
            <span className="level-reward">
              赢 +{rewards[l.id]} <CrystalIcon size={12} />
            </span>
          )}
        </button>
      ))}
    </div>
  );
}
