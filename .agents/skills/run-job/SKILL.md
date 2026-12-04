---
name: run-job
description: 비싼 작업(긴 문서나 파일 여러 개를 읽고 정리하기, 여러 단계의 조사, 대량 변환, 결과 글만 필요하고 읽을 양이 많아 비서 대화가 크게 불어날 조회)을 run-job.ps1로 다른 세션에 넘겨 결과 글만 받는 절차. run-job을 돌리려 할 때, 돌린 run-job을 기다리거나 확인할 때 먼저 불러 따른다.
---

# run-job으로 넘기기

`scripts/run-job/run-job.ps1`로 돌리고 결과 글만 받는다. 다른 공급자로 돌리려 할 때도 run-job을 쓴다.

## 어디서 도는가
- `-Folder`가 없으면 비서 폴더 옆 `../workspaces/_run-job-home`(없으면 만든다)에서 빈 세션으로 돈다(비서 대화의 긴 컨텍스트를 매번 다시 읽지 않아 토큰이 덜 든다. 다만 새 세션은 시작할 때마다 기본 토큰이 든다). 남는 게 보고서·기록뿐인 단건 일(조사·시험·비서나 공간을 고친 일의 기록)은 모두 여기에 모은다. 다시 고쳐 쓸 작은 결과물이 남는 일만 `quick-outputs`를 쓴다.
- 일마다 그 `output/research/<날짜-일>/`을 쓰고, 보고서는 남기되 받아 온 큰 재료는 다 쓰면 지운다.
- 업무 세션이 못 해서 비서가 대신 하는 시험·처리의 출력도 이 폴더에 둔다.
- 공간 규칙이 필요하면 `-Folder <공간>`을 준다(다른 CLI는 `AGENTS.md`만 읽고 `.claude/`의 역할·권한·스킬은 못 읽는다). 비서 폴더는 `-Folder`로 주지 않는다. 비서 폴더에서 돌리면 비서 규칙(개인정보 포함)과 훅이 따라붙어 토큰이 더 들기 때문이다.
- 비서 자신의 코드 일은 비서가 `bin/run-job-worktree.ps1 add <날짜-일> <브랜치>`로 그 연구 폴더 안에 작업 사본(`wt`, `node_modules`는 원본으로 가는 정션)을 만들어 맡기고, 합친 뒤 `bin/run-job-worktree.ps1 remove <날짜-일>`로 지운다(서브에이전트에 맡길 때도 같다. 지시에 넣는 줄과 까닭은 `delegate` 스킬의 `references/code-work.md`).

## 지시
- 지시는 `delegate` 스킬의 지시 양식(`references/who-and-brief.md`)으로 쓴다: 의도(사용자가 왜 이 일을 하려는지, 결과를 어디에 쓰려는지)·범위 밖·사용자 원문 항목과, 보고의 "묻지 않고 대신 정한 것·가정" 항목을 넣는다. 결과를 맞게 가져오려면 받는 쪽이 왜 하는 일인지 알아야 하기 때문이다.
- 지시는 그 일의 결과 폴더(`output/research/<날짜-일>/`)에 `BRIEF.md`로 써서 `-PromptFile`로 넘긴다. 돌리기 전에 `node bin/delegate-check.mjs brief <BRIEF.md> --tag <태그>`로 빈 항목과 빠진 듯한 기억을 채운다(`delegate` 스킬의 `references/who-and-brief.md`).

## 모델
- 모델은 `-Model`로 넘긴다(필수).
- 비서 자신의 일은 AGENTS.md "공급자"의 모델 기준을 따른다(`-Effort`를 안 주면 비서 설정의 `effortLevel`을 쓴다. 추론이 깊은 일만 `-Effort high`).
- 공간에서 돌리면(`-Folder`) 그 공간의 모델·`effortLevel`을 따른다(다른 회사 모델은 이에 맞먹는 수준).

## 세션 재사용
- 같은 키의 마지막 호출이 55분 안이고 컨텍스트가 20만 토큰 미만이면 그 세션을 재사용(resume)한다. 앞 일과 섞이면 안 되는 일만 `-New`를 준다.
- 기준값은 `run-job-calls.jsonl` 실측(`scripts/run-job/run-job-stats.ps1`)을 보며 고친다.

