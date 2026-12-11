// BLE 连接与请求会话层：串行写、按 (TYPE,CMD) 匹配应答、双通知通道独立组帧
const P = require('./protocol.js');
const Adv = require('./advertising.js');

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

// 真机定位用：把未匹配应答的载荷打成短十六进制，便于确认固件实际返回的 CMD/结果字节
function hexBytes(bytes) {
  let out = '';
  const n = Math.min(bytes && bytes.length ? bytes.length : 0, 16);
  for (let i = 0; i < n; i++) {
    out += ('0' + bytes[i].toString(16)).slice(-2) + ' ';
  }
  return out.trim() || '(空)';
}

// 录音卡判据改为「广播指纹」（用户指定，避免办公场所广播设备过多时按 RSSI 排不到前面）：
//   AD 0x01 Flags=0x06 / AD 0x02 UUID=0xAE20 / AD 0xFF 厂商公司=0xD530 / AD 0x09 完整名称
// 微信已把 0x02、0x09 解析成 advertisServiceUUIDs、localName，0xFF 解析成 advertisData；
// Flags 未单独暴露，仅当 advertisData 为完整广播时校验，不可见时不拦截。
// 注意：旧代码读取 device.serviceUuids 是错误字段名（官方为 advertisServiceUUIDs），
// 导致 hasService 恒为 false、一直走「正在核对 AE20 服务」兜底，已在此修正。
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
  const adv = Adv.parseAdvertisement(device);
  const name = (device.name || device.localName || '').toLowerCase();
  const hasService = adv.uuidHit;
  const nameHit =
    !!name &&
    (NAME_PREFIXES.some((p) => name.indexOf(p) === 0) ||
      NAME_KEYWORDS.some((k) => name.indexOf(k) >= 0));
  // 置信度：3=四项广播特征严格命中，2=广播含 AE20，1=厂商 0xD530，0=仅名称/未识别
  // 高置信设备优先连接，RSSI 只在同一置信度内排序，信号弱也不会被周边设备挤掉
  let confidence = 0;
  if (adv.strict) confidence = 3;
  else if (adv.uuidHit) confidence = 2;
  else if (adv.companyHit) confidence = 1;
  const matchType =
    confidence === 3
      ? '广播指纹匹配'
      : confidence === 2
        ? 'AE20 服务匹配'
        : confidence === 1
          ? '厂商数据匹配'
          : nameHit
            ? '名称匹配'
            : '未识别设备';
  return {
    hasService: hasService,
    nameHit: nameHit,
    adv: adv,
    confidence: confidence,
    matched: confidence > 0 || nameHit,
    matchType: matchType,
  };
}

