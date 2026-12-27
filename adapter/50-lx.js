// ---------------------------------------------------------------------------
// LX 用户脚本接口：globalThis.lx。
// 逐项对齐 lx-music-mobile 1.9.4 的 user-api-preload.js，以及它调用的 RN 端
// src/core/init/userApi/request.js（fetchData / handleRequestData）：
//   - lx.request(url, { method, timeout, headers, body, form, formData, binary }, callback)
//       回调收到 { statusCode, statusMessage, headers, body }，body 是解析后的 JSON 或字符串
//   - lx.utils.crypto：aesEncrypt（仅 aes-128-cbc / aes-128-ecb）、rsaEncrypt（NoPadding）、
//     randomBytes、md5
//   - lx.utils.buffer：from / bufToString，进出都是普通 Uint8Array（不是 Node Buffer）
//   - 没有 zlib、没有 setInterval；lx 对象整体冻结
// ---------------------------------------------------------------------------
const LX2_EVENT_NAMES = { request: 'request', inited: 'inited', updateAlert: 'updateAlert' };
const LX2_ALL_SOURCES = ['kw', 'kg', 'tx', 'wy', 'mg', 'local'];
const LX2_QUALITIES = ['128k', '320k', 'flac', 'flac24bit'];
const LX2_ACTIONS = { kw: ['musicUrl'], kg: ['musicUrl'], tx: ['musicUrl'], wy: ['musicUrl'], mg: ['musicUrl'], local: ['musicUrl', 'lyric', 'pic'] };
const LX2_SOURCE_NAMES = { kw: '酷我音乐', kg: '酷狗音乐', tx: 'QQ音乐', wy: '网易云音乐', mg: '咪咕音乐', local: '本地' };
const LX2_INIT_TIMEOUT_MS = 20000;
// 手机端 RN fetchData 的默认请求头与默认超时。
const LX2_DEFAULT_HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.100 Safari/537.36' };
const LX2_DEFAULT_TIMEOUT = 13000;

/** 与手机端的 handleInit 一致：只保留已知平台、受支持的 action 与音质；另外兼容旧版「数组即音质」的写法。 */
function lx2_normalizeSources(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('Missing required parameter init info');
  const result = {};
  for (const source of LX2_ALL_SOURCES) {
    const declared = raw[source];
    if (!declared) continue;
    if (Array.isArray(declared)) {
      result[source] = { type: 'music', actions: LX2_ACTIONS[source].slice(), qualitys: LX2_QUALITIES.filter(q => declared.includes(q)) };
      continue;
    }
    if (declared.type && declared.type !== 'music') continue;
    if (!Array.isArray(declared.actions) || !Array.isArray(declared.qualitys)) continue;
    result[source] = {
      type: 'music',
      actions: LX2_ACTIONS[source].filter(action => declared.actions.includes(action)),
      qualitys: LX2_QUALITIES.filter(q => declared.qualitys.includes(q)),
    };
  }
  return result;
}

function lx2_deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const child of Object.values(value)) lx2_deepFreeze(child);
  return value;
}

// ---- utils.buffer ------------------------------------------------------------

function lx2_bufFrom(input, encoding) {
  if (typeof input === 'string') {
    switch (encoding) {
      case 'binary':
        throw new Error('Binary encoding is not supported for input strings');
      case 'base64':
        return lx2_base64Decode(input);
      case 'hex': {
        const pairs = String(input).match(/.{1,2}/g) || [];
        return Uint8Array.from(pairs, pair => parseInt(pair, 16));
      }
      default:
        return lx2_utf8Encode(input);
    }
  }
  if (Array.isArray(input)) return Uint8Array.from(input);
  const view = lx2_toU8(input);
  // 手机端对 TypedArray 直接抛错；这里放宽为拷贝一份，不影响只按手机端写法使用它的脚本。
  if (view) return new Uint8Array(view);
  throw new Error('Unsupported input type: ' + input + ' encoding: ' + encoding);
}

function lx2_bufToString(buf, format) {
  const view = Array.isArray(buf) ? Uint8Array.from(buf) : ArrayBuffer.isView(buf) ? lx2_toU8(buf) : null;
  if (!view) throw new Error('Input is not a valid buffer: ' + buf + ' format: ' + format);
  switch (format) {
    case 'binary':
      return buf;
    case 'hex':
      return lx2_hexEncode(view);
    case 'base64':
      return lx2_base64Encode(view);
    default:
      return lx2_utf8Decode(view);
  }
}

/** 对应 preload 的 dataToB64 的输入判定：只接受字符串、数组或 ArrayBuffer 视图，统一成字节。 */
function lx2_dataToBytes(data) {
  if (typeof data === 'string') return lx2_utf8Encode(data);
  if (Array.isArray(data)) return Uint8Array.from(data);
  if (ArrayBuffer.isView(data)) return lx2_toU8(data);
  throw new Error('data type error: ' + typeof data + ' raw data: ' + data);
}

