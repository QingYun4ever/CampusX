import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  adminBotList, botDTO, botInfo, botSiteSchema, createBot, createBotSchema, deleteBot, deleteJob, fetchFromApi, getBotSiteConfig, myBots,
  ownedBot, patchBot, patchBotSchema, postableBoards, resetToken, runJobNow, saveBotSiteConfig, saveJob, setBotDisabled,
} from '../bots.ts';
import { checkUrl, FetchError } from '../safe-fetch.ts';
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

  app.patch('/bots/:id', async (req) => {
    const user = me(req);
    try {
      return patchBot(user, idOf(req), parse(patchBotSchema, req.body));
    } catch (e) {
      if (e instanceof FetchError) throw new HttpError(400, `取图地址：${e.message}`);
      throw e;
    }
  });

  app.post('/bots/:id/token', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (req) => {
    return { token: resetToken(me(req), idOf(req)) };
  });

  app.delete('/bots/:id', async (req) => {
    deleteBot(me(req), idOf(req));
    return { ok: true };
  });

  app.get('/bots/:id/boards', async (req) => {
    const b = ownedBot(me(req), idOf(req));
    return postableBoards(b.owner_id).map((x) => ({ slug: x.slug, name: x.name }));
  });

  const wrapFetch = async <T>(fn: () => T | Promise<T>) => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof FetchError) throw new HttpError(400, e.message);
      throw e;
    }
  };

  app.post('/bots/:id/jobs', async (req) => wrapFetch(() => saveJob(me(req), idOf(req), null, req.body)));
  app.put('/bots/:id/jobs/:job', async (req) => wrapFetch(() => saveJob(me(req), idOf(req), idOf(req, 'job'), req.body)));
  app.delete('/bots/:id/jobs/:job', async (req) => deleteJob(me(req), idOf(req), idOf(req, 'job')));
  app.post('/bots/:id/jobs/:job/run', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (req) =>
    runJobNow(me(req), idOf(req), idOf(req, 'job')));

  /** 试一下取图地址：返回取到的图片地址、文字，不发帖 */
  app.post('/bots/:id/test-source', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    ownedBot(me(req), idOf(req));
    const body = parse(z.object({ url: z.string().trim().min(1).max(500), imagePath: z.string().max(100).default(''), textPath: z.string().max(100).default('') }), req.body);
    return wrapFetch(async () => {
      checkUrl(body.url);
      const got = await fetchFromApi(body.url, body.imagePath, body.textPath, true);
      return {
        imageUrl: got.imageUrl,
        imageBytes: got.image?.buffer.length ?? 0,
        imageType: got.image?.ext ?? null,
        // 让主人在面板里看一眼取到的图
        preview: got.image && got.image.buffer.length < 3 * 1024 * 1024 ? `data:image/${got.image.ext === 'jpg' ? 'jpeg' : got.image.ext};base64,${got.image.buffer.toString('base64')}` : null,
        text: got.text,
      };
    });
  });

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
