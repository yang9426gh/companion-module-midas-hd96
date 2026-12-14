// Bitfocus Companion module — Midas HD96 (direct ZeroMQ/Protobuf connection)
'use strict';
const { InstanceBase, Regex, InstanceStatus } = require('@companion-module/base');
const { Hd96Client, Hd96MeterClient, cvFloat, cvBool, cvInt } = require('./lib/zmtp');
const fs = require('fs');

// ARP 테이블에서 IP의 MAC 조회 (별도 프로세스 없이 /proc/net/arp 사용)
function arpMac(ip) {
  try {
    const lines = fs.readFileSync('/proc/net/arp', 'utf8').split('\n');
    for (const line of lines) {
      const cols = line.split(/\s+/).filter(Boolean);
      if (cols[0] === ip && cols[3] && cols[3] !== '00:00:00:00:00:00') {
        return cols[3].toLowerCase();
      }
    }
  } catch (e) { /* ignore */ }
  return null;
}

// Verified channel map (2026-12-13, from console sync capture — see hd96-channel-counts.md)
// UI numbers are 1-based; protocol indexes are 0-based.
// fader/mute param: 버스마다 다름 (2026-12-13 캡처 검증). hasFader=false인 버스는 레벨 파라미터가 없음.
const BUSES = [
  { id: 'input',   pt: 'enVirtualMicInputs',   count: 144, label: 'Input',            faderParam: 'enFaderLevel',    muteParam: 'enUserMuteSwitch' },
  { id: 'mix',     pt: 'enVirtualSubMixes',    count: 96,  label: 'Mix (IEM)',        faderParam: 'enFaderLevel',    muteParam: 'enFaderMute' },
  { id: 'main',    pt: 'enVirtualMainOuts',    count: 24,  label: 'Main Out / Matrix', faderParam: 'enFaderLevel',   muteParam: 'enFaderMute' },
  { id: 'master',  pt: 'enVirtualMasters',     count: 3,   label: 'Master',           faderParam: 'enFaderLevel',    muteParam: 'enFaderMute' },
  { id: 'mutegrp', pt: 'enVirtualMuteGroups',  count: 12,  label: 'Mute Group',       faderParam: null,              muteParam: 'enMuteGroupMute' },
  { id: 'vca',     pt: 'enVirtualVCAGroups',   count: 24,  label: 'VCA',              faderParam: 'enVCAFaderLevel', muteParam: 'enVCAMute' },
  { id: 'pop',     pt: 'enPopGroup',           count: 24,  label: 'Pop Group',        faderParam: null,              muteParam: null },
];
const busById = (id) => BUSES.find(b => b.id === id) || BUSES[0];

// 카테고리별 채널 수에 맞춘 통합 드롭다운 (value = "busId:index0")
const channelChoices = () => BUSES.flatMap(b =>
  Array.from({ length: b.count }, (_, i) => ({ id: `${b.id}:${i}`, label: `${b.label} ${i + 1}` }))
);
function channelOption(label = 'Channel (category — number)') {
  return { type: 'dropdown', label, id: 'channel', default: 'input:0', choices: channelChoices(), minChoicesForSearch: 3 };
}
function parseChannel(v) {
  const [busId, idx] = String(v).split(':');
  return { bus: busById(busId), i0: parseInt(idx, 10), ui: parseInt(idx, 10) + 1, vk: `${busId}_${parseInt(idx, 10) + 1}` };
}

class Hd96Instance extends InstanceBase {
  constructor(internal) {
    super(internal);
    this.client = null;
    this.meterClient = null;
    this.meterLevels = {};       // ch0-based index -> 0~255
    this._meterFlushTimer = null;
    this._meterDirty = false;
    this._barCache = new Map();
    this.state = { faders: {}, mutes: {}, hpf: {}, names: {}, colors: {}, sources: {}, inserts: {}, insertB: {}, selected: null, version: null };
    this.writesEnabled = false;
  }

  async init(config) {
    this.config = config;
    this.writesEnabled = !!config.enableWrites;
    this.updateActions();
    this.updateFeedbacks();
    this.updateVariableDefinitions();
    // initPresets: base 2.2.2는 structured preset API 필요 — 추후 구현
    this.connect();
  }

  async configUpdated(config) {
    this.config = config;
    this.writesEnabled = !!config.enableWrites;
    this.reconnect();
  }

