// 本地 mock 服务器：只监听 127.0.0.1，路由与 probe（Rust 版 mock）保持一致。
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { createServer } from 'node:http';

function wav() {
  const samples = 800;
  const body = Buffer.alloc(44 + samples * 2);
  body.write('RIFF', 0);
  body.writeUInt32LE(36 + samples * 2, 4);
  body.write('WAVEfmt ', 8);
  body.writeUInt32LE(16, 16);
  body.writeUInt16LE(1, 20);
  body.writeUInt16LE(1, 22);
  body.writeUInt32LE(8000, 24);
  body.writeUInt32LE(16000, 28);
  body.writeUInt16LE(2, 32);
  body.writeUInt16LE(16, 34);
  body.write('data', 36);
  body.writeUInt32LE(samples * 2, 40);
  for (let n = 0; n < samples; n++) body.writeInt16LE(Math.round(Math.sin(n * 0.1) * 8000), 44 + n * 2);
  return body;
}

const AUDIO = wav();

// 五个平台的搜索接口：地址、请求方式、参数、签名都照 LX 手机端 musicSdk 的用法来（垫片照着它实现），
// 数据是造的。签名在这里真的校验一遍——eapi 参数解密、QQ 的 zzc 重算、咪咕的 MD5 重算——签名写错了
// 离线测试也能发现。
const EAPI_KEY = Buffer.from('e82ckenh8dichen8');
const MD5_SALT = '6cdc72a439cef99a3418d2a78aa28c73';
const MG_DEVICE = '963B7AA0D21511ED807EE5846EC87D20';

class MockFailure extends Error {}

/** 网易云 eapi：AES-128-ECB（PKCS7）+ MD5 摘要，返回 { path, data }。 */
export function openEapi(params) {
  const decipher = createDecipheriv('aes-128-ecb', EAPI_KEY, null);
  const plain = Buffer.concat([decipher.update(Buffer.from(params, 'hex')), decipher.final()]).toString('utf8');
  const match = /^(.+?)-36cd479b6b5-(.+)-36cd479b6b5-([0-9a-f]{32})$/s.exec(plain);
  if (!match) throw new MockFailure(`eapi 明文格式不对：${plain.slice(0, 80)}`);
  if (createHash('md5').update(`nobody${match[1]}use${match[2]}md5forencrypt`).digest('hex') !== match[3]) throw new MockFailure('eapi 的 MD5 摘要不匹配');
  return { path: match[1], data: JSON.parse(match[2]) };
}

/** QQ 音乐 musics.fcg 的 zzc 签名（LX tx/utils/crypto.js）。 */
function zzc(text) {
  const hash = createHash('sha1').update(text, 'utf8').digest('hex');
  const part1 = [23, 14, 6, 36, 16, 40, 7, 19].map(i => hash[i]).join('');
  const part2 = [16, 1, 32, 12, 19, 27, 8, 5].map(i => hash[i]).join('');
  const part3 = [89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179].map((value, i) => value ^ parseInt(hash.slice(i * 2, i * 2 + 2), 16));
  return `zzc${part1}${Buffer.from(part3).toString('base64').replace(/[\\/+=]/g, '')}${part2}`.toLowerCase();
}

const expectHeader = (headers, name, value) => {
  if (headers[name.toLowerCase()] !== value) throw new MockFailure(`请求头 ${name} 应为 ${value}，实际 ${headers[name.toLowerCase()]}`);
};