// 排序判据与页面层共用同一实现：置信度 > 广播指纹分 > RSSI，
// 周边广播再多、录音卡信号再弱，也不会因为它排不进「信号前 N 强」而连不上。
const compareDevices = Adv.compareDevices;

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
    // 搜索提速：扫描早停标记、探测失败缓存、跨轮候选轮换游标
    this._probeFailed = {};
    this._probeCursor = 0;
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
      match.confidence = 4; // 已连过的 deviceId 最高优先级，名称被改也不影响
      match.matchType = '已配对设备';
    }
    return match;
  }

  // level='frame' 表示 5s 轮询产生的高频帧日志；其余为关键事件（扫描/连接/控制/错误）。
  // Console 用不同前缀便于过滤；页面侧据此分级，避免帧日志把关键日志刷出缓冲。
  log(message, level) {
    const isFrame = level === 'frame';
    // 开发调试出口：微信开发者工具「真机调试」Console 与真机 vConsole 可直接查看
    if (typeof console !== 'undefined' && console.log) {
      console.log(
        (isFrame ? '[录音卡·帧] ' : '[录音卡] ') +
          String(message == null ? '' : message)
      );
    }
    // 页面侧仍接收原始文本，避免影响 stageFromLog 的关键词映射
    if (this.onLog) this.onLog(message, isFrame ? 'frame' : 'key');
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
        this._scanMinMs = 1500;
        this._finishScan = null;
        // 广播指纹命中 / 已配对：锁定目标即可收工，不再为了「择优」等满 10s
        const markTarget = (key) => {
          const d = this.found[key];
          if (!d || d.confidence < 2) return;
          if (!this._scanTargetAt) {
            this._scanTargetAt = Date.now();
            this.log(
              '已按广播特征锁定录音卡（' + d.matchType + '，' + d.adv.detail + '），将提前结束扫描'
            );
          }
          if (d.confidence >= 3) this._scanMinMs = 600; // 严格指纹命中，尽快连接
        };
        const collect = (devices) => {
          (devices || []).forEach((device) => {
            const key = device.deviceId;
            if (!key) return;
            // 微信常分批给字段：先名称、后 ServiceUUID / 厂商数据。累积原始广播后整体重判，
            // 避免早期一次判定把设备锁死在「未识别」。
            const prev = this.found[key];
            const raw = Adv.mergeDevice(prev ? prev.raw : null, device);
            const match = this.matchDevice(raw);
            this.found[key] = {
              deviceId: key,
              name: raw.name || raw.localName || '未命名设备',
              rssi:
                typeof raw.RSSI === 'number' ? raw.RSSI : prev ? prev.rssi : 0,
              raw: raw,
              adv: match.adv,
              hasService: match.hasService,
              nameHit: match.nameHit,
              confidence: match.confidence,
              matched: match.matched,
              matchType: match.matchType,
            };
            markTarget(key);
          });
          if (onUpdate) {
            onUpdate(
              Object.keys(this.found)
                .map((k) => this.found[k])
                .sort(compareDevices)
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
            if (this._scanTargetAt && Date.now() - started >= (this._scanMinMs || 1500)) {
              this._finishScan && this._finishScan();
            }
          }, 200);
        });
      })
      .then(() => {
        const all = Object.keys(this.found).map((k) => this.found[k]);
        const strict = all.filter((d) => d.adv && d.adv.strict).length;
        const byService = all.filter((d) => d.confidence === 2).length;
        const byCompany = all.filter((d) => d.confidence === 1).length;
        const byName = all.filter((d) => d.confidence === 0 && d.matched).length;
        const withAdv = all.filter((d) => d.adv && d.adv.available).length;
        const ranked = all.slice().sort(compareDevices);
        this.log(
          '扫描完成：发现 ' +
            all.length +
            ' 个蓝牙设备；广播指纹严格命中 ' +
            strict +
            ' 个，AE20 服务 ' +
            byService +
            ' 个，厂商 D530 ' +
            byCompany +
            ' 个，名称匹配 ' +
            byName +
            ' 个；带广播数据 ' +
            withAdv +
            ' 个' +
            (this._scanTargetAt ? '（已提前结束扫描）' : '')
        );
        if (ranked.length && ranked[0].confidence > 0) {
          this.log(
            '首选设备：' +
              ranked[0].name +
              '（' +
              ranked[0].matchType +
              '，' +
              ranked[0].adv.detail +
              '，RSSI ' +
              ranked[0].rssi +
              '）'
          );
        }
        if (!withAdv) {
          this.log(
            '诊断：本机微信未返回任何广播数据字段（advertisData / advertisServiceUUIDs / localName），本轮将降级为 AE20 服务核对'
          );
        }
        if (!ranked.length || ranked[0].confidence === 0) {
          // 真机定位：打印前几个候选的名称与广播前缀，用于确认字段可见性与公司 ID 位置
          ranked.slice(0, 5).forEach((d) => {
            this.log(
              '诊断候选：' +
                d.name +
                ' RSSI ' +
                d.rssi +
                ' 广播=' +
                (d.adv && d.adv.rawLength ? d.adv.rawPreview : '(空)') +
                ' ' +
                (d.adv ? d.adv.detail : '')
            );
          });
        }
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
        if (!this.keyId) {
          this.log('未发现 AE23 按键通知特征：业务应答仅从 AE22 接收');
          return null;
        }
        return withTimeout(this._subscribe(this.keyId), step, '订阅 AE23 通知').catch((err) => {
          this.log(
            'AE23 通知订阅失败：' +
              err.message +
              '（若固件把录音控制应答放在 AE23，可能导致等待应答超时）'
          );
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

  // 兜底探测：仅在「本机微信不返回广播数据」或「有部分广播特征但未严格命中」时启用。
  // 改动要点：取消 RSSI >= -90 硬过滤；候选按 置信度 > 指纹分 > RSSI 排序；
  // 跨轮轮换游标让每轮核对不同设备，避免周边设备多时每轮都撞同一批强信号设备。
  probe(devices, limit, budgetMs, options) {
    const opts = options || {};
    const allowBlind = opts.allowBlind === true;
    const max = limit || 6;
    const budget = budgetMs || 8000;
    const started = Date.now();
    const failed = this._probeFailed || (this._probeFailed = {});
    const isFailed = (id) => failed[id] && started - failed[id] < 30000;
    const candidates = (devices || [])
      .slice()
      .filter((d) => d && d.deviceId && !isFailed(d.deviceId))
      .filter(
        (d) =>
          allowBlind ||
          (d.adv && d.adv.score > 0) ||
          d.nameHit ||
          (d.confidence || 0) > 0
      )
      .sort(compareDevices);
    const cursor = candidates.length ? this._probeCursor % candidates.length : 0;
    const rotated = candidates.slice(cursor).concat(candidates.slice(0, cursor));
    const list = rotated.slice(0, max);
    this._probeCursor = candidates.length ? (cursor + max) % candidates.length : 0;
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
          '，' +
          (device.adv ? device.adv.detail : '') +
          '）'
      );
      return self
        .connect(device.deviceId, 2000, 2000)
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
      (allowBlind ? '本机未提供广播数据，降级' : '广播特征部分命中，补充') +
        '按 AE20 服务探测附近设备（本轮 ' +
        list.length +
        ' 个，限时 ' +
        Math.round(budget / 1000) +
        ' 秒，候选轮换起点 ' +
        cursor +
        '）'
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

  // 把实际应答 CMD 挂到返回的 body 上（不可枚举，不影响所有现有解析调用方），
  // 上层可据此区分「标准应答 / 旧版通用应答 / 主动上报 / TYPE-only ACK」
  _decorate(body, replyCmd) {
    try {
      Object.defineProperty(body, 'replyCmd', {
        value: replyCmd,
        enumerable: false,
      });
    } catch (_) {}
    return body;
  }

  _handleNotify(event) {
    if (!this.connected) return;
    const parser = this.parsers[event.characteristicId];
    if (!parser) return;
    const frames = parser.feed(event.value);
    // 真机规律：设备把「TYPE-only ACK」与真正的业务应答打包在同一次通知里连发
    // （每个 6-8/0-2/0-4/3-20/3-26 应答前都固定跟一个 DATA=[0x03] 的帧）。
    const ACK_GRACE_MS = 900;
    frames.forEach((f) => {
      if (f.cmd === null) {
        // DATA 只有 TYPE 一个字节：协议规定视为 ACK，不代表业务操作成功。
        // 关键：不能直接消费 pending，否则紧随其后的 3-2/3-4/3-0 会变成
        // 「未匹配应答」，标准成功判据永远失效。这里只缩短等待窗口，
        // 给业务应答留出匹配机会；窗口内没有业务应答才以 ACK 身份结束等待。
        this.log(
          '收到 TYPE-only ACK：' + f.type + '-ACK（不作成功判据）',
          'frame'
        );
        this.pending.forEach((p) => {
          if (p.type !== f.type || !p.acceptTypeOnlyAck || p.sawAck) return;
          p.sawAck = true;
          clearTimeout(p.timer);
          p.timer = setTimeout(() => {
            const idx = this.pending.indexOf(p);
            if (idx >= 0) this.pending.splice(idx, 1);
            p.resolve(this._decorate(new Uint8Array(0), null));
          }, ACK_GRACE_MS);
        });
        return;
      }
      this.log(
        '收到应答 ' + f.type + '-' + f.cmd + '，载荷 ' + f.body.length + 'B',
        'frame'
      );
      if (this.onFrame) this.onFrame(f);
      const index = this.pending.findIndex(
        (p) => p.type === f.type && p.responseCmds.indexOf(f.cmd) >= 0
      );
      if (index < 0) {
        // 录音控制族出现未匹配帧时打印明细，真机可直接看到固件返回的 CMD 与结果字节
        if (f.type === 3) {
          this.log(
            '录音控制族未匹配应答：3-' + f.cmd + '，载荷 ' + hexBytes(f.body)
          );
        }
        return;
      }
      const item = this.pending.splice(index, 1)[0];
      clearTimeout(item.timer);
      item.resolve(this._decorate(f.body, f.cmd));
    });
  }

  // 应答 CMD 默认查协议映射表，不再隐式套用 CMD+1（2-7→2-11 等命令会错配）。
  // options 可为数组（简写 = responses）或对象：
  //   { responses: number[], acceptTypeOnlyAck: boolean }
  request(type, cmd, params, timeoutMs, options) {
    if (!this.connected) return Promise.reject(new Error('设备未连接'));
    const opts = Array.isArray(options)
      ? { responses: options }
      : Object.assign({}, options || {});
    const expected = opts.responses || P.responsesFor(type, cmd);
    const acceptTypeOnlyAck = opts.acceptTypeOnlyAck === true;
    const run = () => {
      if (!this.connected) throw new Error('设备未连接');
      const bytes = P.command(this.seq, type, cmd, params);
      this.seq = (this.seq + 1) & 0xff;
      return new Promise((resolve, reject) => {
        const item = {
          type: type,
          cmd: cmd,
          responseCmds: expected,
          acceptTypeOnlyAck: acceptTypeOnlyAck,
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