## 큰 반복
- 같은 처리를 여러 번 되풀이하는 큰 run-job은 시범 1~3회로 사용량을 재고 전체 예상치를 알린 뒤 진행한다.

## 기다리기
- 기다리는 법(비서가 띄우는 run-job은 늘 `-Detach`로 띄워 출력의 `기다리기:` 줄 `bin/wait-job.ps1`(백그라운드 명령, 시간제한 58분)로 55분마다 확인)과 그 까닭은 `delegate` 스킬의 `references/who-and-brief.md` "기다리기"에 있다.
- 결과 글을 보고서 파일로 남길 일은 `-ReportFile <그 일의 결과 폴더>`를 준다. run-job이 결과 글을 원문 그대로 그 폴더의 `REPORT.md`(파일을 주면 그 파일)에 쓰고 `보고 저장: <경로>`를 찍으므로(`-Detach`로 떼어 돌려도 떼어 돈 쪽이 쓴다), 비서가 결과를 옮겨 적지 않아도 된다. 파일에 이미 내용이 있으면 돌리지 않고 멈추고(`-Force`면 덮어씀), 오류로 끝난 결과는 쓰지 않는다. Claude Code 공급자만 된다(다른 회사 CLI는 비서가 결과 글을 받아 직접 쓴다).

## 바깥 일
- 업무 장부의 업무로 돌리는 run-job에는 `-Work <업무 번호>`를 준다. 바깥 일 훅이 그 업무의 규칙(보내기·게시·올리기·지우기·결제를 바로 할지 멈출지)을 찾는 연결이다. 없으면 run-job의 바깥 일은 늘 막힌다.

## 기억 읽기 도구
- 개인정보를 넣어도 되는 Claude Code 공급자(`providers.json`의 `personalDataAllowed`가 `true`, 처음엔 구독)로 도는 업무 세션과 run-job에는 비서 기억 읽기 도구(`recall`·`search_log`만, 쓰기 도구 없음)가 스크립트에서 붙는다. 프로필 자동 주입은 없다.
- 그 값이 `true`가 아닌 공급자(외부 게이트웨이, 무료 플랜, 값이 없는 공급자)에는 개인 기억이 믿기 어려운 곳으로 나가지 않게 붙이지 않는다. 다른 회사 CLI(Antigravity 등)는 값이 `true`여도 붙지 않는다(실행마다 MCP를 붙이는 옵션이 없다).
- 값이 `true`가 아닌 Claude Code·Codex 공급자의 run-job을 `-Folder` 없이 돌릴 때는 `-ReadDir <그 일의 결과 폴더>`(`output\research\<YYYYMMDD>-<일이름>`)를 꼭 준다(없으면 멈춘다). 그 run-job은 결과 폴더, 작업 폴더의 AGENTS.md, 공통 스킬 폴더(`workspaces\_skills`)만 읽는다(`-Folder`로 준 공간이면 그 공간 전체. Claude Code는 업무 세션과 같은 폴더 훅이, Codex는 Windows MXC 샌드박스의 권한 프로필이 막는다). 일에 필요한 파일은 비서가 그 결과 폴더 안에 넣어 둔다. Copilot처럼 읽기를 막을 방법이 없는 다른 회사 CLI는 그 공급자로 처음 보낼 때 사용자와 막을 방법을 정한다.
- 값이 `true`가 아닌 공급자면(다른 회사 CLI 포함) run-job이 지시와 거기 적힌 TASK.md에서 사용자 호칭·기억/대화 번호·다른 작업 공간 이름을 찾아 돌리지 않고 멈춘다. 걸린 줄을 업무에 필요한 말로 고쳐 쓰고 다시 돌린다.
- 기억 읽기 도구가 있는 쪽은 지시에 적은 기억 몇 줄(AGENTS.md "일 맡기기") 밖에 더 필요하면 스스로 `recall`로 찾는다.
