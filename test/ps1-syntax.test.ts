import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from './helpers.ts';
import { PROJECT_ROOT } from '../src/core/config.ts';
import { readFeatures } from '../src/core/features.ts';
import { readReleaseFiles } from '../src/setup/release-files.ts';
import { PS_UTF8_OUTPUT } from '../src/core/powershell-utf8.ts';

/** Every .ps1 under bin/, scripts/ and src/ (src/dashboard/running-jobs.ps1 and the like), subfolders too (relative, forward slashes). */
function ps1Files(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (e.name.toLowerCase().endsWith('.ps1')) out.push(rel);
    }
  };
  for (const dir of ['bin', 'scripts', 'src']) if (fs.existsSync(path.join(root, dir))) walk(dir);
  return out.sort();
}

/**
 * Whether a file is the secretary's own. In a general release: the release's file list (release-files.json, written
 * by the release builder) names it, so a script the user wrote, even inside a listed folder, is not. In a copy someone
 * uses, its problem is then a warning, not a failure (after an update too). Without that list (the original): features.json
 * lists it or a folder it is in; every file under bin/, scripts/ and src/ of the original belongs to a feature
 * (test/features.test.ts), so there they all count. Without either, every file counts.
 */
function shippedBy(root: string): (rel: string) => boolean {
  const release = readReleaseFiles(root);
  if (release) return (rel) => Object.hasOwn(release.files, rel);
  const list = readFeatures(root);
  if (!list) return () => true;
  const paths = list.flatMap((f) => f.files);
  return (rel) => paths.some((p) => (p.endsWith('/') ? rel.startsWith(p) : rel === p));
}

/** 5.1 reads a file without a BOM in the ANSI code page: Korean comments and strings would break. */
function bomProblem(root: string, rel: string): string | null {
  const bytes = fs.readFileSync(path.join(root, rel));
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  return !bom && bytes.some((b) => b > 0x7f) ? 'non-ASCII text without a UTF-8 BOM (save it as UTF-8 with BOM)' : null;
}

