# XR Fleet 원격 관제 시스템 운영 매뉴얼

## 1. 시스템 구성 및 요구사항
- **관제 PC**: Windows 10/11, Node.js 20+ (LTS)
- **네트워크**: 관제 PC와 XR 헤드셋이 **동일 Wi-Fi / 로컬망**에 연결되어야 합니다.
  - 포트: Agent WebSocket `8080`, 관제 HTTP API `3000`, 대시보드 웹 `5173`
  - 관제 PC의 사설 IP가 바뀌면 헤드셋 재등록이 필요하므로 공유기에서 **고정 IP(DHCP 예약)** 권장
  - 인터넷이 없는 폐쇄망에서도 동작합니다. 헤드셋에서 "인터넷 연결 없음" 알림 시 **연결 유지**를 선택하세요.

---

## 2. 관제 서버 실행 및 자동 시작
1. 일반 실행: 프로젝트 루트의 `start-mdm.bat` 더블클릭 (또는 `powershell -File scripts\start-mdm.ps1`)
   - `npm install`, `adb` / `scrcpy` 자동 확인 후 서버와 대시보드를 실행하고 브라우저를 엽니다.
   - 주의: Agent 기본 포트가 `8080`이므로 포트 8080이 다른 프로그램에 의해 점유된 경우 시작이 중단됩니다.
2. 백그라운드(무창) 실행:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\start-mdm.ps1 -Background
   ```
   - 로그는 `logs\control-server.log`, `logs\admin-dashboard.log`에 저장됩니다.
3. Windows 로그인 시 자동 시작 등록/해제:
   - 등록: `scripts\install-autostart.bat` 실행 (`QuestMDM-AutoStart` 작업 등록)
   - 해제: `scripts\uninstall-autostart.ps1` 실행

---

## 3. 새 기기 추가 (프로비저닝)
### 방법 A: 대시보드에서 바로 등록
1. 헤드셋을 켜고 관제 PC와 같은 Wi-Fi에 연결합니다.
2. USB 케이블로 PC에 연결합니다 (헤드셋 내부 "USB 디버깅 허용" 창에서 **항상 허용** 선택).
3. 대시보드 상단 **➕ 기기 추가 방법** 클릭 → 이름 입력(예: `Quest-03`) → **🔌 USB 연결된 기기 바로 등록** 클릭.
4. 완료 메시지 확인 후 USB를 분리합니다.

### 방법 B: 스크립트 실행 (`scripts\add-quest.bat` / `add-quest.ps1`)
- APK 설치, 필수 권한(`GET_USAGE_STATS`, `SYSTEM_ALERT_WINDOW`, `RUN_ANY_IN_BACKGROUND`, `PROJECT_MEDIA`), 절전 예외(`deviceidle whitelist`), `shared_prefs` 서버 주소 주입, 무선 ADB(`tcpip 5555`)를 일괄 적용합니다.

---

## 4. 대시보드 사용법
- **상단 KPI 바**: 전체 / 온라인 / 무선 ADB / 미러링 중 / 앱 고정(Kiosk) 대수 표시
- **보기 모드**:
  - **화면 중심(기본)**: 미러링 썸네일 중심의 타일 그리드 (`DeviceTile`)
  - **상세 카드**: 배터리/온도/Wi-Fi/RAM/저장공간/ADB/scrcpy 상태 칩 포함 (`DeviceCard`)
- **정렬/필터**:
  - 필터: 전체 / 온라인 / 오프라인 / 주의
  - 정렬: 이름순 / 문제 먼저 / 배터리 낮은 순 (브라우저 `localStorage`에 저장)
- **일괄 제어 바 (`BulkControlBar`)**:
  - 기기 선택 없이 실행하면 **전체 기기**에 적용되며, 타일/카드를 클릭해 선택한 경우 **선택 기기**에만 적용됩니다.
  - **앱 실행 / 종료 / Kiosk 고정**: 패키지명 입력 또는 설치 앱 목록에서 선택(예: `com.example.content`).
  - **전체 미러링**: 480×270 @ 10fps JPEG 스트림 일괄 시작/중지.
  - **타일/카드 확대(🔍)**: 1280×720 @ 30fps 고화질 미러링 모달 열기.

---

## 5. 다중 기기 프로파일 (`data/device-profiles.json`)
- 내장 프로파일: `QUEST` (검증됨), `XREAL_AURA` (미검증 배지 표시).
- 코드 수정 없이 새 기기 종류를 추가하려면 `control-server/data/device-profiles.json`에 프로파일 배열을 작성해 서버를 재시작합니다.

---

## 6. 문제 해결
- **기기가 오프라인으로 표시됨**: 헤드셋 Wi-Fi 연결 및 관제 PC IP(`ws://192.0.2.x:8080` 예시 형식) 변경 여부 확인.
- **미러링 화면이 검정색이거나 멈춤**:
  - Agent 화면 캡처(`PROJECT_MEDIA` 권한)가 누락되었는지 확인하고, 필요 시 USB 연결 후 `scripts\add-quest.bat` 재실행.
  - 무선 ADB가 연결되어 있으면 서버가 자동으로 `scrcpy`/`ffmpeg` 또는 `screencap` 폴백을 시도합니다.
- **재부팅 후 무선 ADB 연결 끊김**: Android 보안 정책상 재부팅 시 `tcpip 5555`가 초기화됩니다. Agent WebSocket 접속 및 앱 제어는 자동 복구되며, 외부 앱 ADB 폴백이 필요할 때만 USB 연결 또는 `무선 ADB` 패널에서 재연결하세요.
