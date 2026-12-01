# 바깥 일 멈춤 장치 (`outward-gate`, 처음부터 켜짐)

되돌릴 수 없는 바깥 일(보내기: 메일·메시지, 게시: SNS·사이트 글, 올리기: git push·파일 업로드, 지우기: 바깥 서비스의 것, 결제)을 업무마다, 갈래·대상마다 '바로'/'멈춤'으로 정하고, 정해지지 않은 것은 PreToolUse 훅(`src/outward-gate/hook.ts`)이 막는다. "초안만 쓰라"고 했는데 메일이 보내지는 것처럼, 규칙이 있어도 실행하는 순간에 멈추는 장치가 없어 생기는 일을 막으려는 것이다. 새 업무와 처음 보는 대상은 늘 멈추고 사용자 확인을 받는다.

- 훅이 보는 것: 이름에 send·reply·post·publish·upload·delete·pay 같은 말이 든 MCP 도구(get·list·read로 시작하면 아님, 대상은 받는 주소·채널 같은 인자), `git push`(대상: 원격 저장소, 이 PC 안 폴더로의 push는 아님), `gh api` 쓰기 요청(-X POST/PATCH/PUT/DELETE, -f/-F 몸이 있는 기본 POST, graphql은 mutation만)과 `gh issue·pr·release` 만들기·댓글·합치기·지우기(대상: 저장소), `curl`·`wget`·`Invoke-RestMethod` 쓰기 요청(대상: 도메인, localhost는 아님), 패키지 게시·배포 명령, Ego Lite 스크립트(`ego-browser nodejs`, 스크립트 파일도 읽는다)의 보내기·발송·전송·게시·등록·결제·삭제·send·submit·publish·pay·delete 버튼 누르기(대상은 비워 둔다). 읽기(GET, git fetch·pull, 페이지 읽기)는 막지 않는다. 훅은 명령 글만 보므로 화면 안의 확인창 버튼은 놓칠 수 있다(규칙 글이 "확인창이 뜨면 누르지 말고 멈추고 묻는다"를 함께 둔다).
- 규칙 하나는 갈래 + 대상(비우면 그 갈래 전체) → 바로/멈춤. 업무 행의 meta(`outward_rules`)와 공간 기본값(`workspaces.outward_rules`)에 둔다. 찾는 순서는 지금 업무 → 상위 업무들 → 그 업무의 공간 기본값이고, 같은 자리에서는 대상이 적힌 규칙이 먼저, 어디에도 없으면 멈춤이다. 다른 공간의 비슷한 업무에 규칙을 저절로 옮기지 않는다.
- 지금 업무는 확실한 연결로만 찾는다: 업무 세션은 `works.session_ref`, run-job은 `run-job.ps1 -Work <업무 번호>`, 비서 세션(서브에이전트 포함)은 `outward_gate`의 `focus`. 못 찾으면 멈춘다.
- 비서 MCP 도구 `outward_gate`: `allow_once`(사용자 말을 그대로 인용, 프로그램이 최근 사용자 말에 그 인용이 있는지 확인한 뒤 그 업무의 맞는 다음 한 번만 통과, `remember`면 "다음부터 이 대상은 바로" 규칙), `set_rule`·`remove_rule`(풀어 주는 쪽은 사용자 말 인용 필수), `show`, `focus`. 허용·규칙 바꿈은 업무 이력(`work_events`)의 `바깥 일`로 남는다. 업무 세션의 기억 서버에는 이 도구가 없다.
- 훅이 모르는 바깥 일 명령(사용자의 메일 CLI, 시험용 가짜 보내기 스크립트 등)은 `this-secretary.local.json`의 `outward-gate` 키에 `{ "commands": [{ "match": "<명령 줄에 든 글>", "kind": "보내기", "targetArg": "--to" }] }`로 더한다(예시 `this-secretary.local.example.json`).

## 켜는 순서(설치 때 이미 켜져 있으면 건너뜀)

1. `features.json`의 `outward-gate`를 `"enabled": true`로.
2. AGENTS.md `## 일하는 순서와 확인`의 "git 기록 고쳐 쓰기" 줄 아래에 아래 글을 넣는다.
3. 새 세션(`/clear`)부터 쓰인다(비서 MCP 서버가 다시 떠야 `outward_gate`가 보인다). 업무 세션·run-job은 새로 띄우는 것부터 훅이 붙는다.

## AGENTS.md에 넣을 글

`## 일하는 순서와 확인`의 "git 기록 고쳐 쓰기" 줄 아래:
```
- 바깥 일 멈춤: 되돌릴 수 없는 바깥 일(보내기·게시·올리기·지우기·결제)은 훅이 업무마다 정한 규칙대로 막거나 통과시킨다. 훅이 막으면 다른 명령·스크립트·브라우저로 같은 일을 하지 않고 사용자에게 묻는다(막힌 것은 사용자가 아직 확인하지 않은 일이기 때문이다). 물을 때는 "다음부터 이 대상은 바로 할까요?"를 함께 묻고, 하라는 답을 받으면 `outward_gate`의 `allow_once`에 그 사용자 말을 그대로 넣어 한 번 허용한다(다음부터 바로라고 하면 `remember`). 비서가 직접 하는 업무에서 바깥 일을 하기 전에는 `outward_gate`의 `focus`로 지금 업무를 알린다. 화면에 확인창(보내시겠습니까 등)이 뜨면 누르지 않고 멈추고 묻는다(훅은 명령 글만 보므로 브라우저 안의 버튼은 놓칠 수 있다).
```

## 끄는 순서

1. `features.json`의 `outward-gate`를 `"enabled": false`로. 훅이 모든 호출을 그냥 통과시키고, 새로 띄우는 업무 세션의 폴더 훅은 git push·게시·업로드·배포를 예전처럼 늘 막는다. 비서 MCP 서버를 다시 띄우면 `outward_gate`가 목록에서 빠진다.
2. AGENTS.md에서 위 글을 뺀다.
3. 적어 둔 규칙(업무 meta, 공간 칸)과 이력은 DB에 그대로 남는다. 지우려면 따로 묻는다.
