# Meta Quest 원격 관제 시스템 v1.0 — 아키텍처 & 프로토콜 명세

> 대상 규모: 로컬 Wi-Fi 망의 Meta Quest 20~50대
> 핵심 원칙: **Agent 중심 제어 + 무선 ADB 비상 백업(Fallback)**

---

## 1. 시스템 구성

```text
┌──────────────────────┐   HTTP :3000 / WS   ┌──────────────────────────────────────────┐
│  admin-dashboard      │ ◀────────────────▶ │  control-server (Node.js/TS)              │
│  React + Tailwind     │                     │                                            │
└──────────────────────┘                     │  DeviceRegistry   serial ↔ ip ↔ 상태       │
                                              │  CommandRouter    Agent 우선 → 3s → ADB    │
                                              │  AdbBackupExecutor (adbkit, on-demand)    │
                                              └──────┬───────────────────────┬────────────┘
                                         WS :8080    │ (상시)               │ ADB TCP :5555 (비상시에만)
                                    TELEMETRY / ACK ▲ │ COMMAND              │ connect → shell → disconnect
                                                     │ ▼                      ▼
                              ┌──────────────────────────────────────────────────────────┐
                              │ Meta Quest (Horizon OS)                                   │
                              │                                                           │
                              │  quest-agent (com.questmdm.agent)                         │
                              │   ├ AgentForegroundService  WS 클라이언트, WakeLock, 3s TM │
                              │   ├ SoftKioskManager        UsageStats 1s 폴링, 이탈 복귀  │
                              │   ├ LocalSdkServer          127.0.0.1:29000                │
                              │   └ BootReceiver            부팅 시 자동 기동              │
                              │            ▲ 줄 단위 JSON (HELLO/PING ↔ PONG/LOAD_SCENE/QUIT)│
                              │            ▼                                              │
                              │  Unity 콘텐츠 앱 + QuestMdmClient.cs                      │
                              └──────────────────────────────────────────────────────────┘
```

| 컴포넌트 | 역할 | 경로 |
|---|---|---|
| Quest Agent | 상주 서비스. Telemetry, 명령 수행, Soft Kiosk, Unity IPC | `quest-agent/` |
| Control Server | 기기 레지스트리, 명령 라우팅, ADB 폴백 | `control-server/` |
| Admin Dashboard | 일괄 제어 바 + 기기 카드 그리드 | `admin-dashboard/` |
| Unity SDK | 콘텐츠 앱 ↔ Agent 루프백 연동 | `unity-sdk/` |

### 1.1 제어 경로 결정 원칙

| 상황 | 경로 |
|---|---|
| 평상시 모니터링, 앱 실행, Kiosk | **Agent (WebSocket)** |
| Agent ACK 3초 미수신 (TIMEOUT) | **ADB 폴백** |
| Agent 가 `FAILED` / `UNSUPPORTED` 응답 | **ADB 폴백** (명령별 매트릭스 참조) |
| 외부 앱 강제 종료, 재부팅 | **ADB** (Agent 권한 밖) |

ADB 는 **상시 연결하지 않는다**. 폴백 시에만 `adb connect <ip>:5555 → shell → disconnect` (50대 상시 연결 시 adb 서버 부하/불안정 회피).

---

## 2. 통신 프로토콜 (Strict)

- 전송: WebSocket Text Frame, `ws://<server>:8080`
- 인코딩: 1 frame = 1 JSON object, UTF-8
- `timestamp`: **Unix epoch 초** (ms 아님)
- 정의 파일 (반드시 동시 수정):
  - Server: [`control-server/src/types/protocol.ts`](../control-server/src/types/protocol.ts)
  - Agent: [`quest-agent/.../protocol/Protocol.kt`](../quest-agent/app/src/main/java/com/questmdm/agent/protocol/Protocol.kt)

### 2.1 TELEMETRY (Agent → Server, 3초 주기)

연결 직후 1회 + 3초 주기 + 상태 변화(포그라운드 변경, SDK 연결 변경, 명령 처리 직후) 시 즉시 송신.
서버는 **첫 TELEMETRY 수신을 기기 등록**으로 간주한다 (별도 HELLO 없음).

