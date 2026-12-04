# 구조

```
                 ┌─ SessionStart 훅 ─→ 핵심 프로필·주요 현안 주입 (프로필 상한 ~2,000 토큰, 매 세션 동일 → 캐시 효율)
Claude Code ─────┼─ UserPromptSubmit 훅 ─→ 관련 기억 자동 검색·주입 (상한 ~2,500 토큰, 세션 안에서 같은 기억은 한 번만) · 새 세션의 첫 질문엔 상황판 · 기능별 알림
(비서 본체)      ├─ Stop 훅 ─→ 대화 원문을 raw_log에 저장 (LLM 토큰 0) · 남은 질문 목록 갱신 · 답 형식 검사
                 └─ MCP 도구 ─→ remember / recall / forget / update_profile / update_work / search_log / …
                                        │
                              secretary.db (단일 파일)
                              ├ profile      핵심 프로필 (버전 관리)
                              ├ memories     기억 (무효화는 valid_to, 덮어쓰지 않음)
                              ├ raw_log      대화 원문 아카이브
                              ├ memory_vectors 의미 검색용 기억 벡터
                              ├ works·work_events·workspaces 업무 장부(주요 현안 표시 포함)와 이력, 작업 공간
                              ├ usage_log    주입 토큰 기록
                              └ meta         새 세션의 상황판 기다림 표시 등 설정 키·값
```

검색 파이프라인: `FTS5 후보 (무료)` → `재정렬` → `의미 검색 결과와 합치기` → `토큰 예산 패킹`.
재정렬은 `src/memory/recall.ts`의 `Reranker` 인터페이스 뒤에 있어서 확률 판단 모델 같은 다른 재정렬기로 바꿀 수 있다. 의미 검색(아래)은 재정렬과 따로 돌아 결과만 합쳐진다.
한국어는 2글자 단위(bigram)로 색인해서 "서울에서/서울로"처럼 조사가 달라도 찾는다.

