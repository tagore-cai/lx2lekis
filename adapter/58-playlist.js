// ---------------------------------------------------------------------------
// 歌单广场 / 歌单详情：照搬 LX 手机端 musicSdk/*/songList.js 的五个平台歌单接口。
//
// 与榜单一样，LX 的歌单广场与歌单详情在客户端而不在自定义音源脚本里；这里把五个平台的
// 歌单分类、歌单列表和歌单曲目搬进垫片，让 Lekis 的「浏览音源」能走
// 「歌单广场 → 分类 → 歌单 → 歌曲」。曲目最后都编码成与搜索一致的 lx1.<平台>.<musicInfo>，
// 交给脚本的 musicUrl 解析播放。
//
// 来源：lx-music-mobile v1.9.4，src/utils/musicSdk/{wy,tx,kg,kw,mg}/songList.js
// 与 LX 仅有的差别：LX 里走明文 http 的接口在这里直接写 https（Lekis 只放行 HTTPS）；
// 酷狗的 getSpecial / guess_special_recommend 域名 HTTPS 证书与域名不匹配，改从
// www.kugou.com 的精选集分类页与单页取同一份歌单 / 歌曲数据。
// ---------------------------------------------------------------------------

// 每个平台的歌单分类（tagId 为空表示「推荐」）。标签沿用 LX 手机端 songList.js 的取值。
const LX2_PLAYLIST_CATEGORIES = {
  wy: [
    ['', '全部'], ['华语', '华语'], ['流行', '流行'], ['摇滚', '摇滚'], ['民谣', '民谣'],
    ['电子', '电子'], ['古风', '古风'], ['ACG', 'ACG'], ['影视原声', '影视原声'], ['经典', '经典'],
    ['伤感', '伤感'], ['治愈', '治愈'], ['夜晚', '夜晚'], ['学习', '学习'], ['驾车', '驾车'],
  ],
  tx: [
    ['', '推荐'], ['64', 'KTV金曲'], ['3056', '网络歌曲'], ['59', '经典老歌'], ['71', '情歌'],
    ['107', '背景音乐'], ['3248', '学习工作'], ['3215', '咖啡馆'], ['74', '伤感'], ['3152', '流行'],
    ['48', '民谣'], ['42', '说唱'],
  ],
  kg: [
    ['', '推荐'], ['5', '推荐专题'], ['6', '最热'], ['7', '最新'], ['3', '热藏'], ['8', '飙升'],
  ],
  kw: [
    ['', '推荐'], ['393-10000', '流行'], ['146-10000', '伤感'], ['1265-10000', '经典'], ['127-10000', '古风'],
    ['376-10000', '开车'], ['1876-10000', '学习'], ['37-10000', '华语'], ['168-10000', 'DJ'], ['2200-10000', '情歌'],
  ],
  mg: [
    ['', '推荐'], ['1000001672', '流行'], ['1000001675', '中国风'], ['1000001795', '伤感'], ['1000001635', '经典老歌'],
    ['1000587689', '清晨'], ['1000587690', '夜晚'], ['1000001681', '爵士'],
  ],
};

const LX2_PLAYLIST_LIMIT = 30;

