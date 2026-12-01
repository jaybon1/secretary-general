# 일정 → Google Calendar (`calendar`)

대화에 날짜가 있는 일(약속, 예약, 마감, 기념일)이 나오면 비서가 묻지 않고 Google Calendar에 넣는다. claude.ai의 Google Calendar 커넥터를 쓴다(이 PC에 따로 설치하는 것 없음, 비용 없음). 절차는 `calendar` 스킬(켜져 있으면 `.agents/skills/calendar/SKILL.md`, 꺼져 있는 동안은 `.agents/skills-off/calendar/SKILL.md`).

## 세 방법과 추천 기준

Google Calendar를 쓰는 방법은 셋이다. 쓰임새에 맞는 가장 간단한 것을 고른다. 셋은 함께 써도 된다.

| 쓰임새 | 방법 | 사용자가 할 준비 | 할 수 있는 것 |
|---|---|---|---|
| 비서가 대화에서 일정을 넣고 보기만 | claude.ai Google Calendar 커넥터(가장 간편) | 앱 설정에서 커넥터 연결 한 번 | 비서 대화에서 넣기·고치기·보기. 프로그램(예약 작업, 스크립트)은 못 쓴다 |
| 프로그램이 일정을 읽기만(할 일 요약의 일정 칸, 스크립트) | iCal 비밀 주소 | 캘린더 설정에서 비밀 주소를 복사해 키 파일에 넣기 | 읽기만. Google Cloud가 필요 없다 |
| 프로그램이 일정을 쓰기까지(넣기·고치기) | OAuth 로그인 프로그램(`node bin/google-calendar-oauth.mjs`) | Google Cloud에서 Personal mode 앱 만들기, 브라우저에서 승인 한 번 | 읽고 쓰기 |

- 사용자가 어느 쪽인지 말하지 않았으면 비서가 먼저 묻는다: 대화에서 넣고 보기만 하면 되는지, 프로그램이 일정을 읽어야 하는지, 프로그램이 일정을 써야 하는지. 답에 따라 위 표의 그 줄을 추천한다.
- 읽기만 필요하면 iCal 비밀 주소를 추천한다. OAuth는 준비가 많고(Google Cloud 프로젝트) 쓰기 권한까지 받으므로, 프로그램이 일정을 써야 할 때만 추천한다.
- 비밀 주소와 OAuth 키는 사용자가 키 폴더(`%USERPROFILE%\.secretary\keys`)의 파일에 직접 넣는다. 값은 대화에 붙여 넣게 하지 않는다(대화 원문은 DB에 저장된다).

### iCal 비밀 주소 (프로그램이 읽기만)

키 파일과 설정 키는 할 일 요약 안내(`references/todo-summary.md`의 "일정")를 따른다: 키 폴더의 파일에 `GOOGLE_CALENDAR_ICAL_SECRET_ADDRESS=<주소>`, `this-secretary.local.json`의 `todo-summary` 키에 `"calendarKeyFile"`. 비밀 주소는 Google Calendar 웹의 설정 → 그 캘린더 → "캘린더 통합"의 "iCal 형식의 비밀 주소"다. 이 방법은 `calendar` 기능을 켜지 않아도 된다.

### OAuth (프로그램이 쓰기까지)

`calendar` 기능을 켠 뒤(아래 "켜는 순서") 이 준비를 한다. 범위는 일정 읽고 쓰기(`calendar.events`)다.