```json
{
  "type": "TELEMETRY",
  "timestamp": 1794783720,
  "device": {
    "serial": "1WMHH812345678",
    "ip": "192.168.0.101",
    "alias": "Quest-01",
    "battery": 84,
    "isCharging": false,
    "temperature": 35.2,
    "wifiRssi": -52
  },
  "appState": {
    "foregroundPackage": "com.hdhyundai.vrtraining",
    "kioskLocked": true,
    "sdkConnected": true
  }
}
```

| 필드 | 타입 | 규칙 |
|---|---|---|
| `device.serial` | string | ADB 시리얼(`adb get-serialno`). **프로비저닝으로 주입** (5절). 미주입 시 `AID-<ANDROID_ID>` |
| `device.ip` | string | 활성 네트워크 IPv4. 없으면 `"0.0.0.0"` |
| `device.alias` | string | 프로비저닝 값. 미지정 시 `Quest-<serial 끝 4자리>` |
| `device.battery` | int | 0~100. 측정 불가 `-1` |
| `device.isCharging` | bool | 충전 중 또는 완충 상태로 전원 연결 |
| `device.temperature` | number | 배터리 온도 °C (소수점 1자리) |
| `device.wifiRssi` | int | dBm. 측정 불가 `-127` |
| `appState.foregroundPackage` | string | UsageStats 기준 최상단 패키지. 판정 불가 `""` |
| `appState.kioskLocked` | bool | Kiosk 활성 여부 |
| `appState.sdkConnected` | bool | Unity SDK 루프백 연결 + 6초 내 Ping 수신 |

**오프라인 판정:** 마지막 TELEMETRY 후 10초(3회 누락) 경과 → `OFFLINE`.

### 2.2 COMMAND (Server → Agent)

```json
{
  "type": "COMMAND",
  "commandId": "8f14e45f-ceea-4b6b-9f2e-6a1c0e4d2b11",
  "target": "ALL",
  "action": "LAUNCH_APP",
  "params": {
    "packageName": "com.hdhyundai.vrtraining",
    "enableKiosk": true,
    "sceneIndex": 1
  }
}
```

| 필드 | 규칙 |
|---|---|
| `commandId` | UUID v4. ACK 매칭 키 |
| `target` | `"ALL"` \| `"<serial>"` \| `["<serial>", ...]`. Agent 는 자신이 대상이 아니면 **무시(ACK 없음)** |
| `action` | `LAUNCH_APP` \| `STOP_APP` \| `SET_KIOSK` \| `WAKE_UP` \| `REBOOT_DEVICE` |
| `params` | 객체 필수(빈 객체 허용). 아래 액션별 정의 |

> 서버는 `"ALL"` 명령도 기기별로 **개별 commandId** 를 부여해 각 소켓에 전송하는 것을 권장한다 (기기별 ACK/폴백 추적이 단순해짐).

### 2.3 COMMAND_ACK (Agent → Server) — v1.0 확장

CommandRouter 의 폴백 판정을 위해 추가한 메시지. 원 명세의 2종 메시지에 대한 **유일한 확장**이다.

```json
{
  "type": "COMMAND_ACK",
  "commandId": "8f14e45f-ceea-4b6b-9f2e-6a1c0e4d2b11",
  "serial": "1WMHH812345678",
  "action": "LAUNCH_APP",
  "status": "SUCCESS",
  "message": "launched com.hdhyundai.vrtraining",
  "timestamp": 1794783722
}
```

| status | 의미 | 서버 처리 |
|---|---|---|
| `SUCCESS` | Agent 처리 완료 | 종료 |
| `FAILED` | 시도했으나 실패 (예: 백그라운드 실행 차단) | 매트릭스상 ADB 가능하면 폴백 |
| `UNSUPPORTED` | Agent 권한 밖 (force-stop, reboot) | 즉시 ADB 폴백 |
| *(3초 무응답)* | TIMEOUT | ADB 폴백 |

---

## 3. 명령별 실행 매트릭스

