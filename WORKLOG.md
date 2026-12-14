# HD96 Companion 모듈 작업 로그

## 현재 상태 (2026-12-06)
**배포 완료, 동작 중.** `/opt/companion-module-dev/companion-module-midas-hd96/`
- dev 소스: `<dev>/companion-module-midas-hd96/` (여기서 수정 후 cp로 배포)
- Companion에 "Midas: HD96-24 (Dev)"로 표시, instance id `hd96`
- 연결·피드백·변수 동작 확인, 쓰기는 안전잠금(기본 OFF)
- 아직 실전 쓰기 테스트(페이더/뮤트 전송) 미완료 — 방송 없는 시간대에 쓰기 허용 ON 후 테스트 필요

## 검증된 프로토콜 (핵심 요약)
- TCP 9990, ZMTP 변형: greeting `ff 0000000000000000 7f`(10B) → NULL `03 00 "NULL"+48×0`(54B) → READY `04 <len> 05 "READY" <props>`
- props: `keylen(1B) key valuelen(u32BE) value` — IP-Address, Socket-Type=DEALER, Identity=MS_...
- 데이터 프레임 `[00][len][Event]` — **헤더 필수**. PING `04 07 04 PING 00 c8` → PONG
- 구독: Event.field3 = ParameterRequest{subscribe(0a020801), identifier(1a..: 22 len + key-string)}, 키당 프레임 1개
- 값: **enFaderLevel은 dB 단위 float** (tag 0x25 fixed32 LE, 범위 약 -60~+10dB), switch = tag 0x30 varint
- 콘솔 push: ParameterEvent = `12 L 12 L2 0a K <key> <value> <categories>`
- 상세: `~/dev/hd96-probe/hd96.proto`, `hd96-param-map.md`, `hd96-direct.py`(pyzmq), `hd96-node/zmtp.js`

## 모듈 기능 (현재)
- 액션: fader(dB, -60~+10, step 0.5), mute(on/off/toggle) — 채널 1~80 표기(내부 0기반 +1 변환)
- 피드백: mute_state, fader_above(임계값 dB)
- 변수: connected, console_version, fader_1..80(dB), fader_N_pct, mute_1..80
- 설정: host/localIp/identity/enableWrites(기본 OFF=안전잠금)

## 남은 TODO
1. 실전 쓰기 테스트 (mute/fader/pan/hpf/main_send/custom_param — 2026-12-06 추가 구현, untested 표시)
2. **채널 확장 완료(2026-12-06 밤): 총 315채널 확인 → 입력 144개로 CH_UI_MAX 확장 배포 완료** (hd96-channel-counts.md 참조: 0~143 입력, 144~239 Mix/IEM 96, 240~263+264~266 Matrix 27, 267~290/291~314 미확정 그룹 24+24, mutegrp 12)
3. 콘솔 온라인 시: Mix/Matrix/그룹A/B 채널 이름 확인(5:30 스캔 잡) → 버스 액션 추가, 미확정 파라미터 라이브 캡처 검증
4. 미터/레벨 수신 (requestMeterIndex/parse 구현됨 — 콘솔 온라인 시 검증) → 레벨 피드백
5. bitfocus upstream 제출 (HELP.md 작성 완료, repository URL placeholder 교체 필요)

## 온라인 상태 기능 (2026-12-07 추가)
- 변수 `connected`: ONLINE / OFFLINE / CONNECTING / **IP_TAKEN** (IP 점유 감지)
- 피드백 `console_online`: 연결 상태 버튼 스타일링용
- 설정 필드 **Console MAC (optional)**: 채우면 ARP로 IP 점유 검증(불일치 시 IP_TAKEN 표시), 비우면 핸드셰이크 자체가 신원 검증 역할(콘솔이 아니면 READY 실패) — 둘 다 안전
- 검증: 잘못된 기기(74:83:c2:...)가 .217 점유 중인 상태에서 접속 시도 → 핸드셰이크 실패로 OFFLINE 판정 확인 예정

