// 在线备份数据库及私信、群聊图片（网站不用停）：npm run backup -w server -- --keep 14
// DATA_DIR/backups 下同名的 .db、.key、.dm-uploads、.group-uploads 要一同保存；公开的图片 uploads/ 和视频 videos/ 需另行复制。
// 网站运行时会按管理后台「备份」里的设置每天自动备份，并加密传一份到对象存储；这个命令只做本机备份。
import { parseArgs } from 'node:util';
import { createLocalBackup, pruneLocalBackups } from '../backup-core.ts';

const { values } = parseArgs({ options: { keep: { type: 'string', default: '14' } } });
const b = await createLocalBackup();
console.log(`已备份到 ${b.db}（${(b.size / 1024).toFixed(0)} KB）`);
const removed = pruneLocalBackups(Math.max(1, Number(values.keep) || 14));
if (removed) console.log(`删除了 ${removed} 份旧备份`);
