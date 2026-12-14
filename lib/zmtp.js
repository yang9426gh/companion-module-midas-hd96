// HD96 ZeroMQ 변형 전송 계층 — 2026-12-06 리버스엔지니어링 + 실전 검증
// 상세 프로토콜: ../hd96.proto 및 ../hd96-param-map.md 참조
// 9990: DEALER(제어/구독) / 5555: SUB(미터 스트림)
// 2026-12-13: MeterClient 청크 큐 방식으로 재작성 (대형 Buffer.concat 누적으로 인한
//   GC 부하/이벤트루프 지연 제거 — "시간 지날수록 버벅" 원인 중 하나)
'use strict';
const net = require('net');

const GREETING_TX = Buffer.from('ff00000000000000007f', 'hex');
const NULL_CMD_TX = Buffer.concat([
  Buffer.from([0x03, 0x00]),
  Buffer.from('NULL', 'latin1'),
  Buffer.alloc(48, 0),
]);
const PING_CMD = Buffer.from('04070450494e4700c8', 'hex');
// 5555(SUB)용: NULL 두 번째 바이트가 01, greeting u64=1 — 9990(DEALER) 포맷과 다름! (2026-12-13 캡처 검증)
const NULL_CMD_SUB_TX = Buffer.concat([Buffer.from([0x03, 0x01]), Buffer.from('NULL', 'latin1'), Buffer.alloc(48, 0)]);
const GREETING_SUB_TX = Buffer.from('ff00000000000000017f', 'hex');

function prop(key, value) {
  const k = Buffer.from(key, 'latin1');
  const v = Buffer.from(value, 'latin1');
  return Buffer.concat([Buffer.from([k.length]), k, Buffer.from([0, 0, 0, v.length]), v]);
}

function readyCmd(socketType, identity, ipAddress) {
  const parts = [prop('Socket-Type', socketType), prop('Identity', identity)];
  if (ipAddress) parts.push(prop('IP-Address', ipAddress));
  const body = Buffer.concat([Buffer.from([0x05]), Buffer.from('READY', 'latin1'), ...parts]);
  return Buffer.concat([Buffer.from([0x04, body.length]), body]);
}

// ---------- protobuf ----------
function varint(n) {
  const out = [];
  while (true) {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    out.push(n ? b | 0x80 : b);
    if (!n) break;
  }
  return Buffer.from(out);
}
function lenTag(tag, buf) { return Buffer.concat([varint((tag << 3) | 2), varint(buf.length), buf]); }

const cvFloat = f => { const b = Buffer.alloc(4); b.writeFloatLE(f); return Buffer.concat([Buffer.from([0x25]), b]); };
const cvInt = i => Buffer.concat([Buffer.from([0x30]), varint(i)]);
const cvBool = b => cvInt(b ? 1 : 0);

// Parameter{key=1, value=2} → ParameterEvent{parameters=2} → Event{parameter_event=2}
function parameterEventMsg(key, valueBuf) {
  const param = Buffer.concat([lenTag(1, Buffer.from(key, 'latin1')), lenTag(2, valueBuf)]);
  const pe = lenTag(2, param);
  return lenTag(2, pe);
}
// Event{parameter_request=3}
function subscribeMsg(key) {
  // ParameterRequest{subscribe=1:{notify=1:true}, identifier=3:{field4=len+key}}
  const ks = Buffer.from(key, 'latin1');
  const identifier = Buffer.concat([Buffer.from([0x22, ks.length]), ks]);
  const sub = Buffer.from([0x0a, 0x02, 0x08, 0x01]); // Subscribe{notify=true}
  const pr = Buffer.concat([sub, lenTag(3, identifier)]);
  return lenTag(3, pr);
}
const versionRequestMsg = () => lenTag(5, Buffer.alloc(0));

// ---------- protobuf 파서 (최소) ----------
function pbWalk(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const t = buf[i++];
    const fn = t >> 3, wt = t & 7;
    if (wt === 0) {
      // BigInt로 64비트 정확 디코딩 (음수 varint — enChannelColour 등 int32 음수값 보존)
      let vv = 0n, shift = 0n;
      while (true) { const x = buf[i++]; vv += BigInt(x & 0x7f) << shift; shift += 7n; if (!(x & 0x80)) break; }
      if (vv >= (1n << 63n)) vv -= (1n << 64n);
      out.push({ fn, wt, v: Number(vv) });
    } else if (wt === 2) {
      let l = 0, mul = 1, pos = i;
      while (true) { const x = buf[pos++]; l += (x & 0x7f) * mul; mul *= 128; if (!(x & 0x80)) break; }
      i = pos;
      out.push({ fn, wt, v: buf.slice(i, i + l) });
      i += l;
    } else if (wt === 5) {
      out.push({ fn, wt, v: buf.slice(i, i + 4) });
      i += 4;
    } else if (wt === 1) {
      out.push({ fn, wt, v: buf.slice(i, i + 8) });
      i += 8;
    } else { break; }
  }
  return out;
}

