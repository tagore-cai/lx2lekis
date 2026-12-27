// ---------------------------------------------------------------------------
// 字节、编码与 Buffer。
// LX 脚本把 `lx.utils.buffer.from()` 的返回值当成 Node 的 Buffer 用（toString('hex')、
// readUInt32BE……），QuickJS 里没有这些，这里给出一个够用的子类实现。
// ---------------------------------------------------------------------------
const LX2_B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LX2_B64_INDEX = new Int16Array(128).fill(-1);
for (let i = 0; i < 64; i++) LX2_B64_INDEX[LX2_B64.charCodeAt(i)] = i;
LX2_B64_INDEX[45] = 62; // '-'
LX2_B64_INDEX[95] = 63; // '_'
const LX2_HEX = new Array(256);
for (let i = 0; i < 256; i++) LX2_HEX[i] = (i < 16 ? '0' : '') + i.toString(16);

function lx2_isBytes(value) {
  return value instanceof Uint8Array || value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

/** 把任意字节形态规整成 Uint8Array 视图（不拷贝）；不是字节数据则返回 null。 */
function lx2_toU8(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function lx2_toArrayBuffer(bytes) {
  const u8 = lx2_toU8(bytes);
  if (!u8) return new ArrayBuffer(0);
  if (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength && !(u8.buffer instanceof SharedArrayBuffer)) return u8.buffer;
  return u8.slice().buffer;
}

function lx2_concatBytes(list) {
  let total = 0;
  for (const item of list) total += lx2_toU8(item)?.length ?? 0;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const item of list) {
    const u8 = lx2_toU8(item);
    if (!u8) continue;
    out.set(u8, offset);
    offset += u8.length;
  }
  return out;
}

function lx2_utf8Encode(str) {
  const len = str.length;
  let size = 0;
  for (let i = 0; i < len; i++) {
    let c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
    size += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  const out = new Uint8Array(size);
  let p = 0;
  for (let i = 0; i < len; i++) {
    let c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
    if (c < 0x80) out[p++] = c;
    else if (c < 0x800) {
      out[p++] = 0xc0 | (c >> 6);
      out[p++] = 0x80 | (c & 63);
    } else if (c < 0x10000) {
      out[p++] = 0xe0 | (c >> 12);
      out[p++] = 0x80 | ((c >> 6) & 63);
      out[p++] = 0x80 | (c & 63);
    } else {
      out[p++] = 0xf0 | (c >> 18);
      out[p++] = 0x80 | ((c >> 12) & 63);
      out[p++] = 0x80 | ((c >> 6) & 63);
      out[p++] = 0x80 | (c & 63);
    }
  }
  return out;
}

/** UTF-8 解码。`stripBom` 对应 TextDecoder 的默认行为；Buffer.toString() 保留 BOM（与 Node 一致）。 */
function lx2_utf8Decode(bytes, start = 0, end = bytes.length, stripBom = false) {
  let out = '';
  let i = start;
  if (stripBom && end - start >= 3 && bytes[start] === 0xef && bytes[start + 1] === 0xbb && bytes[start + 2] === 0xbf) i += 3;
  let chunkStart = i;
  let chunk = '';
  const flush = () => {
    out += chunk;
    chunk = '';
  };
  while (i < end) {
    const c0 = bytes[i];
    if (c0 < 0x80) {
      chunk += String.fromCharCode(c0);
      i++;
      if (chunk.length >= 8192) flush();
      continue;
    }
    const c1 = i + 1 < end ? bytes[i + 1] : -1;
    const c2 = i + 2 < end ? bytes[i + 2] : -1;
    const c3 = i + 3 < end ? bytes[i + 3] : -1;
    let cp = -1;
    let used = 1;
    if (c0 >= 0xc2 && c0 <= 0xdf && (c1 & 0xc0) === 0x80) {
      cp = ((c0 & 31) << 6) | (c1 & 63);
      used = 2;
    } else if (c0 >= 0xe0 && c0 <= 0xef && (c1 & 0xc0) === 0x80 && (c2 & 0xc0) === 0x80) {
      cp = ((c0 & 15) << 12) | ((c1 & 63) << 6) | (c2 & 63);
      if (cp >= 0xd800 && cp <= 0xdfff) cp = -1;
      used = 3;
    } else if (c0 >= 0xf0 && c0 <= 0xf4 && (c1 & 0xc0) === 0x80 && (c2 & 0xc0) === 0x80 && (c3 & 0xc0) === 0x80) {
      cp = ((c0 & 7) << 18) | ((c1 & 63) << 12) | ((c2 & 63) << 6) | (c3 & 63);
      used = 4;
    }
    if (cp < 0) {
      chunk += '\ufffd';
      i++;
    } else {
      if (cp >= 0x10000) {
        cp -= 0x10000;
        chunk += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      } else {
        chunk += String.fromCharCode(cp);
      }
      i += used;
    }
    if (chunk.length >= 8192) flush();
  }
  flush();
  return out;
}

function lx2_latin1Encode(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

function lx2_latin1Decode(bytes, start = 0, end = bytes.length) {
  let out = '';
  for (let i = start; i < end; i += 8192) {
    const slice = bytes.subarray(i, Math.min(end, i + 8192));
    out += String.fromCharCode.apply(null, slice);
  }
  return out;
}

function lx2_utf16leEncode(str) {
  const out = new Uint8Array(str.length * 2);
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    out[i * 2] = c & 0xff;
    out[i * 2 + 1] = c >> 8;
  }
  return out;
}

function lx2_utf16leDecode(bytes, start = 0, end = bytes.length) {
  let out = '';
  for (let i = start; i + 1 < end; i += 2) out += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
  return out;
}

function lx2_base64Encode(bytes, url = false, pad = true) {
  const alpha = url ? LX2_B64.replace('+', '-').replace('/', '_') : LX2_B64;
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const hasB = i + 1 < bytes.length;
    const hasC = i + 2 < bytes.length;
    const n = (bytes[i] << 16) | ((hasB ? bytes[i + 1] : 0) << 8) | (hasC ? bytes[i + 2] : 0);
    out += alpha[(n >> 18) & 63] + alpha[(n >> 12) & 63];
    out += hasB ? alpha[(n >> 6) & 63] : pad ? '=' : '';
    out += hasC ? alpha[n & 63] : pad ? '=' : '';
  }
  return out;
}

function lx2_base64Decode(text) {
  const str = String(text).replace(/[\s]/g, '').replace(/=+$/, '');
  if (str.length % 4 === 1) throw new TypeError('Invalid base64 input');
  const out = new Uint8Array(Math.floor((str.length * 3) / 4));
  // 末尾不足 4 个字符时，缺省的位置按 0 处理（等同于填充位）。
  const valueAt = index => {
    if (index >= str.length) return 0;
    const code = str.charCodeAt(index);
    const value = code < 128 ? LX2_B64_INDEX[code] : -1;
    if (value < 0) throw new TypeError('Invalid base64 input');
    return value;
  };
  let p = 0;
  for (let i = 0; i < str.length; i += 4) {
    const n = (valueAt(i) << 18) | (valueAt(i + 1) << 12) | (valueAt(i + 2) << 6) | valueAt(i + 3);
    if (p < out.length) out[p++] = (n >> 16) & 255;
    if (p < out.length) out[p++] = (n >> 8) & 255;
    if (p < out.length) out[p++] = n & 255;
  }
  return out;
}

function lx2_hexEncode(bytes, upper = false) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += LX2_HEX[bytes[i]];
  return upper ? out.toUpperCase() : out;
}

