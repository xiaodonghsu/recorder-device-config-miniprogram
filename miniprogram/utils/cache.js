// SSID/密码缓存：本地 Storage + uassist.cn/ncc/cache 远端接口
const STORAGE_KEY = 'recorder_wifi_credentials_v1';
const API = 'https://uassist.cn/ncc/cache/';
const BOUNDARY = '----RecorderWifiBoundary20261210';

function readLocal() {
  try {
    const value = wx.getStorageSync(STORAGE_KEY);
    return value && typeof value === 'object' ? value : {};
  } catch (_) {
    return {};
  }
}

function writeLocal(map) {
  try {
    wx.setStorageSync(STORAGE_KEY, map);
    return true;
  } catch (_) {
    return false;
  }
}

function getLocalPassword(ssid) {
  if (!ssid) return '';
  const map = readLocal();
  return map[ssid] || '';
}

function saveLocalPassword(ssid, password) {
  if (!ssid || !password) return false;
  const map = readLocal();
  map[ssid] = password;
  return writeLocal(map);
}

function localSsids() {
  const map = readLocal();
  return Object.keys(map).sort();
}

function request(options) {
  return new Promise((resolve, reject) => {
    wx.request(
      Object.assign({}, options, {
        success: resolve,
        fail: (err) => reject(new Error((err && err.errMsg) || '网络请求失败')),
      })
    );
  });
}

// 查询语义：type 固定为 value，name 为 SSID。
// 用户给的 ?type={{ssid}}&name={{password}} 形式经接口实测返回 unknown type。
function getRemotePassword(ssid) {
  if (!ssid) return Promise.resolve('');
  return request({
    url: API + '?type=value&name=' + encodeURIComponent(ssid),
    method: 'GET',
    header: { 'content-type': 'application/json' },
    timeout: 10000,
  })
    .then((res) => {
      const data = res.data;
      if (res.statusCode !== 200 || !data) return '';
      if (typeof data === 'string' || typeof data === 'number') {
        const text = String(data);
        return text.indexOf('value not found') >= 0 ? '' : text;
      }
      if (typeof data.value === 'string') return data.value;
      return '';
    })
    .catch(() => '');
}

function multipartField(name, value) {
  return (
    '--' +
    BOUNDARY +
    '\r\n' +
    'Content-Disposition: form-data; name="' +
    name +
    '"\r\n\r\n' +
    value +
    '\r\n'
  );
}

function saveRemotePassword(ssid, password) {
  const body =
    multipartField('type', 'value') +
    multipartField('name', ssid) +
    multipartField('value', password) +
    '--' +
    BOUNDARY +
    '--\r\n';
  return request({
    url: API,
    method: 'POST',
    header: {
      'content-type': 'multipart/form-data; boundary=' + BOUNDARY,
    },
    data: body,
    timeout: 10000,
  }).then((res) => {
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error('缓存接口返回 ' + res.statusCode);
    }
    return true;
  });
}

module.exports = {
  getLocalPassword,
  saveLocalPassword,
  localSsids,
  getRemotePassword,
  saveRemotePassword,
};
