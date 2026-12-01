# 비서 깨우기 (`notice-wake`, 처음부터 켜짐)

비서 알림 표(`secretary_notices`)에 깨우기 줄이 들어오면(업무 모니터링·기다리기를 띄운 비서 세션이 이미 꺼진 뒤 나온 결과 등) 짧은 `claude -p`(Haiku, 도구는 ListAgents·SendMessage만)를 띄워, 가장 최근에 활동한 비서 세션에 `[비서 알림 #번호]` 한 줄을 넣는다. 두 번째 구독을 붙였으면(`subscription add`) 모든 구독 계정의 비서 세션 가운데 가장 최근에 대화한 세션을 고르고, 보내는 `claude -p`를 그 세션이 속한 계정의 설정 폴더로 띄운다. 깨어난 비서의 질문 훅이 그 줄의 내용을 붙이고, 비서가 답한다. 깨울 때마다 그 계정의 Haiku 한 번과, 깨운 비서 세션이 대화 전체를 한 번 읽는 만큼 사용량을 쓴다. 그 계정의 사용량 정지 장치(90%)가 걸려 있으면 띄우지 않고, 쉬는 시간 작업이 사용량이 풀린 뒤 한 번 더 보낸다.

## 켜는 순서

1. `features.json`의 `notice-wake`를 `"enabled": true`로.
2. 따로 설치할 것은 없다. 보내는 Haiku는 `workspaces\_run-job-home` 폴더에서 돈다(없으면 `node src/cli.ts workspace-aux-folders`).

## AGENTS.md에 넣을 글

없음(질문 훅이 붙이는 `<secretary-notice>` 안내만 따른다).

## 끄는 순서

1. `features.json`의 `notice-wake`를 `"enabled": false`로.
2. 그 뒤로 깨우기 줄은 비서를 깨우지 않고, 폰 통로(`phone-push`를 켰으면)와 다음 질문의 `<secretary-notice>`로만 알린다.
