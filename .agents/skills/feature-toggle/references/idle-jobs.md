# 쉬는 시간 작업 (`idle-jobs`, 처음부터 켜짐)

예약 작업 'Secretary Idle Jobs (비서 고유 번호)'가 5분마다 `node src/cli.ts idle-jobs`를 돌린다(관리자 권한 필요 없음). 정리 안 된 대화가 60건 이상이고, 30분 멈췄거나 가장 최근 비서 답이 "다음 행동 및 순서: 없음"으로 끝나고 그 뒤 새 질문이 없으면 기억 정리를 돌린다. 같은 구독의 Haiku로 돌아 그만큼 사용량을 쓴다. 업무 장부도 본다(모델 없음): 진행·사용자 차례인데 오래 이력이 없는 업무(기본 진행 24시간, 사용자 차례 72시간)를 비서 알림으로 알리고, 회차가 연달아 실패한 업무(기본 3번)는 알린 뒤 사용자 차례로 바꾸고, 하위가 모두 끝났는데 진행·사용자 차례로 남은 상위 업무는 상태마다 한 번 알린다. 기준값은 `src/idle/work-checks.json`. 사용자가 넣은 정기 업무(`node src/cli.ts regular-job`, 목록은 `this-secretary.local.json`의 `idle-jobs` 키, 쓰는 법은 `docs/usage.md` "정기 업무")도 일마다 정한 주기로 따로 띄워 돌린다. 기록: `%USERPROFILE%\.secretary\<비서 고유 번호>\logs\idle-jobs.log`.

## 켜는 순서(설치 때 이미 했으면 건너뜀)

1. `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/scheduled/install-scheduled-tasks.ps1 -Task idle-jobs`
2. `features.json`의 `idle-jobs`가 `"enabled": true`인지, AGENTS.md `## 정리` 절의 첫 항목이 아래 글로 시작하는지 본다.

## AGENTS.md에 넣을 글

```
- 기억 정리는 쉬는 시간에 자동으로 돈다.
```
(`## 정리` 절 첫 항목의 첫 문장이다. 처음부터 들어 있다. 언제 도는지(정리 안 된 대화 60건 이상 + 30분 대화 없음이나 "다음 행동 및 순서: 없음" 답 뒤, 예약 작업 'Secretary Idle Jobs (비서 고유 번호)')는 `consolidate` 스킬과 `.agents/hook-notices/other-situations.md`에 있다.)

## 끄는 순서

1. 비서 폴더에서 `Unregister-ScheduledTask -TaskName "Secretary Idle Jobs ($(Get-Content .secretary-id))" -Confirm:$false`
2. `"enabled": false`. AGENTS.md `## 정리` 절 첫 항목의 "기억 정리는 쉬는 시간에 자동으로 돈다. `/consolidate`도 같은 정리 담당을"을 "`/consolidate`로 기억을 정리한다(정리 대기 대화가 많다는 안내가 오면 제안한다). 정리 담당을"으로 바꾼다.
3. 그 뒤로 기억 정리는 `/consolidate`로 한다(상황판은 쉬는 시간 작업과 상관없이 새 세션 첫 질문 때 프로그램이 만든다). 업무 장부 점검(멈춘 업무, 연달아 실패한 업무, 하위가 다 끝난 상위 업무 알림)과 정기 업무는 돌지 않는다(정기 업무 목록은 남고, `regular-job run <이름>`으로 한 번씩 돌릴 수는 있다). `/consolidate`는 쉬는 시간 작업과 상관없이 같은 정리 담당(`src/staff/memory-consolidation.json`)을 뒤에서 띄우고, 결과는 "기억 정리 확인"으로 본다.
