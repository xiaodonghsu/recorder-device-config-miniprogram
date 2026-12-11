// 蓝牙录音卡私有协议：帧封装、解析与业务命令
// 依据 recorder-browser-cli-demo 与录音卡厂商 SDK 协议整理。

const UUID = {
  service: '0000ae20-0000-1000-8000-00805f9b34fb',
  write: '0000ae21-0000-1000-8000-00805f9b34fb',
  notify: '0000ae22-0000-1000-8000-00805f9b34fb',
  keyNotify: '0000ae23-0000-1000-8000-00805f9b34fb',
};

const CMD = {
  BATTERY: [0, 3],
  BATTERY_RES: [0, 4],
  CAPACITY: [0, 1],
  CAPACITY_RES: [0, 2],
  VERSION: [0, 10],
  VERSION_RES: [0, 11],
  SN: [0, 12],
  SN_RES: [0, 13],
  AUTH: [0, 50],
  AUTH_RES: [0, 51],
  RECORD_STATUS: [3, 19],
  RECORD_STATUS_RES: [3, 20],
  GAIN: [3, 25],
  GAIN_RES: [3, 26],
  WIFI_SET: [6, 0],
  WIFI_SET_RES: [6, 1],
  WIFI_RESET: [6, 5],
  WIFI_RESET_RES: [6, 6],
  WIFI_GET: [6, 7],
  WIFI_GET_RES: [6, 8],
};

function toUint8(buffer) {
  if (buffer instanceof Uint8Array) return buffer;
  return new Uint8Array(buffer);
}

function toBuffer(bytes) {
  const out = new Uint8Array(bytes.length);
  out.set(bytes);
  return out.buffer;
}

function utf8Encode(text) {
  // 小程序环境没有 TextEncoder，用内置 API 做 UTF-8 编码
  const raw = encodeURIComponent(text).replace(/%([0-9A-F]{2})/g, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16))
  );
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i) & 0xff;
  return bytes;
}

function utf8Decode(bytes, stopAtNul) {
  let slice = bytes;
  if (stopAtNul) {
    let end = 0;
    while (end < bytes.length && bytes[end] !== 0) end++;
    slice = bytes.slice(0, end);
  }
  let raw = '';
  for (let i = 0; i < slice.length; i++) {
    raw += String.fromCharCode(slice[i]);
  }
  try {
    return decodeURIComponent(
      raw.replace(/%/g, '%25').replace(/\+/g, '%2B').replace(
        /[\x80-\xff]/g,
        (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
      )
    );
  } catch (_) {
    return raw;
  }
}

function crc16(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 8;
    for (let j = 0; j < 8; j++) {
      crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
    }
  }
  return crc;
}

function frame(seq, data) {
  if (!data || !data.length || data.length > 8192) {
    throw new Error('协议数据长度须在 1～8192 字节之间');
  }
  const bytes = new Uint8Array(data.length + 6);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0x5a;
  bytes[1] = seq & 0xff;
  view.setUint16(4, data.length, true);
  bytes.set(data, 6);
  view.setUint16(2, crc16(bytes.subarray(4)), true);
  return bytes;
}

function command(seq, type, cmd, params) {
  const tail = params || [];
  const data = new Uint8Array(2 + tail.length);
  data[0] = type;
  data[1] = cmd;
  data.set(tail, 2);
  return frame(seq, data);
}

function keyOf(type, cmd) {
  return type + '-' + cmd;
}

class FrameParser {
  constructor(onError) {
    this.onError = onError || function () {};
    this.buffer = new Uint8Array(0);
    this.crcErrors = 0;
  }

  reset() {
    this.buffer = new Uint8Array(0);
  }

