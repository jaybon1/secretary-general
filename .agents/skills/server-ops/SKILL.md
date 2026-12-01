---
name: server-ops
description: 비서 서버 다시 켜기·서버 창 보이기/숨기기·서버 기록 보기, 쉬는 시간 작업(기억 정리·업무 장부 점검)이 도는지 보기와 지금 한 번 돌리기, 주기가 있는 감시를 정기 업무로 넣기·고치기·끄기, 그리고 사용자가 "상태"라고 할 때 비서 상황 대시보드를 요약하는 절차.
---

# 비서 서버와 상태

## 서버 다루기
비서 서버 다시 켜기·창 보이기/숨기기·기록 보기 요청에는 `scripts/remote-server/server-control.ps1`을 쓴다(서버 기록 폴더는 `%USERPROFILE%\.secretary\<비서 고유 번호>\logs\server-<계정>`, 기본 계정 a면 `server-a`). 다시 켜면 그 서버 안의 비서 세션이 끊기고 4분쯤 뒤 연결되니 먼저 알린다.

사용자에게 서버를 다시 켜 달라고 할 때는 "비서 세션을 모두 보관해 주세요. 5분쯤 뒤 서버가 다시 켜지며 새 비서 세션이 하나 생기니 그 세션을 이용해 주세요"라고 안내한다. 서버 창이 숨겨져 있어 사용자가 직접 다시 켜기 어렵고, 서버를 지켜보는 `remote-server.ps1`이 그 서버의 비서 세션이 1분 넘게 0개면 서버를 다시 켜기 때문이다. 이 방법은 서버만 다시 켜고 지켜보는 창은 그대로 두어 환경변수를 새로 읽지 않으니, 환경변수를 새로 읽혀야 할 때는 비서가 `server-control.ps1 -Action restart`를 돌린다.

## 쉬는 시간 작업
예약 작업 'Secretary Idle Jobs (비서 고유 번호)'가 5분마다 `node src/cli.ts idle-jobs`를 돌려 기억 정리와 업무 장부 점검을 돌린다(비서 예약 작업 이름 끝 괄호는 비서 폴더 `.secretary-id`의 번호다). 도는지 볼 때는 이 비서의 기록 `%USERPROFILE%\.secretary\<그 번호>\logs\idle-jobs.log` 끝부분과, 비서 폴더에서 `Get-ScheduledTaskInfo -TaskName "Secretary Idle Jobs ($(Get-Content .secretary-id))"`를 본다. 없으면 `scripts/scheduled/install-scheduled-tasks.ps1 -Task idle-jobs`로 다시 등록한다(묻고 나서). 예약 작업을 기다리지 않고 지금 한 번 돌릴 때는 비서가 직접 비서 폴더에서 `node src/cli.ts idle-jobs`를 돌린다(기억 정리만 바로: `node src/cli.ts memory-consolidation`, 뒤에서 띄우고 바로 끝내려면 `--detach`를 더한다. 이미 도는 정리가 있으면 새로 띄우지 않는다). 정리 담당의 실행 기록은 `workspaces\_staff\memory-consolidation\runs-<그 번호>.jsonl`에 있다. 상황판은 새 세션 첫 질문 때 프로그램이 DB에서 바로 만들어 쉬는 시간 작업이 없다(지금 판은 `node src/cli.ts situation-board-show`).

사용자가 "1시간마다 메일 확인"처럼 주기가 있는 감시를 맡기면 세션에 감시를 걸지 않고 쉬는 시간 작업의 정기 업무로 넣는다(`node src/cli.ts regular-job add <이름> --every <분> --command <실행 파일> --arg <인자>…`, 모델 단계가 필요하면 `--model`). 계정이 바뀌어도 다시 걸 일이 없고, 보고는 그때 가장 최근에 대화한 비서 세션으로 간다. 확인 명령을 새로 만들어야 하면 파일이 생기는 일이라 업무 세션에 맡긴다. 목록·마지막 회차는 `regular-job list`, 주기 바꾸기는 `regular-job set <이름> --every <분>`, 끄기·켜기·빼기는 `off`·`on`·`remove`, 지금 한 번 돌리기는 `run`이다. 확인 명령이 지킬 출력 형식은 `src/idle/regular-jobs.ts` 머리 주석에 있다.

## "상태"
"상태"라고 하면 비서 폴더에서 `node --no-warnings bin/dashboard.mjs status --text`를 돌려 짧게 요약한다(한도, 돌고 있는 업무 세션·run-job, 업무 칸반, 예약 작업. 대시보드 서버가 꺼져 있어도 돈다). 화면 주소는 `node bin/dashboard.mjs urls`가 알려 준다(대시보드 기능 `dashboard`가 켜져 있으면 비서 서버와 같이 뜬다. 설정은 `this-secretary.local.json`의 `dashboard` 키, `src/dashboard/settings.ts`). 한도에 보일 공급자는 대시보드 화면의 `/settings`에서 고르고(`this-secretary.local.json`의 `usage-poll` 키), 그 공급자 사용량은 비서 서버와 같이 뜨는 조회기(기능 `usage-poll`)가 5분마다 조회한다.
