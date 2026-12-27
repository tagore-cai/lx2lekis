#!/usr/bin/env node
// 真实联网测试：对定稿插件发起真实的解析请求（stream），再对返回的播放地址取开头 64 KB 做探测，
// 回答「这个音源现在到底能不能出声」。
//
// 注意：和 boot-test 不同，这条命令会真的访问音源脚本背后的服务器和各音乐平台。默认一次只跑一个插件、
// 每首歌只解析一次，尽量少发请求。
//
//   node bin/live-test.mjs <插件目录> [--refs "wy:186016 晴天 - 周杰伦,tx:0039MnYb0qxYhV 晴天 - 周杰伦"]
//                                 [--keyword "晴天 周杰伦"] [--quality high] [--only 关键字] [--fix-network]
//                                 [--concurrency 1] [--timeout 45] [--out 报告.json] [--probe=<lekis-probe>] [--port=N]
//
// --keyword：先调插件自己的关键词搜索（和 Lekis 播放器、换源走的是同一条路），每个平台取第一条结果再解析，
// 等于把「搜 → 播」整条链路都过一遍；给了它就忽略 --refs。
// --fix-network：解析途中又冒出没放行的域名时，把它补进该插件的 plugin.json（和 zip）再重跑一次。
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { makeZip } from './lx2lekis.mjs';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REFS = ['wy:186016 晴天 - 周杰伦', 'tx:0039MnYb0qxYhV 晴天 - 周杰伦'];
// Lekis 播放器发请求用的 UA（lekis-playback/src/decode/url_source.rs），探测时用它才和真实播放一致
const LEKIS_UA = 'Lekis/0.1 (playback)';
const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const hostOf = url => {
  const match = /^[a-z]+:\/\/([^/?#]+)/i.exec(String(url));
  if (!match) return '';
  return match[1].replace(/^[^@]*@/, '').replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1').toLowerCase();
};
const tidy = message =>
  String(message)
    .replace(/^插件 [\w.-]+ 的 \w+：/, '')
    .replace(/ at (?:lx2_|eval \(native\)|<eval>)[\s\S]*$/, '')
    .replace(/\s+/g, ' ')
    .trim();

/** 看响应体开头像不像音频。 */
function audioKind(bytes) {
  if (bytes.length < 12) return bytes.length === 0 ? 'empty' : 'too-short';
  const tag = (start, end) => bytes.subarray(start, end).toString('latin1');
  if (tag(0, 3) === 'ID3') return 'mp3';
  // MPEG 音频帧同步字：11111111 111 VV LL P，版本 / 层级不能是保留值
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x18) !== 0x08 && (bytes[1] & 0x06) !== 0) return 'mp3';
  if (tag(0, 4) === 'fLaC') return 'flac';
  if (tag(0, 4) === 'OggS') return 'ogg';
  if (tag(0, 4) === 'RIFF' && tag(8, 12) === 'WAVE') return 'wav';
  if (tag(4, 8) === 'ftyp') return 'm4a';
  if (bytes[0] === 0x30 && bytes[1] === 0x26 && bytes[2] === 0xb2 && bytes[3] === 0x75) return 'wma';
  const head = bytes.subarray(0, 64).toString('utf8').trimStart();
  if (/^[{[]/.test(head)) return 'json(不是音频)';
  if (/^<(?:!doctype|html)/i.test(head)) return 'html(不是音频)';
  return 'unknown';
}

/** 只取开头 64 KB：既够判断格式，也不白 download 整首歌。 */
async function fetchHead(url, userAgent) {
  const started = Date.now();
  const response = await fetch(url, { headers: { Range: 'bytes=0-65535', 'User-Agent': userAgent }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  const reader = response.body.getReader();
  const chunks = [];
  let got = 0;
  try {
    while (got < 65536) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      got += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = Buffer.concat(chunks);
  const range = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(response.headers.get('content-range') || '');
  return {
    status: response.status,
    contentType: (response.headers.get('content-type') || '').split(';')[0],
    totalBytes: range && range[3] !== '*' ? Number(range[3]) : Number(response.headers.get('content-length')) || 0,
    finalHost: hostOf(response.url || url),
    kind: audioKind(bytes),
    ms: Date.now() - started,
  };
}

async function probeAudio(url) {
  const attempts = [];
  // 第一遍用 Lekis 播放器的默认 UA；取不到音频时换桌面浏览器 UA 再试一次，看是不是 CDN 挑 UA
  for (const userAgent of [LEKIS_UA, DESKTOP_UA]) {
    try {
      const result = await fetchHead(url, userAgent);
      attempts.push(result);
      if (playable(result) || userAgent === DESKTOP_UA) return attempts;
    } catch (error) {
      attempts.push({ status: 0, error: String(error.cause?.code || error.message).slice(0, 120) });
      return attempts;
    }
  }
  return attempts;
}

const playable = attempt => !attempt.error && (attempt.status === 200 || attempt.status === 206) && ['mp3', 'flac', 'ogg', 'wav', 'm4a', 'wma'].includes(attempt.kind);

const describe = attempt => {
  if (attempt.error) return `✗ 取不到（${attempt.error}）`;
  if (playable(attempt)) return `✓ ${attempt.kind}${attempt.totalBytes ? ` ${(attempt.totalBytes / 1048576).toFixed(1)}MB` : ''}`;
  if (attempt.status === 200 || attempt.status === 206) return `✗ 返回的不是音频（${attempt.kind}）`;
  return `✗ HTTP ${attempt.status}`;
};

/** Lekis 默认 UA 能取到音频才算数；只有换浏览器 UA 才行的，标成「需要 UA」。 */
const verdictOf = attempts => {
  if (playable(attempts[0])) return describe(attempts[0]);
  if (attempts.length > 1 && playable(attempts[1])) return `△ 换浏览器 UA 才能取到（Lekis 默认 UA：${describe(attempts[0]).slice(2)}）`;
  return describe(attempts[0]);
};

function patchNetwork(dir, hosts) {
  const file = join(dir, 'plugin.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  const network = new Set(manifest.permissions.network);
  let changed = false;
  for (const host of hosts) {
    if (!network.has(host)) {
      network.add(host);
      changed = true;
    }
  }
  if (!changed) return false;
  manifest.permissions.network = Array.from(network).sort();
  const json = JSON.stringify(manifest, null, 2) + '\n';
  writeFileSync(file, json);
  const zip = `${dir}.zip`;
  if (existsSync(zip)) writeFileSync(zip, makeZip([['plugin.json', Buffer.from(json, 'utf8')], ['index.js', readFileSync(join(dir, 'index.js'))]]));
  return true;
}

/** 在真实网络上调插件自己的关键词搜索，按平台取第一条结果。 */
async function searchKeyword(probe, dir, keyword, timeout, port) {
  const execute = async () => {
    try {
      const { stdout } = await run(probe, [dir, `search:${keyword}`, '--live', `--port=${port}`, `--timeout=${timeout}`, '--json'], { maxBuffer: 64 * 1024 * 1024, timeout: (timeout + 30) * 1000 });
      return { report: JSON.parse(stdout.slice(stdout.indexOf('{'))) };
    } catch (error) {
      const stdout = String(error.stdout || '');
      if (stdout.includes('{')) return { report: JSON.parse(stdout.slice(stdout.indexOf('{'))) };
      return { failure: String(error.stderr || error.message).trim() };
    }
  };
  const { report, failure } = await execute();
  const entry = report && report.results && report.results[0];
  if (!entry) return { failure };
  if (entry.error) return { error: entry.error };
  const firstBySource = new Map();
  for (const track of (entry.ok && entry.ok.items) || []) {
    const match = /^lx1\.([a-z]+)\./.exec(String(track.id));
    if (match && !firstBySource.has(match[1])) firstBySource.set(match[1], track);
  }
  return { firstBySource, total: (entry.ok && entry.ok.items || []).length };
}

async function testOne(probe, dir, ref, quality, timeout, fixNetwork, port) {
  const execute = async () => {
    try {
      const { stdout } = await run(probe, [dir, `stream:${ref}:${quality}`, '--live', `--port=${port}`, `--timeout=${timeout}`, '--json'], { maxBuffer: 64 * 1024 * 1024, timeout: (timeout + 30) * 1000 });
      return { report: JSON.parse(stdout.slice(stdout.indexOf('{'))) };
    } catch (error) {
      const stdout = String(error.stdout || '');
      if (stdout.includes('{')) return { report: JSON.parse(stdout.slice(stdout.indexOf('{'))) };
      return { failure: String(error.stderr || error.message).trim() };
    }
  };
  const row = { ref, fixed: false };
  let run1 = await execute();
  if (!run1.report) {
    row.resolve = `✗ ${tidy(run1.failure).slice(0, 200)}`;
    return row;
  }
  const deniedIn = report => report.logs.map(line => /域名「([^」]+)」被 Lekis 拒绝/.exec(line.message)).filter(Boolean).map(match => match[1].toLowerCase());
  let denied = deniedIn(run1.report);
  row.requests = run1.report.hits.length;
  const entry = run1.report.results[0];
  // 解析没成功、又冒出了没放行的域名：补上白名单再试一次
  if (fixNetwork && entry.error && denied.length && patchNetwork(dir, denied)) {
    row.fixed = true;
    row.addedHosts = denied;
    run1 = await execute();
    if (!run1.report) {
      row.resolve = `✗ ${tidy(run1.failure).slice(0, 200)}`;
      return row;
    }
    row.requests += run1.report.hits.length;
    // 重跑之后以新一轮被拒绝的域名为准
    denied = deniedIn(run1.report);
  }
  const result = run1.report.results[0];
  if (result.error) {
    row.resolve = `✗ ${result.error.code}：${tidy(result.error.message).slice(0, 220)}`;
    row.denied = [...new Set(denied)];
    return row;
  }
  const url = typeof result.ok === 'string' ? result.ok : result.ok.url;
  const playUrl = String(url).split('#')[0];
  row.resolve = `✓ → ${hostOf(playUrl)}`;
  row.url = playUrl;
  row.ms = result.ms;
  row.audio = await probeAudio(playUrl);
  row.play = verdictOf(row.audio);
  return row;
}

async function main(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const [key, inline] = argv[i].slice(2).split('=');
      if (key === 'fix-network') flags[key] = true;
      else flags[key] = inline !== undefined ? inline : argv[++i];
    } else positional.push(argv[i]);
  }
  const root = positional[0];
  if (!root || !existsSync(root)) return usage('需要一个插件输出目录（boot-test --plugins 生成的那个）');
  const probe = resolve(flags.probe || join(HERE, '..', 'probe', 'target', 'debug', 'lekis-probe'));
  if (!existsSync(probe)) return usage(`找不到 lekis-probe（${probe}），请先编译，或用 --probe= 指定`);
  const refs = String(flags.refs ?? DEFAULT_REFS.join(','))
    .split(/[,\n]/)
    .map(ref => ref.trim())
    .filter(Boolean);
  const quality = flags.quality || 'high';
  const timeout = Number(flags.timeout) || 45;
  const only = String(flags.only || '').toLowerCase();
  const dirs = readdirSync(root)
    .filter(name => !name.startsWith('.') && !name.endsWith('.zip') && existsSync(join(root, name, 'plugin.json')))
    .map(name => join(root, name))
    .filter(dir => !only || dir.toLowerCase().includes(only) || JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8')).name.toLowerCase().includes(only))
    .sort();
  if (!dirs.length) return usage('没有匹配的插件目录');
  const keyword = flags.keyword ? String(flags.keyword).trim() : '';
  console.error(
    keyword
      ? `真实联网测试：${dirs.length} 个插件 × 关键词「${keyword}」（每个平台取第一条结果解析，音质 ${quality}）。这会真的访问各音源背后的服务器。`
      : `真实联网测试：${dirs.length} 个插件 × ${refs.length} 首歌（音质 ${quality}）。这会真的访问各音源背后的服务器。`,
  );

  const results = [];
  const queue = dirs.slice();
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(4, Number(flags.concurrency) || 1)) }, async () => {
      for (let dir; (dir = queue.shift()); ) {
        const manifest = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'));
        const item = { id: manifest.id, name: manifest.name, dir, rows: [] };
        if (keyword) {
          const found = await searchKeyword(probe, dir, keyword, timeout, Number(flags.port) || 0);
          if (found.error || found.failure || !found.firstBySource) {
            const reason = found.error ? `${found.error.code}：${tidy(found.error.message)}` : tidy(found.failure || '没有结果');
            item.rows.push({ platform: '-', ref: keyword, resolve: `✗ 搜索失败：${reason.slice(0, 200)}` });
            console.error(`  ${manifest.id.padEnd(24)} 搜索失败  ${reason.slice(0, 140)}`);
          } else {
            for (const [source, track] of found.firstBySource) {
              const row = await testOne(probe, dir, track.id, quality, timeout, !!flags['fix-network'], Number(flags.port) || 0);
              row.platform = source;
              row.title = track.title;
              item.rows.push(row);
              console.error(`  ${manifest.id.padEnd(24)} ${source.padEnd(8)} ${String(track.title).slice(0, 28).padEnd(30)} ${row.play || row.resolve}`);
            }
          }
        } else {
          for (const ref of refs) {
            const row = await testOne(probe, dir, ref, quality, timeout, !!flags['fix-network'], Number(flags.port) || 0);
            item.rows.push(row);
            console.error(`  ${manifest.id.padEnd(24)} ${ref.padEnd(30)} ${row.play || row.resolve}`);
          }
        }
        results.push(item);
      }
    }),
  );

  const notesOf = rows =>
    rows.flatMap(row => [row.fixed ? `补了域名：${row.addedHosts.join('、')}` : '', (row.denied || []).length ? `仍缺域名：${row.denied.join('、')}` : '']).filter(Boolean);
  if (keyword) {
    console.log('\n| 插件 | 平台 | 搜到的曲目 | 解析 | 探测音频 | 备注 |');
    console.log('| --- | --- | --- | --- | --- | --- |');
    for (const item of results) {
      for (const row of item.rows) {
        const notes = notesOf([row]);
        console.log(`| ${item.name} | ${row.platform} | ${String(row.title || row.ref || '').replace(/\|/g, '\\|')} | ${row.resolve.replace(/^✓ /, '✓ ')} | ${row.play || '-'} | ${notes.join('；') || '-'} |`);
      }
    }
  } else {
    const refLabel = ref => ref.split(/\s+/)[0];
    const head = ['| 插件 |', ...refs.map(ref => ` ${refLabel(ref)} |`), ' 备注 |'].join('');
    console.log('\n' + head);
    console.log(`| --- |${' --- |'.repeat(refs.length)} --- |`);
    for (const item of results) {
      const cells = item.rows.map(row => row.play || row.resolve.replace(/^✗ /, '✗ '));
      const notes = notesOf(item.rows);
      console.log(`| ${item.name} | ${cells.join(' | ')} | ${notes.join('；') || '-'} |`);
    }
  }
  const all = results.flatMap(item => item.rows);
  const plays = all.filter(row => row.play?.startsWith('✓')).length;
  const needsUa = all.filter(row => row.play?.startsWith('△')).length;
  console.log(`\n解析成功 ${all.filter(row => row.resolve.startsWith('✓')).length} 次，其中用 Lekis 默认 UA 确认能取到音频 ${plays} 次，要换浏览器 UA 才行的 ${needsUa} 次（共 ${all.length} 次）。`);
  if (flags.out) {
    writeFileSync(resolve(flags.out), JSON.stringify(keyword ? { generatedAt: new Date().toISOString(), quality, keyword, results } : { generatedAt: new Date().toISOString(), quality, refs, results }, null, 2) + '\n');
    console.log(`详细报告：${resolve(flags.out)}`);
  }
  return 0;
}

function usage(message) {
  if (message) console.error(`错误：${message}\n`);
  console.error('用法：node bin/live-test.mjs <插件目录> [--refs "wy:ID 歌名 - 歌手,…"] [--keyword "关键词"] [--quality high] [--only 关键字] [--fix-network] [--concurrency 1] [--timeout 45] [--out 报告.json] [--probe=<lekis-probe>]');
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
