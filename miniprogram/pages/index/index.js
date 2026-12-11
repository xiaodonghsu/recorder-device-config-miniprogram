const ble = require('../../utils/ble.js');
const P = require('../../utils/protocol.js');
const Adv = require('../../utils/advertising.js');
const cache = require('../../utils/cache.js');
const wifiList = require('../../utils/wifi-list.js');

const DEFAULT_AUTH_KEY =
  '0xae4b1e65f7ba1282d2060876d324253c95e9475307b4e9e14f9a708dcc54b250';

// 真机排障日志：环形缓冲，只在设置页里按需展示，不占主界面。
// 轮询帧日志每 5s 产生约 10 条，故上限放宽到 400；面板默认只显示关键事件。
const LOG_LIMIT = 400;

function timeText() {
  const d = new Date();
  const pad = (n) => (n < 10 ? '0' + n : String(n));
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

function sanitizeLog(text) {
  // AuthKey 等 64 位十六进制密钥不落进日志
  return String(text == null ? '' : text).replace(/(0x)?[0-9a-fA-F]{64}/g, '***');
}

function gainText(value) {
  const map = { 1: '低', 2: '中', 3: '高' };
  return map[value] || (value ? '未知' : '--');
}

// 录音状态：1 录音中 / 2 未录音 / 3 已暂停；0 表示尚未取到有效状态
const RECORD_TEXT = { 1: '录音中', 2: '未录音', 3: '已暂停' };

function recordText(value) {
  return RECORD_TEXT[value] || (value ? '未知' : '--');
}

// 录音状态卡片是设备状态栏里唯一可点击项，用一行小字标明当前点击的动作
function recordActionText(state, busy) {
  if (busy) return '正在切换…';
  if (state === 2) return '点按开始';
  if (state === 1 || state === 3) return '点按结束';
  return '点按切换';
}

// 卡片类名统一在 JS 计算，WXML 只做一次数据绑定，避免属性内多插值/复杂表达式
function recordCellClass(state, busy) {
  return (
    'status-cell status-cell-action' +
    (busy ? ' busy' : '') +
    (state === 1 || state === 3 ? ' recording' : '')
  );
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

// 自定义设备名按 deviceId 缓存：改名后蓝牙广播名可能不会立刻刷新，
// 本机保存一份可保证重连后界面仍显示正确名称；设备识别始终按 deviceId，不受改名影响。
const DEVICE_NAME_KEY = 'recorder_device_name_v1';

function cachedDeviceName(deviceId) {
  try {
    const v = wx.getStorageSync(DEVICE_NAME_KEY);
    return v && v.deviceId === deviceId && v.name ? v.name : '';
  } catch (_) {
    return '';
  }
}

function saveDeviceName(deviceId, name) {
  try {
    wx.setStorageSync(DEVICE_NAME_KEY, {
      deviceId: deviceId,
      name: name,
      updatedAt: Date.now(),
    });
  } catch (_) {}
}

function clearDeviceName() {
  try {
    wx.removeStorageSync(DEVICE_NAME_KEY);
  } catch (_) {}
}

// 弹层表单的展示态由协议层校验结果统一计算，避免 WXML 里写复杂表达式
function nameFormState(value, busy) {
  const raw = String(value == null ? '' : value);
  const v = P.validateDeviceName(raw);
  return {
    nameInput: raw,
    nameLength: raw.length,
    nameValid: v.ok,
    nameCanSave: v.ok && !busy,
    nameError: raw && !v.ok ? v.reason : '',
    nameWarn: v.ok && v.hasDash
      ? '固件协议仅接受字母/数字，含短横线 - 的名称可能被设备拒绝'
      : '',
  };
}

Page({
  data: {
    view: 'search', // search | main
    // true = 用户主动断开后的搜索页：暂停自动重连，显示「重新连接」按钮
    disconnected: false,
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
    // 录音状态卡片：数值状态 + 忙碌标记 + 点击动作提示
    recordState: 0,
    recordBusy: false,
    recordActionText: '点按切换',
    recordCellClass: 'status-cell status-cell-action',
    wifi: {
      ssid: '--',
      statusText: '未查询',
      connected: false,
    },
    settingsOpen: false,
    ssidPanel: false,
    // 设备名称设置弹层（TYPE=0，CMD 60/64）
    namePanel: false,
    nameInput: '',
    nameLength: 0,
    nameValid: false,
    nameCanSave: false,
    nameError: '',
    nameWarn: '',
    nameBusy: false,
    logPanel: false,
    logOnlyKey: true,
    logLines: [],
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
    this.logBuffer = [];
    this.logPushTimer = null;
    this.lastLogPushAt = 0;
    ble.onFrame = (frame) => {
      if (frame.type === 6 && frame.cmd === 1) {
        wx.showToast({
          title: frame.body[0] === 0 ? 'WiFi 设置成功' : 'WiFi 设置失败',
          icon: 'none',
        });
      }
      // 设备主动上报机身录音事件：参考项目 recorder.js 映射为 1/3/5/7 → 1/2/3/1
      if (frame.type === 3 && [1, 3, 5, 7].indexOf(frame.cmd) >= 0) {
        this.setRecord({ 1: 1, 3: 2, 5: 3, 7: 1 }[frame.cmd], this.recordBusy);
      }
    };
    ble.onDisconnect = () => this.handleDisconnect();
    ble.onLog = (msg, level) => {
      this.pushLog(msg, level);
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
    this.recordBusy = false; // 即时防连点（setData 是异步的，不能只依赖 data.recordBusy）
    this.nameBusy = false; // 设备名设置/复位共用，即时防连点
    this.connecting = false;
    this.userDisconnected = false; // 主动断开标记：为 true 时禁止 handleDisconnect 自动重连
    this.disconnecting = false; // 断开确认流程的即时防连点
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
      '按广播特征识别录音卡，不受周边设备数量与信号强弱影响',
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
    if (text.indexOf('广播特征锁定') >= 0) return '已按广播特征锁定录音卡';
    if (text.indexOf('未提供广播数据，降级') >= 0) {
      return '本机未返回广播数据，正在核对 AE20 服务';
    }
    if (text.indexOf('未返回任何广播数据字段') >= 0) {
      return '本机未返回广播数据，正在核对 AE20 服务';
    }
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
        // 排序：广播置信度 > 指纹分 > RSSI。RSSI 只在同一置信度内生效，
        // 办公场所周边广播再多，录音卡信号弱也不会被耳机/信标挤到后面。
        const matched = found.filter((d) => d.matched).sort(Adv.compareDevices);
        // 已配对设备优先：蓝牙名称可修改，但 deviceId 不变
        const knownHit = known && found.find((d) => d.deviceId === known.deviceId);
        // 只有广播指纹/服务/厂商命中的设备才直接连接；仅名称匹配的设备
        // 交给下方 AE20 服务核对，避免办公场所误连同名周边设备
        const target =
          knownHit || (matched[0] && matched[0].confidence > 0 ? matched[0] : null);
        if (target) {
          this.connectDevice(target, knownHit ? !!known.skipAuth : undefined);
          return null;
        }
        if (!found.length) {
          this.scheduleRetry();
          return null;
        }
        // 严格指纹未命中时的三级策略：
        // ① 本机微信完全不返回广播数据 → 降级为 AE20 服务核对（allowBlind），避免彻底连不上
        // ② 有部分广播特征 → 只核对这些候选，不盲连周边设备
        // ③ 有广播数据但无任何特征 → 不连接任何设备，直接重新扫描
        const withAdv = found.some((d) => d.adv && d.adv.available);
        const partial = found.some(
          (d) => (d.adv && d.adv.score > 0) || d.nameHit
        );
        if (!withAdv || partial) {
          return ble
            .probe(found, 6, 8000, { allowBlind: !withAdv })
            .then((device) => {
              this.afterConnected(device, false);
              return null;
            });
        }
        this.scheduleRetry('未发现符合广播特征的录音卡，重新搜索');
        return null;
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
    // 一旦成功连上，即恢复「被动掉线自动重连」语义，避免上次主动断开的标记残留
    this.userDisconnected = false;
    if (this.stopped) {
      ble.disconnect();
      return Promise.resolve(null);
    }
    // 已设置过的自定义名称优先于广播名（广播可能尚未刷新）
    this.setData({
      view: 'main',
      disconnected: false,
      deviceName: cachedDeviceName(device.deviceId) || device.name || '录音卡',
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

  // ---------- 主动断开连接（联机后可用） ----------
  // 与「被动掉线」严格区分：被动掉线保持自动重连；用户主动断开则暂停自动重连，
  // 否则 handleDisconnect 里 1.5s 后的自动重试会立刻把设备连回来，断开操作形同虚设。
  disconnectDevice() {
    if (!ble.connected) {
      wx.showToast({ title: '设备未连接', icon: 'none' });
      return;
    }
    if (this.disconnecting) return;
    wx.showModal({
      title: '断开连接',
      content:
        '将断开与当前录音卡的蓝牙连接。断开后不会自动重连，需要时请在搜索页点「重新连接」。',
      confirmText: '断开连接',
      confirmColor: '#b42318',
      success: (res) => {
        if (res.confirm) this.confirmDisconnect();
      },
    });
  },

  confirmDisconnect() {
    if (!ble.connected) return;
    this.disconnecting = true;
    // 先置主动断开标记再断链：handleDisconnect 据此跳过自动重连
    this.userDisconnected = true;
    ble.log('★ 用户主动断开蓝牙连接（暂停自动重连，等待手动重新连接）');
    ble.disconnect();
    // ble.disconnect() 先把 connected 置 false，底层连接状态回调不会再触发
    // onDisconnect，因此这里显式重置界面（弹层 / 定时器 / 轮询数据）
    this.handleDisconnect();
    wx.showToast({ title: '已断开连接', icon: 'success' });
    this.disconnecting = false;
  },

  reconnect() {
    if (ble.connected || this.connecting) return;
    this.userDisconnected = false;
    this.setData({ disconnected: false });
    ble.log('★ 用户手动重新连接，恢复自动搜索重连');
    this.startAutoConnect();
  },

  // ---------- 断开 → 返回搜索页 ----------
  handleDisconnect() {
    const userInitiated = !!this.userDisconnected;
    this.clearTimers();
    this.connecting = false;
    this.recordBusy = false;
    this.nameBusy = false;
    this.setData({
      view: 'search',
      disconnected: userInitiated,
      settingsOpen: false,
      ssidPanel: false,
      namePanel: false,
      nameBusy: false,
      nameCanSave: false,
      nameError: '',
      nameWarn: '',
      logPanel: false,
      snText: '--',
      firmwareText: '--',
      capacityTotalText: '--',
      info: { batteryText: '--', recordText: '--', gainText: '--' },
      capacity: emptyCapacity(),
      recordState: 0,
      recordBusy: false,
      recordActionText: '点按切换',
      recordCellClass: 'status-cell status-cell-action',
      wifi: { ssid: '--', statusText: '未查询', connected: false },
    });
    if (userInitiated) {
      // 主动断开：停在搜索页，不自动重连，等待用户点「重新连接」
      this.queueSearchState({ stage: '已主动断开，未自动重连' }, true);
      return;
    }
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
    if (this.logPushTimer) {
      clearTimeout(this.logPushTimer);
      this.logPushTimer = null;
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
    // 录音控制切换期间暂停轮询：request 走串行队列，避免轮询命令插队拖慢 3-19 确认
    if (!ble.connected || this.infoBusy || this.recordBusy) return;
    this.infoBusy = true;
    const info = Object.assign({}, this.data.info);
    let capacity = null;
    let recordState = 0; // 本轮轮询读到的录音数值状态，供点击切换判向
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
        isRecord: true,
        parse: (body) => recordText(body[0]),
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
              if (job.isRecord) {
                const raw = body && body.length ? body[0] : 0;
                recordState = [1, 2, 3].indexOf(raw) >= 0 ? raw : 0;
              }
            })
            .catch(() => {
              info[job.key] = '--';
              if (job.isRecord) recordState = 0;
            })
        )
        .concat(capacityJob)
    ).then(() => {
      const patch = { info: info };
      if (capacity) patch.capacity = capacity;
      // 轮询同步数值状态与点击提示；切换进行中保留忙碌文案，不覆盖点击反馈
      patch.recordState = recordState;
      patch.recordActionText = recordActionText(recordState, this.recordBusy);
      patch.recordCellClass = recordCellClass(recordState, this.recordBusy);
      this.setData(patch);
      this.infoBusy = false;
    });
  },

  refreshWifi() {
    if (!ble.connected || this.wifiBusy || this.recordBusy)
      return Promise.resolve(null);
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
    // 连接成功后的异步读取链可能晚于断开动作结束，此处避免启动空轮询定时器
    if (!ble.connected) return;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      if (!ble.connected) return;
      this.refreshInfo();
      this.refreshWifi();
    }, 5000);
  },

  // ---------- 录音控制：点击「录音」状态卡片切换开始/结束 ----------
  // 协议依据（参考项目 docs/蓝牙录音卡通信协议.md 第 4 节、src/recorder.js record()）：
  //   3-1 → 3-2 开始录音；3-3 → 3-4 结束并保存；应答首字节 1 为成功。
  //   控制成功后必须再发 3-19 → 3-20 查询真实状态，不能只凭应答判定。
  //   注意区分：增益设置 3-27/3-28 的成功值是 0，录音控制的成功值是 1。

  // 统一写录音状态视图：数值状态、文案、点击提示、忙碌标记一次 setData 保持一致
  setRecord(state, busy) {
    const flag = !!busy;
    this.recordBusy = flag;
    this.setData({
      recordState: state,
      recordBusy: flag,
      recordActionText: recordActionText(state, flag),
      recordCellClass: recordCellClass(state, flag),
      'info.recordText': recordText(state),
    });
  },

  setRecordBusy(flag) {
    const value = !!flag;
    this.recordBusy = value;
    this.setData({
      recordBusy: value,
      recordActionText: recordActionText(this.data.recordState, value),
      recordCellClass: recordCellClass(this.data.recordState, value),
    });
  },

  // 3-19 查询真实录音状态；失败或异常一律返回 0（未知），
  // 绝不基于陈旧状态下发控制命令
  queryRecordStatus() {
    if (!ble.connected) return Promise.resolve(0);
    return ble
      .request(P.CMD.RECORD_STATUS[0], P.CMD.RECORD_STATUS[1], [], 5000)
      .then((body) => {
        const raw = body && body.length ? body[0] : 0;
        return [1, 2, 3].indexOf(raw) >= 0 ? raw : 0;
      })
      .catch(() => 0);
  },

  // 以 3-19 的真实状态作为录音控制的最终判据。
  // 真机可能回 3-2/3-4 标准应答，也可能回旧版 3-0、主动上报 3-1/3/5/7
  // 或 DATA 仅含 TYPE 的 ACK；这些都不带 result 字节，不能只看 body[0]。
  // 等待应答超时只代表「结果未确认」，设备其实可能已经执行，必须再查状态。
  confirmRecord(wantState, fallbackState, ackSucceeded) {
    return this.queryRecordStatus().then((s) => {
      if (s === wantState) return { state: s, ok: true, confirmed: true };
      if (s) return { state: s, ok: false, confirmed: true };
      // 3-19 也没取到有效状态：仅当收到标准成功应答时才可判成功
      if (ackSucceeded) return { state: wantState, ok: true, confirmed: true };
      return { state: fallbackState || 0, ok: false, confirmed: false };
    });
  },

  toggleRecord() {
    if (!ble.connected) {
      wx.showToast({ title: '设备未连接', icon: 'none' });
      return;
    }
    if (this.recordBusy) {
      wx.showToast({ title: '正在切换录音，请稍候', icon: 'none' });
      return;
    }
    const state = this.data.recordState;
    // 状态未知时不猜方向：先补一次查询，拿到有效状态再切换
    if (!state) {
      this.setRecordBusy(true);
      this.queryRecordStatus().then((s) => {
        if (this.stopped || !ble.connected) {
          this.setRecordBusy(false);
          return;
        }
        if (!s) {
          this.setRecordBusy(false);
          wx.showToast({ title: '录音状态未知，请稍后重试', icon: 'none' });
          return;
        }
        this.setRecord(s, false);
        this.toggleRecord();
      });
      return;
    }
    // 未录音 → 开始录音；录音中或已暂停 → 结束并保存
    const start = state === 2;
    const cmd = start ? P.CMD.RECORD_START : P.CMD.RECORD_STOP;
    const label = start ? '开始录音' : '结束录音';
    const wantState = start ? 1 : 2;
    // 显式列出可接受的应答 CMD，不再依赖 CMD+1 隐式推导
    const accept = P.recordControlResponses(cmd[1]);
    this.setRecordBusy(true);
    ble.log(
      '★ 下发录音控制 3-' + cmd[1] + '（' + label + '），期望状态 ' + wantState
    );
    ble
      .request(cmd[0], cmd[1], [], 6000, {
        responses: accept,
        acceptTypeOnlyAck: true,
      })
      .then(
        (body) => {
          const reply = body ? body.replyCmd : null;
          const standard = reply === cmd[1] + 1;
          const ackSucceeded = !!standard && !!body && !!body.length && body[0] === 1;
          ble.log(
            '★ 录音控制应答：3-' +
              (reply === null || reply === undefined ? 'ACK' : reply) +
              '（' +
              (standard ? '标准应答' : '兼容应答') +
              '），结果字节 ' +
              (body && body.length ? body[0] : '空') +
              '，将以 3-19 确认真实状态'
          );
          return this.confirmRecord(wantState, state, ackSucceeded);
        },
        () => {
          // 等待应答超时 / 写入失败：不代表设备没执行，同样查真实状态
          ble.log('★ 录音控制未收到应答，改由 3-19 确认真实状态');
          return this.confirmRecord(wantState, state, false);
        }
      )
      .then((result) => {
        this.setRecord(result.state, false);
        ble.log(
          '★ 录音控制结果：' +
            label +
            (result.ok ? '成功' : result.confirmed ? '未生效' : '结果未确认') +
            '，3-19 状态 ' +
            (result.state || '未知')
        );
        if (result.ok) {
          wx.showToast({ title: label + '成功', icon: 'success' });
        } else if (result.confirmed) {
          wx.showToast({ title: label + '未生效，请重试', icon: 'none' });
        } else {
          wx.showToast({ title: label + '结果未确认，请重试', icon: 'none' });
        }
      });
  },

  // ---------- 设备名称设置（TYPE=0，CMD 60/64） ----------
  // 协议依据：docs/设备名称协议.md V1.0
  //   0-60 设置：DATA = 00 3C | NAMELEN(2B 小端) | NAME(ASCII)，应答 0-61 带 1B 结果码
  //   0-64 复位：DATA = 00 40（8B 整帧，无载荷），应答 0-65 带 1B 结果码
  //   STATE=0 成功 / 1 失败；长度字段小端（与 TYPE=6 直传族的大端相反）。
  // 主界面「设备名称」行与设置弹层「设备名称」入口共用本组方法。

  openNamePanel(event) {
    if (!ble.connected) {
      wx.showToast({ title: '设备未连接', icon: 'none' });
      return;
    }
    if (this.nameBusy) return;
    const fromSettings =
      !!event &&
      !!event.currentTarget &&
      event.currentTarget.dataset &&
      event.currentTarget.dataset.from === 'settings';
    // 当前名合法时预填，便于微调；超长/含非法字符（如出厂广播名）则留空
    const v = P.validateDeviceName(this.data.deviceName);
    const patch = Object.assign(
      { namePanel: true, nameBusy: false },
      nameFormState(v.ok ? v.name : '', false)
    );
    // 从设置弹层进入时先关掉该弹层，避免两层 mask 叠加
    if (fromSettings) patch.settingsOpen = false;
    this.setData(patch);
  },

  closeNamePanel() {
    if (this.nameBusy) return;
    this.setData({ namePanel: false });
  },

  onDeviceNameInput(event) {
    const raw = String((event && event.detail && event.detail.value) || '');
    this.setData(nameFormState(raw, this.nameBusy));
  },

  setNameBusy(flag) {
    this.nameBusy = !!flag;
    const v = P.validateDeviceName(this.data.nameInput);
    this.setData({
      nameBusy: this.nameBusy,
      nameCanSave: v.ok && !this.nameBusy,
    });
  },

  applyDeviceName() {
    if (!ble.connected) {
      wx.showToast({ title: '设备未连接', icon: 'none' });
      return;
    }
    if (this.nameBusy) return;
    const v = P.validateDeviceName(this.data.nameInput);
    if (!v.ok) {
      wx.showToast({ title: v.reason, icon: 'none' });
      return;
    }
    const send = () => this.sendDeviceName(v.name);
    // 需求允许短横线，但固件 SDK 正则 [A-Za-z0-9]{2,16} 不含 -。
    // 含 - 时显式二次确认，避免下发后设备静默拒绝却无从判断原因。
    if (!v.sdkCompatible) {
      wx.showModal({
        title: '协议兼容提示',
        content:
          '固件协议仅接受字母和数字（2-16 位），含短横线 - 的名称可能被设备拒绝。是否仍要下发？',
        confirmText: '仍要下发',
        cancelText: '返回修改',
        success: (res) => {
          if (res.confirm) send();
        },
      });
      return;
    }
    send();
  },

  sendDeviceName(name) {
    this.setNameBusy(true);
    let params;
    try {
      params = P.deviceNameParams(name);
    } catch (err) {
      this.setNameBusy(false);
      wx.showToast({ title: err.message, icon: 'none' });
      return;
    }
    ble.log('★ 下发设备名 0-60：' + name + '（' + name.length + 'B，NAMELEN 小端）');
    ble
      .request(P.CMD.DEVICE_NAME_SET[0], P.CMD.DEVICE_NAME_SET[1], params, 6000)
      .then(
        (body) => {
          const r = P.parseDeviceNameResult(body);
          ble.log(
            '★ 设备名应答 0-61：STATE=' +
              r.state +
              (r.ok ? '（成功）' : '（失败）')
          );
          this.setNameBusy(false);
          if (!r.ok) {
            wx.showToast({
              title: r.unknown
                ? '设备未返回结果码'
                : '设备拒绝了名称（STATE=' + r.state + '）',
              icon: 'none',
            });
            return;
          }
          saveDeviceName(ble.deviceId, name);
          this.setData({ deviceName: name, namePanel: false });
          wx.showToast({ title: '设备名称已设置', icon: 'success' });
        },
        (err) => {
          ble.log('★ 设备名设置未收到应答：' + err.message);
          this.setNameBusy(false);
          wx.showToast({ title: '未收到设备应答，请确认名称是否生效', icon: 'none' });
        }
      );
  },

  resetDeviceName() {
    if (!ble.connected) {
      wx.showToast({ title: '设备未连接', icon: 'none' });
      return;
    }
    if (this.nameBusy) return;
    wx.showModal({
      title: '复位设备名称',
      content: '将恢复出厂默认设备名称，已设置的自定义名称会被清除。是否继续？',
      confirmText: '复位',
      confirmColor: '#b42318',
      success: (res) => {
        if (res.confirm) this.sendDeviceNameReset();
      },
    });
  },

  sendDeviceNameReset() {
    this.setNameBusy(true);
    ble.log('★ 下发设备名复位 0-64（8B 整帧，无载荷）');
    ble
      .request(P.CMD.DEVICE_NAME_RESET[0], P.CMD.DEVICE_NAME_RESET[1], [], 6000)
      .then(
        (body) => {
          const r = P.parseDeviceNameResult(body);
          ble.log(
            '★ 设备名复位应答 0-65：STATE=' +
              r.state +
              (r.ok ? '（成功）' : '（失败）')
          );
          this.setNameBusy(false);
          if (!r.ok) {
            wx.showToast({
              title: r.unknown
                ? '设备未返回结果码'
                : '复位失败（STATE=' + r.state + '）',
              icon: 'none',
            });
            return;
          }
          clearDeviceName();
          // 出厂默认名未知，微信侧无读取 GAP 名称的接口；重连扫描广播后自动刷新
          this.setData({ deviceName: '录音卡', namePanel: false });
          wx.showToast({ title: '已恢复出厂名称', icon: 'success' });
        },
        (err) => {
          ble.log('★ 设备名复位未收到应答：' + err.message);
          this.setNameBusy(false);
          wx.showToast({ title: '未收到设备应答，请确认是否已复位', icon: 'none' });
        }
      );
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

  // ---------- 通信日志（真机排障：设置页内查看 / 复制发回） ----------
  pushLog(msg, level) {
    const text = sanitizeLog(msg);
    if (!text) return;
    // 关键事件 key=true；轮询帧日志 key=false，默认不显示但仍保留在缓冲里供切换查看
    this.logBuffer.push({
      text: timeText() + ' ' + text,
      key: level !== 'frame',
    });
    if (this.logBuffer.length > LOG_LIMIT) this.logBuffer.shift();
    if (this.data.logPanel) this.flushLogs();
  },

  // 倒序：最新日志在最上。onlyKey 显式传入时按新模式渲染（切换按钮用）
  logView(onlyKey) {
    const filter =
      onlyKey === undefined ? this.data.logOnlyKey !== false : onlyKey;
    return this.logBuffer
      .slice()
      .filter((item) => !filter || item.key)
      .reverse()
      .map((item, i) => ({ id: i, text: item.text, key: item.key }));
  },

  // 面板打开时才刷新视图，且最多 1 次/0.8s，避免轮询日志造成大量 setData
  flushLogs() {
    const render = () => {
      this.lastLogPushAt = Date.now();
      if (this.data.logPanel) {
        this.setData({ logLines: this.logView() });
      }
    };
    if (Date.now() - (this.lastLogPushAt || 0) >= 800) {
      render();
      return;
    }
    if (this.logPushTimer) return;
    this.logPushTimer = setTimeout(() => {
      this.logPushTimer = null;
      render();
    }, 800);
  },

  // 默认「仅看关键」；切换到「显示全部帧」可查看每 5s 的原始应答明细
  toggleLogMode() {
    const next = !this.data.logOnlyKey;
    this.setData({ logOnlyKey: next, logLines: this.logView(next) });
  },

  openLogPanel() {
    this.setData({
      logPanel: true,
      logLines: this.logView(),
    });
  },

  closeLogPanel() {
    this.setData({ logPanel: false });
  },

  copyLogs() {
    // 复制内容与面板当前筛选模式一致，按时间正序
    const onlyKey = this.data.logOnlyKey !== false;
    const text = this.logBuffer
      .filter((item) => !onlyKey || item.key)
      .map((item) => item.text)
      .join('\n');
    if (!text) {
      wx.showToast({ title: '暂无日志', icon: 'none' });
      return;
    }
    if (typeof wx.setClipboardData !== 'function') {
      wx.showToast({ title: '当前微信版本不支持复制', icon: 'none' });
      return;
    }
    wx.setClipboardData({
      data: text,
      success: () => wx.showToast({ title: '日志已复制', icon: 'success' }),
      fail: () => wx.showToast({ title: '复制失败', icon: 'none' }),
    });
  },

  clearLogs() {
    this.logBuffer = [];
    this.setData({ logLines: [] });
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