## 미터 조사 체크포인트 (2026-12-13, 2차 — 스트림 수신 성공!)
- **5555 소켓 타입 = PUB**: 핸드셰이크 후 콘솔 READY의 Socket-Type이 **PUB**. 클라이언트는 **SUB 소켓**(pyzmq zmq.SUB + SUBSCRIBE b'')으로 접속해야 스트림 수신됨 — DEALER로는 아무것도 못 받음(이전 실패 원인).
- 수신 확인: 10초에 167프레임. **166 × FULL(40148B 고정) + 1 × HDQM(244B)**.
  - FULL = "FULL" + u32LE(3183) + 레벨 데이터 40140B. 레벨은 **u8 스테레오 페어**(예: 7f7f, 5858, 7272 — L/R 동일값 반복), 0xa0/0x40 바이트가 각 ~1020개.
  - HDQM = 244B 메타 프레임 (구조 미해독 — 채널↔슬롯 매핑 정보일 가능성).
- 샘플 저장: ~/dev/hd96-probe/hd96-meter-frame-sample.bin(40148B FULL), hd96-hdqm-sample.bin(244B), /tmp/hd96-meter-frames.pkl(167프레임 전체).
- **다음 세션 작업**: ① HDQM 해독(슬롯↔채널 매핑) ② FULL 프레임의 3183개 값이 무엇인지 확정(오디오 재생 중 값 변화 추적으로 매핑) ③ zmtp.js에 SUB 미터 클라이언트 추가 ④ 레벨 피드백/변수 구현.
- 5555 handshake 불안정(간헐적 timeout) — 재시도하면 됨. MS가 점유 중이어도 SUB으로 동시 수신 가능 확인(SUB이라 여러 클라 OK로 추정).
- **미터 스트림 위치 확정**: TCP **5555** (제어 9990과 별도 연결, MS가 상시 유지). 초당 ~40KB, 7240B 프레임 반복 + "FULL$" 마커. 핸드셰이크는 9990과 동일.
- **하지만 스트림 활성화 조건 미해결**: 우리 클라이언트(동일 handshake)로는 0바이트 수신. MS는 5555로 아무것도 전송하지 않고 순수 수신만 함 → 콘솔이 클라이언트를 구별하는 무언가가 있음. 정기 재접속 시 한 번은 handshake timeout (5555는 불안정).
- MeterIndexRequest(meterType 0~30 sweep, 여러 pt) → 전부 meter_index=-1 (미할당). 5555 소켓으로 직접 전송도 무응답.
- **다음 단계 힌트**: 7240B ≈ 315채널 × 23B — 프레임이 채널 슬롯 배열일 가능성 높음. MS 재접속 시 5555의 첫 바이트부터 양방향 캡처 + 프레임 정렬 분석 필요. Audio 흐르는 상태에서 값 변화 추적으로 슬롯 매핑.
- MeterIndexEvent는 정상 수신 가능: Event.field7, 내용 = {Key{pt string}, field2, meter_index(field4, -1=미할당)}.
- probe 코드: ~/dev/hd96-probe/hd96-meter-probe.js (5555 handshake 재사용 가능)

## 미터 조사 체크포인트 (2026-12-13, 3차 — 슬롯 매핑 실험)
- **body[32353] = 전역 플래그 확정**: In 82 뮤트 토글 실험(722프레임)에서 토글 패턴과 완벽 일치하는 유일한 바이트. 0=모든 입력 해제, 255=입력 중 뮤트된 채널 존재. In82 자체 슬롯은 불변(오디오 없는 채널은 미터 값 고정).
- **결론: FULL 프레임에서 변하는 바이트 = 오디오가 흐르는 채널의 실시간 레벨** (body 3~36, 43~54, 69~78 등). 무음 채널은 고정값이라 정적 분석으로 매핑 불가.
- **매핑 확정 방법(다음 방송 중)**: 오디오 흐르는 상태에서 특정 채널 신호 유무 변화 추적 — 여러 프레임 diff + 상관 분석. 예: 채널별 프레임 시퀀스에서 값 변화 타이밍 비교. 방송 중 자동 캡처 스크립트로 진행 가능(사전 협의).
- SUB 미터 클라이언트 검증 완료: pyzmq zmq.SUB + SUBSCRIBE b'' 로 5555 접속 → FULL(40148B)/HDQM(244B) 프레임 수신. Node 구현 시 lib에 SUB 클라 추가 필요(현재 Hd96Client는 DEALER만).

