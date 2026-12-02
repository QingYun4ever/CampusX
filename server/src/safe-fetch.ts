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
  let s = ip.trim().toLowerCase();
  if (s.startsWith('::ffff:') && s.includes('.')) s = s.slice(7);
  if (isPrivateIp(s)) return true;
  if (s.includes(':')) {
    // 未指定、组播、文档、6to4/teredo 这些都不让连
    return s === '::' || /^(ff|2001:db8|2001:0?:|2002:)/.test(s) || s.startsWith('64:ff9b');
  }
  const [a, b] = s.split('.').map(Number);
  return a === 0 || a >= 224 || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 88);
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
  if (net.isIP(url.hostname.replace(/^\[|\]$/g, '')) && blockedAddress(url.hostname.replace(/^\[|\]$/g, ''))) {
    throw new FetchError('不能访问内网或本机地址');
  }
  return url;
}

function once(url: URL, opts: { method: string; body?: Buffer; headers?: Record<string, string>; timeoutMs: number; maxBytes: number }) {
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise<SafeResponse & { location?: string }>((resolve, reject) => {
    const req = lib.request(url, {
      method: opts.method,
      lookup: safeLookup as unknown as net.LookupFunction,
      timeout: opts.timeoutMs,
      headers: { 'user-agent': 'CampusX-Bot/1.0', accept: '*/*', ...opts.headers, ...(opts.body ? { 'content-length': String(opts.body.length) } : {}) },
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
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
    req.on('timeout', () => req.destroy(new FetchError('对方太久没响应')));
    req.on('error', (e) => reject(e instanceof FetchError ? e : new FetchError(`连不上：${(e as Error).message.slice(0, 80)}`)));
    req.end(opts.body);
  });
}

export async function safeFetch(raw: string, opts: { method?: 'GET' | 'POST'; body?: Buffer; headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number } = {}) {
  let url = checkUrl(raw);
  const o = { method: opts.method ?? 'GET', body: opts.body, headers: opts.headers, timeoutMs: opts.timeoutMs ?? 15_000, maxBytes: opts.maxBytes ?? 10 * 1024 * 1024 };
  for (let hop = 0; hop < 4; hop++) {
    const r = await once(url, o);
    if (!r.location) return r as SafeResponse;
    if (o.method !== 'GET') return r as SafeResponse;
    url = checkUrl(new URL(r.location, url).href);
  }
  throw new FetchError('跳转次数太多');
}