  connect() {
    if (this.client) { this.client.close(); this.client = null; }
    const host = this.config.host;
    if (!host) { this.log('warn', 'HD96: console IP not configured'); return; }
    const client = new Hd96Client({
      host,
      identity: this.config.identity || 'CP_hd96_' + (this.config.localIp || 'companion'),
      ipAddress: this.config.localIp || '',
      log: (level, msg) => this.log(level, msg),
    });

    client.on('connected', () => {
      this.updateStatus(InstanceStatus.Ok);

      // Initial state sync: paced subscription (the console drops frames sent too fast)
      this._receivedKeys = new Set();
      (async () => {
        // 구독할 전체 키 목록 생성
        const expected = [];
        for (const bus of BUSES) {
          for (let i = 0; i < bus.count; i++) {
            expected.push(`msg:SharedParameter;pt:${bus.pt}/${i};param:Name;`);
            // Pop Group은 색상 파라미터가 없음 (구독 무응답 확인됨)
            if (bus.id !== 'pop') expected.push(`msg:enPPCIntegerMessage;pt:${bus.pt}/${i};param:enChannelColour;`); // RGB888 int32 (쇼 파일 XML 검증)
            if (bus.id === 'input') {
              // Source 1/2 선택기 + Insert 스위치 (2026-12-13 캡처 검증 — 파라미터명에 en 접두사 없음 주의)
              expected.push(`msg:enPPCSwitchMessage;pt:${bus.pt}/${i};param:SinkBEnable;`);
              expected.push(`msg:enPPCSwitchMessage;pt:${bus.pt}/${i};param:enInsertIn;`);
              expected.push(`msg:enPPCSwitchMessage;pt:${bus.pt}/${i};param:enInsertReturnBEnable;`);
            }
            if (bus.faderParam) expected.push(`msg:enPPCFaderMessage;pt:${bus.pt}/${i};param:${bus.faderParam};`);
            if (bus.muteParam) expected.push(`msg:enPPCSwitchMessage;pt:${bus.pt}/${i};param:${bus.muteParam};`);
          }
        }
        // Automation (현재 씬/쇼 이름 — 공식 모듈 + 라이브 검증) + SELECT된 채널 추적
        expected.push('msg:SharedTransient;pt:Automation/0;param:CurrentSceneName;');
        expected.push('msg:SharedTransient;pt:Automation/0;param:CurrentShowName;');
        expected.push('msg:SharedTransient;pt:Automation/0;param:CurrentPlaylistName;');
        expected.push('msg:LocalTransient;pt:selectedChannel/0;param:channelTouch;');
        // 최대 3라운드: 구독 → 응답 확인 → 누락 키만 재구독 (콘솔이 고율 발송 프레임을 일부 드랍함)
        let missing = expected;
        for (let round = 1; round <= 10 && missing.length; round++) {
          for (const k of missing) {
            client.subscribe(k);
            await new Promise(r => setTimeout(r, 8));
          }
          await new Promise(r => setTimeout(r, 5000));
          const gotNow = this._receivedKeys;
          missing = missing.filter(k => !gotNow.has(k));
          this.log('info', `HD96 subscription round ${round}: ${expected.length - missing.length}/${expected.length} keys confirmed`);
        }
        if (missing.length) {
          const byPt = {};
          for (const k of missing) { const m = k.match(/pt:(en[A-Za-z]+)\/(\d+);param:([A-Za-z]+);/); const g = m ? `${m[1]}/${m[3]}` : k; byPt[g] = (byPt[g] || 0) + 1; }
          this.log('warn', `HD96: ${missing.length} keys never responded: ` + JSON.stringify(byPt));
        }
        client.requestVersion();
        this.log('info', 'HD96 initial subscription complete');
        // 파라미터 동기화 완료 후 미터 스트림 시작 (동시 시작 시 콘솔 push 대역 잠식됨 — 2026-12-13 검증)
        if (!this.meterClient && this.config.enableMeters !== false) this.startMeterClient();
        // 씬 변경 등으로 콘솔이 구독을 초기화하는 경우 대비: push 침묵 감시 → 전체 재구독
        // (주의: 조용한 콘솔은 push가 원래 없음 — push를 한 번이라도 본 후 침묵할 때만 재구독)
        this._lastPushTs = Date.now();
        this._everSawPush = false;
        client.on('parameters', () => { this._everSawPush = true; this._lastPushTs = Date.now(); });
        this._resubTimer = setInterval(() => {
          if (!client.connected || !this._everSawPush) return;
          if (Date.now() - this._lastPushTs > 600000) {
            this.log('warn', 'HD96: parameter pushes stopped — resubscribing (scene change?)');
            this._lastPushTs = Date.now();
            this._everSawPush = false;
            (async () => {
              for (const k of expected) {
                client.subscribe(k);
                await new Promise(r => setTimeout(r, 8));
              }
              this.log('info', 'HD96 resubscribe complete');
            })().catch(() => {});
          }
        }, 30000);
      })().catch(e => this.log('warn', 'subscription error: ' + e.message));
    });

    client.on('parameters', params => {
      const vars = {};
      const touched = new Set();
      for (const { key, value } of params) {
        this._receivedKeys.add(key);
        // Automation (씬/쇼 이름) + SELECT 채널 — pt가 'en'이 아닌 특수 키들
        if (key.endsWith('param:CurrentSceneName;')) { vars.automation_scene = String(value); continue; }
        if (key.endsWith('param:CurrentShowName;')) { vars.automation_show = String(value); continue; }
        if (key.endsWith('param:CurrentPlaylistName;')) { vars.automation_playlist = String(value); continue; }
        if (key.endsWith('param:channelTouch;')) {
          // value = { pathType, index } — 콘솔 SELECT 버튼으로 선택된 채널
          if (value && typeof value === 'object') {
            const pathTypes = { 1: 'input', 2: 'mix', 3: 'master', 4: 'main', 11: 'vca' };
            const busId = pathTypes[value.pathType] || `type${value.pathType}`;
            const busObj = BUSES.find(b => b.id === busId);
            const ui = (value.index ?? 0) + 1;
            this.state.selected = busObj ? { bus: busObj, ui } : null;
            vars.selected_channel = busObj ? `${busObj.label} ${ui}` : `type ${value.pathType} ${ui}`;
            touched.add('selected_on_console');
          }
          continue;
        }
        const m = key.match(/pt:(en[A-Za-z]+)\/(\d+);param:([A-Za-z]+);/);
        if (!m || value === null || value === undefined) continue;
        const bus = busById(BUSES.find(b => b.pt === m[1])?.id || m[1]);
        const ui = parseInt(m[2], 10) + 1; // 1-based
        const vk = `${bus.id}_${ui}`;
        if (m[3] === 'enFaderLevel' || m[3] === 'enVCAFaderLevel') {
          this.state.faders[vk] = value;
          vars[`${bus.id}_fader_${ui}`] = Math.round(value * 10) / 10;
          touched.add('fader_above');
          if (bus.id === 'input') vars[`fader_${ui}`] = vars[`${bus.id}_fader_${ui}`]; // legacy alias
        } else if (m[3] === 'enUserMuteSwitch' || m[3] === 'enFaderMute' || m[3] === 'enVCAMute' || m[3] === 'enMuteGroupMute') {
          this.state.mutes[vk] = !!value;
          vars[`${bus.id}_mute_${ui}`] = value ? 'MUTED' : 'ON';
          touched.add('mute_state');
          if (bus.id === 'input') vars[`mute_${ui}`] = vars[`${bus.id}_mute_${ui}`]; // legacy alias
        } else if (m[3] === 'Name') {
          this.state.names[vk] = String(value);
          vars[`${bus.id}_name_${ui}`] = String(value);
          if (bus.id === 'input') vars[`name_${ui}`] = String(value); // legacy alias
        } else if (m[3] === 'enChannelColour') {
          // RGB888 (하위 24비트) — 쇼 파일 XML 검증 (0x00RRGGBB, 음수 표현은 부호비트)
          const rgb = Number(value) & 0xffffff;
          this.state.colors[vk] = rgb;
          vars[`${bus.id}_color_${ui}`] = '#' + rgb.toString(16).padStart(6, '0').toUpperCase();
          touched.add('console_colour');
        } else if (m[3] === 'SinkBEnable') {
          // Input source selector: 0 = Source 1, 1 = Source 2 (UI SetInteger option과 일치). Tape Return은 enKey 이벤트 — 별도 처리
          this.state.sources[vk] = Number(value);
          vars[`${bus.id}_source_${ui}`] = Number(value) === 1 ? 'Source 2' : 'Source 1';
        } else if (m[3] === 'enInsertIn') {
          this.state.inserts[vk] = !!value;
          vars[`${bus.id}_insert_${ui}`] = value ? 'ON' : 'OFF';
        } else if (m[3] === 'enInsertReturnBEnable') {
          this.state.insertB[vk] = !!value;
          vars[`${bus.id}_insert_ret_b_${ui}`] = value ? 'ON' : 'OFF';
        }
      }
      if (Object.keys(vars).length) this.setVariableValues(vars);
      if (touched.size) this.checkFeedbacksById(...touched, 'mute_state', 'fader_above');
    });

    client.on('version', v => {
      this.state.version = v;
      this.setVariableValues({ console_version: v });
    });
    client.on('disconnected', () => {
      this.updateStatus(InstanceStatus.ConnectionFailure, 'Connection lost — retrying');
      this.setVariableValues({ connected: 'OFFLINE' });
      this.checkFeedbacksById('console_online');
    });
    client.on('error', e => {
      this.log('warn', 'HD96 connection error: ' + e.message);
    });

    this.client = client;
    this.updateStatus(InstanceStatus.Connecting);
    this.setVariableValues({ connected: 'CONNECTING' });

    // 옵션: 콘솔 MAC 검증 — IP가 다른 기기에 점유된 경우 감지
    const expectMac = (this.config.consoleMac || '').trim().toLowerCase();
    if (expectMac) {
      const arp = arpMac(host);
      if (arp && arp !== expectMac) {
        this.updateStatus(InstanceStatus.ConnectionFailure, `IP ${host} is taken by another device (${arp})`);
        this.setVariableValues({ connected: 'IP_TAKEN' });
        this._retry = setTimeout(() => this.connect(), 30000);
        return;
      }
    }

    client.connect().then(() => {
      // 접속 후에도 MAC 옵션이 있으면 재확인 (점유 전환 감지)
      if (expectMac) {
        const arp = arpMac(host);
        if (arp && arp !== expectMac) {
          this.client.close();
          this.updateStatus(InstanceStatus.ConnectionFailure, `IP ${host} taken by another device (${arp})`);
          this.setVariableValues({ connected: 'IP_TAKEN' });
          this._retry = setTimeout(() => this.connect(), 30000);
          return;
        }
      }
      this.setVariableValues({ connected: 'ONLINE' });
      this.checkFeedbacksById('console_online');
    }).catch(e => {
      this.updateStatus(InstanceStatus.ConnectionFailure, e.message);
      this.setVariableValues({ connected: 'OFFLINE' });
      this._retry = setTimeout(() => this.connect(), 10000);
    });
  }

