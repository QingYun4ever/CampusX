/**
 * 内置的 Live2D 形象：Live2D 官方示例模型（Free Material License，见 LICENSE.md）。
 * 表情、动作对应关系是看过每个模型以后手配的；box 是角色在模型画布里实际占的上下范围（量出来的）。
 */
export const EMOTIONS = ['calm', 'happy', 'shy', 'sad', 'angry', 'surprised', 'thinking'] as const;
export type Emotion = (typeof EMOTIONS)[number];
export const EMOTION_NAMES: Record<Emotion, string> = {
  calm: '平常',
  happy: '开心',
  shy: '害羞',
  sad: '难过',
  angry: '生气',
  surprised: '惊讶',
  thinking: '思考',
};

/**
 * 取景：把角色从 from 到 to 这一段（0 头顶，1 脚底）放到容器高度的 top 到 bottom 之间，水平居中。
 */
export interface Framing {
  from: number;
  to: number;
  top: number;
  bottom: number;
}
export type FramingName = 'stage' | 'room' | 'card';

interface Act {
  exp?: string;
  motion?: [string, number];
}
export interface ModelInfo {
  id: string;
  name: string;
  desc: string;
  /** 嘴巴张合的参数；没有就不动嘴 */
  mouth: string | null;
  /** 点它时随机播的动作组 */
  tapGroup: string | null;
  emotions: Partial<Record<Emotion, Act>>;
  /** 角色在模型画布里的上下范围（占画布高度的比例） */
  box: [number, number];
  /** 角色水平中心在画布里的位置（不在正中时才写） */
  cx?: number;
  /** Q 版：舞台上显示全身 */
  chibi?: boolean;
  /** 单独调过的取景 */
  framing?: Partial<Record<FramingName, Framing>>;
}

export const MODELS: Record<string, ModelInfo> = {
  hiyori: {
    id: 'hiyori',
    name: '日和',
    desc: '元气的高中女生',
    mouth: 'ParamMouthOpenY',
    tapGroup: 'TapBody',
    // 没有表情文件，用动作表现
    emotions: { happy: { motion: ['TapBody', 0] }, surprised: { motion: ['Idle', 3] }, shy: { motion: ['Idle', 5] }, thinking: { motion: ['Idle', 7] } },
    box: [0.075, 1],
  },
  haru: {
    id: 'haru',
    name: '春',
    desc: '温柔的制服女孩',
    mouth: 'ParamMouthOpenY',
    tapGroup: 'TapBody',
    emotions: {
      calm: { exp: 'F01' },
      happy: { exp: 'F02', motion: ['TapBody', 0] },
      shy: { exp: 'F07' },
      sad: { exp: 'F08' },
      angry: { exp: 'F04' },
      surprised: { exp: 'F03', motion: ['TapBody', 2] },
      thinking: { exp: 'F06' },
    },
    box: [0.045, 0.96],
  },
  mao: {
    id: 'mao',
    name: '真央',
    desc: '会魔法的见习魔女',
    mouth: 'ParamA',
    tapGroup: 'TapBody',
    emotions: {
      calm: { exp: 'exp_01' },
      happy: { exp: 'exp_02', motion: ['TapBody', 0] },
      shy: { exp: 'exp_06' },
      sad: { exp: 'exp_05' },
      angry: { exp: 'exp_08' },
      surprised: { exp: 'exp_07', motion: ['TapBody', 1] },
      thinking: { exp: 'exp_03' },
    },
    box: [0.08, 0.98],
  },
  natori: {
    id: 'natori',
    name: '名取',
    desc: '戴眼镜的西装少年',
    mouth: 'ParamMouthOpenY',
    tapGroup: 'TapBody',
    emotions: {
      calm: { exp: 'Normal' },
      happy: { exp: 'Smile', motion: ['TapBody', 0] },
      shy: { exp: 'Blushing' },
      sad: { exp: 'Sad' },
      angry: { exp: 'Angry' },
      surprised: { exp: 'Surprised' },
      thinking: { exp: 'exp_05' },
    },
    box: [0.06, 0.96],
  },
  rice: {
    id: 'rice',
    name: '米粒',
    desc: '戴帽子的小魔法师',
    mouth: null,
    tapGroup: 'TapBody',
    emotions: { happy: { motion: ['TapBody', 0] }, surprised: { motion: ['TapBody', 1] } },
    box: [0.13, 0.95],
    cx: 0.68,
    chibi: true,
    framing: { card: { from: 0, to: 0.42, top: 0.06, bottom: 1.02 } },
  },
  mark: {
    id: 'mark',
    name: '马克',
    desc: '大眼睛的小男孩',
    mouth: null,
    tapGroup: 'Idle',
    emotions: { happy: { motion: ['Idle', 1] }, surprised: { motion: ['Idle', 2] } },
    box: [0.2, 0.78],
    chibi: true,
  },
  wanko: {
    id: 'wanko',
    name: '旺仔',
    desc: '住在饭碗里的小狗',
    mouth: 'PARAM_MOUTH_OPEN_Y',
    tapGroup: 'TapBody',
    emotions: { happy: { motion: ['TapBody', 0] }, surprised: { motion: ['TapBody', 1] }, sad: { motion: ['Idle', 1] } },
    box: [0.42, 0.85],
    chibi: true,
  },
};

export const MODEL_LIST = Object.values(MODELS);

/** 各种取景（普通 / Q 版） */
export const FRAMINGS: Record<FramingName, [Framing, Framing]> = {
  // 伙伴主页：上半身，下面留给对话
  stage: [
    { from: 0, to: 0.55, top: 0.04, bottom: 0.74 },
    { from: 0, to: 1, top: 0.08, bottom: 0.66 },
  ],
  // 小屋：全身站在地板上
  room: [
    { from: 0, to: 1, top: 0.2, bottom: 0.93 },
    { from: 0, to: 1, top: 0.46, bottom: 0.93 },
  ],
  // 卡片：头像特写
  card: [
    { from: 0, to: 0.3, top: 0.08, bottom: 1.02 },
    { from: 0, to: 1, top: 0.08, bottom: 0.94 },
  ],
};

const PREVIEWS = import.meta.glob('./previews/*.webp', { query: '?url', import: 'default', eager: true }) as Record<string, string>;
/** 形象的静态预览图（列表、卡片用，不跑 Live2D） */
export const previewOf = (id: string | null | undefined) => (id ? PREVIEWS[`./previews/${id}.webp`] ?? null : null);