const lx2_playlistInfo = (source, id, name, author, img, total, desc) => ({
  source, id: String(id), name: lx2_decodeName(name || ''), author: lx2_decodeName(author || ''),
  img: String(img || '').replace(/^http:\/\//i, 'https://'),
  total: total === undefined || total === null ? 0 : Number(total) || 0,
  desc: lx2_decodeName(desc || ''),
});

// ---- 网易云 -----------------------------------------------------------------

async function lx2_playlistWyList(tagId, page, pageSize) {
  const data = await lx2_boardJson('https://music.163.com/weapi/playlist/list', {
    method: 'POST',
    headers: LX2_WY_HEADERS,
    form: lx2_wyWeapi({ cat: tagId || '全部', order: 'hot', limit: pageSize, offset: pageSize * (page - 1), total: true }),
  });
  if (data.code !== 200 || !Array.isArray(data.playlists)) throw new Error('网易云歌单广场获取失败');
  const list = data.playlists.map(item => lx2_playlistInfo('wy', item.id, item.name, item.creator && item.creator.nickname, item.coverImgUrl, item.trackCount, item.description));
  return { list, total: Number(data.total) || list.length, hasMore: page * pageSize < Number(data.total || 0) };
}

async function lx2_playlistWyDetail(id, page, pageSize) {
  const deadline = Date.now() + LX2_LEADERBOARD_BUDGET;
  const detail = await lx2_boardJson('https://music.163.com/weapi/v3/playlist/detail', {
    method: 'POST', headers: LX2_WY_HEADERS, form: lx2_wyWeapi({ id: Number(id), n: 100000, p: 1 }), deadline,
  });
  if (detail.code !== 200 || !detail.playlist || !Array.isArray(detail.playlist.trackIds)) throw new Error('网易云歌单详情获取失败');
  const ids = detail.playlist.trackIds.map(item => item.id);
  const songs = await lx2_boardJson('https://music.163.com/weapi/v3/song/detail', {
    method: 'POST',
    headers: LX2_WY_HEADERS,
    form: lx2_wyWeapi({ c: '[' + ids.map(trackId => `{"id":${trackId}}`).join(',') + ']', ids: '[' + ids.join(',') + ']' }),
    deadline,
  });
  if (songs.code !== 200) throw new Error('网易云歌曲详情获取失败');
  const all = lx2_wyDetailTracks(songs.songs || [], songs.privileges || []);
  return { list: lx2_boardCut(all, page, pageSize), total: all.length, hasMore: page * pageSize < all.length };
}

// ---- QQ 音乐 ----------------------------------------------------------------

const LX2_TX_SQUARE_COMM = { cv: 1602, ct: 20 };
const LX2_TX_SQUARE_URL = 'https://u.y.qq.com/cgi-bin/musicu.fcg?loginUin=0&hostUin=0&format=json&inCharset=utf-8&outCharset=utf-8&notice=0&platform=wk_v15.json&needNewCode=0&data=';

async function lx2_playlistTxList(tagId, page, pageSize) {
  let list;
  let total;
  if (!tagId) {
    const body = {
      comm: LX2_TX_SQUARE_COMM,
      playlist: { module: 'music.playlist.PlaylistSquare', method: 'GetRecommendWhole', param: { IsReqFeed: true, FeedReq: { From: pageSize * (page - 1), Size: pageSize } } },
    };
    const data = await lx2_boardJson(LX2_TX_SQUARE_URL + encodeURIComponent(JSON.stringify(body)));
    const feed = data && data.playlist && data.playlist.data && data.playlist.data.FeedRsp;
    if (data.code !== 0 || !feed || !Array.isArray(feed.List)) throw new Error('QQ 歌单推荐获取失败');
    list = feed.List.map(({ Playlist }) => {
      const basic = (Playlist || {}).basic || {};
      return lx2_playlistInfo('tx', basic.tid, basic.title, basic.creator && basic.creator.nick,
        (basic.cover && (basic.cover.medium_url || basic.cover.default_url)) || '', basic.song_cnt, basic.desc);
    });
    total = Number(feed.FromLimit) || list.length;
  } else {
    const body = {
      comm: LX2_TX_SQUARE_COMM,
      playlist: { module: 'playlist.PlayListCategoryServer', method: 'get_category_content',
        param: { titleid: Number(tagId), caller: '0', category_id: Number(tagId), size: pageSize, page: page - 1, use_page: 1 } },
    };
    const data = await lx2_boardJson(LX2_TX_SQUARE_URL + encodeURIComponent(JSON.stringify(body)));
    const content = data && data.playlist && data.playlist.data && data.playlist.data.content;
    if (data.code !== 0 || !content || !Array.isArray(content.v_item)) throw new Error('QQ 歌单分类获取失败');
    list = content.v_item.map(({ basic }) => lx2_playlistInfo('tx', basic.tid, basic.title, basic.creator && basic.creator.nick,
      (basic.cover && (basic.cover.medium_url || basic.cover.default_url)) || '', undefined, basic.desc));
    total = Number(content.total_cnt) || list.length;
  }
  return { list, total, hasMore: page * pageSize < total && list.length > 0 };
}

async function lx2_playlistTxDetail(id) {
  const body = {
    comm: { cv: 4747474, ct: 24, format: 'json', inCharset: 'utf-8', outCharset: 'utf-8', platform: 'yqq.json', needNewCode: 1, uin: 0 },
    req_1: {
      module: 'music.srfDissInfo.aiDissInfo',
      method: 'uniform_get_Dissinfo',
      param: { disstid: parseInt(id, 10), userinfo: 1, tag: 1, orderlist: 1, song_begin: 0, song_num: 100000, onlysonglist: 0, enc_host_uin: '' },
    },
  };
  const data = await lx2_boardJson('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    headers: { Origin: 'https://y.qq.com', Referer: `https://y.qq.com/n/yqq/playsquare/${id}.html` },
    body,
  });
  const req = data && data.req_1;
  if (data.code !== 0 || !req || req.code !== 0 || !req.data || !Array.isArray(req.data.songlist)) throw new Error('QQ 歌单详情获取失败');
  const list = lx2_txBoardTracks(req.data.songlist);
  return { list, total: Number(req.data.total_song_num) || list.length, hasMore: false };
}

