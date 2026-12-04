# -Detach로 띄운 run-job(scripts/lib/detached-job.ps1)을 기다린다. AI를 부르지 않는 단순 확인이라 기다리는 동안 토큰이 들지 않는다.
# 일이 끝나거나, 끝 기록 없이 프로세스가 사라지거나, -MaxMinutes(기본 55분, common.ps1의 $CacheWakeMinutes)가 지나면 끝나며 비서를 깨운다.
# 55분인 까닭은 업무 세션 모니터링(watch-worker.ps1)와 같다: 구독 대화 캐시가 1시간이라, 그 안에 깨어 읽으면 캐시가 살아 있고 다시 1시간 늘어난다.
# 비서는 이 명령을 백그라운드 명령(시간제한 3480000ms)으로 띄우고, "아직 도는 중"이 오면 알림 없이 같은 명령을 다시 띄운다.
# 끝나면 그 일의 출력 전부(out.txt, 오류 출력이 있으면 err.txt)를 내고, 그 일의 종료 코드로 끝난다.
# 띄운 비서 세션이 이미 꺼졌으면(common.ps1 Test-LauncherAlive) 끝·사라짐을 비서 알림 표에 깨우기 줄로도 넣어 가장 최근 비서 세션이 받게 하고,
# 시간 끝에는 끝내지 않고 최대 12시간까지 이어 기다린다.
#
# 비서 폴더 밖(업무 세션 등)에서는 진입점 bin/wait-job.ps1로 부른다(-Detach 출력의 "기다리기:" 줄이 그 전체 경로를 적는다).
# 예: powershell -NoProfile -ExecutionPolicy Bypass -File bin/wait-job.ps1 -Id <id> [-MaxMinutes 55] [-IntervalSec 15]

param(
  [Parameter(Mandatory)] [string]$Id,
  [int]$MaxMinutes,
  [int]$IntervalSec = 15
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\..\lib\detached-job.ps1"
if (-not $MaxMinutes) { $MaxMinutes = $CacheWakeMinutes }
$dir = Get-BgJobDir $Id
$jobFile = Join-Path $dir 'job.json'
if (-not (Test-Path $jobFile)) { Write-Output "종료: 뒤에서 띄운 일 $Id 의 기록이 없어요($dir)."; exit 0 }
$job = Get-Content -Raw -Encoding UTF8 $jobFile | ConvertFrom-Json
$exitFile = Join-Path $dir 'exit.txt'
$outFile = Join-Path $dir 'out.txt'
$errFile = Join-Path $dir 'err.txt'
$started = Get-Date
$deadline = $started.AddMinutes($MaxMinutes)

# 일이 아직 out.txt에 쓰는 중이어도 읽는다(ReadAllText는 쓰기 잠금과 부딪혀 IOException으로 기다리기를 먼저 끝냈다, 2026-11-13).
function Get-Text([string]$Path) {
  if (-not (Test-Path $Path)) { return '' }
  $fs = [IO.FileStream]::new($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
  try { $r = [IO.StreamReader]::new($fs, [Text.Encoding]::UTF8); $r.ReadToEnd() } finally { $fs.Dispose() }
}
# 숨은 창의 PowerShell은 오류 출력을 CLIXML로 쓰기도 한다. 진행 표시는 버리고 오류 글만 남긴다.
function Get-ErrText([string]$Path) {
  $t = (Get-Text $Path) -replace '#< CLIXML\r?\n?', ''
  $t = [regex]::Replace($t, '(?s)<Objs [^>]*>.*?</Objs>', {
    param($m)
    # CLIXML 안의 글(줄바꿈 _x000D__x000A_, XML 문자 참조 &lt; 등)을 보통 글로 되돌린다.
    (([regex]::Matches($m.Value, '<S S="Error">(.*?)</S>') | ForEach-Object { $_.Groups[1].Value }) -join '').Replace('_x000D_', '').Replace('_x000A_', "`n").Replace('&lt;', '<').Replace('&gt;', '>').Replace('&quot;', '"').Replace('&apos;', "'").Replace('&amp;', '&')
  })
  $t.Trim()
}
function Get-Elapsed { [int]([DateTime]::UtcNow - [DateTime]::Parse($job.started_at).ToUniversalTime()).TotalMinutes }

# 띄운 비서 세션이 꺼진 뒤에도 이 기다리기가 살아 있으면, 시간 끝에 끝내지 않고 이만큼(시간)까지 이어 기다린다(다시 띄울 세션이 없다).
$OrphanMaxHours = 12
# 끝을 내고 끝낸다. 띄운 비서 세션이 이미 꺼졌으면 그 글을 비서 알림 표에 깨우기 줄로도 넣어 가장 최근 비서 세션이 대신 받게 한다
# (common.ps1 Send-NoticeIfLauncherGone, 살아 있으면 아무것도 안 함. 업무 세션이 띄운 기다리기는 넣지 않는다).
function Exit-Wait([string]$Title, [string[]]$Lines, [int]$Code) {
  Send-NoticeIfLauncherGone 'wait-job' "$($job.script) $($job.label): $Title" $Lines
  $Lines
  exit $Code
}

while ($true) {
  if (Test-Path $exitFile) {
    $code = [int]((Get-Content -Raw $exitFile).Trim())
    $lines = @("끝: $($job.script) $($job.label) (종료 코드 $code, $(Get-Elapsed)분)")
    $out = Get-Text $outFile; if ($out.Trim()) { $lines += $out.TrimEnd() }
    $err = Get-ErrText $errFile; if ($err) { $lines += '--- 오류 출력 ---'; $lines += $err.TrimEnd() }
    Exit-Wait "끝남(종료 코드 $code)" $lines $code
  }
  if (-not (Get-Process -Id $job.pid -ErrorAction SilentlyContinue)) {
    # 프로세스가 끝나면서 exit.txt를 쓰는 사이일 수 있어 한 번 더 본다.
    Start-Sleep -Seconds 2
    if (Test-Path $exitFile) { continue }
    $lines = @("꺼짐: $($job.script) $($job.label) 이(가) 끝 기록 없이 사라졌어요(PID $($job.pid), $(Get-Elapsed)분). 출력 끝부분:")
    $lines += @((Get-Text $outFile) -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -Last 15)
    $err = Get-ErrText $errFile; if ($err) { $lines += '--- 오류 출력 ---'; $lines += @($err -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -Last 15) }
    Exit-Wait '끝 기록 없이 사라짐' $lines 1
  }
  $left = ($deadline - (Get-Date)).TotalSeconds
  if ($left -le 0) {
    if (-not (Test-LauncherAlive) -and ((Get-Date) - $started).TotalHours -lt $OrphanMaxHours) { $deadline = (Get-Date).AddMinutes($MaxMinutes); continue }
    break
  }
  Start-Sleep -Seconds ([Math]::Max(1, [Math]::Min($IntervalSec, [int]$left)))
}
$last = (Get-Text $outFile) -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -Last 1
Write-Output "아직 도는 중(${MaxMinutes}분 기다림, 시작 뒤 $(Get-Elapsed)분): $($job.script) $($job.label). 알림 없이 같은 명령으로 다시 기다리세요."
if ($last) { Write-Output "출력 마지막 줄: $last" }