  startMeterClient() {
    if (this.meterClient) { this.meterClient.close(); this.meterClient = null; }
    const host = this.config.host;
    if (!host) { this.log('warn', 'HD96: console IP not configured'); return; }
    const mc = new Hd96MeterClient({
      host,
      identity: this.config.identity || 'CP_hd96_' + (this.config.localIp || 'companion'),
      ipAddress: this.config.localIp || '',
      log: (level, msg) => this.log(level, msg),
    });
    this.meterClient = mc;
    mc.on('meter_frame', frame => {
      const levels = mc.parseLevels(frame);
      for (const ch in levels) {
        if (this.meterLevels[ch] !== levels[ch]) {
          this.meterLevels[ch] = levels[ch];
          this._meterDirty = true;
        }
      }
    });
    mc.on('disconnected', () => {
      // 미터 변수 0 리셋은 생략(값 유지). 콘솔 5555 연결 슬롯이 한정적이므로
      // 빈번한 재시도가 오히려 SYN 큐를 포화시킴 — 재시도 60초 (2026-12-13)
      this._meterRetry = setTimeout(() => this.startMeterClient(), 60000);
    });
    mc.connect().catch(e => {
      this.log('warn', 'HD96 meter stream connect failed: ' + e.message);
      this._meterRetry = setTimeout(() => this.startMeterClient(), 60000);
    });
    // 변수 갱신: Wing 패턴 — 양자화(8스텝) + 변경분만 diff 전송 (무음 채널은 전송 안 함)
    if (this._meterFlushTimer) clearInterval(this._meterFlushTimer);
    this._meterSent = this._meterSent || {};
    const meterRate = Math.max(100, Number(this.config.meter_rate_ms) || 500);
    this._meterFlushTimer = setInterval(() => {
      if (!this._meterDirty) return;
      this._meterDirty = false;
      const vars = {};
      for (const bus of BUSES) {
        if (!['input', 'mix', 'main', 'master'].includes(bus.id)) continue;
        for (let i = 0; i < bus.count; i++) {
          const ch0 = this.chIndexFor(bus, i); // 0-based protocol channel index
          const v = this.meterLevels[ch0];
          if (v === undefined) continue;
          const id = `${bus.id}_meter_${i + 1}`;
          const qv = Math.min(255, Math.round(v / 8) * 8); // 8스텝 양자화 (32레벨)
          if (this._meterSent[id] === qv) continue; // 변경 없으면 스킵
          this._meterSent[id] = qv;
          vars[id] = qv;
          // dB 보정 (공식 모듈 검증: 0 dB = byte 170, 0.25 dB/스텝, pre-fader)
          const idDb = `${bus.id}_meter_db_${i + 1}`;
          const db = Math.round(((v - 170) / 4) * 10) / 10;
          if (this._meterSent[idDb] !== db) { this._meterSent[idDb] = db; vars[idDb] = db; }
        }
      }
      if (Object.keys(vars).length) {
        this.setVariableValues(vars);
        this.checkFeedbacksById('audio_above');
      }
    }, meterRate);
  }

