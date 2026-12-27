// ---------------------------------------------------------------------------
// 运行时基础：定时器、事件循环钩子、console，以及所有网络请求的唯一出口。
//
// 手机版给脚本的全局只有 console、setTimeout / clearTimeout 和 lx（见
// lx-music-mobile/android/app/src/main/assets/script/user-api-preload.js），
// 所以这里也只补这几样；window / document / fetch / XMLHttpRequest 一概不提供，
// 让脚本走它在手机端验证过的那条分支。
// ---------------------------------------------------------------------------

// ---- 定时器与事件循环 --------------------------------------------------------
// 手机端的 setTimeout 由原生 Handler 实现。Lekis 宿主在 Promise 悬而未决时会调用全局的
// __mygo_pending() / __mygo_tick()（MyGO 兼容层用的同一钩子），借此驱动定时器。

const LX2_TIMERS = new Map();
let LX2_TIMER_SEQ = 1;
let LX2_LAST_SCRIPT_ERROR = '';

function lx2_setTimeout(callback, timeout = 0, ...params) {
  if (typeof callback !== 'function') throw new Error('callback required a function');
  if (typeof timeout !== 'number' || timeout < 0) throw new Error('timeout required a number');
  if (LX2_TIMERS.size >= 512) throw new Error('max timeout');
  const id = LX2_TIMER_SEQ++;
  LX2_TIMERS.set(id, { at: Date.now() + Math.min(timeout, 3600000), callback, params });
  return id;
}

function lx2_clearTimeout(id) {
  LX2_TIMERS.delete(id);
}

function lx2_timerTick() {
  const now = Date.now();
  let ran = 0;
  for (const [id, timer] of Array.from(LX2_TIMERS)) {
    if (timer.at > now || !LX2_TIMERS.has(id)) continue;
    LX2_TIMERS.delete(id);
    try {
      timer.callback(...timer.params);
    } catch (error) {
      lx2_noteScriptError(error);
      host.log.error('[lx2lekis] 定时器回调抛出异常：', lx2_errorText(error));
    }
    if (++ran >= 1000) break;
  }
}

/** 记下脚本最近一次报错；脚本卡在初始化时把它带进错误提示里（尤其是「域名未授权」）。 */
function lx2_noteScriptError(error) {
  LX2_LAST_SCRIPT_ERROR = lx2_errorText(error).slice(0, 300);
}

function lx2_errorText(error) {
  if (error === undefined || error === null) return String(error);
  if (typeof error === 'string') return error;
  if (typeof error.message === 'string') {
    // V8 的 stack 第一行带「名字: 信息」，QuickJS 的 stack 只有调用栈，所以这里自己拼表头。
    const head = `${error.name && error.name !== 'Error' ? error.name + ': ' : ''}${error.message}`;
    const stack = typeof error.stack === 'string' ? error.stack.trim() : '';
    if (stack.includes(head)) return stack;
    return stack ? `${head}\n${stack}` : head;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function lx2_consoleText(value) {
  if (value instanceof Buffer) return `<Buffer ${lx2_hexEncode(value.subarray(0, 64))}${value.length > 64 ? ' ...' : ''}>`;
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack || String(value);
  if (value && typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function lx2_installGlobals() {
  const define = (name, value) => Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });

  // console：手机端只有 log / info / warn / error（Lekis 默认把 console.log 接到 debug 级，默认不显示）。
  define('console', {
    log: (...args) => host.log.info(args.map(lx2_consoleText).join(' ')),
    info: (...args) => host.log.info(args.map(lx2_consoleText).join(' ')),
    warn: (...args) => host.log.warn(args.map(lx2_consoleText).join(' ')),
    error: (...args) => host.log.error(args.map(lx2_consoleText).join(' ')),
    debug: (...args) => host.log.debug(args.map(lx2_consoleText).join(' ')),
  });
  define('setTimeout', lx2_setTimeout);
  define('clearTimeout', lx2_clearTimeout);
  // 宿主事件循环钩子（每 2ms 调用一次）。
  define('__mygo_pending', () => LX2_TIMERS.size > 0);
  define('__mygo_tick', lx2_timerTick);
}

// ---- HTTP：所有网络请求的唯一出口 -------------------------------------------

function lx2_hostOf(url) {
  const match = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]*)/.exec(String(url));
  if (!match) return '';
  let authority = match[1];
  const at = authority.lastIndexOf('@');
  if (at >= 0) authority = authority.slice(at + 1);
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    return close > 0 ? authority.slice(1, close).toLowerCase() : '';
  }
  const colon = authority.lastIndexOf(':');
  return (colon >= 0 ? authority.slice(0, colon) : authority).toLowerCase();
}

