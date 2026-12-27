// 在 Node 里模拟 Lekis 的插件宿主，用于快速迭代垫片逻辑。
// 复刻的宿主行为：权限规则（仅 https + 白名单，回环地址除外）、每次调用都是新的全局上下文、
// 重定向逐跳校验、Promise 悬而未决时每 2ms 调用一次事件循环钩子、返回值做一次 JSON 往返。
// 最终验收仍然用 probe（真实 QuickJS 宿主）。
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

export const ADAPTER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'adapter');
export const ADAPTER_FILES = ['10-bytes.js', '30-crypto.js', '40-runtime.js', '50-lx.js', '55-search.js', '57-leaderboard.js', '58-playlist.js', '60-bridge.js'];
export const KNOWN_ERROR_CODES = new Set(['signIn', 'setup', 'unavailable', 'unsupported', 'rateLimited']);

const HOST_PRELUDE = `
(function () {
  'use strict';
  class PluginError extends Error {
    constructor(code, message) { super(message === undefined ? String(code) : String(message)); this.name = 'PluginError'; this.code = code; }
  }
  Object.defineProperty(globalThis, 'PluginError', { value: PluginError, enumerable: false, writable: true, configurable: true });
})();
`;

function allows(network, url) {
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  const host = parsed.hostname.toLowerCase();
  const secure = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(host));
  return secure && network.some(pattern => pattern.startsWith('*.') ? host === pattern.slice(2) || host.endsWith(pattern.slice(1)) : host === pattern);
}

export function requestOverSocket(url, method, headers, body, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    if (target.protocol !== 'http:') {
      reject(Object.assign(new Error('connect ENETUNREACH'), { transport: true }));
      return;
    }
    const req = http.request(target, { method, headers: { host: target.host, ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const responseHeaders = {};
        for (const [key, value] of Object.entries(res.headers)) responseHeaders[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
        resolve({ status: res.statusCode, headers: responseHeaders, body: Buffer.concat(chunks) });
      });
    });
    req.setTimeout(Math.max(1, Math.min(timeoutMs, 60000)), () => req.destroy(Object.assign(new Error('HTTP redirect deadline exceeded'), { transport: true })));
    req.on('error', error => reject(Object.assign(error, { transport: true })));
    if (body) req.write(body);
    req.end();
  });
}

export function createHost({ network, storage = new Map(), pluginId = 'dev.test.plugin', logs = [], transport = requestOverSocket }) {
  const hostHttp = async spec => {
    let method = String(spec.method || 'GET').toUpperCase();
    let headers = { ...(spec.headers || {}) };
    let body = spec.bodyBase64 !== undefined ? Buffer.from(spec.bodyBase64, 'base64') : spec.body !== undefined && spec.body !== null ? Buffer.from(String(spec.body), 'utf8') : null;
    if (body && body.length > 8 * 1024 * 1024) throw { code: 'unsupported', message: 'HTTP request body exceeds 8 MiB' };
    let current = String(spec.url);
    const timeoutMs = Math.min(Math.max(1, Number(spec.timeoutMs) || 15000), 60000);
    for (let hop = 0; hop <= 8; hop++) {
      if (!allows(network, current)) throw { code: 'unsupported', message: `插件 ${pluginId} 没有访问 ${current} 的权限` };
      let response;
      try { response = await transport(current, method, headers, body, timeoutMs); } catch (error) { throw { code: 'unavailable', message: error.message }; }
      const isRedirect = [301, 302, 303, 307, 308].includes(response.status) && response.headers.location !== undefined;
      if (isRedirect && spec.redirect === 'error') throw { code: 'unavailable', message: 'HTTP redirect refused' };
      if (isRedirect && spec.redirect !== 'manual') {
        if (hop === 8) throw { code: 'unavailable', message: 'Too many HTTP redirects' };
        const previous = new URL(current);
        const target = new URL(response.headers.location, previous);
        if (previous.origin !== target.origin) headers = {};
        if (response.status === 303 || ([301, 302].includes(response.status) && method === 'POST')) {
          method = 'GET';
          body = null;
          for (const key of Object.keys(headers)) if (/^(content-type|content-length)$/i.test(key)) delete headers[key];
        }
        current = target.href;
        continue;
      }
      return { url: current, status: response.status, headers: response.headers, body: response.body };
    }
    throw { code: 'unavailable', message: 'Too many HTTP redirects' };
  };

  const log = {};
  for (const level of ['debug', 'info', 'warn', 'error']) log[level] = (...args) => logs.push({ level, text: args.map(String).join(' ') });
  const host = {
    native: { available: false, call: async () => { throw new Error('unsupported'); } },
    http: {
      async request(url, options = {}) {
        const response = await hostHttp({ ...options, url: String(url) });
        const text = response.body.toString('utf8');
        return {
          status: response.status,
          headers: response.headers,
          text: async () => text,
          json: async () => JSON.parse(text),
          bytes: async () => new Uint8Array(response.body),
        };
      },
    },
    setting: () => undefined,
    storage: {
      get: async key => (storage.has(String(key)) ? storage.get(String(key)) : undefined),
      set: async (key, value) => { storage.set(String(key), String(value)); },
      delete: async key => { storage.delete(String(key)); },
      keys: async () => Array.from(storage.keys()),
    },
    t: key => key,
    crypto: {
      md5: input => md5(input),
      sha256: input => sha256(input),
      hmacSha256: (key, data) => hmacSha256(key, data),
      randomHex: bytes => randomHex(bytes),
    },
    openURL: async () => {},
    log,
    app: { version: '1.6.1-test', platform: 'macos', locale: 'zh-CN' },
  };
  return { host, hostHttp };
}