  // 버스/인덱스 → 프로토콜 채널 인덱스 (미터 블록 = ch 인덱스 순)
  chIndexFor(bus, i) {
    // ch 트리 순서: input 0-143, mix(SubMixes) 144-239, main(MainOuts) 240-263, master 264-266
    if (bus.id === 'input') return i;
    if (bus.id === 'mix') return 144 + i;
    if (bus.id === 'main') return 240 + i;
    if (bus.id === 'master') return 264 + i;
    return null;
  }

  reconnect() { this.connect(); }

  async destroy() {
    if (this._retry) clearTimeout(this._retry);
    if (this._resubTimer) clearInterval(this._resubTimer);
    if (this._meterRetry) clearTimeout(this._meterRetry);
    if (this._meterFlushTimer) clearInterval(this._meterFlushTimer);
    if (this.client) this.client.close();
    if (this.meterClient) this.meterClient.close();
  }

  getConfigFields() {
    return [
      {
        type: 'textinput',
        id: 'host',
        label: 'Console IP',
        tooltip: 'HD96 IP address (static address recommended)',
        default: '',
        regex: Regex.IP,
      },
      {
        type: 'checkbox',
        id: 'enableMeters',
        label: 'Audio meters (TCP 5555 — about 1 MB/s of network traffic)',
        default: true,
        width: 12,
      },
      {
        type: 'number',
        id: 'meter_rate_ms',
        label: 'Meter update rate (ms)',
        tooltip: 'How often changed meter values are pushed to variables. Lower = more responsive, higher CPU. Applies after reconnect. Default 500 (2Hz). 25-50ms recommended for feedback-only use.',
        default: 500,
        min: 20,
        max: 5000,
        step: 5,
      },
      {
        type: 'textinput',
        id: 'localIp',
        label: 'Local IP',
        tooltip: 'This machine\'s LAN IP (included in the console READY message)',
        default: '',
        regex: Regex.IP,
      },
      {
        type: 'textinput',
        id: 'identity',
        label: 'Identity',
        tooltip: 'MS_ prefix recommended. Used by the console to identify clients',
        default: 'MS_companion-hd96',
        width: 8,
      },
      {
        type: 'textinput',
        id: 'consoleMac',
        label: 'Console MAC (optional)',
        tooltip: 'e.g. 10:c7:3f:01:a8:cc. If set, the module verifies the device at Console IP really is the console (protects against DHCP stealing the static IP). Leave empty to skip this check.',
        default: '',
        width: 6,
      },
      {
        type: 'checkbox',
        id: 'enableWrites',
        label: 'Enable writes (⚠️ changes console parameters)',
        tooltip: 'When OFF, only feedbacks/variables work. Safety lock to prevent mistakes during a live show',
        default: false,
        width: 12,
      },
    ];
  }