const wySong = (id, name, singers, album, albumName, pic, seconds, privilege, sizes) => ({
  id,
  name,
  ar: singers.map((singer, index) => ({ id: index + 1, name: singer })),
  al: { id: album, name: albumName, picUrl: pic },
  dt: seconds * 1000,
  privilege,
  l: sizes[0] ? { size: sizes[0] } : undefined,
  h: sizes[1] ? { size: sizes[1] } : undefined,
  sq: sizes[2] ? { size: sizes[2] } : undefined,
  hr: sizes[3] ? { size: sizes[3] } : undefined,
});
const WY_SONGS = [
  wySong(1110001, null, ['歌手甲', '歌手乙'], 90001, '专辑甲', 'http://p3.music.126.net/x==/1.jpg', 269, { maxbr: 999000, maxBrLevel: 'hires' }, [4317292, 10792943, 31633244, 47185529]),
  wySong(1110002, null, ['歌手丙'], 90002, '专辑丙', 'https://p4.music.126.net/y==/2.jpg', 200, { maxbr: 128000 }, [3000000]),
];
const TX_SONGS = [
  { id: 222001, mid: '00AAAA1111BBBBBB', interval: 269, singer: [{ id: 1, mid: '0025NhlN', name: '歌手甲' }], album: { id: 5, mid: '003CCCC2222DDDDD', name: '专辑甲' }, file: { media_mid: '003ZZZZ1111CCCCCC', size_128mp3: 4317292, size_320mp3: 10792943, size_flac: 55397039, size_hires: 0 } },
  { id: 222002, mid: '00AAAA1111EEEEEE', interval: 180, singer: [{ id: 3, mid: '0025NhlO', name: '歌手丁' }], album: { id: 0, mid: '', name: '' }, file: { media_mid: '003ZZZZ1111DDDDDD', size_128mp3: 3000000, size_320mp3: 0, size_flac: 0, size_hires: 0 } },
];
const KG_SONGS = [
  { Audioid: 333001, MixSongID: '333001', FileHash: 'AAAA1111AAAA1111AAAA1111AAAA1111', FileSize: 4317292, HQFileHash: 'BBBB2222BBBB2222BBBB2222BBBB2222', HQFileSize: 10792943, SQFileHash: 'CCCC3333CCCC3333CCCC3333CCCC3333', SQFileSize: 31633244, ResFileSize: 0 },
  { Audioid: 333002, MixSongID: '333002', FileHash: 'DDDD4444DDDD4444DDDD4444DDDD4444', FileSize: 2000000, HQFileSize: 0, SQFileSize: 0, ResFileSize: 0, Suffix: '(Live)' },
];
const MG_SONGS = [
  { songId: '3790007', copyrightId: '60054701923', albumId: '8592', duration: 269, img1: '/data/oss/1.webp', audioFormats: [{ formatType: 'PQ', asize: 4317311 }, { formatType: 'HQ', isize: 10792962 }, { formatType: 'SQ', asize: 31529675 }, { formatType: 'ZQ24', asize: 0 }] },
  { songId: '1125329711', copyrightId: '60090200000111111', albumId: '', duration: 0, img3: 'https://d.musicapp.migu.cn/2.webp', audioFormats: [{ formatType: 'PQ', asize: 2000000 }] },
];