// ---- utils.crypto ------------------------------------------------------------

const lx2_crypto = {
  aesEncrypt(buffer, mode, key, iv) {
    let blockMode;
    if (mode === 'aes-128-cbc') blockMode = 'cbc';
    else if (mode === 'aes-128-ecb') blockMode = 'ecb';
    else throw new Error('Binary encoding is not supported for input strings');
    const ivBytes = new Uint8Array(16);
    if (blockMode === 'cbc') ivBytes.set(lx2_dataToBytes(iv ?? '').subarray(0, 16));
    return lx2_aesEncrypt(blockMode, lx2_dataToBytes(key), ivBytes, lx2_dataToBytes(buffer));
  },
  rsaEncrypt(buffer, key) {
    if (typeof key !== 'string') throw new Error('Invalid RSA key');
    key = key.replace('-----BEGIN PUBLIC KEY-----', '').replace('-----END PUBLIC KEY-----', '');
    return lx2_rsaEncryptRaw(lx2_dataToBytes(buffer), key);
  },
  randomBytes(size) {
    return lx2_randomBytes(Number(size) | 0);
  },
  md5(str) {
    if (typeof str !== 'string') throw new Error('param required a string');
    return host.crypto.md5(str);
  },
};

// ---- lx.request ---------------------------------------------------------------

/**
 * 对应 RN 端的 handleRequestData + fetch：默认头、POST 默认 JSON、form 转 urlencoded；
 * Content-Type 恰为 application/json 时对象请求体被 JSON.stringify。
 */
