// ---------------------------------------------------------------------------
// 桥接：Lekis 的 search / browse / stream ↔ LX 客户端的搜索 / 榜单 / 歌单与脚本的 musicUrl。
//
// LX 脚本只做一件事：拿到一首歌的 musicInfo 和音质，解析出播放地址。Lekis 则要求插件
// 自己给出搜索结果。所以这里的做法是：
//   - search：先看是不是「歌曲链接 / 平台:歌曲ID」（后面可以跟「歌名 - 歌手」，很多聚合脚本的
//     后端要靠它们去搜），是就直接给出这一首；否则按关键词去各平台搜（55-search.js 里的内置
//     搜索；转换时带了平台搜索扩展 meta.searchProviders 的平台优先用扩展）；
//   - stream：从曲目 ID 还原 musicInfo，按脚本声明的音质挑一档，调用脚本的 musicUrl。
// ---------------------------------------------------------------------------

const LX2_ID_PREFIX = 'lx1.';
const LX2_QUALITY_PREFERENCE = {
  lossless: ['flac24bit', 'flac', '320k', '128k'],
  high: ['320k', '128k', 'flac', 'flac24bit'],
  normal: ['128k', '320k', 'flac', 'flac24bit'],
  low: ['128k', '320k'],
};

const LX2_DIRECT_PATTERNS = [
  { source: 'wy', re: /(?:music\.163\.com|163cn\.tv)\/[^\s]*?[?&]id=(\d{4,})/i },
  { source: 'tx', re: /y\.qq\.com\/n\/(?:ryqq|yqq|m)\/songDetail(?:\/([A-Za-z0-9]{10,16}))?(?:[?&][^\s]*?[?&]songmid=([A-Za-z0-9]{10,16}))?/i },
  { source: 'tx', re: /[?&]songmid=([A-Za-z0-9]{10,16})/i },
  { source: 'kg', re: /kugou\.com\/(?:song|songdetail|wwwweb)\/?[^\s]*?[#?&]hash[-=]([A-Fa-f0-9]{32})/i },
  { source: 'kw', re: /kuwo\.cn\/play_detail\/(\d+)/i },
  { source: 'mg', re: /migu\.cn\/[^\s]*?[?&]copyrightId=(\d{6,})/i },
  { source: 'mg', re: /music\.migu\.cn\/v\d+\/song\/(\d{6,})/i },
];

function lx2_pickQuality(preferred, supported, trackTypes) {
  let candidates = (LX2_QUALITY_PREFERENCE[preferred] || LX2_QUALITY_PREFERENCE.high).filter(q => supported.includes(q));
  const available = [];
  if (trackTypes && typeof trackTypes === 'object') {
    if (Array.isArray(trackTypes)) {
      for (const item of trackTypes) if (item && item.type) available.push(String(item.type));
    } else {
      for (const [quality, detail] of Object.entries(trackTypes)) if (detail) available.push(quality);
    }
  }
  if (available.length) {
    const restricted = candidates.filter(q => available.includes(q));
    if (restricted.length) candidates = restricted;
  }
  return candidates[0] || supported[0] || '128k';
}

function lx2_intervalMs(interval) {
  if (interval === null || interval === undefined || interval === '') return 0;
  if (typeof interval === 'number') return Number.isFinite(interval) ? Math.max(0, Math.round(interval * 1000)) : 0;
  const text = String(interval).trim();
  if (/^\d+$/.test(text)) return Number(text) > 100000 ? Number(text) : Number(text) * 1000;
  const parts = text.split(':').map(Number);
  if (parts.length < 2 || parts.some(part => !Number.isFinite(part))) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0) * 1000;
}

/** 不同来源的歌曲对象里，歌曲 ID 的字段名不统一，按常见名字依次取。 */
function lx2_songId(info) {
  if (!info || typeof info !== 'object') return '';
  for (const key of ['songmid', 'id', 'rid', 'copyrightId', 'hash']) {
    if (info[key] !== undefined && info[key] !== null && String(info[key]) !== '') return String(info[key]);
  }
  return '';
}

/** 按字段顺序生成 LX 传给脚本的扁平 musicInfo（顺序固定，保证同一首歌的曲目 ID 稳定）。 */
function lx2_legacyMusicInfo(source, info) {
  const text = (value, fallback = '') => {
    if (value === undefined || value === null) return fallback;
    if (typeof value === 'object') return String(value.name ?? '');
    return String(value);
  };
  const out = {
    name: text(info.name),
    singer: typeof info.singer === 'string' ? info.singer : Array.isArray(info.singer) ? info.singer.map(item => text(item)).join('、') : '',
    source,
    songmid: lx2_songId(info),
    interval: info.interval === undefined || info.interval === null ? null : String(info.interval),
    albumName: text(info.albumName),
    img: text(info.img),
    typeUrl: {},
    albumId: info.albumId === undefined || info.albumId === null ? '' : String(info.albumId),
    types: [],
    _types: {},
  };
  const types = info._types && typeof info._types === 'object' ? info._types : {};
  for (const [quality, detail] of Object.entries(types)) {
    out._types[quality] = detail && typeof detail === 'object' ? Object.assign({ size: detail.size == null ? null : String(detail.size) }, detail.hash ? { hash: String(detail.hash) } : {}) : {};
  }
  if (Array.isArray(info.types)) {
    for (const item of info.types) {
      if (!item || !item.type) continue;
      out.types.push({ type: String(item.type), size: item.size == null ? null : String(item.size) });
      if (!out._types[item.type]) out._types[item.type] = { size: item.size == null ? null : String(item.size) };
    }
  } else {
    for (const [quality, detail] of Object.entries(out._types)) out.types.push({ type: quality, size: detail.size ?? null });
  }
  if (source === 'kg') {
    out.hash = String(info.hash ?? info.songmid ?? '');
    out.albumAudioId = text(info.albumAudioId);
  } else if (source === 'tx') {
    out.strMediaMid = text(info.strMediaMid);
    out.albumMid = text(info.albumMid);
    out.songId = text(info.songId);
  } else if (source === 'mg') {
    out.copyrightId = String(info.copyrightId ?? info.songmid ?? '');
    out.lrcUrl = text(info.lrcUrl);
    out.mrcUrl = text(info.mrcUrl);
    out.trcUrl = text(info.trcUrl);
  }
  return out;
}

function lx2_encodeTrackId(source, musicInfo) {
  return LX2_ID_PREFIX + source + '.' + lx2_base64Encode(lx2_utf8Encode(JSON.stringify({ s: source, m: musicInfo })), true, false);
}

function lx2_decodeTrackId(id) {
  if (typeof id !== 'string' || !id.startsWith(LX2_ID_PREFIX)) return null;
  const rest = id.slice(LX2_ID_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot < 0) return null;
  try {
    const parsed = JSON.parse(lx2_utf8Decode(lx2_base64Decode(rest.slice(dot + 1))));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.s !== 'string' || !parsed.m || typeof parsed.m !== 'object') return null;
    return { source: parsed.s, musicInfo: parsed.m };
  } catch {
    return null;
  }
}

