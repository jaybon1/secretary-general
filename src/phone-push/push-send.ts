/**
 * The detached sender the Stop hook starts (ntfy.ts launchNotice), so the hook never waits for the network:
 *   node src/phone-push/push-send.ts <end|server|notice> <message as base64url JSON: { title, message, click? }>
 * It sends through the channels set for that kind (channels.ts); a failure is one line in notify.log, never more.
 */
import { pathToFileURL } from 'node:url';
import { NO_MODEL_ENV } from '../core/no-model-calls.ts';
import { PUSH_KINDS, type PushKind } from './channel-settings.ts';
import { sendPush } from './channels.ts';
import { DEFAULT_TITLE, logLine, type Notice } from './ntfy.ts';

/** The message handed over, or null when it is not one. */
export function parseMessage(arg: string | undefined): Notice | null {
  try {
    const v = JSON.parse(Buffer.from(arg ?? '', 'base64url').toString('utf8')) as Partial<Notice>;
    if (typeof v.message !== 'string' || !v.message) return null;
    const click = typeof v.click === 'string' && /^https:\/\/\S+$/.test(v.click) ? v.click : undefined;
    return { title: typeof v.title === 'string' && v.title ? v.title : DEFAULT_TITLE, message: v.message, ...(click ? { click } : {}) };
  } catch {
    return null;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const kind = process.argv[2] as PushKind;
    const message = parseMessage(process.argv[3]);
    if (!process.env[NO_MODEL_ENV] && PUSH_KINDS.includes(kind) && message) await sendPush(kind, message);
  } catch (err) {
    logLine(`보내기 실패: ${(err as Error).message}`);
  }
}
