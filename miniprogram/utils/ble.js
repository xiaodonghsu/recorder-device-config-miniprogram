// BLE 连接与请求会话层：串行写、按 (TYPE,CMD) 匹配应答、双通知通道独立组帧
const P = require('./protocol.js');

function wxCall(name, options) {
  return new Promise((resolve, reject) => {
    if (typeof wx[name] !== 'function') {
      reject(new Error('当前微信版本不支持 ' + name));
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

// 微信 BLE 的部分接口（服务/特征查询、订阅、MTU）在异常设备上可能迟迟不回调，
// 探测阶段必须给每一步单独设上限，否则整个连接链会被拖住且状态可能被延迟置位。
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error((label || '蓝牙操作') + ' 超时'));
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function normalize(uuid) {
  return String(uuid || '')
    .toLowerCase()
    .replace(/-/g, '');
}

function matchUuid(uuid, short) {
  const u = normalize(uuid);
  return u === short || u.endsWith(short) || u.indexOf(short) >= 0;
}

// 参考项目 recorder-browser-cli-demo：services=[AE20] 或 namePrefix=[CB08, QS668, CAC10]
// 录音卡蓝牙名称可修改，名称只能作为快速匹配；最终判据是 AE20 服务与已配对 deviceId
const NAME_PREFIXES = ['cb08', 'qs668', 'cac10', 'l09'];
const KNOWN_DEVICE_KEY = 'recorder_known_device_v2';
const NAME_KEYWORDS = [
  'record',
  '录音',
  'voice',
  'cb08',
  'qs668',
  'cac10',
  'l09',
  'pnote',
  'sonic',
  'hub',
];

function matchRecorder(device) {
  const name = (device.name || device.localName || '').toLowerCase();
  const uuids = device.serviceUuids || [];
  const hasService = uuids.some((u) => matchUuid(u, 'ae20'));
  const nameHit =
    !!name &&
    (NAME_PREFIXES.some((p) => name.indexOf(p) === 0) ||
      NAME_KEYWORDS.some((k) => name.indexOf(k) >= 0));
  return {
    hasService,
    nameHit,
    matched: hasService || nameHit,
    matchType: hasService
      ? 'AE20 服务匹配'
      : nameHit
        ? '名称匹配'
        : '未识别设备',
  };
}

class RecorderBLE {
  constructor() {
    this.deviceId = '';
    this.serviceId = '';
    this.writeId = '';
    this.notifyId = '';
    this.keyId = '';
    this.seq = 0;
    this.connected = false;
    this.authenticated = false;
    this.pending = [];
    this.queue = Promise.resolve();
    this.parsers = {};
    this.onFrame = null;
    this.onLog = null;
    this.onDisconnect = null;
    this._stateBound = false;
    this.scanning = false;
    this.scanTimer = null;
    this._notifyBound = false;
    // 搜索提速：扫描早停标记、探测失败缓存（会话内不改，避免每轮重复核对同一批设备）
    this._probeFailed = {};
    this._scanTargetAt = 0;
    this._finishScan = null;
    this._earlyTimer = null;
  }

  // 已连接过的录音卡：deviceId 不随蓝牙名称变化，缓存后改名仍可识别
  getKnownDevice() {
    try {
      const value = wx.getStorageSync(KNOWN_DEVICE_KEY);
      return value && value.deviceId ? value : null;
    } catch (_) {
      return null;
    }
  }

  setKnownDevice(deviceId, skipAuth) {
    try {
      wx.setStorageSync(KNOWN_DEVICE_KEY, {
        deviceId: deviceId,
        skipAuth: !!skipAuth,
        updatedAt: Date.now(),
      });
    } catch (_) {}
  }

  clearKnownDevice() {
    try {
      wx.removeStorageSync(KNOWN_DEVICE_KEY);
    } catch (_) {}
  }

  matchDevice(device) {
    const match = matchRecorder(device);
    const known = this.getKnownDevice();
    if (known && device.deviceId === known.deviceId) {
      match.matched = true;
      match.matchType = '已配对设备';
    }
    return match;
  }

  log(message) {
    if (this.onLog) this.onLog(message);
  }

  initAdapter() {
    return wxCall('openBluetoothAdapter', {}).catch((err) => {
      if (String(err.message).indexOf('已经打开') >= 0) return null;
      throw err;
    });
  }

  ensureAdapter() {
    return wxCall('getBluetoothAdapterState', {})
      .then((state) => {
        if (!state.available) throw new Error('本机蓝牙不可用，请打开系统蓝牙');
        return null;
      })
      .catch(() => this.initAdapter());
  }

  // Android 上 BLE 扫描通常依赖定位权限，微信内需要显式申请 scope.userLocation
  ensureLocationPermission() {
    if (typeof wx.getSetting !== 'function') return Promise.resolve(true);
    return wxCall('getSetting', {})
      .then((res) => {
        const granted = res.authSetting && res.authSetting['scope.userLocation'];
        if (granted === true) return true;
        if (granted === false) {
          this.log('定位权限已拒绝：Android 扫描 BLE 需要定位权限，请在小程序设置中开启');
          return false;
        }
        if (typeof wx.authorize !== 'function') return false;
        return wxCall('authorize', { scope: 'scope.userLocation' })
          .then(() => true)
          .catch((err) => {
            this.log('定位授权失败：' + err.message);
            return false;
          });
      })
      .catch(() => true);
  }

  scan(timeoutMs, onUpdate) {
    const duration = timeoutMs || 10000;
    return this.ensureLocationPermission()
      .then(() => this.ensureAdapter())
      .then(() => {
        if (!this._notifyBound) {
          wx.onBLECharacteristicValueChange(this._handleNotify.bind(this));
          this._notifyBound = true;
        }
        if (!this._stateBound && typeof wx.onBLEConnectionStateChange === 'function') {
          wx.onBLEConnectionStateChange((res) => {
            if (!res || res.connected === false) {
              const wasConnected = this.connected;
              this.connected = false;
              this.authenticated = false;
              if (wasConnected && this.onDisconnect) this.onDisconnect(res);
            }
          });
          this._stateBound = true;
        }
        this.scanning = true;
        this.found = {};
        this._scanTargetAt = 0;
        this._finishScan = null;
        // 已配对 deviceId 或广播直接带 AE20：无需等满 10s，收集到即可提前收工
        const markTarget = (key) => {
          if (this._scanTargetAt) return;
          const d = this.found[key];
          if (d && (d.matchType === '已配对设备' || d.hasService)) {
            this._scanTargetAt = Date.now();
            this.log('已发现高置信录音卡（' + d.matchType + '），将提前结束扫描');
          }
        };
        const collect = (devices) => {
          (devices || []).forEach((device) => {
            const name = device.name || device.localName || '';
            const match = this.matchDevice(device);
            const key = device.deviceId;
            if (this.found[key]) {
              if (typeof device.RSSI === 'number') {
                this.found[key].rssi = device.RSSI;
              }
              // 后续广播可能补上名称或服务 UUID，重新判定匹配状态
              if (!this.found[key].matched && (name || (device.serviceUuids || []).length)) {
                const again = this.matchDevice(device);
                this.found[key].name =
                  this.found[key].name === '未命名设备' && name
                    ? name
                    : this.found[key].name;
                Object.assign(this.found[key], again);
              }
              markTarget(key);
              return;
            }
            this.found[key] = {
              deviceId: key,
              name: name || '未命名设备',
              rssi: typeof device.RSSI === 'number' ? device.RSSI : 0,
              hasService: match.hasService,
              matched: match.matched,
              matchType: match.matchType,
            };
            markTarget(key);
          });
          if (onUpdate) {
            onUpdate(
              Object.keys(this.found)
                .map((k) => this.found[k])
                .sort((a, b) =>
                  a.matched === b.matched ? b.rssi - a.rssi : a.matched ? -1 : 1
                )
            );
          }
        };
        this._scanHandler = (res) => collect(res.devices);
        wx.onBluetoothDeviceFound(this._scanHandler);
        return wxCall('startBluetoothDevicesDiscovery', {
          allowDuplicatesKey: true,
        });
      })
      .then(() => wxCall('getBluetoothDevices', {}))
      .then((res) => {
        if (this._scanHandler) {
          this._scanHandler({ devices: res.devices || [] });
        }
        return new Promise((resolve) => {
          const started = Date.now();
          const minScanMs = 1500; // 至少收集 1.5s 广播，便于按 RSSI 择优
          let finished = false;
          this._finishScan = () => {
            if (finished) return;
            finished = true;
            if (this.scanTimer) {
              clearTimeout(this.scanTimer);
              this.scanTimer = null;
            }
            if (this._earlyTimer) {
              clearInterval(this._earlyTimer);
              this._earlyTimer = null;
            }
            this._finishScan = null;
            resolve();
          };
          this.scanTimer = setTimeout(
            () => this._finishScan && this._finishScan(),
            duration
          );
          this._earlyTimer = setInterval(() => {
            if (this._scanTargetAt && Date.now() - started >= minScanMs) {
              this._finishScan && this._finishScan();
            }
          }, 200);
        });
      })
      .then(() => {
        const all = Object.keys(this.found).map((k) => this.found[k]);
        const matched = all.filter((d) => d.matched).length;
        this.log(
          '扫描完成：发现 ' +
            all.length +
            ' 个蓝牙设备，其中匹配录音卡 ' +
            matched +
            ' 个' +
            (this._scanTargetAt ? '（已提前结束扫描）' : '') +
            '（判据：AE20 服务 / 已配对设备；名称 L09/CB08/QS668/CAC10/录音仅作快速匹配）'
        );
        return this.stopScan();
      })
      .catch((err) => {
        this.stopScan();
        throw err;
      });
  }

  stopScan() {
    if (this.scanTimer) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    if (this._earlyTimer) {
      clearInterval(this._earlyTimer);
      this._earlyTimer = null;
    }
    this._finishScan = null;
    this.scanning = false;
    if (this._scanHandler) {
      wx.offBluetoothDeviceFound(this._scanHandler);
      this._scanHandler = null;
    }
    if (typeof wx.stopBluetoothDevicesDiscovery === 'function') {
      wx.stopBluetoothDevicesDiscovery({ fail: () => {} });
    }
  }

  // stepMs 用于给服务查询/订阅/MTU 等无内置超时的步骤单独限时；
  // 探测兜底传较短值，正常连接保持宽松。
  connect(deviceId, timeoutMs, stepMs) {
    this.stopScan();
    this.deviceId = deviceId;
    const step = stepMs || 8000;
    const call = (name, options) => withTimeout(wxCall(name, options), step, name);
    return call('createBLEConnection', { deviceId: deviceId, timeout: timeoutMs || 10000 })
      .then(() => call('getBLEDeviceServices', { deviceId: deviceId }))
      .then((res) => {
        const services = res.services || [];
        const service = services.find((s) => matchUuid(s.uuid, 'ae20'));
        if (!service) throw new Error('未发现 AE20 业务服务，请确认设备型号');
        this.serviceId = service.uuid;
        return call('getBLEDeviceCharacteristics', {
          deviceId: deviceId,
          serviceId: this.serviceId,
        });
      })
      .then((res) => {
        const chars = res.characteristics || [];
        const write = chars.find(
          (c) =>
            matchUuid(c.uuid, 'ae21') &&
            (c.properties.write || c.properties.writeNoResponse)
        );
        const notify = chars.find(
          (c) =>
            matchUuid(c.uuid, 'ae22') &&
            (c.properties.notify || c.properties.indicate)
        );
        const key = chars.find(
          (c) =>
            matchUuid(c.uuid, 'ae23') &&
            (c.properties.notify || c.properties.indicate)
        );
        if (!write || !notify) throw new Error('AE21 写入或 AE22 通知特征缺失');
        this.writeId = write.uuid;
        this.notifyId = notify.uuid;
        this.keyId = key ? key.uuid : '';
        this.writeNoResponse = !!write.properties.writeNoResponse;
        this.parsers = {
          [this.notifyId]: new P.FrameParser((msg) => this.log(msg)),
        };
        if (this.keyId) {
          this.parsers[this.keyId] = new P.FrameParser((msg) => this.log(msg));
        }
        this.seq = 0;
        return withTimeout(this._subscribe(this.notifyId), step, '订阅 AE22 通知');
      })
      .then(() => {
        if (!this.keyId) return null;
        return withTimeout(this._subscribe(this.keyId), step, '订阅 AE23 通知').catch((err) => {
          this.log('按键通知订阅失败（可忽略）：' + err.message);
          return null;
        });
      })
      .then(() => {
        if (typeof wx.setBLEMTU === 'function') {
          return call('setBLEMTU', {
            deviceId: this.deviceId,
            mtu: 247,
          }).catch((err) => {
            this.log('MTU 协商跳过：' + err.message);
            return null;
          });
        }
        return null;
      })
      .then(() => {
        this.connected = true;
        return true;
      })
      .catch((err) => {
        // 探测失败时清理底层连接，避免占用设备导致后续候选无法连接
        this.disconnect();
        throw err;
      });
  }

  // 兜底探测：名称被修改且广播不含 AE20 时，按信号强度逐个连接，以 AE20 服务为准
  // 提速三点：候选收敛、单设备限时、失败设备 60s 内不重复核对（避免每轮扫描都拖 20s+）
  probe(devices, limit, budgetMs) {
    const budget = budgetMs || 6000;
    const started = Date.now();
    const failed = this._probeFailed || (this._probeFailed = {});
    const isFailed = (id) => failed[id] && started - failed[id] < 60000;
    const list = (devices || [])
      .slice()
      .filter(
        (d) =>
          d &&
          d.deviceId &&
          !isFailed(d.deviceId) &&
          (typeof d.rssi !== 'number' || d.rssi >= -90)
      )
      .sort((a, b) => (b.rssi || 0) - (a.rssi || 0))
      .slice(0, limit || 4);
    const self = this;
    const step = (i) => {
      if (i >= list.length) {
        return Promise.reject(new Error('已核对完候选设备，未发现 AE20 服务'));
      }
      if (Date.now() - started >= budget) {
        return Promise.reject(new Error('AE20 服务核对已超时'));
      }
      const device = list[i];
      this.log(
        '按 AE20 服务探测：第 ' +
          (i + 1) +
          '/' +
          list.length +
          ' 个候选（' +
          device.name +
          '）'
      );
      return self
        .connect(device.deviceId, 2500, 2500)
        .then(() => device)
        .catch(() => {
          failed[device.deviceId] = Date.now();
          self.disconnect();
          return step(i + 1);
        });
    };
    if (!list.length) {
      this.log('附近设备均已核对过 AE20 服务，本轮跳过探测，等待重新扫描');
      return Promise.reject(new Error('本轮无待探测设备'));
    }
    this.log(
      '名称/广播均无法识别，开始按 AE20 服务探测附近设备（最多 ' +
        list.length +
        ' 个，限时 ' +
        Math.round(budget / 1000) +
        ' 秒）'
    );
    return step(0);
  }

  _subscribe(characteristicId) {
    return wxCall('notifyBLECharacteristicValueChange', {
      deviceId: this.deviceId,
      serviceId: this.serviceId,
      characteristicId: characteristicId,
      state: true,
    });
  }

  _handleNotify(event) {
    if (!this.connected) return;
    const parser = this.parsers[event.characteristicId];
    if (!parser) return;
    const frames = parser.feed(event.value);
    frames.forEach((f) => {
      if (f.cmd === null) return; // TYPE-only ACK 不作为业务应答
      this.log('收到应答 ' + f.type + '-' + f.cmd + '，载荷 ' + f.body.length + 'B');
      if (this.onFrame) this.onFrame(f);
      const index = this.pending.findIndex(
        (p) => p.type === f.type && p.responseCmds.indexOf(f.cmd) >= 0
      );
      if (index < 0) return;
      const item = this.pending.splice(index, 1)[0];
      clearTimeout(item.timer);
      item.resolve(f.body);
    });
  }

  // 协议约定：业务应答 CMD = 请求 CMD + 1（如 0-3 → 0-4、6-7 → 6-8）
  request(type, cmd, params, timeoutMs, responseCmds) {
    if (!this.connected) return Promise.reject(new Error('设备未连接'));
    const expected = responseCmds || [cmd + 1];
    const run = () => {
      if (!this.connected) throw new Error('设备未连接');
      const bytes = P.command(this.seq, type, cmd, params);
      this.seq = (this.seq + 1) & 0xff;
      return new Promise((resolve, reject) => {
        const item = {
          type: type,
          cmd: cmd,
          responseCmds: expected,
          resolve: resolve,
          reject: reject,
          timer: null,
        };
        item.timer = setTimeout(() => {
          const idx = this.pending.indexOf(item);
          if (idx >= 0) this.pending.splice(idx, 1);
          reject(new Error('命令 ' + type + '-' + cmd + ' 等待应答超时'));
        }, timeoutMs || 5000);
        this.pending.push(item);
        wx.writeBLECharacteristicValue({
          deviceId: this.deviceId,
          serviceId: this.serviceId,
          characteristicId: this.writeId,
          value: P.toBuffer(bytes),
          fail: (err) => {
            const idx = this.pending.indexOf(item);
            if (idx >= 0) this.pending.splice(idx, 1);
            clearTimeout(item.timer);
            reject(new Error((err && err.errMsg) || '蓝牙写入失败'));
          },
        });
      });
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  disconnect() {
    this.connected = false;
    this.authenticated = false;
    this.pending.forEach((item) => {
      clearTimeout(item.timer);
      item.reject(new Error('蓝牙已断开'));
    });
    this.pending = [];
    this.parsers = {};
    this.stopScan();
    if (this.deviceId) {
      if (typeof wx.closeBLEConnection === 'function') {
        wx.closeBLEConnection({ deviceId: this.deviceId, fail: () => {} });
      }
      this.deviceId = '';
    }
  }
}

module.exports = new RecorderBLE();
