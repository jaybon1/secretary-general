/**
 * The values a replacement must not lose without saying so (2026-11-26, the user's plan; MIRIX's merge coverage check,
 * outside review S2): when the consolidation replaces a memory (judge_memory changes/ends, judge_memory_pair), every
 * number, date, time, "#1234" and "업무 3" of the old memory is to be in the text that stays (the new memory, its merged
 * text), or named in `dropped` as given up on purpose. A rewrite by a small model lost such values without a word
 * (a decision of four parts kept three; a backup rule kept the new time and lost how many days were kept).
 *
 * The old memory's leading date ("2026-11-12 사용자 결정…", "2026-11-12 11시 무렵") is when it was said, not a value:
 * it is left out. Values are compared in one form: dates as month/day, times as h:mm, numbers without commas.
 */

/** "2026-11-12", "2026-11-12 11시 30분 무렵", "11/12": the stamp a memory starts with. */
const LEADING_STAMP = /^\s*(?:\d{4}[-.]\d{1,2}[-.]\d{1,2}|\d{1,2}\/\d{1,2})(?:\s*\d{1,2}시(?:\s*\d{1,2}분)?(?:\s*(?:무렵|대|쯤))?)?\s*[:：,]?/u;

const TOKEN =
  /(\d{4})[-.](\d{1,2})[-.](\d{1,2})|(\d{1,2})\s*월\s*(\d{1,2})\s*일|(?<![\d.])(\d{1,2})\/(\d{1,2})(?![\d/])|(?<!\d)(\d{1,2}):(\d{2})(?!\d)|#(\d+)|업무\s?(\d+)|(\d[\d,]*(?:\.\d+)?)/gu;

/** The values of `text` in one form each: "11/12", "3:05", "#1234", "업무3", "1500", "2.5". */
export function valueTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(TOKEN)) {
    if (m[1]) out.add(`${+m[2]}/${+m[3]}`);
    else if (m[4]) out.add(`${+m[4]}/${+m[5]}`);
    else if (m[6]) out.add(`${+m[6]}/${+m[7]}`);
    else if (m[8]) out.add(`${+m[8]}:${m[9]}`);
    else if (m[10]) out.add(`#${m[10]}`);
    else if (m[11]) out.add(`업무${m[11]}`);
    else if (m[12]) out.add(m[12].replace(/,/g, ''));
  }
  return out;
}

/** The values of `old` (its leading stamp left out) that none of `kept` has and `dropped` does not name. */
export function lostValues(old: string, kept: Array<string | undefined>, dropped?: string): string[] {
  const have = new Set(kept.flatMap((t) => (t ? [...valueTokens(t)] : [])));
  const named = dropped ? valueTokens(dropped) : new Set<string>();
  // "3시" in the new text keeps "3:00": a whole hour said in words.
  const hours = new Set(kept.flatMap((t) => (t ? [...t.matchAll(/(?<!\d)(\d{1,2})\s*시(?!간)/gu)].map((m) => `${+m[1]}:00`) : [])));
  return [...valueTokens(old.replace(LEADING_STAMP, ''))].filter((v) => !have.has(v) && !named.has(v) && !hours.has(v));
}

/** The refusal when replacing `oldId` would lose values, '' when nothing is lost. `where`: what the kept text is called. */
export function lostValuesProblem(oldId: number, old: string, kept: Array<string | undefined>, dropped: string | undefined, where: string): string {
  const lost = lostValues(old, kept, dropped);
  if (!lost.length) return '';
  return `무효가 될 기억 #${oldId}의 값 ${lost.join(', ')}이 ${where}에 없다. 여전히 맞는 값이면 ${where}에 넣고, 바뀌어서 일부러 버리는 값이면 dropped에 그 값을 적어 다시 부른다(말없이 값이 사라지지 않게).`;
}
