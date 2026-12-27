// ---------------------------------------------------------------------------
// 加密：对应手机版 lx.utils.crypto（原生侧是 Android JCE，见
// lx-music-mobile/android/.../crypto/{AES,RSA}.java 与 QuickJS.java）。
//   aesEncrypt(buffer, 'aes-128-cbc' | 'aes-128-ecb', key, iv)
//       → AES/CBC/PKCS7Padding；'AES' 变换在 Android 上即 AES/ECB/PKCS5Padding
//   rsaEncrypt(buffer, pemPublicKey)
//       → RSA/ECB/NoPadding：左侧补零到模长后做原始幂
//   randomBytes(size) → Uint8Array；md5(str) → hex（走宿主的 host.crypto.md5）
// Lekis 宿主只有 md5 / sha256 / hmacSha256 / randomHex，所以 AES 与 RSA 在这里用纯 JS 实现。
// ---------------------------------------------------------------------------
const LX2_AES_SBOX = new Uint8Array(256);
const LX2_AES_INV_SBOX = new Uint8Array(256);
const LX2_AES_EXP = new Uint16Array(510);
const LX2_AES_LOG = new Uint16Array(256);
(() => {
  const rotl = (b, n) => ((b << n) | (b >>> (8 - n))) & 0xff;
  const xtime = b => ((b << 1) ^ ((b & 0x80) ? 0x1b : 0)) & 0xff;
  let x = 1;
  for (let i = 0; i < 255; i++) {
    LX2_AES_EXP[i] = x;
    LX2_AES_LOG[x] = i;
    x ^= xtime(x);
  }
  for (let i = 255; i < 510; i++) LX2_AES_EXP[i] = LX2_AES_EXP[i - 255];
  for (let i = 0; i < 256; i++) {
    // GF(2^8) 乘法逆元，再做仿射变换（循环左移，不是 GF 乘法）。
    const inv = i === 0 ? 0 : LX2_AES_EXP[255 - LX2_AES_LOG[i]];
    LX2_AES_SBOX[i] = (inv ^ rotl(inv, 1) ^ rotl(inv, 2) ^ rotl(inv, 3) ^ rotl(inv, 4) ^ 0x63) & 0xff;
    LX2_AES_INV_SBOX[LX2_AES_SBOX[i]] = i;
  }
})();

function lx2_gmul(a, b) {
  if (!a || !b) return 0;
  return LX2_AES_EXP[LX2_AES_LOG[a] + LX2_AES_LOG[b]];
}

function lx2_aesExpandKey(key) {
  if (key.length !== 16 && key.length !== 24 && key.length !== 32) throw new Error('Invalid AES key length');
  const nk = key.length >> 2;
  const nr = nk + 6;
  const w = new Uint8Array(16 * (nr + 1));
  w.set(key);
  let rcon = 1;
  for (let i = nk; i < 4 * (nr + 1); i++) {
    let t0 = w[(i - 1) * 4];
    let t1 = w[(i - 1) * 4 + 1];
    let t2 = w[(i - 1) * 4 + 2];
    let t3 = w[(i - 1) * 4 + 3];
    if (i % nk === 0) {
      const first = t0;
      t0 = LX2_AES_SBOX[t1] ^ rcon;
      t1 = LX2_AES_SBOX[t2];
      t2 = LX2_AES_SBOX[t3];
      t3 = LX2_AES_SBOX[first];
      rcon = ((rcon << 1) ^ ((rcon & 0x80) ? 0x1b : 0)) & 0xff;
    } else if (nk > 6 && i % nk === 4) {
      t0 = LX2_AES_SBOX[t0];
      t1 = LX2_AES_SBOX[t1];
      t2 = LX2_AES_SBOX[t2];
      t3 = LX2_AES_SBOX[t3];
    }
    w[i * 4] = w[(i - nk) * 4] ^ t0;
    w[i * 4 + 1] = w[(i - nk) * 4 + 1] ^ t1;
    w[i * 4 + 2] = w[(i - nk) * 4 + 2] ^ t2;
    w[i * 4 + 3] = w[(i - nk) * 4 + 3] ^ t3;
  }
  return { w, nr };
}