/**
 * 解析「平台:歌曲ID」或平台歌曲链接，后面可选跟「歌名 - 歌手」：
 *   wy:347230 晴天 - 周杰伦
 *   https://music.163.com/song?id=347230 晴天 - 周杰伦
 * 按空白分词后逐个词匹配，链接里自带的空白后面的内容都当作歌名 / 歌手。
 */
function lx2_parseDirectRef(query) {
  const tokens = String(query ?? '').trim().split(/\s+/);
  let ref = null;
  let rest = '';
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const short = /^(wy|tx|kg|kw|mg)[:：=]([A-Za-z0-9_.-]+)$/i.exec(token);
    if (short) {
      ref = { source: short[1].toLowerCase(), id: short[2] };
      rest = tokens.slice(i + 1).join(' ');
      break;
    }
    let matched = false;
    for (const pattern of LX2_DIRECT_PATTERNS) {
      const match = pattern.re.exec(token);
      if (match) {
        ref = { source: pattern.source, id: match[1] || match[2] };
        rest = tokens.slice(i + 1).join(' ');
        matched = true;
        break;
      }
    }
    if (matched) break;
  }
  if (!ref) return null;
  const parts = /^\s*(.*?)\s*[-—–~]\s*(.*?)\s*$/.exec(rest);
  ref.name = parts ? parts[1] : rest;
  ref.singer = parts ? parts[2] : '';
  return ref;
}

