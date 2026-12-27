#!/usr/bin/env node
// 真实宿主验收：把合成脚本转换成插件，交给 lekis-probe（包着真实的 lekis-plugin-host
// QuickJS 运行时，带 127.0.0.1 mock 服务器，其余网络一律封锁）执行，再核对结果。
//
//   node test/run-host.mjs            # 默认使用 ../probe/target/debug/lekis-probe
//   LEKIS_PROBE=/path/to/lekis-probe node test/run-host.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants, createCipheriv, createHash, generateKeyPairSync, publicEncrypt } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlugin, writePlugin } from '../bin/lx2lekis.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROBE = process.env.LEKIS_PROBE || resolve(HERE, '..', 'probe', 'target', 'debug', 'lekis-probe');
const MOBILE_UA = 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.100 Safari/537.36';

if (!existsSync(PROBE)) {
  console.error(`找不到 lekis-probe：${PROBE}\n先在 probe 目录里执行 cargo build，或用 LEKIS_PROBE 指定路径。`);
  process.exit(1);
}

let passed = 0;
let failed = 0;
async function test(title, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${title}`);
  } catch (error) {
    failed++;
    console.log(`  ✗ ${title}\n      ${String(error && error.stack ? error.stack : error).split('\n').join('\n      ')}`);
  }
}

/** 跑一次 probe：--json 模式下 stdout 是一个 JSON 文档。 */
function probe(args, { allowedExit = [0] } = {}) {
  const run = spawnSync(PROBE, [...args, '--json'], { encoding: 'utf8', timeout: 240000, maxBuffer: 64 * 1024 * 1024 });
  if (run.error) throw run.error;
  if (!allowedExit.includes(run.status)) throw new Error(`probe 退出码 ${run.status}\n${run.stderr}`);
  const start = run.stdout.indexOf('{');
  if (start < 0) throw new Error(`probe 没有输出 JSON\n${run.stderr}`);
  return { report: JSON.parse(run.stdout.slice(start)), stderr: run.stderr };
}

const freePort = () =>
  new Promise((done, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });

/** 按参数在 probe 的结果里找到对应的那一次调用。key 就是传给 probe 的参数，如 search:wy:347230、stream:<id>:high。 */
const entryOf = (report, key) => {
  const colon = key.indexOf(':');
  const call = key.slice(0, colon);
  const arg = key.slice(colon + 1);
  const quality = call === 'stream' ? arg.slice(arg.lastIndexOf(':') + 1) : '';
  const id = call === 'stream' ? arg.slice(0, arg.lastIndexOf(':')) : arg;
  const entry = report.results.find(item => {
    if (item.call !== call) return false;
    if (call === 'search') return item.params.query === id;
    if (call === 'browse') return item.params.path === arg;
    return item.params.id === id && item.params.quality === quality;
  });
  assert.ok(entry, `probe 没有返回 ${key} 的结果`);
  return entry;
};
const ok = (report, key) => {
  const entry = entryOf(report, key);
  if (entry.error) throw new Error(`${key} 报错：${entry.error.code} ${entry.error.message}`);
  return entry.ok;
};
const errorOf = (report, key) => {
  const entry = entryOf(report, key);
  if (!entry.error) throw new Error(`${key} 本该报错，却成功了：${JSON.stringify(entry.ok).slice(0, 200)}`);
  return entry.error;
};
const evidenceOf = url => JSON.parse(Buffer.from(String(url).split('#')[1], 'base64url').toString('utf8'));
const streamUrl = value => (typeof value === 'string' ? value : value.url);

const work = mkdtempSync(join(tmpdir(), 'lx2lekis-host-'));
try {
  const port = await freePort();
  const BASE = `http://127.0.0.1:${port}`;
  console.log(`真实宿主验收（probe: ${PROBE}，mock 端口 ${port}）`);

  const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaSpki = keyPair.publicKey.export({ type: 'spki', format: 'pem' });
  const fixture = readFileSync(join(HERE, 'fixtures', 'fake-source.js'), 'utf8').replaceAll('__BASE__', BASE).replaceAll('__RSA_KEY__', rsaSpki.replace(/\n/g, '\\n'));
  const built = buildPlugin(fixture, { fileName: '测试音源 v1.2.3.js' });
  const pluginDir = writePlugin(built, work, { force: true });
  const base = [pluginDir, `--port=${port}`];

  const expectedAesCbc = (() => {
    const cipher = createCipheriv('aes-128-cbc', Buffer.from('0123456789abcdef'), Buffer.from('fedcba9876543210'));
    return Buffer.concat([cipher.update(Buffer.from('你好，lx')), cipher.final()]).toString('hex');
  })();
  const expectedAesEcb = (() => {
    const cipher = createCipheriv('aes-128-ecb', Buffer.from('0123456789abcdef'), null);
    return Buffer.concat([cipher.update(Buffer.from('0123456789abcdef', 'hex')), cipher.final()]).toString('hex');
  })();
  const expectedRsa = publicEncrypt({ key: rsaSpki, padding: constants.RSA_NO_PADDING }, Buffer.concat([Buffer.alloc(256 - Buffer.byteLength('lx2lekis-rsa-test')), Buffer.from('lx2lekis-rsa-test')])).toString('hex');
  const md5 = text => createHash('md5').update(text, 'utf8').digest('hex');

  // ---- 基线：Lekis 给插件的原始全局里没有哪些东西 --------------------------------
  console.log('\n基线');
  await test('Lekis 原生上下文：没有 setTimeout / fetch / XMLHttpRequest / lx', () => {
    const { report } = probe(['globals']);
    const names = report.globals;
    for (const name of ['setTimeout', 'clearTimeout', 'fetch', 'XMLHttpRequest', 'lx', 'Buffer', 'URL', 'TextEncoder', 'setInterval', 'window', 'document']) assert.ok(!names.includes(name), `原生上下文不该有 ${name}`);
    for (const name of ['console', 'host', 'PluginError', 'eval', 'atob', 'btoa', 'performance', 'queueMicrotask']) assert.ok(names.includes(name), `原生上下文应当有 ${name}`);
    console.log(`      （原生全局 ${names.length} 个）`);
  });

  // ---- 合成脚本：搜索 -------------------------------------------------------------
  console.log('\n合成脚本（转换后）');
  const refs = ['wy:347230', 'wy:1', 'wy:fail', 'wy:vip', 'wy:rate', 'wy:sync', 'wy:http-only', 'kw:226580353', 'tx:0039MnYb0qxYhV', 'kg:' + 'A'.repeat(32)];
  const search = probe([...base, ...refs.map(ref => `search:${ref}`), 'search:晴天 周杰伦', 'search:mg:600902000006234456'], { allowedExit: [0, 2] }).report;
  const ids = Object.fromEntries(refs.map(ref => [ref, ok(search, `search:${ref}`).items[0].id]));
  const searched = {};

  await test('search：歌曲链接 / 平台:ID → 可直接播放的曲目（通过宿主的字段校验）', () => {
    const page = ok(search, 'search:wy:347230');
    assert.equal(page.items.length, 1);
    assert.match(page.items[0].id, /^lx1\.wy\.[A-Za-z0-9_-]+$/);
    assert.equal(page.items[0].title, '网易云音乐 347230');
    assert.deepEqual(page.items[0].artists, []);
  });
  await test('search：关键词 → 酷我 / 酷狗 / QQ / 网易云同时搜，按名次轮流排列（平台搜索接口由 mock 代答）', () => {
    const page = ok(search, 'search:晴天 周杰伦');
    assert.deepEqual(
      page.items.map(item => item.title),
      // probe 的 mock 每个平台只造了一条结果
      ['晴天 周杰伦\u00a0(Live) [酷我]', '晴天 周杰伦 [酷狗]', '晴天 周杰伦 [QQ]', '晴天 周杰伦 [网易云]'],
    );
    assert.deepEqual(page.items[3].artists, ['歌手甲', '歌手乙']);
    assert.equal(page.items[3].durationMs, 269000);
    assert.equal(page.items[3].artworkUrl, 'https://p3.music.126.net/x==/1.jpg');
    assert.equal(page.items[1].artworkUrl, 'https://imge.kugou.com/stdmusic/240/a.jpg');
    searched.kg = page.items[1].id;
  });
  await test('search：咪咕走 LX 的 jadeite v3 接口，MD5 签名头由 QuickJS 里的垫片算出（mock 重算校验）', () => {
    const anchor = "kg: { name: '酷狗', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac'] },";
    assert.ok(fixture.includes(anchor));
    const builtMg = buildPlugin(fixture.replace(anchor, `${anchor}\n      mg: { name: '咪咕', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k'] },`), { fileName: '测试音源 v1.2.3.js' });
    const dirMg = writePlugin(builtMg, join(work, 'mg'), { force: true });
    const page = ok(probe([dirMg, `--port=${port}`, 'search:晴天 周杰伦'], { allowedExit: [0, 2] }).report, 'search:晴天 周杰伦');
    assert.deepEqual(page.items.map(item => item.title), ['晴天 周杰伦\u00a0(Live) [酷我]', '晴天 周杰伦 [酷狗]', '晴天 周杰伦 [QQ]', '晴天 周杰伦 [网易云]', '晴天 周杰伦 [咪咕]']);
    assert.deepEqual(page.items[4].artists, ['歌手甲']);
    assert.equal(page.items[4].artworkUrl, 'https://d.musicapp.migu.cn/data/oss/1.webp');
  });

  await test('browse：真实 QuickJS 宿主里返回 LX 榜单与歌单目录（无需联网的静态目录）', () => {
    const { report } = probe([...base, 'browse:', 'browse:hot', 'browse:playlists', 'browse:playlists:wy', 'browse:platform:wy', 'browse:unknown'], { allowedExit: [0, 2] });
    const root = ok(report, 'browse:');
    assert.deepEqual(root.items.map(item => [item.kind, item.id]), [
      ['folder', 'hot'], ['folder', 'playlists'], ['folder', 'platform:kw'], ['folder', 'platform:kg'], ['folder', 'platform:tx'], ['folder', 'platform:wy'],
    ]);
    const hot = ok(report, 'browse:hot');
    assert.deepEqual(hot.items.map(item => item.id), ['board:kw:16', 'board:kg:8888', 'board:tx:26', 'board:wy:3778678']);
    const playlists = ok(report, 'browse:playlists');
    assert.deepEqual(playlists.items.map(item => item.id), ['playlists:kw', 'playlists:kg', 'playlists:tx', 'playlists:wy']);
    const wyCats = ok(report, 'browse:playlists:wy');
    assert.ok(wyCats.items.some(item => item.id === 'pllist:wy:' && item.title === '全部'));
    const wy = ok(report, 'browse:platform:wy');
    assert.ok(wy.items.length >= 30);
    assert.equal(wy.items[0].id, 'playlists:wy');
    assert.ok(wy.items.some(item => item.id === 'board:wy:3778678' && item.title === '热歌榜'));
    assert.deepEqual(ok(report, 'browse:unknown'), { items: [] });
  });

  // ---- 合成脚本：播放 ---------------------------------------------------------------
  const qualities = ['lossless', 'high', 'normal', 'low'];
  const stream = probe([...base, ...qualities.map(quality => `stream:${ids['wy:347230']}:${quality}`), `stream:${ids['wy:1']}:high`, `stream:${ids['kw:226580353']}:lossless`, `stream:${ids['tx:0039MnYb0qxYhV']}:lossless`, `stream:${ids['kg:' + 'A'.repeat(32)]}:lossless`, `stream:${searched.kg}:high`, `stream:${ids['wy:fail']}:high`, `stream:${ids['wy:vip']}:high`, `stream:${ids['wy:rate']}:high`, `stream:${ids['wy:sync']}:high`, `stream:${ids['wy:http-only']}:high`, 'stream:not-a-track:high'], { allowedExit: [0, 2] }).report;
  const evidence = quality => evidenceOf(streamUrl(ok(stream, `stream:${ids['wy:347230']}:${quality}`)));
  const high = evidence('high');

  await test('stream：返回 { url }，音质映射正确', () => {
    assert.equal(streamUrl(ok(stream, `stream:${ids['wy:347230']}:lossless`)).split('#')[0], `${BASE}/audio/347230.wav`);
    assert.equal(evidence('lossless').type, 'flac');
    assert.equal(evidence('high').type, '320k');
    assert.equal(evidence('normal').type, '128k');
    assert.equal(evidence('low').type, '128k');
    assert.equal(evidenceOf(streamUrl(ok(stream, `stream:${ids['kw:226580353']}:lossless`))).type, '128k');
    assert.equal(evidenceOf(streamUrl(ok(stream, `stream:${ids['tx:0039MnYb0qxYhV']}:lossless`))).type, 'flac24bit');
    assert.equal(streamUrl(ok(stream, `stream:${ids['kg:' + 'A'.repeat(32)]}:lossless`)).split('#')[0], `${BASE}/audio/${'A'.repeat(32)}.wav`);
  });
  await test('stream：手机端运行环境（env / 冻结 / 没有 Web 全局）', () => {
    assert.equal(high.env, 'mobile');
    assert.equal(high.version, '2.0.0');
    assert.equal(high.thisIsLx, true);
    assert.equal(high.scriptName, '测试音源');
    assert.equal(high.scriptVersion, 'v1.2.3');
    assert.equal(high.globals, 'undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined');
    assert.equal(high.noZlib, true);
    assert.equal(high.frozen, true);
  });
  await test('stream：utils.crypto（AES-CBC / AES-ECB / RSA NoPadding / md5）', () => {
    assert.equal(high.aesCbc, expectedAesCbc);
    assert.equal(high.aesEcb, expectedAesEcb);
    assert.equal(high.aesBadMode, 'Binary encoding is not supported for input strings');
    assert.equal(high.random, '8 Uint8Array string');
    assert.equal(high.rsa, expectedRsa);
    assert.equal(high.rsaType, 'Uint8Array');
    assert.equal(high.md5, md5('lx2lekis'));
    assert.equal(high.md5Chinese, md5('你好'));
    assert.equal(high.md5NonString, 'param required a string');
  });
  await test('stream：utils.buffer（进出都是 Uint8Array）', () => {
    assert.equal(high.bufUtf8, Buffer.from('中文ab').toString('hex'));
    assert.equal(high.bufHex, '中');
    assert.equal(high.bufB64, '人');
    assert.equal(high.bufBinaryErr, 'Binary encoding is not supported for input strings');
    assert.equal(high.bufArr, '00ff10');
    assert.equal(high.fromType, 'Uint8Array');
  });
  await test('stream：setTimeout / clearTimeout（靠宿主的 __mygo_* 钩子驱动）', () => {
    assert.equal(high.timer, true);
    assert.equal(high.cleared, 'cleared');
    assert.equal(high.timerBad, 'callback required a function');
  });
  await test('stream：lx.request 与手机端 RN 的行为一致', () => {
    assert.equal(high.initType, 'application/json');
    assert.equal(high.initBody, '{"hello":"世界","n":1}');
    assert.equal(high.post, 'application/json {"a":1,"b":"中"}');
    assert.equal(high.form, 'application/x-www-form-urlencoded a=1&b=%E4%B8%AD%E6%96%87%20%26');
    assert.equal(high.raw, 'text/plain plain text');
    assert.equal(high.quirk, JSON.stringify('{"a":1}'));
    assert.equal(high.get, `GET ${MOBILE_UA} application/json t1`);
    assert.equal(high.getKeys, 'body,headers,statusCode,statusMessage');
    assert.equal(high.redirect, '200 redirected.wav');
    assert.equal(high.text, 'string plain text body');
    assert.equal(high.status403, '403 object');
    assert.equal(high.binary, 'Buffer 000102030405 256');
    assert.equal(high.timeout, 'ETIMEDOUT');
    assert.equal(high.denied, true);
  });
  await test('搜出来的曲目交给脚本：拿到的是 LX 搜索结果格式的 musicInfo', () => {
    const found = evidenceOf(streamUrl(ok(stream, `stream:${searched.kg}:high`)));
    assert.equal(found.songmid, '333001');
    assert.equal(found.songName, '晴天 周杰伦');
    assert.equal(found.songSinger, '歌手甲');
    // 酷狗的搜索结果里 128k / 320k / flac 都有，Lekis 要 high → 320k
    assert.equal(found.type, '320k');
  });

  await test('stream：脚本报错 → Lekis 的结构化错误码', () => {
    const plain = errorOf(stream, `stream:${ids['wy:fail']}:high`);
    // 宿主把插件的 unavailable / signIn / setup 分别映射成 NotFound / Auth / InvalidArgument
    assert.equal(plain.code, 'NotFound');
    assert.match(plain.message, /测试失败/);
    assert.equal(errorOf(stream, `stream:${ids['wy:vip']}:high`).code, 'Auth');
    assert.equal(errorOf(stream, `stream:${ids['wy:rate']}:high`).code, 'RateLimited');
  });
  await test('stream：同步返回 / 回环明文地址 / 无法识别的 ID', () => {
    assert.equal(streamUrl(ok(stream, `stream:${ids['wy:sync']}:high`)), `${BASE}/audio/sync.wav`);
    assert.equal(streamUrl(ok(stream, `stream:${ids['wy:http-only']}:high`)), `${BASE}/audio/http-only.wav`);
    assert.equal(errorOf(stream, 'stream:not-a-track:high').code, 'Unsupported');
  });
  await test('每次调用都是全新上下文，连续调用结果一致', () => {
    const repeat = probe([...base, `stream:${ids['wy:347230']}:high`, '--repeat=3']).report;
    const values = repeat.results.map(entry => entry.error ? `${entry.error.code}: ${entry.error.message}` : evidenceOf(streamUrl(entry.ok)).md5);
    assert.deepEqual(values, [md5('lx2lekis'), md5('lx2lekis'), md5('lx2lekis')]);
  });

  // ---- 异常脚本 -------------------------------------------------------------------
  console.log('\n异常脚本');
  const write = (name, source, options = {}) => writePlugin(buildPlugin(source, { fileName: name, ...options }), work, { force: true });

  await test('脚本始终不 send(inited) → setup 错误（带超时说明）', () => {
    const dir = write('never.js', '/**\n * @name 不初始化\n */\nconst { on } = globalThis.lx\non(lx.EVENT_NAMES.request, () => Promise.resolve(\'https://example.com/a.mp3\'))\n', { initTimeoutMs: 3000 });
    const error = errorOf(probe([dir, `--port=${port}`, 'search:wy:1'], { allowedExit: [0, 2] }).report, 'search:wy:1');
    assert.equal(error.code, 'InvalidArgument');
    assert.match(error.message, /3 秒内没有调用 lx\.send/);
  });
  await test('脚本有语法错误 → setup 错误', () => {
    const dir = write('broken.js', '/**\n * @name 语法错误\n */\nconst { on = = globalThis.lx\n');
    const error = errorOf(probe([dir, `--port=${port}`, 'search:wy:1'], { allowedExit: [0, 2] }).report, 'search:wy:1');
    assert.equal(error.code, 'InvalidArgument');
    assert.match(error.message, /加载失败/);
  });
  await test('初始化时请求了未授权域名 → setup 错误并指出域名', () => {
    const dir = write('denied.js', '/**\n * @name 缺域名\n */\nconst { EVENT_NAMES, request, on, send } = globalThis.lx\non(EVENT_NAMES.request, () => Promise.resolve(\'https://example.com/a.mp3\'))\nrequest(\'https://not-allowed.example/api/init\', {}, (err) => {\n  if (err) throw err\n  send(EVENT_NAMES.inited, { sources: { wy: { type: \'music\', actions: [\'musicUrl\'], qualitys: [\'128k\'] } } })\n})\n', { cdn: 'none', network: [] });
    const { report } = probe([dir, `--port=${port}`, 'search:wy:1'], { allowedExit: [0, 2] });
    const error = errorOf(report, 'search:wy:1');
    assert.equal(error.code, 'InvalidArgument');
    assert.match(error.message, /not-allowed\.example/);
    // 没有碰到任何真实网络：probe 的传输层只记录了被拦下的那一次尝试
    assert.ok(report.hits.every(hit => /not-allowed\.example/.test(hit)), JSON.stringify(report.hits));
  });
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`\n${passed} 通过，${failed} 失败`);
process.exitCode = failed ? 1 : 0;
