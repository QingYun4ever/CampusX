import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  adminBotList, botDTO, botInfo, botSiteSchema, createBot, createBotSchema, deleteBot, getBotSiteConfig, leaveBoard, myBots,
  ownedBot, patchBot, patchBotSchema, resetToken, saveBotSiteConfig, setBotDisabled,
} from '../bots.ts';
import { fetchNow, pixivPanel, postItems, rejectItems, savePixivConfig } from '../pixiv.ts';
import { HttpError, me, parse } from '../util.ts';

const idOf = (req: FastifyRequest, key = 'id') => Number((req.params as Record<string, string>)[key]);
function admin(req: FastifyRequest) {
  const user = me(req);
  if (user.role !== 'admin') throw new HttpError(403, '需要管理员权限');
  return user;
}

export async function botRoutes(app: FastifyInstance) {
  app.get('/bots/mine', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return myBots(me(req));
  });

  app.post('/bots', { config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } }, async (req) => {
    const user = me(req);
    const { id, token } = createBot(user, parse(createBotSchema, req.body));
    return { bot: botDTO(id), token };
  });

  app.get('/bots/info/:username', async (req) => botInfo((req.params as { username: string }).username));

  app.get('/bots/:id', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const user = me(req);
    ownedBot(user, idOf(req));
    return botDTO(idOf(req));
  });

  app.patch('/bots/:id', async (req) => patchBot(me(req), idOf(req), parse(patchBotSchema, req.body)));

  app.post('/bots/:id/token', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (req) => {
    return { token: resetToken(me(req), idOf(req)) };
  });

  app.delete('/bots/:id', async (req) => {
    deleteBot(me(req), idOf(req));
    return { ok: true };
  });

  /** 主人把机器人移出某个吧 */
  app.delete('/bots/:id/boards/:slug', async (req) => leaveBoard(me(req), idOf(req), (req.params as { slug: string }).slug));

  /* ---------- Pixiv 日榜机器人（管理员） ---------- */
  app.get('/bots/:id/pixiv', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return pixivPanel(me(req), idOf(req), String((req.query as { status?: string }).status ?? 'pending'));
  });
  app.put('/bots/:id/pixiv/config', async (req) => savePixivConfig(me(req), idOf(req), req.body));
  app.post('/bots/:id/pixiv/fetch', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (req) => fetchNow(me(req), idOf(req)));
  app.post('/bots/:id/pixiv/reject', async (req) => {
    const { ids } = parse(z.object({ ids: z.array(z.number().int()).min(1).max(200) }), req.body);
    return rejectItems(me(req), idOf(req), ids);
  });
  app.post('/bots/:id/pixiv/post', { config: { rateLimit: { max: 20, timeWindow: '10 minutes' } } }, async (req) => postItems(me(req), idOf(req), req.body));

  /* ---------- 管理后台 ---------- */
  app.get('/admin/bots', async (req) => {
    admin(req);
    return { config: getBotSiteConfig(), bots: adminBotList() };
  });
  app.put('/admin/bots/config', async (req) => {
    admin(req);
    return saveBotSiteConfig(parse(botSiteSchema, req.body));
  });
  app.patch('/admin/bots/:id', async (req) => {
    admin(req);
    const { disabled } = parse(z.object({ disabled: z.boolean() }), req.body);
    setBotDisabled(idOf(req), disabled);
    return { ok: true };
  });
}
