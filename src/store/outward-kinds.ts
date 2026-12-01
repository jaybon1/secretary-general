/**
 * 바깥 일의 갈래와 방식(사용자 결정 2026-12-01). 아무것도 import하지 않는다: 도구 호출마다 도는 바깥 일 훅(outward-gate/hook.ts)이 바깥
 * 일이 아닌 호출에서는 DB 코드를 읽지 않고 끝나게 하려는 것이다. 규칙과 한 번 허용을 읽고 쓰는 함수는 store/outward.ts에 있다.
 */
export const OUTWARD_KINDS = ['보내기', '게시', '올리기', '지우기', '결제'] as const;
export type OutwardKind = (typeof OUTWARD_KINDS)[number];
export const OUTWARD_MODES = ['바로', '멈춤'] as const;
export type OutwardMode = (typeof OUTWARD_MODES)[number];
