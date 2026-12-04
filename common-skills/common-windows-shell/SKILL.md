---
name: common-windows-shell
description: Windows에서 명령·스크립트를 쓸 때 오류 없이 틀리는 곳 모음. PowerShell 5.1(.ps1의 BOM·인자와 변수의 대소문자·-File의 배열과 큰따옴표·파일 인코딩), Git Bash(경로 바꾸기·시간대), Python으로 Windows 경로·명령 줄을 만들 때(백슬래시 이스케이프). PowerShell·Git Bash 명령이나 .ps1·Python 스크립트를 쓰기 전에 읽는다.
---

# Windows 셸 주의사항

여기 적은 것은 대부분 오류 없이 결과만 틀린다(엉뚱한 폴더, 깨진 한글, 잘린 인자). 그래서 명령을 돌린 뒤 결과(파일 위치, 글자, 받은 인자)를 직접 확인한다.

## PowerShell 5.1 (Windows PowerShell, `powershell.exe`)

- 한글이 든 .ps1은 UTF-8 BOM을 붙여 저장하거나, 한글을 .ps1 안에 직접 쓰지 않고 인자로 넘긴다.
  이유: 5.1은 BOM 없는 UTF-8 .ps1을 ANSI(코드 페이지)로 읽어 한글 문자열이 깨진다.
- 파일을 쓸 때는 `Set-Content`·`Out-File`에 `-Encoding utf8`을 붙인다.
  이유: 5.1의 기본 인코딩이 한글을 깨뜨린다.
- 스크립트에서 인자(`$Target`)와 내부 변수(`$target`)를 대소문자만 다르게 쓰지 않는다.
  이유: PowerShell 변수는 대소문자를 가리지 않아 인자가 덮어써지고, 복사가 종료 0으로 끝나도 엉뚱한 폴더에 들어간다.
- 배열 인자(입력 파일 여럿 등)를 넘길 때 `powershell -File x.ps1 -Inputs "a","b"`로 부르지 않는다. `& 'x.ps1' -Inputs 'a','b'` 꼴을 임시 .ps1에 담아 그 파일을 실행한다.
  이유: `-File`은 배열을 넘기지 못해 두 경로가 한 문자열로 붙고, 받는 스크립트는 없는 파일 하나를 받는다.
- `-File`로 부를 때 인자 안의 큰따옴표는 지워진다. 공백이 든 경로를 한 인자 안에 넣을 때는 `\"C:\a b\c.mp4\"`처럼 쓴다. 여러 줄이거나 따옴표가 많은 글(지시, 메시지)은 인자로 넘기지 말고 UTF-8 파일에 써서 파일 경로로 넘긴다(받는 스크립트에 `-PromptFile` 같은 파일 인자가 있으면 그것을 쓴다).
  이유: 5.1이 `-File` 인자 안의 큰따옴표를 지우거나 글을 공백에서 쪼갠다.
- node·python 같은 바깥 프로그램의 출력을 변수·파이프·`2>&1`로 받거나 그 프로그램에 한글을 넣을 때는, 먼저 `$utf8 = New-Object Text.UTF8Encoding $false; [Console]::OutputEncoding = $utf8; $OutputEncoding = $utf8`로 맞춘다. `chcp`는 바꾸지 않는다(창이 닫힐 때까지 남아 다른 프로그램이 깨질 수 있다). Python은 `PYTHONIOENCODING=utf-8`도 준다.
  이유: 5.1은 받은 출력을 콘솔 코드 페이지(한국어 Windows는 949)로 풀고 넣는 글을 ASCII로 바꿔, UTF-8로 쓰는 node·python의 한글이 깨지거나 `?`가 된다. 화면에 바로 찍히는 출력은 깨지지 않아 놓치기 쉽다.
- 명령을 잇는 `&&`·`||`, 삼항 연산자 `?:`, `??`는 5.1에 없다. `A; if ($?) { B }`처럼 쓴다.
  이유: 5.1에서는 구문 오류로 그 줄 전체가 돌지 않는다.

## Git Bash (Windows의 bash)

- `/`로 시작하는 인자(예: `/c`, 원격 경로 `/home/...`, 다른 프로그램의 `/옵션`)를 넘길 때는 `MSYS_NO_PATHCONV=1`을 앞에 붙인다.
  이유: Git Bash가 `/`로 시작하는 인자를 Windows 경로(`C:/Program Files/Git/...`)로 바꿔 넘긴다.
- 한국시간은 `TZ=KST-9 date`나 PowerShell `Get-Date`로 확인한다.
  이유: Git Bash에는 시간대 자료가 없어 `TZ=Asia/Seoul date`가 조용히 UTC를 낸다.

## Python으로 Windows 경로·명령 줄을 만들 때

- Windows 경로는 raw 문자열(`r"E:\..."`)이나 `pathlib.Path`로 쓴다. 백슬래시 뒤 글자·숫자는 이스케이프로 바뀐다: `\0`·`\t`는 NUL·탭, `\261101`처럼 백슬래시 뒤 숫자는 8진수 문자.
  이유: `E:\<폴더>\0공통\...\tts`의 `\0`·`\t`가 NUL·탭으로 바뀌어 복사가 '경로에 잘못된 문자'로 실패했고, 경로가 조용히 다른 글자로 바뀌어 엉뚱한 폴더를 찾은 적도 있다.
- 명령 줄은 문자열 하나로 이어 붙이지 말고 인자 목록(`subprocess.run([...])`)으로 넘긴다. 파일이 많으면 명령 줄에 싣지 말고 목록 파일 하나에 써서 넘긴다.
  이유: 공백·따옴표가 든 경로가 쪼개지고, 명령 줄이 Windows 길이 한도를 넘으면 `WinError 206`으로 실패한다.
- 글을 읽고 쓸 때는 `encoding="utf-8"`(BOM이 있을 수 있는 파일은 `utf-8-sig`)을 적는다.
  이유: Windows의 Python 기본 인코딩은 코드 페이지라 한글이 깨지거나 BOM이 글 앞에 남는다.
- `python -I`(격리 모드)로 돌리는 스크립트가 한글을 출력하고 그 출력을 파일로 받으면, 스크립트 안에서 `sys.stdout.reconfigure(encoding="utf-8")`를 부른다.
  이유: `-I`는 `PYTHONIOENCODING` 같은 `PYTHON*` 환경변수를 무시해, 받은 파일이 코드 페이지(cp949)로 써져 UTF-8 도구가 못 읽는다.

## Bash 도구(에이전트가 명령을 돌리는 도구)

- 명령 끝에 `&`를 붙여 띄우면 도구는 바로 끝났다고 알려 주지만 작업은 계속 돈다. 끝을 기다려야 하면 백그라운드 명령으로 띄우거나, 결과 파일이 생길 때까지 도는 until 루프로 기다린다.
  이유: 끝난 줄 알고 다음 단계로 넘어가면 아직 없는 결과 파일을 읽는다.
