# QuestMdm SDK 런타임 검증용 Unity 프로젝트

`../unity-sdk/QuestMdmClient.cs` 를 실제 Unity 런타임(Quest)에서 검증하기 위한 최소 프로젝트.
SDK 원본은 `../unity-sdk` 하나뿐이며, 이 프로젝트는 에디터 로드 시 `Assets/QuestMdm/` 로 자동 복사한다(git 제외).

## 빌드 (Unity 6000.5.5f1, Android 모듈 필요)
1. Unity Hub ▸ Add ▸ 이 폴더 → 열기 (Unity 계정 로그인 + 라이선스 활성화 필요)
2. 메뉴 **QuestMdm ▸ Build Android APK** → `Builds/sdktest.apk`
   - 배치: `Unity.exe -batchmode -nographics -quit -projectPath <이 폴더> -executeMethod SdkTestBuild.BuildAndroid`

## 앱 구성
- 패키지 `com.questmdm.sdktest`, 씬 2개(Scene0 파랑 / Scene1 빨강)
- `SdkProbe`: logcat 태그 `SDKPROBE` 로 연결 변화 / sceneLoaded / QUIT 처리를 남기고 화면에 표시
- QuestMdmClient 는 Android 빌드에서 자동 기동 (`RuntimeInitializeOnLoadMethod`)

## 검증 항목
1. 앱 실행 → 서버에서 `sdkConnected=true`
2. `LAUNCH_APP` + `sceneIndex=1` → Scene1 로 전환 (`SDKPROBE sceneLoaded name=Scene1`)
3. `STOP_APP` → `QUIT` 수신 → 앱 종료 (Agent 가 SDK 연결 앱에는 QUIT 를 보냄)
4. Agent 재시작 시 SDK 자동 재연결
