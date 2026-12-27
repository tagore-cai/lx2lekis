# lx2lekis — 把 LX Music 音源脚本转换成 Lekis Music 插件

LX Music 的「自定义音源脚本」和 Lekis Music 的「音源插件」是两套互不相通的规范。这个工具不改脚本本身，
而是把脚本原样内嵌进一个 Lekis 插件，运行时在 Lekis 的 QuickJS 里按 **lx-music-mobile（手机端）** 的脚本
运行环境补齐 `globalThis.lx`、`console`、`setTimeout`，再把 Lekis 的 `search` / `browse` / `stream` 桥接到
LX 客户端自己的搜索 / 榜单 / 歌单接口与脚本的 `musicUrl`。

为什么按手机端补：LX 的脚本是桌面 / 手机通用的同一套，手机端给的接口是两端的公共子集，按它补需要的东西最少；
按手机端能跑的脚本，在 Lekis 里同样走它在手机上验证过的那条分支。

```
LX 脚本（原样内嵌） ──eval──▶ 垫片补出的手机端环境 ──桥接──▶ Lekis 插件能力
   lx.request / send / on          lx.utils.crypto / buffer         search / browse（LX 五平台搜索、榜单与歌单）/ stream
```

## 先看限制

转换器解决的是「让脚本跑起来」。有两处两边规范本身的差异，由垫片补齐：

1. **关键词搜索是垫片补的，用的是 LX 手机端自己那套接口。** LX 脚本只负责「给一首已知的歌解析播放地址」，
   搜歌是 LX 客户端内置的，不在脚本里。Lekis 要求音源插件自己会搜（「换源」也靠它），所以垫片把
   **lx-music-mobile（v1.9.4）`musicSdk` 里五个平台的搜索**原样搬了过来——接口地址、参数、签名算法、请求头、
   结果整理都和 LX 一致（`adapter/55-search.js`）：
   - 输入普通关键词 → 五个平台各搜一次，结果按名次轮流排列，标题后面带 `[酷我]` `[酷狗]` `[QQ]` `[网易云]`
     `[咪咕]` 说明会走哪个平台；`cursor` 就是页码；
   - 粘贴**歌曲链接**（网易云 / QQ 音乐 / 酷狗 / 酷我 / 咪咕）或输入 **`平台:歌曲ID`**（如 `wy:186016`、
     `tx:0039MnYb0qxYhV`、`kg:哈希`、`kw:226580353`、`mg:版权ID`）→ 直接得到一条曲目；后面可以跟
     **`歌名 - 歌手`**（`wy:186016 晴天 - 周杰伦`）——很多聚合脚本的后端要靠歌名 / 歌手去搜，
     链接里带不出这两项，不带的话这些后端会被跳过；
   - 某平台的搜索接口哪天变了 / 关了，只影响那个平台（其它平台照常，报错会写清每个平台的原因），
     那个平台仍可以用链接 / `平台:ID` 走。网易云的主接口 `/api/search/song/list/page` 对部分地区 / 机房 IP
     会返回「搜索结果空」，垫片会自动退回同一 eapi 通道的 `/api/cloudsearch/pc`（能搜到，但匿名结果里
     VIP 原曲可能缺）。
   搜索用到的域名（`interface.music.163.com`、`u.y.qq.com`、`songsearch.kugou.com`、`search.kuwo.cn`、
   `jadeite.migu.cn`）会按脚本声明的平台自动加进白名单。
   「浏览音源」同理：LX 的榜单与歌单广场也在客户端而不在脚本里，垫片搬来了
   **lx-music-mobile `musicSdk` 五个平台的榜单与歌单**（`adapter/57-leaderboard.js`、
   `adapter/58-playlist.js`），见下文「桥接规则」。
2. **HTTPS + 域名白名单。** Lekis 只放行 `https://` 且在 `permissions.network` 里声明过的域名（明文 `http://`
   只允许 127.0.0.1 / localhost）。垫片会自动把明文 `http://` 请求升级成同路径的 `https://`，脚本给出的明文
   播放地址也会先探测 https；但不支持 https 的接口就无解。混淆脚本把域名藏在字符串表里，静态抽不出来，
   所以提供了断网启动测试（`boot-test`）逐轮去探，见下文。

