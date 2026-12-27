/**
 * @name 测试音源
 * @description lx2lekis 自测用的合成脚本，只使用手机版 LX 提供的接口
 * @version v1.2.3
 * @author lx2lekis
 * @homepage https://lx2lekis.invalid/
 */
const { EVENT_NAMES, request, on, send, utils, env, version, currentScriptInfo } = globalThis.lx
const { crypto, buffer } = utils
const BASE = '__BASE__'
const RSA_KEY = '__RSA_KEY__'

function http(url, options) {
  return new Promise((resolve, reject) => {
    request(url, options, (err, resp) => (err ? reject(err) : resolve(resp)))
  })
}

function b64url(text) {
  return buffer.bufToString(buffer.from(text), 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function errText(fn) {
  try {
    fn()
    return 'no-error'
  } catch (e) {
    return e.message
  }
}

async function init() {
  const resp = await http(BASE + '/api/echo', { method: 'post', body: { hello: '世界', n: 1 } })
  globalThis.__init = resp.body
  await send(EVENT_NAMES.inited, {
    openDevTools: false,
    sources: {
      wy: { name: '网易云', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac'] },
      kw: { name: '酷我', type: 'music', actions: ['musicUrl'], qualitys: ['128k'] },
      tx: { name: 'QQ', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac', 'flac24bit', 'hires'] },
      kg: { name: '酷狗', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac'] },
    },
  })
}
init().catch(err => { console.error('init failed', err && err.message) })

on(EVENT_NAMES.request, async function ({ source, action, info }) {
  if (action !== 'musicUrl') throw new Error('action not found')
  const { type, musicInfo } = info
  const songmid = musicInfo.songmid
  if (songmid === 'fail') throw new Error('测试失败：解析不到地址')
  if (songmid === 'vip') throw new Error('请先登录')
  if (songmid === 'rate') throw new Error('请求过于频繁')
  if (songmid === 'http-only') return BASE + '/audio/http-only.wav'
  if (songmid === 'sync') return BASE + '/audio/sync.wav'

  const evidence = {
    env,
    version,
    thisIsLx: this === globalThis.lx,
    scriptName: currentScriptInfo.name,
    scriptVersion: currentScriptInfo.version,
    source,
    type,
    songmid,
    songName: musicInfo.name,
    songSinger: musicInfo.singer,
    interval: musicInfo.interval,
    initType: globalThis.__init.headers['content-type'],
    initBody: globalThis.__init.body,
  }

  // 运行环境与手机端一致：没有这些全局，也没有 zlib；lx 整体冻结
  evidence.globals = [typeof window, typeof document, typeof fetch, typeof XMLHttpRequest, typeof setInterval, typeof localStorage, typeof URL, typeof TextEncoder].join(',')
  evidence.noZlib = utils.zlib === undefined
  evidence.frozen = Object.isFrozen(globalThis.lx) && Object.isFrozen(crypto) && Object.isFrozen(buffer)

  // utils.crypto
  const key = '0123456789abcdef'
  const iv = 'fedcba9876543210'
  evidence.aesCbc = buffer.bufToString(crypto.aesEncrypt(buffer.from('你好，lx'), 'aes-128-cbc', key, iv), 'hex')
  evidence.aesEcb = buffer.bufToString(crypto.aesEncrypt(buffer.from('0123456789abcdef', 'hex'), 'aes-128-ecb', key, ''), 'hex')
  evidence.aesBadMode = errText(() => crypto.aesEncrypt(buffer.from('x'), 'aes-256-cbc', key, iv))
  const rnd = crypto.randomBytes(8)
  evidence.random = rnd.length + ' ' + rnd.constructor.name + ' ' + typeof rnd.toString('hex')
  const rsa = crypto.rsaEncrypt(buffer.from('lx2lekis-rsa-test'), RSA_KEY)
  evidence.rsa = buffer.bufToString(rsa, 'hex')
  evidence.rsaType = rsa.constructor.name
  evidence.md5 = crypto.md5('lx2lekis')
  evidence.md5Chinese = crypto.md5('你好')
  evidence.md5NonString = errText(() => crypto.md5(123))

  // utils.buffer
  evidence.bufUtf8 = buffer.bufToString(buffer.from('中文ab'), 'hex')
  evidence.bufHex = buffer.bufToString(buffer.from('e4b8ad', 'hex'), 'utf8')
  evidence.bufB64 = buffer.bufToString(buffer.from('5Lq6', 'base64'), 'utf8')
  evidence.bufBinaryErr = errText(() => buffer.from('ab', 'binary'))
  evidence.bufBinarySame = buffer.bufToString([1, 2, 3], 'binary').length
  evidence.bufArr = buffer.bufToString(buffer.from([0, 255, 16]), 'hex')
  evidence.fromType = buffer.from('ab').constructor.name
  evidence.bufBadInput = errText(() => buffer.bufToString('not bytes', 'hex'))

  // 定时器
  const waited = await new Promise(resolve => {
    const t0 = Date.now()
    setTimeout(() => resolve(Date.now() - t0), 40)
  })
  evidence.timer = waited >= 30
  evidence.cleared = await new Promise(resolve => {
    const id = setTimeout(() => resolve('fired'), 5)
    clearTimeout(id)
    setTimeout(() => resolve('cleared'), 20)
  })
  evidence.timerBad = errText(() => setTimeout('x', 1))

  // request() 的各种写法（对照手机端 RN 的 handleRequestData）
  const post = await http(BASE + '/api/echo', { method: 'post', body: { a: 1, b: '中' } })
  evidence.post = post.body.headers['content-type'] + ' ' + post.body.body
  const form = await http(BASE + '/api/echo', { method: 'post', form: { a: '1', b: '中文 &' } })
  evidence.form = form.body.headers['content-type'] + ' ' + form.body.body
  const raw = await http(BASE + '/api/echo', { method: 'post', body: 'plain text', headers: { 'Content-Type': 'text/plain' } })
  evidence.raw = raw.body.headers['content-type'] + ' ' + raw.body.body
  const quirk = await http(BASE + '/api/echo', { method: 'post', body: '{"a":1}', headers: { 'Content-Type': 'application/json' } })
  evidence.quirk = quirk.body.body
  const get = await http(BASE + '/api/echo?id=7', { headers: { 'X-Token': 't1' } })
  evidence.get = get.body.method + ' ' + get.body.headers['user-agent'] + ' ' + get.body.headers['accept'] + ' ' + get.body.headers['x-token']
  evidence.getKeys = Object.keys(get).sort().join(',')
  const redir = await http(BASE + '/redirect?to=' + encodeURIComponent('/api/url?id=redirected'))
  evidence.redirect = redir.statusCode + ' ' + String(redir.body.url).split('/').pop()
  const text = await http(BASE + '/text')
  evidence.text = typeof text.body + ' ' + text.body
  const notFound = await http(BASE + '/status/403')
  evidence.status403 = notFound.statusCode + ' ' + typeof notFound.body
  const bin = await http(BASE + '/binary', { binary: true })
  evidence.binary = bin.body.constructor.name + ' ' + bin.body.toString('hex').slice(0, 12) + ' ' + bin.body.length
  try {
    await http(BASE + '/slow', { timeout: 300 })
    evidence.timeout = 'none'
  } catch (err) {
    evidence.timeout = err.code
  }
  try {
    await http('https://not-allowed.example/api', {})
    evidence.denied = 'none'
  } catch (err) {
    evidence.denied = /Lekis 拒绝访问 not-allowed\.example/.test(err.message)
  }

  const resp = await http(BASE + '/api/url?id=' + encodeURIComponent(songmid) + '&quality=' + encodeURIComponent(type))
  if (resp.statusCode !== 200 || resp.body.code !== 0) throw new Error('接口返回异常 ' + resp.statusCode)
  return resp.body.url + '#' + b64url(JSON.stringify(evidence))
})