**의미 검색:** 단어가 달라도 뜻이 같은 기억을 찾는다("치과 예약" ↔ "이 치료 받으러 가"). 임베딩 모델 BGE-m3-ko(bge-m3를 한국어로 다듬은 모델, 허깅페이스 `jaybon1840/BGE-m3-ko-onnx`, 약 570MB, 이 PC 안에서만 동작)는 불러오는 데 몇 초 걸려서, 작은 의미 검색 서버 프로세스(`src/semantic-search/semantic-search-server.ts`, 띄우기·묻기는 `src/semantic-search/client.ts`)가 모델을 띄워 두고 훅과 MCP 서버가 localhost로 묻는다. 묻는 쪽은 떠 있는 서버의 답을 서버가 살아 있는 동안 올 때까지(질문 훅은 훅 시간 안에서), 꺼졌거나 모델을 불러오는 중인 서버를 90초까지 기다린다(기억 정리 담당은 150초). 서버를 띄우는 것은 비서 쪽(질문 훅, 비서 기억 도구, 비서 서버)만 하고, run-job·업무 세션의 기억 도구와 기억 정리 담당은 기다리기만 한다(다른 곳이 띄우면 서버 수명이 그 일에 묶여 같이 꺼질 수 있다). 자동 주입은 질문만으로 한 검색과, 기록 파일 끝에서 읽은 직전 비서 답을 압축(첫 줄 결론, 질문·선택지 줄, 굵은 소제목. 질문이 없으면 끝 600자)해 질문에 붙인 검색을 함께 보내 합친다("1번으로"처럼 짧은 답도 무엇에 대한 답인지 찾게. 두 번째는 0.02 감점, 두 검색 모두 서버가 살아 있으면 훅 시간 안에서 응답까지 기다리고 두 번째가 답하지 않으면 질문만의 결과, 직전 답은 저장하지 않음). MCP `recall` 도구는 질문만으로 찾는다. 질문 때 의미 검색 서버가 꺼져 있으면 훅이 바로 다시 띄운다(이미 뜨는 중이면 또 띄우지 않는다). 오래 안 써서 스스로 꺼진 것은 조용히 다시 띄우고, 실제 실패(모델을 못 불러옴, 비정상 종료)일 때만 `<secretary-semantic-search-server>` 한 줄로 비서에게 알린다(장애 한 번에 세션마다 한 번). 비서는 사용자에게 알리고 `scripts/semantic-search/watch-semantic-search-server.mjs`로 살아났는지 지켜본다. 장애 중에는 DB 옆 `secretary.db.semantic-search-server-down.json`이 있고, 실패와 회복은 `secretary.db.semantic-search-server-failures.log`에 한 줄씩(시각, 연속 횟수, 원인 단서, 남은 메모리, 오류 첫 줄, 마지막 500줄까지) 남는다. 의미 검색 서버는 새로 저장된 기억의 벡터를 알아서 만든다(켜져 있는 동안 메모리 최대 약 1.5GB). 비서 서버(`remote-server.ps1`)가 떠 있으면 의미 검색 서버도 서버 창에 묶여 계속 떠 있다가 창이 꺼지면 같이 꺼지고, 서버 없이 쓸 때는 60분 동안 요청이 없으면 스스로 꺼진다. 모델은 처음 켤 때 `models/`에 자동으로 받는다(토큰·계정 없이, 1분 남짓). 실패 원인이 모델 파일 없음·깨짐이면 다음 재기동 때 의미 검색 서버가 같은 저장소에서 다시 받아(옆 `.download` 폴더에 받고 허깅페이스의 크기·해시를 확인한 뒤 바꿔 넣음, 장애 한 번에 한 번) 띄운다. 그래도 실패하면 다시 띄우지 않고 "다시 받았는데도 실패, 사용자 확인 필요"를 알리며, 모델 파일이 바뀌거나 `watch-semantic-search-server.mjs --retry`로 다시 시도할 때까지 단어 검색만 쓴다. 원인이 메모리 부족이면 다시 띄우지 않고 멈춰, 의미 검색 서버에 필요한 메모리와 지금 남은 메모리를 알리며 다시 켤지 묻는다. 벡터는 모델 이름별로 저장돼서, 모델이 바뀌면 의미 검색 서버가 켜질 때 옛 벡터를 지우고 기억 전체를 한 번 다시 색인한다. 기다려도 답하지 않으면(안 켜짐, 불러오는 중, 멈춤, 기다리는 동안 꺼짐, 질문 훅 시간이 다 됨) 그 검색은 단어 검색 결과만 쓰고, 그때마다 `~/.secretary/<번호>/logs/semantic-search-misses.jsonl`에 시각·기능·이유가 한 줄씩 남는다. 질문 훅은 질문을 막지 않고 `<secretary-semantic-search-server>`를 붙여, 서버가 살아 있었으면 비서가 `recall`로 다시 찾게 하고, 아니면 원래 질문에 답하기 전에 의미 검색 서버를 다시 켤지, 그 대화는 단어 검색으로만 답할지 먼저 묻게 한다("단어 검색으로 답해"라고 보내면 그 대화는 기다리지도 묻지도 않고, "의미 검색 다시 켜"라고 보내면 다시 기다린다). 답하지 않는 상태가 2분 넘게 이어지면 세션마다 한 번 더 알린다. 기억 정리 담당은 150초를 기다려도 안 되면 정리를 멈춘다(단어 검색만으로는 글자가 다른 옛 기억을 놓치기 때문이다).

## 바깥에서 부르기 (bin/)

비서 폴더 밖(공간 도구·공간 규칙, 사용자 설정의 훅·상태줄, 예약 작업, 바로가기)은 비서 스크립트를 `bin/`의 고정 이름으로만 부른다. 스크립트를 다른 폴더로 옮겨도 바깥은 그대로 두고 `src/core/paths.ts`의 `SCRIPTS`와 그 `bin/` 파일 한 줄만 고친다(`test/entry-points.test.ts`가 둘이 맞는지 본다). 진입점은 받은 인자를 그대로 넘기고 그 종료 코드로 끝난다.

