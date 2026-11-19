# XR Fleet Manager 재구축 인수인계 문서 (HANDBACK)

## 1. 재구축 개요
`_handoff` 명세서(01~10, `START_PROMPT.md`)를 기준으로 `quest-mdm-system` 저장소를 4단계로 재구축했습니다.

- **Stage 1 (`control-server`)**: 다중 제품 프로파일, ADB 미러링/무선 ADB 개선, 백프레셔, 단위 테스트 (`bb287bc`)
- **Stage 2 (`admin-dashboard`)**: `FrameStore` rAF 배칭, 화면 중심 `DeviceTile`, 그룹 섹션, KPI 바, 상태 칩 UI (`9b3f4f6`)
- **Stage 3 (`quest-agent`)**: `MediaProjection` 기반 전체 화면 캡처(`ScreenCapture*`), 다중 기기 텔레메트리 필드 (`119e3b8`)
- **Stage 4 (`scripts/` + `docs/`)**: 백그라운드 실행/자동 시작 스크립트, `PROJECT_MEDIA` + `run-as` 프로비저닝, 운영 매뉴얼

---

## 2. 단계별 주요 변경 파일 및 의도

### Stage 1: `control-server`
| 파일 | 변경 내용 및 의도 |
|---|---|
| `src/types/protocol.ts` | `DeviceInfo` / `DeviceSnapshot`에 `deviceType`, `manufacturer`, `model` 추가 |
| `src/devices/profiles.ts` | `DeviceProfileRegistry` 신규 작성 (`QUEST`, `XREAL_AURA`, 외부 JSON 오버라이드) |
| `src/core/DeviceRegistry.ts` | 텔레메트리 수신 시 프로파일 자동 판별 및 영속 로드 기본값(`QUEST`) 적용 |
| `src/core/CommandRouter.ts` | 프로파일 `capabilities` 게이트 및 프로파일별 `protectedPrefixes` 적용 |
| `src/adb/AdbBackupExecutor.ts` | PATH `adb` 우선 탐색, `holdMirror(ip)` 추가 |
| `src/adb/AdbMirrorManager.ts` | `scrcpy --video-codec=h264` + `ffmpeg` 파이프라인 개선(`-probesize 65536`, `-fflags nobuffer` 제거), `screencap` 폴백 |
| `src/adb/WirelessAdbManager.ts` | `startAutoWireless(4000)` 주기 연결, `service.adb.tcp.port` 확인 후 `tcpip 5555` |
| `src/adb/UsbProvisioner.ts` | `getprop` 기반 기기 종류 판별 및 `aliasPrefix` 생성 |
| `src/index.ts` | `GET /api/device-profiles`, 대시보드 512KB 백프레셔, 마지막 대시보드 종료 시 미러링 중지, `capabilities.mirror` 필터링 |
| `src/dev/fakeAgent.ts` | `--maker`, `--model`, `--type` 옵션 추가, 문서용 플레이스홀더(`192.0.2.x`, `com.example.content`) 적용 |
| `src/test/profiles.test.ts` | 프로파일 판별 및 capability/보호 접두사 테스트 4건 추가 |

### Stage 2: `admin-dashboard`
| 파일 | 변경 내용 및 의도 |
|---|---|
| `src/hooks/frameStore.ts` | rAF 기반 프레임 병합 외부 스토어(`useSyncExternalStore`)로 전체 리렌더 방지 |
| `src/hooks/useQuestSocket.ts` | `FrameStore` 연동 및 `API_URL`, `InstalledApp`, `ProvisionResult` 내보내기 |
| `src/hooks/useAdbStatus.ts` | 5초 주기 `/api/adb/status` 폴링 훅 |
| `src/lib/status.ts`, `src/lib/groups.ts` | 상태 톤(`TONE` 리터럴), 경고 판정, 기기 종류별 그룹핑 |
| `src/components/*` | `KpiBar`, `StatusChip`, `FrameView`, `DeviceTile`, `GroupSection` 신규; `DeviceCard`, `BulkControlBar`, `MirrorModal`, `WirelessAdbPanel`, `ResultsPanel` 개편 (`EyeFrameView.tsx` 제거) |
| `src/App.tsx` | 화면 중심/상세 카드 보기 전환, 필터/5초 버킷 정렬, `localStorage` try/catch 영속화 |

### Stage 3: `quest-agent`
| 파일 | 변경 내용 및 의도 |
|---|---|
| `app/build.gradle.kts` | `versionCode = 2`, `versionName = "1.1.0"` |
| `app/src/main/AndroidManifest.xml` | `FOREGROUND_SERVICE_MEDIA_PROJECTION`, `ScreenCaptureActivity`, `ScreenCaptureService` 선언 |
| `app/src/main/java/com/questmdm/agent/config/AgentConfig.kt` | `deviceType` 설정 추가 |
| `app/src/main/java/com/questmdm/agent/MainActivity.kt` | `--es deviceType` 인자 수신 |
| `app/src/main/java/com/questmdm/agent/protocol/Protocol.kt` | `telemetry()`에 `manufacturer`, `model`, `deviceType` 포함 |
| `app/src/main/java/com/questmdm/agent/capture/*` | `MediaProjection` + `VirtualDisplay`(DPI 320) + `ImageReader`(rowStride 보정, JPEG Base64) 캡처 |
| `app/src/main/java/com/questmdm/agent/service/AgentForegroundService.kt` | 640×360@10fps 기본 미러링, 2.4초 SDK 폴백 + 6초 재시도(`mirrorGen`), 1MB 송신 큐 게이트 |

### Stage 4: `scripts/` & 문서
- `scripts/start-mdm.ps1`: `-Background` 무창 실행 + `logs/` 저장, 포트 `8080` 점유 확인
- `scripts/add-quest.ps1`: `PROJECT_MEDIA` appop 부여, `run-as` `shared_prefs` 직접 기록, `QUICKBOOT_POWERON` 브로드캐스트
- `scripts/install-autostart.ps1`, `install-autostart.bat`, `uninstall-autostart.ps1`: Windows 작업 스케줄러 자동 시작 등록/해제
- `scripts/pack-release.ps1`, `.gitignore`, `MANUAL.md`, `DEVIATIONS.md`

---

## 3. 검증 결과 및 미검증 항목
### PC 환경 검증 완료
- `control-server`: `npx tsc --noEmit` (오류 0), `npm test` (15/15 통과: `router.test.ts` 11건 + `profiles.test.ts` 4건)
- `admin-dashboard`: `npx tsc --noEmit` (오류 0), `npm run build` 성공
- `quest-agent`: Unity 6 번들 Gradle 9.1.0 + JDK 17 `assembleDebug` 빌드 성공 (`BUILD SUCCESSFUL`)
- 로컬 E2E (`control-server` + `fakeAgent` + `admin-dashboard`): Stage 4 최종 검증에서 확인

### 실기 미검증 (하드웨어 필요)
- Meta Quest 3 실기에서의 `ScreenCapture`(`MediaProjection` + `PROJECT_MEDIA` appop) 실제 화면 캡처 및 대시보드 수신
- `XREAL Aura` 실기 프로파일(`match`, `protectedPrefixes`, `capabilities`) 및 동작 검증
- `scrcpy` + `ffmpeg` H.264 파이프라인 실기 무선 ADB 스트리밍 및 `add-quest.ps1` 실기 프로비저닝
