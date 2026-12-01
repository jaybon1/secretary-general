/**
 * Words a memory cannot be read by (the user's call, 2026-11-26): a question's label ("질문 K", "K1", an answer "v1 w1")
 * or an option's number with nothing saying what it was ("1번으로 함"). Labels are given again in every session and an
 * option's number means nothing without the answer it was in, so a memory written that way reads as nothing later. The
 * consolidation's saving tools refuse such text and ask for the name of what was picked (mcp/consolidate-tools.ts,
 * memory/consolidate-verdicts.ts, memory/memory-pairs.ts).
 *
 * Kept narrow on purpose: names like "업무 1", "1번 국도", "S1", "v1.2" and "#1234" pass. Measured against the live memories
 * of a copy of the database before it went in (how many it would have refused); the report has the numbers.
 */

/** Each pattern with what it is, in the words the refusal uses. */
const PATTERNS: Array<{ what: string; re: RegExp; keep?: (word: string, text: string, at: number) => boolean }> = [
  // "질문 K", "질문 AU2", "답 K1", "선택지 B", "(질문 E에 대한 답)"; an upper-case word after 질문 ("질문 DB") is a word.
  { what: '질문 알파벳', re: /(?:질문|답변|남은 질문|선택지|답)\s*["“'(]?([A-Z]{1,3})\d{0,2}(?![A-Za-z0-9])/gu, keep: (w) => !ACRONYMS.test(w.replace(/^[^A-Z]*/, '').replace(/\d+$/, '')) },
  // Labels before 답·질문: "J·K 답 대기", "BW~BZ 질문은 닫음" ("AI 답" is a word).
  { what: '질문 알파벳', re: /(?<![A-Za-z0-9])[A-Z]{1,2}\d{0,2}(?:\s*[·,/~]\s*[A-Z]{1,2}\d{0,2})*(?=\s*(?:답|질문))/gu, keep: (w) => !w.split(/\s*[·,/~]\s*/).every((x) => ACRONYMS.test(x.replace(/\d+$/, ''))) },
  // An answer as typed: "k1", "aa1", "y3", "v1 w1 x1" (lower case, a letter or two and one digit, standing alone). "v3" alone
  // is a version far more often than an answer, so a v-token counts only next to another answer token; file kinds pass.
  {
    what: '알파벳 답',
    re: /(?<![A-Za-z0-9_#.\/\\:@-])[a-z]{1,2}[1-9](?![A-Za-z0-9_.\/-])/gu,
    keep: (w, text, at) => !FILE_WORDS.has(w) && (!w.startsWith('v') || /(?<![A-Za-z0-9])[a-uw-z]{1,2}[1-9](?![A-Za-z0-9])/u.test(text.slice(Math.max(0, at - 8), at + w.length + 8))),
  },
  // A picked label with what was done to it: "Y3으로 답함", "B2로 골랐다".
  { what: '알파벳 답', re: /(?<![A-Za-z0-9])[A-Z]{1,3}[1-9]\s*(?:으로|로|을|를)\s*(?:답|골|고르|정|선택)/gu },
  // An option's number picked with nothing naming it: "1번으로 진행", "사용자가 2번을 골랐다", "추천안 1번". A count ("3번으로
  // 나누고", "충돌 3번을 풀고") is not a pick, so only a number followed by choosing is taken.
  { what: '이름 없는 번호', re: /(?<![0-9])[1-9]\s?번\s?(?:안(?:대로|을|으로|이|$|[\s,.)])|(?:으로|을|를)\s*(?:골|고르|고름|정|선택|답|진행|하기로|하자|함|가기로))/gu },
  // "(추천 1번)", "선택지 2번": the number of an option named by what it was in, not by what it said.
  { what: '이름 없는 번호', re: /(?:추천안?|선택지)\s?[1-9]\s?번/gu },
];
/** Upper-case words that follow 질문 as words, not labels. */
const ACRONYMS = /^(DB|API|AI|PR|UI|UX|OS|PC|CLI|MCP|URL|ID|SQL|CSS|JS|TS|PDF|QA|CPU|RAG)$/;
/** File kinds and codecs that look like an answer token. */
const FILE_WORDS = new Set(['ps1', 'mp3', 'mp4', 'm4a', 'h264', 'md5', 'x64', 'utf8', 'e5', 'm3']);

/** The words of `text` a later reader could not tell the meaning of, in order found (each once). */
export function labelWords(text: string): string[] {
  const found: Array<{ at: number; word: string; what: string }> = [];
  for (const p of PATTERNS)
    for (const m of text.matchAll(p.re)) {
      const at = m.index ?? 0;
      if (!p.keep || p.keep(m[0].trim(), text, at)) found.push({ at, word: m[0].trim(), what: p.what });
    }
  const seen = new Set<string>();
  return found
    .sort((a, b) => a.at - b.at)
    .filter((f) => !seen.has(f.word) && seen.add(f.word))
    .map((f) => `${f.what} "${f.word}"`);
}

/** The refusal for `text` given as `field`, '' when it reads on its own. */
export function labelProblem(text: string | undefined, field = 'content'): string {
  const words = text ? labelWords(text) : [];
  if (!words.length) return '';
  return `${field}에 뜻 모를 말이 있어 저장하지 않았다: ${words.slice(0, 4).join(', ')}. 질문 알파벳과 선택지 번호는 세션마다 다시 붙어 나중에 읽으면 뜻이 없다. 고른 것의 이름과 정한 내용으로 다시 써서 다시 부른다(예: "2번으로 함" → "구독 업무 세션의 기본 effort도 high로 넣기로 함").`;
}

/**
 * A pointing word ("이 테이블", "그 공간", "해당 폴더") whose thing the memory never names: a fragment cut from the talk
 * around it ("…는 이 테이블 하나만 읽는다" with no word of which table) reads as nothing later. Kept narrow, measured on
 * the live memories of a copy of the database (about one in a hundred of two weeks' memories, most of them real
 * fragments): only a text that opens with one, or a one-sentence text whose pointed noun is not written before it;
 * words of time and place ("그 뒤", "그 밖에", "이 PC") pass, and "위" only at the start ("오른쪽 위 계정" is a place).
 */
const POINTER = /(?:^|(?<=[\s("'“‘[]))(이|그|저|해당|위)\s+([가-힣A-Za-z][가-힣A-Za-z0-9]*)/gu;
const PARTICLE = /(에서는|에서|에게|으로는|으로|로는|까지의|까지|부터|에는|에도|에만|이나|이면|이라|와|과|은|는|이|가|을|를|에|의|로|도|만|들)$/u;
/** Words after 이·그 that point at a time, place or the like, not at a thing to be named. */
const POINTER_PASS = new Set(['뒤', '때', '전', '후', '다음', '사이', '대신', '밖', '외', '동안', '자리', '날', '결과', '덕분', '탓', '까닭', '이유', '정도', '만큼', '중', '김', '위', '안', '자체', '아니라', '있다', '있으면', '턴', 'PC', '비서', '경우', '여부', '이상', '이하', '이후', '이전', '때문', '덕', '쪽', '앞', '곳', '점']);

export function pointerWords(text: string): string[] {
  const oneSentence = text.split(/(?<=[.!?。])\s+|\n+/).filter((s) => s.trim()).length <= 1;
  const found: string[] = [];
  for (const m of text.matchAll(POINTER)) {
    const at = m.index ?? 0;
    const [, det, word] = m;
    const noun = word.replace(PARTICLE, '') || word;
    if (POINTER_PASS.has(word) || POINTER_PASS.has(noun)) continue;
    if (det === '위' && at > 0) continue;
    if (at > 0 && (!oneSentence || text.slice(0, at).includes(noun))) continue;
    found.push(`${det} ${word}`);
  }
  return [...new Set(found)];
}

/** The refusal for a pointing word with nothing named, '' when there is none. */
export function pointerProblem(text: string | undefined, field = 'content'): string {
  const words = text ? pointerWords(text) : [];
  if (!words.length) return '';
  return `${field}에 무엇을 가리키는지 글 안에 없는 말이 있어 저장하지 않았다: ${words.slice(0, 3).map((w) => `"${w}"`).join(', ')}. 기억은 앞뒤 대화 없이 혼자 읽힌다. 가리키는 것의 이름을 넣어 다시 써서 다시 부른다(예: "이 테이블 하나만 읽는다" → "비서 DB의 알림 테이블 하나만 읽는다").`;
}

/** A label word or a pointing word with nothing named (labelProblem, then pointerProblem). */
export const unreadableProblem = (text: string | undefined, field = 'content'): string => labelProblem(text, field) || pointerProblem(text, field);
