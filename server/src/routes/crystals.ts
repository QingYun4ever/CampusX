import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { run, tx } from '../db.ts';

/** 管理员清掉不合适的头衔 */
const clearTitle = (username: string) => run("UPDATE users SET pro_title = '' WHERE username = $n", { n: username });
import { buyDecoration, checkinIntentSchema, claimDaily, claimTask, crystalCheckin, CRYSTAL, history, makeupCheckin, tipPost, wallet } from '../crystals.ts';
import { buyPro, getProConfig, grantPro, proConfigSchema, proMembers, proStatus, proStyleSchema, saveProConfig, setProStyle, setProVerified } from '../pro.ts';
import { get } from '../db.ts';
import { HttpError } from '../util.ts';
import { userById } from './users-common.ts';
import { boostPost, boostStatus, endBoosts } from '../boosts.ts';
import { assertCanInteract } from '../serialize.ts';
import { resolveTarget } from './posts.ts';
import { cursorNum, me, parse } from '../util.ts';
import { createMyInvite, myInvites } from '../invites.ts';
import { getBotSiteConfig } from '../bots.ts';
import { getAssistantConfig } from '../assistant.ts';

export async function crystalRoutes(app: FastifyInstance) {
  app.get('/me/crystals', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return wallet(me(req).id);
  });

  app.get('/me/crystals/log', async (req) => {
    const user = me(req);
    const before = cursorNum((req.query as { cursor?: string }).cursor);
    const items = history(user.id, before);
    return { items, nextCursor: items.length >= 30 ? String(items[items.length - 1].id) : null };
  });

  app.post('/me/crystals/checkin', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const { skipMakeup } = parse(checkinIntentSchema, req.body);
    const res = tx(() => crystalCheckin(user.id, skipMakeup));
    return { gained: res?.gained ?? 0, already: !res, wallet: wallet(user.id) };
  });

  app.post('/me/crystals/tasks/:id/claim', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const gained = tx(() => claimTask(user.id, (req.params as { id: string }).id));
    return { gained, wallet: wallet(user.id) };
  });

  app.post('/me/crystals/daily/:id/claim', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const gained = tx(() => claimDaily(user.id, (req.params as { id: string }).id));
    return { gained, wallet: wallet(user.id) };
  });

  app.post('/me/crystals/makeup', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const r = tx(() => makeupCheckin(user.id));
    return { ...r, wallet: wallet(user.id) };
  });

  /* ---------- Pro ---------- */
  app.get('/me/pro', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const c = getBotSiteConfig();
    const k = getAssistantConfig();
    // AI 聊天的免费次数（普通 / Pro），Pro 页的权益里显示
    return { ...proStatus(me(req).id), ai: { chat: [c.aiDailyPerUser, c.aiDailyPro], kirk: k.enabled ? [k.dailyLimit, k.dailyLimitPro] : null, kirkName: k.displayName } };
  });

  const proQuoteSchema = proConfigSchema.pick({ price: true, days: true });
  app.post('/me/pro/buy', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const quote = parse(proQuoteSchema, req.body);
    tx(() => buyPro(user.id, quote));
    return { pro: proStatus(user.id), wallet: wallet(user.id), user: userById(user.id) };
  });

  app.patch('/me/pro/style', async (req) => {
    const user = me(req);
    const body = parse(proStyleSchema, req.body);
    tx(() => setProStyle(user.id, body));
    return { pro: proStatus(user.id), user: userById(user.id) };
  });

  app.put('/me/pro/verified', async (req) => {
    const user = me(req);
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    tx(() => setProVerified(user.id, on));
    return { pro: proStatus(user.id), user: userById(user.id) };
  });

  const adminOnly = (req: Parameters<typeof me>[0]) => {
    const u = me(req);
    if (u.role !== 'admin') throw new HttpError(403, '需要管理员权限');
    return u;
  };
  app.get('/admin/pro', async (req) => {
    adminOnly(req);
    return { config: getProConfig(), members: proMembers() };
  });
  app.put('/admin/pro', async (req) => {
    adminOnly(req);
    return saveProConfig(parse(proConfigSchema, req.body));
  });
  app.post('/admin/pro/grant', async (req) => {
    adminOnly(req);
    const body = parse(z.object({ username: z.string().trim().min(1, '请填写用户名').max(40), days: z.number().int().min(-3650).max(3650) }), req.body);
    const u = get<{ id: number; role: string }>('SELECT id, role FROM users WHERE username = $n', { n: body.username.replace(/^@/, '') });
    if (!u || u.role === 'bot') throw new HttpError(404, '没有这个用户');
    const until = tx(() => grantPro(u.id, body.days));
    return { until, members: proMembers() };
  });
  /** 收回 Pro 蓝 V（冒充别人之类）：收回后这个人不能再领；restore 恢复成可以领 */
  app.post('/admin/pro/revoke-verified', async (req) => {
    adminOnly(req);
    const body = parse(z.object({ username: z.string().trim().min(1).max(40), restore: z.boolean().default(false) }), req.body);
    const r = run('UPDATE users SET pro_verified = $v WHERE username = $n', { v: body.restore ? 0 : -1, n: body.username.replace(/^@/, '') });
    if (!r.changes) throw new HttpError(404, '没有这个用户');
    return { ok: true };
  });
  app.post('/admin/pro/clear-title', async (req) => {
    adminOnly(req);
    const body = parse(z.object({ username: z.string().trim().min(1).max(40) }), req.body);
    tx(() => clearTitle(body.username.replace(/^@/, '')));
    return { ok: true };
  });

  /* ---------- 邀请同学 ---------- */
  app.get('/me/invites', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return myInvites(me(req).id);
  });

  app.post('/me/invites', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    tx(() => createMyInvite(user.id));
    return myInvites(user.id);
  });

  app.post('/me/decorations/:id/buy', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const spent = tx(() => buyDecoration(user.id, (req.params as { id: string }).id));
    return { spent, wallet: wallet(user.id) };
  });

  const tipSchema = z.object({ amount: z.number().int() });
  app.post('/posts/:id/tip', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const { amount } = parse(tipSchema, req.body);
    return tx(() => {
      const target = resolveTarget(Number((req.params as { id: string }).id), user.id);
      assertCanInteract(user.id, target.author_id);
      return tipPost(user.id, target, amount);
    });
  });

  /* ---------- 推流 ---------- */
  app.get('/posts/:id/boost', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const user = me(req);
    const target = resolveTarget(Number((req.params as { id: string }).id), user.id);
    tx(endBoosts);
    return boostStatus(target.id, user.id);
  });

  app.post('/posts/:id/boost', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const { amount } = parse(tipSchema, req.body);
    return tx(() => {
      const target = resolveTarget(Number((req.params as { id: string }).id), user.id);
      assertCanInteract(user.id, target.author_id);
      const reach = boostPost(user.id, target.id, amount);
      return { reach, status: boostStatus(target.id, user.id), wallet: wallet(user.id) };
    });
  });

  app.get('/crystals/rules', async () => CRYSTAL);
}
