// ---------------------------------------------------------------------------
// 榜单浏览：照搬 LX 手机端 musicSdk/*/leaderboard.js 的榜单清单、接口、签名与解析。
//
// LX 的「浏览」页在客户端里，自定义音源脚本本身只负责解析播放地址；Lekis 则要求插件
// 自己给出目录。这里把 LX 客户端的五个平台榜单搬到垫片里，让「浏览音源」能看到
// 热歌榜 / 飙升榜 / TOP500 等榜单，并且每首歌都能直接交给脚本的 musicUrl 解析。
//
// 来源：lx-music-mobile v1.9.4，src/utils/musicSdk/{wy,tx,kg,kw,mg}/
//   leaderboard.js、wy/musicDetail.js、mg/musicInfo.js、kw/util.js、wy/utils/crypto.js
// 与 LX 仅有的差别：LX 的酷狗榜单走明文 http，这里直接写 https（Lekis 只放行 HTTPS）。
// ---------------------------------------------------------------------------

const LX2_LEADERBOARD_LIMIT = 100;
const LX2_LEADERBOARD_BUDGET = 30000;

// 每个平台的榜单清单（与 LX 手机端 leaderboard.js 的 list / boardList 一致）
const LX2_BOARDS = {
  wy: [
    ['19723756', '飙升榜'], ['3778678', '热歌榜'], ['3779629', '新歌榜'], ['2884035', '原创榜'],
    ['71384707', '古典榜'], ['2250011882', '抖音榜'], ['745956260', '韩语榜'], ['1978921795', '电音榜'],
    ['2006508653', '电竞榜'], ['21845217', 'KTV唛榜'], ['991319590', '说唱榜'], ['71385702', 'ACG榜'],
    ['10520166', '国电榜'], ['180106', 'UK排行榜周榜'], ['60198', '美国Billboard榜'], ['3812895', 'Beatport全球电子舞曲榜'],
    ['60131', '日本Oricon榜'], ['2809513713', '欧美热歌榜'], ['2809577409', '欧美新歌榜'], ['27135204', '法国 NRJ Vos Hits 周榜'],
    ['3001835560', 'ACG动画榜'], ['3001795926', 'ACG游戏榜'], ['3001890046', 'ACG VOCALOID榜'], ['3112516681', '中国新乡村音乐排行榜'],
    ['5059644681', '日语榜'], ['5059633707', '摇滚榜'], ['5059642708', '国风榜'], ['5338990334', '潜力爆款榜'],
    ['5059661515', '民谣榜'], ['6688069460', '听歌识曲榜'], ['6723173524', '网络热歌榜'], ['6732051320', '俄语榜'],
    ['6732014811', '越南语榜'], ['6886768100', '中文DJ榜'], ['6939992364', '俄罗斯top hit流行音乐榜'], ['7325478166', '编辑推荐榜'],
  ],
  tx: [
    ['4', '流行指数榜'], ['26', '热歌榜'], ['27', '新歌榜'], ['62', '飙升榜'], ['58', '说唱榜'],
    ['57', '喜力电音榜'], ['28', '网络歌曲榜'], ['5', '内地榜'], ['3', '欧美榜'], ['59', '中国香港地区榜'],
    ['16', '韩国榜'], ['60', '抖快榜'], ['29', '影视金曲榜'], ['17', '日本榜'], ['52', '腾讯音乐人原创榜'],
    ['36', 'K歌金曲榜'], ['61', '中国台湾地区榜'], ['63', 'DJ舞曲榜'], ['64', '综艺新歌榜'], ['65', '国风热歌榜'],
    ['67', '听歌识曲榜'], ['72', '动漫音乐榜'], ['73', '游戏音乐榜'], ['131', '校园音乐人排行榜'],
  ],
  kg: [
    ['8888', 'TOP500'], ['6666', '飙升榜'], ['52144', '抖音热歌榜'], ['52767', '快手热歌榜'],
    ['24971', 'DJ热歌榜'], ['44412', '说唱先锋榜'], ['31308', '内地榜'], ['33160', '电音榜'],
    ['31313', '中国香港地区榜'], ['51341', '民谣榜'], ['54848', '中国台湾地区榜'], ['31310', '欧美榜'], ['33162', 'ACG新歌榜'],
    ['31311', '韩国榜'], ['31312', '日本榜'], ['49225', '80后热歌榜'], ['49223', '90后热歌榜'], ['49224', '00后热歌榜'],
    ['33165', '粤语金曲榜'], ['33166', '欧美金曲榜'], ['33163', '影视金曲榜'], ['51340', '伤感榜'], ['35811', '会员专享榜'],
    ['37361', '雷达榜'], ['46910', '综艺新歌榜'], ['30972', '酷狗音乐人原创榜'], ['60170', '闽南语榜'],
    ['65234', '儿歌榜'], ['4681', '美国BillBoard榜'], ['25028', 'Beatport电子舞曲榜'], ['4680', '英国单曲榜'], ['38623', '韩国Melon音乐榜'],
  ],
  kw: [
    ['93', '飙升榜'], ['17', '新歌榜'], ['16', '热歌榜'], ['158', '抖音热歌榜'], ['292', '铃声榜'],
    ['284', '热评榜'], ['290', 'ACG新歌榜'], ['286', 'KKBOX榜'], ['279', '冬日暖心榜'], ['281', '巴士随身听榜'],
    ['255', 'KTV点唱榜'], ['280', '家务进行曲榜'], ['282', '熬夜修仙榜'], ['283', '枕边轻音乐榜'], ['278', '古风音乐榜'],
    ['264', 'Vlog音乐榜'], ['242', '电音榜'], ['187', '流行趋势榜'], ['204', '现场音乐榜'], ['186', 'ACG神曲榜'],
    ['185', '最强翻唱榜'], ['26', '经典怀旧榜'], ['104', '华语榜'], ['182', '粤语榜'], ['22', '欧美榜'],
    ['184', '韩语榜'], ['183', '日语榜'], ['145', '会员畅听榜'], ['153', '网红新歌榜'], ['64', '影视金曲榜'],
    ['176', 'DJ嗨歌榜'], ['106', '真声音'], ['12', 'Billboard榜'], ['49', 'iTunes音乐榜'], ['180', 'beatport电音榜'],
    ['13', '英国UK榜'], ['164', '百大DJ榜'], ['246', 'YouTube音乐排行榜'], ['265', '韩国Genie榜'], ['14', '韩国M-net榜'],
    ['8', '中国香港电台榜'], ['15', '日本公信榜'], ['151', '腾讯音乐人原创榜'],
  ],
  mg: [
    ['27553319', '新歌榜'], ['27186466', '热歌榜'], ['27553408', '原创榜'], ['75959118', '音乐风向榜'], ['76557036', '彩铃分贝榜'],
    ['76557745', '会员臻爱榜'], ['23189800', '港台榜'], ['23189399', '内地榜'], ['83176390', '国风金曲榜'],
  ],
};

