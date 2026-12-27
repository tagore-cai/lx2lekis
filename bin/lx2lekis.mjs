#!/usr/bin/env node
// lx2lekis：把 LX Music 自定义音源脚本转换成 Lekis Music 插件。
// 运行环境按 lx-music-mobile（手机端）补齐：脚本都是桌面 / 手机通用的同一套，
// 手机端是约束最严的那一端，按它补需要的东西最少。
//
//   lx2lekis convert <脚本.js> [--out 目录] [--id ID] [--name 名称] [--network a,b] [--cdn auto|all|none] [--zip] [--force]
//   lx2lekis batch   <目录>      [--out 目录] [--zip]
//   lx2lekis inspect <脚本.js>
//
// 不依赖任何第三方包；全程只做静态处理，不执行被转换的脚本。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ADAPTER_VERSION = '0.4.0';
const ADAPTER_FILES = ['10-bytes.js', '30-crypto.js', '40-runtime.js', '50-lx.js', '55-search.js', '57-leaderboard.js', '58-playlist.js', '60-bridge.js'];
const HERE = dirname(fileURLToPath(import.meta.url));
const ADAPTER_DIR = join(HERE, '..', 'adapter');
// 常用汉字 → 拼音（GB2312 6763 字，按音节归并，纯静态数据，不依赖第三方包）
const LX2_PINYIN = new Map();
for (const group of readFileSync(join(HERE, 'pinyin-table.txt'), 'utf8').trim().split('|')) {
  const colon = group.indexOf(':');
  const syllable = group.slice(0, colon);
  for (const hanzi of group.slice(colon + 1)) LX2_PINYIN.set(hanzi, syllable);
}

// 各平台常见的音频 CDN / 接口域名，按脚本声明的平台自动补进白名单。
const CDN_DEFAULTS = {
  wy: ['*.163.com', '*.126.net'],
  tx: ['*.qq.com', '*.gtimg.cn'],
  kg: ['*.kugou.com', '*.kgimg.com', '*.kugou.net'],
  kw: ['*.kuwo.cn'],
  mg: ['*.migu.cn', '*.migu.com.cn'],
};
const PLATFORM_NAMES = { wy: '网易云音乐', tx: 'QQ音乐', kg: '酷狗音乐', kw: '酷我音乐', mg: '咪咕音乐' };
// 垫片内置搜索 / 榜单用的接口域名（与 LX 手机端 musicSdk 一致）。这两项是插件自带的功能，
// 所以不管 CDN 白名单怎么选，这些域名都要放行。
const SEARCH_HOSTS = { wy: ['interface.music.163.com'], tx: ['u.y.qq.com'], kg: ['songsearch.kugou.com'], kw: ['search.kuwo.cn'], mg: ['jadeite.migu.cn'] };
const LEADERBOARD_HOSTS = { wy: ['music.163.com'], tx: ['u.y.qq.com', 'c.y.qq.com'], kg: ['m.kugou.com'], kw: ['wbd.kuwo.cn'], mg: ['app.c.nf.migu.cn'] };
const PLAYLIST_HOSTS = { wy: ['music.163.com'], tx: ['u.y.qq.com', 'c.y.qq.com'], kg: ['www.kugou.com'], kw: ['wapi.kuwo.cn', 'nplserver.kuwo.cn'], mg: ['app.c.nf.migu.cn'] };

const HEADER_BLOCK = /^\/\*[\S\s]+?\*\//;
const HEADER_LINE = /^\s?\*\s?@(\w+)\s(.+)$/;
const HEADER_LIMITS = { name: 24, description: 36, author: 56, homepage: 1024, version: 36 };