function lx2_aesEncryptBlock(schedule, input, inOffset, output, outOffset) {
  const s = new Uint8Array(16);
  const t = new Uint8Array(16);
  const w = schedule.w;
  for (let i = 0; i < 16; i++) s[i] = input[inOffset + i] ^ w[i];
  for (let round = 1; round < schedule.nr; round++) {
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) t[c * 4 + r] = LX2_AES_SBOX[s[((c + r) & 3) * 4 + r]];
    for (let c = 0; c < 4; c++) {
      const a0 = t[c * 4];
      const a1 = t[c * 4 + 1];
      const a2 = t[c * 4 + 2];
      const a3 = t[c * 4 + 3];
      s[c * 4] = lx2_gmul(a0, 2) ^ lx2_gmul(a1, 3) ^ a2 ^ a3;
      s[c * 4 + 1] = a0 ^ lx2_gmul(a1, 2) ^ lx2_gmul(a2, 3) ^ a3;
      s[c * 4 + 2] = a0 ^ a1 ^ lx2_gmul(a2, 2) ^ lx2_gmul(a3, 3);
      s[c * 4 + 3] = lx2_gmul(a0, 3) ^ a1 ^ a2 ^ lx2_gmul(a3, 2);
    }
    const base = round * 16;
    for (let i = 0; i < 16; i++) s[i] ^= w[base + i];
  }
  const last = schedule.nr * 16;
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) output[outOffset + c * 4 + r] = LX2_AES_SBOX[s[((c + r) & 3) * 4 + r]] ^ w[last + c * 4 + r];
}

/** AES 加密（PKCS#7 填充）。mode 取 'cbc' 或 'ecb'；key 为 16 / 24 / 32 字节；CBC 时 iv 取前 16 字节（不足补零）。 */
function lx2_aesEncrypt(mode, key, iv, data) {
  const schedule = lx2_aesExpandKey(key);
  const padLen = 16 - (data.length % 16);
  const total = data.length + padLen;
  const out = new Uint8Array(total);
  const block = new Uint8Array(16);
  let prev = iv;
  for (let offset = 0; offset < total; offset += 16) {
    for (let i = 0; i < 16; i++) {
      const value = offset + i < data.length ? data[offset + i] : padLen;
      block[i] = mode === 'cbc' ? value ^ prev[i] : value;
    }
    lx2_aesEncryptBlock(schedule, block, 0, out, offset);
    if (mode === 'cbc') prev = out.subarray(offset, offset + 16);
  }
  return out;
}

function lx2_aesInvSubShift(s, out) {
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) out[c * 4 + r] = LX2_AES_INV_SBOX[s[((c - r + 4) & 3) * 4 + r]];
}

function lx2_aesInvMixColumns(s, out) {
  for (let c = 0; c < 4; c++) {
    const a0 = s[c * 4];
    const a1 = s[c * 4 + 1];
    const a2 = s[c * 4 + 2];
    const a3 = s[c * 4 + 3];
    out[c * 4] = lx2_gmul(a0, 14) ^ lx2_gmul(a1, 11) ^ lx2_gmul(a2, 13) ^ lx2_gmul(a3, 9);
    out[c * 4 + 1] = lx2_gmul(a0, 9) ^ lx2_gmul(a1, 14) ^ lx2_gmul(a2, 11) ^ lx2_gmul(a3, 13);
    out[c * 4 + 2] = lx2_gmul(a0, 13) ^ lx2_gmul(a1, 9) ^ lx2_gmul(a2, 14) ^ lx2_gmul(a3, 11);
    out[c * 4 + 3] = lx2_gmul(a0, 11) ^ lx2_gmul(a1, 13) ^ lx2_gmul(a2, 9) ^ lx2_gmul(a3, 14);
  }
}

function lx2_aesDecryptBlock(schedule, input, inOffset, output, outOffset) {
  const s = new Uint8Array(16);
  const t = new Uint8Array(16);
  const w = schedule.w;
  for (let i = 0; i < 16; i++) s[i] = input[inOffset + i] ^ w[schedule.nr * 16 + i];
  lx2_aesInvSubShift(s, t);
  s.set(t);
  for (let round = schedule.nr - 1; round >= 1; round--) {
    const base = round * 16;
    for (let i = 0; i < 16; i++) s[i] ^= w[base + i];
    lx2_aesInvMixColumns(s, t);
    lx2_aesInvSubShift(t, s);
  }
  for (let i = 0; i < 16; i++) output[outOffset + i] = s[i] ^ w[i];
}

/** AES 解密（PKCS#7 去填充），与 Node 的 createDecipheriv('aes-128-ecb' / 'aes-128-cbc', key, iv) 一致。 */
function lx2_aesDecrypt(mode, key, iv, data) {
  const schedule = lx2_aesExpandKey(key);
  if (!data.length || data.length % 16) throw new Error('Invalid AES ciphertext length');
  const out = new Uint8Array(data.length);
  let prev = iv;
  for (let offset = 0; offset < data.length; offset += 16) {
    lx2_aesDecryptBlock(schedule, data, offset, out, offset);
    if (mode === 'cbc') {
      for (let i = 0; i < 16; i++) out[offset + i] ^= prev[i];
      prev = data.subarray(offset, offset + 16);
    }
  }
  const padLen = out[out.length - 1];
  if (padLen < 1 || padLen > 16) return out;
  for (let i = out.length - padLen; i < out.length; i++) if (out[i] !== padLen) return out;
  return out.subarray(0, out.length - padLen);
}

