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
const NAME_PREFIXES = ['cb08', 'qs668', 'cac10', 'l09'];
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
        const collect = (devices) => {
          (devices || []).forEach((device) => {
            const name = device.name || device.localName || '';
            const match = matchRecorder(device);
            const key = device.deviceId;
            if (this.found[key]) {
              if (typeof device.RSSI === 'number') {
                this.found[key].rssi = device.RSSI;
              }
              // 后续广播可能补上名称或服务 UUID，重新判定匹配状态
              if (!this.found[key].matched && (name || (device.serviceUuids || []).length)) {
                const again = matchRecorder(device);
                this.found[key].name =
                  this.found[key].name === '未命名设备' && name
                    ? name
                    : this.found[key].name;
                Object.assign(this.found[key], again);
              }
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
          this.scanTimer = setTimeout(resolve, duration);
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
            ' 个（匹配规则：AE20 服务 或 L09/CB08/QS668/CAC10/录音等名称）'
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
    this.scanning = false;
    if (this._scanHandler) {
      wx.offBluetoothDeviceFound(this._scanHandler);
      this._scanHandler = null;
    }
    if (typeof wx.stopBluetoothDevicesDiscovery === 'function') {
      wx.stopBluetoothDevicesDiscovery({ fail: () => {} });
    }
  }

  connect(deviceId) {
    this.stopScan();
    this.deviceId = deviceId;
    return wxCall('createBLEConnection', { deviceId: deviceId, timeout: 10000 })
      .then(() => wxCall('getBLEDeviceServices', { deviceId: deviceId }))
      .then((res) => {
        const services = res.services || [];
        const service = services.find((s) => matchUuid(s.uuid, 'ae20'));
        if (!service) throw new Error('未发现 AE20 业务服务，请确认设备型号');
        this.serviceId = service.uuid;
        return wxCall('getBLEDeviceCharacteristics', {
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
        this.connected = true;
        this.seq = 0;
        return this._subscribe(this.notifyId);
      })
      .then(() => {
        if (!this.keyId) return null;
        return this._subscribe(this.keyId).catch((err) => {
          this.log('按键通知订阅失败（可忽略）：' + err.message);
          return null;
        });
      })
      .then(() => {
        if (typeof wx.setBLEMTU === 'function') {
          return wxCall('setBLEMTU', {
            deviceId: this.deviceId,
            mtu: 247,
          }).catch((err) => {
            this.log('MTU 协商跳过：' + err.message);
            return null;
          });
        }
        return null;
      })
      .then(() => true);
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
