// ---------------------------------------------------------------------------
// 内置的平台搜索。
//
// LX 脚本本身不含搜索——在 LX 里搜歌是客户端做的，脚本只拿到搜出来的 musicInfo；而 Lekis 要求
// 音源插件自己会搜。这里把 LX 手机端 musicSdk 里各平台的搜索原样搬过来
// （lx-music-mobile v1.9.4，src/utils/musicSdk/*/musicSearch.js）：接口地址、参数、签名算法、
// 请求头、结果整理方式全部一致，脚本拿到的 musicInfo 和它在 LX 里看到的一样。
//
// 为什么不用各平台那些免签名的老接口：LX 自己都放弃了——要么已经被下线，要么返回的是缩水的
// 数据（比如网易云匿名搜索不出 VIP 原曲）。跟着 LX 走，哪天接口变了也能照着它改。
//
// 与 LX 仅有的差别：
//   - LX 有两个接口走明文 http，Lekis 只放行 HTTPS，这里直接写 https（已验证可用）；
//   - 网易云的 /api/search/song/list/page 对部分地区 / 机房 IP 返回「搜索结果空」，
//     这时退回同一个 eapi 通道下的 /api/cloudsearch/pc。
//
// 哪个平台的接口哪天关了，那个平台会自动退回「只能用链接 / 平台:歌曲ID」。
// ---------------------------------------------------------------------------

const LX2_SHORT_SOURCE_NAMES = { kw: '酷我', kg: '酷狗', tx: 'QQ', wy: '网易云', mg: '咪咕' };
// LX 请求层的默认头（lx-music-mobile src/utils/request.js）：没特别指定就带浏览器 UA，Accept 固定是 JSON
const LX2_SEARCH_HEADERS = {
  Accept: 'application/json',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.100 Safari/537.36',
};
// LX 单次请求超时 15 秒；Lekis 对一次调用的硬上限是 60 秒，所以一个平台连同重试整体再限 25 秒
const LX2_SEARCH_TIMEOUT = 15000;
const LX2_SEARCH_BUDGET = 25000;

/** 解码 HTML 实体：接口返回的歌名、歌手里常有 &nbsp; &amp; 这类东西（对应 LX 的 decodeName）。 */
function lx2_decodeName(text) {
  const entities = { nbsp: '\u00a0', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '–', mdash: '—', hellip: '…', middot: '·', times: '×' };
  return String(text ?? '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, code) => {
    if (code[0] !== '#') return entities[code.toLowerCase()] ?? whole;
    const point = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
  });
}

/** 文件大小：与 LX 手机端一致（utils/common.ts sizeFormate），写成 10.30 MiB 这种。 */
function lx2_sizeFormate(size) {
  const value = Number(size);
  if (!value) return '0 B';
  const unit = Math.floor(Math.log(value) / Math.log(1024));
  return `${(value / Math.pow(1024, unit)).toFixed(2)} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]}`;
}

