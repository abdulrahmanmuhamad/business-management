import type { MsgPrivateMessage, MsgPublicKey } from '@bm/database';
import { decryptMessage, decryptPhoto, type PrivateContent } from '../../lib/message-crypto';
import { checkContactKeys, deviceKeyFor, type DeviceKey } from '../../lib/message-keys';
import { photoBytes } from './messages-api';
import type { ContactKeyState } from './model';

/** What became of one private message on this phone. The text lives in this page's memory only. */
export type Opened = { readonly state: 'open'; readonly content: PrivateContent } | { readonly state: 'removed' | 'cannot' | 'unverified' };
export type OpenedMessage = MsgPrivateMessage & { readonly opened: Opened };
/** The other person of one chat: the keys the server names for them, and which of those this phone never accepted. */
export interface Contact { readonly userId: string; readonly theirs: readonly MsgPublicKey[]; readonly state: ContactKeyState; readonly untrusted: readonly string[] }

export const CANNOT = "This message can't be opened here. It was locked with a key this phone does not have, or it was changed.";
export const UNVERIFIED = 'This message could not be verified.';
export const noteFor = (state: Opened['state']) => state === 'removed' ? 'Message removed' : state === 'cannot' ? CANNOT : state === 'unverified' ? UNVERIFIED : null;

/** Every key the server names is checked before it is used, old ones too. When the check itself fails, none is trusted. */
export async function contactFrom(userId: string, theirs: readonly MsgPublicKey[]): Promise<Contact> {
  const check = await checkContactKeys(userId, theirs).catch(() => ({ state: 'wrong' as const, untrusted: theirs.map(item => item.key_id) }));
  return { userId, theirs, state: check.state, untrusted: check.untrusted };
}

/**
 * The one way a private message is opened, for the open chat and for the list. It never throws and never hides: a message
 * that cannot be opened, or that names a key this phone never accepted, is marked as such and its text is not shown.
 */
export async function openMessage(item: MsgPrivateMessage, chatId: string, me: string, key: DeviceKey, contact: Contact): Promise<Opened> {
  if (item.removed) return { state: 'removed' };
  const envelope = item.envelope, mine = item.sender_user_id === me;
  if (envelope === null || !mine && item.sender_user_id !== contact.userId) return { state: 'cannot' };
  // Who sent it decides which key is theirs. The sender's id is also sealed into the message, so a wrong one fails to open.
  const theirKey = mine ? envelope.recipient_key_id : envelope.sender_key_id, myKey = mine ? envelope.sender_key_id : envelope.recipient_key_id;
  const found = contact.theirs.find(candidate => candidate.key_id === theirKey);
  if (found === undefined || contact.untrusted.includes(theirKey)) return { state: 'unverified' };
  // After "Start again" this phone may still hold the older key that opens the older messages.
  const own = myKey === key.keyId ? key : await deviceKeyFor(me, [myKey]).catch(() => null);
  if (own === null) return { state: 'cannot' };
  try { return { state: 'open', content: await decryptMessage({ myPrivate: own.privateKey, otherPublicKey: found.public_key, conversationId: chatId, messageId: item.id, senderUserId: item.sender_user_id, envelope }) }; }
  catch { return { state: 'cannot' }; }
}
export async function openPhoto(content: PrivateContent, chatId: string): Promise<Blob> {
  const photo = content.photo;
  if (photo === null) throw new Error('No photo.');
  return new Blob([await decryptPhoto(await photoBytes(photo.id), photo, chatId, photo.id)], { type: 'image/jpeg' });
}