  updateActions() {
    const writeGuard = () => {
      if (!this.writesEnabled) {
        this.log('warn', 'Writes are disabled — enable "Enable writes" in the connection config');
        return false;
      }
      return true;
    };
    const dbOpt = (label) => ({ type: 'number', label, id: 'level_db', default: 0, min: -60, max: 10, step: 0.5, range: true });
    const modeOpt = (label) => ({
      type: 'dropdown', label, id: 'mode', default: 'toggle', choices: [
        { id: 'on', label: 'ON' }, { id: 'off', label: 'OFF' }, { id: 'toggle', label: 'Toggle' }],
    });

    this.setActionDefinitions({
      fader: {
        name: 'Set Fader Level',
        options: [channelOption('Channel (category — number)'), dbOpt('Fader level (dB)')],
        callback: async (action) => {
          if (!writeGuard()) return;
          const { bus, i0, vk } = parseChannel(action.options.channel);
          if (!bus.faderParam) return this.log('warn', `${bus.label} channels have no fader level`);
          this.client.setParameter({ pt: bus.pt, index: i0, param: bus.faderParam }, 'enPPCFaderMessage', cvFloat(action.options.level_db));
          this.state.faders[vk] = action.options.level_db;
          this.setVariableValues({ [`${bus.id}_fader_${vk.split('_')[1]}`]: Math.round(action.options.level_db * 10) / 10 });
          this.checkFeedbacksById('fader_above');
        },
      },
      mute: {
        name: 'Mute (on/off/toggle)',
        options: [channelOption('Channel (category — number)'), modeOpt('Mode')],
        callback: async (action) => {
          if (!writeGuard()) return;
          const { bus, i0, vk } = parseChannel(action.options.channel);
          const cur = !!this.state.mutes[vk];
          const target = action.options.mode === 'toggle' ? !cur : action.options.mode === 'on';
          this.client.setParameter({ pt: bus.pt, index: i0, param: bus.muteParam || 'enUserMuteSwitch' }, 'enPPCSwitchMessage', cvBool(target));
          this.state.mutes[vk] = target;
          this.setVariableValues({ [`${bus.id}_mute_${vk.split('_')[1]}`]: target ? 'MUTED' : 'ON' });
          this.checkFeedbacksById('mute_state');
        },
      },
      fader_adjust: {
        name: 'Fader: Adjust Level (relative dB — for encoders)',
        description: 'Adjusts the fader by a delta from its current level. Useful for rotary encoders.',
        options: [
          channelOption('Channel (category — number)'),
          { type: 'number', id: 'delta', label: 'Adjustment in dB (negative to lower)', default: 1, min: -70, max: 70, step: 0.5 },
        ],
        callback: async (action) => {
          if (!writeGuard()) return;
          const { bus, i0, vk } = parseChannel(action.options.channel);
          if (!bus.faderParam) return this.log('warn', `${bus.label} channels have no fader level`);
          const current = this.state.faders[vk];
          if (typeof current !== 'number') return this.log('warn', 'Fader level not received from the console yet');
          const delta = Number(action.options.delta);
          // 바닥(-60 이하)에서 위로 올릴 때는 -60부터 시작 (공식 모듈 방식)
          const base = current <= -60 && delta > 0 ? -60 : current;
          const next = Math.min(10, Math.max(-60, base + delta));
          this.client.setParameter({ pt: bus.pt, index: i0, param: bus.faderParam }, 'enPPCFaderMessage', cvFloat(next));
          this.state.faders[vk] = next;
          this.setVariableValues({ [`${bus.id}_fader_${vk.split('_')[1]}`]: Math.round(next * 10) / 10 });
          this.checkFeedbacksById('fader_above');
        },
      },
      pan: {
        name: 'Set Pan',
        description: 'Pan. -1 = full left, 0 = center, 1 = full right (untested — verify on a spare channel)',
        options: [channelOption('Channel (category — number)'), { type: 'number', label: 'Pan (-1 left … 0 center … 1 right)', id: 'pan', default: 0, min: -1, max: 1, step: 0.05, range: true }],
        callback: async (action) => {
          if (!writeGuard()) return;
          const { bus, i0 } = parseChannel(action.options.channel);
          this.client.setParameter({ pt: bus.pt, index: i0, param: 'enFaderPan' }, 'enPPCFaderMessage', cvFloat(action.options.pan));
        },
      },
      hpf: {
        name: 'HPF (on/off/toggle)',
        description: 'High-pass filter on/off — input channels only (untested — verify on a spare channel)',
        options: [channelOption('Input channel (1-144)'), modeOpt('Mode')],
        callback: async (action) => {
          if (!writeGuard()) return;
          const { bus, i0, vk } = parseChannel(action.options.channel);
          if (bus.id !== 'input') return this.log('warn', 'HPF applies to input channels only');
          const cur = !!this.state.hpf[vk];
          const target = action.options.mode === 'toggle' ? !cur : action.options.mode === 'on';
          this.client.setParameter({ pt: bus.pt, index: i0, param: 'enInputHighPassFltIn' }, 'enPPCSwitchMessage', cvBool(target));
          this.state.hpf[vk] = target;
        },
      },
      input_source: {
        name: 'Set Input Source (Source 1 / Source 2)',
        description: 'Input configuration source selector. 0 = Source 1, 1 = Source 2. Input channels only. Tape Return switching is not supported yet (enKey event — unverified).',
        options: [
          channelOption('Input channel (1-144)'),
          { type: 'dropdown', label: 'Source', id: 'source', default: 's1', choices: [{ id: 's1', label: 'Source 1' }, { id: 's2', label: 'Source 2' }] },
        ],
        callback: async (action) => {
          if (!writeGuard()) return;
          const { bus, i0, vk } = parseChannel(action.options.channel);
          if (bus.id !== 'input') return this.log('warn', 'Input source applies to input channels only');
          const v = action.options.source === 's2' ? 1 : 0;
          this.client.setParameter({ pt: bus.pt, index: i0, param: 'SinkBEnable' }, 'enPPCSwitchMessage', cvInt(v));
          this.state.sources[vk] = v;
          this.setVariableValues({ [`${bus.id}_source_${vk.split('_')[1]}`]: v === 1 ? 'Source 2' : 'Source 1' });
        },
      },
      insert: {
        name: 'Insert (on/off/toggle)',
        description: 'Channel insert in/out — input channels only (key confirmed by capture 2026-12-13)',
        options: [channelOption('Input channel (1-144)'), modeOpt('Mode')],
        callback: async (action) => {
          if (!writeGuard()) return;
          const { bus, i0, vk } = parseChannel(action.options.channel);
          if (bus.id !== 'input') return this.log('warn', 'Insert applies to input channels only');
          const cur = !!this.state.inserts[vk];
          const target = action.options.mode === 'toggle' ? !cur : action.options.mode === 'on';
          // 값 인코딩 주의 (2026-12-13 캡처): enInsertIn = varint 정수(0x30), enInsertReturnBEnable = 불린(0x08) — 서로 다름!
          this.client.setParameter({ pt: bus.pt, index: i0, param: 'enInsertIn' }, 'enPPCSwitchMessage', cvInt(target ? 1 : 0));
          this.state.inserts[vk] = target;
          this.setVariableValues({ [`${bus.id}_insert_${vk.split('_')[1]}`]: target ? 'ON' : 'OFF' });
        },
      },
      insert_return_b: {
        name: 'Insert Return B (on/off/toggle)',
        description: 'Insert return B enable — input channels only (key confirmed by capture 2026-12-13)',
        options: [channelOption('Input channel (1-144)'), modeOpt('Mode')],
        callback: async (action) => {
          if (!writeGuard()) return;
          const { bus, i0, vk } = parseChannel(action.options.channel);
          if (bus.id !== 'input') return this.log('warn', 'Insert return B applies to input channels only');
          const cur = !!this.state.insertB[vk];
          const target = action.options.mode === 'toggle' ? !cur : action.options.mode === 'on';
          this.client.setParameter({ pt: bus.pt, index: i0, param: 'enInsertReturnBEnable' }, 'enPPCSwitchMessage', cvBool(target));
          this.state.insertB[vk] = target;
          this.setVariableValues({ [`${bus.id}_insert_ret_b_${vk.split('_')[1]}`]: target ? 'ON' : 'OFF' });
        },
      },
      main_send: {
        name: 'Set Main Send Level (dB)',
        description: 'Channel send level to the main bus (untested — verify on a spare channel)',
        options: [channelOption('Input channel (1-144)'), dbOpt('Send level (dB)')],
        callback: async (action) => {
          if (!writeGuard()) return;
          const { bus, i0 } = parseChannel(action.options.channel);
          if (bus.id !== 'input') return this.log('warn', 'Main send applies to input channels only');
          this.client.setParameter({ pt: bus.pt, index: i0, param: 'enMainSendLevel' }, 'enPPCFaderMessage', cvFloat(action.options.level_db));
        },
      },
      custom_param: {
        name: 'Custom Parameter (advanced)',
        description: 'Send any parameter key. For testing/extension. Values: float = dB/normalized, int = boolean/int',
        options: [
          {
            type: 'dropdown', label: 'Message class', id: 'msgClass', default: 'enPPCFaderMessage', choices: [
              { id: 'enPPCFaderMessage', label: 'Fader (float value)' },
              { id: 'enPPCSwitchMessage', label: 'Switch (bool/int value)' },
              { id: 'enPPCIntegerMessage', label: 'Integer (int value)' },
              { id: 'enPPCRotaryMessage', label: 'Rotary (float value)' },
            ],
          },
          {
            type: 'dropdown', label: 'Path type', id: 'pt', default: 'enVirtualMicInputs', choices: [
              { id: 'enVirtualMicInputs', label: 'Mic Inputs (ch)' },
              { id: 'enVirtualMainOuts', label: 'Main Outs' },
              { id: 'enVirtualMasters', label: 'Masters' },
              { id: 'enVirtualSubMixes', label: 'Sub Mixes (Mix/IEM)' },
              { id: 'enVirtualMuteGroups', label: 'Mute Groups' },
              { id: 'enVirtualVCAGroups', label: 'VCA Groups' },
              { id: 'enPopGroup', label: 'Pop Groups' },
              { id: 'enVirtualInternalFX', label: 'Internal FX' },
              { id: 'enGlobals', label: 'Globals' },
            ],
          },
          { type: 'number', label: 'Path index (0-based)', id: 'index', default: 0, min: 0, max: 255 },
          { type: 'textinput', label: 'Parameter name (e.g. enFaderLevel)', id: 'param', default: 'enFaderLevel', width: 12 },
          { type: 'number', label: 'Value', id: 'value', default: 0, min: -1000, max: 1000, step: 0.1 },
        ],
        callback: async (action) => {
          if (!writeGuard()) return;
          const o = action.options;
          const valueBuf = (o.msgClass === 'enPPCSwitchMessage' || o.msgClass === 'enPPCIntegerMessage')
            ? cvBool(o.value !== 0)
            : cvFloat(o.value);
          this.client.setParameter({ pt: o.pt, index: o.index, param: o.param }, o.msgClass, valueBuf);
          this.log('info', `custom_param: ${o.pt}/${o.index} ${o.param} = ${o.value} (${o.msgClass})`);
        },
      },
    });
  }