另外，手机端运行时没有 `window` / `document` / `fetch` / `XMLHttpRequest` / `Buffer` / `utils.zlib`，
垫片也一概不提供。用到这些的脚本在手机版 LX 里同样跑不了，转换报告会把它们标出来。

## 快速开始

只需要 Node.js ≥ 18，没有任何第三方依赖。

```sh
# 单个脚本：生成插件目录（--zip 同时打一个可安装的包）
node bin/lx2lekis.mjs convert "音源.js" --out ./lekis-plugins --zip

# 整个目录
node bin/lx2lekis.mjs batch "/path/to/脚本目录" --out ./lekis-plugins --zip

# 只看一个脚本是什么情况（不生成任何东西）
node bin/lx2lekis.mjs inspect "音源.js"
```

把生成的 `.zip` 在 Lekis 里安装（设置 → 插件 → 安装），插件名统一带 `LX ` 前缀，方便和原生插件区分。
zip 文件名可以是中文（`--zip --cn-zip`），Lekis 安装时只看扩展名和包内的 `plugin.json`，真正受 ASCII 限制的只有 `manifest.id`。

转换过程全程是静态的：不执行脚本，只是把它作为字符串内嵌。

## 断网启动测试 + 定稿转换（推荐）

```sh
cd probe && cargo build                          # 编译 lekis-probe（真实的 Lekis QuickJS 宿主），只需一次
cd ..
node bin/boot-test.mjs "/path/to/脚本目录" --out 报告.json --plugins ./lekis-plugins --zip
```

`boot-test` 把每个脚本转换后交给 `lekis-probe` 断网启动（传输层只放行 127.0.0.1 上的 mock 服务，
**不会访问任何真实的音源或音乐平台服务器**），回答三件事：

- 能不能在 Lekis 的 QuickJS 里 **加载**；
- 能不能完成 **初始化**（调用 `lx.send(lx.EVENT_NAMES.inited)`），声明了哪些平台（从关键词搜索的结果 /
  报错里读出来）；
- 它想访问 **哪些域名**。垫片在请求被 Lekis 拒绝时会把域名写进日志，`boot-test` 收集后补进白名单重新生成、
  再跑一轮，直到不再出现新域名。

关键词搜索在断网下也走得通：probe 的 mock 按五家搜索接口的返回格式代答（QQ 的 zzc 签名、咪咕的 MD5 签名头、
网易云 eapi 的请求头 / 密文格式都会校验）。

最后按运行时探明的平台补上各平台的 CDN 域名，把定稿的插件写到 `--plugins` 目录。断网探不到的只剩
「接口正常返回之后才会出现」的那层地址（比如音频 CDN），这部分由 CDN 默认值兜底；仍漏的域名，
Lekis 播放时会明确报出来，用 `--network 域名` 补上重新转换即可。

报告里还会列出脚本以明文 `http://` 访问的接口域名。断网之下验证不了它们能否升级到 https，所以这个列表只是提示：
装进 Lekis 后垫片会自动尝试同路径的 https，不行的话报错里会指明是哪个域名。

## 命令与选项

| 命令 | 作用 |
| --- | --- |
| `convert <脚本.js>` | 转换单个脚本 |
| `batch <目录>` | 递归转换目录里的所有 `.js`，并生成 `report.json` |
| `inspect <脚本.js> [--json]` | 只分析：是否 LX 脚本、混淆、平台、域名、用到的手机端没有的 API |
| `boot-test <目录或.js>` | 断网启动测试，可同时定稿输出插件（需要先编译 `lekis-probe`） |
| `verify-plugins <插件目录>` | 对生成好的插件再逐个做一次加载 + 初始化 + 关键词搜索检查（需要 `lekis-probe`） |
| `live-test <插件目录>` | **真实联网**：发起真实的解析请求（可按关键词搜），并取返回地址的开头 64 KB 确认是音频（见下文） |