// One Windows PowerShell 5.1 for all files: its parser, the way the scheduled tasks and scripts run them.
const PARSE = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$files = Get-Content -LiteralPath $args[0] -Encoding UTF8
$out = foreach ($f in $files) {
  $tokens = $null; $errors = $null
  [void][Management.Automation.Language.Parser]::ParseFile($f, [ref]$tokens, [ref]$errors)
  [pscustomobject]@{ file = [string]$f; errors = @($errors | ForEach-Object { "$($_.Extent.StartLineNumber): $($_.Message)" }) }
}
ConvertTo-Json -InputObject @($out) -Depth 3 -Compress
`;

/** PowerShell 5.1 parse errors per file (relative path → errors, files without errors left out). */
function parseErrors(root: string, files: string[]): Map<string, string[]> {
  const list = path.join(tempDir(), 'ps1-files.txt');
  fs.writeFileSync(list, files.map((f) => path.join(root, f)).join('\r\n'), 'utf8');
  const script = path.join(path.dirname(list), 'parse.ps1');
  fs.writeFileSync(script, `﻿${PARSE}`, 'utf8');
  const json = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, list], { encoding: 'utf8' });
  const results = JSON.parse(json) as { file: string; errors: string[] }[];
  assert.equal(results.length, files.length);
  return new Map(results.filter((r) => r.errors.length).map((r) => [path.relative(root, r.file).replace(/\\/g, '/'), r.errors]));
}

/** The BOM and parse problems of every .ps1 under root's bin/, scripts/ and src/: the secretary's own files fail, the user's warn. */
function ps1Problems(root: string): { failures: string[]; warnings: string[] } {
  const files = ps1Files(root);
  const shipped = shippedBy(root);
  const parsed = parseErrors(root, files);
  const failures: string[] = [];
  const warnings: string[] = [];
  for (const f of files) {
    const bom = bomProblem(root, f);
    const errors = parsed.get(f);
    const why = [bom, errors && `PowerShell 5.1 parse errors: ${errors.join(' / ')}`].filter(Boolean).join('; ');
    if (why) (shipped(f) ? failures : warnings).push(`${f}: ${why}`);
  }
  return { failures, warnings };
}

/** A script that needs no UTF-8 setting (what it writes and captures is ASCII or nothing) says so, with why, in a comment line. */
const UTF8_EXEMPT = /^#\s*utf8-console: not needed \(.+\)/m;

/**
 * The secretary's .ps1 files that run on their own (no other .ps1 dot-sources them), never reach scripts/lib/utf8-console.ps1
 * through the files they dot-source or call with & (common.ps1 dot-sources it), and carry no UTF8_EXEMPT line: there Windows
 * PowerShell 5.1 reads node's UTF-8 output in the console's code page and writes its own Korean in it.
 */
function withoutUtf8Console(root: string): string[] {
  const files = ps1Files(root);
  const shipped = shippedBy(root);
  const byLeaf = new Map<string, string[]>();
  for (const f of files) if (!f.startsWith('bin/')) byLeaf.set(path.posix.basename(f), [...(byLeaf.get(path.posix.basename(f)) ?? []), f]);
  const refs = new Map<string, string[]>();
  const dotSourced = new Set<string>();
  const exempt = new Set<string>();
  for (const f of files) {
    const list: string[] = [];
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    if (UTF8_EXEMPT.test(text)) exempt.add(f);
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([.&])\s+(.*)$/.exec(line);
      if (!m) continue;
      for (const [, leaf] of m[2].matchAll(/([\w.-]+\.ps1)\b/g)) {
        for (const target of byLeaf.get(leaf) ?? []) {
          list.push(target);
          if (m[1] === '.') dotSourced.add(target);
        }
      }
    }
    refs.set(f, list);
  }
  const reaches = (f: string, seen = new Set<string>()): boolean => {
    if (f === 'scripts/lib/utf8-console.ps1') return true;
    if (seen.has(f)) return false;
    seen.add(f);
    return (refs.get(f) ?? []).some((t) => reaches(t, seen));
  };
  return files.filter((f) => shipped(f) && !dotSourced.has(f) && !exempt.has(f) && !reaches(f));
}

// 없으면 놓치는 실수: 새 PowerShell 스크립트가 utf8-console.ps1(common.ps1이 불러옴)을 거치지 않아, 949 콘솔에서 잡아 읽는 node 출력과
// 그 스크립트의 한글 출력·오류 글이 깨진다(스크립트마다 인코딩 줄을 따로 쓰면 빠뜨리거나 맞추는 때가 어긋난다).
test('every .ps1 that runs on its own reaches scripts/lib/utf8-console.ps1 (directly, through common.ps1, or a bin wrapper\'s target)', () => {
  assert.ok(fs.existsSync(path.join(PROJECT_ROOT, 'scripts', 'lib', 'utf8-console.ps1')));
  assert.deepEqual(withoutUtf8Console(PROJECT_ROOT), [], 'dot-source scripts/lib/common.ps1 or scripts/lib/utf8-console.ps1 first, or add a line "# utf8-console: not needed (<why>)"');
});

// [늘 남김] 없으면 놓치는 실수: PowerShell 5.1에서 구문 오류가 나거나 BOM 없는 한국어 .ps1이 들어가, 예약 작업·훅이 조용히 안 돈다(2026-11-12 늘 남김으로 올림).
test('every .ps1 under bin/, scripts/ and src/ parses in Windows PowerShell 5.1, and one with Korean text has a BOM (a script the user added only warns)', { skip: process.platform !== 'win32' }, (t) => {
  assert.ok(ps1Files(PROJECT_ROOT).length > 10, 'found too few .ps1 files');
  const { failures, warnings } = ps1Problems(PROJECT_ROOT);
  // Shown as an "ℹ" line in the test output.
  for (const w of warnings) t.diagnostic(`경고(비서 파일이 아니라 직접 만든 스크립트라 실패로 치지 않음): ${w}`);
  assert.deepEqual(failures, [], 'the secretary\'s own .ps1 files: BOM or PowerShell 5.1 parse problems');
});

/** Node files that build inline PowerShell (src/ and scripts/ .ts·.mjs·.js), relative with forward slashes. */
function nodeFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(rel); }
      else if (/\.(ts|mjs|js)$/i.test(e.name)) out.push(rel);
    }
  };
  for (const dir of ['src', 'scripts']) if (fs.existsSync(path.join(root, dir))) walk(dir);
  return out.sort();
}

// 없으면 놓치는 실수: Node가 만드는 인라인 PowerShell마다 인코딩 줄을 따로 적어, 한 곳만 고치거나($OutputEncoding을 빠뜨림) 새 곳이 뜻이
// 다른 줄을 써서 그 길에서만 한글이 깨진다. 인코딩 줄은 src/core/powershell-utf8.ts PS_UTF8_OUTPUT 하나만 쓴다.
test('Node code sets PowerShell output encodings only through PS_UTF8_OUTPUT (src/core/powershell-utf8.ts)', () => {
  const own = 'src/core/powershell-utf8.ts';
  const stray = nodeFiles(PROJECT_ROOT).filter((f) => f !== own && /\[Console\]::OutputEncoding\s*=|\$(global:)?OutputEncoding\s*=/.test(fs.readFileSync(path.join(PROJECT_ROOT, f), 'utf8')));
  assert.deepEqual(stray, [], 'use PS_UTF8_OUTPUT instead of an encoding line of its own');
});

// 없으면 놓치는 실수: Node 쪽 인코딩 줄(PS_UTF8_OUTPUT)과 PowerShell 쪽 utf8-console.ps1의 뜻이 어긋나(한쪽만 $OutputEncoding을 바꾸거나 BOM을
// 붙이거나 chcp를 바꿈) 길에 따라 한글이 깨진다. 949로 시작한 Windows PowerShell 5.1에서 둘을 차례로 돌려 같은 값이 되는지 본다.
test('PS_UTF8_OUTPUT does what scripts/lib/utf8-console.ps1 does, from a 949 start (UTF-8 without BOM out and in, console code page kept)', { skip: process.platform !== 'win32' }, () => {
  const show = "'{0}|{1}|{2}|{3}' -f [Console]::OutputEncoding.CodePage, [Console]::OutputEncoding.GetPreamble().Length, $OutputEncoding.CodePage, $OutputEncoding.GetPreamble().Length";
  const reset = "[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(949); $global:OutputEncoding = [Text.Encoding]::ASCII";
  const file = path.join(PROJECT_ROOT, 'scripts', 'lib', 'utf8-console.ps1').replace(/'/g, "''");
  const script = [
    reset,
    "$before = (& chcp.com) -replace '\\D', ''",
    PS_UTF8_OUTPUT,
    `'inline=' + (${show})`,
    reset,
    `. '${file}'`,
    `'file=' + (${show})`,
    "'chcp=' + ($before -eq ((& chcp.com) -replace '\\D', ''))",
  ].join('\n');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const v = Object.fromEntries(out.trim().split(/\r?\n/).map((l) => l.split('=') as [string, string]));
  assert.equal(v.inline, '65001|0|65001|0', out);
  assert.equal(v.file, v.inline, out);
  assert.equal(v.chcp, 'True', out);
});