| action | Agent 동작 | Agent 응답 | ADB 폴백 shell |
|---|---|---|---|
| `LAUNCH_APP` | Launch Intent(LAUNCHER → `com.oculus.intent.category.VR` 순) + `FLAG_ACTIVITY_NEW_TASK`. 1.8초 후 실제 Resumed 확인 | `SUCCESS` / `FAILED` | `monkey -p <pkg> -c android.intent.category.LAUNCHER 1` |
| `STOP_APP` | ① Kiosk 타깃이면 Kiosk 해제 ② SDK 연결 앱이면 `QUIT` 전송 | SDK 앱 `SUCCESS`, 그 외 `UNSUPPORTED` | `am force-stop <pkg>` |
| `SET_KIOSK` | Kiosk 상태 영속 저장 + 즉시 강제 | `SUCCESS` / `FAILED` | 없음 (Agent 전용) |
| `WAKE_UP` | `SCREEN_BRIGHT_WAKE_LOCK \| ACQUIRE_CAUSES_WAKEUP` 5초 | `SUCCESS` (best-effort) | `input keyevent KEYCODE_WAKEUP` |
| `REBOOT_DEVICE` | 불가 (시스템 권한) | `UNSUPPORTED` | `reboot` |

### 3.1 파라미터 상세

**LAUNCH_APP**
- `packageName` (필수)
- `enableKiosk` (선택): `true` → 실행 + Kiosk 고정 / `false` → Kiosk 해제 / **생략 + Kiosk 활성 중** → Kiosk 타깃을 새 앱으로 전환 (구 타깃으로 튕겨 돌아가는 것 방지)
- `sceneIndex` (선택): SDK 연결 중이면 즉시 `LOAD_SCENE`, 아니면 해당 앱이 `HELLO` 보낼 때 전달

**STOP_APP**
- `packageName` (선택): 생략 시 Kiosk 타깃 → 현재 포그라운드
- ⚠️ Kiosk 타깃을 ADB 로 force-stop 하면 Agent 가 즉시 재실행한다. **Agent 가 STOP_APP 수신 시 Kiosk 를 먼저 해제**하므로, 서버는 반드시 Agent 에 먼저 보낸 뒤 폴백할 것. (Agent 가 TIMEOUT 인 경우 Kiosk 도 동작 불능일 가능성이 높아 문제없음)

**SET_KIOSK**
- `enableKiosk` (필수)
- `packageName` (활성화 시 선택): 생략 시 이전 Kiosk 타깃 → 현재 포그라운드

---

## 4. Quest Agent 내부 동작

### 4.1 상주 (AgentForegroundService)
- Foreground Service (`foregroundServiceType="specialUse"`, `START_STICKY`)
- `PARTIAL_WAKE_LOCK` + `WifiLock(WIFI_MODE_FULL_HIGH_PERF)` 를 서비스 수명 동안 보유
- WebSocket: OkHttp, `pingInterval=10s`, 끊기면 지수 백오프 `1s → 2 → 4 → 8 → 16 → 30s(상한)` + 0~500ms jitter
- `ConnectivityManager` 기본 네트워크 콜백: Wi-Fi 복귀 즉시 재연결 (슬립 해제 후 빠른 복구)
- 단일 워커 스레드(HandlerThread)에서 WS 이벤트/명령/Kiosk/Telemetry 직렬 처리 → 락 불필요

### 4.2 Soft Kiosk (SoftKioskManager)
- `UsageStatsManager.queryEvents()` 를 **1초 주기 증분 조회**하여 **현재 RESUMED 상태인 Activity 집합**을 유지
  (`RESUMED` → 추가, `PAUSED`/`STOPPED`/`DESTROYED` → 제거). 최상단 = 집합 내 가장 최근 RESUMED 항목.
  - Horizon OS 는 **다중 Resumed** (vrshell 시스템 패널 다수 + 몰입형 앱이 동시에 RESUMED). 패널이 RESUMED→PAUSED 돼도
    아래 앱에 재-RESUMED 이벤트가 오지 않으므로 '마지막 RESUMED 패키지' 단일 추적은 오탐을 낸다 (실기 확인).
- 이탈 판정 (Kiosk 활성 && `PowerManager.isInteractive`):
  - 최상단이 타깃도 예외 목록도 아님 (예외: 자기 자신, `com.android.systemui`, `com.android.permissioncontroller`, `com.oculus.guardian`)
  - 최상단이 전환 화면 `com.oculus.os.voidactivity` 로 5초 이상 유지
  - RESUMED 항목이 전혀 없는 상태가 1.5초 이상 유지
