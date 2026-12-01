# 다중 구독으로 일 보내기 (`multi-subscription`)

Claude 구독이 둘 이상일 때(계정 a = 비서 대화용, 다른 구독 = 일 맡기기용) 쓴다. 켜면 매 질문에 모든 구독의 5시간 사용률과 일을 보낼 계정이 한 줄(`<secretary-usage>`)로 붙고, run-job·업무 세션이 그 계정으로 돈다(보낼 구독이 모두 90% 이상이면 그 줄이 다른 계정·공급자로 돌릴지 먼저 묻게 한다). 보낼 계정은 계정 a 밖의 구독 중 5시간 사용률이 가장 낮은 것이다(5시간·주간 사용량이 90%를 넘은 계정은 빼고, 아직 조회 기록이 없는 계정은 다른 계정에 기록이 없을 때만). 계정 a는 대화용이라 아끼고, 보낼 계정은 다 써도 된다. a가 다 차면 보낼 계정으로 비서 서버를 따로 띄워 대화를 이어 갈 수도 있다. 구독마다 요금이 든다.

구독은 `node src/cli.ts subscription add`로 붙이고 `node src/cli.ts subscription remove`로 뗀다. 어떤 AI를 붙일 수 있는지는 AI 종류 정의 `scripts/lib/cli-types.json`에 있다(Claude 구독 `claude-subscription`, ChatGPT 구독 `codex-cli`, GitHub Copilot `copilot-cli`, Google Antigravity `antigravity-cli`). 사용량을 조회할 수 없는 종류(`usage`가 `none`)는 auto 고르기에서 빠지고, Claude Code가 아닌 종류(`runner`가 `other-cli`)는 run-job에서만 돈다(기능 `external-providers`).

## 켜는 순서

보낼 계정마다 1·2를 한다. 이름은 `subscription-<x>`로 짓는다(`<x>`는 영어 소문자 한두 글자, 예: 둘째 계정 `subscription-b`). 화면에는 "계정 <x>"로 보인다(`--label`을 주면 그 이름).

1. 비서가 붙이기 명령을 돌린다. 개인정보를 그 구독에 보내도 되는지(`--personal-data`)는 사용자에게 먼저 묻는다(구독·자기 유료 계정은 보통 `true`, 무료 플랜은 `false`. 안 주면 `false`로 적힌다).
   ```
   node src/cli.ts subscription add subscription-<x> --cli claude-subscription --personal-data true
   ```
   명령이 한꺼번에 하는 일: `scripts/lib/providers.json` 항목, 키 폴더(`%USERPROFILE%\.secretary\keys`)의 `subscription-<x>.env`(설정 폴더 환경변수 한 줄, 예: `CLAUDE_CONFIG_DIR=%USERPROFILE%\.claude-<x>`)와 키 폴더 README 표 줄, 사용량 조회 목록(`this-secretary.local.json`의 `usage-poll`을 골라 두었을 때, 조회가 되는 종류만), 사용량 정지 장치 설치(Claude 종류). 그 설정 폴더에는 MCP·스킬을 넣지 않는다(run-job이 필요한 것만 붙인다).
2. 사용자가 할 일(그 계정 로그인): 명령이 마지막 줄에 낸 로그인 명령(예: `$env:CLAUDE_CONFIG_DIR="<그 폴더>"; claude auth login; Remove-Item env:CLAUDE_CONFIG_DIR`)을 이 PC의 일반 PowerShell에서 실행하고, 열리는 브라우저에서 **그** 계정으로 로그인한다. 그 계정으로 비서 서버도 띄울 거라면(아래 6), 이어서 명령이 낸 `claude remote-control --spawn=same-dir` 줄도 사용자가 한 번 실행해 새 설정 폴더의 폴더 신뢰와 Remote Control 동의를 마친다(안 하면 숨긴 서버가 그 질문에서 멈춰 계속 다시 켜진다).
3. `scripts/lib/providers.json`의 `"default"`를 바꾼다(업무 세션·run-job이 그 공급자로 돈다. 비서 대화와 쉬는 시간 작업은 그대로 a):
   - 보낼 계정이 하나면 그 이름(`"subscription-<x>"`).
   - 둘 이상이면 `"auto"`: 업무 세션·run-job을 시작할 때마다 위 규칙으로 가장 여유 있는 계정을 골라 그 계정으로 돈다(`<secretary-usage>` 줄과 같은 규칙, `node src/cli.ts subscription-pick`가 지금 고를 계정을 알려 준다). 보낼 계정으로 띄운 비서 대화(아래 6)에서 맡기면 그 계정으로 돈다. 특정 계정으로 돌리려면 `-Provider subscription-<x>`처럼 준다. `"auto"` 대신 한 계정 이름을 두면 그 계정으로만 돌고, 다른 계정이 더 여유 있으면 `<secretary-usage>` 줄이 `-Provider`를 주라고 알린다.
4. `features.json`의 `multi-subscription`를 `"enabled": true`로. AGENTS.md는 그대로 둔다(무엇을 run-job으로 넘길지는 `### 공급자`의 "비싼 작업은 run-job으로" 줄이 사용량과 상관없이 정한다).
5. 확인: `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/usage/usage-query.ps1`이 모든 계정 사용량을 적는지, `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/run-job/run-job.ps1 -Model haiku -New -Prompt "확인이라고만 답하라"`가 보낼 계정으로 도는지(출력 첫 줄의 공급자와 `~/.secretary/usage/subscription-<그 계정 메일의 @ 앞>.json`) 본다.
6. (선택) 계정 a가 다 찼을 때 보낼 계정으로 비서 대화를 열 서버: `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/remote-server/server-control.ps1 -Action restart -Provider subscription-<x>`(서버 이름 '비서-<x>'). 바탕화면 바로가기로 두려면 대상에 `conhost.exe --headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<비서 폴더>\bin\server-control.ps1" -Action restart -Provider subscription-<x> -Now -Notify`를 쓴다.

## 구독 하나를 뗄 때

1. 그 이름이 `providers.json`의 `"default"`면 먼저 다른 공급자(예: `"subscription"`이나 `"auto"`)로 바꾼다(그대로면 명령이 멈춘다).
2. 비서가 미리보기를 돌려 지울 곳을 사용자에게 보여 주고 승인받는다: `node src/cli.ts subscription remove subscription-<x>`. 지울 곳: `providers.json` 항목, 키 파일과 키 폴더 README 줄, 사용량 조회 목록, `~/.secretary/usage`의 그 계정 사용량 파일(같은 로그인을 쓰는 다른 공급자가 있으면 둔다), 비서 서버 기록 폴더 `logs/server-<x>`, 기록 폴더 `state`의 업무 세션·run-job 재사용 기록, 그 서버를 켜는 바탕화면 바로가기. 그 계정의 설정 폴더(대화 기록·로그인)는 지우지 않는다. 다른 작업 공간에서 그 키 파일을 부르는 곳은 목록으로만 알려 준다(고칠지는 그 공간의 일로 따로 정한다).
3. 승인받으면 `--yes`를 붙여 다시 돌린다. 구독 해지는 사용자가 그 서비스에서 한다.

## 끄는 순서

`"enabled": false`로 하고, `providers.json`의 `"default"`를 `"subscription"`으로 되돌린다(붙인 구독 항목과 키 파일, 그 계정들의 로그인은 그대로 둔다. 아주 떼려면 위 "구독 하나를 뗄 때"). 보낼 계정으로 띄운 서버가 있으면 그 창을 닫는다.
