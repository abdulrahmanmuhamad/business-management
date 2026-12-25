import type { MsgPrivateMessage, MsgPublicKey } from '@bm/database';
import { decryptMessage, decryptPhoto, type PrivateContent } from '../../lib/message-crypto';
import { deviceKeyFor, type DeviceKey } from '../../lib/message-keys';
import { photoBytes } from './messages-api';

/** What became of one private message on this phone. The text lives in this page's memory only. */
export type Opened = { readonly state: 'open'; readonly content: PrivateContent } | { readonly state: 'removed' | 'cannot' | 'untrusted' };
export type OpenedMessage = MsgPrivateMessage & { readonly opened: Opened };

export const CANNOT = "This message can't be opened. It was locked with a key you no longer have, or it was changed.";
export const UNTRUSTED = "Not shown: it came with a security key you have not accepted yet.";

/** Opens one message. It never throws and never hides: a message that cannot be opened is shown as such. */
export async function openMessage(item: MsgPrivateMessage, chatId: string, me: string, key: DeviceKey, theirs: readonly MsgPublicKey[], untrusted: readonly string[]): Promise<Opened> {
  if (item.removed) return { state: 'removed' };
  const envelope = item.envelope;
  if (envelope === null) return { state: 'cannot' };
  // Who sent it decides which key is theirs. The sender's id is also sealed into the message, so a wrong one fails to open.
  const mine = item.sender_user_id === me, theirKey = mine ? envelope.recipient_key_id : envelope.sender_key_id;
  if (untrusted.includes(theirKey)) return { state: 'untrusted' };
  const found = theirs.find(candidate => candidate.key_id === theirKey), myKey = mine ? envelope.sender_key_id : envelope.recipient_key_id;
  // After "Start again" this phone may still have the older key that opens the older messages.
  const own = myKey === key.keyId ? key : await deviceKeyFor(me, [myKey]).catch(() => null);
  if (found === undefined || own === null) return { state: 'cannot' };
  try { return { state: 'open', content: await decryptMessage({ myPrivate: own.privateKey, otherPublicKey: found.public_key, conversationId: chatId, messageId: item.id, senderUserId: item.sender_user_id, envelope }) }; }
  catch { return { state: 'cannot' }; }
}
export async function openPhoto(content: PrivateContent, chatId: string): Promise<Blob> {
  const photo = content.photo;
  if (photo === null) throw new Error('No photo.');
  return new Blob([await decryptPhoto(await photoBytes(photo.id), photo, chatId, photo.id)], { type: 'image/jpeg' });
}