function lx2_isLoopback(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1' || host === '[::1]';
}

function lx2_lowerHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) out[String(name).toLowerCase()] = String(value);
  return out;
}

const LX2_DENIED_HOSTS = new Set();
const LX2_HTTP_ONLY = new Set();
const LX2_REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const LX2_MAX_REDIRECTS = 8;

function lx2_mapHostError(error, url) {
  const raw = error && typeof error === 'object' ? error : {};
  const message = String(raw.message || error);
  const hostName = lx2_hostOf(url);
  const result = new Error(message);
  if (/没有访问 .* 的权限/.test(message)) {
    result.code = 'EPERM';
    result.permission = true;
    // 记下被拒绝的域名：混淆脚本静态抽不到域名，只能从运行时的报错里收集，再补进白名单。
    if (hostName && !LX2_DENIED_HOSTS.has(hostName)) {
      LX2_DENIED_HOSTS.add(hostName);
      host.log.warn(`[lx2lekis] 域名「${hostName}」被 Lekis 拒绝（不在 plugin.json 的 permissions.network 里）`);
    }
    result.message = `Lekis 拒绝访问 ${hostName || url}：域名「${hostName}」不在插件清单的 permissions.network 里，或不是 https。请在 plugin.json 中补充后重新安装插件。`;
  } else if (/超时|deadline exceeded|timed? ?out|timeout/i.test(message)) {
    // 与 Node / RN 的请求超时错误保持同一个 code，方便脚本按 code 分支
    result.code = 'ETIMEDOUT';
    result.transport = true;
  } else {
    // 其余传输层失败（连不上、TLS、响应过大……）按 RN 的习惯给一个网络错误码
    result.code = 'ECONNRESET';
    result.transport = true;
  }
  return result;
}

/** 脚本写的是明文 http，而 Lekis 只放行 HTTPS：给一个说得清楚的原因。 */
function lx2_httpsOnlyError(url) {
  const hostName = lx2_hostOf(url);
  if (hostName && !LX2_HTTP_ONLY.has(hostName)) {
    LX2_HTTP_ONLY.add(hostName);
    host.log.warn(`[lx2lekis] 域名「${hostName}」的接口只有明文 http（https 不可用），Lekis 无法访问`);
  }
  const result = new Error(`Lekis 只允许 HTTPS：脚本请求的明文地址 http://${hostName} 无法升级（https 不可用）`);
  result.code = 'EPROTO';
  result.permission = true;
  return result;
}

/** 明文 http 且不是回环地址：Lekis 不会放行，只能升级成 https。 */
function lx2_isPlainHttp(url) {
  return /^http:\/\//i.test(url) && !lx2_isLoopback(lx2_hostOf(url));
}

function lx2_toHttps(url) {
  return lx2_isPlainHttp(url) ? 'https://' + url.slice(7) : url;
}