// 「热播榜单」快捷入口：每个平台挑一首当其代表的榜单
const LX2_HOT_BOARDS = {
  wy: '3778678', tx: '26', kg: '8888', kw: '16', mg: '27186466',
};

/** 榜单接口请求：复用内置搜索的 UA / 超时 / deadline 约定。 */
async function lx2_boardHttp(url, { method = 'GET', headers = {}, body, form, deadline = Date.now() + LX2_LEADERBOARD_BUDGET } = {}) {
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
  if (remaining <= 0) throw new Error('榜单请求超时');
  const response = await lx2_http({ url, method, headers: merged, body: payload, timeoutMs: Math.min(LX2_SEARCH_TIMEOUT, remaining) });
  if (response.status >= 400) throw new Error(`HTTP ${response.status}`);
  return response;
}

async function lx2_boardJson(url, options) {
  return JSON.parse((await lx2_boardHttp(url, options)).text());
}

function lx2_boardCut(list, page, pageSize) {
  const start = (page - 1) * pageSize;
  return list.slice(start, start + pageSize);
}

// ---- 网易云：weapi /weapi/v3/playlist/detail + /weapi/v3/song/detail --------

const LX2_WY_WEAPI_IV = lx2_utf8Encode('0102030405060708');
const LX2_WY_WEAPI_KEY = lx2_utf8Encode('0CoJUm6Qyw8W8jud');
const LX2_WY_WEAPI_PUBKEY = '-----BEGIN PUBLIC KEY-----\nMIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDgtQn2JZ34ZC28NWYpAUd98iZ37BUrX/aKzmFbt7clFSs6sXqHauqKWqdtLkF2KexO40H1YTX8z2lSgBBOAxLsvaklV8k4cBFK9snQXE9/DDaFt6Rr7iVZMldczhC0JNgTz+SHXT6CBHuX3e9SdB1Ua44oncaTWz7OBGLbCiK45wIDAQAB\n-----END PUBLIC KEY-----';