  updateFeedbacks() {
    this.setFeedbackDefinitions({
      console_online: {
        type: 'boolean',
        name: 'Console online',
        description: 'True when the module is connected to the console',
        options: [],
        callback: () => !!(this.client && this.client.connected),
      },
      mute_state: {
        type: 'boolean',
        name: 'Mute state',
        description: 'True when the channel is muted',
        options: [channelOption('Channel (category — number)')],
        callback: (fb) => !!this.state.mutes[parseChannel(fb.options.channel).vk],
      },
      fader_above: {
        type: 'boolean',
        name: 'Fader above threshold',
        description: 'True when the fader level (dB) is at or above the threshold',
        options: [channelOption('Channel (category — number)'), { type: 'number', label: 'Threshold (dB)', id: 'threshold_db', default: 0, min: -60, max: 10, step: 0.5 }],
        callback: (fb) => (this.state.faders[parseChannel(fb.options.channel).vk] ?? -999) >= fb.options.threshold_db,
      },
      audio_above: {
        type: 'boolean',
        name: 'Audio level above threshold',
        description: 'True when the channel audio meter (0-255) is at or above the threshold. Fairlight-live pattern: meter-driven button color.',
        options: [
          channelOption('Channel (category — number)'),
          { type: 'number', label: 'Threshold (0-255)', id: 'threshold', default: 32, min: 1, max: 255, step: 8 },
        ],
        callback: (fb) => {
          const { bus, i0 } = parseChannel(fb.options.channel);
          const ch0 = this.chIndexFor(bus, i0);
          return (this.meterLevels[ch0] ?? 0) >= fb.options.threshold;
        },
      },
      console_colour: {
        type: 'boolean',
        name: 'Console channel colour',
        description: 'Applies the console channel colour as the button background (auto-syncs when the colour changes on the console).',
        options: [channelOption('Channel (category — number)'), { type: 'checkbox', label: 'Use console colour as background', id: 'as_bg', default: true }],
        callback: (fb) => {
          const vk = parseChannel(fb.options.channel).vk;
          const rgb = this.state.colors[vk];
          if (rgb === undefined) return {};
          return { bgcolor: '#' + rgb.toString(16).padStart(6, '0') };
        },
      },
      selected_on_console: {
        type: 'boolean',
        name: 'Selected on the Console (SELECT key)',
        description: 'True when this channel is the one selected on the console surface.',
        options: [channelOption('Channel (category — number)')],
        callback: (fb) => {
          const { bus, ui } = parseChannel(fb.options.channel);
          const sel = this.state.selected;
          return !!(sel && sel.bus.id === bus.id && sel.ui === ui);
        },
      },
      meter_bar: {
        type: 'advanced',
        name: 'Meter: VU Bar on the Button',
        description: 'Draws a vertical VU meter bar on the right edge of the button (calibrated: yellow from -10 dB, red from 0 dB). Input channels only.',
        options: [
          { type: 'dropdown', label: 'Input channel', id: 'channel', default: 'input:0', choices: Array.from({ length: 144 }, (_, i) => ({ id: `input:${i}`, label: `Input ${i + 1}` })), minChoicesForSearch: 3 },
          { type: 'number', label: 'Bar width (px)', id: 'barWidth', default: 8, min: 2, max: 36 },
        ],
        callback: (fb) => {
          const i0 = parseInt(String(fb.options.channel).split(':')[1], 10);
          const v = this.meterLevels[i0];
          if (v === undefined || !fb.image) return {};
          const percent = Math.round((v / 255) * 100);
          const width = Math.max(2, Math.min(36, Number(fb.options.barWidth) || 8));
          const height = Math.max(8, fb.image.height - 6);
          // 캘리브레이션 (공식 모듈): 0 dB = byte 170, 0.25 dB/스텝
          const byteToPct = (db) => (170 + db * 4) / 255 * 100;
          const yellowAt = byteToPct(-10);
          const redAt = byteToPct(0);
          const lit = Math.round((height * Math.max(0, Math.min(100, percent))) / 100);
          const key = `${width}x${height}:${lit}`;
          let buf = this._barCache.get(key);
          if (!buf) {
            buf = Buffer.alloc(width * height * 4);
            for (let y = 0; y < height; y++) {
              const fromBottom = height - y;
              let rgb = [45, 45, 45];
              if (fromBottom <= lit) rgb = fromBottom >= redAt ? [230, 30, 30] : fromBottom >= yellowAt ? [240, 200, 0] : [0, 200, 60];
              for (let x = 0; x < width; x++) {
                const i2 = (y * width + x) * 4;
                buf[i2] = rgb[0]; buf[i2 + 1] = rgb[1]; buf[i2 + 2] = rgb[2]; buf[i2 + 3] = 255;
              }
            }
            if (this._barCache.size > 2000) this._barCache.clear();
            this._barCache.set(key, buf);
          }
          return {
            imageBuffer: buf,
            imageBufferEncoding: { pixelFormat: 'RGBA' },
            imageBufferPosition: { x: fb.image.width - width - 3, y: 3, width, height },
          };
        },
      },
    });
  }

