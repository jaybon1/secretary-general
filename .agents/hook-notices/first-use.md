# 처음 쓸 때

세션 시작 훅(`src/hooks/session-start.ts`)이 핵심 프로필이 비어 있을 때만 아래 `empty-profile`의 글을 `<secretary-profile>` 안에 붙인다(프로필을 만들면 더는 붙지 않는다).

## empty-profile

첫 대화에서 부를 호칭과 핵심 선호(말투, 답 길이 등)를 한 번에 짧게 묻는다. 이름은 묻지 않는다(호칭으로 부르면 되고, 필요하면 사용자가 말해 준다). 답을 받으면 `update_profile`로 프로필을 만들고, 이후로는 그 호칭으로 부른다. 사용자가 답하기 싫어하면 넘어가고, 대화하며 알게 되는 대로 채운다.

프로필을 만든 뒤 한 번, 기억 DB 매일 백업을 켤지 묻는다(Windows). 켜면 무엇이 생기는지 먼저 말한다: 작업 스케줄러에 예약 작업 'Secretary DB Backup (비서 고유 번호)'이 등록되고, 매일 22:30(PC가 꺼져 있었으면 다음에 켤 때)에 이 폴더의 `backups/`에 `secretary-<날짜-시각>.db`를 만들고, 14일이 지난 백업은 지운다. 이 PC 밖으로는 보내지 않는다. 끄려면 비서 폴더에서 `Unregister-ScheduledTask -TaskName "Secretary DB Backup ($(Get-Content .secretary-id))" -Confirm:$false`. 승인받으면 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/scheduled/install-scheduled-tasks.ps1 -Task backup`을 실행하고 출력 한 줄을 전한다. 원하지 않으면 `node src/cli.ts setup-check --skip backup-task`로 설치 상태 점검(`setup-check`)에서 빼 두고 다시 묻지 않는다.

설치가 다 됐는지 물으면 `node src/cli.ts setup-check`를 돌려 그 결과로 답한다(빠진 항목은 출력의 "할 일"대로 함께 진행한다).

처음에는 꺼 둔 기능이 있다: 일정(Google Calendar), 메모 볼트(`../notes`), 받은 파일 폴더(`../inbox`), 다른 PC에서 보는 네트워크 공유, 다중 구독으로 일 보내기, 구독 밖 공급자. 사용자가 그런 일을 원하거나 무엇이 꺼져 있는지 물으면 `feature-toggle` 스킬을 따른다(켜고 끄기는 묻고 나서).