const URL_HOST = /(?:https?:)?\/\/([a-zA-Z0-9.-]+)(?::\d+)?/g;
const BARE_HOST = /["'`]((?:[a-z0-9-]+\.)+(?:com|cn|net|org|cc|io|top|xyz|vip|me|tv|info|site|club|shop|online|icu|link|work|pro|fun|live|ltd|group|one|app|dev|cloud|host|space|website|tech|art|fm|studio|store|team|cyou|network|digital)(?:\.[a-z]{2})?)["'`]/gi;
// 保留域名（example / invalid / test 等）和文档站，不是脚本真正会访问的接口。
const NON_HOSTS = /(^|\.)(localhost|example|w3|schema|json-schema|github|npmjs|mozilla|developer)\./i;
const RESERVED_TLDS = new Set(['example', 'invalid', 'test', 'localhost', 'local', 'internal', 'arpa', 'onion']);
const LX_MARKERS = {
  globalLx: /globalThis\s*\.\s*lx\b/,
  eventRequest: /EVENT_NAMES\s*\.\s*request\b/,
  eventInited: /EVENT_NAMES\s*\.\s*inited\b/,
  musicUrl: /['"`]musicUrl['"`]/,
  lxRequest: /\brequest\s*\(/,
  lxUtils: /utils\s*\.\s*(?:crypto|buffer|zlib)\b/,
  lxSend: /\bsend\s*\(\s*EVENT_NAMES/,
  lxOn: /\bon\s*\(\s*EVENT_NAMES/,
};
// 手机端运行时没有这些 API；脚本若用到，它在手机版 LX 里同样跑不了。
// 只看「真的用了」：typeof 探测、注释和字符串里提到的不算。
const DESKTOP_ONLY_APIS = {
  'fetch()': /(?<![\w$.])fetch\s*\(/,
  XMLHttpRequest: /XMLHttpRequest/,
  'window.': /(?<![\w$.])window\b/,
  'document.': /(?<![\w$.])document\b/,
  'Buffer.': /(?<![\w$.])Buffer\s*\./,
  'utils.zlib': /(?:utils\s*\.\s*)?\bzlib\s*\.\s*(?:inflate|deflate|unzip|gzip)\w*\s*\(/,
  'new Function/eval': /\bnew\s+Function\s*\(|(?<![\w$.])eval\s*\(/,
};
const TYPEOF_PROBE = /\btypeof\s+[\w$]+(?:\s*\.\s*[\w$]+)*/g;
const REGEX_PRECEDERS = new Set(['return', 'typeof', 'case', 'in', 'of', 'instanceof', 'new', 'delete', 'void', 'do', 'else', 'yield', 'await']);

/**
 * 抹掉注释、字符串和正则字面量的内容，只留代码（长度不变），供 API 探测用。
 * 模板字符串里 ${…} 的表达式也一并抹掉，对探测来说足够。
 */
export function codeOnly(source, { keepStrings = false } = {}) {
  let out = '';
  let last = '';
  let word = '';
  const n = source.length;
  const blank = text => text.replace(/[^\n]/g, ' ');
  const regexAllowed = () => (/^[A-Za-z_$][\w$]*$/.test(word) ? REGEX_PRECEDERS.has(word) : !/[\w$)\]]/.test(last));
  for (let i = 0; i < n;) {
    const c = source[i];
    const d = source[i + 1];
    if (c === '/' && d === '/') {
      const end = source.indexOf('\n', i);
      const stop = end < 0 ? n : end;
      out += ' '.repeat(stop - i);
      i = stop;
      continue;
    }
    if (c === '/' && d === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      out += blank(source.slice(i, stop));
      i = stop;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && source[j] !== c) {
        if (source[j] === '\\') j++;
        else if (c !== '`' && source[j] === '\n') break;
        j++;
      }
      const stop = Math.min(n, j + 1);
      out += keepStrings ? source.slice(i, stop) : blank(source.slice(i, stop));
      i = stop;
      last = c;
      word = '';
      continue;
    }
    if (c === '/' && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      while (j < n && source[j] !== '\n') {
        if (source[j] === '\\') j++;
        else if (source[j] === '[') inClass = true;
        else if (source[j] === ']') inClass = false;
        else if (source[j] === '/' && !inClass) break;
        j++;
      }
      const stop = Math.min(n, j + 1);
      out += blank(source.slice(i, stop));
      i = stop;
      last = '/';
      word = '';
      continue;
    }
    if (/\s/.test(c)) {
      out += c;
      i++;
      continue;
    }
    word = /[\w$]/.test(c) ? (/[\w$]/.test(last) ? word + c : c) : '';
    last = c;
    out += c;
    i++;
  }
  return out;
}
const OBFUSCATION = {
  hexIdents: /\b_0x[0-9a-fA-F]{4,}\b/g,
  eval: /\beval\s*\(/g,
  funcCtor: /\bnew\s+Function\s*\(|\bFunction\s*\(\s*['"`]/g,
  hexEscapes: /\\x[0-9a-fA-F]{2}/g,
  unicodeEscapes: /\\u[0-9a-fA-F]{4}/g,
  rotateIife: /\(\s*function\s*\(\s*_0x[0-9a-f]+\s*,\s*_0x[0-9a-f]+\s*\)\s*\{/g,
};

/** 名字 / 作者里常夹着反引号、网址和多余空白，显示之前先清掉。 */
function tidyText(text) {
  return String(text)
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[`*#|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseHeader(source) {
  const block = HEADER_BLOCK.exec(source);
  const info = {};
  if (block) {
    for (const line of block[0].split(/\r?\n/)) {
      const match = HEADER_LINE.exec(line);
      if (match && match[1] in HEADER_LIMITS) info[match[1]] = match[1] === 'homepage' ? match[2].trim() : tidyText(match[2]);
    }
  }
  for (const key of Object.keys(HEADER_LIMITS)) {
    if (typeof info[key] !== 'string') info[key] = '';
    else if (info[key].length > HEADER_LIMITS[key]) info[key] = info[key].slice(0, HEADER_LIMITS[key]) + '...';
  }
  return info;
}

export function slugify(text) {
  return String(text)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 40)
    .replace(/-$/, '');
}

/** 中文按拼音转成可 slug 的拉丁字母，让纯中文名字的插件 ID 也可读，而不是一串哈希。 */
export function pinyinOf(text) {
  let out = '';
  let latin = '';
  const flush = () => {
    if (latin) {
      out += latin + ' ';
      latin = '';
    }
  };
  for (const ch of String(text)) {
    const syllable = LX2_PINYIN.get(ch);
    if (syllable) {
      flush();
      out += syllable + ' ';
    } else if (/[a-z0-9]/i.test(ch)) latin += ch;
    else flush();
  }
  flush();
  return out;
}

export function normalizeVersion(raw) {
  const text = String(raw || '').trim();
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?!\d)/i.exec(text);
  // 像 260925、春·谷雨 这种不是版本号的写法，统一记成 1.0.0，原文放进 build metadata
  if (!match || Number(match[1]) > 100) return { version: withMetadata('1.0.0', text), raw: text.slice(0, 36) };
  // 语义化版本不允许数字部分有前导零（1.10.05 → 1.10.5）
  const version = `${Number(match[1])}.${Number(match[2] ?? 0)}.${Number(match[3] ?? 0)}`;
  return { version: withMetadata(version, text), raw: text.slice(0, 36) };
}

/** 把脚本的原始版本号放进语义化版本的 build metadata（宿主比较版本时会忽略这一段）。 */
function withMetadata(version, raw) {
  const metadata = String(raw).trim().replace(/[^A-Za-z0-9.+-]/g, '').replace(/^[.+-]+/, '').slice(0, 36);
  return metadata && metadata !== version ? `${version}+lx.${metadata}` : version;
}

function isRealHost(host) {
  if (!host || host.endsWith('.') || host.length > 253) return false;
  if (/^[\d.]+$/.test(host) || host.includes(':')) return true; // IP 地址原样保留，供报告使用
  const labels = host.split('.');
  if (labels.length < 2 || labels.some(label => !/^[a-z0-9-]+$/.test(label))) return false;
  if (RESERVED_TLDS.has(labels.at(-1))) return false;
  return !NON_HOSTS.test(host);
}

export function extractHosts(source) {
  const hosts = new Set();
  // 只抹掉注释和正则字面量（字符串要留着，URL 几乎都在字符串里）。
  const code = codeOnly(source, { keepStrings: true });
  for (const match of code.matchAll(URL_HOST)) hosts.add(match[1].toLowerCase());
  for (const match of code.matchAll(BARE_HOST)) hosts.add(match[1].toLowerCase());
  return Array.from(hosts).filter(isRealHost).sort();
}

export function detectPlatforms(source) {
  return ['wy', 'tx', 'kg', 'kw', 'mg'].filter(platform => new RegExp(`\\b${platform}\\s*:\\s*\\{\\s*name\\b`).test(source) || new RegExp(`\\bsource\\s*[:=]\\s*['"]${platform}['"]`).test(source));
}

/**
 * 从一次关键词 search 调用的结果（lekis-probe 报告里的条目）看出插件在运行时支持哪些平台。
 * 搜到了：结果 ID 形如 lx1.<平台>.…，直接数；没搜到：报错里带着「本脚本支持的平台：…」——
 * 这一行只有脚本初始化成功之后才会出现，所以它同样说明插件可用。
 */
export function platformsOfSearch(entry) {
  if (!entry) return null;
  const found = entry.ok && Array.isArray(entry.ok.items) ? Object.keys(PLATFORM_NAMES).filter(platform => entry.ok.items.some(item => String(item.id).startsWith(`lx1.${platform}.`))) : [];
  if (found.length) return found;
  const declared = /本脚本支持的平台：(.+?)(?:；|$)/s.exec(String((entry.error && entry.error.message) || ''));
  return declared ? Object.keys(PLATFORM_NAMES).filter(platform => declared[1].split('、').includes(PLATFORM_NAMES[platform])) : null;
}

export function analyze(source) {
  const code = codeOnly(source);
  const counts = object => Object.fromEntries(Object.entries(object).map(([key, rx]) => [key, (source.match(rx) || []).length]));
  const obfuscation = counts(OBFUSCATION);
  const markers = counts(LX_MARKERS);
  const maxLine = Math.max(0, ...source.split('\n').map(line => line.length));
  const obfuscated = obfuscation.hexIdents > 20 || (obfuscation.rotateIife > 0 && obfuscation.hexIdents > 0) || (maxLine > 50000 && markers.globalLx === 0);
  return {
    bytes: Buffer.byteLength(source, 'utf8'),
    lines: source.split('\n').length,
    maxLine,
    isLx: markers.globalLx + markers.eventRequest + markers.eventInited + markers.musicUrl >= 2,
    desktopOnlyApis: Object.entries(DESKTOP_ONLY_APIS).filter(([, rx]) => rx.test(code.replace(TYPEOF_PROBE, 'typeof'))).map(([name]) => name),
    obfuscation,
    obfuscated,
    markers,
    hosts: extractHosts(source),
    platforms: detectPlatforms(source),
  };
}

function adapterSource() {
  return ADAPTER_FILES.map(file => {
    const code = readFileSync(join(ADAPTER_DIR, file), 'utf8').trimEnd();
    return `// ===== ${file} =====\n${code}`;
  }).join('\n\n');
}

/**
 * 生成 Lekis 插件。只做静态转换：脚本原文以字符串形式内嵌，运行时由垫片装环境后执行。
 */
export function buildPlugin(source, options = {}) {
  source = source.replace(/^\uFEFF/, '');
  // LX 以 gz_ + base64(deflate) 的形式保存压缩脚本，这里在转换时解开。
  const packed = /^gz_[A-Za-z0-9+/=\s]+$/.test(source.trim());
  if (packed) source = inflateSync(Buffer.from(source.trim().slice(3), 'base64')).toString('utf8');
  const header = parseHeader(source);
  const info = analyze(source);
  const fallbackName = basename(options.fileName || 'lx-source.js', extname(options.fileName || 'lx-source.js')).trim() || 'lx-source';
  const sha = createHash('sha1').update(source, 'utf8').digest('hex');
  // ID 只能是小写字母数字：脚本名多是中文，所以依次尝试 指定 ID → @name → 文件名，都没有再退回哈希。
  // 文件名去掉括号说明和结尾的版本号（v1.2.3、V9、1.10.05 …），剩下的部分才有资格当 ID
  const fileSlug = fallbackName
    .replace(/\.js$/i, '')
    .replace(/[（(][^（）()]*[)）]/g, ' ')
    .replace(/[\s_-]*v?\d+(?:\.\d+)*\s*$/i, '');
  // 中文在 ASCII slug 里会全部消失，先尝试拉丁名字，再尝试中文名的拼音，最后才退回内容哈希。
  const asciiCandidates = [options.id, header.name, fileSlug].filter(Boolean).map(slugify);
  const pinyinCandidates = [header.name, fileSlug].filter(Boolean).map(value => slugify(pinyinOf(value)));
  const slug =
    asciiCandidates.concat(pinyinCandidates).find(value => value && /[a-z]{4,}/.test(value.replace(/^lx-/, ''))) ||
    `source-${sha.slice(0, 10)}`;
  const id = `lx.${slug.replace(/^lx-/, '')}`;
  const name = (options.name || `LX ${header.name || fallbackName}`).slice(0, 64);
  const version = normalizeVersion(header.version || (fallbackName.match(/v?\d+(?:\.\d+)+/i) || [''])[0]);

  const cdnMode = options.cdn || 'auto';
  const platforms = cdnMode === 'all' ? Object.keys(CDN_DEFAULTS) : options.platforms || info.platforms;
  const network = new Set(options.network || []);
  if (cdnMode !== 'none') for (const platform of platforms) for (const host of CDN_DEFAULTS[platform] || []) network.add(host.toLowerCase());
  // 内置搜索 / 榜单是垫片自带的功能，与脚本是否混淆、能否静态识别平台无关，统一放行
  for (const host of Object.values(SEARCH_HOSTS).flat()) network.add(host);
  for (const host of Object.values(LEADERBOARD_HOSTS).flat()) network.add(host);
  for (const host of Object.values(PLAYLIST_HOSTS).flat()) network.add(host);
  for (const host of info.hosts) network.add(host);

  const manifest = {
    id,
    name,
    version: version.version,
    apiVersion: '1.3',
    minAppVersion: '1.3.0',
    runtime: 'js',
    entry: 'index.js',
    kinds: ['source'],
    playback: 'stream',
    author: header.author || undefined,
    homepage: header.homepage && header.homepage.replace(/^https?:\/\/[^/]+\/?$/i, '').length > 0 ? header.homepage : undefined,
    permissions: { network: Array.from(network).sort() },
  };
  const meta = {
    id,
    // 脚本通过 lx.currentScriptInfo.name 看到的仍是它自己的名字，不带插件的「LX」前缀
    name: (header.name || fallbackName).slice(0, 64),
    description: header.description,
    scriptVersion: header.version,
    author: header.author,
    homepage: header.homepage,
    adapter: `lx2lekis ${ADAPTER_VERSION}`,
    runtime: 'lx-music-mobile',
    searchProviders: options.searchProviders || '',
    initTimeoutMs: options.initTimeoutMs || undefined,
  };
  const indexJs = [
    '// 本文件由 lx2lekis 自动生成：LX Music 自定义音源脚本 → Lekis Music 插件。',
    '// 运行环境按 lx-music-mobile（手机端）补齐，脚本原样内嵌、运行时才执行。',
    `// 原脚本：${fallbackName}（${(header.version || '未知版本').trim()}）`,
    '// 修改请回到 lx2lekis/adapter 目录，再重新转换；不要直接改这里。',
    '(function () {',
    "'use strict';",
    adapterSource(),
    '',
    '// ===== 内嵌的 LX 脚本与元信息 =====',
    `const LX2LEKIS_SCRIPT = ${JSON.stringify(source)};`,
    `const LX2LEKIS_META = ${JSON.stringify(meta)};`,
    '',
    'Object.assign(globalThis, lx2_capabilities(LX2LEKIS_SCRIPT, LX2LEKIS_META));',
    '})();',
    '',
  ].join('\n');
  return {
    manifest,
    indexJs,
    meta,
    report: {
      ...info,
      packed,
      id,
      name,
      version: version.version,
      header,
      cdnPlatforms: platforms,
      network: manifest.permissions.network,
      staticHostsFound: info.hosts.length,
      needsManualNetwork: info.obfuscated && info.hosts.length === 0,
    },
  };
}

// ---- 极简 zip 写入（仅存储，不压缩） --------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function makeZip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const dosTime = () => {
    const now = new Date();
    return { time: (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1), date: ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate() };
  };
  const stamp = dosTime();
  for (const [name, data] of files) {
    const nameBytes = Buffer.from(name, 'utf8');
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const crc = crc32(payload);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(payload.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBytes, payload);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(0, 10);
    entry.writeUInt16LE(stamp.time, 12);
    entry.writeUInt16LE(stamp.date, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(payload.length, 20);
    entry.writeUInt32LE(payload.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += local.length + nameBytes.length + payload.length;
  }
  const centralStart = offset;
  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralStart, 16);
  return Buffer.concat([...chunks, ...central, end]);
}

/** zip 文件名可用中文，只需去掉文件系统不允许的字符。 */
function safeZipName(name) {
  return String(name || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'plugin';
}

export function writePlugin(built, outDir, { zip = false, force = false, zipName } = {}) {
  const dir = join(outDir, built.manifest.id);
  if (!force && existsSync(join(dir, 'plugin.json'))) {
    throw new Error(`目标已存在：${dir}（用 --force 覆盖）`);
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(built.manifest, null, 2) + '\n');
  writeFileSync(join(dir, 'index.js'), built.indexJs);
  if (zip) {
    const zipPath = join(outDir, `${safeZipName(zipName || built.manifest.id)}.zip`);
    writeFileSync(zipPath, makeZip([['plugin.json', readFileSync(join(dir, 'plugin.json'))], ['index.js', Buffer.from(built.indexJs, 'utf8')]]));
  }
  return dir;
}

function formatReport(report) {
  const lines = [
    `${report.name}  →  ${report.id}`,
    `  版本      : ${report.version}${report.header.version ? `（原脚本 ${report.header.version}）` : ''}`,
    `  作者/主页 : ${report.header.author || '-'} / ${report.header.homepage || '-'}`,
    `  脚本      : ${(report.bytes / 1024).toFixed(0)} KB，${report.lines} 行，最长行 ${report.maxLine}${report.packed ? '（gz_ 压缩包，已解开）' : ''}`,
    `  LX 接口   : ${Object.entries(report.markers).filter(([, n]) => n).map(([k, n]) => `${k}×${n}`).join('  ') || '未识别到'}`,
    `  混淆      : ${report.obfuscated ? '是（_0x 标识符 ' + report.obfuscation.hexIdents + ' 个）' : '否'}`,
    `  平台      : ${report.platforms.map(p => PLATFORM_NAMES[p]).join('、') || '静态识别不到（已混淆）'}`,
    `  白名单    : ${report.network.length} 个域名（脚本内直接抽取 ${report.staticHostsFound} 个${report.cdnPlatforms.length ? `，另按平台补 CDN ${report.cdnPlatforms.join('/')}` : ''}）`,
  ];
  if (report.desktopOnlyApis.length) lines.push(`  注意      : 引用了手机端没有的 API：${report.desktopOnlyApis.join('、')}（脚本一般用 typeof 探测后走另一条分支，实际是否受影响以启动测试为准）`);
  if (report.needsManualNetwork) lines.push('  注意      : 脚本已混淆且抽不到域名，运行时会报「域名未授权」，按提示用 --network 逐个补充。');
  return lines.join('\n');
}

function parseNetwork(value) {
  return String(value || '')
    .split(/[,\s]+/)
    .map(host => host.trim().toLowerCase())
    .filter(Boolean);
}

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith('.')) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (/\.(js|mjs|cjs)$/i.test(entry) || entry === 'index') out.push(path);
  }
  return out.sort();
}

async function main(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith('--')) {
      const [key, inline] = arg.replace(/^--/, '').split('=');
      if (['zip', 'force', 'cn-zip'].includes(key)) flags[key] = true;
      else flags[key] = inline !== undefined ? inline : rest[++i];
    } else positional.push(arg);
  }
  const outDir = resolve(flags.out || join(process.cwd(), 'lekis-plugins'));

  if (command === 'inspect') {
    const file = positional[0];
    if (!file) return usage('inspect 需要一个脚本路径');
    const source = readFileSync(file, 'utf8');
    const info = analyze(source);
    if (flags.json) return console.log(JSON.stringify({ file, ...parseHeader(source), ...info }, null, 2));
    console.log(`${file}\n  LX 接口: ${JSON.stringify(info.markers)}\n  混淆: ${info.obfuscated ? '是' : '否'} ${JSON.stringify(info.obfuscation)}\n  平台: ${info.platforms.join(',') || '?'}\n  域名(${info.hosts.length}): ${info.hosts.slice(0, 40).join(', ')}${info.hosts.length > 40 ? ' …' : ''}`);
    return 0;
  }

  if (command === 'convert') {
    const file = positional[0];
    if (!file) return usage('convert 需要一个脚本路径');
    const source = readFileSync(file, 'utf8');
    const built = buildPlugin(source, { fileName: basename(file), id: flags.id, name: flags.name, network: parseNetwork(flags.network), cdn: flags.cdn });
    const dir = writePlugin(built, outDir, { zip: !!flags.zip, force: !!flags.force, zipName: flags['cn-zip'] ? built.manifest.name : undefined });
    console.log(formatReport(built.report));
    console.log(`  输出      : ${dir}${flags.zip ? ` + ${dir}.zip` : ''}`);
    if (!built.report.isLx) console.log('  警告      : 这个文件看起来不是 LX 自定义源脚本（没找到 lx / EVENT_NAMES / musicUrl）。');
    return 0;
  }

  if (command === 'batch') {
    const dir = positional[0];
    if (!dir || !statSync(dir).isDirectory()) return usage('batch 需要一个目录');
    const files = walk(dir);
    if (!files.length) return usage('目录里没有 .js 脚本');
    mkdirSync(outDir, { recursive: true });
    const reports = [];
    const seen = new Set();
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      const built = buildPlugin(source, { fileName: basename(file), network: parseNetwork(flags.network), cdn: flags.cdn });
      let final = built;
      if (seen.has(built.manifest.id)) {
        final = buildPlugin(source, { fileName: basename(file), id: `${built.manifest.id}-${createHash('sha1').update(source).digest('hex').slice(0, 6)}`, network: parseNetwork(flags.network), cdn: flags.cdn });
      }
      seen.add(final.manifest.id);
      const target = writePlugin(final, outDir, { zip: !!flags.zip, force: true, zipName: flags['cn-zip'] ? final.manifest.name : undefined });
      reports.push({ file, dir: target, ...final.report });
      console.log(`${final.report.isLx ? '✓' : '?'} ${basename(file).padEnd(44)} → ${final.manifest.id}`);
    }
    writeFileSync(join(outDir, 'report.json'), JSON.stringify(reports, null, 2) + '\n');
    console.log(`\n共 ${reports.length} 个，输出在 ${outDir}（report.json 有每个脚本的详细情况）`);
    return 0;
  }

  return usage();
}

function usage(message) {
  if (message) console.error(`错误：${message}\n`);
  console.error(`用法：
  lx2lekis convert <脚本.js> [--out 目录] [--id ID] [--name 名称] [--network a.com,b.com] [--cdn auto|all|none] [--zip] [--cn-zip] [--force]
  lx2lekis batch <目录> [--out 目录] [--network ...] [--cdn ...] [--zip] [--cn-zip]
  lx2lekis inspect <脚本.js> [--json]`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