| 진입점 | 실제 스크립트 | 부르는 곳 |
|---|---|---|
| `bin/run-job.ps1` | `scripts/run-job/run-job.ps1` | 지금 부르는 곳 없음(비서는 `scripts/run-job/run-job.ps1`을 직접 부르고, 공간 도구는 run-job을 부르지 않는다). 비서 폴더 밖(예약 작업, 다른 프로그램)에서 run-job을 부르게 될 때 쓰는 고정 이름 |
| `bin/run-job-worktree.ps1` | `scripts/run-job/run-job-worktree.ps1` | 비서 자신의 코드 일을 run-job에 맡길 작업 사본(git worktree) 만들기·지우기(`add`·`remove`, `delegate` 스킬) |
| `bin/wait-job.ps1` | `scripts/run-job/wait-job.ps1` | `-Detach`로 띄운 일을 55분씩 기다리기(`-Id <id>`). 비서와 업무 세션이 함께 쓴다: `-Detach` 출력의 "기다리기:" 줄이 이 진입점의 전체 경로를 적고, 업무 세션 허용 목록(`scripts/worker/worker-permissions.json`)에도 있다 |
| `bin/ego-grab.mjs` | `scripts/browser/ego-grab.mjs` | 업무의 grab 스크립트(쓰는 법은 공통 스킬 `common-web-research`) |
| `bin/usage-guard.mjs`, `bin/usage-statusline.mjs` | `scripts/usage/` | 사용자 설정의 훅·상태줄(`install-usage-guard.mjs`가 적는다) |
| `bin/server-control.ps1`, `bin/backup-db.ps1`, `bin/idle-jobs.ps1` | `scripts/remote-server/`, `scripts/scheduled/` | 예약 작업(`install-scheduled-tasks.ps1`이 등록), 바탕화면 바로가기 |
| `bin/dashboard.mjs` | `src/dashboard/dashboard.ts` | 대시보드(기능 `dashboard`): 비서 서버(`serve`), "상태" 글(`status --text`), 주소(`urls`) |
| `bin/delegate-check.mjs` | `scripts/delegate-check/delegate-check.ts` | 위임 앞뒤 대조(`brief`: 지시서 ↔ 결정 기억, `report`: 보고 ↔ 실제 파일, `private`: 개인정보를 넣으면 안 되는 공급자로 보내는 지시 ↔ 호칭·기록 번호·다른 공간 이름. `delegate` 스킬, 기능 `mistake-guards`) |

작업 공간 도구는 비서 진입점 폴더를 공간 맨 위 `secretary-link.local.json`의 `bin`으로 찾는다. 비서가 공간을 만들 때 써 두고(비서의 `bin` 폴더와 비서 고유 번호만 적고 비서 폴더 자체는 적지 않는다. PC마다 달라 공간 git에는 넣지 않는다, `.gitignore`), 업무를 맡길 때마다 맞는지 보고 고친다. 설치 상태 점검이 없거나 어긋난 공간을 알리고 `node src/cli.ts workspace-links`가 한꺼번에 고친다. 그 파일이 없으면 그 비서의 환경변수 `SECRETARY_<번호>_DIR`(번호는 비서 폴더 `.secretary-id`, 대문자, README 설치 6번) 아래 `bin`이다. 도구에서 찾는 함수(Python·PowerShell·Node, 위치 파일이 없으면 `.secretary-id`가 있는 폴더를 가리키는 `SECRETARY_<번호>_DIR`가 하나뿐일 때 그것)와 공간이 부를 수 있는 진입점 목록은 공통 스킬 `common-secretary-programs`에 있다(함수 원본은 `src/workspace/rules-text.ts` `findSecretaryCode`, 공간 규칙 `AGENTS.md`에는 그 스킬을 가리키는 한 줄). 업무 세션의 셸 명령은 비서 폴더를 `bin\<이름>` 부르기로만 쓸 수 있다(다른 파일을 열거나 실행하거나 쓰는 명령은 훅이 막는다, `scripts/worker/worker-folder-guard.mjs`). 공간 밖 도구는 환경변수로 찾는다. 예: 번호가 `A3F9`면 PowerShell `& "$env:SECRETARY_A3F9_DIR\bin\wait-job.ps1" -Id <id>`. 비서 스크립트가 띄우는 것(비서 서버와 그 세션, run-job, 업무 세션)에는 스크립트가 지금 비서 폴더로 넣어 준다(`scripts/lib/common.ps1`). Ego Lite 안의 node(`ego-browser nodejs`)는 환경변수를 받지 못하므로 grab 스크립트에는 `bin/ego-grab.mjs`의 전체 경로를 적는다(위치 파일의 `bin`을 펼쳐 쓴다, 공통 스킬 `common-web-research`).

## 스킬 (.agents/skills/)