| 选项 | 说明 |
| --- | --- |
| `--out <目录>` | 输出目录（默认 `./lekis-plugins`） |
| `--id <id>` / `--name <名称>` | 指定插件 ID / 名称（默认从 `@name` / 文件名推导，纯中文名转拼音，再退回内容哈希） |
| `--network a.com,*.b.com` | 追加白名单域名 |
| `--cdn auto\|all\|none` | 按脚本声明的平台自动补 CDN 域名（默认）/ 补全部平台 / 不补 |
| `--zip` | 同时生成 `<id>.zip`（与 `--cn-zip` 配合时文件名为中文显示名） |
| `--cn-zip` | 配合 `--zip` 使用，zip 文件名用中文插件名（如 `LX 三音源融合.zip`）；只有 `plugin.json` 里的 `id` 必须是 ASCII |
| `--force` | 覆盖已存在的输出 |
| boot-test：`--plugins <目录>` `--timeout <秒>` `--probe <路径>` | 定稿输出目录 / 单次调用超时 / 指定 probe 可执行文件 |

## 真实联网测试（可选）

`boot-test` 只能证明「能在 Lekis 的运行时里加载、初始化、跑到发请求那一步」。想知道一个音源**此刻**
到底能不能出声，只能真的联网试：

```sh
# 默认用 晴天（网易云 + QQ）两首歌；可以换成任何「平台:ID 歌名 - 歌手」
node bin/live-test.mjs ./lekis-plugins --fix-network --out 实测报告.json
node bin/live-test.mjs ./lekis-plugins --only 六源 --refs "kw:226580353 歌名 - 歌手" --quality lossless

# 按关键词搜：先调插件自己的搜索，五个平台各取第一条结果去解析（把 Lekis 的「搜 → 播」整条路走一遍）
node bin/live-test.mjs ./lekis-plugins --keyword "晴天 周杰伦" --fix-network --out 实测报告.json
```

这条命令会**真的访问音源脚本背后的服务器和各音乐平台**：每个插件对每首歌做一次 `stream` 解析（聚合脚本
内部可能向十几个后端各发一次请求），拿到地址后再按 `Range` 取开头 64 KB 判断格式，不会下载整首歌。
探测用的是 Lekis 播放器自己的 UA（`Lekis/0.1 (playback)`）；取不到时再换浏览器 UA 试一次，
只有换 UA 才行会标成「△」，说明这个 CDN 挑 UA。
默认一次只跑一个插件。`--fix-network` 会在解析途中又冒出没放行的域名时，把它补进 `plugin.json`（和 zip）
再重跑一次——断网时探不到的「接口返回之后才出现」的那层域名，靠这一步补齐。

结果里「✓ mp3 8.5MB」表示解析成功且确实取到了音频；「✗ HTTP 403」多半是防盗链 / 鉴权；「✗ 返回的不是音频」
通常是接口返回了错误内容（例如网易云 VIP 歌曲的官方外链会 302 到 404 页面）。

## 转换出来的插件长什么样

```
lekis-plugins/lx.<slug>/
  plugin.json   # id / name / version / runtime: js / kinds: [source] / playback: stream / permissions.network
  index.js      # 垫片（约 100 KB）+ 内嵌的脚本原文；每次被调用时在全新上下文里重新求值
```

`index.js` 的结构：

```js
(function () {
  'use strict';
  /* 10-bytes.js   UTF-8 / base64 / hex / Buffer（仅 binary: true 的响应体用） */
  /* 30-crypto.js  AES-CBC / AES-ECB、RSA NoPadding、SHA-1、随机字节 */
  /* 40-runtime.js 定时器、事件循环钩子、console、所有网络请求的唯一出口 */
  /* 50-lx.js      globalThis.lx：request / send / on / utils.crypto / utils.buffer */
  /* 55-search.js      内置平台搜索：照搬 LX 手机端 musicSdk 的五个搜索接口 + 签名 + 结果整理 */
  /* 57-leaderboard.js 内置榜单浏览：照搬 LX 手机端五平台的榜单清单、接口 + 签名 + 结果整理 */
  /* 58-playlist.js    内置歌单广场与歌单详情：照搬 LX 手机端五平台的 songList 接口 + 签名 + 解析 */
  /* 60-bridge.js      Lekis 的 search / browse / stream ↔ 脚本的 musicUrl */
  const LX2LEKIS_SCRIPT = "<脚本原文>";
  const LX2LEKIS_META = { /* @name / @version … */ };
  Object.assign(globalThis, lx2_capabilities(LX2LEKIS_SCRIPT, LX2LEKIS_META));
})();
```

Lekis 每次调用都会在新上下文里重新求值入口，所以启动是惰性的：第一次 `search` / `stream` 时才装环境、
执行脚本并等它 `send(inited)`（默认 20 秒超时）。