- 복귀: `FLAG_ACTIVITY_NEW_TASK | FLAG_ACTIVITY_RESET_TASK_IF_NEEDED` 로 `startActivity` → **실측 약 1초 내 복귀** (7절)
- 루프 방지: 재실행 최소 간격 1.5초, 30초 내 8회 초과 시 15초 쿨다운
- 슬립(헤드셋 벗음, 화면 OFF) 중에는 강제하지 않음
- Kiosk 상태는 SharedPreferences 영속 → 재부팅 후에도 유지
- 백그라운드 Activity 시작은 `SYSTEM_ALERT_WINDOW` appop 이 있어야 허용됨 (Android 10+ BAL 제한)

### 4.3 Local SDK IPC (LocalSdkServer ↔ QuestMdmClient.cs)
- `127.0.0.1:29000` TCP, **줄 단위(`\n`) JSON**, 동시 1클라이언트 (새 연결 시 기존 연결 종료)
- 6초 무수신 → 연결 종료, `sdkConnected=false`

| 방향 | 메시지 |
|---|---|
| Unity → Agent | `{"type":"HELLO","packageName":"com.x.y","sdkVersion":"1.0"}` (연결 직후 1회) |
| Unity → Agent | `{"type":"PING","timestamp":1794783720}` (2초 주기) |
| Agent → Unity | `{"type":"PONG","timestamp":1794783720}` |
| Agent → Unity | `{"type":"LOAD_SCENE","sceneIndex":1}` |
| Agent → Unity | `{"type":"QUIT"}` → `Application.Quit()` |

Unity 앱은 `INTERNET` 권한이 있어야 루프백 소켓 사용 가능.

---

## 5. 프로비저닝 (기기당 1회, USB ADB)

```bash
PKG=com.questmdm.agent
adb install -r -g quest-agent/app/build/outputs/apk/debug/app-debug.apk
adb shell appops set $PKG GET_USAGE_STATS allow
adb shell appops set $PKG SYSTEM_ALERT_WINDOW allow
adb shell appops set $PKG RUN_ANY_IN_BACKGROUND allow
adb shell dumpsys deviceidle whitelist +$PKG
adb shell am start -n $PKG/.MainActivity \
    --es serverUrl ws://<SERVER_IP>:8080 --es alias Quest-01 --es serial $(adb get-serialno)
adb tcpip 5555
```

- `serial` 은 일반 앱이 Android 10+ 에서 직접 읽을 수 없으므로 ADB 로 주입한다 → 서버의 serial ↔ ADB 매핑 근거.
- 최초 `am start` 가 앱을 *stopped state* 에서 해제해야 이후 `BOOT_COMPLETED` 수신이 가능하다.
- 비상 Kiosk 해제: `adb shell am start -n $PKG/.MainActivity --ez kioskOff true`

---

## 6. 알려진 제약 / PoC 검증 항목

| 항목 | 내용 | 검증 방법 |
|---|---|---|
| 슬립 중 Wi-Fi | Horizon OS 가 슬립 시 Wi-Fi 를 끌 수 있음. WifiLock 유지 여부는 펌웨어 의존 | 헤드셋 벗고 5분+ 후 서버에서 TELEMETRY 지속 수신 확인 |
| 무선 ADB 지속성 | `adb tcpip 5555` 는 **재부팅 시 초기화**. 재부팅 후 ADB 폴백은 USB 재설정 필요 | Phase 2 에서 Wireless Debugging/운영 절차 확정 |
| 시스템 오버레이 | HOME(`vrshell`) 이동은 감지·복귀 확인. 컨트롤러 Meta 버튼 퀵 메뉴(패널만 띄우는 경우)는 미검증 | 실착용 상태에서 메뉴 버튼 → 홈 이동 시 복귀 여부 |
| 앱 실행 전환 화면 | 몰입형 앱 실행 시 `com.oculus.os.voidactivity` 가 먼저 RESUMED, 앱은 최대 ~3초 후 RESUMED | 전환 화면 5초 유예 + LAUNCH_APP 은 마감 시 전환 중이면 SUCCESS(launching) |
| 다중 사용자 | Quest 는 다중 사용자. 다른 사용자(예: User 10)에만 설치된 앱은 Agent(User 0) 에서 '미설치' | `dumpsys package <pkg> \| grep "User "` 로 설치 사용자 확인 |
| WAKE_UP | 근접 센서 '미착용' 상태면 디스플레이가 다시 꺼질 수 있음 | ADB `KEYCODE_WAKEUP` 병행 |
| 로컬 SDK 포트 | Horizon OS SELinux 가 9000 번을 `webserver_port_t` 로 지정해 일반 앱 bind 차단 (`avc: denied { name_bind }`) → **29000** 사용 (에페메럴 범위 32768~ 미만) | 실기 확인 완료 (Quest 3, Android 14) |
| STOP_APP | 비 SDK 앱은 Agent 가 종료 불가 → ADB `am force-stop` 필수 | — |

