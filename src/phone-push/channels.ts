/**
 * Sending one phone message through the channels set for its kind (channel-settings.ts says which). Every sender goes
 * through here: the Stop hook's end notice (its detached child, push-send.ts), the server's stuck states
 * (scripts/phone-push/server-alert.ts) and the secretary's notices (src/secretary-notices/).
 *
 * A channel is a module src/phone-push/channels/<id>.ts exporting `channel: PushChannel`; it is loaded by its file name
 * only when the section sets it, so a new channel needs no line here. A channel that fails or throws is one line in the
 * notice log (ntfy.ts logLine) and counts as not sent; the others still go. Nothing is sent in a test run (the no-model
 * mark) or with the feature off.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from '../core/config.ts';
import { NO_MODEL_ENV } from '../core/no-model-calls.ts';
import { channelSettings, channelsFor, CHANNELS_DIR, readPushSection, type PushKind, type Section } from './channel-settings.ts';
import { logLine, notifyOn, type Notice } from './ntfy.ts';

/** What one channel file exports as `channel`. */
export interface PushChannel {
  id: string;
  /** Sends one message with the channel's own settings (channel-settings.ts channelSettings); true when it was taken. */
  send(settings: Section, message: Notice, ctx: { root: string; logFile?: string }): Promise<boolean>;
}

export interface PushResult {
  /** Channels that took it. */
  sent: string[];
  /** Channels that did not (logged). */
  failed: string[];
  /** Why nothing was tried ('' when channels were tried). */
  skipped: string;
}

export interface PushDeps {
  root?: string;
  env?: NodeJS.ProcessEnv;
  /** Instead of this PC's phone-push section. */
  section?: Section | null;
  /** Instead of loading src/phone-push/channels/<id>.ts (a test). */
  load?: (id: string) => Promise<PushChannel>;
  dir?: string;
  logFile?: string;
}

async function loadChannel(id: string, dir = CHANNELS_DIR): Promise<PushChannel> {
  const mod = (await import(pathToFileURL(path.join(dir, `${id}.ts`)).href)) as { channel?: PushChannel };
  if (!mod.channel || typeof mod.channel.send !== 'function') throw new Error(`channels/${id}.ts가 channel을 내보내지 않음`);
  return mod.channel;
}

/** One message to every channel set for `kind`. Never throws. */
export async function sendPush(kind: PushKind, message: Notice, d: PushDeps = {}): Promise<PushResult> {
  const env = d.env ?? process.env;
  const root = d.root ?? PROJECT_ROOT;
  const none = (skipped: string): PushResult => ({ sent: [], failed: [], skipped });
  if (env[NO_MODEL_ENV]) return none('test run');
  if (!notifyOn(root)) return none('feature off');
  const section = d.section !== undefined ? d.section : readPushSection(root);
  const ids = channelsFor(section, kind, d.dir);
  if (!section || !ids.length) return none('no channel');
  const out: PushResult = { sent: [], failed: [], skipped: '' };
  for (const id of ids) {
    try {
      const ch = await (d.load ?? ((x: string) => loadChannel(x, d.dir)))(id);
      if (await ch.send(channelSettings(section, id) ?? {}, message, { root, logFile: d.logFile })) out.sent.push(id);
      else out.failed.push(id);
    } catch (err) {
      logLine(`${id} 통로 실패: ${(err as Error).message}`, d.logFile);
      out.failed.push(id);
    }
  }
  return out;
}
