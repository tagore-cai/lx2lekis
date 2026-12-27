#!/usr/bin/env node
// 启动测试 + 定稿转换：把 LX 脚本转换成插件，交给 lekis-probe（真实的 lekis-plugin-host QuickJS
// 运行时，传输层只放行 127.0.0.1 上的 mock 服务）断网启动，边跑边收集它要访问的域名，
// 再把域名补进白名单重新生成，直到不再出现新域名为止。最后得到的插件白名单是「断网条件下
// 能探明的全部域名」，可以直接装进 Lekis。
//
//   node bin/boot-test.mjs <脚本目录或 .js> [--out 报告.json] [--plugins 输出目录] [--zip]
//                                   [--timeout=12] [--probe=<lekis-probe 路径>]
//
// 全程不访问任何真实的音源 / 音乐平台服务器：除 mock 以外的请求在传输层被拦截并记录。
// 之所以只能逐轮去探：Lekis 只放行白名单域名，混淆脚本把域名藏在字符串表里，静态看不到。
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ADAPTER_VERSION, buildPlugin, platformsOfSearch, writePlugin } from './lx2lekis.mjs';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const NAME_OF_PLATFORM = { kw: '酷我音乐', kg: '酷狗音乐', tx: 'QQ音乐', wy: '网易云音乐', mg: '咪咕音乐' };
// 试解析用的引用带上歌名 / 歌手：很多聚合脚本的后端要靠它们去搜，不带的话走不到发请求那一步。
// 断网之下 ID 对不对无所谓，反正请求都会被拦下。
// 关键词搜索用的是垫片内置的平台搜索接口，断网时由 probe 的 mock 代答，所以能真的走通。
const PROBE_REFS = {
  wy: 'wy:186016 晴天 - 周杰伦',
  tx: 'tx:0039MnYb0qxYhV 晴天 - 周杰伦',
  kg: 'kg:' + 'A'.repeat(32) + ' 晴天 - 周杰伦',
  kw: 'kw:226580353 晴天 - 周杰伦',
  mg: 'mg:600902000006234456 晴天 - 周杰伦',
};
const STREAM_ORDER = ['wy', 'tx', 'kg', 'kw', 'mg'];
const MAX_ROUNDS = 6;

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith('.')) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (/\.js$/i.test(entry) || entry === 'index') out.push(path);
  }
  return out.sort();
}

