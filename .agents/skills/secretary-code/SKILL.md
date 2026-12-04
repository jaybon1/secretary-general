---
name: secretary-code
description: 비서 자신의 코드·테스트·스크립트·기능 목록(features.json)을 고칠 때 지킬 것. 실행과 테스트 명령, 테스트를 두고 줄이는 기준, 새 파일을 기능 목록에 넣는 법, 비서 폴더 밖에서 부르는 bin 이름, git 밖 설정을 둘 곳을 담았다. 비서 폴더의 src·scripts·test·bin 파일이나 features.json을 고치기 전에 먼저 불러 따른다.
---

# 비서 코드를 고칠 때

- Node 24+ (TypeScript를 빌드 없이 직접 실행). `npm test`, `npm run typecheck`.
- 테스트는 조용히 깨지고 피해가 큰 곳(DB 옮기기·백업·대화 지우기, 개인 값이 섞이는지, 기억 주입과 대화 저장, 훅이 턴이나 도구를 잘못 막는지)만 늘 둔다. 그런 테스트만 위 주석 첫머리에 `[늘 남김]`을 달고, 표시 없는 테스트는 모두 임시다(새로 만들었거나 고친 부분을 지키다가 다음 배포판을 낼 때 그 기능의 핵심 하나만 남기고 줄인다). 테스트를 더할 때는 테스트 위에 "없으면 놓치는 실수"를 한 줄 주석으로 적고, 같은 실수를 이미 잡는 테스트가 있으면 거기에 더한다. 안내 문장은 통째로 맞추지 않고 키워드만 본다(문장을 다듬을 때마다 테스트를 고치게 되기 때문이다).
- 비서 폴더 맨 위 `features.json`은 기능 목록이다(기능마다 파일, 설치 상태 점검, 질문 알림, 예약 작업, 규칙 위치). 선택 기능을 켜거나 끌 때는 `feature-toggle` 스킬대로 이 파일과 규칙을 함께 고친다(`"enabled": false`면 그 기능의 점검·알림·예약 작업을 건너뛴다). 새로 만든 파일·점검·알림·작업도 꼭 한 기능에 넣는다(`test/features.test.ts`가 확인).
- 비서 폴더 밖(공간 도구·규칙, TASK.md, 사용자 설정 훅, 예약 작업, 바로가기)에 비서 스크립트 경로를 적을 때는 `bin/`의 고정 이름만 쓴다(공간 도구는 공간 맨 위 `secretary-link.local.json`의 `bin`, 없으면 그 비서의 환경변수 `SECRETARY_<번호>_DIR` 아래 `bin`, `docs/structure.md`의 "바깥에서 부르기"). 스크립트를 옮기면 `src/core/paths.ts`의 `SCRIPTS`와 그 `bin/` 파일만 고친다.
- git 밖 설정은 둘 곳이 정해져 있다(`src/core/this-secretary.ts`): "같은 PC에 비서가 둘이 되면 두 비서가 같은 값을 써야 하는가?" 그렇다면 PC 공용 `~/.secretary/all-secretaries.local.json`, 아니라면 비서 폴더 맨 위 `this-secretary.local.json`(예시는 둘 다 비서 폴더 맨 위 `*.local.example.json`). 키는 늘 PC 공용 키 폴더(`~/.secretary/keys`)에 둔다.
