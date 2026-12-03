/** 伙伴（带 Live2D 形象的聊天机器人）、饭碗、亲密度、小屋。逻辑在 companions.ts */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { tx } from '../db.ts';
import { me, parse } from '../util.ts';
import {
  buyRice, buyRiceSchema, chatQuota, companionDetail, companionsOf, exploreCompanions, feed, myCompanions, pat, riceWallet, roomSchema,
  setRoom, visit,
} from '../companions.ts';
import { getBotSiteConfig } from '../bots.ts';
import { kirkUsage } from '../assistant.ts';
import { get } from '../db.ts';
import { HttpError } from '../util.ts';

/** 小屋（喂饭、布置）还在测试，只开放给管理员 */
const roomTester = (req: FastifyRequest) => {
  const user = me(req);
  if (user.role !== 'admin') throw new HttpError(403, '小屋还没开放');
  return user;
};
const nameOf = (req: FastifyRequest) => (req.params as { username: string }).username;
const quotaConfig = () => {
  const s = getBotSiteConfig();
  return { free: s.aiDailyPerUser, pro: s.aiDailyPro };
};

export async function companionRoutes(app: FastifyInstance) {
  app.get('/companions/mine', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return myCompanions(me(req));
  });

  app.get('/companions/explore', async (req) => {
    const sort = (req.query as { sort?: string }).sort === 'new' ? 'new' : 'hot';
    return exploreCompanions(me(req), sort);
  });

  app.get('/companions/by/:username', async (req) => {
    const u = get<{ id: number }>('SELECT id FROM users WHERE username = $n', { n: nameOf(req) });
    if (!u) throw new HttpError(404, '没有这个用户');
    return { items: companionsOf(u.id) };
  });

  /** 饭碗：余额、套餐、记录、今天的免费额度 */
  app.get('/companions/rice', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const user = me(req);
    const q = quotaConfig();
    return { ...riceWallet(user.id), chat: chatQuota(user.id, q.free, q.pro), kirk: kirkUsage(user.id) };
  });

  app.post('/companions/rice/buy', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const user = me(req);
    const body = parse(buyRiceSchema, req.body);
    return tx(() => buyRice(user.id, body));
  });

  app.get('/companions/c/:username', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return tx(() => companionDetail(me(req), nameOf(req), quotaConfig()));
  });

  app.post('/companions/c/:username/visit', async (req) => tx(() => visit(me(req), nameOf(req))));

  app.post('/companions/c/:username/pat', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) =>
    tx(() => pat(me(req), nameOf(req))));

  app.post('/companions/c/:username/feed', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const user = roomTester(req);
    return tx(() => feed(user, nameOf(req)));
  });

  app.put('/companions/c/:username/room', async (req) => {
    const user = roomTester(req);
    const body = parse(roomSchema, req.body);
    return tx(() => setRoom(user, nameOf(req), body));
  });
}