// ---- 酷狗：PC 精选集页 ------------------------------------------------------

/** 解析 <li class="s_123">…</li> 里的歌单卡片，字段与 LX 的 getSpecial 一致。 */
function lx2_kgPlaylistCards(html) {
  const blocks = html.match(/<li class="s_\d+">[\s\S]*?<\/li>/g) || [];
  return blocks.map(block => {
    const id = /data-id="(\d+)"/.exec(block)?.[1];
    const name = /title="([^"]+)"/.exec(block)?.[1] || /alt="([^"]+)"/.exec(block)?.[1] || '';
    const author = /data-creat="([^"]*)"/.exec(block)?.[1] || /制作人：([^<]+)</.exec(block)?.[1] || '';
    const img = /_src="([^"]+)"/.exec(block)?.[1] || /data-img="([^"]+)"/.exec(block)?.[1] || '';
    const desc = /<div class="text">([\s\S]*?)<\/div>/.exec(block)?.[1].trim() || '';
    return id ? lx2_playlistInfo('kg', id, name, author, img, undefined, desc) : null;
  }).filter(Boolean);
}

async function lx2_playlistKgList(tagId, page) {
  const url = tagId
    ? `https://www.kugou.com/yy/special/index/1-${encodeURIComponent(tagId)}-0.html`
    : 'https://www.kugou.com/yy/html/special.html';
  const html = (await lx2_boardHttp(url)).text();
  const list = lx2_kgPlaylistCards(html);
  if (!list.length) throw new Error('酷狗歌单广场没有返回歌单');
  return { list: lx2_boardCut(list, page, LX2_PLAYLIST_LIMIT), total: list.length, hasMore: page * LX2_PLAYLIST_LIMIT < list.length };
}

async function lx2_playlistKgDetail(id) {
  const html = (await lx2_boardHttp(`https://www.kugou.com/yy/special/single/${encodeURIComponent(id)}.html`)).text();
  const match = /var data=(\[[\s\S]*?\]),\s*specialData\s*=/.exec(html);
  if (!match) throw new Error('酷狗歌单详情获取失败');
  const rawList = JSON.parse(match[1]);
  // 详情页用 filesize_128 / hash_128 等字段名，这里对齐成榜单页的字段名后复用同一套解析
  const normalized = rawList.map(raw => ({
    ...raw,
    filesize: raw.filesize_128 ?? raw.filesize,
    hash: raw.hash_128 || raw.hash,
    '320filesize': raw.filesize_320,
    '320hash': raw.hash_320,
    sqfilesize: raw.filesize_flac,
    sqhash: raw.hash_flac,
    duration: raw.timelength ?? raw.duration,
    songname: raw.songname || raw.audio_name,
    authors: raw.authors || [{ author_name: raw.singername }],
  }));
  const list = lx2_kgBoardTracks(normalized);
  return { list, total: list.length, hasMore: false };
}