### 桥接规则

- **曲目 ID**：`lx1.<平台>.<base64url(musicInfo)>`，把 LX 风格的扁平 `musicInfo`（网易云 / QQ / 酷狗 / 酷我 / 咪咕
  的搜索结果和 LX 客户端给的字段同名）整个编码进去，`stream` 时原样还原后交给脚本，脚本看到的数据和它在
  LX 里看到的一致。
- **`search`**：粘贴歌曲链接 / `平台:ID` 时直接给一条曲目；普通关键词按 LX 手机端的接口搜五个平台（`perPlatform`
  条 / 平台 / 页），按名次轮流排列、标题带 `[平台]` 后缀，`cursor` 是页码，`limit` 限制条数。
- **音质**：Lekis 给 `lossless / high / normal / low`，按脚本声明的音质挑最接近的一档
  （lossless → flac24bit → flac → 320k → 128k …）。
- **`browse`**（Lekis 的「浏览音源」页）：用 **LX 客户端自己的榜单与歌单**当目录
  （`adapter/57-leaderboard.js` 与 `adapter/58-playlist.js`，来自 lx-music-mobile v1.9.4 的
  `musicSdk/*/leaderboard.js` 与 `musicSdk/*/songList.js`）：
  - `''` 根目录 →「热播榜单」「歌单广场」快捷入口 + 脚本声明支持的各平台目录；
  - `hot` → 各平台代表榜单；`board:<平台>:<榜单ID>` → 榜单曲目（`cursor` 为页码）；
  - `platform:<平台>` → 该平台的「歌单广场」与榜单列表（飙升榜 / 热歌榜 / TOP500 等）；
  - `playlists` → 各平台歌单广场；`playlists:<平台>` → 该平台的歌单分类；
    `pllist:<平台>:<分类>` → 歌单列表；`pl:<平台>:<歌单ID>` → 歌单曲目（`cursor` 为页码）。
  曲目 ID 与搜索完全一致，点开即可交给脚本解析播放。
  五个平台的接口与签名和 LX 一致：网易云走 `weapi` 歌单列表 + 歌曲详情，QQ 走 `musicu.fcg` 巅峰榜 /
  `uniform_get_Dissinfo` 歌单详情，酷狗走 H5 榜单页与精选集页（LX 的 `mobilecdnbj.kugou.com`、
  `www2.kugou.kugou.com` 只有明文 http，其 HTTPS 证书与域名不匹配，Lekis 用不了），
  酷我走 `wbd.kuwo.cn` 的 AES-128-ECB 参数与响应、`nplserver.kuwo.cn` 歌单详情，
  咪咕走 `querycontentbyId.do` / `playlist/song/v2.0`。这些接口域名会自动加进白名单。
- **`stream` 返回的播放地址必须是 https（或回环 http）且域名在白名单里**，这是 Lekis 的硬性校验。
- 脚本抛出的错误按文字归类成 Lekis 的结构化错误码，见下表。

### 环境对照（手机端 → 垫片）

| 手机端 `lx.*` | 垫片的实现 | 与手机端一致的地方 |
| --- | --- | --- |
| `request(url, options, callback)` | 走 `host.http.request` | 默认 UA / `Accept: application/json` / 13 秒超时；Lekis 的 HTTP 传输层不改写插件设置的请求头（`User-Agent`、`Cookie`、`Origin` 等原样发出）；POST 默认 JSON；`form` → urlencoded；`Content-Type: application/json` 时对象请求体被 `JSON.stringify`（字符串会被二次编码，这个怪癖也保留了）；回调收到 `{ statusCode, statusMessage, headers, body }`，`body` 是解析后的 JSON 或字符串；`binary: true` 返回 Buffer。重定向由垫片自己跟进：跳转目标是明文 `http://` 时按同路径升级成 https（否则 Lekis 会在那一跳拒绝，网易云官方外链 `outer/url` 就是这样跳到 `http://mXXX.music.126.net` 的），跨源丢请求头，303 或 301/302+POST 转 GET |
| `send(inited, { sources })` | 只保留已知平台、受支持的 action 和音质；重复调用报 `Script is inited` | |
| `on(request, handler)` | 以 `lx` 为 `this` 调用 `handler({ source, action, info })` | |
| `utils.crypto.aesEncrypt` | 纯 JS AES | 只支持 `aes-128-cbc` / `aes-128-ecb`，其它模式抛同样的错 |
| `utils.crypto.rsaEncrypt` | BigInt 模幂 | `RSA/ECB/NoPadding`，左侧补零；与 Node 的 `RSA_NO_PADDING` 逐字节一致 |
| `utils.crypto.md5` / `randomBytes` | `host.crypto.md5` / `host.crypto.randomHex` | `md5` 只接受字符串 |
| `utils.buffer.from` / `bufToString` | UTF-8 / hex / base64 编解码 | 进出都是普通 `Uint8Array`；`'binary'` 输入抛错 |
| `setTimeout` / `clearTimeout` | 靠 Lekis 的 `__mygo_pending()` / `__mygo_tick()` 钩子驱动 | 参数不对时抛同样的错 |
| `console` | `host.log`（log/info → info，warn / error 原样） | |
| `env` / `version` / `currentScriptInfo` | `'mobile'` / `'2.0.0'` / 取自脚本头部注释 | `lx` 对象整体冻结 |

