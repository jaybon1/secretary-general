// 비서 진입점: 비서 폴더 밖에서는 이 고정 이름(진입점 폴더 bin의 google-calendar-oauth.mjs. 진입점 폴더는 작업 공간에서는 맨 위 secretary-link.local.json의 bin, 없으면 환경변수 SECRETARY_<번호>_DIR 아래 bin)으로 부른다. 실제 파일: scripts/calendar/google-calendar-oauth.ts
// 스크립트를 옮기면 이 줄과 src/core/paths.ts의 SCRIPTS만 고친다(test/entry-points.test.ts).
export * from '../scripts/calendar/google-calendar-oauth.ts';