1. 사용자가 할 일: Google Cloud Personal mode 시작 페이지 `https://console.cloud.google.com/auth/overview/personal`에서, 캘린더를 쓸 Google 계정으로 로그인해 프로젝트를 새로 만든다. Personal mode 앱은 만든 계정만 승인할 수 있고, 앱 검증·"확인되지 않은 앱" 경고 화면·테스트 사용자의 7일 토큰 만료가 없다(Google 도움말 `https://support.google.com/cloud/answer/15544987`). Personal mode는 프로젝트를 만들 때 한 번 고르고 나중에 바꿀 수 없다. 회사 Google Workspace 계정이면 관리자 설정이 더 필요할 수 있다.
2. 사용자가 할 일: OAuth 클라이언트를 만들 때 앱 종류를 **Desktop app**으로 고르고, 만든 뒤 뜨는 창에서 **Download JSON**을 누른다. 창을 닫으면 client secret을 다시 받을 수 없다(그때는 클라이언트를 새로 만든다).
3. 사용자가 할 일: 받은 JSON을 키 폴더에 키 이름 규칙대로 옮긴다. 예: `google-calendar-oauth-client-<계정>-<앱이름>.json`(키 폴더 `README.md`의 이름 규칙).
4. 사용자가 할 일: API 라이브러리 `https://console.cloud.google.com/apis/library`에서 같은 프로젝트를 고르고 **Google Calendar API**를 찾아 "사용"을 누른다.
5. 비서가 할 일: `this-secretary.local.json`에 `calendar` 키를 넣는다(예시는 `this-secretary.local.example.json`). `"oauthClientFile"`은 3의 파일 이름, `"oauthTokenFile"`은 로그인이 쓸 파일 이름(예: `google-calendar-oauth-token-<계정>-<앱이름>.json`).
6. 비서가 할 일: 사용자가 브라우저 앞에 있다고 한 뒤 `node bin/google-calendar-oauth.mjs login`을 돌린다. 브라우저가 열리면 사용자가 1의 계정으로 승인한다(5분 안에). 브라우저가 안 열리면 출력된 주소를 사용자에게 준다. 로그인이 refresh token을 토큰 파일에 쓴다.
7. 비서가 할 일: `node bin/google-calendar-oauth.mjs check`로 다가오는 일정 몇 개를 읽어 연결을 확인한다.

다른 프로그램은 `node bin/google-calendar-oauth.mjs token`(access token 한 줄, `--json`이면 만료 시각도)으로 토큰을 받아 Google Calendar API를 부른다. Node 프로그램은 `bin/google-calendar-oauth.mjs`의 `getAccessToken()`을 import해도 된다. `token`이 "login을 다시 해 주세요"로 실패하면(토큰이 취소됨) 6부터 다시 한다.

## 켜는 순서

1. 사용자가 할 일: claude.ai(또는 Claude 앱) 설정의 커넥터에서 Google Calendar를 연결한다. 이 세션에 `mcp__claude_ai_Google_Calendar__list_events` 같은 도구가 보이면 된 것이다(안 보이면 새 세션에서 다시 본다).
2. `features.json`의 `calendar`를 `"enabled": true`로.
3. 비서 폴더에서 `node src/cli.ts skill-links`를 돌려 꺼져 있는 동안 `.agents/skills-off/calendar/`에 있던 스킬 폴더를 `.agents/skills/calendar/`로 옮긴다(어느 CLI도 `.agents/skills-off`는 읽지 않아, 꺼져 있는 동안 비서가 이 스킬을 스스로 부르지 않았다).
4. 아래 글을 AGENTS.md의 `## 브라우저 작업` 절 바로 앞에 넣는다.
5. 시험: 사용자에게 알리고 `list_events`로 오늘 일정을 한 번 읽어 연결을 확인한다(넣지는 않는다).
6. 프로그램이 일정을 써야 하면 위 "OAuth" 준비를 이어서 한다.

## AGENTS.md에 넣을 글

```
## 일정 → Google Calendar (자동)

사용자가 날짜가 있는 일(약속, 예약, 마감, 기념일 등)을 말하면 묻지 않고 그 자리에서 Google Calendar에 넣는다. 절차는 `calendar` 스킬을 불러 따른다.
```

## 끄는 순서

`"enabled": false`, AGENTS.md에서 위 절을 빼고, `node src/cli.ts skill-links`로 `calendar` 스킬 폴더를 `.agents/skills-off/calendar/`로 옮긴다(고친 내용은 폴더째 함께 간다). 캘린더의 일정과 커넥터 연결은 그대로 둔다. OAuth 키 파일과 `calendar` 키도 지우지 않는다(꺼져 있는 동안 OAuth 프로그램은 키를 읽지 않는다). 지우려면 따로 묻는다.