有意放宽的只有一处：手机端的 `request(url, options, callback)` 没给 `options` 默认值（不传会直接抛
`TypeError`），垫片把它放宽成 `{}`。

### 错误提示对照

| Lekis 里看到的 | 原因 |
| --- | --- |
| Unsupported（不支持） | 脚本没声明这个平台 / 音质；曲目 ID 无法识别；关键词一个平台都没搜到（提示里带各平台原因 + 可用平台 + 用法）；脚本返回的明文地址不支持 https |
| Setup（InvalidArgument） | 脚本加载失败（语法错误等）；初始化超时——多半是某个域名没放行，提示里会带域名；脚本提示需要密钥 / 激活 |
| SignIn（Auth） | 脚本提示需要登录 |
| RateLimited | 脚本提示请求过于频繁 |
| 脚本报「Lekis 只允许 HTTPS：脚本请求的明文地址 http://… 无法升级」 | 脚本的这个接口只有明文 http（垫片已先试过同路径的 https），Lekis 用不了 |
| NotFound（Unavailable） | 其它解析失败，完整原因在插件日志里 |
| 「播放地址超出插件声明的网络权限」 | 播放地址的域名不在白名单里（Lekis 的校验），用 `--network` 补上重新转换 |

## 搜索扩展（可选）

五个平台的搜索默认已经内置（`55-search.js`）。如果某个平台的接口变了想换、或者脚本声明了内置没有的平台，
可以给 `buildPlugin` 传 `searchProviders`：一个求值后得到
`{ 平台: async (query, page, limit) => musicInfo[] }` 的 JS 表达式，在脚本自己的上下文里求值，可以直接用
`lx.request`；给了哪个平台就覆盖那个平台的内置搜索。

```js
import { buildPlugin, writePlugin } from './bin/lx2lekis.mjs';
const providers = `({ wy: (query, page, limit) => new Promise((resolve, reject) =>
  lx.request('https://你的搜索接口/search?q=' + encodeURIComponent(query), {}, (err, resp) =>
    err ? reject(err) : resolve(resp.body.data))) })`;
writePlugin(buildPlugin(source, { fileName: 'x.js', searchProviders: providers }), './lekis-plugins', { force: true });
```

返回的每个对象至少要有歌曲 ID（`songmid` / `id` 任一），其余字段（`name`、`singer`、`albumName`、`interval`、`img`、
`types` / `_types` 等）与 LX 的 `musicInfo` 同名。

## 实测：一批 26 个真实脚本

对一批来自网络的 26 个 LX 音源脚本（一般 10 个 + 优质 16 个，其中 7 个是混淆过的）做了两层测试。

**断网启动（`boot-test` / `verify-plugins`）**：这一层只证明「补环境 + 桥接」成立，全程不访问任何真实的音源 / 音乐平台服务器。

| | 结果 |
| --- | --- |
| 在 Lekis 的 QuickJS 里加载 | 26 / 26 |
| 完成初始化（`send(inited)`）并完成关键词搜索 | 26 / 26，其中混淆脚本 7 / 7；每个插件都搜到了 4–5 个平台的结果（probe 的 mock 代答） |
| `musicUrl` 处理函数能跑到发请求那一步 | 全部脚本的全部声明平台 |
| 白名单收敛所需轮数 | 最多 3 轮；运行时新发现的域名最多 40 个 / 脚本（回避聚合），混淆脚本靠这一步才能拿到完整白名单 |