비서의 스킬(`delegate`, `consolidate`, `secretary-update`, `feature-toggle` 등)은 맨 위 `.agents/skills/<이름>/SKILL.md`에 실제 폴더로 한 벌만 둔다. Codex와 Antigravity는 이 위치에서 스킬을 찾고, Claude Code가 읽는 `.claude/skills`는 `.agents/skills`로 가는 링크(Windows 디렉터리 정션, 관리자 권한 필요 없음) 하나다. 링크는 `node src/cli.ts skill-links`가 만들고 고친다(`--dry-run`은 보기만, `src/workspace/skill-links.ts`). zip·git에는 링크가 들어가지 않아(`.gitignore`) 설치·폴더 옮기기 뒤 한 번 돌린다. 같은 이름이 이미 있으면 명령은 지우거나 합치지 않고 알리기만 한다. 설치 상태 점검의 '스킬' 항목이 빠지거나 어긋난 것을 알린다. 사용자가 직접 만드는 스킬도 `.agents/skills/<이름>/`에 둔다. 작업 공간도 같은 구조이고, 공간의 링크는 `node src/cli.ts workspace-links`가 만든다.

## scripts/

영역별 폴더로 나뉜다. `scripts/update.mjs`와 `scripts/update-moves.json`은 옛 버전의 업데이트가 받은 저장소에서 이 위치를 부르므로 맨 위에 둔다.

