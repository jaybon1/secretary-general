import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { PROJECT_ROOT } from '../src/core/config.ts';
import { tempDir } from './helpers.ts';

// Without it: a provider with no personalDataAllowed (a gateway, a free plan, a new entry) is taken as allowed and gets the memory
// tools or runs in the secretary folder, or a paid one (anthropic-api) is still blocked as "not a subscription" (2026-11-13 decision).
test('personalDataAllowed: only true lets a provider have the memory read tools (Claude Code only) and run in the secretary folder', { skip: process.platform !== 'win32' }, () => {
  const root = tempDir();
  const keys = tempDir();
  const other = tempDir();
  const lib = path.join(root, 'scripts', 'lib');
  fs.mkdirSync(lib, { recursive: true });
  for (const f of ['common.ps1', 'utf8-console.ps1', 'this-secretary.ps1', 'providers.ps1', 'memory-mcp.ps1', 'cli-types.json']) fs.copyFileSync(path.join(PROJECT_ROOT, 'scripts', 'lib', f), path.join(lib, f));
  fs.mkdirSync(path.join(root, 'scripts', 'worker'));
  fs.copyFileSync(path.join(PROJECT_ROOT, 'scripts', 'worker', 'worker-permissions.json'), path.join(root, 'scripts', 'worker', 'worker-permissions.json'));
  fs.writeFileSync(
    path.join(lib, 'providers.json'),
    JSON.stringify({
      providers: {
        subscription: { type: 'claude-subscription', personalDataAllowed: true },
        api: { type: 'claude-api-key', personalDataAllowed: true, keyFile: 'api-key-*.env' },
        gw: { type: 'claude-gateway', personalDataAllowed: false, base_url: 'https://gw.example/v1' },
        unset: { type: 'claude-api-key' },
        text: { type: 'claude-api-key', personalDataAllowed: 'true' },
        agy: { type: 'antigravity-cli', personalDataAllowed: true },
        cx: { type: 'codex-cli', personalDataAllowed: false },
        bogus: { type: 'no-such-cli', personalDataAllowed: false },
      },
    }),
  );
  for (const f of ['api-key-x.env', 'gw.env', 'unset.env', 'text.env']) fs.writeFileSync(path.join(keys, f), 'K=1\n');
  fs.writeFileSync(path.join(keys, 'cx.env'), `CODEX_HOME=${path.join(other, 'codex-home')}\n`);
  fs.mkdirSync(path.join(other, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(other, '.agents', 'skills.json'), JSON.stringify({ entries: [{ path: keys }, { path: '.' }] }));
  const env: NodeJS.ProcessEnv = { ...process.env, SECRETARY_KEYS_DIR: keys };
  delete env.CLAUDE_CONFIG_DIR;
  // Codex 읽기 제한 인자에 공통 스킬 폴더(<작업 공간 뿌리>\_skills)가 들어가므로 뿌리를 시험 폴더로 고정한다.
  env.SECRETARY_WORKSPACE_ROOT = other;
  const rd = path.join(other, 'output', 'research', 'x');
  const folder = (name: string, dir: string) => `try { Assert-SecretaryFolderProvider (Use-Provider ${name}) '${dir}'; '${name} ok' } catch { '${name} blocked' }`;
  const lines = [
    // 없으면 놓치는 실수: common.ps1을 불러 쓰는 스크립트가 CP949 콘솔에서 뜨면 한글 출력과 오류 글('멈춤')이 UTF-8로 읽는 쪽에 깨진다.
    // 콘솔 코드 페이지는 그 콘솔을 같이 쓰는 프로세스끼리 공유돼, 다른 시험이 먼저 UTF-8로 바꿔 둔 npm test에서는 가려졌다. 그래서 949로 시작한다.
    '[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(949)',
    `. '${path.join(lib, 'common.ps1')}'`,
    `. '${path.join(lib, 'providers.ps1')}'`,
    `. '${path.join(lib, 'memory-mcp.ps1')}'`,
    `foreach ($n in 'subscription', 'api', 'gw', 'unset', 'text', 'agy') { $i = Use-Provider $n; "$n|$($i.PersonalDataAllowed)|$(Test-MemoryMcp $i)" }`,
    folder('gw', root),
    folder('unset', root),
    folder('api', root),
    folder('gw', other),
    // 없으면 놓치는 실수: 개인정보를 넣으면 안 되는 공급자의 업무 세션·run-job 폴더 훅에 읽기 제한(--limit-reads, Read·Grep·Glob)이 빠지거나,
    // 개인정보를 넣어도 되는 공급자의 세션까지 읽기가 막힌다.
    `foreach ($n in 'gw', 'unset', 'api', 'subscription') { $h = Get-FolderGuardHook (Use-Provider $n) '${other}\\' -LockTests; "$n|$($h.matcher)|$($h.hooks[0].command -match ' --limit-reads --read-root ')|$($h.hooks[0].command -match '--lock-tests')" }`,
    // 없으면 놓치는 실수: run-job에는 폴더 훅이 없어 개인정보를 넣으면 안 되는 공급자의 run-job이 작업 폴더 밖 개인 자료를 읽거나,
    // 개인정보를 넣어도 되는 공급자(API 키)의 run-job까지 훅이 붙어 작업 폴더 밖 원본을 읽는 일이 막힌다. 되풀이 알림 훅은 그대로 남는다.
    `foreach ($n in 'gw', 'api') { $p = Get-RunJobPermissions (Use-Provider $n) '${other}' @([pscustomobject]@{ matcher = 'Bash' }); "$n|$($null -ne $p.hooks.PreToolUse)|$(if ($p.hooks.PreToolUse) { $p.hooks.PreToolUse[0].hooks[0].command -match [regex]::Escape('"${other}"') } else { $false })|$(@($p.hooks.PostToolUse).Count)|$(@($p.permissions.allow).Count -gt 10)" }`,
    `"none|$((Get-RunJobPermissions (Use-Provider api) '${other}').PSObject.Properties.Name -contains 'hooks')"`,
    // 없으면 놓치는 실수: 기본 작업 폴더에서 도는 그런 공급자의 run-job이 결과 폴더 없이 _run-job-home 전체를 읽거나, 결과 폴더가 작업 폴더 밖을 가리키거나,
    // -Folder로 공간을 준 run-job·개인정보를 넣어도 되는 공급자의 run-job까지 결과 폴더를 요구받는다.
    `foreach ($c in @(@('gw', '', $false), @('api', '', $false), @('gw', 'output\\research\\x', $false), @('gw', '..\\out', $false), @('gw', 'x', $true), @('gw', '', $true))) { try { "rd|$($c[0])|$($c[1])|$($c[2])|$(Resolve-RunJobReadDir (Use-Provider $c[0]) '${other}' $c[1] $c[2])" } catch { "rd|$($c[0])|$($c[1])|$($c[2])|멈춤" } }`,
    `$c = (Get-RunJobPermissions (Use-Provider gw) '${other}' @() '${path.join(other, 'output', 'research', 'x')}').hooks.PreToolUse[0].hooks[0].command; "scope|$($c -match [regex]::Escape(' --read-scope "${path.join(other, 'output', 'research', 'x')}" --read-scope "${path.join(other, 'AGENTS.md')}"'))|$($c -match [regex]::Escape(' --sibling-private "${path.join(other, 'output', 'research', 'x')}"'))"`,
    // 없으면 놓치는 실수: 업무 세션과 run-job이 설정을 따로 만들어 한쪽(run-job)에만 작업 폴더 전체 경로의 Edit 규칙이 빠지고(cd 뒤 그 폴더의 다른 곳이 막힘),
    // 구독 설정에 빈 hooks가 들어가거나, cli를 못 띄운 부르기가 예외로 스크립트를 멈춘다.
    `$e1 = @((Get-RunJobPermissions (Use-Provider api) '${other}').permissions.allow) -contains '${'Edit(//' + other[0].toLowerCase() + other.slice(2).replace(/\\/g, '/') + '/**)'}'`,
    `$e2 = @((New-ClaudeRunSettings -Permissions -EditFolder '\\\\server\\share').permissions.allow | Where-Object { $_ -like 'Edit(//*' }).Count`,
    `$e3 = (New-ClaudeRunSettings).PSObject.Properties.Name -contains 'hooks'`,
    `"edit|$e1|$e2|$e3"`,
    `$r = Invoke-SecretaryCli @('no-such-command'); "cli|$($r.code -ne 0)|$(@($r.err).Count -gt 0)"`,
    // 없으면 놓치는 실수: 다른 회사 CLI의 실행 인자·지시 넘기는 법을 AI 종류 정의(cli-types.json)로 옮기며 Copilot·agy의 인자가 바뀌거나
    // (agy의 공통 스킬 --add-dir 포함), Codex 공급자가 키 파일의 설정 폴더(CODEX_HOME)를 받지 못하거나, 정의에 없는 종류가 조용히 돈다.
    `. '${path.join(PROJECT_ROOT, 'scripts', 'run-job', 'run-job-other-cli.ps1')}'`,
    `"other|$($OtherCliTypes -join ',')"`,
    `"copilot|$((Expand-OtherCliArgs (Get-CliType 'copilot-cli') 'm1' '' '${other}') -join ' ')"`,
    `"agy|$((Expand-OtherCliArgs (Get-CliType 'antigravity-cli') 'm2' '.agy-job-1.md' '${other}') -join ' ')"`,
    `"codex|$((Expand-OtherCliArgs (Get-CliType 'codex-cli') 'm3' '' '${other}') -join ' ')|$((Use-Provider cx).PersonalDataAllowed)|$env:CODEX_HOME"`,
    `try { $null = Use-Provider bogus; 'bogus ran' } catch { 'bogus blocked' }`,
    // 없으면 놓치는 실수: 개인정보를 보내지 않는 Codex 공급자의 run-job이 결과 폴더 없이 돌거나, 읽기 제한(디스크 전체 거부, 결과 폴더만 쓰기,
    // 작업 폴더 AGENTS.md·공통 스킬만 읽기, Windows MXC 샌드박스) 대신 옛 --sandbox로 돌아 비서 폴더를 읽는다. 읽기를 막을 방법이 없는 Copilot은 그대로 돈다.
    `foreach ($c in @(@('cx', '', $false), @('cx', 'output\\research\\x', $false))) { try { "rd|$($c[0])|$($c[1])|$(Resolve-RunJobReadDir (Use-Provider $c[0]) '${other}' $c[1] $c[2])" } catch { "rd|$($c[0])|$($c[1])|멈춤" } }`,
    `"cxlimit|$((Expand-OtherCliArgs (Get-CliType 'codex-cli') 'm3' '' '${other}' -LimitReads -ReadDir '${rd}') -join ' ')"`,
    `"cxfolder|$((Expand-OtherCliArgs (Get-CliType 'codex-cli') 'm3' '' '${other}' -LimitReads) -join ' ')"`,
    `try { $null = Expand-OtherCliArgs (Get-CliType 'codex-cli') 'm3' '' "${other}\\it's" -LimitReads; 'quote ran' } catch { 'quote blocked' }`,
    `"copilotlimit|$((Expand-OtherCliArgs (Get-CliType 'copilot-cli') 'm1' '' '${other}' -LimitReads) -join ' ')"`,
    // 없으면 놓치는 실수: providers.json에 없는 공급자 이름(오타)이 기본 공급자로 바뀌어 조용히 돈다.
    `try { $null = Use-Provider nosuch; 'nosuch ran' } catch { 'nosuch blocked' }`,
  ];
  const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', lines.join('; ')], { encoding: 'utf8', env }).trim().split(/\r?\n/);
  assert.deepEqual(out, [
    'subscription|True|True',
    'api|True|True',
    'gw|False|False',
    'unset|False|False',
    'text|False|False',
    // Another company's CLI: allowed, but it has no per-run MCP option, so no memory tools.
    'agy|True|False',
    'gw blocked',
    'unset blocked',
    'api ok',
    'gw ok',
    'gw|Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|Read|Grep|Glob|True|True',
    'unset|Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|Read|Grep|Glob|True|True',
    'api|Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|False|True',
    'subscription|Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|False|True',
    'gw|True|True|1|True',
    'api|False|False|1|True',
    'none|False',
    'rd|gw||False|멈춤',
    'rd|api||False|',
    `rd|gw|output\\research\\x|False|${path.join(other, 'output', 'research', 'x')}`,
    'rd|gw|..\\out|False|멈춤',
    'rd|gw|x|True|멈춤',
    'rd|gw||True|',
    'scope|True|True',
    'edit|True|0|False',
    'cli|True|True',
    'other|codex-cli,copilot-cli,antigravity-cli',
    'copilot|-s --allow-all-tools --model m1',
    `agy|--dangerously-skip-permissions --model m2 --add-dir ${keys} -p=Read the file .agy-job-1.md in the current folder and carry out its instructions exactly. Do not modify or delete that file.`,
    `codex|exec --skip-git-repo-check --sandbox workspace-write --model m3 -|False|${path.join(other, 'codex-home')}`,
    'bogus blocked',
    'rd|cx||멈춤',
    `rd|cx|output\\research\\x|${rd}`,
    `cxlimit|exec --skip-git-repo-check -c windows.sandbox='mxc' -c default_permissions='secretary_job' -c permissions.secretary_job.filesystem={':root'='deny', ':minimal'='read', '${rd}'='write', '${path.join(other, 'AGENTS.md')}'='read', '${path.join(other, '_skills')}'='read'} --model m3 -`,
    `cxfolder|exec --skip-git-repo-check -c windows.sandbox='mxc' -c default_permissions='secretary_job' -c permissions.secretary_job.filesystem={':root'='deny', ':minimal'='read', '${other}'='write', '${path.join(other, '_skills')}'='read'} --model m3 -`,
    'quote blocked',
    'copilotlimit|-s --allow-all-tools --model m1',
    'nosuch blocked',
  ]);
  assert.ok(fs.statSync(path.join(other, 'output', 'research', 'x')).isDirectory(), 'the result folder is made when missing');
});
