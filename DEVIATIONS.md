# DEVIATIONS.md — 명세 대비 변경/선반영 기록

1. **저장소 기준 (`7813638`)**:
   - **무엇이**: 빈 저장소에 `git init` 대신 기존 커밋 `7813638` 위에 단계별 커밋을 쌓음.
   - **왜**: 현재 워크스페이스에 `7813638` 히스토리가 이미 존재함.
   - **영향**: 기존 파일 변경분이 diff로 깔끔하게 추적됨.

2. **`index.ts`의 `SET_MIRROR` ADB 미러 폴백 시 프로파일 `capabilities.mirror` 체크 선반영 (`09` P1-3)**:
   - **무엇이**: `POST /api/commands`에서 `SET_MIRROR` on 실패 기기를 `adbMirror.syncDevices(fallback, true)`로 넘기기 전에 `profiles.get(d.deviceType).capabilities.mirror`가 `true`인 기기만 포함.
   - **왜**: `START_PROMPT.md` 3절 규칙에 따라 `capabilities.mirror=false` 기기가 ADB 미러로 우회 시작되는 문제를 처음부터 방지.
   - **영향**: 미러링 미지원 프로파일 기기에 `SET_MIRROR` 요청 시 Agent와 ADB 폴백 모두 일관되게 차단됨.