/** LX wy/utils/crypto.js weapi：两层 AES-CBC + RSA/ECB/NoPadding 的 encSecKey。 */
function lx2_wyWeapi(object) {
  const text = lx2_utf8Encode(JSON.stringify(object));
  const secretKey = lx2_utf8Encode(host.crypto.randomHex(8)); // 16 位十六进制字符，与 LX 的 16 字符串等长
  const first = lx2_aesEncrypt('cbc', LX2_WY_WEAPI_KEY, LX2_WY_WEAPI_IV, text);
  const params = lx2_base64Encode(lx2_aesEncrypt('cbc', secretKey, LX2_WY_WEAPI_IV, lx2_utf8Encode(lx2_base64Encode(first))), false, true);
  const reversed = new Uint8Array(secretKey);
  for (let i = 0, j = reversed.length - 1; i < j; i++, j--) {
    const tmp = reversed[i];
    reversed[i] = reversed[j];
    reversed[j] = tmp;
  }
  const encSecKey = lx2_hexEncode(lx2_rsaEncryptRaw(reversed, LX2_WY_WEAPI_PUBKEY), true);
  return { params, encSecKey };
}

/** 与 LX wy/musicDetail.js filterList 一致：按 privileges 决定音质档位。 */
function lx2_wyDetailTracks(songs, privileges) {
  const list = [];
  for (const item of Array.isArray(songs) ? songs : []) {
    let privilege = privileges && privileges.find(p => p && p.id === item.id);
    if (!privilege) continue;
    const types = [];
    const _types = {};
    let size;
    if (privilege.maxBrLevel === 'hires') {
      size = item.hr ? lx2_sizeFormate(item.hr.size) : null;
      types.push({ type: 'flac24bit', size });
      _types.flac24bit = { size };
    }
    switch (privilege.maxbr) {
      case 999000:
        size = item.sq ? lx2_sizeFormate(item.sq.size) : null;
        types.push({ type: 'flac', size });
        _types.flac = { size };
      // eslint-disable-next-line no-fallthrough
      case 320000:
        size = item.h ? lx2_sizeFormate(item.h.size) : null;
        types.push({ type: '320k', size });
        _types['320k'] = { size };
      // eslint-disable-next-line no-fallthrough
      case 192000:
      case 128000:
        size = item.l ? lx2_sizeFormate(item.l.size) : null;
        types.push({ type: '128k', size });
        _types['128k'] = { size };
    }
    types.reverse();
    const album = item.al || {};
    list.push({
      singer: item.pc ? (item.pc.ar ?? '') : lx2_singerLine(item.ar),
      name: item.pc ? (item.pc.sn ?? '') : (item.name ?? ''),
      albumName: item.pc ? (item.pc.alb ?? '') : (album.name ?? ''),
      albumId: album.id ?? '',
      source: 'wy',
      interval: lx2_formatPlayTime(item.dt / 1000),
      songmid: item.id ?? '',
      img: album.picUrl ?? '',
      types,
      _types,
    });
  }
  return list;
}

async function lx2_boardWy(bangid, page, pageSize) {
  const deadline = Date.now() + LX2_LEADERBOARD_BUDGET;
  const detail = await lx2_boardJson('https://music.163.com/weapi/v3/playlist/detail', {
    method: 'POST', headers: LX2_WY_HEADERS, form: lx2_wyWeapi({ id: Number(bangid), n: 100000, p: 1 }), deadline,
  });
  if (detail.code !== 200 || !detail.playlist || !Array.isArray(detail.playlist.trackIds)) throw new Error('网易云榜单详情获取失败');
  const ids = detail.playlist.trackIds.map(item => item.id);
  const songs = await lx2_boardJson('https://music.163.com/weapi/v3/song/detail', {
    method: 'POST',
    headers: LX2_WY_HEADERS,
    form: lx2_wyWeapi({ c: '[' + ids.map(id => `{"id":${id}}`).join(',') + ']', ids: '[' + ids.join(',') + ']' }),
    deadline,
  });
  if (songs.code !== 200) throw new Error('网易云歌曲详情获取失败');
  const all = lx2_wyDetailTracks(songs.songs || [], songs.privileges || []);
  return { list: lx2_boardCut(all, page, pageSize), total: all.length, hasMore: page * pageSize < all.length };
}

// ---- QQ 音乐：musicu.fcg GetDetail + 期数 HTML -------------------------------