function lx2_hexDecode(text) {
  const clean = String(text).replace(/[^0-9a-fA-F]/g, '');
  const out = new Uint8Array(clean.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

function lx2_normEnc(encoding) {
  const enc = String(encoding ?? 'utf8').toLowerCase().replace(/-/g, '');
  if (enc === 'utf8' || enc === 'utf8') return 'utf8';
  if (enc === 'latin1' || enc === 'binary' || enc === 'ascii') return enc;
  if (enc === 'hex' || enc === 'base64' || enc === 'base64url') return enc;
  if (enc === 'ucs2' || enc === 'utf16le' || enc === 'utfle') return 'utf16le';
  if (enc === 'buffer') return 'utf8';
  return 'utf8';
}

function lx2_decodeString(str, encoding) {
  switch (lx2_normEnc(encoding)) {
    case 'latin1': return lx2_latin1Encode(str);
    case 'ascii': return lx2_latin1Encode(str).map(b => b & 0x7f);
    case 'hex': return lx2_hexDecode(str);
    case 'base64':
    case 'base64url': return lx2_base64Decode(str);
    case 'utf16le': return lx2_utf16leEncode(str);
    default: return lx2_utf8Encode(str);
  }
}

function lx2_encodeBytes(bytes, encoding, start = 0, end = bytes.length) {
  switch (lx2_normEnc(encoding)) {
    case 'latin1': case 'ascii': return lx2_latin1Decode(bytes, start, end);
    case 'hex': return lx2_hexEncode(bytes.subarray(start, end));
    case 'base64': return lx2_base64Encode(bytes.subarray(start, end));
    case 'base64url': return lx2_base64Encode(bytes.subarray(start, end), true);
    case 'utf16le': return lx2_utf16leDecode(bytes, start, end);
    default: return lx2_utf8Decode(bytes, start, end);
  }
}

const LX2_RAW = Symbol('lx2-raw');

class Buffer extends Uint8Array {
  constructor(arg, encodingOrOffset, length) {
    if (encodingOrOffset === LX2_RAW) super(arg);
    else if (typeof arg === 'number') {
      if (!Number.isInteger(arg) || arg < 0) throw new TypeError('The "size" argument must be of type number and not negative');
      super(arg);
    } else super(Buffer.from(arg, encodingOrOffset, length));
  }

  static from(value, encodingOrOffset, length) {
    if (typeof value === 'string') return new Buffer(lx2_decodeString(value, encodingOrOffset), LX2_RAW);
    if (value instanceof ArrayBuffer) {
      const offset = Number(encodingOrOffset) || 0;
      const len = length === undefined ? value.byteLength - offset : Number(length);
      return new Buffer(new Uint8Array(value, offset, len), LX2_RAW);
    }
    if (ArrayBuffer.isView(value)) return new Buffer(new Uint8Array(value.buffer, value.byteOffset, value.byteLength), LX2_RAW);
    if (value && typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
    if (value && typeof value === 'object' && typeof value[Symbol.toPrimitive] === 'function') return Buffer.from(String(value), encodingOrOffset);
    if (value && typeof value === 'object' && typeof value.length === 'number') {
      const out = new Buffer(value.length, LX2_RAW);
      for (let i = 0; i < value.length; i++) out[i] = Number(value[i]) & 0xff;
      return out;
    }
    throw new TypeError('The first argument must be of type string or an instance of Buffer, ArrayBuffer, or Array');
  }

  static of(...values) { return Buffer.from(values); }
  static alloc(size, fill, encoding) {
    const out = new Buffer(size);
    if (fill !== undefined) out.fill(fill, 0, size, encoding);
    return out;
  }
  static allocUnsafe(size) { return new Buffer(size); }
  static allocUnsafeSlow(size) { return new Buffer(size); }
  static isBuffer(value) { return value instanceof Buffer; }
  static isEncoding(encoding) { return typeof encoding === 'string' && ['hex', 'base64', 'base64url', 'utf8', 'utf-8', 'utf16le', 'latin1', 'binary', 'ascii', 'ucs2', 'ucs-2'].includes(encoding.toLowerCase()); }
  static byteLength(value, encoding) {
    if (typeof value === 'string') return lx2_decodeString(value, encoding).length;
    const u8 = lx2_toU8(value);
    return u8 ? u8.length : String(value).length;
  }
  static concat(list, totalLength) {
    let total = 0;
    for (const item of list) {
      if (!lx2_isBytes(item)) throw new TypeError('"list" argument must be an Array of Buffers');
      total += lx2_toU8(item).length;
    }
    const size = totalLength === undefined ? total : Number(totalLength);
    const out = new Buffer(size);
    let offset = 0;
    for (const item of list) {
      const u8 = lx2_toU8(item);
      out.set(u8.subarray(0, Math.max(0, size - offset)), offset);
      offset += u8.length;
    }
    return out;
  }
  static compare(a, b) { return lx2_compareBytes(lx2_toU8(a), lx2_toU8(b)); }

  toString(encoding, start, end) {
    if (arguments.length === 0) return lx2_utf8Decode(this);
    return lx2_encodeBytes(this, encoding, start === undefined ? 0 : start >>> 0, end === undefined ? this.length : end >>> 0);
  }
  toJSON() { return { type: 'Buffer', data: Array.prototype.slice.call(this) }; }
  equals(other) {
    const u8 = lx2_toU8(other);
    return !!u8 && u8.length === this.length && lx2_compareBytes(this, u8) === 0;
  }
  compare(other) { return lx2_compareBytes(this, lx2_toU8(other)); }
  copy(target, targetStart = 0, sourceStart = 0, sourceEnd = this.length) {
    const slice = this.subarray(sourceStart, sourceEnd);
    target.set(slice, targetStart);
    return slice.length;
  }
  fill(value, offset, end, encoding) {
    let from = offset === undefined ? 0 : offset;
    let to = end === undefined ? this.length : end;
    if (typeof offset === 'string') { encoding = end; end = undefined; from = 0; to = this.length; }
    if (typeof value === 'string' && value.length === 0) return this;
    const pattern = typeof value === 'string' ? lx2_decodeString(value, encoding) : [Number(value) & 0xff];
    for (let i = from; i < to; i++) this[i] = pattern[(i - from) % pattern.length];
    return this;
  }
  _search(target, byteOffset, backwards) {
    const needle = typeof target === 'string' ? lx2_decodeString(target, 'utf8') : typeof target === 'number' ? Uint8Array.of(target & 0xff) : lx2_toU8(target);
    if (!needle) throw new TypeError('target must be a string, number or Buffer');
    const from = byteOffset === undefined ? (backwards ? this.length - needle.length : 0) : byteOffset;
    if (needle.length === 0) return Math.min(Math.max(from, 0), this.length);
    if (backwards) {
      for (let i = Math.min(from, this.length - needle.length); i >= 0; i--) {
        let ok = true;
        for (let j = 0; j < needle.length; j++) if (this[i + j] !== needle[j]) { ok = false; break; }
        if (ok) return i;
      }
      return -1;
    }
    for (let i = Math.max(from, 0); i <= this.length - needle.length; i++) {
      let ok = true;
      for (let j = 0; j < needle.length; j++) if (this[i + j] !== needle[j]) { ok = false; break; }
      if (ok) return i;
    }
    return -1;
  }
  indexOf(target, byteOffset, encoding) { return this._search(target, byteOffset, false); }
  lastIndexOf(target, byteOffset, encoding) { return this._search(target, byteOffset, true); }
  includes(target, byteOffset, encoding) { return this._search(target, byteOffset, false) !== -1; }

  readUInt8(offset = 0) { return this[offset]; }
  readInt8(offset = 0) { return (this[offset] << 24) >> 24; }
  readUInt16BE(offset = 0) { return (this[offset] << 8) | this[offset + 1]; }
  readUInt16LE(offset = 0) { return (this[offset + 1] << 8) | this[offset]; }
  readInt16BE(offset = 0) { return ((this[offset] << 8) | this[offset + 1]) << 16 >> 16; }
  readInt16LE(offset = 0) { return ((this[offset + 1] << 8) | this[offset]) << 16 >> 16; }
  readUInt32BE(offset = 0) { return ((this[offset] << 24) >>> 0) + (this[offset + 1] << 16) + (this[offset + 2] << 8) + this[offset + 3]; }
  readUInt32LE(offset = 0) { return ((this[offset + 3] << 24) >>> 0) + (this[offset + 2] << 16) + (this[offset + 1] << 8) + this[offset]; }
  readInt32BE(offset = 0) { return (this[offset] << 24) | (this[offset + 1] << 16) | (this[offset + 2] << 8) | this[offset + 3]; }
  readInt32LE(offset = 0) { return (this[offset + 3] << 24) | (this[offset + 2] << 16) | (this[offset + 1] << 8) | this[offset]; }
  readUIntBE(offset, byteLength) {
    let value = 0;
    for (let i = 0; i < byteLength; i++) value = value * 256 + this[offset + i];
    return value;
  }
  readUIntLE(offset, byteLength) {
    let value = 0;
    for (let i = byteLength - 1; i >= 0; i--) value = value * 256 + this[offset + i];
    return value;
  }
  readIntBE(offset, byteLength) {
    let value = this.readUIntBE(offset, byteLength);
    if (this[offset] & 0x80) value -= 2 ** (8 * byteLength);
    return value;
  }
  readIntLE(offset, byteLength) {
    let value = this.readUIntLE(offset, byteLength);
    if (this[offset + byteLength - 1] & 0x80) value -= 2 ** (8 * byteLength);
    return value;
  }
  _view() { return new DataView(this.buffer, this.byteOffset, this.byteLength); }
  readBigUInt64BE(offset = 0) { return this._view().getBigUint64(offset, false); }
  readBigUInt64LE(offset = 0) { return this._view().getBigUint64(offset, true); }
  readBigInt64BE(offset = 0) { return this._view().getBigInt64(offset, false); }
  readBigInt64LE(offset = 0) { return this._view().getBigInt64(offset, true); }
  readFloatBE(offset = 0) { return this._view().getFloat32(offset, false); }
  readFloatLE(offset = 0) { return this._view().getFloat32(offset, true); }
  readDoubleBE(offset = 0) { return this._view().getFloat64(offset, false); }
  readDoubleLE(offset = 0) { return this._view().getFloat64(offset, true); }

  write(string, offset, length, encoding) {
    let from = 0;
    let limit = this.length;
    let enc = 'utf8';
    if (typeof offset === 'string') { enc = offset; from = 0; } else if (typeof length === 'string') { enc = length; from = offset ?? 0; } else { enc = encoding ?? 'utf8'; from = offset ?? 0; limit = length === undefined ? this.length : from + Number(length); }
    const bytes = typeof string === 'string' ? lx2_decodeString(string, enc) : lx2_toU8(string);
    if (!bytes) throw new TypeError('string must be a string or Buffer');
    const n = Math.min(bytes.length, Math.max(0, limit - from));
    this.set(bytes.subarray(0, n), from);
    return n;
  }
  writeUInt8(value, offset = 0) { this[offset] = Number(value) & 0xff; return 1; }
  writeInt8(value, offset = 0) { return this.writeUInt8(value, offset); }
  writeUInt16BE(value, offset = 0) { value = Number(value); this[offset] = (value >> 8) & 0xff; this[offset + 1] = value & 0xff; return 2; }
  writeUInt16LE(value, offset = 0) { value = Number(value); this[offset] = value & 0xff; this[offset + 1] = (value >> 8) & 0xff; return 2; }
  writeInt16BE(value, offset = 0) { return this.writeUInt16BE(value, offset); }
  writeInt16LE(value, offset = 0) { return this.writeUInt16LE(value, offset); }
  writeUInt32BE(value, offset = 0) { value = Number(value) >>> 0; this[offset] = value >>> 24; this[offset + 1] = (value >>> 16) & 0xff; this[offset + 2] = (value >>> 8) & 0xff; this[offset + 3] = value & 0xff; return 4; }
  writeUInt32LE(value, offset = 0) { value = Number(value) >>> 0; this[offset] = value & 0xff; this[offset + 1] = (value >>> 8) & 0xff; this[offset + 2] = (value >>> 16) & 0xff; this[offset + 3] = value >>> 24; return 4; }
  writeInt32BE(value, offset = 0) { return this.writeUInt32BE(value, offset); }
  writeInt32LE(value, offset = 0) { return this.writeUInt32LE(value, offset); }
  writeUIntBE(value, offset, byteLength) {
    value = Number(value);
    for (let i = byteLength - 1; i >= 0; i--) { this[offset + i] = value & 0xff; value = Math.floor(value / 256); }
    return byteLength;
  }
  writeUIntLE(value, offset, byteLength) {
    value = Number(value);
    for (let i = 0; i < byteLength; i++) { this[offset + i] = value & 0xff; value = Math.floor(value / 256); }
    return byteLength;
  }
  writeIntBE(value, offset, byteLength) { return this.writeUIntBE(value < 0 ? value + 2 ** (8 * byteLength) : value, offset, byteLength); }
  writeIntLE(value, offset, byteLength) { return this.writeUIntLE(value < 0 ? value + 2 ** (8 * byteLength) : value, offset, byteLength); }
  writeBigUInt64BE(value, offset = 0) { this._view().setBigUint64(offset, BigInt(value), false); return 8; }
  writeBigUInt64LE(value, offset = 0) { this._view().setBigUint64(offset, BigInt(value), true); return 8; }
  writeBigInt64BE(value, offset = 0) { this._view().setBigInt64(offset, BigInt(value), false); return 8; }
  writeBigInt64LE(value, offset = 0) { this._view().setBigInt64(offset, BigInt(value), true); return 8; }
  writeFloatBE(value, offset = 0) { this._view().setFloat32(offset, value, false); return 4; }
  writeFloatLE(value, offset = 0) { this._view().setFloat32(offset, value, true); return 4; }
  writeDoubleBE(value, offset = 0) { this._view().setFloat64(offset, value, false); return 8; }
  writeDoubleLE(value, offset = 0) { this._view().setFloat64(offset, value, true); return 8; }
  swap16() { for (let i = 0; i + 1 < this.length; i += 2) { const t = this[i]; this[i] = this[i + 1]; this[i + 1] = t; } return this; }
  swap32() { this.swap16(); for (let i = 0; i + 3 < this.length; i += 4) { const t = this[i]; this[i] = this[i + 2]; this[i + 2] = t; } return this; }
  swap64() { this.swap32(); for (let i = 0; i + 7 < this.length; i += 8) for (let j = 0; j < 4; j++) { const t = this[i + j]; this[i + j] = this[i + 7 - j]; this[i + 7 - j] = t; } return this; }
}

function lx2_compareBytes(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}
