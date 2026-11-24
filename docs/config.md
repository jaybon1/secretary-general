# 설정 (환경변수)

| 변수 | 기본 | 의미 |
|---|---|---|
| `SECRETARY_<번호>_DIR` | (README 설치 6번에서 등록) | 비서 폴더. 번호는 이 비서의 고유 번호(`.secretary-id`, 대문자). 비서 폴더 밖 도구가 `bin/`을 찾는 데 쓴다(작업 공간 도구는 공간의 `secretary-link.local.json`을 먼저 본다). |
| `SECRETARY_DB` | `./secretary.db` | DB 파일 경로 |
| `SECRETARY_WORKSPACE_ROOT` | 비서 폴더 옆 `workspaces` | 위임 업무 폴더를 만들 위치 |
| `SECRETARY_KEYS_DIR` | `%USERPROFILE%\.secretary\keys` | 키 파일 폴더(다른 공급자를 켤 때) |
| `SECRETARY_PROFILE_MAX_TOKENS` | 2000 | 프로필 상한 |
| `SECRETARY_AUTO_RECALL_TOKENS` | 2500 | 매 턴 자동 주입 상한 |
| `SECRETARY_RECALL_TOKENS` | 4000 | `recall` 도구 기본 예산 |
| `SECRETARY_TZ` | `Asia/Seoul` | 시각을 보여 줄 시간대 (저장은 항상 UTC) |
| `SECRETARY_SEMANTIC_SEARCH` | (켜짐) | `off`면 의미 검색을 끄고 단어 검색만 쓴다 |
| `SECRETARY_SETUP_CHECK` | (켜짐) | `off`면 세션 시작 설치 상태 점검과 질문마다의 알림을 끈다 |
| `SECRETARY_SEMANTIC_SEARCH_IDLE_MIN` | 60 | 비서 서버가 꺼져 있을 때 켜진 의미 검색 서버가 요청 없이 기다리다 꺼지는 시간(분). 비서 서버가 떠 있으면 의미 검색 서버는 비서 서버와 함께 계속 떠 있다가 서버가 꺼지면 따라 꺼진다(이 값은 쓰이지 않는다) |
| `SECRETARY_SEMANTIC_SEARCH_MODEL_DIR` | `./models` | 임베딩 모델 파일을 받아 두고 찾는 폴더 |
| `SECRETARY_SEMANTIC_SEARCH_MODEL_REPO` | `jaybon1840/BGE-m3-ko-onnx` | 모델 파일이 없거나 깨졌을 때 다시 받는 허깅페이스 저장소 |