---

## 7. Phase 1 실기 PoC 결과 (2026-11-16)

- 기기: **Meta Quest 3** (`eureka`), Horizon OS / Android 14 (API 34), build `UP1A.231005.007.A1`
- 빌드: Unity 6000.5.5f1 번들 툴체인 (Gradle 9.1.0 + AGP 9.0.0, OpenJDK 17, Android SDK platform 34 / build-tools 36)
- 연결: Quest Wi-Fi 미연결 상태여서 **`adb reverse tcp:8080 tcp:8080` (USB)** 로 PoC 서버에 접속하여 검증

| # | 시나리오 | 결과 |
|---|---|---|
| 1 | 설치 + appops 부여 + 프로비저닝 → WS 접속, 3초 TELEMETRY | ✅ serial/alias/battery/charging/temperature 정상. Wi-Fi 미연결 → `ip=0.0.0.0`, `wifiRssi=-127` (설계대로) |
| 2 | WakeLock / WifiLock / 배터리 최적화 예외 | ✅ 모두 held / whitelist |
| 3 | APK 재설치 → `MY_PACKAGE_REPLACED` → 서비스 자동 재기동 | ✅ |
| 4 | Local SDK (Unity 대역 클라이언트: HELLO → PING) | ✅ PONG 수신, `sdkConnected=true` → 연결 종료 후 6초 타임아웃으로 `false` |
| 5 | `LAUNCH_APP` + `enableKiosk=true` | ✅ ACK `SUCCESS` (308ms) |
| 6 | Kiosk 활성 상태로 재설치 | ✅ 오탐 재실행 없음 |
| 7 | Kiosk 중 HOME 키 | ✅ **약 1.0초** 내 타깃 복귀 |
| 8 | Kiosk 중 타깃 `am force-stop` (크래시 모사) | ✅ **약 1초** 내 재실행 |
| 9 | `STOP_APP` (비 SDK 앱) → ADB force-stop | ✅ Kiosk 해제 + `UNSUPPORTED`, 이후 force-stop 시 재실행 없음 |
| 10 | `WAKE_UP` / `REBOOT_DEVICE` | ✅ `SUCCESS` / `UNSUPPORTED` (실제 재부팅은 미실행) |
| 11 | 다른 serial 대상 명령 | ✅ 무시 (ACK 없음) |
| 12 | 서버 중단 → 재기동 | ✅ 백오프 1→2→4→8→16s 후 자동 재연결 |

**PoC 중 발견·수정한 사항**
1. 포트 9000 SELinux 차단 → 29000 으로 변경 (6절)
2. 몰입형 앱 전환 화면(`voidactivity`)으로 LAUNCH_APP 오탐 FAILED → 폴링 검증 + 전환 화면 유예
3. 다중 Resumed 환경에서 Kiosk 오탐 재실행 → Resumed 집합 기반 판정으로 변경

**슬립 중 Wi-Fi 유지 검증 (2026-11-17, Wi-Fi 핫스팟 `HS` WPA2 · USB 분리)**
- 사전 조건: 근접 센서 자동화 ON(`am broadcast -a com.oculus.vrpowermanager.automation_enable`) + `screen_off_timeout` 단축. 기존 "계속 켜놓기" 설정(24h)에서는 `mWakefulness=Awake` 로 슬립에 들어가지 않아 테스트가 무효였음.
- 결과: `mWakefulness=Asleep` 상태, 충전 해제 후 약 7분간 TELEMETRY 지속 수신(`lastSeen` 0~1초, OFFLINE 전환 0회). WifiLock 유지 확인. (`foregroundPackage` 는 슬립 중 `""`)
- Wi-Fi 접속 이슈: WPA3(SAE) 핫스팟은 `ASSOC-REJECT`, 5GHz 핫스팟은 4-way handshake 직후 AP 가 끊음 → **WPA2 + 2.4GHz** 에서 안정. 운영은 공유기 권장.
- 서버 포트: 8080 이 다른 프로그램에 점유된 PC 에서는 `WS_PORT=8090` 으로 실행하고 Agent `serverUrl` 도 맞춘다.