/** 时长：与 LX 手机端一致（utils/common.ts formatPlayTime），写成 04:29；拿不到时是 --/--。 */
function lx2_formatPlayTime(time) {
  const total = Number(time);
  if (!Number.isFinite(total) || total <= 0) return '--/--';
  const minutes = Math.trunc(total / 60);
  const seconds = Math.trunc(total % 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** 对应 LX 的 formatSingerName：歌手数组取 name 用「、」连起来；不是数组就当字符串。 */
function lx2_singerLine(list, nameKey = 'name') {
  if (Array.isArray(list)) return lx2_decodeName(list.map(item => item && item[nameKey]).filter(Boolean).join('、'));
  return lx2_decodeName(String(list ?? ''));
}

/**
 * 生成 types / _types。entries 按音质从低到高给：[音质, 字节数, 哈希?]。
 * 大小为 0 的音质不列——LX 也是这么做的，脚本据此判断某档音质有没有。
 */
function lx2_buildTypes(entries) {
  const types = [];
  const _types = {};
  for (const [type, size, hash] of entries) {
    if (!(Number(size) > 0)) continue;
    const detail = { size: lx2_sizeFormate(size) };
    if (hash) detail.hash = String(hash);
    types.push({ type, size: detail.size, ...(hash ? { hash: String(hash) } : {}) });
    _types[type] = detail;
  }
  return { types, _types };
}

function lx2_formUrlencode(fields) {
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&');
}

/**
 * 和 LX 的请求层一样：默认带浏览器 UA 和 Accept: application/json；POST 时给了 form 就走
 * x-www-form-urlencoded，否则 JSON。deadline 是这个平台搜索的整体截止时间。
 */
async function lx2_searchHttp(url, { method = 'GET', headers = {}, body, form, deadline }) {
  const merged = Object.assign({}, LX2_SEARCH_HEADERS, headers);
  let payload;
  if (method === 'POST') {
    if (form) {
      merged['Content-Type'] = 'application/x-www-form-urlencoded';
      payload = lx2_formUrlencode(form);
    } else {
      if (!merged['Content-Type']) merged['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('搜索超时');
  const response = await lx2_http({ url, method, headers: merged, body: payload, timeoutMs: Math.min(LX2_SEARCH_TIMEOUT, remaining) });
  if (response.status >= 400) throw new Error(`HTTP ${response.status}`);
  return response;
}

async function lx2_searchJson(url, options) {
  const response = await lx2_searchHttp(url, options);
  try {
    return JSON.parse(response.text());
  } catch {
    throw new Error('接口返回的不是 JSON');
  }
}

/**
 * LX 对「接口有响应但状态不对」是原地重试的（网络错误不重试），这里照做：网易云 / 酷狗 / 酷我
 * 最多 3 次，QQ 6 次（LX 的 tx 就是这么写的）。返回最后一次的响应，由调用方判断。
 */
async function lx2_retryResponse(send, isBad, tries = 3) {
  let data;
  for (let attempt = 0; ; attempt++) {
    data = await send();
    if (!isBad(data) || attempt >= tries - 1) return data;
  }
}

/**
 * 解析 JS 对象字面量。酷我的 r.s 接口虽然写着 rformat=json，仍可能返回单引号、不带引号的键，
 * 而 Lekis 的沙箱里没有 eval，所以自己写一个够用的递归下降解析器（标准 JSON 是它的子集）。
 */
function lx2_parseJsLiteral(text) {
  const source = String(text);
  let pos = source.indexOf('{');
  if (pos < 0) return null;
  const skipSpace = () => {
    while (pos < source.length && /\s/.test(source[pos])) pos++;
  };
  const readString = quote => {
    let out = '';
    pos++;
    while (pos < source.length && source[pos] !== quote) {
      const ch = source[pos];
      if (ch !== '\\') {
        out += ch;
        pos++;
        continue;
      }
      const next = source[pos + 1];
      if (next === 'u') {
        out += String.fromCharCode(parseInt(source.slice(pos + 2, pos + 6), 16) || 0);
        pos += 6;
      } else {
        out += { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v' }[next] ?? next;
        pos += 2;
      }
    }
    pos++;
    return out;
  };
  const readValue = () => {
    skipSpace();
    const ch = source[pos];
    if (ch === '{') {
      pos++;
      const object = {};
      for (;;) {
        skipSpace();
        if (source[pos] === '}') {
          pos++;
          return object;
        }
        let key;
        if (source[pos] === "'" || source[pos] === '"') key = readString(source[pos]);
        else {
          const start = pos;
          while (pos < source.length && /[\w$]/.test(source[pos])) pos++;
          key = source.slice(start, pos);
        }
        skipSpace();
        pos++; // 冒号
        object[key] = readValue();
        skipSpace();
        if (source[pos] === ',') pos++;
      }
    }
    if (ch === '[') {
      pos++;
      const array = [];
      for (;;) {
        skipSpace();
        if (source[pos] === ']') {
          pos++;
          return array;
        }
        array.push(readValue());
        skipSpace();
        if (source[pos] === ',') pos++;
      }
    }
    if (ch === "'" || ch === '"') return readString(ch);
    const start = pos;
    while (pos < source.length && !/[,\]}:]/.test(source[pos])) pos++;
    const token = source.slice(start, pos).trim();
    if (token === 'true') return true;
    if (token === 'false') return false;
    if (token === 'null' || token === 'undefined') return null;
    const number = Number(token);
    return token !== '' && Number.isFinite(number) ? number : token;
  };
  try {
    return readValue();
  } catch {
    return null;
  }
}

// ---- 网易云：eapi -----------------------------------------------------------------
// LX wy/utils/crypto.js：AES-128-ECB（PKCS7 填充）+ MD5 摘要，密钥是公开的 e82ckenh8dichen8。

function lx2_wyEapi(path, data) {
  const text = JSON.stringify(data);
  const digest = host.crypto.md5(`nobody${path}use${text}md5forencrypt`);
  const payload = lx2_utf8Encode(`${path}-36cd479b6b5-${text}-36cd479b6b5-${digest}`);
  return lx2_hexEncode(lx2_aesEncrypt('ecb', lx2_utf8Encode('e82ckenh8dichen8'), null, payload), true);
}

// LX 走的是 http://interface.music.163.com/eapi/batch；Lekis 只放行 HTTPS
const LX2_WY_EAPI_URL = 'https://interface.music.163.com/eapi/batch';
const LX2_WY_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/60.0.3112.90 Safari/537.36',
  origin: 'https://music.163.com',
};

const lx2_wyBad = data => !data || data.code !== 200;

/** 与 LX wy/musicSearch.js handleResult 一致：按 privilege 的高低列出各档音质，types 从低到高。 */
function lx2_wyTrack(item) {
  const album = item.al || {};
  const privilege = item.privilege || {};
  const types = [];
  const _types = {};
  let size;
  if (privilege.maxBrLevel == 'hires') {
    size = item.hr ? lx2_sizeFormate(item.hr.size) : null;
    types.push({ type: 'flac24bit', size });
    _types.flac24bit = { size };
  }
  switch (privilege.maxbr) {
    case 999000:
      size = item.sq ? lx2_sizeFormate(item.sq.size) : null;
      types.push({ type: 'flac', size });
      _types.flac = { size };
    case 320000:
      size = item.h ? lx2_sizeFormate(item.h.size) : null;
      types.push({ type: '320k', size });
      _types['320k'] = { size };
    case 192000:
    case 128000:
      size = item.l ? lx2_sizeFormate(item.l.size) : null;
      types.push({ type: '128k', size });
      _types['128k'] = { size };
  }
  types.reverse();
  return {
    singer: lx2_singerLine(item.ar),
    name: item.name,
    albumName: album.name || '',
    albumId: album.id ?? '',
    source: 'wy',
    interval: lx2_formatPlayTime(item.dt / 1000),
    songmid: item.id ?? '',
    img: album.picUrl || '',
    types,
    _types,
  };
}

// ---- QQ 音乐：musics.fcg + zzc 签名 -------------------------------------------------
// LX tx/utils/crypto.js：对请求体 JSON 串做 SHA-1，按固定下标取字符、再把哈希前 20 字节与
// 一组常量异或后 base64，拼成 zzc 开头的签名；UA 伪装成安卓 QQ 音乐客户端。

const LX2_TX_SIGN_PART_1 = [23, 14, 6, 36, 16, 40, 7, 19];
const LX2_TX_SIGN_PART_2 = [16, 1, 32, 12, 19, 27, 8, 5];
const LX2_TX_SIGN_SCRAMBLE = [89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179];

function lx2_txSign(text) {
  const hash = lx2_sha1(text);
  const part1 = LX2_TX_SIGN_PART_1.map(index => hash[index]).join('');
  const part2 = LX2_TX_SIGN_PART_2.map(index => hash[index]).join('');
  const scrambled = LX2_TX_SIGN_SCRAMBLE.map((value, index) => value ^ parseInt(hash.slice(index * 2, index * 2 + 2), 16));
  const b64 = lx2_base64Encode(Uint8Array.from(scrambled), false, true).replace(/[\\/+=]/g, '');
  return `zzc${part1}${b64}${part2}`.toLowerCase();
}

/** PC 客户端版 searchid：32 位大写十六进制 + 5 位补零随机数。 */
function lx2_txSearchId() {
  let guid = '';
  for (let i = 0; i < 32; i++) guid += Math.floor(Math.random() * 16).toString(16);
  return guid.toUpperCase() + String(Math.floor(Math.random() * 100000)).padStart(5, '0');
}

const LX2_TX_METHOD = 'music.search.SearchCgiService';

/** 与 LX tx/musicSearch.js handleResult 一致。 */
function lx2_txTrack(item) {
  if (!item.file || !item.file.media_mid) return null;
  const file = item.file;
  const { types, _types } = lx2_buildTypes([
    ['128k', file.size_128mp3],
    ['320k', file.size_320mp3],
    ['flac', file.size_flac],
    ['flac24bit', file.size_hires],
  ]);
  const album = item.album || {};
  const albumId = album.mid || '';
  return {
    singer: lx2_singerLine(item.singer),
    name: item.title || '',
    albumName: album.name || '',
    albumId,
    source: 'tx',
    interval: item.interval ? lx2_formatPlayTime(item.interval) : null,
    songId: item.id ?? '',
    albumMid: albumId,
    strMediaMid: file.media_mid,
    songmid: item.mid || '',
    img:
      albumId === '' || albumId === '空'
        ? Array.isArray(item.singer) && item.singer.length
          ? `https://y.gtimg.cn/music/photo_new/T001R500x500M000${item.singer[0].mid}.jpg`
          : ''
        : `https://y.gtimg.cn/music/photo_new/T002R500x500M000${albumId}.jpg`,
    types,
    _types,
  };
}

// ---- 咪咕：jadeite v3 + MD5 签名头 ---------------------------------------------------
// LX mg/musicSearch.js createSignature：md5(关键词 + 固定串 + appId 密钥 + 设备 ID + 时间戳)，放在请求头里。

const LX2_MG_DEVICE_ID = '963B7AA0D21511ED807EE5846EC87D20';
const LX2_MG_SIGN_SALT = '6cdc72a439cef99a3418d2a78aa28c73';
const LX2_MG_APP_KEY = 'yyapp2d16148780a1dcc7408e06336b98cfd50';

function lx2_mgSignature(keyword) {
  const timestamp = Date.now().toString();
  const sign = host.crypto.md5(`${keyword}${LX2_MG_SIGN_SALT}${LX2_MG_APP_KEY}${LX2_MG_DEVICE_ID}${timestamp}`);
  return { timestamp, sign };
}

/** 与 LX mg/musicSearch.js filterData 一致：resultList 是二维数组，按 copyrightId 去重。 */
function lx2_mgTracks(resultList) {
  const list = [];
  const ids = new Set();
  for (const group of Array.isArray(resultList) ? resultList : []) {
    for (const data of Array.isArray(group) ? group : []) {
      if (!data.songId || !data.copyrightId || ids.has(data.copyrightId)) continue;
      ids.add(data.copyrightId);
      const types = [];
      const _types = {};
      const qualityOf = { PQ: '128k', HQ: '320k', SQ: 'flac', ZQ24: 'flac24bit' };
      for (const format of Array.isArray(data.audioFormats) ? data.audioFormats : []) {
        const type = qualityOf[format.formatType];
        if (!type) continue;
        const size = lx2_sizeFormate(format.asize ?? format.isize);
        types.push({ type, size });
        _types[type] = { size };
      }
      // LX 用的是 http://d.musicapp.migu.cn 前缀；Lekis 的封面只接受 https
      let img = data.img3 || data.img2 || data.img1 || '';
      if (img && !/https?:/.test(data.img3)) img = `https://d.musicapp.migu.cn${img}`;
      list.push({
        singer: lx2_singerLine(data.singerList),
        name: data.name || '',
        albumName: data.album || '',
        albumId: data.albumId ?? '',
        songmid: data.songId,
        copyrightId: data.copyrightId,
        source: 'mg',
        interval: lx2_formatPlayTime(data.duration),
        img,
        lrcUrl: data.lrcUrl || '',
        mrcUrl: data.mrcurl || '',
        trcUrl: data.trcUrl || '',
        types,
        _types,
      });
    }
  }
  return list;
}

const LX2_SEARCH_PROVIDERS = {
  /** 网易云：LX 用 /api/search/song/list/page（eapi）；它搜不到时退回 /api/cloudsearch/pc。 */
  async wy(keyword, page, limit) {
    const deadline = Date.now() + LX2_SEARCH_BUDGET;
    const request = path => {
      const data =
        path === '/api/cloudsearch/pc'
          ? { s: keyword, type: 1, limit, offset: limit * (page - 1), total: page === 1 }
          : { keyword, needCorrect: '1', channel: 'typing', offset: limit * (page - 1), scene: 'normal', total: page === 1, limit };
      return lx2_searchJson(LX2_WY_EAPI_URL, { method: 'POST', headers: LX2_WY_HEADERS, form: { params: lx2_wyEapi(path, data) }, deadline });
    };
    let data = await lx2_retryResponse(() => request('/api/search/song/list/page'), lx2_wyBad);
    if (!lx2_wyBad(data)) {
      const resources = (data.data && data.data.resources) || [];
      return resources.map(item => lx2_wyTrack(((item && item.baseInfo) || {}).simpleSongData || {}));
    }
    const primary = data && data.message ? data.message : '接口返回异常';
    data = await lx2_retryResponse(() => request('/api/cloudsearch/pc'), lx2_wyBad);
    if (lx2_wyBad(data)) throw new Error(primary);
    return ((data.result && data.result.songs) || []).map(item => lx2_wyTrack(item));
  },

  /** QQ 音乐：musics.fcg，请求体原样签名后放在 sign 参数里。 */
  async tx(keyword, page, limit) {
    const deadline = Date.now() + LX2_SEARCH_BUDGET;
    const body = {
      comm: {
        _channelid: '0',
        _os_version: '6.2.9200-2',
        ct: '19',
        cv: '2151',
        guid: '1F70E520B2EAA7D25E11760783C53CA9',
        patch: '118',
        psrf_access_token_expiresAt: 0,
        psrf_qqaccess_token: '',
        psrf_qqopenid: '',
        psrf_qqunionid: '',
        tmeAppID: 'qqmusic',
        tmeLoginType: 0,
        uin: '0',
        wid: '7223299733393904640',
      },
      [LX2_TX_METHOD]: {
        module: LX2_TX_METHOD,
        method: 'DoSearchForQQMusicDesktop',
        param: { grp: 1, num_per_page: limit, page_num: page, query: keyword, remoteplace: 'txt.newclient.top', search_type: 0, searchid: lx2_txSearchId() },
      },
    };
    // QQ 的限流：外层 code 仍是 0，内层 music.search.SearchCgiService.code 是 2001、歌单为空
    const limited = data => {
      const req = data && (data[LX2_TX_METHOD] ?? data.req);
      return Boolean(req && req.code === 2001);
    };
    const isBad = data => {
      const req = data && (data[LX2_TX_METHOD] ?? data.req);
      return !req || data.code != 0 || req.code != 0;
    };
    // 和 LX 一样最多试 6 次；但 2001 是限流，原地重试只会更糟，直接报出来
    const data = await lx2_retryResponse(
      () =>
        lx2_searchJson(`https://u.y.qq.com/cgi-bin/musics.fcg?sign=${lx2_txSign(JSON.stringify(body))}`, {
          method: 'POST',
          headers: { 'User-Agent': 'QQMusic 14090508(android 12)' },
          body,
          deadline,
        }),
      data => isBad(data) && !limited(data),
      6,
    );
    if (isBad(data)) {
      const req = data && (data[LX2_TX_METHOD] ?? data.req);
      throw new Error(limited(data) ? 'QQ 音乐搜索被限流（code 2001），请稍后再试' : `QQ 音乐搜索失败（code ${req && req.code !== undefined ? req.code : data && data.code}）`);
    }
    const req = data[LX2_TX_METHOD] ?? data.req;
    const list = (req.data && req.data.body && req.data.body.song && req.data.body.song.list) || [];
    return list.map(lx2_txTrack).filter(Boolean);
  },

  /** 酷狗：song_search_v2（免签名）。与 LX 一致把 Grp 里的同歌不同版本也展开。 */
  async kg(keyword, page, limit) {
    const deadline = Date.now() + LX2_SEARCH_BUDGET;
    const data = await lx2_retryResponse(
      () =>
        lx2_searchJson(
          `https://songsearch.kugou.com/song_search_v2?keyword=${encodeURIComponent(keyword)}&page=${page}&pagesize=${limit}&userid=0&clientver=&platform=WebFilter&filter=2&iscorrection=1&privilege_filter=0&area_code=1`,
          { deadline },
        ),
      result => !result || result.error_code !== 0,
    );
    if (!data || data.error_code !== 0 || !data.data) throw new Error((data && (data.error_msg || data.error_code)) || '接口返回异常');
    const track = raw => {
      const { types, _types } = lx2_buildTypes([
        ['128k', raw.FileSize, raw.FileHash],
        ['320k', raw.HQFileSize, raw.HQFileHash],
        ['flac', raw.SQFileSize, raw.SQFileHash],
        ['flac24bit', raw.ResFileSize, raw.ResFileHash],
      ]);
      return {
        singer: lx2_singerLine(raw.Singers),
        name: lx2_decodeName(`${raw.OriSongName || raw.SongName || ''}${raw.Suffix ? ` ${raw.Suffix}` : ''}`),
        albumName: lx2_decodeName(raw.AlbumName),
        albumId: String(raw.AlbumID ?? ''),
        songmid: String(raw.Audioid ?? ''),
        // 手机端不带这个字段，桌面端的酷狗搜索结果带（MixSongID）；多给一个无害，有些脚本会用到
        albumAudioId: String(raw.MixSongID ?? ''),
        source: 'kg',
        interval: lx2_formatPlayTime(raw.Duration),
        _interval: Number(raw.Duration) || 0,
        img: String(raw.Image || '').replace('{size}', '240').replace(/^http:\/\//i, 'https://'),
        hash: raw.FileHash || '',
        types,
        _types,
      };
    };
    const list = [];
    const ids = new Set();
    for (const item of (Array.isArray(data.data.lists) ? data.data.lists : []).filter(Boolean)) {
      for (const raw of [item, ...(Array.isArray(item.Grp) ? item.Grp : [])]) {
        const key = `${raw.Audioid}${raw.FileHash}`;
        if (ids.has(key)) continue;
        ids.add(key);
        list.push(track(raw));
      }
    }
    return list;
  },

  /** 酷我：r.s（免签名，LX 走 http，这里 https）。 */
  async kw(keyword, page, limit) {
    const deadline = Date.now() + LX2_SEARCH_BUDGET;
    const isBad = data => !data || (data.TOTAL !== '0' && data.SHOW === '0');
    const data = await lx2_retryResponse(async () => {
      const response = await lx2_searchHttp(
        `https://search.kuwo.cn/r.s?client=kt&all=${encodeURIComponent(keyword)}&pn=${page - 1}&rn=${limit}&uid=794762570&ver=kwplayer_ar_9.2.2.1&vipver=1&show_copyright_off=1&newver=1&ft=music&cluster=0&strategy=2012&encoding=utf8&rformat=json&vermerge=1&mobi=1&issubtitle=1`,
        { deadline },
      );
      try {
        return JSON.parse(response.text());
      } catch {
        return lx2_parseJsLiteral(response.text());
      }
    }, isBad);
    if (isBad(data)) throw new Error('搜索失败');
    const list = [];
    for (const info of (Array.isArray(data.abslist) ? data.abslist : []).filter(Boolean)) {
      // N_MINFO 形如 level:p,bitrate:320,format:mp3,size:10.3Mb;…，按码率认音质
      const types = [];
      const _types = {};
      for (const entry of String(info.N_MINFO || '').split(';')) {
        const match = /level:(\w+),bitrate:(\d+),format:(\w+),size:([\w.]+)/.exec(entry);
        const type = match && { 4000: 'flac24bit', 2000: 'flac', 320: '320k', 128: '128k' }[match[2]];
        if (!type) continue;
        types.push({ type, size: match[4] });
        _types[type] = { size: match[4].toLocaleUpperCase() };
      }
      types.reverse();
      const picture = String(info.web_albumpic_short || '');
      list.push({
        name: lx2_decodeName(info.SONGNAME),
        singer: lx2_decodeName(info.ARTIST || '').replace(/&/g, '、'),
        source: 'kw',
        songmid: String(info.MUSICRID || '').replace('MUSIC_', ''),
        albumId: lx2_decodeName(info.ALBUMID || ''),
        interval: lx2_formatPlayTime(parseInt(info.DURATION, 10)),
        albumName: info.ALBUM ? lx2_decodeName(info.ALBUM) : '',
        img: picture ? `https://img1.kwconnect.kugou.com/head/${picture}` : '',
        types,
        _types,
      });
    }
    return list;
  },

  /** 咪咕：jadeite searchAll，签名放请求头。 */
  async mg(keyword, page, limit) {
    const { timestamp, sign } = lx2_mgSignature(keyword);
    const data = await lx2_searchJson(
      `https://jadeite.migu.cn/music_search/v3/search/searchAll?isCorrect=0&isCopyright=1&searchSwitch=${encodeURIComponent('{"song":1,"album":0,"singer":0,"tagSong":1,"mvSong":0,"bestShow":1,"songlist":0,"lyricSong":0}')}&pageSize=${limit}&text=${encodeURIComponent(keyword)}&pageNo=${page}&sort=0&sid=USS`,
      {
        headers: {
          uiVersion: 'A_music_3.6.1',
          deviceId: LX2_MG_DEVICE_ID,
          timestamp,
          sign,
          channel: '0146921',
          'User-Agent': 'Mozilla/5.0 (Linux; U; Android 11.0.0; zh-cn; MI 11 Build/OPR1.170623.032) AppleWebKit/534.30 (KHTML, like Gecko) Version/4.0 Mobile Safari/534.30',
        },
        deadline: Date.now() + LX2_SEARCH_BUDGET,
      },
    );
    if (!data || data.code !== '000000') throw new Error((data && (data.info || data.code)) || '搜索失败');
    const songResultData = data.songResultData || {};
    return lx2_mgTracks(songResultData.resultList || []);
  },
};
