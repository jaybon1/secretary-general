/**
 * 바깥 일 멈춤 장치(기능 'outward-gate')의 설정: 기능이 켜졌는지와, 이 PC가 바깥 일 목록에 더하는 명령.
 *
 * this-secretary.local.json의 outward-gate 키 (키는 모두 선택, core/this-secretary.ts):
 *   commands  [{ "match": "<명령 줄에 든 글(대소문자 무시)>", "kind": "보내기|게시|올리기|지우기|결제", "targetArg": "<대상 값을 받는 옵션, 예: --to>" }]
 *             시험용 가짜 보내기 스크립트(바깥으로 아무것도 보내지 않고 outbox 폴더에 파일만 쓰는 것)를 훅이 '보내기'로 보게 하거나,
 *             사용자가 쓰는 메일 CLI처럼 훅이 모르는 바깥 일 명령을 더할 때 쓴다. 비서 폴더의 파일이라 업무 세션은 고칠 수 없다.
 */
import { PROJECT_ROOT } from '../core/config.ts';
import { featureOn, readFeatures } from '../core/features.ts';
import { FEATURE } from '../core/names.ts';
import { readThisSecretary } from '../core/this-secretary.ts';
import { OUTWARD_KINDS, type OutwardKind } from '../store/outward-kinds.ts';
import type { ExtraCommand } from './classify.ts';

export const FEATURE_ID = FEATURE.outwardGate;

/** Whether the feature is on in this copy's features.json (on without the file, like every feature). */
export function gateOn(root = PROJECT_ROOT): boolean {
  const f = (readFeatures(root) ?? []).find((x) => x.id === FEATURE_ID);
  return !f || featureOn(f);
}

/** The commands this PC adds (malformed entries left out). */
export function extraCommands(root = PROJECT_ROOT): ExtraCommand[] {
  const r = readThisSecretary<{ commands?: unknown }>(FEATURE_ID, { root });
  const list = r.ok && r.value && Array.isArray(r.value.commands) ? r.value.commands : [];
  return list.flatMap((c) => {
    if (!c || typeof c !== 'object') return [];
    const { match, kind, targetArg } = c as Record<string, unknown>;
    if (typeof match !== 'string' || !match.trim() || !OUTWARD_KINDS.includes(kind as OutwardKind)) return [];
    return [{ match: match.trim(), kind: kind as OutwardKind, ...(typeof targetArg === 'string' && targetArg ? { targetArg } : {}) }];
  });
}