**무선 ADB 폴백 검증 (2026-11-17)**: `adb tcpip 5555` 후 USB 분리, Agent `force-stop` 상태에서 서버가 3초 대기 없이(소켓 종료 = OFFLINE) ADB 로 `WAKE_UP`(99ms) / `LAUNCH_APP`(591ms, 실제 최상단 확인) / `STOP_APP`(102ms, 홈 복귀 확인) 성공. `SET_KIOSK` 는 설계대로 `agent-only action failed`. (소켓은 살아 있는데 무응답인 TIMEOUT 경로는 단위 테스트로만 검증)

**재부팅 검증 (2026-11-17)**: 수동 재부팅 후 uptime 48초 시점에 Agent 프로세스가 자동 기동되어 서버에 ONLINE 등록(`BOOT_COMPLETED` 확인). 재부팅 후 `adb tcpip` 는 초기화되어 `:5555` 연결 거부 → **재부팅 후에는 USB 로 `adb tcpip 5555` 재실행 필요** (운영 대안은 Phase 2 에서 결정).
- 수정 완료: `REBOOT_DEVICE` 가 ADB 연결 끊김으로 `ADB timeout` → `success:false` 를 보고하던 문제. `AdbExecutor.run(..., { expectDisconnect: true })` 로 **연결·명령 전송 후** 응답 없음/끊김은 성공 처리(응답 대기 3초), 연결 자체 실패는 기존대로 실패. 단위 테스트 10/10 통과. 실기 재검증(2026-11-17, USB 분리·무선 ADB): `success:true` 3초 응답 → 텔레메트리 단절 → 약 28초 후 Agent 자동 재접속, `:5555` 거부(tcpip 초기화) 확인.

**ADB 결과 메시지 정리 (2026-11-17)**: `monkey` 디버그 출력을 `launched <pkg> (monkey)` 한 줄로 요약. `No activities found`/`monkey aborted` 는 `LAUNCH_APP` **실패**로 판정(이전엔 출력이 있으면 성공 처리). 실기 확인: 정상 패키지 `ADB ok: launched com.oculus.browser (monkey)`(339ms), 없는 패키지 `success:false, no launchable activity`(233ms). 단위 테스트 11/11.

**Meta 버튼(퀵 메뉴/유니버설 메뉴) Kiosk 검증 (2026-11-17, 실착용)**: 타깃 `com.oculus.samples.firsthand`, Kiosk ON. Meta 버튼 → `vrshell` 최상단 → `KIOSK VIOLATION` 판정 → `startActivity` 로 약 1초 내 복귀(21.52 → 22.54). 라이브러리 패널 진입도 동일하게 매번 복귀. 사용자 체감은 "메뉴가 2초쯤 뒤 꺼짐". 재실행 횟수는 버스트 제한(30초 8회) 미만. **결론: 퀵 메뉴로의 이탈도 차단됨(설계 의도).** 단, Kiosk 중에는 헤드셋 안에서 Wi-Fi/볼륨 등 시스템 메뉴 사용 불가 → 해제는 대시보드 `SET_KIOSK(false)` 또는 USB `--ez kioskOff true`.

**잠금 화면 제약 (2026-11-17 확인)**: 헤드셋이 잠금 화면(`isKeyguardShowing=true`)이면 `adb shell am start`(Agent `MainActivity` 포함)가 반영되지 않고 앱이 기동되지 않는다(`am start -W` 는 대기, 프로세스 없음). `AgentForegroundService` 는 비공개라 `am start-foreground-service` 도 거부됨. 잠금 해제 후 동일 명령으로 즉시 기동. → 잠긴 기기에서는 ADB 폴백의 `LAUNCH_APP` 도 실패할 수 있음. 운영 시 기기 잠금(PIN) 해제/자동 잠금 비활성 필요.

