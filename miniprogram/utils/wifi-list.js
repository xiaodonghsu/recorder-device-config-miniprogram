// 尝试读取手机周边 2.4G Wi-Fi 列表。
// 微信 Wi-Fi 系列接口官方标注「已下架」，因此必须保留手动输入 SSID 的兜底路径。
function wxCall(name, options) {
  return new Promise((resolve, reject) => {
    if (typeof wx[name] !== 'function') {
      reject(new Error('__API_UNAVAILABLE__'));
      return;
    }
    wx[name](
      Object.assign({}, options || {}, {
        success: resolve,
        fail: (err) => reject(new Error((err && err.errMsg) || name + ' 失败')),
      })
    );
  });
}

function is2_4G(item) {
  const freq = Number(item.frequency || item.freq || 0);
  if (freq > 0) return freq >= 2400 && freq < 5000;
  const band = String(item.band || item.bandName || '').toLowerCase();
  if (band.indexOf('5g') >= 0 || band.indexOf('6g') >= 0) return false;
  if (band.indexOf('2.4') >= 0) return true;
  // 小程序返回的条目通常不含频段；保留但标注为未知频段
  return true;
}

function normalize(item) {
  const ssid = item.SSID || item.ssid || '';
  return {
    ssid: ssid,
    bssid: item.BSSID || item.bssid || '',
    signal: Number(item.signalStrength || 0),
    secure: !!item.secure,
    knownBand: !!(item.frequency || item.band || item.bandName),
    is24: is2_4G(item),
  };
}

function scanWifiList(timeoutMs) {
  const duration = timeoutMs || 8000;
  const can =
    typeof wx.canIUse !== 'function' ||
    wx.canIUse('getWifiList') ||
    wx.canIUse('startWifi');
  if (!can) {
    return Promise.reject(new Error('__API_UNAVAILABLE__'));
  }
  return wxCall('authorize', { scope: 'scope.userLocation' })
    .catch((err) => {
      if (String(err.message).indexOf('__API_UNAVAILABLE__') >= 0) throw err;
      throw new Error('__LOCATION_DENIED__');
    })
    .then(() => wxCall('startWifi', {}))
    .then(
      () =>
        new Promise((resolve, reject) => {
          if (typeof wx.onGetWifiList !== 'function') {
            reject(new Error('__API_UNAVAILABLE__'));
            return;
          }
          let finished = false;
          const timer = setTimeout(() => {
            if (finished) return;
            finished = true;
            wx.offGetWifiList && wx.offGetWifiList(handler);
            reject(new Error('__SCAN_TIMEOUT__'));
          }, duration);
          const handler = (res) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            wx.offGetWifiList && wx.offGetWifiList(handler);
            const map = {};
            (res.wifiList || []).forEach((item) => {
              const one = normalize(item);
              if (!one.ssid || !one.is24) return;
              if (!map[one.ssid] || map[one.ssid].signal < one.signal) {
                map[one.ssid] = one;
              }
            });
            resolve(
              Object.keys(map)
                .map((k) => map[k])
                .sort((a, b) => b.signal - a.signal)
            );
          };
          wx.onGetWifiList(handler);
          wxCall('getWifiList', {}).catch((err) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            wx.offGetWifiList && wx.offGetWifiList(handler);
            reject(err);
          });
        })
    );
}

module.exports = { scanWifiList };