  initPresets() {
    const white = { color: 0xffffff };
    const red = { bgcolor: 0xc80000, color: 0xffffff };
    const presets = {};
    const v = (id) => `$(${this.label}:${id})`;
    const muteButton = (category, name, text, action, feedbacks) => ({
      type: 'button', category, name,
      style: { text, size: '14', color: 0xffffff, bgcolor: 0x000000 },
      steps: [{ down: [action], up: [] }],
      feedbacks,
    });
    for (const bus of BUSES) {
      if (!['input', 'mix', 'main', 'master'].includes(bus.id)) continue;
      for (let ui = 1; ui <= Math.min(bus.count, 48); ui++) {
        const fb = [{ feedbackId: 'mute_state', options: { channel: `${bus.id}:${ui - 1}` }, style: red }];
        if (bus.id === 'input') fb.push({ feedbackId: 'meter_bar', options: { channel: `input:${ui - 1}`, barWidth: 8 }, style: {} });
        presets[`mute_${bus.id}_${ui}`] = muteButton(
          `Mute: ${bus.label}`,
          `${bus.label} ${ui} mute`,
          `${v(`${bus.id}_name_${ui}`)}\n${v(`${bus.id}_fader_${ui}`)}`,
          { actionId: 'mute', options: { channel: `${bus.id}:${ui - 1}`, mode: 'toggle' } },
          fb
        );
      }
    }
    for (let ui = 1; ui <= 12; ui++) {
      presets[`mutegroup_${ui}`] = muteButton(
        'Mute Groups', `Mute group ${ui}`,
        `MG ${ui}\n${v(`mutegroup_name_${ui}`)}`,
        { actionId: 'mute', options: { channel: `mutegroup:${ui - 1}`, mode: 'toggle' } },
        [{ feedbackId: 'mute_state', options: { channel: `mutegroup:${ui - 1}` }, style: red }]
      );
    }
    presets.connection = {
      type: 'button', category: 'Status', name: 'Connection',
      style: { text: 'HD96', size: '18', color: 0xffffff, bgcolor: 0x780000 },
      steps: [{ down: [], up: [] }],
      feedbacks: [{ feedbackId: 'console_online', options: {}, style: { bgcolor: 0x008c00, color: 0xffffff } }],
    };
    // 진단: presets 내 undefined/null 탐지
    for (const [pid, pr] of Object.entries(presets)) {
      const bad = [];
      const scan = (o, path) => {
        if (o === undefined) { bad.push('undefined@' + path); return; }
        if (o === null) { bad.push('null@' + path); return; }
        if (Array.isArray(o)) o.forEach((v2, k) => scan(v2, path + '[' + k + ']'));
        else if (typeof o === 'object') for (const k of Object.keys(o)) scan(o[k], path + '.' + k);
      };
      scan(pr, pid);
      if (bad.length) this.log('warn', 'preset ' + pid + ' issues: ' + bad.join(', '));
    }
    this.setPresetDefinitions(presets);
  }

