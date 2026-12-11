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

function shortSize(text) {
  return String(text || '--').replace(' GB', 'G');
}

// 设备状态栏「剩余容量」项：小图标 + 百分比；无数据时保持占位，不显示误导性的 0%
function emptyCapacity() {
  return { hasData: false, percentText: '--', level: 'unknown' };
}

function capacityView(c) {
  if (!c || !c.total) return emptyCapacity();
  const percent = c.remainingPercent;
  return {
    hasData: true,
    percentText: percent + '%',
    level: percent <= 10 ? 'danger' : percent <= 20 ? 'warn' : 'normal',
  };
}

Page({
  data: {
    view: 'search', // search | main
    deviceName: '',
    snText: '--',
    firmwareText: '--',
    capacityTotalText: '--',
    info: {
      batteryText: '--',
      recordText: '--',
      gainText: '--',
    },
    capacity: emptyCapacity(),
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
    searchRound: 1,
    foundCount: 0,
    searchStage: '正在扫描附近蓝牙设备',
    searchHint: '请确保录音卡已开机，且未被其他手机连接',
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
    ble.onLog = (msg) => {
      const stage = this.stageFromLog(msg);
      if (stage) this.queueSearchState({ stage: stage });
    };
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
    this.initSearchMotion();
    this.loadCachedSsids();
    this.startAutoConnect();
  },

  onUnload() {
    this.stopped = true;
    this.clearTimers();
    ble.onDisconnect = null;
    ble.onFrame = null;
    ble.onLog = null;
    ble.disconnect();
  },

  // ---------- 搜索页动效与状态 ----------
  initSearchMotion() {
    this.hints = [
      '请确保录音卡已开机，且未被其他手机连接',
      '请把录音卡靠近手机，避免被金属遮挡',
      '正在等待录音卡广播，请保持小程序在前台',
      '若已配对过，保持开机即可自动重连',
    ];
    this.searchState = {
      round: 1,
      devices: 0,
      stage: '正在扫描附近蓝牙设备',
      hintIndex: 0,
    };
    this.searchPushTimer = null;
    this.hintTimer = null;
    this.lastPushAt = 0;
    this.ensureHintTimer();
  },

  ensureHintTimer() {
    if (this.hintTimer || !this.hints) return;
    this.hintTimer = setInterval(() => {
      if (this.stopped || this.data.view !== 'search') return;
      this.queueSearchState({
        hintIndex: (this.searchState.hintIndex + 1) % this.hints.length,
      });
    }, 5000);
  },

  // 扫描回调与日志可能很频繁，合并为最多 1 次/秒的 setData
  queueSearchState(patch, immediate) {
    if (!this.searchState) return;
    Object.assign(this.searchState, patch || {});
    const now = Date.now();
    if (immediate || now - this.lastPushAt >= 1000) {
      if (this.searchPushTimer) {
        clearTimeout(this.searchPushTimer);
        this.searchPushTimer = null;
      }
      this.flushSearchState();
      return;
    }
    if (!this.searchPushTimer) {
      this.searchPushTimer = setTimeout(() => {
        this.searchPushTimer = null;
        this.flushSearchState();
      }, 1000);
    }
  },

  flushSearchState() {
    if (this.stopped || !this.searchState) return;
    this.lastPushAt = Date.now();
    const s = this.searchState;
    this.setData({
      searchRound: s.round,
      foundCount: s.devices,
      searchStage: s.stage,
      searchHint: this.hints[s.hintIndex],
    });
  },

  stageFromLog(msg) {
    const text = String(msg || '');
    if (text.indexOf('按 AE20 服务探测：第') >= 0) {
      const m = text.match(/第\s*(\d+)\/(\d+)/);
      return m
        ? '正在核对 AE20 服务（' + m[1] + '/' + m[2] + '）'
        : '正在核对 AE20 服务';
    }
    if (text.indexOf('按 AE20 服务探测') >= 0) return '正在核对 AE20 服务';
    if (text.indexOf('跳过探测') >= 0) return '已核对附近设备，等待录音卡广播';
    if (text.indexOf('高置信录音卡') >= 0) return '已发现录音卡，正在结束扫描';
    if (text.indexOf('扫描完成') >= 0) return '本轮扫描结束，正在筛选设备';
    if (text.indexOf('定位权限') >= 0) return '扫描需要定位权限';
    return '';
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
    this.ensureHintTimer();
    this.queueSearchState(
      { round: this.scanRound, devices: 0, stage: '正在扫描附近蓝牙设备' },
      true
    );
    ble
      .scan(10000, (list) => {
        this.queueSearchState({ devices: (list || []).length });
      })
      .then(() => {
        const found = Object.keys(ble.found || {}).map((k) => ble.found[k]);
        const known = ble.getKnownDevice();
        const matched = found
          .filter((d) => d.matched)
          .sort((a, b) => b.rssi - a.rssi);
        // 已配对设备优先：蓝牙名称可修改，但 deviceId 不变
        const knownHit = known && found.find((d) => d.deviceId === known.deviceId);
        const target = knownHit || matched[0];
        if (target) {
          this.connectDevice(target, knownHit ? !!known.skipAuth : undefined);
          return null;
        }
        if (!found.length) {
          this.scheduleRetry();
          return null;
        }
        // 名称被修改且广播不带 AE20：按信号强度逐个连接，用 AE20 服务判定
        // 限时 6s，失败设备 60s 内不重复核对，避免每轮空转拖慢搜索
        return ble.probe(found, 4, 6000).then((device) => {
          this.afterConnected(device, false);
          return null;
        });
      })
      .catch(() => {
        if (!this.connecting) this.scheduleRetry('未找到录音卡，稍后重新搜索');
      });
  },

  scheduleRetry(stage) {
    if (this.stopped) return;
    this.queueSearchState({ stage: stage || '未找到设备，准备重新扫描' });
    this.scanTimer = setTimeout(() => this.startAutoConnect(), 1500);
  },

  connectDevice(device, skipAuth) {
    if (this.connecting || this.stopped) return;
    this.connecting = true;
    this.queueSearchState({ stage: '发现录音卡，正在连接' }, true);
    ble
      .connect(device.deviceId)
      .then(() => this.afterConnected(device, skipAuth))
      .catch(() => {
        this.connecting = false;
        this.scheduleRetry();
      });
  },

  afterConnected(device, skipAuth) {
    this.connecting = false;
    if (this.stopped) {
      ble.disconnect();
      return Promise.resolve(null);
    }
    this.setData({
      view: 'main',
      deviceName: device.name || '录音卡',
    });
    const known = ble.getKnownDevice();
    // 名称可修改：是否跳过授权跟随已配对 deviceId，不再以名称前缀为准
    const isL09 =
      skipAuth === true ||
      /^l09/i.test(device.name || '') ||
      !!(known && known.deviceId === device.deviceId && known.skipAuth);
    ble.setKnownDevice(device.deviceId, isL09);
    const authTask = isL09 ? Promise.resolve(true) : this.authenticate();
    // 连接成功后：SN 与固件版本只读取一次
    return authTask
      .then(() => this.readStaticInfo())
      .then(() => {
        this.refreshInfo();
        this.refreshWifi();
        this.startPoll();
      })
      .catch(() => null);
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
      capacityTotalText: '--',
      info: { batteryText: '--', recordText: '--', gainText: '--' },
      capacity: emptyCapacity(),
      wifi: { ssid: '--', statusText: '未查询', connected: false },
    });
    this.scheduleRetry('连接已断开，正在重新搜索');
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
    if (this.hintTimer) {
      clearInterval(this.hintTimer);
      this.hintTimer = null;
    }
    if (this.searchPushTimer) {
      clearTimeout(this.searchPushTimer);
      this.searchPushTimer = null;
      this.flushSearchState();
    }
  },

  // ---------- 数据读取 ----------
  // 固定参数：SN / 固件版本 / 容量，仅连接成功后读取一次
  readStaticInfo() {
    const read = (cmd) =>
      ble
        .request(cmd[0], cmd[1])
        .then((body) => this.decodeText(body))
        .catch(() => '--');
    const readCapacity = () =>
      ble
        .request(P.CMD.CAPACITY[0], P.CMD.CAPACITY[1])
        .then((body) => {
          const c = P.parseCapacity(body);
          return c ? shortSize(c.totalText) : '--';
        })
        .catch(() => '--');
    return Promise.all([read(P.CMD.SN), read(P.CMD.VERSION), readCapacity()]).then(
      ([sn, ver, cap]) => {
        this.setData({
          snText: sn || '--',
          firmwareText: ver || '--',
          capacityTotalText: cap,
        });
      }
    );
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
    let capacity = null;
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
    // 变化参数：剩余容量百分比与另外 3 项一起按 5s 轮询
    const capacityJob = ble
      .request(P.CMD.CAPACITY[0], P.CMD.CAPACITY[1])
      .then((body) => {
        capacity = capacityView(P.parseCapacity(body));
      })
      .catch(() => {
        capacity = emptyCapacity();
      });
    Promise.all(
      jobs
        .map((job) =>
          ble
            .request(job.cmd[0], job.cmd[1])
            .then((body) => {
              info[job.key] = job.parse(body);
            })
            .catch(() => {
              info[job.key] = '--';
            })
        )
        .concat(capacityJob)
    ).then(() => {
      const patch = { info: info };
      if (capacity) patch.capacity = capacity;
      this.setData(patch);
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
