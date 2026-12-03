import { WEB_ORIGIN } from './api';

/** 本次打开页面里已经确认过的（禁止本地存储时也不用反复问） */
const acknowledged = new Set<string>();

/** 第一次和某个机器人互动前提醒：消息会交给机器人的运营者 / 第三方 AI。确认过就记住 */
export function confirmBotInteraction(meId: number, bot: { id: number; username: string }) {
  const key = `txq_bot_disclosure:${WEB_ORIGIN}:${meId}:${bot.id}`;
  if (acknowledged.has(key)) return true;
  try {
    if (localStorage.getItem(key) === '1') return true;
  } catch {
    /* 禁止本地存储时，在本次打开的页面中记住确认。 */
  }
  if (!window.confirm(
    `与机器人 @${bot.username} 互动前请注意：\n\n` +
    '消息文字、图片张数、你的账号标识和按钮操作，可能通过 Webhook（自动转发）或机器人接口交给运营者的外部服务。' +
    '启用 AI 回复时，近期对话文字可能发送给第三方 AI 服务。\n\n' +
    '请不要发送密码、验证码或其他敏感信息。是否继续？',
  )) return false;
  acknowledged.add(key);
  try {
    localStorage.setItem(key, '1');
  } catch {
    /* 本次已记住确认。 */
  }
  return true;
}