  feed(chunk) {
    const incoming = toUint8(chunk);
    const merged = new Uint8Array(this.buffer.length + incoming.length);
    merged.set(this.buffer, 0);
    merged.set(incoming, this.buffer.length);
    this.buffer = merged;
    const frames = [];
    while (this.buffer.length) {
      let start = 0;
      while (start < this.buffer.length && this.buffer[start] !== 0x5a) start++;
      if (start >= this.buffer.length) {
        this.reset();
        break;
      }
      if (start) this.buffer = this.buffer.slice(start);
      if (this.buffer.length < 6) break;
      const view = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset,
        this.buffer.byteLength
      );
      const len = view.getUint16(4, true);
      if (!len || len > 8192) {
        this.buffer = this.buffer.slice(1);
        continue;
      }
      if (this.buffer.length < len + 6) break;
      const raw = this.buffer.slice(0, len + 6);
      if (view.getUint16(2, true) !== crc16(raw.subarray(4))) {
        this.crcErrors++;
        this.onError('CRC 校验失败，已丢弃损坏帧');
        this.buffer = this.buffer.slice(1);
        continue;
      }
      const data = raw.slice(6);
      frames.push({
        seq: raw[1],
        type: data[0],
        cmd: data.length > 1 ? data[1] : null,
        body: data.slice(2),
      });
      this.buffer = this.buffer.slice(len + 6);
    }
    return frames;
  }
}

function u16be(value) {
  const out = new Uint8Array(2);
  out[0] = (value >> 8) & 0xff;
  out[1] = value & 0xff;
  return out;
}

function wifiSetParams(ssid, password) {
  const ssidBytes = utf8Encode(ssid);
  const pwdBytes = utf8Encode(password);
  if (ssidBytes.length > 65535 || pwdBytes.length > 65535) {
    throw new Error('SSID 或密码过长');
  }
  const out = new Uint8Array(4 + ssidBytes.length + pwdBytes.length);
  out.set(u16be(ssidBytes.length), 0);
  out.set(ssidBytes, 2);
  out.set(u16be(pwdBytes.length), 2 + ssidBytes.length);
  out.set(pwdBytes, 4 + ssidBytes.length);
  return out;
}

function parseWifiStatus(body) {
  if (!body || body.length < 3) return null;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const len = view.getUint16(0, false);
  if (len + 3 > body.length) return null;
  const ssid = utf8Decode(body.slice(2, 2 + len), false);
  const status = body[2 + len];
  return { ssid: ssid, status: status, connected: status === 0 };
}

function parseCapacity(body) {
  if (!body || body.length < 8) return null;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const remaining = view.getUint32(0, true);
  const total = view.getUint32(4, true);
  const toSize = (kb) => {
    const bytes = kb * 1024;
    if (bytes >= 1024 * 1024 * 1024) {
      return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    }
    if (bytes >= 1024 * 1024) {
      return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    }
    return Math.round(bytes / 1024) + ' KB';
  };
  // 剩余容量百分比：用于界面指示卡片，异常值收敛到 0~100
  const ratio = total > 0 ? remaining / total : 0;
  const remainingPercent = Math.max(0, Math.min(100, Math.round(ratio * 100)));
  return {
    remaining: remaining,
    total: total,
    used: total > remaining ? total - remaining : 0,
    remainingText: toSize(remaining),
    totalText: toSize(total),
    usedText: toSize(total > remaining ? total - remaining : 0),
    remainingPercent: remainingPercent,
    usedPercent: 100 - remainingPercent,
  };
}

function firstByteText(body) {
  return body && body.length ? String(body[0]) : '';
}

// AuthKey：64 位十六进制，可带 0x 前缀，转为 32 字节
function authKeyBytes(value) {
  const raw = String(value || '').trim().replace(/^0x/i, '');
  if (!/^[a-f0-9]{64}$/i.test(raw)) {
    throw new Error('AuthKey 须为 64 位十六进制字符');
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(raw.substr(i * 2, 2), 16);
  }
  return out;
}

module.exports = {
  UUID,
  CMD,
  CRC_TEST: crc16,
  toUint8,
  toBuffer,
  utf8Encode,
  utf8Decode,
  frame,
  command,
  keyOf,
  FrameParser,
  wifiSetParams,
  parseWifiStatus,
  parseCapacity,
  firstByteText,
  authKeyBytes,
};
