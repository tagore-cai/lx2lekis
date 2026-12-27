#!/usr/bin/env node
// 对生成好的插件目录逐个做一次断网启动检查（加载 + 初始化 + 关键词搜索），确认交付的插件本身没问题。
//
//   node bin/verify-plugins.mjs <插件目录> [--probe=<lekis-probe 路径>]
//
// 和 boot-test 一样只放行 127.0.0.1 上的 mock 服务，不会访问任何真实的音源服务器；
// 关键词搜索用到的平台接口由 mock 代答。
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { platformsOfSearch } from './lx2lekis.mjs';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const NAME_OF_PLATFORM = { kw: '酷我音乐', kg: '酷狗音乐', tx: 'QQ音乐', wy: '网易云音乐', mg: '咪咕音乐', local: '本地' };

async function main(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const [key, inline] = argv[i].slice(2).split('=');
      flags[key] = inline !== undefined ? inline : argv[++i];
    } else positional.push(argv[i]);
  }
  const root = positional[0];
  if (!root || !existsSync(root) || !statSync(root).isDirectory()) return usage('需要一个插件输出目录');
  const probe = resolve(flags.probe || join(HERE, '..', 'probe', 'target', 'debug', 'lekis-probe'));
  if (!existsSync(probe)) return usage(`找不到 lekis-probe（${probe}），请先编译，或用 --probe= 指定`);

  const dirs = readdirSync(root)
    .filter(name => !name.startsWith('.') && !name.endsWith('.zip') && existsSync(join(root, name, 'plugin.json')))
    .sort();
  if (!dirs.length) return usage(`${root} 下没有插件目录`);

  const rows = [];
  const queue = dirs.slice();
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      for (let name; (name = queue.shift()); ) {
        const dir = join(root, name);
        const manifest = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'));
        const row = { id: manifest.id, version: manifest.version, network: manifest.permissions.network.length, platforms: '', searched: '', ok: false, reason: '' };
        let stdout = '';
        try {
          // 关键词搜索成功时 probe 以 0 退出；脚本一个平台都搜不到时报 unsupported、以 2 退出，都算正常返回
          ({ stdout } = await run(probe, [dir, 'search:lx2lekis-probe', '--port=0', '--timeout=20', '--json'], { maxBuffer: 64 * 1024 * 1024 }));
        } catch (error) {
          stdout = String(error.stdout || '');
          row.stderr = String(error.stderr || error.message);
        }
        const report = stdout.includes('{') ? JSON.parse(stdout.slice(stdout.indexOf('{'))) : null;
        const entry = report && report.results && report.results[0];
        const platforms = platformsOfSearch(entry);
        if (platforms) {
          row.ok = true;
          row.platforms = platforms.map(platform => NAME_OF_PLATFORM[platform] || platform).join('/');
          row.searched = entry.ok ? `${entry.ok.items.length} 条` : '各平台都没搜到';
        } else {
          const message = entry && entry.error ? entry.error.message : '';
          row.reason = message ? message.replace(/^插件 [\w.-]+ 的 \w+：/, '').replace(/\s+/g, ' ').slice(0, 160) : String(row.stderr || '').replace(/\s+/g, ' ').slice(-200);
        }
        rows.push(row);
      }
    }),
  );

  const width = Math.max(...rows.map(row => row.id.length));
  for (const row of rows) console.log(`${row.ok ? '  ✓' : '✗'} ${row.id.padEnd(width)}  ${row.version.padEnd(22)} 白名单 ${String(row.network).padStart(3)}  ${row.ok ? `${row.platforms.padEnd(30)} 关键词搜索 ${row.searched}` : row.reason}`);
  const passed = rows.filter(row => row.ok).length;
  console.log(`\n${passed}/${rows.length} 个插件在真实宿主里加载、初始化并完成关键词搜索`);
  return passed === rows.length ? 0 : 1;
}

function usage(message) {
  if (message) console.error(`错误：${message}\n`);
  console.error('用法：node bin/verify-plugins.mjs <插件目录> [--probe=<lekis-probe>]');
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