const LX2_TX_PERIOD_URL = 'https://c.y.qq.com/node/pc/wk_v15/top.html';
const lx2_txPeriods = {};

async function lx2_boardTxPeriod(bangid, deadline) {
  if (lx2_txPeriods[bangid]) return lx2_txPeriods[bangid];
  const html = (await lx2_boardHttp(LX2_TX_PERIOD_URL, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MSIE 9.0; Windows NT 6.1; WOW64; Trident/5.0)' },
    deadline,
  })).text();
  const blocks = html.match(/<i class="play_cover__btn c_tx_link js_icon_play" data-listkey=".+?" data-listname=".+?" data-tid=".+?" data-date=".+?" .+?<\/i>/g) || [];
  for (const block of blocks) {
    const info = /data-listname="(.+?)" data-tid=".*?\/(.+?)" data-date="(.+?)" .+?<\/i>/.exec(block);
    if (info) lx2_txPeriods[info[2]] = { name: info[1], bangid: info[2], period: info[3] };
  }
  return lx2_txPeriods[bangid] && lx2_txPeriods[bangid].period;
}

/** 与 LX tx/leaderboard.js filterData 一致。 */
function lx2_txBoardTracks(rawList) {
  const list = [];
  for (const item of Array.isArray(rawList) ? rawList : []) {
    if (!item.file || !item.file.media_mid) continue;
    const album = item.album || {};
    const albumId = album.mid || '';
    const { types, _types } = lx2_buildTypes([
      ['128k', item.file.size_128mp3],
      ['320k', item.file.size_320mp3],
      ['flac', item.file.size_flac],
      ['flac24bit', item.file.size_hires],
    ]);
    list.push({
      singer: lx2_singerLine(item.singer),
      name: item.title || '',
      albumName: album.name || '',
      albumId,
      source: 'tx',
      interval: item.interval ? lx2_formatPlayTime(item.interval) : null,
      songId: item.id ?? '',
      albumMid: albumId,
      strMediaMid: item.file.media_mid,
      songmid: item.mid || '',
      img: albumId === '' || albumId === '空'
        ? Array.isArray(item.singer) && item.singer.length
          ? `https://y.gtimg.cn/music/photo_new/T001R500x500M000${item.singer[0].mid}.jpg`
          : ''
        : `https://y.gtimg.cn/music/photo_new/T002R500x500M000${albumId}.jpg`,
      types,
      _types,
    });
  }
  return list;
}

async function lx2_boardTx(bangid, page, pageSize) {
  const deadline = Date.now() + LX2_LEADERBOARD_BUDGET;
  const send = period =>
    lx2_boardJson('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MSIE 9.0; Windows NT 6.1; WOW64; Trident/5.0)' },
      body: {
        toplist: {
          module: 'musicToplist.ToplistInfoServer',
          method: 'GetDetail',
          param: { topid: parseInt(bangid, 10), num: Math.min(300, page * pageSize), period },
        },
        comm: { uin: 0, format: 'json', ct: 20, cv: 1859 },
      },
      deadline,
    });
  // period 留空即取最新一期；个别榜单需要指定期数时才回退到 LX 的 top.html 期数表
  let data = await send('');
  if (data && data.toplist && data.toplist.code === 2000) {
    const period = await lx2_boardTxPeriod(bangid, deadline);
    if (period) data = await send(period);
  }
  const topCode = data && data.toplist && data.toplist.code;
  if (topCode === 10006) throw new Error('QQ 音乐榜单被限流（code 10006），请稍后再试');
  const raw = data && data.toplist && data.toplist.data && data.toplist.data.songInfoList;
  if (data.code !== 0 || !Array.isArray(raw)) throw new Error(`QQ 榜单获取失败（code ${data.code}/${topCode}）`);
  const all = lx2_txBoardTracks(raw);
  return { list: lx2_boardCut(all, page, pageSize), total: all.length, hasMore: page * pageSize < all.length };
}

// ---- 酷狗：m.kugou.com/rank/info/ H5 榜单页 ---------------------------------
// LX 手机端走 http://mobilecdnbj.kugou.com/api/v3/rank/song；该域名的 HTTPS 证书是网宿默认证书，
// 与域名不匹配，Lekis 只放行 HTTPS，所以改从酷狗 H5 榜单页取同一份歌曲 JSON（每首歌的
// <em style="display: none;"> 里就是完整 musicInfo，字段与 LX 的 rank/song 接口一致）。

