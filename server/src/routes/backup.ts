import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { verifyPassword } from '../auth.ts';
import {
  backupOverview, backupSettingsSchema, deleteLocal, deleteRemote, exportBackupKey, prepareRestore, restartForRestore,
  runBackup, saveBackupSettings,
} from '../backup.ts';
import { get } from '../db.ts';
import { HttpError, me, parse } from '../util.ts';

function admin(req: FastifyRequest) {
  const user = me(req);
  if (user.role !== 'admin') throw new HttpError(403, '需要管理员权限');
  return user;
}

/** 恢复、导出密钥这种操作要再输一次密码 */
async function confirmPassword(userId: number, password: string) {
  const row = get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $id', { id: userId });
  if (!row || !(await verifyPassword(password, row.password_hash))) throw new HttpError(403, '密码不对');
}

const wrap = async <T>(fn: () => Promise<T> | T) => {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, (e as Error).message);
  }
};

export async function backupRoutes(app: FastifyInstance) {
  app.get('/admin/backups', async (req, reply) => {
    admin(req);
    reply.header('Cache-Control', 'no-store');
    return backupOverview();
  });

  app.put('/admin/backups/settings', async (req) => {
    admin(req);
    return saveBackupSettings(parse(backupSettingsSchema, req.body));
  });

  app.post('/admin/backups/run', { config: { rateLimit: { max: 6, timeWindow: '10 minutes' } } }, async (req) => {
    const user = admin(req);
    const status = await wrap(() => runBackup(`手动（@${user.username}）`));
    if (!status.lastOk) throw new HttpError(500, `备份失败：${status.lastError}`);
    return status;
  });

  app.delete('/admin/backups/local/:name', async (req) => {
    admin(req);
    await wrap(() => deleteLocal((req.params as { name: string }).name));
    return { ok: true };
  });

  app.post('/admin/backups/remote/delete', async (req) => {
    admin(req);
    const { key } = parse(z.object({ key: z.string().max(200) }), req.body);
    await wrap(() => deleteRemote(key));
    return { ok: true };
  });

  app.post('/admin/backups/key', { config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } }, async (req) => {
    const user = admin(req);
    const { password } = parse(z.object({ password: z.string().min(1, '请输入密码').max(200) }), req.body);
    await confirmPassword(user.id, password);
    return { key: exportBackupKey() };
  });

  const restoreSchema = z.object({
    type: z.enum(['local', 'remote']),
    name: z.string().min(1).max(200),
    password: z.string().min(1, '请输入密码').max(200),
    key: z.string().trim().max(100).optional(),
  });
  app.post('/admin/backups/restore', { config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } }, async (req) => {
    const user = admin(req);
    const body = parse(restoreSchema, req.body);
    await confirmPassword(user.id, body.password);
    const r = await wrap(() => prepareRestore({ type: body.type, name: body.name, key: body.key || undefined }, `@${user.username}`));
    const restartScheduled = restartForRestore();
    return { ok: true, users: r.users, restartScheduled, serverStartedAt: performance.timeOrigin };
  });
}
