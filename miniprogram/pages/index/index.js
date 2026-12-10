const ble = require('../../utils/ble.js');
const P = require('../../utils/protocol.js');
const cache = require('../../utils/cache.js');
const wifiList = require('../../utils/wifi-list.js');

const DEFAULT_AUTH_KEY =
  '0xae4b1e65f7ba1282d2060876d324253c95e9475307b4e9e14f9a708dcc54b250';

function gainText(value) {
  const map = { 1: '低', 2: '中', 3: '高' };
  return map[value] || (value ? '未知' : '--');
}

Page({
  data: {
    view: 'search', // search | main
    deviceName: '',
    snText: '--',
    firmwareText: '--',
    info: {
      batteryText: '--',
      capacityText: '--',
      recordText: '--',
      gainText: '--',
    },
    wifi: {
      ssid: '--',
      statusText: '未查询',
      connected: false,
    },
    settingsOpen: false,
    ssidPanel: false,
    wifiList: [],
    wifiListState: 'idle',
    wifiListMessage: '',
    manualSsid: '',
    password: '',
    saveRemote: true,
    cachedSsids: [],
    passwordSource: '',
    busy: false,
  },

  onLoad() {
    ble.onFrame = (frame) => {
      if (frame.type === 6 && frame.cmd === 1) {
        wx.showToast({
          title: frame.body[0] === 0 ? 'WiFi 设置成功' : 'WiFi 设置失败',
          icon: 'none',
        });
      }
      if (frame.type === 3 && [1, 3, 5, 7].indexOf(frame.cmd) >= 0) {
        const text = { 1: '录音中', 3: '未录音', 5: '已暂停', 7: '录音中' }[frame.cmd];
        this.setData({ 'info.recordText': text });
      }
    };
    ble.onDisconnect = () => this.handleDisconnect();
    this.authKey = DEFAULT_AUTH_KEY;
    try {
      const saved = wx.getStorageSync('recorder_auth_key_v1');
      if (saved) this.authKey = saved;
    } catch (_) {}
    this.scanRound = 0;
    this.scanTimer = null;
    this.stopped = false;
    this.pollTimer = null;
    this.infoBusy = false;
    this.wifiBusy = false;
    this.connecting = false;
    this.loadCachedSsids();
    this.startAutoConnect();
  },

  onUnload() {
    this.stopped = true;
    this.clearTimers();
    ble.onDisconnect = null;
    ble.onFrame = null;
    ble.disconnect();
  },

  // ---------- 自动搜索连接 ----------
  startAutoConnect() {
    if (this.stopped || ble.connected || this.connecting) return;
    if (this.scanTimer) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    this.setData({ view: 'search' });
    this.scanRound += 1;
    ble
      .scan(10000)
      .then(() => {
        const found = Object.keys(ble.found || {}).map((k) => ble.found[k]);
        const matched = found
          .filter((d) => d.matched)
          .sort((a, b) => b.rssi - a.rssi);
        if (!matched.length) {
          this.scheduleRetry();
          return;
        }
        this.connectDevice(matched[0]);
      })
      .catch(() => this.scheduleRetry());
  },

  scheduleRetry() {
    if (this.stopped) return;
    this.scanTimer = setTimeout(() => this.startAutoConnect(), 1500);
  },

  connectDevice(device) {
    if (this.connecting || this.stopped) return;
    this.connecting = true;
    ble
      .connect(device.deviceId)
      .then(() => {
        this.connecting = false;
        if (this.stopped) {
          ble.disconnect();
          return;
        }
        this.setData({
          view: 'main',
          deviceName: device.name || '录音卡',
        });
        // L09 前缀跳过授权，其他执行授权
        const isL09 = /^l09/i.test(device.name || '');
        const authTask = isL09
          ? Promise.resolve(true)
          : this.authenticate();
        // 连接成功后：SN 与固件版本只读取一次
        return authTask
          .then(() => this.readStaticInfo())
          .then(() => {
            this.refreshInfo();
            this.refreshWifi();
            this.startPoll();
          });
      })
      .catch(() => {
        this.connecting = false;
        this.scheduleRetry();
      });
  },

  authenticate() {
    if (!ble.connected) return Promise.resolve(false);
    let key;
    try {
      key = P.authKeyBytes(this.authKey);
    } catch (_) {
      return Promise.resolve(false);
    }
    return ble
      .request(0, 50, key, 5000)
      .then(() => true)
      .catch(() => false);
  },

  // ---------- 断开 → 返回搜索页 ----------
  handleDisconnect() {
    this.clearTimers();
    this.connecting = false;
    this.setData({
      view: 'search',
      settingsOpen: false,
      ssidPanel: false,
      snText: '--',
      firmwareText: '--',
      info: { batteryText: '--', capacityText: '--', recordText: '--', gainText: '--' },
      wifi: { ssid: '--', statusText: '未查询', connected: false },
    });
    this.scheduleRetry();
  },

  clearTimers() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.scanTimer) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
  },

  // ---------- 数据读取 ----------
  readStaticInfo() {
    const read = (cmd) =>
      ble
        .request(cmd[0], cmd[1])
        .then((body) => this.decodeText(body))
        .catch(() => '--');
    return Promise.all([read(P.CMD.SN), read(P.CMD.VERSION)]).then(([sn, ver]) => {
      this.setData({ snText: sn || '--', firmwareText: ver || '--' });
    });
  },

  decodeText(bytes) {
    if (!bytes || !bytes.length) return '';
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      if (b === 0) break;
      binary += String.fromCharCode(b);
    }
    try {
      return decodeURIComponent(escape(binary));
    } catch (_) {
      return binary;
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
          return v === 110 ? '充电中' : String(v) + '%';
        },
      },
      {
        key: 'capacityText',
        cmd: P.CMD.CAPACITY,
        parse: (body) => {
          const c = P.parseCapacity(body);
          return c ? c.remainingText.replace(' GB', 'G') : '--';
        },
      },
      {
        key: 'recordText',
        cmd: P.CMD.RECORD_STATUS,
        parse: (body) => ({ 1: '录音中', 2: '未录音', 3: '已暂停' }[body[0]] || '未知'),
      },
      {
        key: 'gainText',
        cmd: P.CMD.GAIN,
        parse: (body) => gainText(body[0]),
      },
    ];
    Promise.all(
      jobs.map((job) =>
        ble
          .request(job.cmd[0], job.cmd[1])
          .then((body) => {
            info[job.key] = job.parse(body);
          })
          .catch(() => {
            info[job.key] = '--';
          })
      )
    ).then(() => {
      this.setData({ info: info });
      this.infoBusy = false;
    });
  },

  refreshWifi() {
    if (!ble.connected || this.wifiBusy) return Promise.resolve(null);
    this.wifiBusy = true;
    return ble
      .request(P.CMD.WIFI_GET[0], P.CMD.WIFI_GET[1])
      .then((body) => {
        const parsed = P.parseWifiStatus(body);
        if (!parsed) throw new Error('WiFi 状态应答异常');
        this.setData({
          wifi: {
            ssid: parsed.ssid || '(未设置)',
            connected: parsed.connected,
          },
        });
        return parsed;
      })
      .catch(() => {
        this.setData({ wifi: { ssid: '--', connected: false } });
        return null;
      })
      .then((r) => {
        this.wifiBusy = false;
        return r;
      });
  },

  startPoll() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      if (!ble.connected) return;
      this.refreshInfo();
      this.refreshWifi();
    }, 5000);
  },

  // ---------- 设置界面 ----------
  openSettings() {
    this.setData({ settingsOpen: true });
    this.loadCachedSsids();
  },

  closeSettings() {
    this.setData({ settingsOpen: false, ssidPanel: false });
  },

  noop() {},

  openSsidPanel() {
    this.setData({ ssidPanel: true, wifiListState: 'loading' });
    wifiList
      .scanWifiList(8000)
      .then((list) => this.setData({ wifiList: list, wifiListState: 'ready' }))
      .catch((err) => {
        const code = err.message;
        const message =
          code === '__API_UNAVAILABLE__'
            ? '微信 Wi-Fi 列表接口暂不可用，请手动输入 SSID'
            : code === '__LOCATION_DENIED__'
              ? '扫描 Wi-Fi 需要定位权限，请手动输入 SSID'
              : '扫描超时，请手动输入 SSID';
        this.setData({ wifiList: [], wifiListState: 'error', wifiListMessage: message });
      });
  },

  closeSsidPanel() {
    this.setData({ ssidPanel: false });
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
      this.setData({
        password: pwd || '',
        passwordSource: pwd ? '已从远端缓存读取密码' : '未找到缓存密码，请手动输入',
      });
    });
  },

  onPasswordInput(e) {
    this.setData({ password: e.detail.value });
  },

  loadCachedSsids() {
    this.setData({ cachedSsids: cache.localSsids() });
  },

  applyWifi() {
    if (!ble.connected) {
      wx.showToast({ title: '设备未连接', icon: 'none' });
      return;
    }
    const ssid = (this.data.manualSsid || '').trim();
    const password = this.data.password;
    if (!ssid || !password) {
      wx.showToast({ title: '请输入 SSID 和密码', icon: 'none' });
      return;
    }
    this.setData({ busy: true });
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
        if (!body.length || body[0] !== 0) throw new Error('设备返回设置失败');
        cache.saveLocalPassword(ssid, password);
        if (this.data.saveRemote) {
          cache.saveRemotePassword(ssid, password).catch(() => {});
        }
        this.setData({ busy: false, settingsOpen: false });
        wx.showToast({ title: '配置已下发', icon: 'success' });
        setTimeout(() => this.refreshWifi(true), 3000);
        setTimeout(() => this.refreshWifi(true), 9000);
      })
      .catch((err) => {
        this.setData({ busy: false });
        wx.showToast({ title: err.message, icon: 'none' });
      });
  },
});