## 변경 이력
- 2026-12-14 (3): **프리셋 구현 완료** — structured preset API(base 2.2.2): setPresetDefinitions(structure, presets) 2-인자. 280프리셋: 전 스트립 타입 뮤트 버튼(이름+페이더 표시, 뮤트 피드백, input은 VU 바), 뮤트그룹 12, 연결상태. 검증: @companion-module/host의 sanitisePresetDefinitions를 로컬로 직접 실행해 280프리셋/6섹션 통과 확인 후 배포. meter_bar에 affectedProperties 추가(host 경고 제거). 이로써 공식 모듈 대비 미구현은 없음 — 역으로 우리만의 기능(색상동기화/Source/Insert/Pop/미터diff) 존재.
- 2026-12-14 (2): **공식 모듈 병합 강화 v0.2.0** — bitfocus/companion-module-midas-hd96(v1.0.0) 분석 후 좋은 기능 이식: ①씬/쇼/플레이리스트 이름 변수(automation_scene/show/playlist — CurrentSceneName/CurrentShowName/CurrentPlaylistName, UUID 매핑 불필요!) ②SELECT 채널 추적(selectedChannel/0;channelTouch → selected_channel 변수 + selected_on_console 피드백, pathType 1=input/2=mix/3=master/4=main/11=vca) ③미터 dB 보정(0dB=byte 170, 0.25dB/스텝 → *_meter_db 변수) ④VU 바 advanced feedback(meter_bar, imageBuffer+캐시, 노랑-10dB/빨강0dB) ⑤상대 페이더 액션(fader_adjust, 인코더용, 바닥에서 -60 시작) ⑥미터 on/off config(enableMeters) ⑦parseConsoleValue 확장(field2=UUID, field7=wrapped string, field8=채널경로{pathType,index}, BigInt 부호처리) ⑧버전 0.2.0. **프리셋은 base 2.2.2의 structured preset API(2-인자+section 스키마) 필요 — 미구현(호출부 주석)**. lib pbWalk이 varint를 BigInt로 디코딩하므로 parseConsoleValue의 fn6은 부호있는 값 반환. 구독 1660/1660.
- 2026-12-14: **Source 1/2 동작 확인 (사용자 실측)** — 채널에 Source 1과 Source 2 **양쪽이 패치돼 있어야** 스위칭이 된다(패치 안 된 채널은 쓰기 무시됨). Insert는 MS를 병행 사용 중이라 사용자 재테스트 대기. 디버깅 교훈: 쓰기가 "무시"될 때는 (1) 값 인코딩(정수/불린) (2) 전제조건(패치 상태) (3) 구독자 없으면 push 안 됨 — 세 가지를 순서대로 의심할 것.
- 2026-12-13 (9): **Input Source / Insert 기능 추가** — 콘솔 UI 분석(맥 앱 PatchingViews.xml): Source1_btn=SetInteger option 0, Source2_btn=option 1, 모델명 SinkBEnable → **키 = `msg:enPPCSwitchMessage;pt:X/N;param:SinkBEnable;`(en 접두사 없음 — 라이브 구독 푸시 확인)**, 값 0=Source1/1=Source2. Tape Return = `msg:enKey;pt:X/N;param:TapeReturn;` 이벤트(쓰기 형식 미확인 — 미지원). Insert 2종 키 캡처 확정: `enInsertIn`, `enInsertReturnBEnable`(PPCSwitch, 값 0/1). 구현: 액션 3종(input_source/insert/insert_return_b), 변수 `input_source_N`/`input_insert_N`/`input_insert_ret_b_N`, 입력채널 144채널 구독 추가(총 1656키). **교훈: 파라미터명에 en 접두사가 없는 예외 존재(SinkBEnable, TapeReturn) — 이름 규칙에 집착하지 말고 UI 모델명을 먼저 볼 것.**
- 2026-12-13 (8): **펌웨어(hd96_2.4.1) 분석** — tar=Debian apt repo(108 deb, armhf). 핵심 패키지: mkt-squig(콘솔 앱+REST), mkt-event-proxy(ZMTP 브로커 — 9990/5555 소유 추정, IPC forwarder+TCP publisher), mkt-meterbridge. **libsquiglib.so에 파라미터 사전 전체 존재**: en* 이름 6,589개 → hd96-param-names-full.txt, msg: 키 템플릿 247개 → hd96-msg-keys-full.txt. enPPCMeterMessage/param:enMeter = 콘솔 UI 자체가 쓰는 채널별 미터 파라미터(9990 구독 가능 — 초기값만 push되는 이유 미확인, 오디오 흐를 때 재검증 가치). Mac 앱 ColourPalette.xml로 LightBlue(0x00C8FF)/Violet(0x9696FF) 교정 완료.
- 2026-12-13 (7): **채널 색상 기능 구현** — 사용자 제공 자료 2건 분석: ①Heritage-D Excel 임포트 템플릿 = 16색 팔레트(Turquoise~Black) + 채널 구조 확인(Input144/Aux96/Matrix24/Master3 = 모듈 BUSES와 일치) ②쇼 파일(.show = gzip XML) = 콘솔 직렬화 포맷 전체(사전 1,966 파라미터 + 값 저장 구조 `<IntValue>v<Parameter msg param pt>`) → **enChannelColour = RGB888 int32(하위 24비트)** 확정(RGB565 가설 폐기). 구현: 전 버스 색 구독(pop 제외 — 파라미터 없음), `${bus}_color_N` 변수(#RRGGBB), `console_colour` 피드백(콘솔 색→버튼 배경 자동 동기화), lib pbWalk varint를 BigInt 64비트 부호있는 디코딩으로 수정(음수 색값 정확 처리). 구독 1224/1224.
- 2026-12-13 (6): **미터 부하 최적화(Wing/Fairlight 패턴 이식)** — ①변수 갱신 diff-only: 8스텝 양자화 후 변경분만 setVariableValues(무음 채널 전송 안 함, 기존은 매 500ms마다 ~270개 전송) ②`audio_above` 피드백 추가(Fairlight 패턴: 미터 임계값 ≥ → 버튼 색, audio_above만 선택 체크) ③`meter_rate_ms` config 추가(100-5000ms, 재접속 후 적용). 모듈 CPU 16.5%→2.5%. 참고: Wing=변경분 배치 디바운스(기본 100ms), Fairlight=선택 미터 구독+푸시 주기 콘솔 지정(50ms)+dB 텍스트 변수+임계값 피드백, 두 모듈 모두 원시 미터 변수 미제공.
- 2026-12-13 (5): **MeterClient 전면 재작성(청크 큐)** — 패킷마다 전체 버퍼 concat하던 구조(680KB/s 스트림에서 GC 부하, "시간 지날수록 버벅"의 한 원인)를 청크 큐+프레임 경계만 concat으로 교체. _consume의 n 변이 버그(rxLen 미감소→OOB) 수정. 미터 재시도 10s→60s(콘솔 5555 SYN 큐 포화 방지), identity를 CP_hd96_<ip>로 변경. **교훈: 콘솔 5555는 동시 세션이 극도로 제한적 — 반쯤 열린 핸드셰이크(TCP 연결 후 greeting만 받고 끊은 세션)가 콘솔 핸드셰이크 핸들러를 웨지시키고 수 분간 복구 불가. 접속 시도 최소화 필수.**
- 2026-12-13 (4): **미터/파라미터 병행 문제 발견·부분 해결** — 미터 스트림(5555) 활성 직후 파라미터 구독 확인률 급락(921→43) 확인 → 해결: 파라미터 동기화(921/921) 완료 후 미터 시작하는 순서로 변경. 침묵 재구독 로직 개선: push를 한 번이라도 받은 후 120s 침묵 시에만 재구독(조용한 콘솔 오판 제거). **미터 활성 상태에서 fader 변경 push가 살아있는지 실사용 검증 필요(사용자 페이더 터치 테스트)**.
- 2026-12-13 (3): **미터 스트림 연결 성공 + 모듈 통합 배포** — 5555 SUB 클라이언트(Hd96MeterClient)를 lib/zmtp.js에 추가, main.js에서 자동 접속(9990 연결 시 시작, 끊기면 10s 재시도), FULL 프레임 → 채널별 레벨(블록 0바이트) 파싱 → `input_meter_1~144`, `mix_meter_1~96`, `main_meter_1~24`, `master_meter_1~3` 변수(2Hz 갱신). 5555 SUB 핸드셰이크 검증 완료: greeting u64=0 + NULL 03 00 + READY(Socket-Type=SUB + Identity만 — **IP-Address 속성 넣으면 세션 무시됨!**) + 구독 프레임 [00][01][0x01]. 함정: 콘솔 greeting은 11B(10B+0x03)이고 poll 종료 타이밍 버그로 READY 감지 누락되던 것 수정.
- 2026-12-13 (2): **전 버스 지원 완료** — Input 144 / Mix(IEM) 96 / MainOut-Matrix 24 / Master 3 / MuteGroup 12 / VCA 24 / PopGroup 24. 변수 `input_name_1`… `mix_fader_96`, `vca_mute_24` 등 전부 추가(기존 fader_N/mute_N/name_N은 input 호환용 alias로 유지). 액션(fader/mute/pan/피드백)에 Bus 드롭다운 추가. **중요 발견: 구독 프레임은 쓰로틀링 필요(8ms/frame) — 대량 발송 시 콘솔이 응답 안 함.** 버스별 파라미터 상이: mutegrp=enMuteGroupMute(fader 없음), vca=enVCAFaderLevel/enVCAMute, popgroup=fader/mute 없음(이름만). MuteGroups/VCA/Pop은 SharedParameter Name은 동일.
- 2026-12-13: **채널 이름 수신 검증 완료** — 이름 키는 `msg:SharedParameter;pt:enVirtualMicInputs/N;param:Name;` (PPC 4종이 아니라 SharedParameter 클래스, param='Name' — 'en' 접두사 없음!). 실콘솔로 name 수신 확인(실제 채널 이름 수신). name_1~144 변수 실시간 채워짐. 온라인 상태 기능도 추가(connected 변수 ONLINE/OFFLINE/CONNECTING/IP_TAKEN, console_online 피드백, Console MAC 옵션 필드).
- 2026-12-13 시스템: 12/7~12/13 기간 서버가 꺼져 있었음(부팅 기록 없음, 4:30 자동재부팅·5:30 스캔 잡 미실행). 12/13 09:01 부팅, 현재 정상. 콘솔 온라인 확인(버전 2.4.2).
- 2026-12-06 (4차): 채널 이름 변수 추가 — `name_1`~`name_144` (콘솔 cfg/name 파라미터(enName) 구독, 정의상 msg class=enPPCIntegerMessage 가정 — 콘솔 온라인 시 값 수신 검증 필요, 문자열은 ConsoleValue.string_v(field3)로 수신 예상)
- 2026-12-06 (3차): 콘솔 오프 전 전체 트리 스캔(5.9MB) → 315채널 구조 확정, 입력 144개로 확장 배포
- 2026-12-06 (2차): 영어 라벨화, 채널 1-based 표기, fader를 dB 스케일로 수정(step 0.5), pan/HPF/main_send/custom_param 액션 추가, MeterIndex 요청/파싱 구현, HELP.md 작성

## 재개 방법
- 이 스킬(companion-module-dev) + mixing-station-api 스킬의 HD96 섹션 참조
- **사용자 사전 승인(2026-12-06)**: 내일 아침(12/7) 작업은 사용자가 수면 중이라 컨펌 불가 — **방송에 영향만 없으면(콘솔 쓰기 금지, 연결/코드/재시작 OK) 사용자 동의 없이 진행 가능**. 콘솔 파라미터 쓰기는 여전히 금지.
- 코드: 위 경로. 로그: `sudo journalctl -u companion | grep -i hd96`
- 쓰기 테스트 시 반드시 사용자 컨펌 (방송사고 방지)
