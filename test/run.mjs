#!/usr/bin/env node
// lx2lekis 自测（Node 宿主模拟器）。真实 QuickJS 宿主的验收见 run-host.mjs。
import assert from 'node:assert/strict';
import { constants, createCipheriv, createHash, generateKeyPairSync, publicEncrypt, randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlugin, writePlugin } from '../bin/lx2lekis.mjs';
import { loadInternals, loadPlugin, requestOverSocket } from './harness.mjs';
import { openEapi, startMockServer } from './mock-server.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// 手机端 RN fetchData 的默认 User-Agent
const MOBILE_UA = 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.100 Safari/537.36';
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    console.log(`  ✗ ${name}\n${String(error.stack || error).split('\n').slice(0, 8).map(line => '      ' + line).join('\n')}`);
  }
}
const code = error => (error && (error.lekisCode || error.code)) || String(error);
const b64urlDecode = text => Buffer.from(String(text).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const md5 = text => createHash('md5').update(text, 'utf8').digest('hex');

// ---------------------------------------------------------------- 内部实现
console.log('内部实现');
{
  const I = loadInternals(['lx2_utf8Encode', 'lx2_utf8Decode', 'lx2_base64Encode', 'lx2_base64Decode', 'lx2_hexEncode', 'lx2_hexDecode', 'Buffer', 'lx2_aesEncrypt', 'lx2_rsaEncryptRaw', 'LX2_AES_SBOX', 'lx2_parseDirectRef', 'lx2_encodeTrackId', 'lx2_decodeTrackId', 'lx2_pickQuality', 'lx2_intervalMs', 'lx2_secureStreamUrl', 'lx2_resolveUrl']);
  const nodeBytes = view => Buffer.from(view.buffer, view.byteOffset, view.byteLength);

  await test('UTF-8 / base64 / hex 往返', () => {
    const text = '你好，lx2lekis — 🎵 émoji \u0000 null';
    const encoded = I.lx2_utf8Encode(text);
    assert.deepEqual(nodeBytes(encoded), Buffer.from(text, 'utf8'));
    assert.equal(I.lx2_utf8Decode(encoded), text);
    assert.equal(I.lx2_utf8Decode(I.lx2_utf8Encode('\ud800孤立')), '\ufffd孤立');
    const bin = randomBytes(300);
    assert.equal(I.lx2_base64Encode(bin), bin.toString('base64'));
    assert.deepEqual(nodeBytes(I.lx2_base64Decode(bin.toString('base64'))), bin);
    assert.deepEqual(nodeBytes(I.lx2_base64Decode(bin.toString('base64').replace(/\n/g, ''))), bin);
    assert.equal(I.lx2_hexEncode(bin), bin.toString('hex'));
    assert.deepEqual(nodeBytes(I.lx2_hexDecode(bin.toString('hex').toUpperCase())), bin);
  });

  await test('Buffer（仅用于 binary: true 的响应体）', () => {
    const B = I.Buffer;
    const node = Buffer.from('hello 你好', 'utf8');
    const mine = B.from('hello 你好', 'utf8');
    assert.equal(B.isBuffer(mine), true);
    assert.equal(mine.toString('hex'), node.toString('hex'));
    assert.equal(mine.slice(1, 4).toString('utf8'), node.slice(1, 4).toString('utf8'));
    assert.equal(mine.readUInt32BE(0), node.readUInt32BE(0));
  });

  await test('AES S 盒与 FIPS-197 向量', () => {
    assert.equal(I.LX2_AES_SBOX[0], 0x63);
    assert.equal(I.LX2_AES_SBOX[3], 0x7b);
    assert.equal(I.LX2_AES_SBOX[0x53], 0xed);
    assert.equal(I.LX2_AES_SBOX[0xff], 0x16);
    const key = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
    const plain = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    // 明文恰好一个整块：PKCS#7 会再补一整块，所以只比对前 16 字节
    const out = nodeBytes(I.lx2_aesEncrypt('ecb', key, new Uint8Array(16), plain));
    assert.equal(out.length, 32);
    assert.equal(out.subarray(0, 16).toString('hex'), '69c4e0d86a7b0430d8cdb78070b4c55a');
  });

  const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaSpki = keyPair.publicKey.export({ type: 'spki', format: 'pem' });

  await test('AES-CBC / AES-ECB（128/192/256，PKCS#7）与 Node 一致', () => {
    const plain = randomBytes(37);
    for (const bits of [128, 192, 256]) {
      const key = randomBytes(bits / 8);
      const iv = randomBytes(16);
      for (const mode of ['cbc', 'ecb']) {
        const name = `aes-${bits}-${mode}`;
        const cipher = createCipheriv(name, key, mode === 'ecb' ? null : iv);
        const expected = Buffer.concat([cipher.update(plain), cipher.final()]);
        assert.deepEqual(nodeBytes(I.lx2_aesEncrypt(mode, key, iv, plain)), expected, name);
      }
    }
    assert.throws(() => I.lx2_aesEncrypt('cbc', new Uint8Array(10), new Uint8Array(16), plain), /Invalid AES key length/);
  });

  await test('RSA：RSA/ECB/NoPadding（左侧补零）与 Node 的 RSA_NO_PADDING 一致', () => {
    const data = Buffer.from('lx2lekis-rsa-test');
    const expected = publicEncrypt({ key: rsaSpki, padding: constants.RSA_NO_PADDING }, Buffer.concat([Buffer.alloc(256 - data.length), data]));
    assert.deepEqual(nodeBytes(I.lx2_rsaEncryptRaw(data, rsaSpki)), expected);
    assert.equal(I.lx2_rsaEncryptRaw(data, rsaSpki).length, 256);
  });

  await test('曲目 ID 编解码 / 直链解析 / 音质选择 / 时长解析', () => {
    const id = I.lx2_encodeTrackId('wy', { songmid: '347230', name: '测试' });
    assert.match(id, /^lx1\.wy\.[A-Za-z0-9_-]+$/);
    assert.deepEqual(JSON.parse(JSON.stringify(I.lx2_decodeTrackId(id))), { source: 'wy', musicInfo: { songmid: '347230', name: '测试' } });
    assert.equal(I.lx2_decodeTrackId('garbage'), null);
    assert.deepEqual(JSON.parse(JSON.stringify(I.lx2_parseDirectRef('wy:347230'))), { source: 'wy', id: '347230', name: '', singer: '' });
    assert.deepEqual(JSON.parse(JSON.stringify(I.lx2_parseDirectRef('https://music.163.com/song?id=347230&userid=1'))), { source: 'wy', id: '347230', name: '', singer: '' });
    assert.deepEqual(JSON.parse(JSON.stringify(I.lx2_parseDirectRef('https://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV'))), { source: 'tx', id: '0039MnYb0qxYhV', name: '', singer: '' });
    assert.deepEqual(JSON.parse(JSON.stringify(I.lx2_parseDirectRef('https://www.kugou.com/song/#hash-ABCDEF0123456789ABCDEF0123456789'))), { source: 'kg', id: 'ABCDEF0123456789ABCDEF0123456789', name: '', singer: '' });
    assert.equal(I.lx2_parseDirectRef('周杰伦 晴天'), null);
    // 后面可以跟「歌名 - 歌手」，聚合脚本的后端要靠它们去搜
    assert.deepEqual(JSON.parse(JSON.stringify(I.lx2_parseDirectRef('wy:347230 晴天 - 周杰伦'))), { source: 'wy', id: '347230', name: '晴天', singer: '周杰伦' });
    assert.deepEqual(JSON.parse(JSON.stringify(I.lx2_parseDirectRef('分享 https://music.163.com/song?id=347230 晴天'))), { source: 'wy', id: '347230', name: '晴天', singer: '' });
    assert.deepEqual(JSON.parse(JSON.stringify(I.lx2_parseDirectRef('kg:ABCDEF0123456789ABCDEF0123456789 告白气球—周杰伦'))), { source: 'kg', id: 'ABCDEF0123456789ABCDEF0123456789', name: '告白气球', singer: '周杰伦' });
    assert.equal(I.lx2_pickQuality('lossless', ['128k', '320k', 'flac'], {}), 'flac');
    assert.equal(I.lx2_pickQuality('lossless', ['128k', '320k', 'flac', 'flac24bit'], { flac: { size: '1M' } }), 'flac');
    assert.equal(I.lx2_pickQuality('lossless', ['128k'], {}), '128k');
    assert.equal(I.lx2_pickQuality('low', ['128k', '320k', 'flac'], ['128k']), '128k');
    assert.equal(I.lx2_intervalMs('03:55'), 235000);
    assert.equal(I.lx2_intervalMs('1:02:03'), 3723000);
    assert.equal(I.lx2_intervalMs(215), 215000);
    assert.equal(I.lx2_intervalMs(null), 0);
  });

  await test('明文播放地址：可升级则升级，否则给出明确错误', async () => {
    let httpsReachable = true;
    const seen = [];
    const transport = async url => {
      seen.push(url);
      if (url.startsWith('https://') && !httpsReachable) throw Object.assign(new Error('tls error'), { transport: true });
      return { status: 206, headers: {}, body: Buffer.alloc(0) };
    };
    const build = network => loadInternals(['lx2_secureStreamUrl'], { network, transport }).lx2_secureStreamUrl;
    assert.equal(await build(['media.example'])('http://media.example/a.mp3'), 'https://media.example/a.mp3');
    assert.equal(await build(['media.example'])('https://media.example/a.mp3'), 'https://media.example/a.mp3');
    assert.equal(await build([])('http://127.0.0.1:3719/a.wav'), 'http://127.0.0.1:3719/a.wav');
    httpsReachable = false;
    await assert.rejects(build(['media.example'])('http://media.example/a.mp3'), error => error.code === 'unsupported' && /不支持 https/.test(error.message));
    await assert.rejects(build([])('http://cdn.example/a.mp3'), error => error.code === 'setup' && /cdn\.example/.test(error.message));
  });

  await test('脚本的明文 http 接口：域名没放行 → 指出域名；域名放行了但 https 不可用 → 指明 Lekis 只允许 HTTPS', async () => {
    const seen = [];
    const transport = async url => {
      seen.push(url);
      // 只有 plain.example 不支持 https
      if (url.startsWith('https://plain.example/')) throw Object.assign(new Error('tls error'), { transport: true });
      return { status: 200, headers: {}, body: Buffer.from('{}') };
    };
    const request = (network, url) => loadInternals(['lx2_http'], { network, transport }).lx2_http({ url });
    await assert.rejects(request([], 'http://plain.example/init'), error => error.code === 'EPERM' && /拒绝访问 plain\.example/.test(error.message));
    await assert.rejects(request(['plain.example'], 'http://plain.example/init'), error => error.code === 'EPROTO' && /只允许 HTTPS.*plain\.example/.test(error.message));
    assert.equal((await request(['api.example'], 'https://api.example/init')).status, 200);
    assert.equal((await request(['api.example'], 'http://api.example/init')).url, 'https://api.example/init');
    // 能走到传输层的三次都先试了 https（域名没放行那次在权限检查就被拦下）；明文 http 只在升级失败后才尝试一次
    assert.equal(seen.filter(url => url.startsWith('https://')).length, 3);
    // 明文 http 在宿主的权限检查就被拦下，到不了传输层
    assert.deepEqual(seen.filter(url => url.startsWith('http://')), []);
  });

  await test('重定向的 Location 解析（绝对 / 相对 / 协议相对）', () => {
    const resolve = I.lx2_resolveUrl;
    assert.equal(resolve('https://a.example/x/y/z?q=1', '/p'), 'https://a.example/p');
    assert.equal(resolve('https://a.example/x/y/z', 'w'), 'https://a.example/x/y/w');
    assert.equal(resolve('https://a.example/x/y/z', '../w?k=1'), 'https://a.example/x/w?k=1');
    assert.equal(resolve('https://a.example/x/y/z', '//b.example/p'), 'https://b.example/p');
    assert.equal(resolve('https://a.example/x/y/z', '?k=2'), 'https://a.example/x/y/z?k=2');
    assert.equal(resolve('https://a.example/x/y/z', 'http://c.example/p'), 'http://c.example/p');
  });

  await test('重定向到明文 http 的落地页：按同路径升级成 https 再请求，返回落地地址', async () => {
    const seen = [];
    const transport = async url => {
      seen.push(url);
      if (url === 'https://api.example/go') return { status: 302, headers: { location: 'http://cdn.example/a.mp3?x=1' }, body: Buffer.alloc(0) };
      return { status: 200, headers: {}, body: Buffer.alloc(0) };
    };
    const secure = loadInternals(['lx2_secureStreamUrl'], { network: ['api.example', 'cdn.example'], transport }).lx2_secureStreamUrl;
    assert.equal(await secure('http://api.example/go'), 'https://cdn.example/a.mp3?x=1');
    assert.deepEqual(seen, ['https://api.example/go', 'https://cdn.example/a.mp3?x=1']);
  });
}

// ---------------------------------------------------------------- 插件整体
const server = await startMockServer(3719);
const BASE = `http://127.0.0.1:${server.port}`;
console.log(`\n插件整体（mock 服务器 ${BASE}）`);
try {
  const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaSpki = keyPair.publicKey.export({ type: 'spki', format: 'pem' });
  const fixtureA = readFileSync(join(HERE, 'fixtures', 'fake-source.js'), 'utf8').replaceAll('__BASE__', BASE).replaceAll('__RSA_KEY__', rsaSpki.replace(/\n/g, '\\n'));
  const built = buildPlugin(fixtureA, { fileName: '测试音源 v1.2.3.js' });
  const network = built.manifest.permissions.network;
  // 榜单 / 歌单接口在垫片里写的是真实域名，离线测试时把这几条路由改写到 mock 服务器
  const boardTransport = (url, method, headers, body, timeoutMs) => {
    let target = url;
    if (url === 'https://music.163.com/weapi/v3/playlist/detail') target = `${BASE}/board/wyDetail`;
    else if (url === 'https://music.163.com/weapi/v3/song/detail') target = `${BASE}/board/wySong`;
    else if (url === 'https://music.163.com/weapi/playlist/list') target = `${BASE}/playlist/wyList`;
    else if (url.startsWith('https://u.y.qq.com/cgi-bin/musicu.fcg')) {
      const queryData = new URL(url).searchParams.get('data');
      const raw = body ? JSON.parse(Buffer.from(body).toString('utf8')) : queryData ? JSON.parse(queryData) : {};
      if (raw.req_1) target = `${BASE}/playlist/txDetail`;
      else if (raw.playlist && (raw.playlist.method === 'GetRecommendWhole' || raw.playlist.method === 'get_category_content')) target = `${BASE}/playlist/txList`;
      else target = `${BASE}/board/tx`;
    } else if (url.startsWith('https://m.kugou.com/rank/info/')) target = `${BASE}/board/kg${url.slice('https://m.kugou.com/rank/info/'.length)}`;
    else if (url.startsWith('https://www.kugou.com/yy/special/single/')) target = `${BASE}/playlist/kgDetail`;
    else if (url.startsWith('https://www.kugou.com/yy/special/index/') || url === 'https://www.kugou.com/yy/html/special.html') target = `${BASE}/playlist/kgList`;
    else if (url.startsWith('https://wbd.kuwo.cn/api/bd/bang/bang_info?')) target = `${BASE}/board/kw?${url.split('?')[1]}`;
    else if (url.startsWith('https://wapi.kuwo.cn/api/pc/classify/playlist/')) target = `${BASE}/playlist/kwList`;
    else if (url.startsWith('https://nplserver.kuwo.cn/pl.svc?')) target = `${BASE}/playlist/kwDetail`;
    else if (url.startsWith('https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/querycontentbyId.do?')) target = `${BASE}/board/mg?${url.split('?')[1]}`;
    else if (url.startsWith('https://app.c.nf.migu.cn/pc/bmw/page-data/playlist-square-recommend/') || url.startsWith('https://app.c.nf.migu.cn/pc/v1.0/template/musiclistplaza-listbytag/')) target = `${BASE}/playlist/mgList`;
    else if (url.startsWith('https://app.c.nf.migu.cn/MIGUM3.0/resource/playlist/song/v2.0?')) target = `${BASE}/playlist/mgDetail`;
    return requestOverSocket(target, method, headers, body, timeoutMs);
  };
  const plugin = loadPlugin(built.indexJs, { network, transport: boardTransport });

  const expectedRsa = publicEncrypt({ key: rsaSpki, padding: constants.RSA_NO_PADDING }, Buffer.concat([Buffer.alloc(256 - Buffer.byteLength('lx2lekis-rsa-test')), Buffer.from('lx2lekis-rsa-test')])).toString('hex');
  const expectedAesCbc = (() => {
    const cipher = createCipheriv('aes-128-cbc', Buffer.from('0123456789abcdef'), Buffer.from('fedcba9876543210'));
    return Buffer.concat([cipher.update(Buffer.from('你好，lx')), cipher.final()]).toString('hex');
  })();
  const expectedAesEcb = (() => {
    const cipher = createCipheriv('aes-128-ecb', Buffer.from('0123456789abcdef'), null);
    return Buffer.concat([cipher.update(Buffer.from('0123456789abcdef', 'hex')), cipher.final()]).toString('hex');
  })();
  const searchRef = async query => {
    const page = await plugin.fresh().call('search', { query, type: 'track', limit: 20 });
    return page.items;
  };
  const streamEvidence = async (query, quality) => {
    const [track] = await searchRef(query);
    const result = await plugin.fresh().call('stream', { id: track.id, quality });
    const hash = String(result.url).split('#')[1];
    return { url: String(result.url).split('#')[0], evidence: hash ? JSON.parse(b64urlDecode(hash)) : null, track };
  };

  await test('生成的清单符合 Lekis 的约束', () => {
    assert.match(built.manifest.id, /^lx\.[a-z0-9-]+$/);
    assert.match(built.manifest.version, /^\d+\.\d+\.\d+([-+].*)?$/);
    assert.ok(built.manifest.version.startsWith('1.2.3'), built.manifest.version);
    assert.equal(built.manifest.name, 'LX 测试音源');
    assert.equal(built.meta.name, '测试音源');
    assert.equal(built.manifest.author, 'lx2lekis');
    assert.deepEqual(built.manifest.kinds, ['source']);
    assert.equal(built.manifest.runtime, 'js');
    assert.ok(network.includes('127.0.0.1'), network.join(','));
    assert.equal(built.report.isLx, true);
    assert.equal(built.report.obfuscated, false);
    assert.deepEqual(built.report.desktopOnlyApis, []);
  });

  await test('重定向由垫片自己跟进：同源保留请求头，跨源丢请求头、POST 转 GET', async () => {
    const http = loadInternals(['lx2_http'], { network: ['127.0.0.1', 'localhost'] }).lx2_http;
    // 同源：请求头原样带过去
    const same = await http({ url: `${BASE}/redirect?to=${encodeURIComponent('/api/echo')}`, method: 'get', headers: { 'X-Token': 't' }, timeoutMs: 5000 });
    const sameEcho = JSON.parse(same.text());
    assert.equal(same.url, `${BASE}/api/echo`);
    assert.equal(sameEcho.method, 'GET');
    assert.equal(sameEcho.headers['x-token'], 't');
    // 127.0.0.1 → localhost 是另有一个源
    const cross = await http({ url: `${BASE}/redirect?to=${encodeURIComponent(`http://localhost:${server.port}/api/echo`)}`, method: 'post', body: { a: 1 }, headers: { 'Content-Type': 'application/json', 'X-Token': 't' }, timeoutMs: 5000 });
    const crossEcho = JSON.parse(cross.text());
    assert.equal(cross.url, `http://localhost:${server.port}/api/echo`);
    assert.equal(crossEcho.method, 'GET');
    assert.equal(crossEcho.headers['content-type'], undefined);
    assert.equal(crossEcho.headers['x-token'], undefined);
    assert.equal(crossEcho.body, '');
  });

  await test('暴露 search / stream / browse 三个能力', () => {
    assert.deepEqual(plugin.capabilities, ['search', 'stream', 'browse']);
  });

  await test('browse：根目录列出「热播榜单」「歌单广场」与脚本声明的平台目录', async () => {
    const page = await plugin.fresh().call('browse', { path: '', limit: 100 });
    assert.deepEqual(page.items.map(item => [item.kind, item.id]), [
      ['folder', 'hot'], ['folder', 'playlists'], ['folder', 'platform:kw'], ['folder', 'platform:kg'], ['folder', 'platform:tx'], ['folder', 'platform:wy'],
    ]);
    assert.equal(page.items[0].title, '热播榜单');
    assert.equal(page.items[1].title, '歌单广场');
    assert.deepEqual(await plugin.fresh().call('browse', { path: 'anything', cursor: '1', limit: 100 }), { items: [] });
    await assert.rejects(plugin.fresh().call('browse', { path: 'platform:mg' }), error => code(error) === 'unsupported' && /不支持 咪咕音乐/.test(error.message));
  });

  await test('browse：「热播榜单」与平台目录 → 歌单广场 + 榜单目录', async () => {
    const hot = await plugin.fresh().call('browse', { path: 'hot', limit: 100 });
    assert.deepEqual(hot.items.map(item => item.id), ['board:kw:16', 'board:kg:8888', 'board:tx:26', 'board:wy:3778678']);
    assert.match(hot.items[0].title, /酷我音乐 · 热歌榜/);
    const wy = await plugin.fresh().call('browse', { path: 'platform:wy', limit: 100 });
    assert.ok(wy.items.length >= 30);
    assert.ok(wy.items.every(item => item.kind === 'folder' && (item.id === 'playlists:wy' || item.id.startsWith('board:wy:'))));
    assert.equal(wy.items[0].id, 'playlists:wy');
    assert.ok(wy.items.some(item => item.title === '热歌榜' && item.id === 'board:wy:3778678'));
  });

  await test('browse：五个平台榜单都能出可播放曲目（LX 榜单接口 + 签名）', async () => {
    const cases = [
      ['wy:3778678', 'wy', '榜单歌曲'],
      ['tx:26', 'tx', '榜单歌曲'],
      ['kg:8888', 'kg', '榜单歌曲'],
      ['kw:16', 'kw', '榜单歌曲 1'],
    ];
    for (const [board, source, title] of cases) {
      const page = await plugin.fresh().call('browse', { path: `board:${board}`, limit: 100 });
      assert.ok(page.items.length > 0, `${board} 没有返回曲目`);
      assert.ok(page.items.every(item => item.kind === 'track' && item.id.startsWith(`lx1.${source}.`)), `${board} 曲目 ID 不对`);
      assert.equal(page.items[0].title.startsWith(title), true, `${board} 第一首标题：${page.items[0].title}`);
      if (board === 'wy:3778678') {
        const result = await plugin.fresh().call('stream', { id: page.items[0].id, quality: 'high' });
        assert.match(result.url, /^http:\/\/127\.0\.0\.1:\d+\/audio\//);
      }
    }
    assert.deepEqual(server.failures, [], `mock 校验失败：${server.failures.join('；')}`);
  });

  await test('browse：咪咕榜单解析（fixture 未声明咪咕，直接测榜单取数）', async () => {
    const fetchBoard = loadInternals(['lx2_fetchBoard'], { network: [...network, 'app.c.nf.migu.cn'], transport: boardTransport }).lx2_fetchBoard;
    const result = await fetchBoard('mg', '27186466', 1, 100);
    assert.equal(result.list.length, 2);
    assert.equal(result.list[0].name, '榜单歌曲 27186466');
    assert.equal(result.list[0].source, 'mg');
    assert.ok(result.list[0].copyrightId);
  });

  await test('browse：榜单翻页（cursor 为页码）', async () => {
    const first = await plugin.fresh().call('browse', { path: 'board:kw:16', limit: 1 });
    assert.equal(first.items.length, 1);
    assert.equal(first.next, '2');
    const second = await plugin.fresh().call('browse', { path: 'board:kw:16', cursor: first.next, limit: 1 });
    assert.equal(second.items.length, 0);
  });

  await test('browse：歌单广场 → 分类 → 歌单列表 → 歌单曲目（四个平台 + 咪咕取数）', async () => {
    const root = await plugin.fresh().call('browse', { path: 'playlists', limit: 100 });
    assert.deepEqual(root.items.map(item => item.id), ['playlists:kw', 'playlists:kg', 'playlists:tx', 'playlists:wy']);
    const cats = await plugin.fresh().call('browse', { path: 'playlists:wy', limit: 100 });
    assert.ok(cats.items.length >= 10);
    assert.ok(cats.items.some(item => item.id === 'pllist:wy:' && item.title === '全部'));
    for (const source of ['kw', 'kg', 'tx', 'wy']) {
      const list = await plugin.fresh().call('browse', { path: `pllist:${source}:`, limit: 100 });
      assert.equal(list.items.length, 1, `${source} 歌单列表为空`);
      assert.equal(list.items[0].kind, 'playlist');
      assert.equal(list.items[0].id.startsWith(`pl:${source}:`), true);
      assert.equal(list.items[0].title, '示例歌单');
      const detail = await plugin.fresh().call('browse', { path: list.items[0].id, limit: 100 });
      assert.ok(detail.items.length > 0, `${source} 歌单详情为空`);
      assert.ok(detail.items.every(item => item.kind === 'track' && item.id.startsWith(`lx1.${source}.`)));
      if (source === 'wy') {
        const result = await plugin.fresh().call('stream', { id: detail.items[0].id, quality: 'high' });
        assert.match(result.url, /^http:\/\/127\.0\.0\.1:\d+\/audio\//);
      }
    }
    assert.deepEqual(server.failures, [], `mock 校验失败：${server.failures.join('；')}`);
  });

  await test('browse：咪咕歌单广场与歌单详情（fixture 未声明咪咕，直接测取数）', async () => {
    const api = loadInternals(['lx2_fetchPlaylists', 'lx2_fetchPlaylistDetail'], { network: [...network, 'app.c.nf.migu.cn'], transport: boardTransport });
    const square = await api.lx2_fetchPlaylists('mg', '', 1, 30);
    assert.equal(square.list.length, 1);
    assert.equal(square.list[0].name, '示例歌单');
    const detail = await api.lx2_fetchPlaylistDetail('mg', square.list[0].id, 1, 100);
    assert.equal(detail.list.length, 1);
    assert.equal(detail.list[0].source, 'mg');
    assert.equal(detail.list[0].name, '榜单歌曲');
  });

  await test('search：歌曲链接 / 平台:ID → 一条可直接播放的曲目', async () => {
    const items = await searchRef('https://music.163.com/song?id=347230');
    assert.equal(items.length, 1);
    assert.equal(items[0].title, '网易云音乐 347230');
    assert.equal((await searchRef('wy:347230'))[0].id, items[0].id);
    // 带上歌名 / 歌手时，曲目信息原样传给脚本
    const named = await searchRef('https://music.163.com/song?id=347230 晴天 - 周杰伦');
    assert.equal(named[0].title, '晴天');
    assert.deepEqual(named[0].artists, ['周杰伦']);
    const { evidence } = await streamEvidence('https://music.163.com/song?id=347230 晴天 - 周杰伦', 'high');
    assert.equal(evidence.songName, '晴天');
    assert.equal(evidence.songSinger, '周杰伦');
  });

  await test('search：脚本没声明的平台 / 非曲目类型', async () => {
    await assert.rejects(searchRef('mg:600902000006234456'), error => code(error) === 'unsupported' && /不支持 咪咕音乐/.test(error.message) && /本脚本支持的平台/.test(error.message));
    assert.deepEqual(await plugin.fresh().call('search', { query: 'x', type: 'album', limit: 20 }), { items: [] });
    assert.deepEqual(await plugin.fresh().call('search', { query: '  ', type: 'track', limit: 20 }), { items: [] });
  });

  // 五家平台的搜索：真实主机名照常过宿主的授权检查，请求本身改发到本地 mock
  // 和 LX 手机端 musicSearch.js 里的地址一致；mock 会校验签名和参数
  const PLATFORM_TARGETS = [
    ['https://interface.music.163.com/eapi/batch', 'wy'],
    ['https://u.y.qq.com/cgi-bin/musics.fcg', 'tx'],
    ['https://songsearch.kugou.com/song_search_v2', 'kg'],
    ['https://search.kuwo.cn/r.s', 'kw'],
    ['https://jadeite.migu.cn/music_search/v3/search/searchAll', 'mg'],
  ];
  const platformHits = name => server.hits.filter(hit => hit.url.startsWith(`/platform/${name}`));
  const platformTransport = (failures = {}) => async (url, method, headers, body, timeoutMs) => {
    const target = PLATFORM_TARGETS.find(([prefix]) => url.startsWith(prefix));
    if (!target) return requestOverSocket(url, method, headers, body, timeoutMs);
    if (failures[target[1]]) throw Object.assign(new Error(`connect ${failures[target[1]]}`), { transport: true });
    const [, search = ''] = url.slice(target[0].length).split('?');
    return requestOverSocket(`${BASE}/platform/${target[1]}${search ? `?${search}` : ''}`, method, headers, body, timeoutMs);
  };
  const musicInfoOf = track => JSON.parse(b64urlDecode(track.id.slice(track.id.indexOf('.', 4) + 1))).m;
  const loadSearchPlugin = transport => loadPlugin(built.indexJs, { network, transport });

  await test('search：关键词 → 酷我 / 酷狗 / QQ / 网易云同时搜（LX 的接口、签名、请求头），按名次轮流排列', async () => {
    const searching = loadSearchPlugin(platformTransport());
    const page = await searching.fresh().call('search', { query: '晴天 周杰伦', type: 'track', limit: 20 });
    assert.equal(page.next, undefined);
    // 酷狗和 LX 一样把 Grp 里的其它版本也展开
    assert.deepEqual(
      page.items.map(item => item.title),
      ['晴天 周杰伦\u00a0(Live) [酷我]', '晴天 周杰伦 [酷狗]', '晴天 周杰伦 [QQ]', '晴天 周杰伦 [网易云]', '晴天 周杰伦 2 (Live) [酷狗]', '晴天 周杰伦 2 [QQ]', '晴天 周杰伦 2 [网易云]', '晴天 周杰伦 2 (伴奏) [酷狗]'],
    );
    // mock 校验了每一个请求：网易云 eapi 解密后的参数和 MD5 摘要、QQ 的 zzc 签名、各平台的 UA 和参数
    assert.deepEqual(server.failures, []);
    assert.equal(platformHits('wy').length, 1, '网易云走的是 LX 的 /api/search/song/list/page，一次就通');
    assert.equal(platformHits('wy')[0].headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(platformHits('tx')[0].headers['content-type'], 'application/json');
    const [kw, kg, tx, wy] = page.items.map(musicInfoOf);
    // 和 LX 客户端自己的搜索结果同一套字段（lx-music-mobile src/utils/index.ts toOldMusicInfo）
    assert.equal(kw.songmid, '444001');
    assert.equal(kw.albumId, '60001');
    assert.deepEqual(kw.types, [{ type: '128k', size: '4.12Mb' }, { type: '320k', size: '10.3Mb' }, { type: 'flac', size: '21.25Mb' }]);
    assert.equal(kw._types['128k'].size, '4.12MB');
    assert.equal(kw.interval, '04:29');
    assert.equal(kg.songmid, '333001');
    assert.equal(kg.hash, 'AAAA1111AAAA1111AAAA1111AAAA1111');
    assert.equal(kg.albumAudioId, '333001');
    assert.equal(kg.singer, '歌手甲、歌手戊');
    assert.equal(kg._types['320k'].hash, 'BBBB2222BBBB2222BBBB2222BBBB2222');
    assert.equal(kg._types['320k'].size, '10.29 MiB');
    assert.equal(kg._types.flac24bit, undefined);
    assert.equal(tx.songmid, '00AAAA1111BBBBBB');
    assert.equal(tx.songId, '222001');
    assert.equal(tx.albumMid, '003CCCC2222DDDDD');
    assert.equal(tx.strMediaMid, '003ZZZZ1111CCCCCC');
    assert.deepEqual(tx.types.map(item => item.type), ['128k', '320k', 'flac']);
    assert.equal(wy.songmid, '1110001');
    assert.equal(wy.albumId, '90001');
    assert.deepEqual(wy.types.map(item => item.type), ['128k', '320k', 'flac', 'flac24bit']);
    assert.equal(wy._types['128k'].size, '4.12 MiB');
    assert.equal(page.items.filter(item => item.title.endsWith('[酷狗]')).map(item => musicInfoOf(item).songmid).join(), '333001,333002,333003');
    // Lekis 这边看到的曲目
    assert.deepEqual(page.items[3].artists, ['歌手甲', '歌手乙']);
    assert.equal(page.items[3].album, '专辑甲');
    assert.equal(page.items[3].durationMs, 269000);
    assert.equal(page.items[3].artworkUrl, 'https://p3.music.126.net/x==/1.jpg');
    assert.equal(page.items[1].artworkUrl, 'https://imge.kugou.com/stdmusic/240/a.jpg');
    // 搜出来的曲目交给脚本：拿到的是同一份 musicInfo
    const { evidence } = await (async () => {
      const result = await searching.fresh().call('stream', { id: page.items[1].id, quality: 'high' });
      return { evidence: JSON.parse(b64urlDecode(String(result.url).split('#')[1])) };
    })();
    assert.equal(evidence.songmid, '333001');
    assert.equal(evidence.songName, '晴天 周杰伦');
    assert.equal(evidence.songSinger, '歌手甲、歌手戊');
    assert.equal(evidence.type, '320k');
  });

  await test('search：翻页游标就是页码；某个平台搜不了不影响其它平台；全失败时说明原因', async () => {
    const searching = loadSearchPlugin(platformTransport());
    const hitsBefore = server.hits.length;
    const first = await searching.fresh().call('search', { query: '晴天', type: 'track', limit: 4 });
    assert.equal(first.items.length, 4);
    assert.equal(first.next, '2');
    await searching.fresh().call('search', { query: '晴天', type: 'track', limit: 4, cursor: '2' });
    const secondPage = server.hits.slice(hitsBefore);
    const of = name => secondPage.filter(hit => hit.url.startsWith(`/platform/${name}`));
    assert.ok(of('tx').some(hit => JSON.parse(hit.body.toString())['music.search.SearchCgiService'].param.page_num === 2), 'QQ 第 2 页（在请求体里）');
    assert.ok(of('kg').some(hit => /[?&]page=2(&|$)/.test(hit.url)), '酷狗第 2 页');
    assert.ok(of('kw').some(hit => /[?&]pn=1(&|$)/.test(hit.url)), '酷我第 2 页（从 0 计）');
    assert.ok(of('wy').some(hit => openEapi(new URLSearchParams(hit.body.toString()).get('params')).data.offset === 4), '网易云第 2 页（offset = limit）');
    assert.deepEqual(server.failures, []);

    const partial = loadSearchPlugin(platformTransport({ wy: 'ENETUNREACH', tx: 'ECONNRESET' }));
    const rest = await partial.fresh().call('search', { query: '晴天', type: 'track', limit: 20 });
    assert.deepEqual(rest.items.map(item => item.title), ['晴天\u00a0(Live) [酷我]', '晴天 [酷狗]', '晴天 2 (Live) [酷狗]', '晴天 2 (伴奏) [酷狗]']);
    assert.ok(partial.logs.some(line => /网易云音乐 搜索失败/.test(line.text)));

    const broken = loadSearchPlugin(platformTransport({ kw: 'ECONNREFUSED', kg: 'ETIMEDOUT', tx: 'ECONNRESET', wy: 'ENETUNREACH' }));
    await assert.rejects(broken.fresh().call('search', { query: '晴天', type: 'track' }), error => code(error) === 'unsupported' && /没有搜到「晴天」/.test(error.message) && /酷狗音乐：/.test(error.message) && /本脚本支持的平台：酷我音乐、酷狗音乐、QQ音乐、网易云音乐/.test(error.message) && /平台:歌曲ID/.test(error.message));
  });

  await test('内置搜索的工具函数：JS 对象字面量、HTML 实体、大小与时长', () => {
    const S = loadInternals(['lx2_parseJsLiteral', 'lx2_decodeName', 'lx2_buildTypes', 'lx2_formatPlayTime', 'lx2_sizeFormate']);
    assert.deepEqual(JSON.parse(JSON.stringify(S.lx2_parseJsLiteral(`prefix{'a':'x\\'y','b':{c:[1,-2.5,true,false,null,'d&e']},"f":'g'}suffix`))), { a: "x'y", b: { c: [1, -2.5, true, false, null, 'd&e'] }, f: 'g' });
    assert.equal(S.lx2_parseJsLiteral('not an object'), null);
    assert.equal(S.lx2_decodeName('晴天&nbsp;(Live)&amp;&nbsp;A&#39;B &#x4e2d;&#x10ffff;'), '晴天\u00a0(Live)&\u00a0A\'B 中\u{10ffff}');
    assert.deepEqual(JSON.parse(JSON.stringify(S.lx2_buildTypes([['128k', 0], ['320k', 10792943, 'ABC'], ['flac', null]]))), { types: [{ type: '320k', size: '10.29 MiB', hash: 'ABC' }], _types: { '320k': { size: '10.29 MiB', hash: 'ABC' } } });
  });

  await test('大小 / 时长的写法与 LX 手机端一致（utils/common.ts）', () => {
    const S = loadInternals(['lx2_formatPlayTime', 'lx2_sizeFormate']);
    assert.equal(S.lx2_formatPlayTime(269), '04:29');
    assert.equal(S.lx2_formatPlayTime(269.7), '04:29');
    assert.equal(S.lx2_formatPlayTime(3725), '62:05');
    assert.equal(S.lx2_formatPlayTime(0), '--/--');
    assert.equal(S.lx2_formatPlayTime(undefined), '--/--');
    assert.equal(S.lx2_sizeFormate(4317292), '4.12 MiB');
    assert.equal(S.lx2_sizeFormate(55397039), '52.83 MiB');
    assert.equal(S.lx2_sizeFormate(999), '999.00 B');
    assert.equal(S.lx2_sizeFormate(0), '0 B');
  });

  await test('签名算法与 LX 一致：SHA-1、QQ 的 zzc、网易云 eapi、咪咕 MD5 签名头', () => {
    const S = loadInternals(['lx2_sha1', 'lx2_txSign', 'lx2_txSearchId', 'lx2_wyEapi', 'lx2_mgSignature']);
    for (const text of ['', 'abc', '晴天 周杰伦', '{"comm":{"ct":"19"}}', 'x'.repeat(1000)]) assert.equal(S.lx2_sha1(text), createHash('sha1').update(text, 'utf8').digest('hex'));
    // zzc：SHA-1 十六进制串按下标取字符，前 20 字节与常量异或后 base64（去掉填充）
    const zzc = text => {
      const hash = createHash('sha1').update(text, 'utf8').digest('hex');
      const part3 = [89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179].map((value, index) => value ^ parseInt(hash.slice(index * 2, index * 2 + 2), 16));
      return `zzc${[23, 14, 6, 36, 16, 40, 7, 19].map(i => hash[i]).join('')}${Buffer.from(part3).toString('base64').replace(/[\\/+=]/g, '')}${[16, 1, 32, 12, 19, 27, 8, 5].map(i => hash[i]).join('')}`.toLowerCase();
    };
    for (const text of ['{}', '{"comm":{"ct":"19"},"q":"周杰伦"}']) assert.equal(S.lx2_txSign(text), zzc(text));
    assert.match(S.lx2_txSearchId(), /^[0-9A-F]{32}\d{5}$/);
    // eapi：md5 摘要 + AES-128-ECB（PKCS7）+ 大写十六进制
    const path = '/api/search/song/list/page';
    const data = { keyword: '晴天', needCorrect: '1', channel: 'typing', offset: 0, scene: 'normal', total: true, limit: 30 };
    const text = JSON.stringify(data);
    const cipher = createCipheriv('aes-128-ecb', Buffer.from('e82ckenh8dichen8'), null);
    const params = Buffer.concat([cipher.update(`${path}-36cd479b6b5-${text}-36cd479b6b5-${md5(`nobody${path}use${text}md5forencrypt`)}`), cipher.final()]).toString('hex').toUpperCase();
    assert.equal(S.lx2_wyEapi(path, data), params);
    assert.deepEqual(openEapi(params), { path, data });
    // 咪咕：md5(关键词 + 盐 + appId 密钥 + 设备 ID + 时间戳)
    const { timestamp, sign } = S.lx2_mgSignature('晴天 周杰伦');
    assert.match(timestamp, /^\d{13}$/);
    assert.equal(sign, md5(`晴天 周杰伦6cdc72a439cef99a3418d2a78aa28c73yyapp2d16148780a1dcc7408e06336b98cfd50963B7AA0D21511ED807EE5846EC87D20${timestamp}`));
  });

  await test('接口回了错误状态码时像 LX 一样原地重试（网络错误不重试）', async () => {
    const searching = loadSearchPlugin(platformTransport());
    server.faults.kg = 2;
    server.faults.tx = 1;
    const before = server.hits.length;
    const page = await searching.fresh().call('search', { query: '晴天', type: 'track', limit: 20 });
    assert.ok(page.items.some(item => item.title.endsWith('[酷狗]')) && page.items.some(item => item.title.endsWith('[QQ]')));
    assert.equal(server.hits.slice(before).filter(hit => hit.url.startsWith('/platform/kg')).length, 3, '酷狗第 3 次才成功');
    assert.equal(server.hits.slice(before).filter(hit => hit.url.startsWith('/platform/tx')).length, 2, 'QQ 第 2 次成功');
    server.faults.tx = 6;
    const again = await searching.fresh().call('search', { query: '晴天', type: 'track', limit: 20 });
    assert.ok(!again.items.some(item => item.title.endsWith('[QQ]')), 'QQ 和 LX 一样试 6 次都失败就放弃');
    assert.deepEqual(server.faults, {});
    assert.ok(searching.logs.some(line => /QQ音乐 搜索失败：(?:Error: )?QQ 音乐搜索失败（code 500）/.test(line.text)));
    assert.deepEqual(server.failures, []);
  });

  await test('QQ 音乐：内层 code 2001 是限流，直接报出来、不空转重试', async () => {
    const searching = loadSearchPlugin(platformTransport());
    const before = server.hits.length;
    const page = await searching.fresh().call('search', { query: '限流测试', type: 'track', limit: 20 });
    assert.ok(!page.items.some(item => item.title.endsWith('[QQ]')));
    assert.equal(server.hits.slice(before).filter(hit => hit.url.startsWith('/platform/tx')).length, 1, '限流不重试');
    assert.ok(searching.logs.some(line => /QQ音乐 搜索失败：(?:Error: )?QQ 音乐搜索被限流（code 2001）/.test(line.text)));
    assert.deepEqual(server.failures, []);
  });

  await test('网易云：LX 的 /api/search/song/list/page 搜不到时退回 eapi 的 /api/cloudsearch/pc', async () => {
    const searching = loadSearchPlugin(platformTransport());
    const before = server.hits.length;
    const page = await searching.fresh().call('search', { query: '空结果', type: 'track', limit: 20 });
    assert.deepEqual(
      page.items.filter(item => item.title.endsWith('[网易云]')).map(item => item.title),
      ['空结果 (兜底) [网易云]'],
    );
    const wyHits = server.hits.slice(before).filter(hit => hit.url.startsWith('/platform/wy'));
    assert.deepEqual(
      wyHits.map(hit => openEapi(new URLSearchParams(hit.body.toString()).get('params')).path),
      ['/api/search/song/list/page', '/api/search/song/list/page', '/api/search/song/list/page', '/api/cloudsearch/pc'],
    );
    assert.deepEqual(server.failures, []);
  });

  await test('咪咕：jadeite v3 接口 + MD5 签名头，结果按 LX 的 filterData 整理', async () => {
    const anchor = "kg: { name: '酷狗', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac'] },";
    const fixture = fixtureA.replace(anchor, `${anchor}\n      mg: { name: '咪咕', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k'] },`);
    assert.notEqual(fixture, fixtureA);
    const builtMg = buildPlugin(fixture, { fileName: '测试音源 v1.2.3.js' });
    assert.ok(builtMg.manifest.permissions.network.includes('*.migu.cn'), '咪咕的 CDN 默认白名单覆盖了搜索接口的域名');
    const pluginMg = loadPlugin(builtMg.indexJs, { network: builtMg.manifest.permissions.network, transport: platformTransport() });
    const page = await pluginMg.fresh().call('search', { query: '晴天 周杰伦', type: 'track', limit: 3 });
    assert.deepEqual(page.items.map(item => item.title), ['晴天 周杰伦\u00a0(Live) [酷我]', '晴天 周杰伦 [酷狗]', '晴天 周杰伦 [QQ]']);
    const mg = await pluginMg.fresh().call('search', { query: '晴天 周杰伦', type: 'track', limit: 50 });
    const mine = mg.items.filter(item => item.title.endsWith('[咪咕]'));
    assert.deepEqual(mine.map(item => item.title), ['晴天 周杰伦 [咪咕]', '晴天 周杰伦 2 [咪咕]']);
    const info = musicInfoOf(mine[0]);
    assert.equal(info.songmid, '3790007');
    assert.equal(info.copyrightId, '60054701923');
    assert.equal(info.albumId, '8592');
    assert.equal(info.interval, '04:29');
    assert.equal(info.lrcUrl, 'https://d.musicapp.migu.cn/l.lrc');
    assert.equal(info.mrcUrl, 'https://d.musicapp.migu.cn/m.mrc');
    assert.deepEqual(info.types, [{ type: '128k', size: '4.12 MiB' }, { type: '320k', size: '10.29 MiB' }, { type: 'flac', size: '30.07 MiB' }, { type: 'flac24bit', size: '0 B' }]);
    assert.equal(mine[0].artworkUrl, 'https://d.musicapp.migu.cn/data/oss/1.webp');
    assert.equal(mine[1].artworkUrl, 'https://d.musicapp.migu.cn/2.webp');
    assert.deepEqual(server.failures, []);
  });

  await test('stream：音质映射 + 手机端运行环境的各项证据', async () => {
    const { url, evidence } = await streamEvidence('wy:347230', 'lossless');
    assert.equal(url, `${BASE}/audio/347230.wav`);
    assert.equal(evidence.type, 'flac');
    assert.equal(evidence.source, 'wy');
    assert.equal(evidence.interval, null);
    assert.equal(evidence.env, 'mobile');
    assert.equal(evidence.version, '2.0.0');
    assert.equal(evidence.thisIsLx, true);
    assert.equal(evidence.scriptName, '测试音源');
    assert.equal(evidence.scriptVersion, 'v1.2.3');
    assert.equal(evidence.initType, 'application/json');
    assert.equal(evidence.initBody, '{"hello":"世界","n":1}');
    assert.equal(evidence.globals, 'undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined');
    assert.equal(evidence.noZlib, true);
    assert.equal(evidence.frozen, true);
  });

  await test('stream：utils.crypto 与手机端语义一致', async () => {
    const { evidence } = await streamEvidence('wy:347230', 'high');
    assert.equal(evidence.aesCbc, expectedAesCbc);
    assert.equal(evidence.aesEcb, expectedAesEcb);
    assert.equal(evidence.aesBadMode, 'Binary encoding is not supported for input strings');
    assert.equal(evidence.random, '8 Uint8Array string');
    assert.equal(evidence.rsa, expectedRsa);
    assert.equal(evidence.rsaType, 'Uint8Array');
    assert.equal(evidence.md5, md5('lx2lekis'));
    assert.equal(evidence.md5Chinese, md5('你好'));
    assert.equal(evidence.md5NonString, 'param required a string');
  });

  await test('stream：utils.buffer 与手机端语义一致（进出都是 Uint8Array）', async () => {
    const { evidence } = await streamEvidence('wy:347230', 'high');
    assert.equal(evidence.bufUtf8, Buffer.from('中文ab').toString('hex'));
    assert.equal(evidence.bufHex, '中');
    assert.equal(evidence.bufB64, '人');
    assert.equal(evidence.bufBinaryErr, 'Binary encoding is not supported for input strings');
    assert.equal(evidence.bufBinarySame, 3);
    assert.equal(evidence.bufArr, '00ff10');
    assert.equal(evidence.fromType, 'Uint8Array');
    assert.match(evidence.bufBadInput, /^Input is not a valid buffer/);
  });

  await test('stream：setTimeout / clearTimeout', async () => {
    const { evidence } = await streamEvidence('wy:347230', 'high');
    assert.equal(evidence.timer, true);
    assert.equal(evidence.cleared, 'cleared');
    assert.equal(evidence.timerBad, 'callback required a function');
  });

  await test('stream：lx.request 与手机端 RN 的 handleRequestData 一致', async () => {
    const { evidence } = await streamEvidence('wy:347230', 'high');
    assert.equal(evidence.post, 'application/json {"a":1,"b":"中"}');
    assert.equal(evidence.form, 'application/x-www-form-urlencoded a=1&b=%E4%B8%AD%E6%96%87%20%26');
    assert.equal(evidence.raw, 'text/plain plain text');
    assert.equal(evidence.quirk, JSON.stringify('{"a":1}'));
    assert.equal(evidence.get, `GET ${MOBILE_UA} application/json t1`);
    assert.equal(evidence.getKeys, 'body,headers,statusCode,statusMessage');
    assert.equal(evidence.redirect, '200 redirected.wav');
    assert.equal(evidence.text, 'string plain text body');
    assert.equal(evidence.status403, '403 object');
    assert.equal(evidence.binary, 'Buffer 000102030405 256');
    assert.equal(evidence.timeout, 'ETIMEDOUT');
    assert.equal(evidence.denied, true);
  });

  await test('stream：各平台音质映射（受脚本声明的音质约束）', async () => {
    assert.equal((await streamEvidence('wy:1', 'high')).evidence.type, '320k');
    assert.equal((await streamEvidence('wy:1', 'low')).evidence.type, '128k');
    assert.equal((await streamEvidence('kw:226580353', 'lossless')).evidence.type, '128k');
    assert.equal((await streamEvidence('tx:0039MnYb0qxYhV', 'lossless')).evidence.type, 'flac24bit');
    assert.equal((await streamEvidence('kg:' + 'A'.repeat(32), 'lossless')).url, `${BASE}/audio/${'A'.repeat(32)}.wav`);
  });

  await test('stream：脚本报错 → Lekis 的结构化错误码', async () => {
    await assert.rejects(streamEvidence('wy:fail', 'high'), error => code(error) === 'unavailable' && /测试失败/.test(error.message));
    await assert.rejects(streamEvidence('wy:vip', 'high'), error => code(error) === 'signIn');
    await assert.rejects(streamEvidence('wy:rate', 'high'), error => code(error) === 'rateLimited');
  });

  await test('stream：同步返回 / 回环明文地址', async () => {
    assert.equal((await streamEvidence('wy:sync', 'high')).url, `${BASE}/audio/sync.wav`);
    assert.equal((await streamEvidence('wy:http-only', 'high')).url, `${BASE}/audio/http-only.wav`);
  });

  await test('脚本声明里没有的平台 / 无法识别的 ID → unsupported', async () => {
    const [track] = await searchRef('tx:1');
    const B = loadInternals(['lx2_legacyMusicInfo', 'lx2_encodeTrackId']);
    const mgId = B.lx2_encodeTrackId('mg', B.lx2_legacyMusicInfo('mg', { songmid: '600902000006234456', copyrightId: '600902000006234456' }));
    await assert.rejects(plugin.fresh().call('stream', { id: mgId, quality: 'high' }), error => code(error) === 'unsupported' && /咪咕/.test(error.message));
    await assert.rejects(plugin.fresh().call('stream', { id: 'not-a-track', quality: 'high' }), error => code(error) === 'unsupported' && /无法识别/.test(error.message));
  });

  await test('连续多次调用（每次都是全新上下文）', async () => {
    for (let round = 0; round < 3; round++) {
      assert.equal((await streamEvidence('wy:347230', 'high')).evidence.md5, md5('lx2lekis'));
    }
  });

  await test('gz_ 压缩脚本 + 旧版「数组即音质」声明', async () => {
    const legacy = `/**\n * @name 旧版测试源\n * @version 0.9\n */\nconst { EVENT_NAMES, on, send } = globalThis.lx\non(EVENT_NAMES.request, ({ action, info }) => {\n  if (action !== 'musicUrl') return Promise.reject(new Error('unknown'))\n  return Promise.resolve('${BASE}/audio/' + info.musicInfo.songmid + '-' + info.type + '.wav')\n})\nsend(EVENT_NAMES.inited, { status: true, openDevTools: false, sources: { kg: ['128k', '320k'], wy: ['128k'] } })\n`;
    const packed = 'gz_' + deflateSync(Buffer.from(legacy, 'utf8')).toString('base64');
    const packedBuilt = buildPlugin(packed, { fileName: '旧版测试源.js' });
    assert.equal(packedBuilt.report.packed, true);
    assert.equal(packedBuilt.report.isLx, true);
    assert.equal(packedBuilt.report.header.name, '旧版测试源');
    const packedPlugin = loadPlugin(packedBuilt.indexJs, { network: ['127.0.0.1'] });
    const [track] = (await packedPlugin.fresh().call('search', { query: 'kg:' + 'B'.repeat(32), type: 'track', limit: 5 })).items;
    const result = await packedPlugin.fresh().call('stream', { id: track.id, quality: 'lossless' });
    assert.equal(result.url, `${BASE}/audio/${'B'.repeat(32)}-320k.wav`);
  });

  await test('脚本有语法错误 → setup 错误', async () => {
    const broken = buildPlugin('/**\n * @name 坏脚本\n */\nconst { on } = globalThis.lx\non(EVENT_NAMES.request => {}\n', { fileName: 'bad.js' });
    await assert.rejects(loadPlugin(broken.indexJs, { network: [] }).fresh().call('search', { query: 'wy:1', type: 'track' }), error => code(error) === 'setup' && /加载失败/.test(error.message));
  });

  await test('脚本始终不 send(inited) → setup 错误（带超时说明）', async () => {
    const never = buildPlugin('/**\n * @name 不初始化\n */\nconst { EVENT_NAMES, on } = globalThis.lx\non(EVENT_NAMES.request, () => Promise.resolve("https://example.com/a.mp3"))\n', { fileName: 'never.js', initTimeoutMs: 600 });
    await assert.rejects(loadPlugin(never.indexJs, { network: [] }).fresh().call('search', { query: 'wy:1', type: 'track' }), error => code(error) === 'setup' && /没有完成初始化/.test(error.message));
  });

  await test('初始化时请求了未授权域名 → setup 错误并指出域名', async () => {
    const denied = `/**\n * @name 缺域名\n */\nconst { EVENT_NAMES, request, on, send } = globalThis.lx\non(EVENT_NAMES.request, () => Promise.resolve('https://example.com/a.mp3'))\nrequest('https://not-allowed.example/api/init', {}, (err) => {\n  if (err) throw err\n  send(EVENT_NAMES.inited, { sources: { wy: { type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } } })\n})\n`;
    const deniedBuilt = buildPlugin(denied, { fileName: 'denied.js', initTimeoutMs: 800 });
    await assert.rejects(loadPlugin(deniedBuilt.indexJs, { network: [] }).fresh().call('search', { query: 'wy:1', type: 'track' }), error => code(error) === 'setup' && /not-allowed\.example/.test(error.message));
  });

  await test('带平台搜索扩展时 search 返回真实结果', async () => {
    const providers = `({ wy: (query, limit) => new Promise((resolve, reject) => lx.request(${JSON.stringify(BASE + '/api/search?q=')} + encodeURIComponent(query), {}, (err, resp) => err ? reject(err) : resolve(resp.body.data.map(item => Object.assign(item, { source: 'wy' }))))) })`;
    const providerPlugin = loadPlugin(buildPlugin(fixtureA, { fileName: '测试音源.js', searchProviders: providers }).indexJs, { network });
    const page = await providerPlugin.fresh().call('search', { query: '晴天', type: 'track', limit: 20 });
    assert.equal(page.items.length, 3);
    // 自带的搜索扩展优先于内置搜索；结果同样带平台名
    assert.equal(page.items[0].title, '歌曲 晴天 1 [网易云]');
    assert.deepEqual(page.items[0].artists, ['歌手1']);
    assert.equal(page.items[0].durationMs, 201 * 60 * 1000 + 40 * 1000);
    // 播放地址里的非 ASCII 字符按 URL 规则被转义；再后面的 #… 是合成脚本附带的证据
    const played = (await providerPlugin.fresh().call('stream', { id: page.items[0].id, quality: 'high' })).url;
    assert.equal(decodeURIComponent(new URL(played.split('#')[0]).pathname), '/audio/晴天-1.wav');
  });

  await test('转换报告会标出手机端没有的 API', () => {
    const desktopOnly = buildPlugin('/**\n * @name 桌面专属\n */\nconst a = fetch("https://x.example/");\nconst b = new XMLHttpRequest();\nwindow.location;\n', { fileName: 'desktop.js' });
    assert.deepEqual(desktopOnly.report.desktopOnlyApis, ['fetch()', 'XMLHttpRequest', 'window.']);
  });

  await test('插件 ID / 名称：英文名去版本号、纯中文名转拼音、名字里的网址清掉', () => {
    const of = (source, fileName, options = {}) => buildPlugin(source, { fileName, ...options }).manifest;
    assert.equal(of('/**\n * @name 六源合一\n */\n', '六源合一1.7.3.js').id, 'lx.liu-yuan-he-yi');
    assert.equal(of('/**\n * @name 六源合一\n */\n', '六源合一1.7.3.js').name, 'LX 六源合一');
    assert.equal(of('/**\n * @name aya音源\n */\n', 'aya音源v1.0.2.js').id, 'lx.aya-yin-yuan');
    assert.equal(of('/**\n * @name 新星澜音乐源\n */\n', 'stellarwave-v0.0.14.js').id, 'lx.stellarwave');
    assert.equal(of('/**\n * @name Hello World\n */\n', 'HelloWorld音源(中秋快乐).js').id, 'lx.hello-world');
    assert.equal(of('/**\n * @name aya `https://t.me/aya_app_tool`\n */\n', 'aya音源v1.0.2.js').name, 'LX aya');
    assert.equal(of('/**\n * @name 屿溪终章\n */\n', '屿溪终章修复V1.js').id, of('/**\n * @name 屿溪终章\n */\n', '随便换个文件名.js').id, 'ID 跟内容走，不跟文件名走');
    assert.equal(of('/**\n * @name 任意\n */\n', 'x.js', { id: 'my-source' }).id, 'lx.my-source');
    assert.equal(of('/**\n * @name 任意\n */\n', 'x.js', { name: '自定义名字' }).name, '自定义名字');
    assert.equal(of('/**\n * @name 幻音音源\n * @homepage https://github.com/\n */\n', '幻音音源 v3.js').homepage, undefined, '只有域名的主页不算主页');
    assert.match(of('/**\n * @name 𠮷𠮷\n */\n', '𠮷𠮷.js').id, /^lx\.source-[0-9a-f]{10}$/, '拼音表和 ASCII 都没有可用字符时才退回哈希');
  });

  await test('zip 文件名可以用中文（只有 manifest.id 必须 ASCII）', () => {
    const tmp = mkdtempSync('/tmp/lx2lekis-zip-');
    try {
      const built = buildPlugin('/**\n * @name 三音源融合\n */\n', { fileName: '三音源融合V9.9.9.js' });
      writePlugin(built, tmp, { zip: true, zipName: built.manifest.name });
      assert.equal(built.manifest.id, 'lx.san-yin-yuan-rong-he');
      assert.ok(existsSync(`${tmp}/LX 三音源融合.zip`));
      assert.ok(existsSync(`${tmp}/lx.san-yin-yuan-rong-he/plugin.json`));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
} finally {
  await server.close();
}

console.log(`\n${passed} 通过，${failed} 失败`);
process.exitCode = failed ? 1 : 0;