| 파일 | 하는 일 |
|---|---|
| `update.mjs` | 업데이트 도우미(`secretary-update` 스킬이 받은 최신판에서 부른다). 폴더 사본 백업, 받았던 버전 판별(`VERSION`, 없으면 파일 목록 `release-files.json`. v0.12.0부터 올린다. tag는 번호로 줄 세운다), 사용자가 고친 파일 찾기(받았던 버전 tag와 비교, 파일 목록이 있으면 그 해시로도), 옮겨진 파일 따라가기, `git merge-file` 3방향 합친 안 만들기. 둘 다 고친 파일은 사용자 파일을 그대로 두고 유지·덮어쓰기·섞기 후보를 `backups/update-<날짜>/`에 둔다(`resolve`로 정함, `--rest`면 남은 것을 추천대로). 기억 DB·모델·`node_modules`·`*.local.*`·`backups`는 건드리지 않는다 |
| `update-moves.json` | 버전마다 옮겨진 파일(옛 위치 → 새 위치). `update.mjs`가 읽는다 |
| `lib/common.ps1` | 다른 스크립트가 dot-source 하는 공용 함수 (비서 폴더 위치, 앱 환경변수 정리, 로그인 확인, `~/.secretary`·비서 기록 폴더(`<번호>/state`)·사용량 폴더, 한국시간·UTF-8 쓰기, 캐시 기준 55분, 세션 재사용(resume) 기준 55분·20만 토큰) |
| `lib/utf8-console.ps1` | PowerShell이 바깥 명령(node 등)과 UTF-8로 주고받게 맞춘다(불러오는 순간 `[Console]::OutputEncoding`·`$OutputEncoding`을 UTF-8로, 콘솔 코드 페이지(chcp)는 그대로). `common.ps1`이 맨 앞에서 불러오고, common 없이 도는 스크립트는 직접 불러온다 |
| `lib/this-secretary.ps1` | 이 비서 전용 설정(비서 폴더 맨 위 `this-secretary.local.json`)의 키 하나를 읽는 PowerShell 쪽(규칙은 `src/core/this-secretary.ts`와 같다). `common.ps1`이 불러온다 |
| `lib/providers.ps1`, `lib/providers.json` | 공급자를 골라 환경을 넣는 공용 함수와 공급자 목록(처음엔 이 PC의 구독 `subscription` 하나, 다른 공급자는 기능을 켤 때 넣는다) |
| `lib/memory-mcp.ps1` | 업무 세션·`run-job.ps1`에 비서 기억 MCP(구독이면 읽기 전용)를 붙이는 공용 함수 |
| `lib/detached-job.ps1` | 오래 걸릴 수 있는 `run-job`을 `-Detach`로 따로 띄우는 공용 함수(기다리기는 `run-job/wait-job.ps1`) |
| `remote-server/remote-server.ps1` | 비서 폴더에서 Remote Control 서버를 띄우고, 끝나면 다시 띄움. 서버가 연 세션은 이 PC의 크롬(Claude in Chrome)을 쓴다(`CLAUDE_CODE_ENABLE_CFC=1`). 시작 전에 `bridge-pointer.json`을 지워 보관된 옛 세션을 다시 붙잡지 않게 한다 |
| `remote-server/server-control.ps1` | 비서 서버 다시 켜기(`-Action restart`, 일회용 예약 작업이 몇 초 뒤 실행, `-Visible`이면 창이 보이게), 창 보이기·숨기기(`show`/`hide`), 기록 끝부분 보기(`log`) |
| `remote-server/server-lib.ps1`, `remote-server/windows-toast.ps1` | 서버 스크립트의 공용 함수(서버 창 찾기, 기록 폴더), Windows 알림 띄우기 |
| `scheduled/install-scheduled-tasks.ps1` | 예약 작업 등록(`-Task`로 고름, 안 주면 셋 다, 작업 이름은 `features.json`): `server` 로그인할 때 비서 서버를 숨긴 창으로(관리자), `backup` 매일 22:30(`-At`) `backup-db.ps1`, `idle-jobs` 5분마다(`-EveryMinutes`) `idle-jobs.ps1`. `-Task ntfy`(끝 알림의 ntfy 서버, 로그인할 때, 관리자 불필요)는 고를 때만 등록한다. 꺼진 기능의 작업은 건너뜀. 같은 이름의 작업이 이 PC의 다른 비서 것이면 덮어쓰지 않고 건너뜀(`-TakeOver`로만 가져옴). `-DryRun`은 등록 없이 내용만 찍음 |
| `scheduled/idle-jobs.ps1` | 쉬는 시간 작업을 한 번 돌리고 출력 한 줄을 `idle-jobs.log`에 붙인다 |
| `scheduled/backup-db.ps1` | 기억 DB를 `backups/`에 백업하고 14일 지난 것을 지운다 |
| `worker/start-worker.ps1` | 업무 세션을 백그라운드(`claude --bg`)로 시작. 브라우저가 필요한 업무는 `-Chrome`, 테스트 잠금 업무는 `-LockTests`. 같은 공간의 idle(대기) 세션이 55분 안·컨텍스트 20만 토큰 미만이면 새 업무를 그 세션에 보내 재사용한다(`-New`면 새로 시작) |
| `worker/worker-done.ps1` | 업무가 끝난 업무 세션을 바로 끄지 않고 쉬는 세션으로 적어 둔다. 55분 안에 재사용되지 않으면 뒤에서 끈다(`-Stop`이면 바로 끔) |
| `worker/watch-worker.ps1` | 백그라운드 업무 세션이 승인 창에 멈췄는지, 쉬는지, busy인 채 멈췄는지(출력 변화도 자식 명령의 CPU 움직임도 없이 10분) 토큰 없이 지켜보다가 그때만 끝나며 비서를 깨운다. 55분이면 끝나고 비서가 다시 띄운다. 승인 대기·쉼·일하는 중 판정은 `node src/cli.ts worker-status`(세션 목록의 승인 대기 표시, 작업 상태 파일, 대화 기록) 한 곳에서 한다 |
| `worker/worker-lib.ps1` | 업무 세션 다루기(시작·메시지·출력·끝내기, 재사용 상태)의 실제 코드. `start-worker`·`send-worker`·`worker-logs`·`worker-done`은 이름·인자를 그대로 둔 진입점이다 |
| `worker/worker-folder-guard.mjs` | 업무 세션 훅: 공간 폴더 밖 쓰기, `git push`, 게시·업로드, 폴더 통째 삭제(테스트 잠금이면 테스트 파일 수정도)를 막는다 |
| `worker/worker-permissions.json`, `worker/trust-folder.mjs`, `worker/worker-logs.ps1`, `worker/send-worker.ps1` | 업무 세션 허용 목록, 공간 폴더를 '신뢰함'으로 적기, 업무 세션의 마지막 답을 대화 기록에서 원문 그대로 보기(`-Screen`이면 화면 출력), 업무 세션에 메시지 넣기(글은 메시지 파일로 원문 그대로) |
| `run-job/run-job.ps1` | 비싼 작업을 빈 세션(`claude -p`)에서 한 번 돌리고 결과 글만 받기. 모델(`-Model`)은 필수. `-Folder`가 없으면 비서 폴더 옆 `workspaces\_run-job-home`에서 돈다. 같은 폴더·모델의 마지막 세션을 55분 안·컨텍스트 20만 토큰 미만이면 재사용한다(resume, `-New`/`-Resume <id>`). 사용자 설정의 MCP는 붙이지 않고, 필요한 MCP만 `-McpConfig <파일>`로 붙인다. `-Staff <담당자>`는 반복 일 담당자(`memory-consolidation` 기억 정리, `situation-board` 상황판)로 돌린다: 공급자·모델·추론 수준(effort)·허용 도구를 `src/staff/<담당자>.json` 한 곳에서 읽고 `workspaces\_staff\<담당자>`에서 돌며, 같은 값을 따로 주면 오류다 |
| `run-job/wait-job.ps1`, `run-job/run-job-stats.ps1`, `run-job/run-job-other-cli.ps1` | `-Detach`로 띄운 일 55분씩 기다리기, 호출 기록 요약, 다른 회사 CLI 실행(기능 `external-providers`) |
| `run-job/run-job-worktree.ps1` | 비서 자신의 코드 일을 맡길 작업 사본(git worktree)을 `workspaces\_run-job-home\output\research\<이름>\wt`에 만들고(`node_modules`는 원본으로 가는 정션), 다 쓰면 정션을 먼저 떼고 지운다. 비서 훅·예약 작업이 비서 폴더의 `src`를 그대로 실행하므로 고치는 도중의 코드는 폴더 밖에서 다룬다 |
| `delegate-check/delegate-check.ts` | 위임 앞뒤 대조(`bin/delegate-check.mjs`의 실제 코드, 기능 `mistake-guards`) |
| `phone-push/install-ntfy.ps1` | 끝 알림(기능 `phone-push`)의 ntfy 서버 준비: `server.yml`(이 PC 안 127.0.0.1에서만 듣고 폰은 Tailscale Serve로 들어옴)과 예약 작업 'Secretary ntfy Server (번호)' 등록. 다시 실행해도 안전 |
| `phone-push/server-alert.ts` | 비서 서버가 멈춘 상태(로그인 풀림, 연결되지 못한 채 계속 다시 켜짐)를 끝 알림의 ntfy로 한 번 보냄. 보낸 상태는 서버 기록 폴더의 `phone-alert.json`에 남겨 같은 상태가 이어지는 동안 다시 보내지 않는다(`remote-server.ps1`이 부름, 끝 알림이 꺼져 있거나 설정이 없으면 보내지 않음) |
| `usage/usage-query.ps1` | 구독 사용량을 토큰 없이 조회(`claude -p "/usage"`, 5시간·주간)해 `~/.secretary/usage/subscription-<계정>.json`(계정은 그 공급자 로그인의 메일 @ 앞, 공급자가 달라도 계정이 같으면 같은 파일, 계정이 없는 공급자는 `<공급자>.json`)에 저장. 사용량 조회기(기능 `usage-poll`, `node src/cli.ts usage-poll`, 비서 서버가 같이 띄움)가 5분마다 부르고, 정지 훅은 기록이 5분 넘게 오래되면 예비로 뒤에서 띄운다. 사용량을 못 읽으면(API 키 로그인처럼 `/usage`가 사용량을 주지 않을 때, claude가 없을 때) `<같은 이름>.fail`에 잇따른 실패 횟수를 적고, 조회기·정지 훅은 다음 조회를 5분부터 두 배씩 최대 6시간 미룬다(읽히면 지운다). |
| `usage/install-usage-guard.mjs`, `usage/usage-guard.mjs`, `usage/usage-statusline.mjs`, `usage/usage-file.mjs` | 사용량 일시 정지 장치를 사용자 설정에 등록, 정지 PreToolUse 훅, 상태줄 프로그램, 사용량 기록 파일 위치 |
| `browser/ego-grab.mjs`, `browser/open-chrome.ps1` | (Ego Lite가 있을 때) 연 웹 페이지 본문을 근거 txt로 저장, 브라우저 작업용 크롬 프로필 창을 이름으로 열기 |
| `semantic-search/watch-semantic-search-server.mjs` | 의미 검색 서버가 살아났는지 AI 없이 지켜보다가 살아나면 끝나며 비서를 깨운다. `--retry`는 멈춘 것을 한 번 더 시도한다 |