function parseConsoleValue(buf) {
  for (const { fn, wt, v } of pbWalk(buf)) {
    if (fn === 4 && v.length === 4) return v.readFloatLE(0);
    if (fn === 6) return v; // varint (already signed 64-bit decoded)
    if (fn === 1) return v === 1;
    if (fn === 3) return v.toString('utf8');
    if (fn === 2) return v.toString('utf8'); // ids — e.g. the current scene's UUID
    if (fn === 7 && v.length) { const inner = pbWalk(v).find(y => y.wt === 2); return inner ? inner.v.toString('latin1') : ''; }
    if (fn === 8 && v.length) {
      // 채널 경로 — 예: SELECT된 채널 { 1: pathType, 2: 0-based index } (공식 모듈 검증)
      const p = pbWalk(v);
      const num = (f) => { const y = p.find(z => z.fn === f && z.wt === 0); return y ? y.v : 0; };
      return { pathType: num(1), index: num(2) };
    }
  }
  return null;
}

// Event 파싱 → {parameters: [{key, value}], version?}
function parseEvent(buf) {
  const res = { parameters: [], version: null };
  for (const { fn, v } of pbWalk(buf)) {
    if (fn === 2) { // ParameterEvent
      for (const p of pbWalk(v)) {
        if (p.fn === 2) { // Parameter
          let key = null, value = null, categories = [];
          for (const f of pbWalk(p.v)) {
            if (f.fn === 1) key = f.v.toString('utf8');
            else if (f.fn === 2 && f.v.length) value = parseConsoleValue(f.v);
            else if (f.fn === 3) categories.push(f.v.toString('utf8'));
          }
          if (key) res.parameters.push({ key, value, categories });
        }
      }
    } else if (fn === 4) {
      for (const f of pbWalk(v)) if (f.fn === 1) res.version = f.v.toString('utf8');
    }
  }
  return res;
}

// ---------- 9990 제어 클라이언트 (DEALER) ----------
class Hd96Client extends require('events').EventEmitter {
  constructor({ host, identity, ipAddress, log }) {
    super();
    this.host = host;
    this.port = 9990;
    this.identity = identity || 'MS_' + ipAddress;
    this.ipAddress = ipAddress;
    this.log = log || (() => {});
    this.sock = null;
    this.rx = Buffer.alloc(0);
    this.pingTimer = null;
    this.connected = false;
    this.wantClose = false;
  }

  async connect() {
    this.wantClose = false;
    await new Promise((res, rej) => {
      this.sock = net.connect(this.port, this.host);
      this.sock.setNoDelay(true);
      this.sock.once('connect', res);
      this.sock.once('error', rej);
    });
    this.sock.on('data', d => this._onData(d));
    this.sock.on('close', () => { this.connected = false; this.emit('disconnected'); });
    this.sock.on('error', e => this.emit('error', e));

    this.sock.write(GREETING_TX);
    const g = await this._readExact(10);
    if (g[0] !== 0xff) throw new Error('bad greeting');
    this.sock.write(NULL_CMD_TX);
    this.sock.write(readyCmd('DEALER', this.identity, this.ipAddress));
    // peer NULL + READY 소비
    await this._waitReady();
    this.connected = true;

    this.pingTimer = setInterval(() => {
      if (this.connected) this.sock.write(PING_CMD);
    }, 10000);

    this.sock.on('data', d => this._dispatchFrames(d));
    this.emit('connected');
  }

  _waitReady() {
    return new Promise((res, rej) => {
      const deadline = Date.now() + 8000;
      const iv = setInterval(() => {
        const idx = this.rx.indexOf(Buffer.from('READY'));
        if (idx >= 3 && this.rx[idx - 3] === 0x04) {
          const start = idx - 3;
          const total = 2 + this.rx[start + 1];
          if (this.rx.length >= start + total) {
            clearInterval(iv);
            this.rx = this.rx.slice(start + total);
            res();
          }
        } else if (Date.now() > deadline) {
          clearInterval(iv);
          rej(new Error('READY not found'));
        }
      }, 30);
    });
  }

