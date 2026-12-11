// BLE 广播指纹解析：按广播内容识别录音卡，不再依赖 RSSI 信号强度排序
//
// 微信 wx.onBluetoothDeviceFound / wx.getBluetoothDevices 设备对象中的广播字段（官方文档）：
//   advertisData         ArrayBuffer    广播数据段中的 ManufacturerData 数据段
//                                      （部分机型/基础库返回整段原始广播，含 0x01/0x02/0x09/0xFF TLV）
//   advertisServiceUUIDs Array<string>  广播数据段中的 ServiceUUIDs 数据段（AD Type 0x02/0x03 等）
//   localName            string         广播数据段中的 LocalName 数据段（AD Type 0x08/0x09）
//   serviceData          Object         广播数据段中的 ServiceData 数据段（AD Type 0x16 等）
//
// 注意：官方未单独暴露 AD Type 0x01 Flags。仅当 advertisData 为完整广播 TLV 时可校验 0x06；
// 不可见时按「不拦截」处理（能被扫描到本身即意味着处于可发现态），并在诊断摘要里标明。
// 另外 Android 端会把广播包与 Scan Response 的 ManufacturerData 合并，且顺序可能与 iOS 相反，
// 因此公司标识不能只取前 2 字节，需要在整个字节序列中检索。

const COMPANY_ID = 0xd530; // 厂商公司标识
const SERVICE_UUID16 = 0xae20; // 16-bit 业务服务 UUID
const FLAGS_EXPECTED = 0x06; // LE General Discoverable + BR/EDR Not Supported

const AD = {
  FLAGS: 0x01,
  UUID16_MORE: 0x02,
  UUID16_COMPLETE: 0x03,
  UUID32_MORE: 0x04,
  UUID32_COMPLETE: 0x05,
  UUID128_MORE: 0x06,
  UUID128_COMPLETE: 0x07,
  NAME_SHORT: 0x08,
  NAME_COMPLETE: 0x09,
  SERVICE_DATA_16: 0x16,
  MANUFACTURER: 0xff,
};

const KNOWN_TYPES = [
  AD.FLAGS,
  AD.UUID16_MORE,
  AD.UUID16_COMPLETE,
  AD.UUID32_MORE,
  AD.UUID32_COMPLETE,
  AD.UUID128_MORE,
  AD.UUID128_COMPLETE,
  AD.NAME_SHORT,
  AD.NAME_COMPLETE,
  0x0a, // Tx Power Level
  AD.SERVICE_DATA_16,
  0x19, // Appearance
  AD.MANUFACTURER,
];

function toBytes(value) {
  if (!value) return new Uint8Array(0);
  if (value instanceof Uint8Array) return value;
  if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (Array.isArray(value)) return new Uint8Array(value);
  if (typeof value === 'string') {
    const hex = value.replace(/[^0-9a-fA-F]/g, '');
    if (!hex || hex.length % 2) return new Uint8Array(0);
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(hex.substr(i * 2, 2), 16);
    }
    return out;
  }
  // 兼容带 byteOffset 的 TypedArray / DataView
  if (value.buffer && typeof value.byteLength === 'number') {
    return new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength);
  }
  return new Uint8Array(0);
}

function hexByte(value) {
  return ('0' + (value & 0xff).toString(16)).slice(-2);
}

function hexPreview(value, max) {
  const bytes = toBytes(value);
  const limit = Math.min(bytes.length, max || 16);
  const parts = [];
  for (let i = 0; i < limit; i++) parts.push(hexByte(bytes[i]));
  return parts.join(' ') + (bytes.length > limit ? ' …' : '');
}

// 微信返回的 UUID 可能是 "AE20" 或 "0000AE20-0000-1000-8000-00805F9B34FB"
function uuidHasAe20(value) {
  const u = String(value || '')
    .toLowerCase()
    .replace(/[^0-9a-f]/g, '');
  return u === 'ae20' || u.indexOf('ae20') >= 0;
}

function decodeName(bytes) {
  const data = toBytes(bytes);
  let raw = '';
  for (let i = 0; i < data.length && data[i] !== 0; i++) {
    raw += String.fromCharCode(data[i]);
  }
  try {
    return decodeURIComponent(
      raw.replace(/%/g, '%25').replace(/\+/g, '%2B').replace(/[\x80-\xff]/g, (c) => {
        return '%' + c.charCodeAt(0).toString(16).toUpperCase();
      })
    );
  } catch (_) {
    return raw;
  }
}