**무선 ADB 영속화 시도 (2026-11-17, Quest 3 / Android 14) — 불가 확인**
- `settings put global adb_wifi_enabled 1` (Wireless Debugging) → 값이 즉시 `0` 으로 되돌아가고 TLS 포트(`service.adb.tls.port`) 미생성. Horizon OS 에서 지원/허용되지 않음.
- `setprop persist.adb.tcp.port 5555` (shell 권한) → `Failed to set property` 거부. 영속 설정 불가.
- 결론: 무선 ADB 폴백은 **재부팅마다 USB 로 `adb tcpip 5555` 재실행** 해야 살아난다. 재부팅 직후엔 Agent 자동 기동(검증됨)이 주 경로이므로, ADB 폴백은 "기기가 켜져 있고 Agent 만 죽은" 상황용으로 한정해 운영한다. 재부팅 대량 처리 후 폴백이 필요하면 USB 허브/도킹으로 일괄 `tcpip` 재설정 절차를 매뉴얼화.

*(참고: 컨트롤러 Meta 버튼 퀵 메뉴 Kiosk 복귀 및 Unity SDK 런타임 실행 모두 실기 검증 완료)*

---

## 8. Phase 2 — Control Server (구현·검증 완료)

`control-server/` (Node.js 22 / TypeScript, `ws` + `express` + `@devicefarmer/adbkit`)

| 파일 | 역할 |
|---|---|
| `src/index.ts` | WS `:8080` (Agent = 그 외 경로, 대시보드 = `/dashboard`), HTTP `:3000`, 10초 ping/pong 으로 반개방 소켓 정리 |
| `src/core/DeviceRegistry.ts` | serial ↔ ip ↔ 소켓 매핑. 첫 TELEMETRY = 등록. 소켓 종료 즉시 / 10초 무수신 시 OFFLINE. **오프라인이어도 기록 유지**(마지막 IP 로 ADB 폴백) |
| `src/core/CommandRouter.ts` | 기기별 개별 commandId. `EXECUTION_MATRIX` 에 따라 Agent → (TIMEOUT 3s / FAILED / UNSUPPORTED / 소켓 없음) → ADB 폴백 |
| `src/adb/AdbBackupExecutor.ts` | `adb connect <ip>:5555 → shell → disconnect` 명령당 1회. 기기별 직렬화, 동시 5세션 제한, 10초 타임아웃 |
| `src/dev/fakeAgent.ts` | 가상 Quest N대 시뮬레이터 (`--silent=3` → 3번 기기 무응답) |
| `src/test/router.test.ts` | 라우터 단위 테스트 10건 (Agent 성공/타임아웃 폴백/UNSUPPORTED/SET_KIOSK 폴백 불가/REBOOT ADB 직행/오프라인/IP 없음/ADB 실패/늦은 ACK) |

**HTTP API**
- `GET /api/health`, `GET /api/devices`
- `POST /api/commands` `{ "target": "ALL"|"<serial>"|["<serial>",...], "action": "...", "params": {...} }`
  → 모든 대상 처리 완료 후 `{ results: DeviceCommandResult[] }` (기기별 `route: AGENT|ADB|NONE`, `agentOutcome`, `durationMs`, `message`)
- 잘못된 본문 400, 대상 없음 404

**안전 규칙**
- `STOP_APP` 패키지 생략 시 포그라운드 앱으로 보완하되 `com.android.*`, `com.oculus.*`, `com.meta.*`, Agent 자신은 ADB 로 종료하지 않는다.
- `REBOOT_DEVICE` 는 Agent 를 거치지 않고 ADB 직행 (Agent 는 어차피 UNSUPPORTED).
- ADB 로 `LAUNCH_APP` 시 Kiosk/씬 옵션은 적용되지 않으며 결과 메시지에 명시.
- 서버 PC 에 `adb` 서버(`adb start-server`, :5037)가 필요하다.

실행: `cd control-server && npm i && npm run dev` · 테스트: `npm test` · 시뮬레이터: `npm run fake-agents -- 8 --silent=3`

