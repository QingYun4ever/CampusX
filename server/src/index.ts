import fs from 'node:fs';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyError } from 'fastify';
import { type SessionUser, touchSeen, userFromToken } from './auth.ts';
import { config } from './config.ts';
import { get, now, tx } from './db.ts';
import { resumePending } from './moderation.ts';
import { resumeAssistant } from './assistant.ts';
import { endBoosts } from './boosts.ts';
import { registerSiteUploadRoutes, startSiteUploads } from './site-uploads.ts';
import { registerVideoFiles, startVideos, videoRoutes } from './videos.ts';
import { appRoutes } from './routes/app.ts';
import { authRoutes } from './routes/auth.ts';
import { boardRoutes } from './routes/boards.ts';
import { crystalRoutes } from './routes/crystals.ts';
import { eventRoutes } from './routes/events.ts';
import { emojiPackRoutes } from './routes/emoji-packs.ts';
import { seedEmojiPacks } from './emoji-packs.ts';
import { installMetrics } from './metrics.ts';
import { loadRoutes } from './routes/load.ts';
import { startObjectStore } from './object-store.ts';
import { dmRoutes } from './routes/dm.ts';
import { groupRoutes, startGroupEncryption } from './routes/groups.ts';
import { channelRoutes } from './routes/channels.ts';
import { gameRoutes } from './routes/games.ts';
import { miscRoutes } from './routes/misc.ts';
import { postRoutes } from './routes/posts.ts';
import { safetyRoutes } from './routes/safety.ts';
import { checkMaintenance, siteRoutes } from './routes/site.ts';
import { securityRoutes } from './routes/security.ts';
import { userRoutes } from './routes/users.ts';
import { HttpError } from './util.ts';
import { trustProxyFn } from './ip.ts';
import { backupRoutes } from './routes/backup.ts';
import { startBackups } from './backup.ts';
import { botRoutes } from './routes/bots.ts';
import { companionRoutes } from './routes/companions.ts';
import { registerBotApi, startBots } from './bots.ts';
import { startPixiv } from './pixiv.ts';
import { sweepExpiredPro } from './pro.ts';

declare module 'fastify' {
  interface FastifyRequest {
    user: SessionUser | null;
  }
}

const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? 'info',
    // 机器人接口的地址里带着 token，日志里抹掉
    serializers: {
      req: (req) => ({ method: req.method, url: req.url.replace(/\/bot\d+:[^/?]+/, '/bot<token>'), remoteAddress: req.ip }),
    },
  },
  trustProxy: config.trustProxyHops ? trustProxyFn(config.trustProxyHops) : false,
  bodyLimit: 1024 * 1024,
});

await app.register(cors, {
  origin: (origin, cb) => cb(null, !origin || config.corsOrigins.includes(origin)),
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  // App 跨域请求要能读到服务器处理时间，才能算出网络花了多久
  exposedHeaders: ['X-Server-Time'],
});
installMetrics(app);
await app.register(rateLimit, { max: 600, timeWindow: '1 minute' });
await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 1 } });

app.addHook('onSend', async (req, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'same-origin');
  const pathname = req.url.split('?', 1)[0];
  if (/^\/api\/(?:auth\/login(?:\/2fa)?|me\/(?:security|password|email(?:\/start|\/confirm)?|2fa(?:\/setup|\/confirm)?))$/.test(pathname)) {
    reply.header('Cache-Control', 'no-store');
  }
});

app.decorateRequest('user', null);
app.addHook('onRequest', async (req) => {
  const h = req.headers.authorization;
  req.user = h?.startsWith('Bearer ') ? userFromToken(h.slice(7)) : null;
  // App 后台取推送不算「在线」
  if (req.user && !req.url.startsWith('/api/push/')) touchSeen(req.user.id);
});

// 除登录/注册/验证码外，所有 API 都需要登录（平台只对同学开放）
const PUBLIC_API = [
  '/api/captcha',
  '/api/auth/login',
  '/api/auth/login/2fa',
  '/api/auth/register',
  '/api/auth/invite/check',
  '/api/auth/username/check',
  '/api/auth/logout',
  '/api/health',
  '/api/app/latest',
  '/api/status',
];
app.addHook('preHandler', async (req) => {
  const url = req.url.split('?')[0];
  // 机器人接口用地址里的 token 认证（bots.ts）
  if (/^\/api\/bot\d+:/.test(url)) {
    checkMaintenance(req);
    return;
  }
  if (url.startsWith('/api/') && !PUBLIC_API.includes(url) && !req.user) {
    throw new HttpError(401, '请先登录');
  }
  // 维护中：只有管理员能用
  checkMaintenance(req);
});

