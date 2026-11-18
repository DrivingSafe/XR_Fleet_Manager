# 회사 PC 실행 안내 (다운로드 전용)

## 1. 최초 1회 준비
- **Node.js (v20 이상)**: https://nodejs.org
- **ADB (`platform-tools`)**: `C:\Users\<사용자>\AppData\Local\Android\Sdk\platform-tools\adb.exe` 또는 `PATH`에 등록 (Unity Android Build Support가 있으면 자동 인식)
- *(선택)* **`ffmpeg`**: 외부 앱(YouTube 등) 15fps 미러링 가속용 (`winget install Gyan.FFmpeg`)

## 2. 실행 방법 (Git 사용 시)
1. 최초 1회: `git clone <저장소_URL>`
2. 이후 실행할 때마다 폴더의 **`start-mdm.bat`** 더블클릭!
   - 자동으로 `git pull` → 필요한 패키지 설치 → 관제 서버·대시보드 실행 → 브라우저(`http://localhost:5173`)가 열립니다.

## 3. 실행 방법 (ZIP 다운로드 시)
1. 전달받은 `quest-mdm-release.zip` 압축 해제 (업데이트 시 기존 폴더에 덮어쓰기)
2. **`start-mdm.bat`** 더블클릭!

## 4. Quest 기기 추가
- 대시보드 상단 **`➕ 기기 추가 방법`** 클릭 → Quest USB 연결 → **`🔌 USB 연결된 기기 바로 등록`** 클릭 (또는 `scripts\add-quest.bat` 실행)
- `prebuilt\quest-agent-debug.apk`가 포함되어 있어 회사 PC에서 Android 빌드를 하지 않아도 바로 등록됩니다.