function lx2_prepareRequest(native) {
  const method = String(native.method || 'get');
  const headers = Object.assign({ Accept: 'application/json' }, native.headers || {});
  const options = { body: native.body, form: native.form, formData: native.formData };
  const result = { method: method.toUpperCase(), timeoutMs: native.timeout || LX2_DEFAULT_TIMEOUT };

  if (method.toLowerCase() === 'post' && !headers['Content-Type']) {
    if (options.form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      options.body = Object.entries(options.form).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
      delete options.form;
    } else if (options.formData) {
      const boundary = '----lx2lekis' + lx2_hexEncode(lx2_randomBytes(8));
      result.bodyBase64 = lx2_base64Encode(lx2_multipart(options.formData, boundary));
      headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
      delete options.formData;
      delete options.body;
    } else {
      headers['Content-Type'] = 'application/json';
    }
  }
  if (headers['Content-Type'] === 'application/json' && options.body) options.body = JSON.stringify(options.body);
  if (result.bodyBase64 === undefined && options.body !== undefined && options.body !== null) {
    if (typeof options.body === 'string') result.body = options.body;
    else if (lx2_isBytes(options.body)) result.bodyBase64 = lx2_base64Encode(lx2_toU8(options.body));
    else {
      result.body = JSON.stringify(options.body);
      if (!Object.keys(headers).some(name => name.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
    }
  }

  // 同名头（不分大小写）后者覆盖前者，与 RN 的 Headers 行为一致。
  const merged = new Map();
  for (const [name, value] of Object.entries(Object.assign({}, LX2_DEFAULT_HEADERS, headers))) {
    if (value !== undefined && value !== null) merged.set(name.toLowerCase(), [name, String(value)]);
  }
  result.headers = Object.fromEntries(merged.values());
  return result;
}

function lx2_createLx(scriptSource, meta) {
  const state = { requestHandler: null, inited: false, sources: {}, updateAlertShown: false };
  let resolveInit = () => {};
  let rejectInit = () => {};
  const initPromise = new Promise((resolve, reject) => {
    resolveInit = resolve;
    rejectInit = reject;
  });
  initPromise.catch(() => {});

  const lx = {
    EVENT_NAMES: LX2_EVENT_NAMES,

    // 手机端的签名没有给选项对象默认值（不传会直接抛 TypeError）；这里放宽为 {}，不影响按手机端写法使用的脚本
    request(url, { method = 'get', timeout, headers, body, form, formData, binary } = {}, callback) {
      if (typeof callback !== 'function') callback = () => {};
      const prepared = lx2_prepareRequest({ method, body, form, formData, headers, binary: binary === true, timeout: timeout && typeof timeout === 'number' && timeout > 0 ? Math.min(timeout, 60000) : 0 });
      const handle = { aborted: false, timer: null };
      const finish = (error, result) => {
        handle.timer = lx2_setTimeout(() => {
          handle.timer = null;
          if (handle.aborted) return;
          if (error) {
            lx2_noteScriptError(error);
            callback(error, null, null);
            return;
          }
          const text = result.text();
          let parsed = text;
          if (binary === true) parsed = new Buffer(result.bytes(), LX2_RAW);
          else {
            try {
              parsed = JSON.parse(text);
            } catch {
              // 不是 JSON 时与 RN 端一致：body 保持字符串
            }
          }
          callback(null, {
            statusCode: result.status,
            statusMessage: result.status >= 200 && result.status < 300 ? 'OK' : '',
            headers: result.headers,
            body: parsed,
          }, parsed);
        }, 0);
      };
      lx2_http({ url: String(url), ...prepared }).then(response => finish(null, response), error => finish(error, null));
      return () => {
        handle.aborted = true;
        if (handle.timer !== null) lx2_clearTimeout(handle.timer);
      };
    },

    send(eventName, data) {
      return new Promise((resolve, reject) => {
        if (!Object.values(LX2_EVENT_NAMES).includes(eventName)) return reject(new Error('The event is not supported: ' + eventName));
        if (eventName === LX2_EVENT_NAMES.inited) {
          if (state.inited) return reject(new Error('Script is inited'));
          state.inited = true;
          if (!data) {
            rejectInit(new Error('Missing required parameter init info'));
            return resolve();
          }
          try {
            state.sources = lx2_normalizeSources(data.sources);
          } catch (error) {
            rejectInit(error);
            return resolve();
          }
          resolveInit(state.sources);
          return resolve();
        }
        if (state.updateAlertShown) return reject(new Error('The update alert can only be called once.'));
        state.updateAlertShown = true;
        if (data && typeof data.log === 'string') host.log.info(`[lx2lekis] 脚本更新提示：${data.log.slice(0, 300)}`);
        resolve();
      });
    },

    on(eventName, handler) {
      if (!Object.values(LX2_EVENT_NAMES).includes(eventName)) return Promise.reject(new Error('The event is not supported: ' + eventName));
      if (eventName !== LX2_EVENT_NAMES.request) return Promise.reject(new Error('The event is not supported: ' + eventName));
      state.requestHandler = handler;
      return Promise.resolve();
    },

    utils: {
      crypto: lx2_crypto,
      buffer: { from: lx2_bufFrom, bufToString: lx2_bufToString },
    },

    currentScriptInfo: {
      name: meta.name || '',
      description: meta.description || '',
      version: meta.scriptVersion || '',
      author: meta.author || '',
      homepage: meta.homepage || '',
      rawScript: scriptSource,
    },
    version: '2.0.0',
    env: 'mobile',
  };
  lx2_deepFreeze(lx);
  return { lx, state, initPromise };
}

/**
 * 在当前（每次调用都是全新的）QuickJS 上下文里装好环境、执行 LX 脚本并等待它 send(inited)。
 * 返回 { lx, state, providers }。
 */
async function lx2_bootScript(scriptSource, meta) {
  lx2_installGlobals();
  const created = lx2_createLx(scriptSource, meta);
  Object.defineProperty(globalThis, 'lx', { value: created.lx, writable: true, configurable: true, enumerable: true });

  try {
    (0, eval)(scriptSource.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new lx2_pluginError('setup', `LX 脚本加载失败：${lx2_errorText(error).slice(0, 400)}`);
  }

  if (!created.state.inited) {
    const timeoutMs = Number(meta && meta.initTimeoutMs) || LX2_INIT_TIMEOUT_MS;
    let timer = null;
    const timeout = new Promise(resolve => {
      timer = lx2_setTimeout(() => resolve(false), timeoutMs);
    });
    let ready;
    try {
      ready = await Promise.race([created.initPromise.then(() => true), timeout]);
    } catch (error) {
      ready = false;
      lx2_noteScriptError(error);
    }
    lx2_clearTimeout(timer);
    if (!ready) {
      // 只取第一行（错误信息本身），后面是调用栈
      const hint = LX2_LAST_SCRIPT_ERROR.split('\n')[0];
      throw new lx2_pluginError('setup', `LX 脚本没有完成初始化（${Math.round(timeoutMs / 1000)} 秒内没有调用 lx.send(lx.EVENT_NAMES.inited)）${hint ? '：' + hint.slice(0, 300) : ''}`);
    }
  }

  let providers = {};
  if (meta && typeof meta.searchProviders === 'string' && meta.searchProviders.trim()) {
    try {
      providers = (0, eval)(`(${meta.searchProviders})`) || {};
    } catch (error) {
      host.log.warn(`[lx2lekis] 搜索扩展加载失败：${lx2_errorText(error).slice(0, 200)}`);
    }
  }
  return { lx: created.lx, state: created.state, providers };
}

function lx2_pluginError(code, message) {
  const PluginErrorClass = globalThis.PluginError;
  return typeof PluginErrorClass === 'function' ? new PluginErrorClass(code, message) : Object.assign(new Error(message), { code });
}