app.setErrorHandler((err: FastifyError | HttpError, req, reply) => {
  if (err instanceof HttpError) return reply.status(err.status).send({ ...err.data, error: err.message });
  const status = err.statusCode ?? 500;
  if (status === 429) return reply.status(429).send({ error: '操作太频繁，请稍后再试' });
  if (status === 413 || err.code === 'FST_REQ_FILE_TOO_LARGE') {
    return reply.status(413).send({ error: '文件太大了' });
  }
  if (status < 500) return reply.status(status).send({ error: err.message });
  req.log.error(err);
  return reply.status(500).send({ error: '服务器出错了，请稍后再试' });
});

await app.register(
  async (api) => {
    api.get('/health', async (_req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return { ok: true, time: now(), serverStartedAt: performance.timeOrigin };
    });
    await api.register(authRoutes);
    await api.register(securityRoutes);
    await api.register(postRoutes);
    await api.register(userRoutes);
    await api.register(boardRoutes);
    await api.register(miscRoutes);
    await api.register(dmRoutes);
    await api.register(groupRoutes);
    await api.register(channelRoutes);
    await api.register(gameRoutes);
    await api.register(safetyRoutes);
    await api.register(siteRoutes);
    await api.register(appRoutes);
    await api.register(crystalRoutes);
    await api.register(eventRoutes);
    await api.register(videoRoutes);
    await api.register(emojiPackRoutes);
    await api.register(loadRoutes);
    await api.register(backupRoutes);
    await api.register(botRoutes);
    await api.register(companionRoutes);
  },
  { prefix: '/api' },
);

registerBotApi(app);
startSiteUploads();
startObjectStore();
startBackups();
startBots();
startPixiv();
startGroupEncryption();
sweepExpiredPro();
setInterval(() => {
  try {
    sweepExpiredPro();
  } catch (err) {
    app.log.error({ err }, '清理过期 Pro 失败');
  }
}, 10 * 60_000).unref();
registerSiteUploadRoutes(app);
await startVideos();
registerVideoFiles(app);

const settleBoosts = () => {
  try {
    tx(endBoosts);
  } catch (err) {
    app.log.error({ err }, '推流结算失败');
  }
};
settleBoosts();
const boostTimer = setInterval(settleBoosts, 60_000).unref();
app.addHook('onClose', async () => { clearInterval(boostTimer); });

// 生产环境：同时托管前端构建产物（SPA）
const hasWeb = fs.existsSync(config.webDist);
if (hasWeb) {
  // 按请求查找文件（重新构建前端后无需重启后端）；hash 文件名的资源可长期缓存
  await app.register(fastifyStatic, {
    root: config.webDist,
    prefix: '/',
    // 构建时给动态表情的 JSON 写了 .gz，浏览器支持就直接发压缩版
    preCompressed: true,
    setHeaders: (reply, filePath) => {
      reply.header(
        'Cache-Control',
        /[\\/]assets[\\/]/.test(filePath) ? 'public, max-age=31536000, immutable' : 'no-cache',
      );
    },
  });
}
app.setNotFoundHandler((req, reply) => {
  const url = req.url.split('?')[0];
  const isPage = !/\.[a-z0-9]+$/i.test(url); // 带扩展名的是静态资源，缺失就 404
  if (hasWeb && req.method === 'GET' && isPage && !url.startsWith('/api/') && !url.startsWith('/uploads/')) {
    reply.header('Cache-Control', 'no-cache');
    return reply.sendFile('index.html', config.webDist);
  }
  return reply.status(404).send({ error: '找不到该资源' });
});

if (!get('SELECT 1 FROM users LIMIT 1')) {
  app.log.warn('站点尚未初始化。在服务端运行 npm run invite -w server -- --bootstrap 获取管理员初始化邀请码。');
}

await app.listen({ port: config.port, host: config.host });
resumePending();
resumeAssistant();
// 随代码带的官方表情包：第一次启动时导入（后台慢慢导，不耽误启动）
void seedEmojiPacks().catch((err) => app.log.error({ err }, '导入官方表情包失败'));
