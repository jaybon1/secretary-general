/**
 * The user's words of a turn as the answer tool weighs them (feature answer-compose): a turn with the user's words in it
 * says what became of them (a memory saved, or why none), and one with a date or time in them says what became of that in
 * the calendar (the user's call 2026-11-28; whether the call was right is still looked at afterwards by the memory
 * consolidation's check for missed decisions).
 */

/**
 * A date or time in Korean or in numbers: relative days, weekdays, "3월 5일", "5일까지", "3시", "오후", "2026-12-01", "12/5".
 * Loose on purpose: a false hit costs one line ("일정 아님" and why), a missed date costs an appointment.
 */
const DATE_WORDS = new RegExp(
  [
    '오늘|내일|모레|글피|어제|그저께|그제',
    '(?:이번|다음|다다음|지난)\\s*(?:주|달|번\\s*주)|담주|주말|평일',
    '[월화수목금토일]요일',
    '\\d{1,2}\\s*월\\s*\\d{1,2}\\s*일',
    '\\d{1,2}\\s*일\\s*(?:까지|에|부터|오전|오후|저녁|아침|밤|날)',
    '\\d{1,2}\\s*시(?!간|작|험|도|스템|각)(?:\\s*\\d{1,2}\\s*분|\\s*반)?',
    '오전|오후|저녁\\s*\\d|아침\\s*\\d',
    '\\d{4}-\\d{1,2}-\\d{1,2}',
    '(?<![\\d/])\\d{1,2}/\\d{1,2}(?![\\d/])',
  ].join('|'),
  'g',
);

/** The date and time words in the user's words, each once (empty when there is none). */
export function dateWords(text: string): string[] {
  return [...new Set([...text.matchAll(DATE_WORDS)].map((m) => m[0].trim()))];
}

/**
 * Words that sound like a standing instruction or a preference ("앞으로는", "항상", "기억해", "다음부터", "하지 마"): only
 * told (the user's call 2026-11-28: a word list is wrong often enough that it never refuses), so a turn that saves nothing
 * from such words gets a warning.
 */
const DIRECTIVE_WORDS = /앞으로는?\s|앞으로는|항상|매번|언제나|기억해|기억해\s?둬|잊지\s?마|다음부터|이제부터|규칙으로|원칙으로|하지\s?마(?:라|세요|요)?(?![가-힣])|좋아해|싫어해|선호/g;

/** The instruction-like words in the user's words, each once. */
export function directiveWords(text: string): string[] {
  return [...new Set([...text.matchAll(DIRECTIVE_WORDS)].map((m) => m[0].trim()))];
}