// ---- SHA-1（QQ 音乐搜索接口的 zzc 签名要用；宿主只提供 md5 / sha256）------------------

/** SHA-1，输入按 UTF-8 编码，输出小写十六进制。 */
function lx2_sha1(text) {
  const bytes = lx2_utf8Encode(String(text));
  const bitLength = bytes.length * 8;
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(padded.length - 4, bitLength >>> 0);
  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Int32Array(80);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getInt32(offset + i * 4);
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (x << 1) | (x >>> 31);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
      const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = t;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
  }
  return [h0, h1, h2, h3, h4].map(value => (value >>> 0).toString(16).padStart(8, '0')).join('');
}

// ---- RSA（RSA/ECB/NoPadding） ----------------------------------------------

function lx2_bytesToBigInt(bytes) {
  let value = 0n;
  for (let i = 0; i < bytes.length; i++) value = (value << 8n) | BigInt(bytes[i]);
  return value;
}

function lx2_bigIntToBytes(value, length) {
  const out = new Uint8Array(length);
  for (let i = length - 1; i >= 0; i--) {
    out[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return out;
}

function lx2_modPow(base, exponent, modulus) {
  let result = 1n;
  base %= modulus;
  while (exponent > 0n) {
    if (exponent & 1n) result = (result * base) % modulus;
    base = (base * base) % modulus;
    exponent >>= 1n;
  }
  return result;
}

/** 极简 DER 读取器，只够拆出 X.509 SubjectPublicKeyInfo 里的 n / e。 */
class Lx2DerReader {
  constructor(bytes, start = 0, end = bytes.length) {
    this.bytes = bytes;
    this.pos = start;
    this.end = end;
  }
  read() {
    if (this.pos >= this.end) throw new Error('truncated DER');
    const tag = this.bytes[this.pos++];
    let length = this.bytes[this.pos++];
    if (length & 0x80) {
      const count = length & 0x7f;
      if (count === 0 || count > 4 || this.pos + count > this.end) throw new Error('unsupported DER length');
      length = 0;
      for (let i = 0; i < count; i++) length = length * 256 + this.bytes[this.pos++];
    }
    if (this.pos + length > this.end) throw new Error('truncated DER');
    const content = { tag, start: this.pos, end: this.pos + length };
    this.pos += length;
    return content;
  }
}

function lx2_parseRsaPublicKey(key) {
  const body = String(key).replace(/-----[^-]+-----/g, '').replace(/[\s]/g, '');
  const der = lx2_base64Decode(body);
  const top = new Lx2DerReader(der).read();
  if (top.tag !== 0x30) throw new Error('Invalid RSA key');
  const reader = new Lx2DerReader(der, top.start, top.end);
  const first = reader.read();
  let inner = new Lx2DerReader(der, top.start, top.end);
  if (first.tag === 0x30) {
    // SubjectPublicKeyInfo：AlgorithmIdentifier 之后是 BIT STRING，里面才是 RSAPublicKey
    const bitString = reader.read();
    if (bitString.tag !== 0x03) throw new Error('Invalid RSA key');
    const seq = new Lx2DerReader(der, bitString.start + 1, bitString.end).read();
    if (seq.tag !== 0x30) throw new Error('Invalid RSA key');
    inner = new Lx2DerReader(der, seq.start, seq.end);
  }
  const nNode = inner.read();
  const eNode = inner.read();
  if (nNode.tag !== 0x02 || eNode.tag !== 0x02) throw new Error('Invalid RSA key');
  const nBytes = der.subarray(nNode.start + (der[nNode.start] === 0 ? 1 : 0), nNode.end);
  return { n: lx2_bytesToBigInt(nBytes), e: lx2_bytesToBigInt(der.subarray(eNode.start, eNode.end)), size: nBytes.length };
}

/** 左侧补零到密钥长度后直接做模幂，与 JCE 的 RSA/ECB/NoPadding 一致。 */
function lx2_rsaEncryptRaw(input, key) {
  const publicKey = key && typeof key === 'object' && typeof key.n === 'bigint' ? key : lx2_parseRsaPublicKey(key);
  const data = lx2_toU8(input) || lx2_utf8Encode(String(input));
  if (data.length > publicKey.size) throw new Error('data too large for RSA key size');
  const padded = new Uint8Array(publicKey.size);
  padded.set(data, publicKey.size - data.length);
  return lx2_bigIntToBytes(lx2_modPow(lx2_bytesToBigInt(padded), publicKey.e, publicKey.n), publicKey.size);
}

// ---- 随机字节 ----------------------------------------------------------------

function lx2_randomBytes(size) {
  const out = new Uint8Array(size);
  for (let offset = 0; offset < size; offset += 512) {
    const n = Math.min(512, size - offset);
    const hex = host.crypto.randomHex(n);
    for (let i = 0; i < n; i++) out[offset + i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return out;
}