// ---- 酷我 ------------------------------------------------------------------

async function lx2_playlistKwList(tagId, page, pageSize) {
  const url = tagId
    ? `https://wapi.kuwo.cn/api/pc/classify/playlist/getTagPlayList?loginUid=0&loginSid=0&appUid=76039576&pn=${page}&id=${encodeURIComponent(tagId.split('-')[0])}&rn=${pageSize}`
    : `https://wapi.kuwo.cn/api/pc/classify/playlist/getRcmPlayList?loginUid=0&loginSid=0&appUid=76039576&pn=${page}&rn=${pageSize}&order=hot`;
  const data = await lx2_boardJson(url);
  if (data.code !== 200 || !data.data || !Array.isArray(data.data.data)) throw new Error('酷我歌单广场获取失败');
  const list = data.data.data.map(item => lx2_playlistInfo('kw', item.id, item.name, item.uname, item.img, item.total, item.desc));
  const total = Number(data.data.total) || list.length;
  return { list, total, hasMore: page * pageSize < total && list.length > 0 };
}

async function lx2_playlistKwDetail(id, page, pageSize) {
  const url = `https://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=${encodeURIComponent(id)}&pn=${page - 1}&rn=${pageSize}&encode=utf8&keyset=pl2012&identity=kuwo&pcmp4=1&vipver=MUSIC_9.0.5.0_W1&newver=1`;
  const data = await lx2_boardJson(url);
  if (data.result !== 'ok' || !Array.isArray(data.musiclist)) throw new Error('酷我歌单详情获取失败');
  const list = lx2_kwBoardTracks(data.musiclist);
  const total = Number(data.total) || list.length;
  return { list, total, hasMore: page * pageSize < total && page * pageSize < 1000 };
}

// ---- 咪咕 ------------------------------------------------------------------

const LX2_MG_PLAYLIST_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 13_2_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.0.3 Mobile/15E148 Safari/604.1',
  Referer: 'https://m.music.migu.cn/',
};

function lx2_mgPlaylistTracks(rawList) {
  const ids = new Set();
  const list = [];
  for (const item of Array.isArray(rawList) ? rawList : []) {
    if (!item || !item.songId || ids.has(item.songId)) continue;
    ids.add(item.songId);
    const types = [];
    const _types = {};
    for (const format of Array.isArray(item.audioFormats) ? item.audioFormats : []) {
      const map = { PQ: '128k', HQ: '320k', SQ: 'flac', ZQ: 'flac24bit' };
      const type = map[format.formatType];
      if (!type) continue;
      const size = lx2_sizeFormate(format.size ?? format.androidSize ?? format.asize ?? format.isize);
      types.push({ type, size });
      _types[type] = { size };
    }
    list.push({
      singer: lx2_singerLine(item.singerList || item.artists),
      name: item.songName,
      albumName: item.album,
      albumId: item.albumId,
      songmid: item.songId,
      copyrightId: item.copyrightId,
      source: 'mg',
      interval: lx2_formatPlayTime(item.duration),
      img: String(item.img3 || item.img2 || item.img1 || '').replace(/^(?!https?:\/\/)/, 'https://d.musicapp.migu.cn'),
      lrcUrl: item.lrcUrl,
      mrcUrl: item.mrcurl || item.mrcUrl,
      trcUrl: item.trcUrl,
      types,
      _types,
    });
  }
  return list;
}

function lx2_mgSquareItems(data) {
  const out = [];
  const walk = nodes => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (!node) continue;
      if (node.view === 'ZJ-SongList-Item') {
        const id = /[?&]id=(\d+)/.exec(String(node.action || ''))?.[1] || (node.logEvent && node.logEvent.resourceId);
        if (id) out.push(lx2_playlistInfo('mg', id, node.txt, '', node.img, undefined, node.txt2));
      }
      // 分类歌单页：contentItemList[].itemList[] 里的歌单宫格
      const actionUrl = String(node.actionUrl || '');
      if (actionUrl.includes('song-list-info')) {
        const id = /[?&]id=(\d+)/.exec(actionUrl)?.[1];
        if (id) out.push(lx2_playlistInfo('mg', id, node.title || (node.logEvent && node.logEvent.contentName), '', node.imageUrl, undefined, node.track));
      }
      if (Array.isArray(node.contents)) walk(node.contents);
      if (Array.isArray(node.itemList)) walk(node.itemList);
    }
  };
  walk(data && data.data && (data.data.contents || data.data.contentItemList));
  return out;
}

