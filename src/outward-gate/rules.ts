/**
 * 바깥 일 규칙이 어느 일에 맞는지(사용자 결정 2026-12-01): 대상 맞추기와 찾는 순서. 규칙 하나는 갈래 + 대상(비우면 그 갈래 전체) → 바로/멈춤.
 *
 * - 찾는 순서: 지금 업무 행 → 상위 업무들(가까운 것부터) → 그 업무의 공간 기본값. 처음 답이 나오는 자리에서 멈춘다.
 * - 같은 자리에서는 대상이 적힌 규칙이 갈래 전체 규칙보다 먼저다. 어디에도 맞는 규칙이 없으면 멈춤이다(새 업무·처음 보는 대상).
 * - 대상을 확실히 못 읽은 일은 대상이 적힌 규칙에 맞지 않는다. 그 자리에 대상이 적힌 멈춤 규칙이 하나라도 있으면 갈래 전체 '바로'로도
 *   지나가지 않는다(못 읽은 대상이 바로 그 멈춘 대상일 수 있다).
 * - 대상이 여럿인 일(받는 사람 여럿)은 대상마다 따로 찾아 모두 바로일 때만 바로다.
 * 다른 공간의 비슷한 업무에서 규칙을 옮겨 오지 않는다(비서 전체 규칙 자리는 없다): 비슷한지는 짐작이라, 짐작으로 '바로'가 옮겨 오면 안 된다.
 */
import type { OutwardKind, OutwardMode, OutwardPass, OutwardRule } from '../store/outward.ts';

/**
 * A target as rules keep and compare it: lower case, no scheme, no user:password@ in a URL, no trailing slash or .git, a
 * mail address as it is. '' when nothing is left.
 */
export function normalizeTarget(raw: string): string {
  let t = raw.trim().toLowerCase().replace(/^mailto:/, '');
  if (/^[^\s@/]+@[^\s@/]+$/.test(t)) return t;
  t = t.replace(/^[a-z][\w+.-]*:\/\//, '');
  t = t.replace(/^[^/@\s]+@/, '');
  // scp-like git address host:owner/repo (not a Windows drive: that is one letter).
  t = t.replace(/^([^/:\s]{2,}):(?!\d+(?:\/|$))/, '$1/');
  // A port is not part of what the user names.
  t = t.replace(/^([^/]+):\d+(?=\/|$)/, '$1');
  t = t.replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  return t;
}

/**
 * Whether an action's target falls under a rule's target: the same, a mail address or host of the rule's domain ("@x.com"
 * or "x.com" takes a@x.com and mail.x.com), or a path under the rule's ("github.com/me" takes github.com/me/repo).
 */
export function targetMatches(ruleTarget: string, target: string): boolean {
  const r = normalizeTarget(ruleTarget);
  const t = normalizeTarget(target);
  if (!r || !t) return false;
  if (r === t) return true;
  const domain = r.replace(/^@/, '');
  if (!domain.includes('/')) {
    // "@x.com" names mail of a domain only; "x.com" its mail and its hosts.
    const host = t.includes('@') ? t.slice(t.indexOf('@') + 1) : r.startsWith('@') ? '' : t.split('/')[0];
    return !!host && (host === domain || host.endsWith(`.${domain}`));
  }
  return t.startsWith(`${r}/`);
}

/** The answer one place gives for one target (undefined: the place says nothing). `target` null: not read for sure. */
export function placeMode(rules: OutwardRule[], kind: OutwardKind, target: string | null): { mode: OutwardMode; rule: OutwardRule } | undefined {
  const ofKind = rules.filter((r) => r.kind === kind);
  if (target !== null) {
    // The most precise rule first: the longest target that takes it.
    const hit = ofKind.filter((r) => r.target && targetMatches(r.target, target)).sort((a, b) => (b.target?.length ?? 0) - (a.target?.length ?? 0))[0];
    if (hit) return { mode: hit.mode, rule: hit };
  }
  const whole = ofKind.find((r) => !r.target);
  if (!whole) return undefined;
  if (target === null && whole.mode === '바로') {
    const stopped = ofKind.find((r) => r.target && r.mode === '멈춤');
    if (stopped) return { mode: '멈춤', rule: stopped };
  }
  return { mode: whole.mode, rule: whole };
}

export interface Place {
  /** How the place is named to the user: "업무 #1234(소개 페이지)", "공간 #1234(블로그)". */
  label: string;
  rules: OutwardRule[];
}

export interface Resolved {
  mode: OutwardMode;
  /** The target this answer is about (null: not read). */
  target: string | null;
  /** Where the answer came from; absent: no rule anywhere (stop). */
  place?: string;
  rule?: OutwardRule;
}

/**
 * The answer for each target of one action (one per target; one with target null when no target was read), places in
 * order. The action goes ahead only when every answer is 바로.
 */
export function resolve(places: Place[], kind: OutwardKind, targets: string[]): Resolved[] {
  const list: Array<string | null> = targets.length ? targets : [null];
  return list.map((target) => {
    for (const p of places) {
      const hit = placeMode(p.rules, kind, target);
      if (hit) return { mode: hit.mode, target, place: p.label, rule: hit.rule };
    }
    return { mode: '멈춤' as const, target };
  });
}

/** Whether a one-time allowance covers an action: the same kind, and its target (when it has one) takes every target the action has. */
export function passFits(p: Pick<OutwardPass, 'kind' | 'target'>, kind: OutwardKind, targets: string[]): boolean {
  if (p.kind !== kind) return false;
  if (p.target === null) return true;
  return targets.length > 0 && targets.every((t) => targetMatches(p.target!, t));
}

/** One rule in a line: "보내기 a@x.com → 바로", "올리기(전체) → 멈춤". */
export const ruleLine = (r: Pick<OutwardRule, 'kind' | 'target' | 'mode'>) => `${r.kind} ${r.target ? r.target : '(전체)'} → ${r.mode}`;
