import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * 网页版：给打包出来的 JSON（动态表情动画）各写一份 .gz，后端直接发压缩好的
 * （服务器前面的反代不压缩 JSON）。App 版文件在本地，不需要。
 */
function gzipJson(): Plugin {
  let outDir = '';
  return {
    name: 'gzip-json',
    apply: 'build',
    configResolved(c) {
      outDir = path.resolve(c.root, c.build.outDir, c.build.assetsDir);
    },
    closeBundle() {
      if (!fs.existsSync(outDir)) return;
      for (const f of fs.readdirSync(outDir)) {
        if (!f.endsWith('.json')) continue;
        const file = path.join(outDir, f);
        fs.writeFileSync(`${file}.gz`, zlib.gzipSync(fs.readFileSync(file), { level: 9 }));
      }
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), ...(mode === 'app' ? [] : [gzipJson()])],
  server: {
    host: true,
    proxy: {
      '/api': 'http://localhost:3000',
      '/uploads': 'http://localhost:3000',
    },
  },
}));
