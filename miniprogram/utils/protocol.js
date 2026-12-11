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
  // TYPE=0 设备名称（依据 docs/设备名称协议.md V1.0，2026-12-11）
  // 请求 60/64 → 应答 61/65（N → N+1）；DATA 内 NAMELEN 为 2 字节小端。
  // 注意与 TYPE=6 直传族区分：直传 SSID 长度是大端，设备名是小端。
  DEVICE_NAME_SET: [0, 60],
  DEVICE_NAME_SET_RES: [0, 61],
  DEVICE_NAME_RESET: [0, 64],
  DEVICE_NAME_RESET_RES: [0, 65],
  // TYPE=3 录音控制（依据参考项目 docs/蓝牙录音卡通信协议.md 第 4 节）
  // 应答 CMD = 请求 CMD + 1，应答首字节 1 表示操作成功；
  // 注意与增益设置（3-27/3-28，成功值 0）区分。
  RECORD_START: [3, 1],
  RECORD_START_RES: [3, 2],
  RECORD_STOP: [3, 3],
  RECORD_STOP_RES: [3, 4],
  RECORD_PAUSE: [3, 5],
  RECORD_PAUSE_RES: [3, 6],
  RECORD_RESUME: [3, 7],
  RECORD_RESUME_RES: [3, 8],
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

// ===== 设备名称（TYPE=0，CMD 60/64）=====
// 需求口径：字母 / 数字 / 短横线 -，12 个字符以内。
// 长度下限 2 沿用固件协议（[A-Za-z0-9]{2,16}，1 字符会被设备拒绝）。
// 固件 SDK 逆向结果不含短横线（见协议文档「坑清单 #7」），因此含 - 的名称
// 虽通过界面校验，仍需在提交前二次确认：sdkCompatible 为 false 时可能被设备拒绝。
const DEVICE_NAME_MIN = 2;
const DEVICE_NAME_MAX = 12;
const DEVICE_NAME_PATTERN = /^[A-Za-z0-9-]+$/;
const DEVICE_NAME_SDK_PATTERN = /^[A-Za-z0-9]{2,16}$/;

function validateDeviceName(value) {
  const raw = String(value == null ? '' : value);
  const name = raw.trim();
  const base = {
    name: name,
    length: name.length,
    hasDash: name.indexOf('-') >= 0,
    sdkCompatible: DEVICE_NAME_SDK_PATTERN.test(name),
  };
  if (!name) {
    return Object.assign(base, { ok: false, reason: '请输入设备名称' });
  }
  if (!DEVICE_NAME_PATTERN.test(name)) {
    return Object.assign(base, {
      ok: false,
      reason: '仅支持字母、数字和短横线 -',
    });
  }
  if (name.length > DEVICE_NAME_MAX) {
    return Object.assign(base, { ok: false, reason: '最多 12 个字符' });
  }
  if (name.length < DEVICE_NAME_MIN) {
    return Object.assign(base, { ok: false, reason: '至少 2 个字符' });
  }
  if (!/[A-Za-z0-9]/.test(name)) {
    return Object.assign(base, {
      ok: false,
      reason: '名称须包含至少 1 个字母或数字',
    });
  }
  return Object.assign(base, { ok: true, reason: '' });
}

// 0-60 的 PARAMS：NAMELEN(2B 小端) + NAME(ASCII)。
// DATA = [TYPE=0][CMD=60] + PARAMS，整帧长 = 10 + len(name)。
// 校验失败直接抛错且不发帧（与协议文档「参数校验时机」一致）。
function deviceNameParams(value) {
  const v = validateDeviceName(value);
  if (!v.ok) throw new Error(v.reason);
  const out = new Uint8Array(2 + v.name.length);
  out[0] = v.name.length & 0xff;
  out[1] = (v.name.length >> 8) & 0xff;
  // 已限制为 ASCII 字符集，逐字符取低字节即为 ASCII，字节数 == 字符数
  for (let i = 0; i < v.name.length; i++) {
    out[2 + i] = v.name.charCodeAt(i) & 0xff;
  }
  return out;
}

// 0-61 / 0-65 应答：DATA = [0][CMD] + STATE(1B)；STATE=0 成功，1 失败。
// 外层 JSON 的 state 恒为 "0"，只看 device_name_state。
function parseDeviceNameResult(body) {
  if (!body || !body.length) {
    return { ok: false, state: -1, unknown: true };
  }
  return { ok: body[0] === 0, state: body[0], unknown: false };
}

// 请求 (TYPE,CMD) → 应答 CMD 列表，按 (TYPE, 应答CMD) 匹配，不按 SEQ 匹配。
// 协议并非一律 CMD+1：2-7→2-11、2-8→2-13、0-0 甚至没有专用应答。
// 显式列出可避免「由请求号推应答」在真机上错配（参考项目协议文档第 2、5 节）。
const RESPONSES = {
  '0-1': [2],
  '0-3': [4],
  '0-10': [11],
  '0-12': [13],
  '0-50': [51],
  '0-52': [53],
  '0-54': [55],
  // 设备名应答必须显式配对：设备发 0-61 不能唤醒等待 0-65 的调用
  '0-60': [61],
  '0-64': [65],
  '2-7': [11],
  '2-8': [13],
  '3-1': [2],
  '3-3': [4],
  '3-5': [6],
  '3-7': [8],
  '3-19': [20],
  '3-21': [22],
  '3-23': [24],
  '3-25': [26],
  '3-27': [28],
  '6-0': [1],
  '6-5': [6],
  '6-7': [8],
};

// 录音控制除专用应答 3-2/4/6/8 外，真机还可能回：
//   3-0 旧版通用应答（参考项目 legacyRecord 开关）、
//   3-1/3/5/7 设备主动上报的状态帧、
//   DATA 仅含 TYPE=3 的 ACK（由 BLE 层单独处理）。
// 这些都没有 result 字节，绝不能当成标准成功，必须再查 3-19 确认真实状态。
const RECORD_CONTROL_EXTRA = [0, 1, 3, 5, 7];

function responsesFor(type, cmd) {
  return (RESPONSES[type + '-' + cmd] || [cmd + 1]).slice();
}

function recordControlResponses(cmd) {
  const list = responsesFor(3, cmd);
  RECORD_CONTROL_EXTRA.forEach((c) => {
    if (list.indexOf(c) < 0) list.push(c);
  });
  return list;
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
  RESPONSES,
  RECORD_CONTROL_EXTRA,
  responsesFor,
  recordControlResponses,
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
  DEVICE_NAME_MIN,
  DEVICE_NAME_MAX,
  DEVICE_NAME_PATTERN,
  validateDeviceName,
  deviceNameParams,
  parseDeviceNameResult,
  firstByteText,
  authKeyBytes,
};
