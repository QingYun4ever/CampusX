/**
 * 访问用户填的外部地址（机器人取图的 API、webhook）。只许 http / https，
 * 域名解析出来是本机、内网、保留地址的一律拒绝（不然可以拿来探测服务器内网，比如同机的其他服务）。
 * 解析和连接用的是同一个地址（自定义 lookup），防止 DNS 重绑定；跳转每一跳都重新检查。
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { isPrivateIp } from './ip.ts';

/** 测试时允许访问本机（只在 CAPTCHA_DEBUG 这类调试环境下打开） */
const allowLocal = () => process.env.SAFE_FETCH_ALLOW_LOCAL === '1';

export function blockedAddress(ip: string) {
  if (allowLocal()) return false;
  let s = ip.trim();
  const family = net.isIP(s);
  if (!family) return true;
  if (family === 6) {
    // 用地址值判定：WHATWG URL 和 DNS 可能为同一个映射地址返回不同写法。
    s = new net.SocketAddress({ address: s, family: 'ipv6' }).address;
    if (s.startsWith('::ffff:')) s = s.slice(7);
  }
  if (isPrivateIp(s)) return true;
  if (net.isIPv6(s)) {
    // 只允许全局单播，排除文档和过渡网段。
    return !/^[23]/.test(s) || /^(2001:db8:|2001:0?:|2002:|3fff:)/.test(s);
  }
  const [a, b] = s.split('.').map(Number);
  return a === 0 || a >= 224 || (a === 192 && (b === 0 || b === 88)) || (a === 198 && (b === 18 || b === 19 || s.startsWith('198.51.100.')))
    || s.startsWith('203.0.113.');
}

export class FetchError extends Error {}

function safeLookup(hostname: string, options: dns.LookupOptions, cb: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return cb(err, '', 0);
    const list = addresses as dns.LookupAddress[];
    const bad = list.find((a) => blockedAddress(a.address));
    if (bad || !list.length) return cb(new FetchError('不能访问内网或本机地址'), '', 0);
    if (options.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
}

export interface SafeResponse {
  status: number;
  contentType: string;
  body: Buffer;
  url: string;
}

export function checkUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FetchError('地址无效');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new FetchError('只支持 http / https 地址');
  if (url.username || url.password) throw new FetchError('地址里不能带账号密码');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(hostname) && blockedAddress(hostname)) {
    throw new FetchError('不能访问内网或本机地址');
  }
  return url;
}

function once(url: URL, opts: { method: string; body?: Buffer; headers?: Record<string, string>; signal: AbortSignal; maxBytes: number }) {
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise<SafeResponse & { location?: string }>((resolve, reject) => {
    const req = lib.request(url, {
      method: opts.method,
      lookup: safeLookup as unknown as net.LookupFunction,
      signal: opts.signal,
      headers: { 'user-agent': 'CampusX-Bot/1.0', accept: '*/*', ...opts.headers, ...(opts.body ? { 'content-length': String(opts.body.length) } : {}) },
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.destroy();
        return resolve({ status, contentType: '', body: Buffer.alloc(0), url: url.href, location: res.headers.location });
      }
      const declared = Number(res.headers['content-length']);
      if (declared > opts.maxBytes) {
        res.destroy();
        return reject(new FetchError(`内容太大（超过 ${Math.round(opts.maxBytes / 1024 / 1024)} MB）`));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > opts.maxBytes) {
          res.destroy();
          reject(new FetchError(`内容太大（超过 ${Math.round(opts.maxBytes / 1024 / 1024)} MB）`));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status, contentType: String(res.headers['content-type'] ?? '').toLowerCase(), body: Buffer.concat(chunks), url: url.href }));
      res.on('error', reject);
    });
    req.on('error', (e) => reject(e instanceof FetchError ? e : new FetchError(`连不上：${(e as Error).message.slice(0, 80)}`)));
    req.end(opts.body);
  });
}

export async function safeFetch(raw: string, opts: { method?: 'GET' | 'POST'; body?: Buffer; headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number; signal?: AbortSignal } = {}) {
  let url = checkUrl(raw);
  const deadline = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
  const signal = opts.signal ? AbortSignal.any([deadline, opts.signal]) : deadline;
  const o = { method: opts.method ?? 'GET', body: opts.body, headers: opts.headers, signal, maxBytes: opts.maxBytes ?? 10 * 1024 * 1024 };
  try {
    for (let hop = 0; hop < 4; hop++) {
      signal.throwIfAborted();
      const r = await once(url, o);
      signal.throwIfAborted();
      if (!r.location || o.method !== 'GET') return r;
      url = checkUrl(new URL(r.location, url).href);
    }
  } catch (error) {
    if (signal.aborted) throw new FetchError(deadline.aborted ? '对方太久没响应' : '请求已取消');
    throw error;
  }
  throw new FetchError('跳转次数太多');
}