async function lx2_playlistMgList(tagId, page, pageSize) {
  const url = tagId
    ? `https://app.c.nf.migu.cn/pc/v1.0/template/musiclistplaza-listbytag/release?pageNumber=${page}&templateVersion=2&tagId=${encodeURIComponent(tagId)}`
    : `https://app.c.nf.migu.cn/pc/bmw/page-data/playlist-square-recommend/v1.0?templateVersion=2&pageNo=${page}`;
  const data = await lx2_boardJson(url, { headers: LX2_MG_PLAYLIST_HEADERS });
  if (!data || data.code !== '000000') throw new Error('咪咕歌单广场获取失败');
  const all = lx2_mgSquareItems(data);
  if (!all.length) throw new Error('咪咕歌单广场没有返回歌单');
  // 分类页是平铺的 contentItemList，推荐页是嵌套的 contents
  const list = Array.isArray(data.data.contentItemList) ? all : lx2_boardCut(all, page, pageSize);
  return { list, total: all.length, hasMore: !Array.isArray(data.data.contentItemList) && page * pageSize < all.length };
}

async function lx2_playlistMgDetail(id, page, pageSize) {
  const url = `https://app.c.nf.migu.cn/MIGUM3.0/resource/playlist/song/v2.0?pageNo=${page}&pageSize=${pageSize}&playlistId=${encodeURIComponent(id)}`;
  const data = await lx2_boardJson(url, { headers: LX2_MG_PLAYLIST_HEADERS });
  if (!data || data.code !== '000000' || !data.data || !Array.isArray(data.data.songList)) throw new Error('咪咕歌单详情获取失败');
  const list = lx2_mgPlaylistTracks(data.data.songList);
  const total = Number(data.data.totalCount) || list.length;
  return { list, total, hasMore: page * pageSize < total && list.length > 0 };
}

const LX2_PLAYLIST_LIST_FETCHERS = {
  wy: lx2_playlistWyList, tx: lx2_playlistTxList, kg: lx2_playlistKgList,
  kw: lx2_playlistKwList, mg: lx2_playlistMgList,
};
const LX2_PLAYLIST_DETAIL_FETCHERS = {
  wy: lx2_playlistWyDetail, tx: lx2_playlistTxDetail, kg: lx2_playlistKgDetail,
  kw: lx2_playlistKwDetail, mg: lx2_playlistMgDetail,
};

/** 某平台某分类下的一页歌单（LX songList.js filterList 的格式）。 */
async function lx2_fetchPlaylists(source, tagId, page, pageSize = LX2_PLAYLIST_LIMIT) {
  const fetcher = LX2_PLAYLIST_LIST_FETCHERS[source];
  if (!fetcher) throw new Error(`不支持的平台：${source}`);
  const result = await fetcher(tagId, Math.max(1, page), pageSize);
  return { list: (result.list || []).filter(item => item && item.id), total: result.total, hasMore: !!result.hasMore };
}

/** 某歌单的一页曲目（LX 风格的 musicInfo 数组）。 */
async function lx2_fetchPlaylistDetail(source, id, page, pageSize) {
  const fetcher = LX2_PLAYLIST_DETAIL_FETCHERS[source];
  if (!fetcher) throw new Error(`不支持的平台：${source}`);
  const result = await fetcher(id, Math.max(1, page), pageSize);
  const list = (result.list || []).filter(item => item && item.songmid !== undefined && item.songmid !== null && String(item.songmid) !== '');
  const total = result.total || list.length;
  return {
    list: lx2_boardCut(list, 1, pageSize),
    total,
    hasMore: page * pageSize < total,
  };
}
