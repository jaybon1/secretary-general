# run-job.ps1이 dot-source 한다: Claude Code가 아닌 다른 회사 CLI 공급자(providers.json type이 AI 종류 정의 scripts/lib/cli-types.json에서
# runner "other-cli"인 것: copilot-cli, antigravity-cli, codex-cli)로 지시 하나를 돌린다. 기능 'external-providers'(features.json)의 일부로,
# providers.json에 그 공급자를 넣어야 쓰인다. 처음엔 꺼져 있고 feature-toggle 스킬로 켠다.
# 실행 명령·인자·지시를 넘기는 법은 정의 파일에서 읽고, 사용량 확인처럼 CLI마다 다른 동작만 여기 둔다.
# 결과 글은 화면으로 바로 내보내고 종료 코드를 돌려준다(재사용·호출 기록·기억 MCP 없음).

# 정의 파일에서 runner가 other-cli인 종류 이름들(run-job.ps1이 Claude Code 실행과 가른다).
$OtherCliTypes = @((Get-CliTypes).PSObject.Properties | Where-Object { $_.Value.runner -eq 'other-cli' } | ForEach-Object { $_.Name })

# agy는 .agents/skills.json의 공간 밖 경로(공통 스킬 workspaces\_skills, src/workspace/common-skills.ts가 쓴다)를 거절하므로,
# 그 폴더를 --add-dir로 더해야 include_only로 고른 공통 스킬이 읽힌다(정의의 인자 {addDirs}). 목록 파일의 경로는 절대 경로여야 한다(상대 경로는 --add-dir가 있어도 거절, 2026-11-07 시험). 옛 상대 경로도 작업 폴더 기준으로 풀어 더한다.
function Get-AgySkillDirs([string]$Folder) {
  $file = Join-Path $Folder '.agents\skills.json'
  if (-not (Test-Path $file -PathType Leaf)) { return @() }
  try { $entries = (Get-Content -Raw -Encoding UTF8 $file | ConvertFrom-Json).entries } catch { return @() }
  $root = [IO.Path]::GetFullPath($Folder).TrimEnd('\') + '\'
  foreach ($e in @($entries)) {
    if (-not $e.path) { continue }
    $p = if ([IO.Path]::IsPathRooted($e.path)) { $e.path } else { Join-Path $Folder $e.path }
    $p = [IO.Path]::GetFullPath($p).TrimEnd('\')
    if ((Test-Path $p -PathType Container) -and -not ($p + '\').StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { $p }
  }
}

# 정의의 readLimit 'codex-permissions'(개인정보를 보내지 않는 Codex 공급자): 이번 실행에만 Codex 권한 프로필을 -c로 건다.
# 디스크 전체 읽기를 막고(:root deny), 명령 실행에 드는 시스템 경로(:minimal)만 읽고, 결과 폴더($ReadDir, 없으면 작업 폴더)는 읽고 쓰고,
# 작업 폴더의 AGENTS.md(파일 하나, Codex가 세션을 열 때 이 샌드박스로 읽는다)와 공통 스킬 폴더는 읽기만 한다. Claude Code의 읽기 제한 훅과 같은 범위다.
# Windows는 MXC 샌드박스(windows.sandbox mxc)로 막는다: 옛 방식(unelevated)은 읽기 제한을 못 걸고, MXC가 없는 PC에서는 명령이 실패한다
# (막지 못한 채 돌지 않는다). --sandbox를 함께 주면 Codex가 권한 프로필 대신 옛 샌드박스 설정을 쓰므로 이때는 주지 않는다.
# 값은 TOML 작은따옴표 글(경로의 \를 그대로 둔다)로 쓴다: PowerShell 5.1이 네이티브 인자 안의 큰따옴표를 지우기 때문이다.
function Get-CodexReadLimitArgs([string]$Folder, [string]$ReadDir) {
  $full = { param($p) [IO.Path]::GetFullPath($p).TrimEnd('\') }
  $rules = [ordered]@{ ':root' = 'deny'; ':minimal' = 'read' }
  $rules[(& $full $(if ($ReadDir) { $ReadDir } else { $Folder }))] = 'write'
  if ($ReadDir) { $rules[(Join-Path (& $full $Folder) 'AGENTS.md')] = 'read' }
  $rules[(Join-Path (Get-WorkspaceRoot) '_skills')] = 'read'
  foreach ($k in $rules.Keys) { if ($k.Contains("'")) { throw "경로에 작은따옴표가 있어 Codex 읽기 제한을 걸 수 없어요: $k" } }
  $table = ($rules.Keys | ForEach-Object { "'$_'='$($rules[$_])'" }) -join ', '
  '-c'; "windows.sandbox='mxc'"; '-c'; "default_permissions='secretary_job'"; '-c'; "permissions.secretary_job.filesystem={$table}"
}

# 정의의 args를 이번 실행 값으로 푼다: {model}, {promptFile}(지시 파일 이름), {addDirs}(--add-dir <폴더>를 폴더마다),
# {sandbox}(-LimitReads이고 정의에 readLimit이 있으면 그 읽기 제한 인자, 아니면 정의의 sandboxArgs).
function Expand-OtherCliArgs($Def, [string]$Model, [string]$PromptFileName, [string]$Folder, [switch]$LimitReads, [string]$ReadDir) {
  foreach ($a in @($Def.args)) {
    if ($a -eq '{addDirs}') { Get-AgySkillDirs $Folder | ForEach-Object { '--add-dir'; $_ }; continue }
    if ($a -eq '{sandbox}') {
      if ($LimitReads -and $Def.readLimit -eq 'codex-permissions') { Get-CodexReadLimitArgs $Folder $ReadDir }
      elseif ($LimitReads -and $Def.readLimit) { throw "AI 종류 정의의 readLimit '$($Def.readLimit)'을 모르는 값이라 읽기를 막을 수 없어요(run-job-other-cli.ps1)." }
      else { @($Def.sandboxArgs) }
      continue
    }
    $a.Replace('{model}', $Model).Replace('{promptFile}', $PromptFileName)
  }
}

# agy 안에서는 사용량 정지 훅이 돌지 않으므로, 시작 전에 사용량(토큰 0)을 새로 받아 이 모델 묶음이 90% 이상이면 시작하지 않는다(정의의 checkUsageBeforeRun).
# 일하는 도중에 한도를 넘는 것은 막지 못한다. 조회가 실패하면 막지 않고 그대로 돌린다. 넘었으면 종료 코드 4, 아니면 $null.
function Test-OtherCliUsageFull($info, $Def, [string]$Model) {
  if (-not $Def.checkUsageBeforeRun -or $Def.usage -ne 'agy') { return $null }
  & "$ScriptsDir\usage\usage-query.ps1" -Provider $info.Name | Out-Null
  try { $usage = Get-Content -Raw -Encoding UTF8 (Get-UsageFile $info.Name) | ConvertFrom-Json } catch { $usage = $null }
  $groupName = if ($Model -like 'gemini*') { 'Gemini' } else { 'Claude' }
  $group = $usage.groups | Where-Object { $_.name -like "$groupName*" } | Select-Object -First 1
  if ($group -and $group.used_pct -ge 90) {
    $resets = ConvertTo-KstText ([DateTime]::Parse($group.resets_at).ToUniversalTime()) 'M\/d HH:mm'
    [Console]::Error.WriteLine("$($info.Name)의 $($group.name) 주간 사용량이 $($group.used_pct)%라 시작하지 않았어요. 초기화: $resets (KST)")
    return 4
  }
  $null
}

# $ReadDir: run-job의 결과 폴더(providers.ps1 Resolve-RunJobReadDir). 개인정보를 보내지 않는 공급자면 정의의 readLimit대로 읽기를 좁힌다.
function Invoke-OtherCliJob($info, [string]$Model, [string]$Prompt, [string]$Folder, [string]$ReadDir) {
  $def = Get-CliType $info.Type
  if (-not $def -or $def.runner -ne 'other-cli') { throw "'$($info.Type)'은 AI 종류 정의(scripts/lib/cli-types.json)에 다른 회사 CLI로 없어요." }
  if ($def.verified -eq $false) { [Console]::Error.WriteLine("$($info.Name)($($info.Type))은 이 PC에서 아직 시험하지 않은 종류예요(cli-types.json verified false). 결과를 확인해 주세요.") }
  $full = Test-OtherCliUsageFull $info $def $Model
  if ($null -ne $full) { return $full }
  $exe = [Environment]::ExpandEnvironmentVariables($def.command)
  # promptVia file: agy는 표준입력 지시를 읽지 않고, 긴 인자는 따옴표가 깨지므로 지시를 작업 폴더의 임시 파일로 넘긴다.
  # agy 샌드박스가 없는 PC에서는 auto 모드가 안 되므로 승인 없이 돈다(이 공급자를 켤 때 사용자에게 먼저 알리고 승인받는다. 정의의 --dangerously-skip-permissions).
  $jobFile = $null
  if ($def.promptVia -eq 'file') {
    $jobFile = Join-Path $Folder ("$($def.promptFile)".Replace('{pid}', "$PID"))
    Write-Utf8File $jobFile $Prompt
  }
  try {
    $cliArgs = @(Expand-OtherCliArgs $def $Model $(if ($jobFile) { Split-Path $jobFile -Leaf } else { '' }) $Folder -LimitReads:(-not $info.PersonalDataAllowed) -ReadDir $ReadDir)
    # promptVia stdin(Copilot, Codex): 지시는 표준입력으로, 도구는 작업 폴더 안에서 묻지 않고 허용한다(정의의 args).
    if ($jobFile) { & $exe @cliArgs | Out-Host } else { $Prompt | & $exe @cliArgs | Out-Host }
    $code = $LASTEXITCODE
  } finally { if ($jobFile) { Remove-Item $jobFile -ErrorAction SilentlyContinue } }
  return $code
}