/** label：搜出来的结果来自多个平台，标题后面带上平台名，用户才知道会走哪个平台解析。 */
function lx2_trackFromMusicInfo(source, info, label = '') {
  const musicInfo = lx2_legacyMusicInfo(source, info);
  if (!musicInfo.songmid) return null;
  const title = (musicInfo.name.trim() || `${LX2_SOURCE_NAMES[source] || source} ${musicInfo.songmid}`) + label;
  const artists = musicInfo.singer.split('、').map(item => item.trim()).filter(Boolean);
  // Lekis 只接受 https 的封面；几家平台的图片 CDN 都支持 https
  const artwork = String(musicInfo.img || '').replace(/^http:\/\//i, 'https://');
  return {
    kind: 'track',
    id: lx2_encodeTrackId(source, musicInfo),
    title,
    artists,
    album: musicInfo.albumName || undefined,
    durationMs: lx2_intervalMs(musicInfo.interval),
    artworkUrl: /^https:\/\//i.test(artwork) ? artwork : undefined,
  };
}

/** 把脚本抛出的错误归类成 Lekis 能据以提示用户的 PluginError。 */
function lx2_scriptError(error) {
  const text = String((error && error.message) || error || '未知错误').slice(0, 300);
  let code = 'unavailable';
  if (/登录|登陆|login|cookie|签到|sign[\s-]?in|未授权|unauthori[sz]ed/i.test(text)) code = 'signIn';
  else if (/频繁|too many|rate[\s-]?limit|\b429\b|稍后再试|稍后重试/i.test(text)) code = 'rateLimited';
  else if (/不支持|not support|unsupport|无版权|已下架|不可用/i.test(text)) code = 'unsupported';
  else if (/\bkey\b|密钥|激活|卡密|过期|expire|token/i.test(text)) code = 'setup';
  return lx2_pluginError(code, `LX 脚本：${text}`);
}

/**
 * Lekis 只放行 HTTPS 播放地址；脚本给出明文 http 时探测同路径的 https 是否可用。
 * 探测会把重定向一路跟到底（明文跳转同样升级），最后返回的是落地地址：这些地址的域名
 * 都过了宿主的权限检查，交给 Lekis 校验时不会再出问题。
 */
async function lx2_secureStreamUrl(url) {
  if (/^https:\/\//i.test(url)) return url;
  if (!/^http:\/\//i.test(url)) throw lx2_pluginError('unsupported', `LX 脚本返回了 Lekis 不支持的协议：${url.slice(0, 80)}`);
  const hostName = lx2_hostOf(url);
  if (lx2_isLoopback(hostName)) return url;
  const secure = 'https://' + url.slice(7);
  try {
    const probe = await lx2_http({ url: secure, method: 'HEAD', timeoutMs: 8000 });
    host.log.info(`[lx2lekis] 已把明文播放地址升级为 https（探测状态 ${probe.status}）`);
    return probe.url || secure;
  } catch (error) {
    if (error.permission) throw lx2_pluginError('setup', `${error.message}（播放地址的域名也要在白名单里）`);
    throw lx2_pluginError('unsupported', `LX 脚本返回的是明文 http 播放地址（${hostName}），而该域名不支持 https；Lekis 只允许 HTTPS 播放地址。`);
  }
}

async function lx2_callMusicUrl(runtime, source, type, musicInfo) {
  const handler = runtime.state.requestHandler;
  if (typeof handler !== 'function') throw lx2_pluginError('setup', 'LX 脚本没有注册 musicUrl 处理函数（没有调用 lx.on(lx.EVENT_NAMES.request, …)）');
  let result;
  try {
    // 手机端以 lx 为 this 调用处理函数：events.request.call(globalThis.lx, { source, action, info })
    result = await Promise.resolve(handler.call(runtime.lx, { source, action: 'musicUrl', info: { type, musicInfo } }));
  } catch (error) {
    host.log.error(`[lx2lekis] ${LX2_SOURCE_NAMES[source] || source} / ${type} 解析失败：${lx2_errorText(error).slice(0, 1200)}`);
    throw lx2_scriptError(error);
  }
  if (result && typeof result === 'object' && typeof result.url === 'string') result = result.url;
  if (typeof result !== 'string' || !/^https?:\/\//i.test(result)) {
    throw lx2_pluginError('unavailable', `LX 脚本没有返回有效的播放地址（${LX2_SOURCE_NAMES[source] || source} / ${type}）`);
  }
  return lx2_secureStreamUrl(result);
}

/** 生成 Lekis 能力函数。Lekis 每次调用都会在新的上下文里重新求值入口，所以启动是惰性的。 */
function lx2_capabilities(scriptSource, meta) {
  let runtime = null;
  const boot = async () => {
    if (!runtime) runtime = await lx2_bootScript(scriptSource, meta);
    return runtime;
  };

  async function search(params) {
    const query = String((params && params.query) ?? '').trim();
    const type = params && params.type;
    if (type && type !== 'track') return { items: [] };
    if (!query) return { items: [] };
    const limit = Math.min(Math.max(1, Number(params && params.limit) || 20), 50);
    const current = await boot();
    const usable = LX2_ALL_SOURCES.filter(source => source !== 'local' && current.state.sources[source] && current.state.sources[source].actions.includes('musicUrl'));
    const platformLine = `本脚本支持的平台：${usable.map(source => LX2_SOURCE_NAMES[source] || source).join('、') || '无'}`;
    const usage = '也可以直接粘贴歌曲链接，或输入「平台:歌曲ID」，例如 wy:347230、tx:0039MnYb0qxYhV、kg:哈希值、kw:226580353、mg:版权ID。';

    // 歌曲链接 / 平台:歌曲ID：直接给出这一首，不用搜
    const ref = lx2_parseDirectRef(query);
    if (ref) {
      if (!usable.includes(ref.source)) throw lx2_pluginError('unsupported', `这个 LX 脚本不支持 ${LX2_SOURCE_NAMES[ref.source] || ref.source} 音源。${platformLine}`);
      return { items: [lx2_trackFromMusicInfo(ref.source, lx2_refMusicInfo(ref))] };
    }

    // 关键词：各平台同时搜，按名次轮流排列
    const page = Math.max(1, parseInt(params && params.cursor, 10) || 1);
    const perPlatform = Math.max(4, Math.ceil(limit / usable.length));
    const outcome = await Promise.all(
      usable.map(async source => {
        const custom = current.providers[source];
        const provider = typeof custom === 'function' ? custom : LX2_SEARCH_PROVIDERS[source];
        if (typeof provider !== 'function') return { source, list: [], error: null };
        try {
          const list = await provider(query, page, perPlatform);
          return { source, list: Array.isArray(list) ? list : [], error: null };
        } catch (error) {
          host.log.warn(`[lx2lekis] ${LX2_SOURCE_NAMES[source]} 搜索失败：${lx2_errorText(error).slice(0, 200)}`);
          return { source, list: [], error };
        }
      }),
    );
    const items = [];
    for (let rank = 0; items.length < limit; rank++) {
      let any = false;
      for (const { source, list } of outcome) {
        const track = list[rank] ? lx2_trackFromMusicInfo(source, list[rank], ` [${LX2_SHORT_SOURCE_NAMES[source] || source}]`) : null;
        if (!track) continue;
        any = true;
        items.push(track);
        if (items.length >= limit) break;
      }
      if (!any) break;
    }
    if (!items.length) {
      if (!usable.length) throw lx2_pluginError('unsupported', '这个 LX 脚本没有声明任何能解析播放地址的平台。');
      const failed = outcome.filter(entry => entry.error);
      const reason = failed.length
        ? failed.map(entry => `${LX2_SOURCE_NAMES[entry.source]}：${lx2_errorText(entry.error).split('\n')[0].slice(0, 80)}`).join('；')
        : '各平台都没有返回结果';
      throw lx2_pluginError('unsupported', `没有搜到「${query.slice(0, 40)}」（${reason}）。${platformLine}；${usage}`);
    }
    // 翻页：游标就是页码
    return items.length >= limit ? { items, next: String(page + 1) } : { items };
  }

  async function stream(params) {
    const id = String((params && params.id) ?? '');
    const quality = String((params && params.quality) || 'high');
    const decoded = lx2_decodeTrackId(id);
    const ref = decoded ? null : lx2_parseDirectRef(id);
    if (!decoded && !ref) throw lx2_pluginError('unsupported', '无法识别的曲目 ID（本插件只能播放通过自身搜索得到的曲目）');
    const source = decoded ? decoded.source : ref.source;
    const musicInfo = decoded ? decoded.musicInfo : lx2_refMusicInfo(ref);
    const current = await boot();
    const declared = current.state.sources[source];
    if (!declared || !declared.actions.includes('musicUrl')) {
      throw lx2_pluginError('unsupported', `这个 LX 脚本不支持 ${LX2_SOURCE_NAMES[source] || source} 音源`);
    }
    const type = lx2_pickQuality(quality, declared.qualitys, musicInfo._types && Object.keys(musicInfo._types).length ? musicInfo._types : musicInfo.types);
    const url = await lx2_callMusicUrl(current, source, type, musicInfo);
    return { url };
  }

  /**
   * Lekis 的「浏览音源」页：用 LX 客户端的榜单与歌单做目录。
   *   ''                         → 「热播榜单」「歌单广场」快捷入口 + 各平台目录
   *   'hot'                      → 各平台代表热歌榜 / TOP500
   *   'platform:<平台>'           → 该平台的歌单广场与榜单列表
   *   'board:<平台>:<榜单ID>'      → 榜单曲目（cursor 为页码）
   *   'playlists'                → 各平台歌单广场
   *   'playlists:<平台>'          → 该平台的歌单分类
   *   'pllist:<平台>:<分类>'       → 歌单列表（cursor 为页码）
   *   'pl:<平台>:<歌单ID>'         → 歌单曲目（cursor 为页码）
   * 曲目 ID 与搜索一致（lx1.<平台>.<musicInfo>），点开即可交给脚本解析播放。
   */
  async function browse(params) {
    const path = String((params && params.path) ?? '').trim();
    const limit = Math.min(Math.max(1, Number(params && params.limit) || LX2_LEADERBOARD_LIMIT), LX2_LEADERBOARD_LIMIT);
    const current = await boot();
    const usable = LX2_ALL_SOURCES.filter(source => source !== 'local' && current.state.sources[source] && current.state.sources[source].actions.includes('musicUrl'));
    const page = Math.max(1, parseInt(params && params.cursor, 10) || 1);

    if (!path) {
      const items = [];
      if (usable.length) items.push({ kind: 'folder', id: 'hot', title: '热播榜单', subtitle: '各平台热歌榜 / TOP500' });
      if (usable.length) items.push({ kind: 'folder', id: 'playlists', title: '歌单广场', subtitle: '各平台歌单分类' });
      for (const source of usable) {
        if (!LX2_BOARDS[source]) continue;
        items.push({ kind: 'folder', id: `platform:${source}`, title: LX2_SOURCE_NAMES[source] || source, subtitle: `${LX2_BOARDS[source].length} 个榜单` });
      }
      return { items };
    }

    if (path === 'hot') {
      const items = [];
      for (const source of usable) {
        const bangid = LX2_HOT_BOARDS[source];
        const board = (LX2_BOARDS[source] || []).find(entry => entry[0] === bangid);
        if (!board) continue;
        items.push({ kind: 'folder', id: `board:${source}:${board[0]}`, title: `${LX2_SOURCE_NAMES[source] || source} · ${board[1]}`, subtitle: '热播榜单' });
      }
      return { items };
    }

    if (path === 'playlists') {
      return { items: usable.filter(source => LX2_PLAYLIST_CATEGORIES[source]).map(source => ({ kind: 'folder', id: `playlists:${source}`, title: LX2_SOURCE_NAMES[source] || source, subtitle: '歌单广场' })) };
    }

    const platform = /^platform:([a-z]+)$/.exec(path);
    if (platform) {
      const source = platform[1];
      if (!usable.includes(source)) throw lx2_pluginError('unsupported', `这个 LX 脚本不支持 ${LX2_SOURCE_NAMES[source] || source} 音源。`);
      const items = [];
      if (LX2_PLAYLIST_CATEGORIES[source]) items.push({ kind: 'folder', id: `playlists:${source}`, title: '歌单广场', subtitle: LX2_SOURCE_NAMES[source] || source });
      for (const [bangid, name] of LX2_BOARDS[source] || []) items.push({ kind: 'folder', id: `board:${source}:${bangid}`, title: name, subtitle: LX2_SOURCE_NAMES[source] || source });
      return { items };
    }

    const playlistRoot = /^playlists:([a-z]+)$/.exec(path);
    if (playlistRoot) {
      const source = playlistRoot[1];
      if (!usable.includes(source)) throw lx2_pluginError('unsupported', `这个 LX 脚本不支持 ${LX2_SOURCE_NAMES[source] || source} 音源。`);
      const categories = LX2_PLAYLIST_CATEGORIES[source] || [];
      return { items: categories.map(([tagId, name]) => ({ kind: 'folder', id: `pllist:${source}:${tagId}`, title: name, subtitle: LX2_SOURCE_NAMES[source] || source })) };
    }

    const playlistList = /^pllist:([a-z]+):(.*)$/.exec(path);
    if (playlistList) {
      const source = playlistList[1];
      const tagId = decodeURIComponent(playlistList[2] || '');
      if (!usable.includes(source)) throw lx2_pluginError('unsupported', `这个 LX 脚本不支持 ${LX2_SOURCE_NAMES[source] || source} 音源。`);
      const catName = (LX2_PLAYLIST_CATEGORIES[source] || []).find(entry => entry[0] === tagId)?.[1] || '歌单';
      let result;
      try {
        result = await lx2_fetchPlaylists(source, tagId, page, limit);
      } catch (error) {
        host.log.warn(`[lx2lekis] ${LX2_SOURCE_NAMES[source] || source} 歌单广场「${catName}」获取失败：${lx2_errorText(error).slice(0, 200)}`);
        if (page > 1) return { items: [] };
        throw lx2_scriptError(error);
      }
      const items = result.list.map(item => ({
        kind: 'playlist',
        id: `pl:${source}:${item.id}`,
        title: item.name,
        subtitle: [item.author, item.total ? `${item.total}首` : ''].filter(Boolean).join(' · ') || LX2_SOURCE_NAMES[source],
      }));
      if (!items.length && page === 1) throw lx2_pluginError('unavailable', `${LX2_SOURCE_NAMES[source] || source} 歌单「${catName}」没有返回内容。`);
      return result.hasMore ? { items, next: String(page + 1) } : { items };
    }

    const playlistDetail = /^pl:([a-z]+):([A-Za-z0-9_-]+)$/.exec(path);
    if (playlistDetail) {
      const source = playlistDetail[1];
      const playlistId = playlistDetail[2];
      if (!usable.includes(source)) throw lx2_pluginError('unsupported', `这个 LX 脚本不支持 ${LX2_SOURCE_NAMES[source] || source} 音源。`);
      let result;
      try {
        result = await lx2_fetchPlaylistDetail(source, playlistId, page, limit);
      } catch (error) {
        host.log.warn(`[lx2lekis] ${LX2_SOURCE_NAMES[source] || source} 歌单 ${playlistId} 获取失败：${lx2_errorText(error).slice(0, 200)}`);
        if (page > 1) return { items: [] };
        throw lx2_scriptError(error);
      }
      const items = result.list.map(info => lx2_trackFromMusicInfo(source, info, ` [${LX2_SHORT_SOURCE_NAMES[source] || source}]`)).filter(Boolean);
      if (!items.length && page === 1) throw lx2_pluginError('unavailable', `${LX2_SOURCE_NAMES[source] || source} 歌单 ${playlistId} 没有返回曲目。`);
      return result.hasMore ? { items, next: String(page + 1) } : { items };
    }

    const board = /^board:([a-z]+):([A-Za-z0-9_-]+)$/.exec(path);
    if (board) {
      const source = board[1];
      const bangid = board[2];
      if (!usable.includes(source)) throw lx2_pluginError('unsupported', `这个 LX 脚本不支持 ${LX2_SOURCE_NAMES[source] || source} 音源。`);
      const name = (LX2_BOARDS[source] || []).find(entry => entry[0] === bangid)?.[1] || bangid;
      let result;
      try {
        result = await lx2_fetchBoard(source, bangid, page, limit);
      } catch (error) {
        host.log.warn(`[lx2lekis] ${LX2_SOURCE_NAMES[source] || source} 榜单「${name}」获取失败：${lx2_errorText(error).slice(0, 200)}`);
        if (page > 1) return { items: [] };
        throw lx2_scriptError(error);
      }
      const items = result.list.map(info => lx2_trackFromMusicInfo(source, info, ` [${LX2_SHORT_SOURCE_NAMES[source] || source}]`)).filter(Boolean);
      if (!items.length && page === 1) throw lx2_pluginError('unavailable', `${LX2_SOURCE_NAMES[source] || source} 榜单「${name}」没有返回曲目。`);
      return result.hasMore ? { items, next: String(page + 1) } : { items };
    }

    return { items: [] };
  }

  return { search, stream, browse };
}

/** 链接 / ID 里带不出来的字段留空，和 LX 里对应平台的字段名保持一致。 */
function lx2_refMusicInfo(ref) {
  const base = { name: ref.name || '', singer: ref.singer || '' };
  switch (ref.source) {
    case 'kg':
      return { ...base, songmid: ref.id, hash: ref.id, albumAudioId: '' };
    case 'tx':
      return { ...base, songmid: ref.id, strMediaMid: '', albumMid: '', songId: '' };
    case 'mg':
      return { ...base, songmid: ref.id, copyrightId: ref.id, lrcUrl: '', mrcUrl: '', trcUrl: '' };
    default:
      return { ...base, songmid: ref.id };
  }
}