const hostOf = url => {
  const match = /^[a-z]+:\/\/([^/?#]+)/i.exec(String(url));
  if (!match) return '';
  return match[1].replace(/^[^@]*@/, '').replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1').toLowerCase();
};
const loopback = host => ['127.0.0.1', 'localhost', '::1'].includes(host);
const tidy = message =>
  String(message)
    .replace(/^插件 [\w.-]+ 的 \w+：/, '')
    .replace(/ at (?:lx2_|eval \(native\)|<eval>)[\s\S]*$/, '')
    .replace(/\s+/g, ' ')
    .trim();

async function bootTest(file, { probe, timeout, initTimeoutMs, pluginsDir, zip, usedIds }) {
  const source = readFileSync(file, 'utf8');
  const fileName = basename(file);
  const first = buildPlugin(source, { fileName, initTimeoutMs });
  const row = {
    file,
    name: first.report.name,
    id: first.manifest.id,
    scriptVersion: first.report.header.version,
    obfuscated: first.report.obfuscated,
    looksLikeLx: first.report.isLx,
    staticPlatforms: first.report.platforms,
    staticNetwork: first.manifest.permissions.network,
    desktopOnlyApis: first.report.desktopOnlyApis,
    loaded: false,
    loadError: '',
    inited: false,
    platforms: [],
    rounds: 0,
    hosts: [],
    plainHttpHosts: [],
    addedHosts: [],
    network: [],
    search: null,
    streams: {},
    notes: [],
    dir: '',
  };
  const work = mkdtempSync(join(tmpdir(), 'lx2lekis-boot-'));
  const execute = async args => {
    try {
      const { stdout } = await run(probe, [...args, '--port=0', `--timeout=${timeout}`, '--json'], { maxBuffer: 64 * 1024 * 1024, timeout: (timeout + 30) * 1000 });
      return { report: JSON.parse(stdout.slice(stdout.indexOf('{'))) };
    } catch (error) {
      const stdout = String(error.stdout || '');
      if (stdout.includes('{')) return { report: JSON.parse(stdout.slice(stdout.indexOf('{'))) };
      return { failure: String(error.stderr || error.message).trim() };
    }
  };
  /** 汇总域名，并按需把定稿的插件写到输出目录。 */
  const finish = network => {
    row.addedHosts = row.hosts.filter(host => !row.staticNetwork.includes(host));
    const finalNetwork = new Set(network || row.staticNetwork);
    for (const host of row.hosts) finalNetwork.add(host);
    if (pluginsDir && row.loaded) {
      const options = { fileName, network: [...finalNetwork], platforms: row.platforms.length ? row.platforms : undefined };
      let built = buildPlugin(source, options);
      // 两个脚本推出同一个 ID 时（比如同一个音源的两个版本），给后者加内容哈希后缀
      if (usedIds.has(built.manifest.id)) built = buildPlugin(source, { ...options, id: `${built.manifest.id.slice(3)}-${createHash('sha1').update(source, 'utf8').digest('hex').slice(0, 6)}` });
      usedIds.add(built.manifest.id);
      row.id = built.manifest.id;
      row.dir = writePlugin(built, pluginsDir, { zip, force: true });
      row.network = built.manifest.permissions.network;
    } else {
      row.network = Array.from(finalNetwork).sort();
    }
    return row;
  };
  try {
    const network = new Set(row.staticNetwork);
    for (; row.rounds < MAX_ROUNDS; row.rounds++) {
      const built = buildPlugin(source, { fileName, initTimeoutMs, network: [...network] });
      const dir = writePlugin(built, work, { force: true });
      const hosts = new Set(row.hosts);
      const plainOnly = new Set(row.plainHttpHosts);
      const collect = report => {
        for (const line of report.logs || []) {
          // 垫片在被 Lekis 拒绝、或接口只有明文 http 时会把域名写进日志
          const denied = /域名「([^」]+)」被 Lekis 拒绝/.exec(line.message);
          if (denied) hosts.add(denied[1].toLowerCase());
          const plain = /域名「([^」]+)」的接口只有明文 http/.exec(line.message);
          if (plain) plainOnly.add(plain[1].toLowerCase());
        }
        // 过了权限检查、被 probe 传输层拦下的请求
        for (const hit of report.hits || []) {
          const host = hostOf(hit.split(' -> ')[0].replace(/^[A-Z]+\s+/, ''));
          if (host && !loopback(host)) hosts.add(host);
        }
      };

      const firstRun = await execute([dir, 'search:lx2lekis-probe']);
      if (!firstRun.report) {
        const reason = /load failed: (.*)/.exec(firstRun.failure);
        row.loadError = `宿主拒绝加载：${tidy(reason ? reason[1] : firstRun.failure).slice(0, 300)}`;
        return finish();
      }
      row.loaded = true;
      collect(firstRun.report);
      const search = firstRun.report.results[0];
      row.search = search.error ? { code: search.error.code, message: tidy(search.error.message).slice(0, 400) } : { ok: true, platforms: [] };
      const message = search.error ? search.error.message : '';
      // 搜索结果（或搜不到时的报错）里带着脚本在运行时支持的平台
      const platforms = platformsOfSearch(search);
      if (platforms) {
        row.inited = true;
        row.platforms = platforms;
        row.search.platforms = platforms;
        if (!search.error && row.search.ok) row.search.items = search.ok.items.length;
      } else if (/加载失败/.test(message)) {
        row.loaded = false;
        row.loadError = tidy(message).slice(0, 300);
        return finish();
      } else {
        row.notes.push(`${/没有完成初始化/.test(message) ? '初始化未完成' : 'search 异常'}：${tidy(message).slice(0, 300)}`);
        row.hosts = Array.from(hosts).sort();
        row.plainHttpHosts = Array.from(plainOnly).sort();
        return finish();
      }

      const calls = STREAM_ORDER.filter(platform => row.platforms.includes(platform)).map(platform => `stream:${PROBE_REFS[platform]}:high`);
      if (calls.length) {
        const secondRun = await execute([dir, ...calls]);
        if (secondRun.report) {
          collect(secondRun.report);
          for (const entry of secondRun.report.results) {
            const platform = Object.keys(PROBE_REFS).find(key => entry.params.id.startsWith(PROBE_REFS[key]));
            if (entry.error) {
              row.streams[platform] = { code: entry.error.code, message: tidy(entry.error.message).slice(0, 300) };
              continue;
            }
            // 断网下仍拿到地址，说明脚本没联网就返回了；这个域名同样要在白名单里，否则 Lekis 拒绝播放
            const url = typeof entry.ok === 'string' ? entry.ok : entry.ok.url;
            const host = hostOf(String(url).split('#')[0]);
            row.streams[platform] = { ok: true, host };
            if (host && !loopback(host)) hosts.add(host);
          }
        }
      }
      row.hosts = Array.from(hosts).sort();
      row.plainHttpHosts = Array.from(plainOnly).sort();
      // 这一轮没有冒出新域名就收敛了
      const fresh = row.hosts.filter(host => !network.has(host));
      if (!fresh.length) break;
      for (const host of fresh) network.add(host);
    }
    return finish(network);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const [key, inline] = argv[i].slice(2).split('=');
      if (key === 'zip') flags[key] = true;
      else flags[key] = inline !== undefined ? inline : argv[++i];
    } else positional.push(argv[i]);
  }
  const target = positional[0];
  if (!target || !existsSync(target)) return usage('需要一个脚本文件或目录');
  const probe = resolve(flags.probe || join(HERE, '..', 'probe', 'target', 'debug', 'lekis-probe'));
  if (!existsSync(probe)) return usage(`找不到 lekis-probe（${probe}），请先编译，或用 --probe= 指定`);
  const files = statSync(target).isDirectory() ? walk(target) : [resolve(target)];
  const timeout = Number(flags.timeout) || 12;
  const pluginsDir = flags.plugins ? resolve(flags.plugins) : '';
  const zip = 'zip' in flags;
  const rows = [];
  const usedIds = new Set();
  // 每个 probe 进程各占一个随机端口的 mock 服务，可以并发
  const queue = files.slice();
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let file; (file = queue.shift()); ) {
        const started = Date.now();
        const row = await bootTest(file, { probe, timeout, initTimeoutMs: 6000, pluginsDir, zip, usedIds });
        row.seconds = Math.round((Date.now() - started) / 100) / 10;
        rows.push(row);
        console.error(
        `${row.loaded && row.inited ? '✓' : '✗'} ${basename(file).padEnd(40)} ${String(row.seconds).padStart(5)}s  第 ${row.rounds + 1} 轮收敛，域名 ${row.network.length} 个  ` +
          (row.search && row.search.ok ? `关键词搜索 → ${row.search.items} 条（${row.search.platforms.map(platform => NAME_OF_PLATFORM[platform]).join('、')}）` : '关键词搜索不可用'),
      );
      }
    }),
  );
  rows.sort((a, b) => a.file.localeCompare(b.file));

  console.log(['| 脚本 | 加载 | 初始化 | 声明的平台 | 断网时接触到的域名 | 断网下试解析 | 备注 |', '| --- | --- | --- | --- | --- | --- | --- |'].join('\n'));
  for (const row of rows) {
    const hosts = row.hosts.length > 6 ? `${row.hosts.slice(0, 6).join('、')} …（共 ${row.hosts.length} 个）` : row.hosts.join('、') || '-';
    const streams = Object.entries(row.streams).map(([platform, result]) => `${platform}:${result.ok ? `→${result.host}` : result.code}`).join('  ') || '-';
    const notes = [row.loadError, ...row.notes, row.plainHttpHosts.length ? `脚本以明文 http 访问的接口：${row.plainHttpHosts.join('、')}（断网下验证不了能否升级 https）` : ''].filter(Boolean).join('；') || '-';
    console.log(`| ${row.name} | ${row.loaded ? '✓' : '✗'} | ${row.inited ? '✓' : '✗'} | ${row.platforms.map(platform => NAME_OF_PLATFORM[platform]).join('、') || '-'} | ${hosts} | ${streams} | ${notes} |`);
  }
  const ready = rows.filter(row => row.dir).length;
  console.log(
    `\n${rows.length} 个脚本：加载成功 ${rows.filter(row => row.loaded).length} 个，初始化成功 ${rows.filter(row => row.inited).length} 个` +
      (pluginsDir ? `；已生成插件 ${ready} 个 → ${pluginsDir}` : '。加 --plugins <目录> 可连同探明白的白名单一起生成插件') +
      '。',
  );
  if (flags.out) {
    writeFileSync(resolve(flags.out), JSON.stringify({ generatedAt: new Date().toISOString(), adapter: `lx2lekis ${ADAPTER_VERSION}`, rows }, null, 2) + '\n');
    console.log(`详细报告：${resolve(flags.out)}`);
  }
  return 0;
}

function usage(message) {
  if (message) console.error(`错误：${message}\n`);
  console.error('用法：node bin/boot-test.mjs <脚本目录或 .js> [--out 报告.json] [--plugins 输出目录] [--zip] [--timeout=12] [--probe=<lekis-probe>]');
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