// 按 Length / AD Type / AD Data 解析广播 TLV；长度不自洽时安全中止
function parseAdStructures(value) {
  const data = toBytes(value);
  const out = {
    structures: [],
    flags: null,
    uuid16: [],
    uuid128: [],
    shortName: '',
    completeName: '',
    companies: [],
    knownCount: 0,
    covered: 0,
    looksComplete: false,
  };
  let i = 0;
  while (i + 1 < data.length) {
    const len = data[i];
    if (len === 0) {
      i += 1;
      continue; // 尾部 0 填充
    }
    if (i + 1 + len > data.length) break;
    const type = data[i + 1];
    const payload = data.slice(i + 2, i + 1 + len);
    out.structures.push({ type: type, data: payload });
    out.covered = i + 1 + len;
    if (KNOWN_TYPES.indexOf(type) >= 0) out.knownCount += 1;
    if (type === AD.FLAGS && payload.length) out.flags = payload[0];
    if (type === AD.UUID16_MORE || type === AD.UUID16_COMPLETE) {
      for (let k = 0; k + 1 < payload.length; k += 2) {
        out.uuid16.push(payload[k] | (payload[k + 1] << 8));
      }
    }
    if (type === AD.UUID128_MORE || type === AD.UUID128_COMPLETE) {
      out.uuid128.push(hexPreview(payload, payload.length).replace(/ /g, ''));
    }
    if (type === AD.NAME_SHORT && !out.shortName) out.shortName = decodeName(payload);
    if (type === AD.NAME_COMPLETE && !out.completeName) {
      out.completeName = decodeName(payload);
    }
    if (type === AD.MANUFACTURER && payload.length >= 2) {
      out.companies.push({
        company: payload[0] | (payload[1] << 8), // BLE 规范：小端
        companyBE: (payload[0] << 8) | payload[1], // 兼容按大端写入的固件
        data: payload.slice(2),
      });
    }
    i += 1 + len;
  }
  // 至少两个已知 AD 段且长度覆盖完整，才认为是「整段广播」，此时 Flags 才可信
  out.looksComplete =
    out.knownCount >= 2 && out.covered >= data.length - 2 && data.length > 0;
  return out;
}

// 在整个字节序列中检索公司标识：兼容纯 ManufacturerData 内容与多段合并顺序颠倒
function findCompany(value) {
  const data = toBytes(value);
  const hits = [];
  for (let i = 0; i + 1 < data.length; i++) {
    const le = data[i] | (data[i + 1] << 8);
    const be = (data[i] << 8) | data[i + 1];
    if (le === COMPANY_ID || be === COMPANY_ID) {
      hits.push({ offset: i, littleEndian: le === COMPANY_ID });
      if (hits.length >= 4) break;
    }
  }
  return hits;
}

function serviceDataKeys(serviceData) {
  if (!serviceData || typeof serviceData !== 'object') return [];
  return Object.keys(serviceData);
}

// 设备原始广播快照：多次回调可能分批给出字段，统一收口后再解析
function snapshotDevice(device) {
  const d = device || {};
  const uuids = Array.isArray(d.advertisServiceUUIDs) ? d.advertisServiceUUIDs.slice() : [];
  // 兼容个别环境仍使用 serviceUuids 字段名
  if (Array.isArray(d.serviceUuids)) {
    d.serviceUuids.forEach((u) => {
      if (uuids.indexOf(u) < 0) uuids.push(u);
    });
  }
  const sd = {};
  serviceDataKeys(d.serviceData).forEach((k) => {
    sd[k] = d.serviceData[k];
  });
  return {
    deviceId: d.deviceId || '',
    name: d.name || '',
    localName: d.localName || '',
    RSSI: typeof d.RSSI === 'number' ? d.RSSI : undefined,
    advertisData: toBytes(d.advertisData),
    advertisServiceUUIDs: uuids,
    serviceData: sd,
  };
}

function mergeDevice(prev, device) {
  const next = snapshotDevice(device);
  if (!prev) return next;
  const out = {
    deviceId: prev.deviceId || next.deviceId,
    name: prev.name || next.name,
    localName: prev.localName.length >= next.localName.length ? prev.localName : next.localName,
    RSSI: typeof next.RSSI === 'number' ? next.RSSI : prev.RSSI,
    // 合并的多厂商段顺序在 Android/iOS 不一致，取信息量更大的一份，避免拼接产生伪公司 ID
    advertisData:
      next.advertisData.length > prev.advertisData.length
        ? next.advertisData
        : prev.advertisData,
    advertisServiceUUIDs: prev.advertisServiceUUIDs.slice(),
    serviceData: Object.assign({}, prev.serviceData),
  };
  next.advertisServiceUUIDs.forEach((u) => {
    if (out.advertisServiceUUIDs.indexOf(u) < 0) out.advertisServiceUUIDs.push(u);
  });
  serviceDataKeys(next.serviceData).forEach((k) => {
    out.serviceData[k] = next.serviceData[k];
  });
  return out;
}

