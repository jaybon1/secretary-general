/**
 * The ntfy channel (channels.ts PushChannel): this PC's ntfy server, which the phone app subscribes to. Its settings are
 * the phone-push section's top-level keys, as before channels (phone-push/ntfy.ts parseNotifySettings says which).
 * A tap opens the message's address when it has one (the session's conversation), else the settings' fixed https address.
 */
import type { PushChannel } from '../channels.ts';
import { NTFY } from '../channel-settings.ts';
import { parseNotifySettings, postNotice, readToken } from '../ntfy.ts';

export const channel: PushChannel = {
  id: NTFY,
  async send(raw, message, ctx) {
    const { settings } = parseNotifySettings(raw, ctx.root);
    if (!settings) return false;
    const fixed = settings.click && settings.click !== 'session' ? settings.click : undefined;
    const click = message.click && /^https:\/\/\S+$/.test(message.click) ? message.click : fixed;
    return postNotice(settings, { title: message.title, message: message.message, ...(click ? { click } : {}) }, { token: readToken(settings.tokenFile), logFile: ctx.logFile });
  },
};