/** 与 LX kg/leaderboard.js filterData 一致。 */
function lx2_kgBoardTracks(rawList) {
  return (Array.isArray(rawList) ? rawList : []).map(item => {
    const { types, _types } = lx2_buildTypes([
      ['128k', item.filesize, item.hash],
      ['320k', item['320filesize'], item['320hash']],
      ['flac', item.sqfilesize, item.sqhash],
      ['flac24bit', item.filesize_high, item.hash_high],
    ]);
    return {
      singer: lx2_singerLine(item.authors, 'author_name'),
      name: lx2_decodeName(item.songname),
      albumName: lx2_decodeName(item.remark),
      albumId: item.album_id,
      songmid: item.audio_id,
      source: 'kg',
      interval: lx2_formatPlayTime(item.duration),
      img: String(item.album_sizable_cover || '').replace('{size}', '240').replace(/^http:\/\//i, 'https://'),
      hash: item.hash,
      types,
      _types,
    };
  });
}

async function lx2_boardKg(bangid, page, pageSize) {
  const html = (await lx2_boardHttp(`https://m.kugou.com/rank/info/?rankid=${encodeURIComponent(bangid)}&page=${page}`)).text();
  const matches = html.match(/<em[^>]*style="display:\s*none;"[^>]*>(\{[\s\S]*?\})<\/em>/g) || [];
  const rawList = [];
  for (const item of matches) {
    try {
      rawList.push(JSON.parse(item.slice(item.indexOf('>') + 1, item.lastIndexOf('</em>'))));
    } catch {
      // 单个条目解析失败就跳过，不影响榜单其余歌曲
    }
  }
  if (!rawList.length) throw new Error(`酷狗榜单 ${bangid} 没有返回曲目（可能已下线）`);
  const list = lx2_kgBoardTracks(rawList);
  const totalPage = parseInt(/totalPage:\s*"(\d+)"/.exec(html)?.[1] || '0', 10);
  const total = totalPage ? totalPage * 30 : 30;
  return { list: lx2_boardCut(list, 1, pageSize), total, hasMore: totalPage > page };
}

// ---- 酷我：wbd.kuwo.cn/api/bd/bang/bang_info（AES-128-ECB 参数与响应）--------

const LX2_KW_WBD_KEY = lx2_base64Decode('cFcnPcf6Kb85RC1y3V6M5A==');
const LX2_KW_WBD_APPID = 'y67sprxhhpws';

/** 对应 LX kw/util.js wbdCrypto.buildParam / decodeData。 */
function lx2_kwWbdParam(requestBody) {
  const data = lx2_utf8Encode(JSON.stringify(requestBody));
  const encoded = lx2_base64Encode(lx2_aesEncrypt('ecb', LX2_KW_WBD_KEY, null, data), false, true);
  const time = Date.now().toString();
  const sign = host.crypto.md5(`${LX2_KW_WBD_APPID}${encoded}${time}`).toUpperCase();
  return `data=${encodeURIComponent(encoded)}&time=${time}&appId=${LX2_KW_WBD_APPID}&sign=${sign}`;
}

function lx2_kwWbdDecode(body) {
  const decoded = lx2_base64Decode(decodeURIComponent(String(body)));
  return JSON.parse(lx2_utf8Decode(lx2_aesDecrypt('ecb', LX2_KW_WBD_KEY, null, decoded)));
}

/** 与 LX kw/leaderboard.js filterData 一致。 */
function lx2_kwBoardTracks(rawList) {
  return (Array.isArray(rawList) ? rawList : []).map(item => {
    const types = [];
    const _types = {};
    const qualitys = new Set();
    for (const entry of String(item.n_minfo || item.N_MINFO || '').split(';')) {
      const info = /level:(\w+),bitrate:(\d+),format:(\w+),size:([\w.]+)/.exec(entry);
      if (!info) continue;
      const quality = info[2];
      if (qualitys.has(quality)) continue;
      qualitys.add(quality);
      const size = info[4].toLocaleUpperCase();
      const type = { 4000: 'flac24bit', 2000: 'flac', 320: '320k', 128: '128k' }[quality];
      if (!type) continue;
      types.push({ type, size });
      _types[type] = { size };
    }
    return {
      singer: lx2_decodeName(item.artist || '').replace(/&/g, '、'),
      name: lx2_decodeName(item.name),
      albumName: lx2_decodeName(item.album),
      albumId: item.albumId,
      songmid: item.id,
      source: 'kw',
      interval: lx2_formatPlayTime(parseInt(item.duration, 10)),
      img: item.pic || item.albumpic,
      types,
      _types,
    };
  });
}

async function lx2_boardKw(bangid, page, pageSize) {
  const requestBody = {
    uid: '', devId: '', sFrom: 'kuwo_sdk', user_type: 'AP',
    carSource: 'kwplayercar_ar_6.0.1.0_apk_keluze.apk',
    id: Number(bangid), pn: page - 1, rn: pageSize,
  };
  const url = `https://wbd.kuwo.cn/api/bd/bang/bang_info?${lx2_kwWbdParam(requestBody)}`;
  const response = await lx2_boardHttp(url);
  const raw = lx2_kwWbdDecode(response.text());
  if (!raw || raw.code != 200 || !raw.data || !Array.isArray(raw.data.musiclist)) throw new Error('酷我榜单获取失败');
  const list = lx2_kwBoardTracks(raw.data.musiclist);
  const total = parseInt(raw.data.total, 10) || list.length;
  return { list, total, hasMore: page * pageSize < total && list.length > 0 };
}

// ---- 咪咕：app.c.nf.migu.cn/MIGUM2.0/v1.0/content/querycontentbyId.do --------

/** 与 LX mg/musicInfo.js filterMusicInfoList 一致。 */
function lx2_mgBoardTracks(rawList) {
  const ids = new Set();
  const list = [];
  for (const item of Array.isArray(rawList) ? rawList : []) {
    if (!item.songId || ids.has(item.songId)) continue;
    ids.add(item.songId);
    const types = [];
    const _types = {};
    for (const type of Array.isArray(item.newRateFormats) ? item.newRateFormats : []) {
      const map = { PQ: '128k', HQ: '320k', SQ: 'flac', ZQ: 'flac24bit' };
      const quality = map[type.formatType];
      if (!quality) continue;
      const size = lx2_sizeFormate(type.size ?? type.androidSize);
      types.push({ type: quality, size });
      _types[quality] = { size };
    }
    const intervalMatch = /(\d\d:\d\d)$/.exec(String(item.length || ''));
    list.push({
      singer: lx2_singerLine(item.artists),
      name: item.songName,
      albumName: item.album,
      albumId: item.albumId,
      songmid: item.songId,
      copyrightId: item.copyrightId,
      source: 'mg',
      interval: intervalMatch ? intervalMatch[1] : null,
      img: item.albumImgs && item.albumImgs.length ? item.albumImgs[0].img : null,
      lrcUrl: item.lrcUrl,
      mrcUrl: item.mrcUrl,
      trcUrl: item.trcUrl,
      types,
      _types,
    });
  }
  return list;
}

async function lx2_boardMg(bangid, page, pageSize) {
  const url = `https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/querycontentbyId.do?columnId=${encodeURIComponent(bangid)}&needAll=0`;
  const data = await lx2_boardJson(url, {
    headers: {
      Referer: 'https://app.c.nf.migu.cn/',
      'User-Agent': 'Mozilla/5.0 (Linux; Android 5.1.1; Nexus 6 Build/LYZ28E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/59.0.3071.115 Mobile Safari/537.36',
      channel: '0146921',
    },
  });
  if (!data || data.code !== '000000' || !data.columnInfo || !Array.isArray(data.columnInfo.contents)) throw new Error('咪咕榜单获取失败');
  const all = lx2_mgBoardTracks(data.columnInfo.contents.map(item => item.objectInfo));
  return { list: lx2_boardCut(all, page, pageSize), total: all.length, hasMore: page * pageSize < all.length };
}

const LX2_BOARD_FETCHERS = { wy: lx2_boardWy, tx: lx2_boardTx, kg: lx2_boardKg, kw: lx2_boardKw, mg: lx2_boardMg };

/** 拉取某平台某榜单的一页曲目（LX 风格的 musicInfo 数组）。 */
async function lx2_fetchBoard(source, bangid, page, pageSize) {
  const fetcher = LX2_BOARD_FETCHERS[source];
  if (!fetcher) throw new Error(`不支持的平台：${source}`);
  const result = await fetcher(bangid, Math.max(1, page), pageSize);
  return {
    list: (result.list || []).filter(item => item && item.songmid !== undefined && item.songmid !== null && String(item.songmid) !== ''),
    total: result.total,
    hasMore: !!result.hasMore,
  };
}