## src/

영역별 폴더로 나뉜다. 진입점은 `cli.ts`(훅·명령줄)와 `mcp/server.ts`(기억 MCP 서버)다.

| 폴더 | 하는 일 |
|---|---|
| `core/` | 바탕: 폴더·DB 위치와 예산(`config.ts`), 스크립트 경로표와 `~/.secretary`(비서 번호별 기록 `<번호>/logs`·`<번호>/state`)·`~/.secretary/usage`(계정별 사용량)(`paths.ts`), JSON 읽기, 프로세스, 토큰 어림, 한국시간 표시, 키 가리기, 계정 설정 폴더, 질문을 보낸 쪽 구분(`prompt-sender.ts`) |
| `store/` | 기억 DB: 스키마·이전(`schema.ts`), 진입점 `Store`(`store.ts`)와 갈래별 읽기·쓰기(기억, 대화 기록, 주요 현안, 공간·업무, meta·사용량), 남은 질문과 질문 알파벳(`open-questions.ts`), 한국어 검색어(`search-terms.ts`), 주입 문구 거르기(`injection-screen.ts`) |
| `memory/` | 기억 찾기와 지키기: 검색(`recall.ts`), 중복 확인, 앞 답을 더한 검색, 정리 결과 알림 |
| `log/` | 대화 기록: 대화 파일 저장, 놓친 대화 따라잡기, "비서 대화 삭제"(`purge.ts`), 되감기 정리(`rewind.ts`) |
| `semantic-search/` | 의미 검색: 띄우기·묻기(`client.ts`), 이름·파일 위치, 장애 기록·알림, 의미 검색 서버 프로세스 |
| `mcp/` | 기억 MCP 서버와 도구(기억, 주요 현안, 위임) |
| `hooks/` | 훅: 훅 실행(`run-hook.ts`), 세션 시작 글, 질문마다 붙는 알림 목록(`prompt-notices.ts`)과 기억 주입·컨텍스트 크기 알림 |
| `session-continuity/` | DB로 만드는 상황판(`situation-board.ts`), 새 세션 첫 질문에 붙이기, 세션 이관 |
| `staff/` | 반복 일 담당자(`memory-consolidation.json` 기억 정리, `memory-review.json` 정리 검수): 공급자·모델·추론 수준·허용 도구를 담당자 파일 한 곳에 두고(`staff.ts`), 띄우기와 실행 기록 |
| `mistake-guards/` | 실수 막기 장치(기능 `mistake-guards`): Stop 훅의 답 검사(`stop-guard.ts`, `answer-checks.ts`), 지어낸 말 목록, 폴더 위치 막기, 되풀이 알림 |
| `phone-push/` | 끝 알림(기능 `phone-push`): 답의 첫 줄을 ntfy 서버로 보냄(`ntfy.ts`) |
| `dashboard/` | 대시보드(기능 `dashboard`): 자료 모으기, 웹 서버, 결과물 읽기 전용 보기, 설정(`this-secretary.local.json`의 `dashboard` 키), "상태" 글 |
| `idle/` | 쉬는 시간 작업, 뒤에서 도는 일 기록, run-job 부르기 |
| `usage/` | 사용량 파일, 사용량 조회기와 조회할 공급자 고르기(기능 `usage-poll`, `this-secretary.local.json`의 `usage-poll` 키), 일을 보낼 구독 고르기와 질문마다 붙는 사용량 줄(기능 `multi-subscription`), "90% 넘어도 진행" 풀기 |
| `workspace/` | 작업 공간 폴더·규칙 글, 스킬 링크(`skill-links.ts`), 돌고 있는 업무의 모니터링 확인 |
| `setup/` | 설치 상태 점검(`setup-check.ts`, 항목 `check-items.ts`, Windows 조회), 기능 목록(`features.ts`), 한 PC의 다른 비서 설정 가리기(`other-secretaries.ts`), 배포판 파일 목록 `release-files.json` 읽기(`release-files.ts`), 공간 옆 보조 폴더(`aux-folders.ts`) |

## 개발

```bash
npm test                    # 테스트
npm run typecheck           # 타입 검사
node src/cli.ts memory-stats # 현황
node src/cli.ts setup-check # 설치 상태 점검 (세션 시작 안내와 같은 결과, 안 쓸 항목은 --skip <id>)
node src/cli.ts skill-links # 스킬 위치 고치기 (.claude/skills → .agents/skills 링크, 옛 skills/ 옮기기, --dry-run은 보기만)
node src/cli.ts db-backup   # backups/ 에 스냅샷 (VACUUM INTO)
```
