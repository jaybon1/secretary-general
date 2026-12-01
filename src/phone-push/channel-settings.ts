/**
 * Where the phone notices go (feature 'phone-push'): the channels set in this PC's phone-push section and which message goes
 * to which (decided 2026-11-26: the place a notice goes is swappable; ntfy now, Telegram, Discord or KakaoTalk later).
 *
 * A channel is one file, src/phone-push/channels/<id>.ts, exporting `channel` (channels.ts PushChannel), and one key in
 * the phone-push section of this-secretary.local.json holding its settings. ntfy keeps the section's top-level keys it has
 * always read (url, topic, title, priority, click, tokenFile, timeoutMs: phone-push/ntfy.ts), so a file written before
 * channels still works as it is. The section:
 *
 *   "phone-push": {
 *     "url": "http://127.0.0.1:2586", "topic": "…",              ntfy, as before (or "ntfy": { …the same keys… })
 *     "telegram": { "tokenFile": "…", "chatId": "…" },           a later channel: its file plus this one line
 *     "send": { "end": ["ntfy"], "server": ["ntfy"], "notice": ["ntfy"] },   optional: which channels get which message
 *     "noticeSources": ["job-stall"]                             optional: which notice sources also go to the phone
 *   }
 *
 * Messages: end (the Stop hook's answer line, ntfy.ts), server (the server's stuck states, scripts/phone-push/server-alert.ts),
 * notice (a row of the secretary's notices table whose source is in noticeSources, or a wake that could not be delivered:
 * src/secretary-notices/). Without `send` every channel set gets every message. This file only reads; sending is channels.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECT_ROOT } from '../core/config.ts';
import { readThisSecretary } from '../core/this-secretary.ts';
import { FEATURE, NOTICE_SOURCE } from '../core/names.ts';

export const PUSH_KINDS = ['end', 'server', 'notice'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];
/** The notice sources sent to the phone when the section does not say (the user's call, 2026-11-26: the main PC's stalled jobs only). */
export const DEFAULT_NOTICE_SOURCES: string[] = [NOTICE_SOURCE.jobStall];
/** The channel whose settings are the section's top-level keys. */
export const NTFY = 'ntfy';
/** Section keys that are not a channel. */
const ROUTING_KEYS = new Set(['send', 'noticeSources', 'enabled']);
/** The channel files' folder (beside this file). */
export const CHANNELS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'channels');

export type Section = Record<string, unknown>;

/** The phone-push section, or null (no file, no section, the feature off, enabled false, or not an object). */
export function readPushSection(root = PROJECT_ROOT): Section | null {
  const r = readThisSecretary<unknown>(FEATURE.phonePush, { root });
  if (!r.ok || !r.value || typeof r.value !== 'object' || Array.isArray(r.value)) return null;
  const v = r.value as Section;
  return v.enabled === false ? null : v;
}

const isObject = (v: unknown): v is Section => !!v && typeof v === 'object' && !Array.isArray(v);

/** A channel's own settings: ntfy's are its key's object, else the top-level keys; the others' their key's object. */
export function channelSettings(section: Section, id: string): Section | null {
  if (id === NTFY) return isObject(section[NTFY]) ? (section[NTFY] as Section) : typeof section.url === 'string' || typeof section.topic === 'string' ? section : null;
  return isObject(section[id]) ? (section[id] as Section) : null;
}

/** The channel ids set in the section whose file is there (ntfy first), in the section's order. */
export function setChannels(section: Section | null, dir = CHANNELS_DIR): string[] {
  if (!section) return [];
  const ids = [NTFY, ...Object.keys(section).filter((k) => k !== NTFY && !ROUTING_KEYS.has(k) && /^[a-z][a-z0-9-]{0,30}$/.test(k))];
  return ids.filter((id, i) => ids.indexOf(id) === i && channelSettings(section, id) && fs.existsSync(path.join(dir, `${id}.ts`)));
}

/** The channels a message of `kind` goes to: `send[kind]` when the section has it (those set only), else every channel set. */
export function channelsFor(section: Section | null, kind: PushKind, dir = CHANNELS_DIR): string[] {
  const set = setChannels(section, dir);
  const send = section && isObject(section.send) ? (section.send as Section)[kind] : undefined;
  return Array.isArray(send) ? send.filter((id): id is string => typeof id === 'string' && set.includes(id)) : set;
}

/** The notice sources that also go to the phone. */
export function noticeSources(section: Section | null): string[] {
  const v = section?.noticeSources;
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : DEFAULT_NOTICE_SOURCES;
}