  _readExact(n) {
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('timeout')), 8000);
      const iv = setInterval(() => {
        if (this.rx.length >= n) {
          clearTimeout(t); clearInterval(iv);
          const out = this.rx.slice(0, n);
          this.rx = this.rx.slice(n);
          res(out);
        }
      }, 20);
    });
  }

  _onData(d) { this.rx = Buffer.concat([this.rx, d]); }

  _dispatchFrames(d) {
    this.rx = Buffer.concat([this.rx, d]);
    while (this.rx.length >= 2) {
      const flags = this.rx[0];
      if (flags === 0x04) {
        const sz = this.rx[1];
        if (this.rx.length < 2 + sz) break;
        const name = this.rx.slice(2, 2 + sz).toString('latin1').replace(/\x00.*/, '');
        if (name === 'PING') this.sock.write(Buffer.from('040504504f4e4700', 'hex')); // PONG
        this.rx = this.rx.slice(2 + sz);
        continue;
      }
      let sz, hdr;
      if (flags & 0x02) {
        if (this.rx.length < 10) break;
        sz = Number(this.rx.readBigUInt64BE(1)); hdr = 10;
      } else {
        sz = this.rx[1]; hdr = 2;
      }
      if (this.rx.length < hdr + sz) break;
      const body = this.rx.slice(hdr, hdr + sz);
      this.rx = this.rx.slice(hdr + sz);
      if (flags === 0 && body.length && body[0] > 1) {
        try {
          const ev = parseEvent(body);
          if (ev.parameters.length) this.emit('parameters', ev.parameters);
          if (ev.version) this.emit('version', ev.version);
        } catch (e) { this.log('debug', 'parse error: ' + e.message); }
      }
    }
  }

  subscribe(key) {
    const msg = subscribeMsg(key);
    this.sock.write(Buffer.concat([Buffer.from([0x00]), varint(msg.length), msg]));
  }

  setParameter(key, msgClass, valueBuf) {
    const fullKey = `msg:${msgClass};pt:${key.pt}/${key.index};param:${key.param};`;
    const msg = parameterEventMsg(fullKey, valueBuf);
    this.sock.write(Buffer.concat([Buffer.from([0x00]), varint(msg.length), msg]));
  }

  requestVersion() { this.sock.write(Buffer.concat([Buffer.from([0x00]), varint(versionRequestMsg().length), versionRequestMsg()])); }

  close() {
    this.wantClose = true;
    this.connected = false;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.sock) this.sock.destroy();
  }
}

// ---------- 5555 미터 스트림 클라이언트 (SUB) ----------
// 콘솔 5555는 PUB: 클라이언트는 SUB로 접속 (2026-12-13 검증)
// 핸드셰이크: greeting(u64=1, 10B) → NULL(03 01 "NULL"+48×0, 54B) → READY(Socket-Type=SUB + Identity 만 —
//   IP-Address 속성 넣으면 콘솔이 무시) → 구독 프레임 [00][01][0x01]
// 스트림: FULL(40148B, 채널당 129B 블록, 블록 N = ch.N, 레벨=블록 첫 바이트) + HDQM(244B)
class Hd96MeterClient extends require('events').EventEmitter {
  constructor({ host, identity, ipAddress, log }) {
    super();
    this.host = host;
    this.identity = identity || 'MS_' + ipAddress;
    this.ipAddress = ipAddress;
    this.log = log || (() => {});
    this.sock = null;
    this.chunks = [];       // 수신 청크 큐 (패킷마다 대형 concat 하지 않음)
    this.rxLen = 0;
    this.connected = false;
    this.wantClose = false;
  }