const PLATFORM_MOCKS = {
  /** POST params=<eapi 密文>。LX 用的 /api/search/song/list/page 对关键词里有「空」的返回 code 400，用来测兜底路径。 */
  wy({ form, headers }) {
    expectHeader(headers, 'origin', 'https://music.163.com');
    if (!headers['user-agent']?.includes('Chrome/60')) throw new MockFailure('网易云 eapi 应带 LX 用的 UA');
    const { path, data } = openEapi(form.params);
    if (path === '/api/search/song/list/page') {
      if (!data.keyword || data.needCorrect !== '1' || data.channel !== 'typing' || data.scene !== 'normal') throw new MockFailure(`song/list/page 参数不对：${JSON.stringify(data)}`);
      if (String(data.keyword).includes('空')) return { code: 400, message: '搜索结果空，请稍后重试', data: null };
      const first = { ...WY_SONGS[0], name: data.keyword };
      return { code: 200, data: { totalCount: 2, resources: [{ baseInfo: { simpleSongData: first } }, { baseInfo: { simpleSongData: { ...WY_SONGS[1], name: `${data.keyword} 2` } } }] } };
    }
    if (path === '/api/cloudsearch/pc') {
      if (data.type !== 1 || typeof data.s !== 'string' || data.offset % data.limit !== 0) throw new MockFailure('cloudsearch 参数不对');
      return { code: 200, result: { songCount: 1, songs: [{ ...WY_SONGS[0], name: `${data.s} (兜底)` }] } };
    }
    throw new MockFailure(`未知的 eapi 路径 ${path}`);
  },
  /** POST JSON，?sign=zzc…。签名是对请求体原文算的，这里重算一遍。 */
  tx({ url, headers, raw }) {
    expectHeader(headers, 'user-agent', 'QQMusic 14090508(android 12)');
    const sign = url.searchParams.get('sign') || '';
    if (sign !== zzc(raw.toString('utf8'))) throw new MockFailure(`sign 不匹配：${sign.slice(0, 20)}…`);
    const body = JSON.parse(raw.toString('utf8'));
    const request = body['music.search.SearchCgiService'];
    if (!request || request.module !== 'music.search.SearchCgiService' || request.method !== 'DoSearchForQQMusicDesktop' || !body.comm || body.comm.ct !== '19') throw new MockFailure('请求体结构不对');
    const { query, page_num: page, num_per_page: limit } = request.param;
    // 关键词带「限流」时回 QQ 的真实限流形状：外层 code 0、内层 code 2001、歌单空
    if (String(query).includes('限流')) return { code: 0, 'music.search.SearchCgiService': { code: 2001, data: { body: { song: { list: [] } } } } };
    const list = TX_SONGS.map(item => ({ ...item, title: `${query}${item.id === TX_SONGS[0].id ? '' : ' 2'}` }));
    return { code: 0, 'music.search.SearchCgiService': { code: 0, data: { body: { song: { list: page > 1 ? [] : list.slice(0, Math.max(1, limit)) } } } } };
  },
  kg({ url }) {
    if (url.searchParams.get('platform') !== 'WebFilter' || url.searchParams.get('filter') !== '2' || url.searchParams.get('area_code') !== '1') throw new MockFailure('酷狗搜索参数与 LX 不一致');
    const keyword = url.searchParams.get('keyword') || '';
    const decorate = item => ({ ...item, OriSongName: `${keyword}${item.Audioid === 333001 ? '' : ' 2'}`, Suffix: item.Suffix || '', Singers: item.Audioid === 333001 ? [{ name: '歌手甲' }, { name: '歌手戊' }] : [{ name: '歌手己' }], AlbumID: item.Audioid === 333001 ? '70001' : '70002', AlbumName: item.Audioid === 333001 ? '专辑甲' : '专辑己', Duration: item.Audioid === 333001 ? 269 : 200, Image: 'http://imge.kugou.com/stdmusic/{size}/a.jpg' });
    const page = Number(url.searchParams.get('page')) || 1;
    return { status: 1, error_code: 0, error_msg: '', data: { pagesize: Number(url.searchParams.get('pagesize')) || 30, page, total: 2, lists: page > 1 ? [] : [decorate(KG_SONGS[0]), { ...decorate(KG_SONGS[1]), Grp: [decorate({ ...KG_SONGS[1], Audioid: 333003, FileHash: 'EEEE5555EEEE5555EEEE5555EEEE5555', Suffix: '(伴奏)' })] }] } };
  },
  /** 酷我的 r.s 虽然写着 rformat=json，仍可能回 JS 对象字面量，这里就按字面量回。 */
  kw({ url }) {
    if (url.searchParams.get('client') !== 'kt' || url.searchParams.get('ft') !== 'music') throw new MockFailure('酷我搜索参数与 LX 不一致');
    const keyword = (url.searchParams.get('all') || '').replace(/'/g, '');
    return {
      type: 'text/plain; charset=utf-8',
      raw: `{'abslist':[{'DC_TARGETID':'444001','SONGNAME':'${keyword}&nbsp;(Live)','ARTIST':'歌手甲&歌手乙','ALBUM':'专辑甲','ALBUMID':'60001','DURATION':'269','MUSICRID':'MUSIC_444001','N_MINFO':'level:bcms,bitrate:22000,format:mgg,size:22.11Mb;level:ff,bitrate:2000,format:flac,size:21.25Mb;level:p,bitrate:320,format:mp3,size:10.3Mb;level:e,bitrate:128,format:mp3,size:4.12Mb','web_albumpic_short':'120/1/2/abc.jpg','bitSwitch':0,'payInfo':{'cannotDownload':'0','cannotOnlinePlay':'0'}}]}`,
    };
  },
  /** 咪咕 jadeite v3：签名在请求头 sign / timestamp / deviceId 里，这里用同样的算法重算。 */
  mg({ url, headers }) {
    const keyword = url.searchParams.get('text') || '';
    const timestamp = headers.timestamp || '';
    const expected = createHash('md5').update(`${keyword}${MD5_SALT}yyapp2d16148780a1dcc7408e06336b98cfd50${headers.deviceid || ''}${timestamp}`).digest('hex');
    if (headers.sign !== expected) throw new MockFailure(`sign 不匹配：${headers.sign} ≠ ${expected}`);
    expectHeader(headers, 'uiVersion', 'A_music_3.6.1');
    expectHeader(headers, 'channel', '0146921');
    if (headers.deviceid !== MG_DEVICE) throw new MockFailure('deviceId 不对');
    if (!headers['user-agent']?.includes('Android 11')) throw new MockFailure('咪咕应带安卓 UA');
    const page = Number(url.searchParams.get('pageNo')) || 1;
    return { code: '000000', songResultData: { totalCount: 2, resultList: page > 1 ? [] : [[{ ...MG_SONGS[0], name: keyword, album: '专辑甲', singerList: [{ id: '112', name: '歌手甲' }], lrcUrl: 'https://d.musicapp.migu.cn/l.lrc', mrcurl: 'https://d.musicapp.migu.cn/m.mrc', trcUrl: '' }], [{ ...MG_SONGS[1], name: `${keyword} 2`, album: '', singerList: [{ id: '113', name: '歌手庚' }] }]] } };
  },
};

// 五个平台的榜单接口：与 LX 手机端 leaderboard.js 同形状、同签名（能离线验证 weapi / wbd 等），
// 数据是造的。run.mjs 用一个 transport 把垫片里写死的榜单域名改写到这些本地路由。
const KW_WBD_KEY = Buffer.from([112, 87, 39, 61, 199, 250, 41, 191, 57, 68, 45, 114, 221, 94, 140, 228]);
const BOARD_MOCKS = {
  wyDetail({ form }) {
    if (!form.params || !/^[A-Za-z0-9+/=]+$/.test(form.params) || !/^[0-9a-fA-F]{256}$/.test(form.encSecKey || '')) throw new MockFailure('网易云 weapi 参数不对');
    return { code: 200, playlist: { id: 3778678, trackIds: WY_SONGS.map(item => ({ id: item.id })) } };
  },
  wySong({ form }) {
    if (!form.params || !/^[0-9a-fA-F]{256}$/.test(form.encSecKey || '')) throw new MockFailure('网易云 weapi 参数不对');
    return { code: 200, songs: WY_SONGS.map(item => ({ ...item, name: item.name || '榜单歌曲' })), privileges: WY_SONGS.map(item => ({ id: item.id, ...item.privilege })) };
  },
  tx({ raw }) {
    const body = JSON.parse(raw.toString('utf8'));
    const req = body.toplist;
    if (!req || req.module !== 'musicToplist.ToplistInfoServer' || req.method !== 'GetDetail' || !req.param || req.param.topid === undefined) throw new MockFailure('QQ 榜单请求体不对');
    const total = Math.min(req.param.num || 100, TX_SONGS.length);
    return { code: 0, toplist: { code: 0, data: { songInfoList: TX_SONGS.slice(0, total).map(item => ({ ...item, title: '榜单歌曲' })) } } };
  },
  kg({ url }) {
    const rankid = url.searchParams.get('rankid');
    const page = Number(url.searchParams.get('page')) || 1;
    const raw = {
      Hash: KG_SONGS[0].FileHash, '320hash': KG_SONGS[0].HQFileHash, sqhash: KG_SONGS[0].SQFileHash,
      filesize: KG_SONGS[0].FileSize, '320filesize': KG_SONGS[0].HQFileSize, sqfilesize: KG_SONGS[0].SQFileSize,
      filesize_high: 0, songname: '榜单歌曲', authors: [{ author_name: '歌手甲' }], remark: '专辑甲',
      album_id: 70001, audio_id: 333001, duration: 269, album_sizable_cover: 'http://imge.kugou.com/stdmusic/{size}/a.jpg',
    };
    const item = page > 1 ? '' : `<em style="display: none;">${JSON.stringify(raw)}</em>`;
    return {
      type: 'text/html; charset=utf-8',
      raw: `<script>var gbParams = { rankid: "${rankid}", curPage: "${page}", totalPage: "3" };</script>${item}`,
    };
  },
  kw({ url }) {
    const data = url.searchParams.get('data') || '';
    const time = url.searchParams.get('time') || '';
    const sign = url.searchParams.get('sign') || '';
    if (url.searchParams.get('appId') !== 'y67sprxhhpws') throw new MockFailure('酷我 wbd appId 不对');
    if (createHash('md5').update(`y67sprxhhpws${data}${time}`).digest('hex').toUpperCase() !== sign) throw new MockFailure('酷我 wbd sign 不对');
    const decipher = createDecipheriv('aes-128-ecb', KW_WBD_KEY, null);
    const params = JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8'));
    const pn = Number(params.pn) || 0;
    const rn = Number(params.rn) || 100;
    const musiclist = pn === 0
      ? Array.from({ length: Math.min(rn, 3) }, (_, i) => ({
          id: 44400 + i, name: `榜单歌曲 ${i + 1}`, artist: '歌手甲', album: '专辑甲', albumId: '60001',
          duration: 269, pic: 'http://img1.kuwo.cn/star/albumcover/300/a.jpg',
          n_minfo: 'level:e,bitrate:128,format:mp3,size:4.12Mb;level:p,bitrate:320,format:mp3,size:10.3Mb;level:ff,bitrate:2000,format:flac,size:21.25Mb',
        }))
      : [];
    const cipher = createCipheriv('aes-128-ecb', KW_WBD_KEY, null);
    const encrypted = Buffer.concat([cipher.update(Buffer.from(JSON.stringify({ code: 200, data: { total: 3, musiclist } }))), cipher.final()]);
    return { type: 'text/plain; charset=utf-8', raw: encrypted.toString('base64') };
  },
  mg({ url }) {
    const columnId = url.searchParams.get('columnId') || '';
    const contents = MG_SONGS.map(item => ({
      objectInfo: {
        ...item, songName: `榜单歌曲 ${columnId}`, album: '专辑甲', artists: [{ id: '112', name: '歌手甲' }],
        newRateFormats: [{ formatType: 'PQ', size: 4317311 }, { formatType: 'HQ', size: 10792962 }],
        albumImgs: [{ img: 'https://d.musicapp.migu.cn/1.webp' }],
      },
    }));
    return { code: '000000', columnInfo: { contents } };
  },
};

// 五个平台的歌单广场 / 歌单详情：与 LX 手机端 songList.js 同形状，数据是造的。
const PLAYLIST_MOCKS = {
  wyList({ form }) {
    if (!form.params || !/^[0-9a-fA-F]{256}$/.test(form.encSecKey || '')) throw new MockFailure('网易云 weapi 参数不对');
    return { code: 200, total: 2, playlists: [{ id: 18480969427, name: '示例歌单', creator: { nickname: '作者甲' }, coverImgUrl: 'https://p1.music.126.net/1.jpg', trackCount: 2, description: '简介' }] };
  },
  txList() {
    return {
      code: 0,
      playlist: { data: { FeedRsp: { FromLimit: 1, List: [{ Playlist: { basic: { tid: '7594432774', title: '示例歌单', creator: { nick: '作者甲' }, cover: { medium_url: 'https://qpic.y.qq.com/1.jpg' }, song_cnt: 2, desc: '简介' } } }] } } },
    };
  },
  txDetail() {
    return { code: 0, req_1: { code: 0, data: { total_song_num: 2, songlist: TX_SONGS.map(item => ({ ...item, title: '榜单歌曲' })), dirinfo: { title: '示例歌单' } } } };
  },
  kgList() {
    return {
      type: 'text/html; charset=utf-8',
      raw: '<li class="s_3339907"><div class="pic"><a title="示例歌单"><img _src="http://c1.kgimg.com/custom/150/a.jpg"></a></div><div class="detail"><div class="top"><em>制作人：作者甲</em><strong><a title="示例歌单">示例歌单</a></strong></div><div class="text">简介</div><div class="btn"><a data-id="3339907" data-creat="作者甲" data-img="http://c1.kgimg.com/custom/150/a.jpg"></a></div></div></li>',
    };
  },
  kgDetail() {
    const raw = {
      songname: '榜单歌曲', singername: '歌手甲', authors: [{ author_name: '歌手甲' }],
      hash: KG_SONGS[0].FileHash, hash_128: KG_SONGS[0].FileHash, hash_320: KG_SONGS[0].HQFileHash, hash_flac: KG_SONGS[0].SQFileHash,
      filesize_128: KG_SONGS[0].FileSize, filesize_320: KG_SONGS[0].HQFileSize, filesize_flac: KG_SONGS[0].SQFileSize,
      timelength: 269, audio_id: 333001, album_id: 70001,
    };
    return { type: 'text/html; charset=utf-8', raw: `var data=${JSON.stringify([raw])},\n\tspecialData = {"specialId":"3339907","specialName":"示例歌单"};` };
  },
  kwList() {
    return { code: 200, data: { total: 1, data: [{ id: 3721421551, name: '示例歌单', uname: '作者甲', img: 'https://img1.kuwo.cn/a.jpg', total: 3, desc: '简介' }] } };
  },
  kwDetail() {
    return { result: 'ok', total: 1, musiclist: [{ id: 444001, name: '榜单歌曲 1', artist: '歌手甲', album: '专辑甲', albumid: '60001', duration: 269, N_MINFO: 'level:e,bitrate:128,format:mp3,size:4.12Mb;level:p,bitrate:320,format:mp3,size:10.3Mb' }] };
  },
  mgList() {
    return { code: '000000', data: { contents: [{ contents: [{ view: 'ZJ-SongList-Item', txt: '示例歌单', action: 'mgmusic://song-list-info?id=234745866', img: 'https://d.musicapp.migu.cn/1.webp', txt2: '简介' }] }] } };
  },
  mgDetail() {
    return {
      code: '000000',
      data: { totalCount: 1, songList: [{ songId: '3790007', copyrightId: '60054701923', songName: '榜单歌曲', album: '专辑甲', albumId: '8592', artists: [{ name: '歌手甲' }], duration: 269, audioFormats: [{ formatType: 'PQ', size: 4317311 }], img1: '/1.webp' }] },
    };
  },
};

export function startMockServer(port = 3719) {
  const hits = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://127.0.0.1');
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v]));
      hits.push({ method: req.method, url: req.url, headers, body });
      const base = `http://127.0.0.1:${port}`;
      const send = (status, extraHeaders, payload, type = 'application/json; charset=utf-8') => {
        const data = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
        res.writeHead(status, { 'content-type': type, 'content-length': data.length, ...extraHeaders });
        res.end(data);
      };
      const q = Object.fromEntries(url.searchParams);
      const path = url.pathname;
      // 五个平台的搜索接口：照 LX 的用法校验请求（含签名），数据是造的
      const name = path.slice('/platform/'.length);
      if (path.startsWith('/platform/') && PLATFORM_MOCKS[name]) {
        const mock = PLATFORM_MOCKS[name];
        // faults[name] > 0：接下来的几次先回一个错误响应，用来测 LX 式的原地重试
        if ((server.faults[name] || 0) > 0) {
          if (--server.faults[name] <= 0) delete server.faults[name];
          return send(200, {}, name === 'kw' ? { TOTAL: '0', SHOW: '0' } : { code: 500, error_code: 500, status: 0 });
        }
        try {
          const result = mock({ url, headers, raw: body, form: Object.fromEntries(new URLSearchParams(body.toString('utf8'))) });
          return send(200, {}, result.raw ?? result, result.type);
        } catch (error) {
          if (!(error instanceof MockFailure)) throw error;
          server.failures.push(`${name}: ${error.message}`);
          return send(400, {}, { mockFailure: error.message });
        }
      }
      // 榜单与歌单离线路由
      if (path.startsWith('/board/') || path.startsWith('/playlist/')) {
        const name = path.slice(path.indexOf('/', 1) + 1);
        const mock = path.startsWith('/board/') ? BOARD_MOCKS[name] : PLAYLIST_MOCKS[name] || BOARD_MOCKS[name];
        if (!mock) return send(404, {}, { code: 404, path });
        try {
          const result = mock({ url, headers, raw: body, form: Object.fromEntries(new URLSearchParams(body.toString('utf8'))) });
          return send(200, {}, result.raw ?? result, result.type);
        } catch (error) {
          if (!(error instanceof MockFailure)) throw error;
          server.failures.push(`${path.slice(1)}: ${error.message}`);
          return send(400, {}, { mockFailure: error.message });
        }
      }
      if (path === '/api/search') {
        return send(200, {}, { code: 0, data: [1, 2, 3].map(n => ({ id: `${q.q || ''}-${n}`, name: `歌曲 ${q.q} ${n}`, singer: `歌手${n}`, albumName: `专辑${n}`, interval: `${200 + n}:${30 + n * 10}`, albumId: `al${n}` })) });
      }
      if (path === '/api/url') {
        if (!q.id) return send(400, {}, { code: 400, msg: 'missing id' });
        return send(200, { 'x-quality': q.quality || '128k' }, { code: 0, url: `${base}/audio/${encodeURIComponent(q.id)}.wav`, quality: q.quality, echo: q.echo || '', expires_in: 3600 });
      }
      if (path === '/api/echo') {
        return send(200, { 'set-cookie': 'sid=abc123; Path=/; HttpOnly' }, { method: req.method, path, query: url.search, headers, body: body.toString('utf8'), bodyLength: body.length });
      }
      if (path === '/redirect') return send(302, { location: q.to || '/api/url?id=redirected' }, '');
      if (path === '/redirect-loop') return send(302, { location: '/redirect-loop' }, '');
      if (path === '/slow') {
        const timer = setTimeout(() => send(200, {}, { slow: true }), 2500);
        timer.unref?.();
        return;
      }
      if (path === '/status/403') return send(403, {}, { code: 403 });
      if (path === '/status/500') return send(500, {}, { code: 500 });
      if (path === '/text') return send(200, {}, 'plain text body', 'text/plain; charset=gbk');
      if (path === '/binary') return send(200, {}, Buffer.from(Array.from({ length: 256 }, (_, i) => i)), 'application/octet-stream');
      if (path.startsWith('/audio/')) {
        const range = /^bytes=(\d+)-(\d*)$/.exec(headers.range || '');
        if (range) {
          const start = Number(range[1]);
          const end = Math.min(range[2] ? Number(range[2]) : AUDIO.length - 1, AUDIO.length - 1);
          return send(206, { 'content-range': `bytes ${start}-${end}/${AUDIO.length}`, 'accept-ranges': 'bytes' }, AUDIO.subarray(start, end + 1), 'audio/wav');
        }
        return send(200, { 'accept-ranges': 'bytes' }, AUDIO, 'audio/wav');
      }
      return send(404, {}, { code: 404, path });
    });
  });
  // failures：mock 校验请求（签名 / 参数 / 请求头）失败的原因；faults：让某平台接下来几次回错误响应
  server.failures = [];
  server.faults = {};
  return new Promise(resolvePromise => {
    server.listen(port, '127.0.0.1', () => resolvePromise({ port: server.address().port, hits, failures: server.failures, faults: server.faults, close: () => new Promise(done => server.close(done)) }));
  });
}