let nodeCrypto = null;
function lazyCrypto() {
  nodeCrypto ||= globalThis.process?.getBuiltinModule?.('node:crypto');
  return nodeCrypto;
}
const toBytes = input => (typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input));
const md5 = input => lazyCrypto().createHash('md5').update(toBytes(input)).digest('hex');
const sha256 = input => lazyCrypto().createHash('sha256').update(toBytes(input)).digest('hex');
const hmacSha256 = (key, data) => lazyCrypto().createHmac('sha256', toBytes(key)).update(toBytes(data)).digest('hex');
const randomHex = bytes => lazyCrypto().randomBytes(bytes).toString('hex');

function baseSandbox(host) {
  const sandbox = {
    host,
    console: { log: host.log.debug, debug: host.log.debug, info: host.log.info, warn: host.log.warn, error: host.log.error },
    atob: text => Buffer.from(String(text), 'base64').toString('latin1'),
    btoa: text => Buffer.from(String(text), 'latin1').toString('base64'),
    performance: { now: () => Number(process.hrtime.bigint() / 1000n) / 1000 },
    queueMicrotask: callback => Promise.resolve().then(callback),
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(HOST_PRELUDE, context, { filename: 'host-prelude.js' });
  return { sandbox, context };
}

function wrapError(error, pluginId, name) {
  const code = error && typeof error === 'object' && KNOWN_ERROR_CODES.has(error.code) ? error.code : 'Plugin';
  const detail = String((error && (error.message || error.stack)) || error);
  return Object.assign(new Error(code === 'Plugin' ? `插件 ${pluginId} 的 ${name} 失败：${detail}` : `插件 ${pluginId} 的 ${name}：${detail}`), { code, lekisCode: code, detail });
}

/** 载入一个生成好的插件。每次 `fresh()` 都在全新的上下文里重新求值入口，与 Lekis 一致。 */
export function loadPlugin(indexJs, { network, storage = new Map(), pluginId = 'dev.test.plugin', transport } = {}) {
  const logs = [];
  const { host } = createHost({ network, storage, pluginId, logs, transport });
  function fresh() {
    const { sandbox, context } = baseSandbox(host);
    vm.runInContext(indexJs, context, { filename: 'index.js' });
    const capabilities = ['search', 'stream', 'browse', 'lyrics', 'artwork', 'playlist'].filter(name => typeof sandbox[name] === 'function');
    async function call(name, params, { timeoutMs = 60000 } = {}) {
      if (typeof sandbox[name] !== 'function') throw new Error(`插件 ${pluginId} 没有导出 ${name} 能力`);
      let raw;
      try { raw = sandbox[name](JSON.parse(JSON.stringify(params ?? null))); } catch (error) { throw wrapError(error, pluginId, name); }
      if (!raw || typeof raw.then !== 'function') return JSON.parse(JSON.stringify(raw ?? null));
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          if (error) reject(wrapError(error, pluginId, name));
          else resolve(JSON.parse(JSON.stringify(value ?? null)));
        };
        const deadline = setTimeout(() => finish(Object.assign(new Error('Plugin call deadline exceeded'), { code: 'Timeout' })), timeoutMs);
        raw.then(value => finish(null, value), error => finish(error));
        (function pump() {
          if (settled) return;
          setTimeout(() => {
            if (settled) return;
            try {
              // 真实宿主里 HTTP 是同步的；这里 I/O 是异步的，所以没有定时器时继续等而不是判定阻塞。
              if (typeof sandbox.__mygo_pending === 'function' && sandbox.__mygo_pending()) sandbox.__mygo_tick();
            } catch (error) { finish(error); return; }
            pump();
          }, 2);
        })();
      });
    }
    return { sandbox, context, capabilities, call };
  }
  const first = fresh();
  return { capabilities: first.capabilities, fresh, logs, storage, host };
}

/** 直接取垫片内部函数做单元测试。 */
export function loadInternals(names, options = {}) {
  const { host } = createHost({ network: options.network || ['127.0.0.1'], storage: options.storage, transport: options.transport });
  const { context } = baseSandbox(host);
  const code = ADAPTER_FILES.map(file => readFileSync(join(ADAPTER_DIR, file), 'utf8')).join('\n');
  return vm.runInContext(`(function () {\n'use strict';\n${code}\nreturn { ${names.join(', ')} };\n})()`, context, { filename: 'internals.js' });
}