  connect() {
    this.wantClose = false;
    return new Promise((resolve, reject) => {
      const sock = net.connect(5555, this.host);
      sock.setNoDelay(true);
      this.sock = sock;
      let settled = false;
      const fail = err => { if (!settled) { settled = true; reject(err); } };
      sock.on('error', e => { fail(e); if (this.connected) { this.connected = false; this.emit('disconnected'); } });
      sock.on('close', () => { if (this.connected) { this.connected = false; this.emit('disconnected'); } else fail(new Error('socket closed during handshake')); });
      sock.on('data', d => {
        this.chunks.push(d);
        this.rxLen += d.length;
        if (this.connected) this._dispatch();
      });
      sock.on('connect', () => {
        sock.write(GREETING_SUB_TX);
        const deadline = Date.now() + 15000;
        let armed = false;
        const poll = setInterval(() => {
          if (this.wantClose) { clearInterval(poll); reject(new Error('closed')); return; }
          if (!armed) {
            // 1단계: 콘솔 greeting(10B) 수신 → NULL/READY/SUBSCRIBE 발사
            if (this.rxLen >= 10 && this._byteAt(0) === 0xff) {
              armed = true;
              this._consume(10);
              sock.write(NULL_CMD_SUB_TX); // 03 01 "NULL"+48×00 (54B)
              const body = Buffer.concat([Buffer.from([0x05]), Buffer.from('READY', 'latin1'),
                prop('Socket-Type', 'SUB'), prop('Identity', this.identity)]);
              sock.write(Buffer.concat([Buffer.from([0x04, body.length]), body]));
              sock.write(Buffer.from([0x00, 0x01, 0x01])); // 전체 토픽 구독
              this.log('debug', 'meter: NULL/READY/SUBSCRIBE sent');
            }
            return;
          }
          // 2단계: 콘솔 NULL + READY 프레임 소비
          const readyEnd = this._findReadyEnd();
          if (readyEnd >= 0) {
            clearInterval(poll);
            settled = true;
            this._consume(readyEnd);
            this.connected = true;
            this._dispatch(); // 이미 도착한 스트림 처리
            resolve();
          }
          if (Date.now() > deadline) { clearInterval(poll); reject(new Error('meter handshake timeout')); }
        }, 30);
      });
    });
  }

  _byteAt(off) {
    let i = 0;
    for (const c of this.chunks) {
      if (i + c.length > off) return c[off - i];
      i += c.length;
    }
    return -1;
  }
  // 콘솔 READY 프레임 끝 오프셋 (READY 발견 시). 스트림이 아직 짧으면 -1
  _findReadyEnd() {
    const all = Buffer.concat(this.chunks);
    const idx = all.indexOf(Buffer.from('READY'));
    if (idx >= 3 && all[idx - 3] === 0x04) {
      const start = idx - 3;
      const total = 2 + all[start + 1];
      if (all.length >= start + total) return start + total;
    }
    return -1;
  }
  _consume(nBytes) {
    let remaining = nBytes;
    while (remaining > 0 && this.chunks.length) {
      const c = this.chunks[0];
      if (c.length > remaining) { this.chunks[0] = c.slice(remaining); remaining = 0; }
      else { remaining -= c.length; this.chunks.shift(); }
    }
    this.rxLen = Math.max(0, this.rxLen - nBytes);
  }

  _dispatch() {
    // 프레임 경계 파싱 — 청크 큐 기반, 프레임 크기 알 때만 concat (60ms @ 680KB/s 스트림에서도 저부하)
    while (this.rxLen >= 2) {
      const flags = this._byteAt(0);
      let sz, hdr;
      if (flags & 0x02) {
        if (this.rxLen < 9) break;
        // 5555 스트림 프레임 = flags 1B + u64BE 8B = 9바이트 헤더 (pcap 검증: FULL 프레임 stride 40157 = 9+40148)
        sz = Number(Buffer.concat(this.chunks).readBigUInt64BE(1)); hdr = 9;
      } else {
        sz = this._byteAt(1); hdr = 2;
      }
      if (sz > 1024 * 1024) { this.log('warn', 'meter frame size abnormal: ' + sz); this.chunks = []; this.rxLen = 0; return; }
      if (this.rxLen < hdr + sz) break;
      const body = Buffer.concat(this.chunks).slice(hdr, hdr + sz);
      this._consume(hdr + sz);
      const head = body.slice(0, 4).toString('latin1');
      if (head === 'FULL') this.emit('meter_frame', body);
      else if (head === 'HDQM') this.emit('hdqm', body);
    }
  }

  // FULL 프레임에서 채널 레벨 추출: 블록 N = ch.N, 블록 시작 = 4 + N*129 (frame 기준)
  // 레벨 = 블록 첫 바이트 (u8, 오디오 있을 때 변동 검증됨)
  parseLevels(frame) {
    const out = {};
    const body = frame.slice(4);
    const blocks = Math.floor(body.length / 129);
    for (let ch = 0; ch < blocks; ch++) out[ch] = body[ch * 129];
    return out;
  }

  close() {
    this.wantClose = true;
    this.connected = false;
    if (this.sock) this.sock.destroy();
  }
}

module.exports = { Hd96Client, Hd96MeterClient, cvFloat, cvInt, cvBool, parameterEventMsg };
