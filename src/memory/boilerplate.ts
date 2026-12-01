/**
 * The secretary's answers carry the same frame text again and again (the user's call, 2026-11-26): a result's path as a
 * pair of code blocks (this PC, the other PC) with the phone link under them, the context-size line with the /compact and
 * /clear lines, the to-do summary block, the consolidation and setup notice lines, the "결과 기다리기" step's set words.
 * About a tenth of what the consolidation reads (counted on the last 200 answers). The consolidation and its review read
 * the answers without it; the decisions, questions, choices, grounds and the "다음 행동 및 순서" steps stay.
 *
 * Only for what the model reads: the database keeps every answer whole, and search_log hands out the whole text. A
 * decision's quote is the user's own words (memory/source-quote.ts), and user rows are never changed here.
 */

/** A single path in a code block of its own: a drive or network path, or a path from the root. */
const PATH_LINE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)\S.*$/;
/** The phone link under the path blocks: the address as its own text. */
const LINK_LINE = /^\[(https?:\/\/[^\]\s]+)\]\(\1\)$/;
/** Lines a hook asks the secretary to put in its answer word for word. */
const NOTICE_LINES = [
  /^아직 설치가 덜 됐어요: .*"설치 이어서 해 줘"라고 하시면 도와드릴게요\.?$/,
  /^대화가 약? ?\d+만 토큰(?: 이상)? 쌓였어요\. 필요한 경우 아래 명령어를 사용하세요\.$/,
  /^\/compact\(같은 이야기를 이어 갈 때: .*\)$/,
  /^\/clear\(다른 이야기로 넘어갈 때: .*\)$/,
  /^기억 정리가 (?:끝났어요|실패했어요).*'기억 정리 확인'을 보내 주세요\.$/,
  /^정리 안 된 대화가 \d+건 쌓였는데 자동 정리가 아직 안 돌았어요\. 적당할 때 \/consolidate 하세요\.$/,
];
const WAIT_WORDS = ' (끝나면 비서가 알려 드려요. 그동안 다른 일이 있으면 말씀해 주세요)';

/** An assistant answer without the frame text (user rows are left as they are by the caller). */
export function withoutBoilerplate(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inTodo = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    // A run of path blocks (```, one path, ```), the phone link after them: one line with the first path.
    if (t === '```' && PATH_LINE.test((lines[i + 1] ?? '').trim()) && (lines[i + 2] ?? '').trim() === '```') {
      const first = lines[i + 1].trim();
      let j = i;
      while ((lines[j] ?? '').trim() === '```' && PATH_LINE.test((lines[j + 1] ?? '').trim()) && (lines[j + 2] ?? '').trim() === '```') j += 3;
      while (LINK_LINE.test((lines[j] ?? '').trim())) j++;
      out.push(`(경로: ${first})`);
      i = j - 1;
      continue;
    }
    // The to-do summary block ("할 일 요약" and its "- " lines, or "할 일 요약: 없음").
    if (/^\**할 일 요약\**\s*[:：]/.test(t)) continue;
    if (/^\**할 일 요약\**$/.test(t)) {
      inTodo = true;
      continue;
    }
    if (inTodo && (/^[-*]\s/.test(t) || /^\(일정은/.test(t))) continue;
    inTodo = false;
    if (NOTICE_LINES.some((re) => re.test(t))) continue;
    out.push(line.replace(WAIT_WORDS, ''));
  }
  // Blank lines left in a row where frame text was taken out: one.
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
