/**
 * What the session-start hook says about how this session was opened, once per session start (feature multi-subscription
 * for the account, remote-server for the desktop app):
 *   - an account never attached with `subscription add` (usage/usage-files.ts NOT_ADDED_PROVIDER): the usage guard cannot
 *     watch it; say so and offer to attach it.
 *   - the Claude desktop app's local session (CLAUDE_CODE_ENTRYPOINT=claude-desktop) of an account whose secretary server
 *     was set up (its server log folder is there): it has no remote-session tools (scheduled messages, opening and archiving
 *     sessions) and no administrator rights, so point to the server's sessions; and when that account's server is down, say
 *     so and how the secretary starts it. Down or up is read from the account's Claude Code session files
 *     (core/server-sessions.ts): this session has no administrator rights and can't read the server window's command line.
 *     When the files can't tell, one line covers both ("if the app shows no server, say so"). A server never set up is
 *     left to the install check, which already names it.
 * Nothing for a server's own session or a terminal claude.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from '../core/config.ts';
import { secretaryLogDir, SCRIPTS } from '../core/paths.ts';
import { serverAccountPart } from '../core/provider-accounts.ts';
import { serverState, type ServerState } from '../core/server-sessions.ts';
import { TAG } from '../core/names.ts';
import { currentProvider, NOT_ADDED_PROVIDER } from '../usage/usage-files.ts';

export const DESKTOP_ENTRYPOINT = 'claude-desktop';

export interface SessionKindDeps {
  env?: NodeJS.ProcessEnv;
  root?: string;
  logDir?: string;
  /** Whether that provider's server runs (core/server-sessions.ts serverState). */
  serverState?: (provider: string) => ServerState;
}

/** The server's name for a provider, as the app lists it (scripts/remote-server/remote-server.ps1). */
const serverName = (provider: string) => (provider === 'subscription' ? '비서' : `비서-${serverAccountPart(provider)}`);
/** Its log folder (scripts/remote-server/server-lib.ps1 Get-ServerLogDir): made the first time the server ran. */
const serverLogFolder = (provider: string) => `server-${provider === 'subscription' ? 'a' : serverAccountPart(provider)}`;

export function sessionKindBlock(d: SessionKindDeps = {}): string {
  const env = d.env ?? process.env;
  const root = d.root ?? PROJECT_ROOT;
  const provider = currentProvider(env, root);
  const lines: string[] = [];
  if (provider === NOT_ADDED_PROVIDER) {
    lines.push(
      "이 세션의 계정은 비서에 붙어 있지 않다(subscription add를 하지 않은 계정). 사용량 정지 장치가 이 계정을 지켜 주지 못한다. 첫 답 맨 위에 한 줄로 알린다: \"이 계정은 비서에 붙어 있지 않아요. 계속 쓰려면 '이 계정 구독 붙여 줘'라고 해 주세요.\" 그렇게 하라고 하면 다중 구독 기능의 구독 붙이기 순서를 따른다.",
    );
  } else if (env.CLAUDE_CODE_ENTRYPOINT === DESKTOP_ENTRYPOINT && fs.existsSync(path.join(d.logDir ?? secretaryLogDir(root), serverLogFolder(provider)))) {
    const name = serverName(provider);
    lines.push(
      `이 세션은 Claude 데스크톱 앱의 로컬 세션이다: 원격 세션 도구(예약 메시지, 세션 만들기·보관)가 없고 관리자 권한이 아니다. 첫 답 맨 위에 한 줄로 알린다: "이 세션은 데스크톱 앱 세션이라 예약 메시지·세션 넘기기·관리자 일은 안 돼요. 평소엔 앱의 '${name}' 서버 세션을 쓰세요."`,
    );
    const state = (d.serverState ?? ((p: string) => serverState(p, { root, env })))(provider);
    const args = provider === 'subscription' ? '' : ` -Provider ${provider}`;
    const how = `켜 달라고 하면 \`conhost.exe --headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${SCRIPTS.serverControl} -Action restart -Now${args}\`로 켜고(3~4분 뒤 연결), 안 붙으면 \`${SCRIPTS.serverControl} -Action log${args}\`로 기록을 본다.`;
    if (state === 'down') {
      lines.push(`이 계정의 '${name}' 서버가 꺼져 있다. 같은 자리에 한 줄 더: "'${name}' 서버가 꺼져 있어요. '서버 켜 줘'라고 하시면 비서가 켜요." ${how}`);
    } else if (state === 'unknown') {
      lines.push(`이 계정의 '${name}' 서버가 도는지는 알 수 없다. 같은 자리에 한 줄 더: "앱에 '${name}' 서버가 안 보이면 '서버 켜 줘'라고 하시면 비서가 켜요." ${how}`);
    }
  }
  return lines.length ? `<${TAG.sessionKind}>\n${lines.join('\n')}\n</${TAG.sessionKind}>` : '';
}
