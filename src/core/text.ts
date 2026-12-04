/** Cutting text for a line of a notice, a table cell or a tool's output. */

/** Every run of white space (line breaks too) as one space, the ends trimmed. */
export const flat = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** The text cut to n characters, with … after it when it was longer. */
export const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

/** The text on one line (flat) and cut to n characters (clip). */
export const clipFlat = (s: string, n: number): string => clip(flat(s), n);
