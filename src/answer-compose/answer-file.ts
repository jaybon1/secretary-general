/**
 * The answer file (feature answer-compose, the user's call 2026-12-04): the answer tool takes the answer's JSON from a
 * file, ~/.secretary/<id>/answers/<turn id>.json (core/paths.ts secretaryAnswersDir), never from its own input. The
 * secretary writes the file once and, when refused, edits only the fields the refusal names; the whole JSON is no longer
 * sent again on every call, which made each refusal round cost the answer's size once more in the conversation.
 *
 * The file is read and checked here: a broken JSON is told with its line and column, a wrong shape with each field's
 * path and its right shape. A turn left out of the file is taken from the file's name. Files older than seven days are
 * removed on each call (the stored fields stay in the database: store/structured-messages.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { secretaryAnswersDir } from '../core/paths.ts';
import { parseComposeInput, sectionPlace, type ComposeInput } from './schema.ts';

/** How long an answer file is kept. */
export const ANSWER_FILE_DAYS = 7;
const TURN_NAME = /^(t-[0-9a-z]+)\.json$/i;
/** Any answer file: a turn's, or one a CLI without the turn hook named itself. */
const ANSWER_NAME = /^[\w.-]+\.json$/;

/** The turn's answer file. */
export const answerFilePath = (turnId: string, dir = secretaryAnswersDir()) => path.join(dir, `${turnId}.json`);

/** The folder made if missing (the Write tool makes it too; the turn notice names a path that should be there). */
export function ensureAnswersDir(dir = secretaryAnswersDir()): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // The Write tool makes the folder itself.
  }
}

/** Removes the answer files older than ANSWER_FILE_DAYS (only "<name>.json" files of the folder). */
export function removeOldAnswerFiles(dir = secretaryAnswersDir(), now = Date.now()): number {
  let n = 0;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!ANSWER_NAME.test(name)) continue;
    const f = path.join(dir, name);
    try {
      if (now - fs.statSync(f).mtimeMs > ANSWER_FILE_DAYS * 86_400_000) {
        fs.unlinkSync(f);
        n++;
      }
    } catch {
      // Gone already or locked: next call.
    }
  }
  return n;
}

/** "line L column C" of a character offset. */
function lineCol(text: string, at: number): string {
  const before = text.slice(0, at);
  const line = before.split('\n').length;
  const col = at - before.lastIndexOf('\n');
  return `${line}줄 ${col}번째 글자`;
}

/** A zod issue path as a field path: questions[0].options[1].basis; inside sections the place as support names it (s1.2.3). */
export function fieldPath(p: ReadonlyArray<PropertyKey>): string {
  return sectionPlace(p) ?? (p.map((k, i) => (typeof k === 'number' ? `[${k}]` : `${i ? '.' : ''}${String(k)}`)).join('') || '(맨 위)');
}

const samePath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/**
 * The answer's fields from the file: { input } or { refused } with what is wrong (where it is, how to fix it).
 * `dir` is the answers folder the file has to be in.
 */
export function readAnswerFile(file: string, dir = secretaryAnswersDir()): { input: ComposeInput } | { refused: string } {
  const at = path.resolve(file);
  if (!samePath(path.dirname(at), dir) || !ANSWER_NAME.test(path.basename(at)))
    return { refused: `답 파일은 ${path.join(dir, '<턴 id>.json')}에 둔다(턴 안내가 알려 준 경로, 턴 안내가 없는 CLI는 그 폴더의 아무 이름.json). 받은 경로: ${file}` };
  let text: string;
  try {
    text = fs.readFileSync(at, 'utf8').replace(/^﻿/, '');
  } catch {
    return { refused: `답 파일 ${at}을 읽지 못했다: 없으면 Write로 먼저 쓴다.` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const pos = /position (\d+)/.exec(msg);
    const where = pos ? lineCol(text, Number(pos[1])) : '';
    return { refused: `답 파일의 JSON이 깨졌다${where ? `(${where})` : ''}: ${msg.replace(/\s*\(line \d+ column \d+\)/, '')}. Edit로 그 자리만 고친다.` };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { refused: '답 파일은 JSON 객체 하나다({ "conclusion": "…", "next": "none", … }).' };
  const obj = raw as Record<string, unknown>;
  const named = TURN_NAME.exec(path.basename(at));
  if (obj.turn === undefined && named) obj.turn = named[1];
  const parsed = parseComposeInput(obj);
  if (!parsed.success) {
    const lines = parsed.error.issues.slice(0, 8).map((i) => `- ${fieldPath(i.path)}: ${i.message}`);
    const more = parsed.error.issues.length > 8 ? [`- 그 밖에 ${parsed.error.issues.length - 8}곳`] : [];
    return { refused: ['답 파일의 칸 모양이 틀렸다. 칸마다 Edit로 그 자리만 고친다:', ...lines, ...more].join('\n') };
  }
  return { input: parsed.data };
}
