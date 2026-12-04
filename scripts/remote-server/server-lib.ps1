# 비서 서버(remote-server.ps1)·서버 다루기(server-control.ps1)가 함께 쓰는 함수. lib/common.ps1 다음에 dot-source 한다.

# 비서 서버(remote-server.ps1) 창 명령줄의 -Provider 값. 계정 a 서버는 ''.
# 같은 규칙이 TS 쪽(설치 상태 점검, 구독 떼기)에도 있다(src/core/server-sessions.ts의 argProvider·serverWindows). 고치면 둘 다 고친다.
function Get-ArgProvider([string]$commandLine) { if ($commandLine -match '-Provider\s+"?([\w.-]+)') { $Matches[1] } else { '' } }

# 이 비서 폴더의 remote-server.ps1을 돌리는 명령줄인가. 옛 자리(scripts\ 바로 아래, scripts\server\)에서 뜬 서버 창도 같은 창으로 본다
# (옮긴 뒤 처음 다시 켤 때 옛 창을 찾아 끄게). TS 쪽 짝: src/core/server-sessions.ts serverWindows.
function Test-ServerScriptCommand([string]$commandLine) {
  $commandLine -match ([regex]::Escape("$ScriptsDir\") + '((remote-)?server\\)?remote-server\.ps1')
}

# 비서 서버의 계정 이름: -Provider 없음 → a, subscription-<x> → <x>.
function Get-ServerAccount([string]$provider) { if ($provider) { $provider -replace '^subscription-', '' } else { 'a' } }

# 비서 서버 이름(앱 목록에 보이는 이름, remote-control --name): 계정 a는 '비서', 다른 계정은 '비서-<x>'. TS 쪽 짝: src/core/provider-accounts.ts serverName.
function Get-ServerName([string]$provider) { if ($provider) { "비서-$(Get-ServerAccount $provider)" } else { '비서' } }

# 비서 서버 기록 폴더. 이 비서의 기록 폴더(~/.secretary/<고유 번호>/logs, common.ps1 Get-SecretaryLogDir) 안에 계정마다 따로 둔다(server-a, server-<x>).
function Get-ServerLogDir([string]$provider) { Join-Path (Get-SecretaryLogDir) "server-$(Get-ServerAccount $provider)" }