**검증 (2026-11-16)**: tsc 통과, 단위 테스트 10/10, 서버 + 가상 6대 + **실제 Quest 1대(USB reverse)** 동시 접속,
`SET_KIOSK ALL` → 정상 기기 즉시 SUCCESS / 무응답 기기 3.0초 TIMEOUT 후 "agent-only action failed",
`LAUNCH_APP` 무응답 기기 → 3초 후 ADB 폴백 시도(가상 IP 라 10초 타임아웃 실패, 사유 메시지에 Agent/ADB 양쪽 기록).
⚠️ 실제 무선 ADB 성공 경로(`adb tcpip 5555` + Wi-Fi)는 **미검증** — Wi-Fi 연결 후 확인 필요.

---

## 9. Phase 3 — Admin Dashboard / Unity SDK

### 9.1 Admin Dashboard (`admin-dashboard/`, React 18 + Vite 6 + Tailwind 4)
- 프로토콜 타입은 `control-server/src/types/protocol.ts` 를 `@protocol` 별칭으로 **직접 import** (복제 없음)
- `hooks/useQuestSocket.ts`: WS `/dashboard` 로 SNAPSHOT + DEVICE_UPDATE 실시간 반영, 1→5s 백오프 재연결, `POST /api/commands` 로 명령 전송
- `App.tsx`: 상단 통계(전체/온라인/오프라인/Kiosk/주의) + 일괄 제어 바 + 기기 카드 그리드
  - 카드 선택 시 선택 기기만, 선택이 없으면 `ALL` 대상. 재부팅은 확인 대화상자(대수 표시)
  - 카드: 배터리(<20% 경고)·충전·온도(41/45°C 경고)·Wi-Fi 4칸·포그라운드 앱·Kiosk/SDK/"Agent 끊김 · ADB 폴백" 배지
  - 명령 결과 패널: 기기별 경로(AGENT/ADB/NONE)·Agent 결과·소요시간·실패 사유, 실패 항목 우선 표시
- 실행: `cd admin-dashboard && npm i && npm run dev` (기본 `ws://<접속 호스트>:8080`, `VITE_SERVER_HOST` / `VITE_WS_PORT` 로 변경)
- **검증 (2026-11-17)**: `tsc --noEmit` 통과, `http://localhost:5173` ↔ `control-server`(`WS_PORT=8090`) ↔ Quest 3 실기(`Quest-01`) E2E 확인 — `관제 서버 연결됨`, `com.questmdm.sdktest`(씬 `1`) `LAUNCH_APP` 후 카드 포그라운드·`SDK` 배지·결과 패널(`AGENT`, 0.3s) 실시간 갱신, `STOP_APP` 후 SDK `QUIT` 종료(0.0s) 및 콘솔/네트워크 오류 0건.

### 9.2 Unity SDK (`unity-sdk/QuestMdmClient.cs`)
- Android 빌드에서 자동 기동(`RuntimeInitializeOnLoadMethod`). 127.0.0.1:**29000**, HELLO → 2초 PING → PONG(6초 무수신 시 재연결)
- `LOAD_SCENE` → `SceneManager.LoadScene` (또는 `SceneHandler` 훅), `QUIT` → `Application.Quit()` (`QuitHandler` 로 취소/저장 가능)
- 소켓 I/O 는 백그라운드 스레드, Unity API 는 `Update()` 에서만 호출
- 요구: Player Settings ▸ **Internet Access = Require**
- **검증 (2026-11-17, Quest 3 실기 `com.questmdm.sdktest`)**:
  - 수정: 백그라운드 스레드(`RunSession`)에서 `Application.identifier` 호출 시 `UnityException` 으로 소켓이 즉시 닫히던 문제 → `Awake()` 에서 `_packageName` 캐시로 해결.
  - 확인: ① `LAUNCH_APP` → `HELLO` / `PING` / `PONG` 및 서버 `sdkConnected=true` ② 실행 중 `LAUNCH_APP(sceneIndex: 1)` → `LOAD_SCENE 1` (`Scene0` → `Scene1` 전환) ③ 콜드 스타트 `LAUNCH_APP(sceneIndex: 1)` → `HELLO` 직후 보류된 `LOAD_SCENE 1` 즉시 전달·전환 ④ `STOP_APP` → Agent `QUIT` 전달(3ms) 및 앱 정상 종료(`sdkConnected=false`).
