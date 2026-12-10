const ble = require('../../utils/ble.js');
const P = require('../../utils/protocol.js');
const cache = require('../../utils/cache.js');
const wifiList = require('../../utils/wifi-list.js');

const DEFAULT_AUTH_KEY =
  '0xae4b1e65f7ba1282d2060876d324253c95e9475307b4e9e14f9a708dcc54b250';
const AUTH_KEY_STORAGE = 'recorder_auth_key_v1';

function nowText() {
  const d = new Date();
  const pad = (n) => (n < 10 ? '0' + n : String(n));
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

function gainText(value) {
  const map = { 1: '低', 2: '中', 3: '高' };
  return map[value] || (value ? '未知(' + value + ')' : '--');
}

Page({
  data: {
    connectionState: 'idle',
    connectionText: '未连接',
    scanning: false,
    devices: [],
    scanMessage: '',
    connectedName: '',
    authKey: DEFAULT_AUTH_KEY,
    authText: '未授权',
    authBusy: false,
    autoAuth: true,
    busy: false,
    info: {
      batteryText: '--',
      capacityText: '--',
      snText: '--',
      recordText: '--',
      gainText: '--',
      firmwareText: '--',
      updatedAt: '--',
    },
    wifi: {
      ssid: '--',
      statusText: '未查询',
      connected: false,
      updatedAt: '--',
      checking: false,
    },
    infoPollLeft: 30,
    wifiPollLeft: 5,
    ssidPanel: false,
    wifiList: [],
    wifiListState: 'idle',
    wifiListMessage: '',
    manualSsid: '',
    password: '',
    saveRemote: true,
    cachedSsids: [],
    passwordSource: '',
    logs: [],
  },

  onLoad() {
    ble.onLog = (msg) => this.appendLog(msg);
    ble.onFrame = (frame) => {
      if (frame.type === 6 && frame.cmd === 1) {
        this.appendLog('设备应答：WiFi 设置 ' + (frame.body[0] === 0 ? '成功' : '失败'));
      }
      if (frame.type === 3 && [1, 3, 5, 7].indexOf(frame.cmd) >= 0) {
        const text = { 1: '录音中', 3: '未录音', 5: '已暂停', 7: '录音中' }[frame.cmd];
        this.setData({ 'info.recordText': text });
        this.appendLog('设备上报录音状态：' + text);
      }
    };
    this.seconds = 0;
    this.infoBusy = false;
    this.wifiBusy = false;
    try {
      const saved = wx.getStorageSync(AUTH_KEY_STORAGE);
      if (saved) this.setData({ authKey: saved });
    } catch (_) {}
    this.loadCachedSsids();
  },

  onShow() {
    if (ble.connected) this.startTick();
  },

  onHide() {
    this.stopTick();
  },

  onUnload() {
    this.stopTick();
    ble.disconnect();
  },

  appendLog(message) {
    const logs = this.data.logs.slice();
    logs.unshift(nowText() + '  ' + message);
    this.setData({ logs: logs.slice(0, 40) });
  },

  loadCachedSsids() {
    this.setData({ cachedSsids: cache.localSsids() });
  },

  // ---------- 蓝牙扫描与连接 ----------
  scanDevices() {
    if (this.data.scanning) return;
    this.allDevices = [];
    this.setData({ scanning: true, scanMessage: '正在搜索蓝牙录音卡…', devices: [] });
    this.appendLog('开始扫描蓝牙设备（AE20 服务 或 L09/CB08/QS668/CAC10 等名称）');
    ble
      .scan(10000, (devices) => {
        this.allDevices = devices;
        const matched = devices.filter((d) => d.matched);
        this.setData({
          devices: matched,
          scanMessage: devices.length
            ? '发现 ' + devices.length + ' 个设备，匹配 ' + matched.length + ' 个'
            : '',
        });
      })
      .then(() => {
        const all = this.allDevices || [];
        const matched = all.filter((d) => d.matched);
        let message;
        if (!all.length) {
          message =
            '未发现任何蓝牙广播设备：请确认设备已开机、未连接其他手机；Android 还需开启系统定位并允许小程序定位权限';
        } else if (!matched.length) {
          message =
            '发现 ' + all.length + ' 个蓝牙设备，但未识别到录音卡（支持 L09/CB08/QS668/CAC10/AE20）';
        } else {
          message = '发现 ' + all.length + ' 个设备，匹配录音卡 ' + matched.length + ' 个';
        }
        this.setData({ scanning: false, devices: matched, scanMessage: message });
        this.appendLog('扫描结束，设备 ' + all.length + ' 个，匹配 ' + matched.length + ' 个');
      })
      .catch((err) => {
        this.setData({ scanning: false, scanMessage: err.message });
        this.appendLog('扫描失败：' + err.message);
      });
  },

  connectDevice(event) {
    const deviceId = event.currentTarget.dataset.id;
    const device = this.data.devices.find((d) => d.deviceId === deviceId);
    const name = device ? device.name : '录音卡';
    this.setData({ connectionState: 'connecting', connectionText: '连接中…' });
    this.appendLog('连接设备：' + name);
    ble
      .connect(deviceId)
      .then(() => {
        this.seconds = 0;
        this.setData({
          connectionState: 'connected',
          connectionText: '已连接',
          connectedName: name,
        });
        this.startTick();
        if (!this.data.autoAuth) {
          ble.authenticated = false;
          this.setData({ authText: '已跳过授权' });
          this.appendLog('连接成功，跳过 AuthKey 授权，直接读取设备状态');
          return Promise.resolve(false);
        }
        this.appendLog('连接成功，开始 AuthKey 授权');
        return this.authenticate(true);
      })
      .then(() => {
        this.refreshInfo();
        this.refreshWifi();
      })
      .catch((err) => {
        this.setData({ connectionState: 'idle', connectionText: '未连接' });
        wx.showToast({ title: err.message, icon: 'none' });
        this.appendLog('连接失败：' + err.message);
      });
  },

  onAuthKeyInput(event) {
    this.setData({ authKey: event.detail.value });
  },

  reauthenticate() {
    this.authenticate(false);
  },

  authenticate(silent) {
    if (!ble.connected) {
      if (!silent) wx.showToast({ title: '请先连接录音卡', icon: 'none' });
      return Promise.resolve(false);
    }
    let key;
    try {
      key = P.authKeyBytes(this.data.authKey);
    } catch (err) {
      if (!silent) wx.showToast({ title: err.message, icon: 'none' });
      return Promise.resolve(false);
    }
    this.setData({ authBusy: true, authText: '授权中…' });
    return ble
      .request(P.CMD.AUTH[0], P.CMD.AUTH[1], key, 5000)
      .then((body) => {
        const ok = body.length > 0 && body[0] === 0;
        ble.authenticated = ok;
        this.setData({ authText: ok ? '已授权' : '授权失败' });
        if (ok) {
          try {
            wx.setStorageSync(AUTH_KEY_STORAGE, this.data.authKey.trim());
          } catch (_) {}
          this.appendLog('AuthKey 授权通过');
        } else {
          this.appendLog('AuthKey 授权被设备拒绝（' + (body[0] || '空应答') + '）');
        }
        if (!ok && !silent) {
          wx.showToast({ title: '设备拒绝该 AuthKey', icon: 'none' });
        }
        return ok;
      })
      .catch((err) => {
        ble.authenticated = false;
        this.setData({ authText: '授权超时' });
        this.appendLog('AuthKey 授权失败：' + err.message);
        if (!silent) wx.showToast({ title: err.message, icon: 'none' });
        return false;
      })
      .then((ok) => {
        this.setData({ authBusy: false });
        return ok;
      });
  },

  disconnectDevice() {
    this.stopTick();
    ble.disconnect();
    this.setData({
      connectionState: 'idle',
      connectionText: '未连接',
      connectedName: '',
      authText: '未授权',
      infoPollLeft: 30,
      wifiPollLeft: 5,
    });
    this.appendLog('已断开蓝牙连接');
  },

  // ---------- 定时轮询 ----------
  startTick() {
    this.stopTick();
    this.tickTimer = setInterval(() => {
      this.seconds += 1;
      const infoLeft = 30 - (this.seconds % 30);
      const wifiLeft = 5 - (this.seconds % 5);
      this.setData({ infoPollLeft: infoLeft, wifiPollLeft: wifiLeft });
      if (this.seconds % 30 === 0) this.refreshInfo();
      if (this.seconds % 5 === 0) this.refreshWifi();
    }, 1000);
  },

  stopTick() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  },

  refreshInfo() {
    if (!ble.connected || this.infoBusy) return;
    this.infoBusy = true;
    const info = Object.assign({}, this.data.info);
    const jobs = [
      {
        key: 'batteryText',
        cmd: P.CMD.BATTERY,
        parse: (body) => {
          if (!body.length) return '--';
          const v = body[0];
          return v === 110 ? '充电中 (110)' : String(v) + '%';
        },
      },
      {
        key: 'capacityText',
        cmd: P.CMD.CAPACITY,
        parse: (body) => {
          const c = P.parseCapacity(body);
          return c ? c.remainingText + ' / ' + c.totalText : '--';
        },
      },
      {
        key: 'snText',
        cmd: P.CMD.SN,
        parse: (body) => P.utf8Decode(body, false) || '未知',
      },
      {
        key: 'recordText',
        cmd: P.CMD.RECORD_STATUS,
        parse: (body) => {
          return { 1: '录音中', 2: '未录音', 3: '已暂停' }[body[0]] || '未知';
        },
      },
      {
        key: 'gainText',
        cmd: P.CMD.GAIN,
        parse: (body) => gainText(body[0]),
      },
      {
        key: 'firmwareText',
        cmd: P.CMD.VERSION,
        parse: (body) => P.utf8Decode(body, true) || '未知',
      },
    ];
    Promise.all(
      jobs.map((job) =>
        ble
          .request(job.cmd[0], job.cmd[1])
          .then((body) => {
            info[job.key] = job.parse(body);
          })
          .catch((err) => {
            info[job.key] = '读取失败';
            this.appendLog('读取 ' + job.key + ' 失败：' + err.message);
          })
      )
    ).then(() => {
      info.updatedAt = nowText();
      this.setData({ info: info });
      this.infoBusy = false;
    });
  },

  refreshWifi(silent) {
    if (!ble.connected) return Promise.resolve(null);
    if (this.wifiBusy) return Promise.resolve(null);
    this.wifiBusy = true;
    this.setData({ 'wifi.checking': true });
    return ble
      .request(P.CMD.WIFI_GET[0], P.CMD.WIFI_GET[1])
      .then((body) => {
        const parsed = P.parseWifiStatus(body);
        if (!parsed) throw new Error('直传 WiFi 应答格式异常');
        this.setData({
          wifi: {
            ssid: parsed.ssid || '(未设置)',
            statusText: parsed.connected ? '已连接' : '未连接',
            connected: parsed.connected,
            updatedAt: nowText(),
            checking: false,
          },
        });
        if (!parsed.connected && !silent) {
          this.appendLog('设备当前未连接直传 WiFi');
        }
        return parsed;
      })
      .catch((err) => {
        this.setData({
          wifi: {
            ssid: '--',
            statusText: '查询失败',
            connected: false,
            updatedAt: nowText(),
            checking: false,
          },
        });
        if (!silent) this.appendLog('查询直传 WiFi 失败：' + err.message);
        return null;
      })
      .then((result) => {
        this.wifiBusy = false;
        return result;
      });
  },

  // ---------- WiFi 设置 ----------
  openSsidPanel() {
    this.setData({ ssidPanel: true, wifiListState: 'idle', wifiListMessage: '' });
    this.loadCachedSsids();
    this.scanWifiList();
  },

  closeSsidPanel() {
    this.setData({ ssidPanel: false });
  },

  noop() {},

  scanWifiList() {
    this.setData({ wifiListState: 'loading', wifiListMessage: '正在读取手机周边 Wi-Fi…' });
    wifiList
      .scanWifiList(8000)
      .then((list) => {
        this.setData({ wifiList: list, wifiListState: 'ready', wifiListMessage: '' });
        this.appendLog('读到 ' + list.length + ' 个 2.4G SSID');
      })
      .catch((err) => {
        const code = err.message;
        let message = code;
        if (code === '__API_UNAVAILABLE__') {
          message = '微信 Wi-Fi 列表接口当前不可用（官方已下架），请在下方手动输入 SSID';
        } else if (code === '__LOCATION_DENIED__') {
          message = '扫描 Wi-Fi 需要定位权限；可授权后重试，或手动输入 SSID';
        } else if (code === '__SCAN_TIMEOUT__') {
          message = '扫描超时（iOS 需到系统设置查看 Wi-Fi），请手动输入 SSID';
        }
        this.setData({ wifiList: [], wifiListState: 'error', wifiListMessage: message });
        this.appendLog('Wi-Fi 列表不可用：' + message);
      });
  },

  selectSsid(event) {
    const ssid = event.currentTarget.dataset.ssid;
    if (!ssid) return;
    this.setData({ manualSsid: ssid, password: '', passwordSource: '', ssidPanel: false });
    const local = cache.getLocalPassword(ssid);
    if (local) {
      this.setData({ password: local, passwordSource: '已从本地缓存读取密码' });
      return;
    }
    cache.getRemotePassword(ssid).then((pwd) => {
      if (pwd) {
        this.setData({ password: pwd, passwordSource: '已从远端缓存读取密码' });
      } else {
        this.setData({ passwordSource: '未找到缓存密码，请手动输入' });
      }
    });
  },

  onSsidInput(event) {
    this.setData({ manualSsid: event.detail.value });
  },

  onPasswordInput(event) {
    this.setData({ password: event.detail.value });
  },

  toggleSaveRemote() {
    this.setData({ saveRemote: !this.data.saveRemote });
  },

  toggleAutoAuth() {
    this.setData({ autoAuth: !this.data.autoAuth });
  },

  applyWifi() {
    if (!ble.connected) {
      wx.showToast({ title: '请先连接录音卡', icon: 'none' });
      return;
    }
    const ssid = this.data.manualSsid.trim();
    const password = this.data.password;
    if (!ssid) {
      wx.showToast({ title: '请输入 SSID', icon: 'none' });
      return;
    }
    if (!password) {
      wx.showToast({ title: '请输入密码', icon: 'none' });
      return;
    }
    this.setData({ busy: true });
    this.appendLog('下发直传 WiFi：' + ssid);
    let params;
    try {
      params = P.wifiSetParams(ssid, password);
    } catch (err) {
      this.setData({ busy: false });
      wx.showToast({ title: err.message, icon: 'none' });
      return;
    }
    ble
      .request(P.CMD.WIFI_SET[0], P.CMD.WIFI_SET[1], params, 10000)
      .then((body) => {
        const ok = body.length > 0 && body[0] === 0;
        if (!ok) throw new Error('设备返回设置失败');
        cache.saveLocalPassword(ssid, password);
        this.loadCachedSsids();
        if (this.data.saveRemote) {
          cache.saveRemotePassword(ssid, password).catch((e) => {
            this.appendLog('远端密码缓存失败：' + e.message);
          });
        }
        this.setData({
          busy: false,
          wifi: {
            ssid: ssid,
            statusText: '已下发，等待连接',
            connected: false,
            updatedAt: nowText(),
            checking: false,
          },
        });
        wx.showToast({ title: '配置已下发', icon: 'success' });
        setTimeout(() => this.refreshWifi(true), 3000);
        setTimeout(() => this.refreshWifi(true), 9000);
      })
      .catch((err) => {
        this.setData({ busy: false });
        wx.showToast({ title: err.message, icon: 'none' });
        this.appendLog('直传 WiFi 设置失败：' + err.message);
      });
  },

  resetWifi() {
    if (!ble.connected) {
      wx.showToast({ title: '请先连接录音卡', icon: 'none' });
      return;
    }
    wx.showModal({
      title: '确认复位',
      content: '将清除设备上的直传 WiFi 配置，是否继续？',
      success: (res) => {
        if (!res.confirm) return;
        ble
          .request(P.CMD.WIFI_RESET[0], P.CMD.WIFI_RESET[1])
          .then(() => {
            wx.showToast({ title: '已复位', icon: 'success' });
            this.refreshWifi(true);
          })
          .catch((err) => wx.showToast({ title: err.message, icon: 'none' }));
      },
    });
  },

  manualRefresh() {
    this.refreshInfo();
    this.refreshWifi();
  },
});