function lx2_originOf(url) {
  const match = /^([a-z][a-z0-9+.-]*:)\/\/([^/?#]*)/i.exec(String(url));
  return match ? `${match[1].toLowerCase()}//${match[2].toLowerCase()}` : String(url);
}

/** 解析重定向的 Location（可能是相对地址）。宿主里没有 URL 类，按 RFC 3986 做一个够用的实现。 */
function lx2_resolveUrl(base, location) {
  const target = String(location).trim();
  const match = /^([a-z][a-z0-9+.-]*:)\/\/([^/?#]*)([^?#]*)/i.exec(base);
  if (!match) return target;
  const origin = `${match[1]}//${match[2]}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return target;
  if (target.startsWith('//')) return `${match[1]}${target}`;
  if (target.startsWith('/')) return origin + target;
  if (target.startsWith('?') || target.startsWith('#')) return origin + match[3] + target;
  const segments = `${match[3].slice(0, match[3].lastIndexOf('/') + 1)}${target}`.split('/');
  const out = [];
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const last = i === segments.length - 1;
    if (segment === '.' && i > 0) {
      if (last) out.push('');
    } else if (segment === '..' && out.length > 1) {
      out.pop();
      if (last) out.push('');
    } else {
      out.push(segment);
    }
  }
  return origin + out.join('/');
}

async function lx2_rawRequest(target, options) {
  // 直接走宿主底层接口可以省一层序列化；宿主内部接口不可用时退回公开 API。
  if (typeof globalThis.__lekis_http === 'function') {
    const raw = JSON.parse(globalThis.__lekis_http(JSON.stringify(Object.assign({}, options, { url: target }))));
    return { status: raw.status, headers: lx2_lowerHeaders(raw.headers), text: () => raw.text, bytes: () => lx2_base64Decode(raw.bodyBase64 || '') };
  }
  const response = await host.http.request(target, options);
  const text = await response.text();
  const bytes = await response.bytes();
  return { status: response.status, headers: lx2_lowerHeaders(response.headers), text: () => text, bytes: () => bytes };
}

/**
 * 所有网络请求的唯一出口。Lekis 只放行 https + 白名单域名，所以：
 *   - 脚本写的明文 http（非回环）先按同路径升级成 https 再发；
 *   - 重定向由这里自己跟进（让宿主 redirect: manual），跳转目标是明文 http 时同样升级——
 *     否则宿主会在那一跳上以「没有权限」拒绝，把一个正常的接口误报成域名没放行；
 *   - 跨源丢掉请求头、303 或 301/302+POST 转成 GET，与宿主自己的跟进规则一致。
 */
async function lx2_http(spec) {
  const url = String(spec.url);
  const timeoutMs = spec.timeoutMs ? Math.min(60000, Math.max(1, spec.timeoutMs | 0)) : 0;
  const deadline = Date.now() + (timeoutMs || 60000);
  let method = String(spec.method || 'GET').toUpperCase();
  let headers = Object.assign({}, spec.headers || {});
  let bodyBase64 = spec.bodyBase64;
  let body = spec.body;
  let current = lx2_toHttps(url);

  for (let hop = 0; ; hop++) {
    const options = { method, headers, redirect: 'manual' };
    if (bodyBase64 !== undefined && bodyBase64 !== null) options.bodyBase64 = bodyBase64;
    else if (body !== undefined && body !== null) options.body = body;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const error = new Error('HTTP redirect deadline exceeded');
      error.code = 'ETIMEDOUT';
      error.transport = true;
      throw error;
    }
    if (timeoutMs) options.timeoutMs = Math.max(1, Math.min(timeoutMs, remaining));

    let response;
    try {
      response = await lx2_rawRequest(current, options);
    } catch (error) {
      const mapped = lx2_mapHostError(error, current);
      // 脚本原本写的是明文 http，升级后的 https 又连不上：明文在 Lekis 里反正发不出去，如实说明原因
      if (hop === 0 && lx2_isPlainHttp(url) && mapped.transport) throw lx2_httpsOnlyError(url);
      throw mapped;
    }
    if (!LX2_REDIRECT_STATUS.has(response.status) || !response.headers.location) {
      response.url = current;
      response.requestUrl = url;
      return response;
    }
    if (hop >= LX2_MAX_REDIRECTS) {
      const error = new Error('Too many HTTP redirects');
      error.code = 'ECONNRESET';
      error.transport = true;
      throw error;
    }
    const target = lx2_toHttps(lx2_resolveUrl(current, response.headers.location));
    if (lx2_originOf(current) !== lx2_originOf(target)) headers = {};
    if (response.status === 303 || ([301, 302].includes(response.status) && method === 'POST')) {
      method = 'GET';
      body = undefined;
      bodyBase64 = undefined;
      for (const name of Object.keys(headers)) {
        if (/^(content-type|content-length)$/i.test(name)) delete headers[name];
      }
    }
    current = target;
  }
}

/** 极简 multipart 编码（手机端 formData 分支实际上是坏的，这里按正常语义发送）。 */
function lx2_multipart(form, boundary) {
  const chunks = [];
  for (const [name, value] of Object.entries(form)) {
    if (name === 'content_type') continue;
    chunks.push(lx2_utf8Encode(`--${boundary}\r\nContent-Disposition: form-data; name="${String(name).replace(/"/g, '%22')}"\r\n\r\n${String(value)}\r\n`));
  }
  chunks.push(lx2_utf8Encode(`--${boundary}--\r\n`));
  return lx2_concatBytes(chunks);
}