**真实联网（`live-test --keyword`）**：转换后的插件装在模拟的 Lekis 宿主里，用插件自己的**关键词搜索**搜
「晴天 周杰伦」（五个平台各取第一条结果），再对每个平台解析一次，用 Lekis 播放器的 UA 取返回地址开头
64 KB 确认是音频。

| | 结果 |
| --- | --- |
| 至少一个平台能出声 | 23 / 26 |
| 酷我能出声 | 22（26 个插件都声明了酷我） |
| 网易云能出声 | 17（26 个都声明了网易云） |
| QQ 能出声 | 10（25 个声明了 QQ） |
| 咪咕能出声 | 8（23 个声明了咪咕） |
| 酷狗能出声 | 5（24 个声明了酷狗） |
| 一首都没出声 | 3（非常刀、溯音音源、幻音音源） |
| 需要换浏览器 UA 才能取到音频 | 0 |

放不了的原因全在脚本自己的后端：后端连不上 / 被限流、后端 5xx、接口只有明文 http（IP 地址）、需要脚本自己的
apikey。两轮结果不一致的音源标了「时好时坏」，说明这些后端本身不稳定。这组数字只代表测试当时这些第三方服务的
状态。

两个测试环境里才知道的坑（都不是插件写错了）：

- **QQ 音乐的搜索接口有 IP 级限流**：被挡时外层 `code` 仍是 0、内层 `music.search.SearchCgiService.code` 是
  2001、歌单为空。垫片遇到 2001 直接报「QQ 音乐搜索被限流（code 2001），请稍后再试」、不再空转重试；整轮测试里
  QQ 偶尔被挡住（25 个声明 QQ 的插件最终都测到了，其中 5 个用的是另一轮的结果）。这台测试机的出口在境外
  （IPv4 66.90.98.38），限流多半也和出口地区有关。
- **网易云的主搜索接口 `/api/search/song/list/page` 在海外节点返回空**（`code 400 搜索结果空，请稍后重试`）：
  这台机器的 DNS 把 `interface.music.163.com` 解析到了 `overseasv4.music.ntes53.netease.com`。垫片会自动退回
  同一 eapi 通道的 `/api/cloudsearch/pc`（能搜到，但匿名搜索不含 VIP 原曲，头条是翻唱版）。国内网络下主接口
  应当能直接通。

几个在报告里一眼能看出的、属于脚本自身的限制：

- **HYWmusic** 的接口是裸 IP，网易云免费歌可以出声，但它的一个备用后端 `103.79.184.97` 只有明文 http；
- **念心音源** 酷我和 QQ 能出声，网易云返回 403，咪咕返回空响应；
- **裤佬SVIP** 的部分后端提示「未配置 apikey」，需要脚本自己的配置（转换器代劳不了）；
- 一批聚合脚本（拾光、星澜、回避、杰翔、墨澜……）的某些后端要拿到歌名 / 歌手才肯解析：关键词搜索出来本来就带，
  自己粘贴「平台:ID」时记得带上 `歌名 - 歌手`。

## 开发与测试

```sh
node test/run.mjs        # Node 宿主模拟器：内部实现（AES / RSA / SHA-1 / buffer / 重定向）+ 合成脚本端到端，40 项
node test/run-host.mjs   # 真实宿主验收：lekis-probe 跑同一套合成脚本（含签名搜索），17 项（需要先编译 probe）
```

`test/fixtures/fake-source.js` 是一个只按手机端接口写的合成 LX 脚本，它把运行环境的各项证据
（有没有 Web 全局、`lx` 是否冻结、加解密结果、请求头、定时器、错误码……）编码在播放地址的 `#` 后面带回，
两个测试套各自核对一遍。

## 说明

- 音源脚本来自第三方，转换器不审查其行为，只负责让它按在手机版 LX 里的方式运行。断网测试只证明
  「能在 Lekis 的运行时里加载并初始化」，不证明脚本背后的服务可用、合规。
- 转换出来的插件仅供个人使用，不要提交到 Lekis 的官方插件目录或仓库。