// 汇总判定：返回是否满足用户要求的四项广播特征，以及置信分与诊断摘要
function parseAdvertisement(device) {
  const snap = snapshotDevice(device);
  const bytes = snap.advertisData;
  const ad = parseAdStructures(bytes);

  // 1) AD Type 0x01 Flags = 0x06（仅在完整广播可见时校验）
  const flags = ad.looksComplete ? ad.flags : null;
  const flagsOk = flags === null ? null : flags === FLAGS_EXPECTED;

  // 2) AD Type 0x02 / 0x03：16-bit Service UUID 含 0xAE20
  let uuidHit = false;
  if (ad.uuid16.indexOf(SERVICE_UUID16) >= 0) uuidHit = true;
  if (snap.advertisServiceUUIDs.some(uuidHasAe20)) uuidHit = true;
  if (serviceDataKeys(snap.serviceData).some(uuidHasAe20)) uuidHit = true;
  if (ad.uuid128.some((u) => u.indexOf('ae20') >= 0)) uuidHit = true;

  // 3) AD Type 0xFF：厂商公司标识 0xD530
  let companyHit = ad.companies.some(
    (c) => c.company === COMPANY_ID || c.companyBE === COMPANY_ID
  );
  let companyHits = [];
  if (!companyHit) companyHits = findCompany(bytes);
  if (companyHits.length) companyHit = true;

  // 4) AD Type 0x09：完整名称（微信侧用 localName 近似，0x08 缩短名亦可）
  const completeName = ad.completeName;
  const shortName = ad.shortName;
  const localName = snap.localName || snap.name || '';
  const nameHit = !!(completeName || shortName || localName);

  const available =
    bytes.length > 0 ||
    snap.advertisServiceUUIDs.length > 0 ||
    !!snap.localName ||
    serviceDataKeys(snap.serviceData).length > 0;

  const score =
    (uuidHit ? 1 : 0) +
    (companyHit ? 1 : 0) +
    (nameHit ? 1 : 0) +
    (flagsOk === true ? 1 : 0);

  // Flags 不可见时不拦截（微信未暴露该段），可见且不等于 0x06 则判定不匹配
  const strict = uuidHit && companyHit && nameHit && flagsOk !== false;

  const detail =
    'Flags=' +
    (flags === null ? '不可见' : '0x' + hexByte(flags)) +
    ' UUID=' +
    (uuidHit ? 'AE20' : '--') +
    ' 厂商=' +
    (companyHit ? 'D530' : '--') +
    ' 名称=' +
    (completeName || localName || shortName || '--');

  return {
    available: available,
    flags: flags,
    flagsOk: flagsOk,
    uuidHit: uuidHit,
    companyHit: companyHit,
    companyOffset: companyHits.length ? companyHits[0].offset : -1,
    nameHit: nameHit,
    completeName: completeName,
    localName: localName,
    score: score,
    strict: strict,
    detail: detail,
    rawLength: bytes.length,
    rawPreview: hexPreview(bytes, 16),
  };
}

// 连接候选排序：置信度 > 广播指纹分 > RSSI。
// RSSI 只在同一置信度内起作用，弱信号的录音卡不会被周边强信号设备挤到后面。
function compareDevices(a, b) {
  const ca = a.confidence || 0;
  const cb = b.confidence || 0;
  if (ca !== cb) return cb - ca;
  const sa = a.adv ? a.adv.score : 0;
  const sb = b.adv ? b.adv.score : 0;
  if (sa !== sb) return sb - sa;
  // 降级核对时，名称命中的设备优先于纯噪声设备，避免又退化成按 RSSI 排队
  const na = a.nameHit ? 1 : 0;
  const nb = b.nameHit ? 1 : 0;
  if (na !== nb) return nb - na;
  return (b.rssi || 0) - (a.rssi || 0);
}

module.exports = {
  AD: AD,
  COMPANY_ID: COMPANY_ID,
  SERVICE_UUID16: SERVICE_UUID16,
  FLAGS_EXPECTED: FLAGS_EXPECTED,
  compareDevices: compareDevices,
  toBytes: toBytes,
  hexPreview: hexPreview,
  uuidHasAe20: uuidHasAe20,
  parseAdStructures: parseAdStructures,
  findCompany: findCompany,
  snapshotDevice: snapshotDevice,
  mergeDevice: mergeDevice,
  parseAdvertisement: parseAdvertisement,
};