  updateVariableDefinitions() {
    const vars = {
      connected: { label: 'Connection status (ONLINE/OFFLINE/CONNECTING/IP_TAKEN)' },
      console_version: { label: 'Console firmware version' },
      automation_scene: { label: 'Current scene name (from console automation)' },
      automation_show: { label: 'Current show name' },
      automation_playlist: { label: 'Current playlist name' },
      selected_channel: { label: 'Channel currently selected on the console (SELECT key)' },
    };
    for (const bus of BUSES) {
      for (let ui = 1; ui <= bus.count; ui++) {
        vars[`${bus.id}_name_${ui}`] = { label: `${bus.label} ${ui} name (from console)` };
        vars[`${bus.id}_fader_${ui}`] = { label: `${bus.label} ${ui} fader level (dB)` };
        vars[`${bus.id}_mute_${ui}`] = { label: `${bus.label} ${ui} mute state` };
        if (['input', 'mix', 'main', 'master'].includes(bus.id)) {
          vars[`${bus.id}_meter_${ui}`] = { label: `${bus.label} ${ui} audio meter (0-255, 8-step quantized, changed values only)` };
          vars[`${bus.id}_meter_db_${ui}`] = { label: `${bus.label} ${ui} audio meter (dB, calibrated 0 dB = byte 170)` };
        }
        vars[`${bus.id}_color_${ui}`] = { label: `${bus.label} ${ui} console colour (#RRGGBB)` };
        if (bus.id === 'input') {
          vars[`${bus.id}_source_${ui}`] = { label: `${bus.label} ${ui} input source (Source 1 / Source 2)` };
          vars[`${bus.id}_insert_${ui}`] = { label: `${bus.label} ${ui} insert state (ON/OFF)` };
          vars[`${bus.id}_insert_ret_b_${ui}`] = { label: `${bus.label} ${ui} insert return B state (ON/OFF)` };
        }
      }
    }
    // legacy aliases for input channels (existing buttons keep working)
    for (let ui = 1; ui <= 144; ui++) {
      vars[`fader_${ui}`] = { label: `Input ${ui} fader level (dB) — legacy alias` };
      vars[`mute_${ui}`] = { label: `Input ${ui} mute state — legacy alias` };
      vars[`name_${ui}`] = { label: `Input ${ui} name — legacy alias` };
    }
    this.setVariableDefinitions(vars);
  }
}

// base 2.x: export the class directly — the host wraps it
module.exports = Hd96Instance;
