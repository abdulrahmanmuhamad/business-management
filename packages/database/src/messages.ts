import { withApplicationTransaction, withWorkerTransaction, type DatabasePool } from "./pool.js";

/**
 * Messages (owner, 25 Dec 2026, migrations 284 and 286; docs/engineering/messages-design.md): announcements, one team chat for each
 * location and private one-to-one chats. Every rule is checked in the database. Private chats arrive and leave encrypted:
 * nothing here can read them, and nothing here may log them. Refusals are BM403/BM404/BM409/BM422 with a msg_* constraint
 * (pin access keeps the People & access ones: person_access, person_access_fixed, passkey_step_up).
 */
export type MsgRole = "owner" | "partner" | "manager" | "employee";
export interface MsgPerson { readonly user_id: string; readonly name: string; readonly role: MsgRole; /** At the store for a set time (their mark stays on what they wrote). */ readonly guest: boolean }
/** Only on the caller's own messages; the key is absent on everyone else's. */
export interface MsgReceipt { readonly read_count: number; readonly audience_count: number }
export interface MsgPost {
  readonly id: string; readonly location_id: string; readonly location_name: string; readonly author: MsgPerson; readonly mine: boolean;
  /** Empty when removed. */
  readonly title: string; readonly body: string;
  readonly photo_id: string | null; readonly pinned: boolean; readonly urgent: boolean; readonly created_at: string; readonly edited_at: string | null;
  readonly unread: boolean; readonly removed: boolean; readonly version: number; readonly can_pin: boolean; readonly receipt?: MsgReceipt;
}
/** The message a team reply answers, as it is now. `body`: its first 300 characters, null when removed. */
export interface MsgOriginal { readonly author: MsgPerson; readonly mine: boolean; readonly body: string | null; readonly photo: boolean; readonly photo_id: string | null; readonly removed: boolean; readonly version: number }
export interface MsgTeamMessage {
  readonly id: string; readonly seq: number; readonly author: MsgPerson; readonly mine: boolean; readonly body: string | null; readonly photo_id: string | null;
  /** `original` is null when it is no longer kept. */
  readonly reply_to: { readonly id: string; readonly original: MsgOriginal | null; /** The original is from before this guest had access. */ readonly hidden: boolean } | null;
  readonly created_at: string; readonly edited_at: string | null; readonly removed: boolean; readonly version: number; readonly receipt?: MsgReceipt;
}
/** Binary values are base64url without padding. */
export interface MsgEnvelope {
  readonly v: 1; readonly sender_key_id: string; readonly recipient_key_id: string; readonly salt: string; readonly iv: string; readonly ciphertext: string;
}
export interface MsgPrivateMessage {
  readonly id: string; readonly seq: number; readonly sender_user_id: string; readonly mine: boolean; readonly envelope: MsgEnvelope | null;
  readonly photo_id: string | null; readonly created_at: string; readonly edited_at: string | null; readonly removed: boolean;
  /** Goes up with each edit. From 2 on it is sealed into the envelope. */
  readonly version: number;
  /** Only on the caller's own messages. */
  readonly read?: boolean;
}
export interface MsgPublicKey { readonly key_id: string; readonly public_key: string; readonly created_at: string; readonly active: boolean }
export interface MsgPrivateChat {
  readonly id: string; readonly other: MsgPerson; readonly can_send: boolean; readonly blocked_by_me: boolean; readonly unread: number; readonly last: MsgPrivateMessage | null;
}
export interface MsgHome {
  readonly location: { readonly id: string; readonly name: string }; readonly people_count: number; readonly can_urgent: boolean; readonly can_pin: boolean;
  readonly announcements: readonly MsgPost[]; readonly team: { readonly unread: number; readonly last: MsgTeamMessage | null };
  readonly private: readonly MsgPrivateChat[]; readonly key: { readonly ready: boolean; readonly key_id: string | null }; readonly me: MsgPerson;
}
export interface MsgPostPage { readonly items: readonly MsgPost[]; readonly next: string | null }
/** Newest pin first, at most 3 for a chat. */
export interface MsgTeamPin { readonly message: MsgTeamMessage; readonly by: MsgPerson }
export interface MsgPrivatePin { readonly message: MsgPrivateMessage; readonly by_user_id: string }
export interface MsgPinnedPost { readonly id: string; readonly title: string; readonly urgent: boolean }
export interface MsgTeamPage { readonly items: readonly MsgTeamMessage[]; readonly has_more: boolean; readonly people_count: number;
  /** The store's pinned announcements, newest first (at most 5): they come before the pins of the chat. */ readonly pinned_posts: readonly MsgPinnedPost[]; readonly pins: readonly MsgTeamPin[] }
export interface MsgPrivatePage {
  readonly chat: MsgPrivateChat; readonly items: readonly MsgPrivateMessage[]; readonly has_more: boolean;
  /** On every page: the active keys and every key used by any message still kept in this chat. */
  readonly keys: { readonly mine: readonly MsgPublicKey[]; readonly theirs: readonly MsgPublicKey[] };
  readonly pins: readonly MsgPrivatePin[];
}
export interface MsgReaders { readonly read: readonly { readonly person: MsgPerson; readonly at: string }[]; readonly not_yet: readonly MsgPerson[] }
export interface MsgPersonRow extends MsgPerson { readonly has_key: boolean; readonly chat_id: string | null }
/** A wrapped copy of the private key as the browser sends it. */
export interface MsgWrapInput {
  readonly kind: "recovery" | "passkey"; readonly credential_id: string | null; readonly prf_salt: string | null;
  readonly salt: string; readonly iv: string; readonly wrapped: string;
}
/** As the server keeps it: which key it opens, and since when another took its place (null: in use). */
export interface MsgWrap extends MsgWrapInput { readonly key_id: string; readonly retired_at: string | null }
export interface MsgKeyState {
  readonly user_id: string; readonly key: MsgPublicKey | null;
  /** Every public key of the caller, the active one first. */
  readonly keys: readonly MsgPublicKey[];
  /** Every copy still kept, the ones in use first, then the newest. */
  readonly wraps: readonly MsgWrap[];
}
export interface MsgPinAccess { readonly on: boolean; readonly editable: boolean }
export interface MsgPhotoFile { readonly media_type: string; readonly bytes: Buffer; readonly encrypted: boolean }
export interface MsgOk { readonly ok: true }

type Session = { readonly sessionId: string };
type Page = { readonly beforeSeq?: number | null; readonly afterSeq?: number | null };

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const row = (await client.query<{ result: T | null }>(sql, [...values])).rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Messages unavailable.");
    return row;
  });
}

export const msgHome = (pool: DatabasePool, input: Session & { readonly locationId: string }) =>
  call<MsgHome>(pool, "SELECT bm.msg_home($1,$2) AS result", [input.sessionId, input.locationId]);
/** Unread messages: all together for the menu badge, at each store, and in private chats, which belong to no store (migration 292). */
export interface MsgUnread { readonly unread: number; readonly capped: boolean; readonly private: number; readonly stores: readonly { readonly location_id: string; readonly unread: number }[] }
/** For the menu badge: every location and private chat of the person. */
export const msgUnread = (pool: DatabasePool, input: Session) =>
  call<MsgUnread>(pool, "SELECT bm.msg_unread($1) AS result", [input.sessionId]);

export const msgPosts = (pool: DatabasePool, input: Session & { readonly locationId: string; readonly beforeId?: string | null }) =>
  call<MsgPostPage>(pool, "SELECT bm.msg_posts($1,$2,$3) AS result", [input.sessionId, input.locationId, input.beforeId ?? null]);
export const msgPost = (pool: DatabasePool, input: Session & { readonly id: string }) =>
  call<MsgPost>(pool, "SELECT bm.msg_post($1,$2) AS result", [input.sessionId, input.id]);
export const msgPostCreate = (pool: DatabasePool, input: Session & { readonly id: string; readonly locationId: string; readonly title: string; readonly body: string;
  readonly photoId?: string | null; readonly pinned: boolean; readonly urgent: boolean }) =>
  call<MsgPost>(pool, "SELECT bm.msg_post_create($1,$2,$3,$4,$5,$6,$7,$8) AS result",
    [input.sessionId, input.id, input.locationId, input.title, input.body, input.photoId ?? null, input.pinned, input.urgent]);
export const msgPostEdit = (pool: DatabasePool, input: Session & { readonly id: string; readonly title: string; readonly body: string; readonly expectedVersion: number }) =>
  call<MsgPost>(pool, "SELECT bm.msg_post_edit($1,$2,$3,$4,$5) AS result", [input.sessionId, input.id, input.title, input.body, input.expectedVersion]);
export const msgPostPin = (pool: DatabasePool, input: Session & { readonly id: string; readonly pinned: boolean }) =>
  call<MsgPost>(pool, "SELECT bm.msg_post_pin($1,$2,$3) AS result", [input.sessionId, input.id, input.pinned]);

export const msgTeam = (pool: DatabasePool, input: Session & Page & { readonly locationId: string }) =>
  call<MsgTeamPage>(pool, "SELECT bm.msg_team($1,$2,$3,$4) AS result", [input.sessionId, input.locationId, input.beforeSeq ?? null, input.afterSeq ?? null]);
/** BM409 msg_reply: the message it answers was removed, is gone, or is not in this team chat. */
export const msgTeamSend = (pool: DatabasePool, input: Session & { readonly id: string; readonly locationId: string; readonly body: string; readonly photoId?: string | null; readonly replyTo?: string | null }) =>
  call<MsgTeamMessage>(pool, "SELECT bm.msg_team_send($1,$2,$3,$4,$5,$6) AS result", [input.sessionId, input.id, input.locationId, input.body, input.photoId ?? null, input.replyTo ?? null]);
export const msgTeamEdit = (pool: DatabasePool, input: Session & { readonly id: string; readonly body: string; readonly expectedVersion: number }) =>
  call<MsgTeamMessage>(pool, "SELECT bm.msg_team_edit($1,$2,$3,$4) AS result", [input.sessionId, input.id, input.body, input.expectedVersion]);

/** `versions`: the version on the screen for each id. An item edited since then stays unread. */
export const msgRead = (pool: DatabasePool, input: Session & { readonly ids: readonly string[]; readonly versions?: readonly number[] }) =>
  call<MsgOk>(pool, "SELECT bm.msg_read($1,$2::uuid[],$3::integer[]) AS result", [input.sessionId, [...input.ids], input.versions === undefined ? null : [...input.versions]]);
export const msgRemove = (pool: DatabasePool, input: Session & { readonly id: string }) =>
  call<MsgOk>(pool, "SELECT bm.msg_remove($1,$2) AS result", [input.sessionId, input.id]);
/** A team or private message, by anyone in that chat. BM409 msg_chat_pin_limit: 3 are pinned already; msg_changed: it was removed. */
export const msgChatPin = (pool: DatabasePool, input: Session & { readonly id: string; readonly pinned: boolean }) =>
  call<MsgOk>(pool, "SELECT bm.msg_chat_pin($1,$2,$3) AS result", [input.sessionId, input.id, input.pinned]);
/** The author only; BM404 for anyone else. */
export const msgReaders = (pool: DatabasePool, input: Session & { readonly id: string }) =>
  call<MsgReaders>(pool, "SELECT bm.msg_readers($1,$2) AS result", [input.sessionId, input.id]);
export const msgPeople = (pool: DatabasePool, input: Session & { readonly locationId: string }) =>
  call<{ readonly items: readonly MsgPersonRow[] }>(pool, "SELECT bm.msg_people($1,$2) AS result", [input.sessionId, input.locationId]);

export const msgPrivateOpen = (pool: DatabasePool, input: Session & { readonly userId: string }) =>
  call<MsgPrivateChat>(pool, "SELECT bm.msg_private_open($1,$2) AS result", [input.sessionId, input.userId]);
export const msgPrivateMessages = (pool: DatabasePool, input: Session & Page & { readonly chatId: string }) =>
  call<MsgPrivatePage>(pool, "SELECT bm.msg_private_messages($1,$2,$3,$4) AS result", [input.sessionId, input.chatId, input.beforeSeq ?? null, input.afterSeq ?? null]);
/** BM409 msg_key_changed: the envelope was made for a key the other person no longer uses; msg_own_key_changed: with an old key of the sender's. */
export const msgPrivateSend = (pool: DatabasePool, input: Session & { readonly id: string; readonly chatId: string; readonly envelope: MsgEnvelope; readonly photoId?: string | null }) =>
  call<MsgPrivateMessage>(pool, "SELECT bm.msg_private_send($1,$2,$3,$4::jsonb,$5) AS result",
    [input.sessionId, input.id, input.chatId, JSON.stringify(input.envelope), input.photoId ?? null]);
/** Own message only. The envelope takes the place of the old one and is sealed as version expectedVersion + 1. BM409 msg_changed, and the refusals of msgPrivateSend. */
export const msgPrivateEdit = (pool: DatabasePool, input: Session & { readonly id: string; readonly chatId: string; readonly envelope: MsgEnvelope; readonly expectedVersion: number }) =>
  call<MsgPrivateMessage>(pool, "SELECT bm.msg_private_edit($1,$2,$3,$4::jsonb,$5) AS result",
    [input.sessionId, input.chatId, input.id, JSON.stringify(input.envelope), input.expectedVersion]);
export const msgBlock = (pool: DatabasePool, input: Session & { readonly userId: string; readonly blocked: boolean }) =>
  call<MsgOk>(pool, "SELECT bm.msg_block($1,$2,$3) AS result", [input.sessionId, input.userId, input.blocked]);

/** A photo waits here until a message names it. For a private chat the bytes are already encrypted and the type is not kept. At most 100 a day (BM422 msg_photo_limit). */
export const msgPhotoAdd = (pool: DatabasePool, input: Session & { readonly id: string; readonly mediaType: string; readonly bytes: Uint8Array }
  & ({ readonly locationId: string; readonly chatId?: null } | { readonly chatId: string; readonly locationId?: null })) =>
  call<{ readonly id: string }>(pool, "SELECT bm.msg_photo_add($1,$2,$3,$4,$5,$6) AS result",
    [input.sessionId, input.id, input.locationId ?? null, input.chatId ?? null, input.mediaType, Buffer.from(input.bytes)]);
export const msgPhoto = (pool: DatabasePool, input: Session & { readonly id: string }): Promise<MsgPhotoFile> =>
  withApplicationTransaction(pool, async (client) => {
    const row = (await client.query<MsgPhotoFile>("SELECT media_type, bytes, encrypted FROM bm.msg_photo($1,$2)", [input.sessionId, input.id])).rows[0];
    if (row === undefined) throw new Error("Messages unavailable.");
    return row;
  });

export const msgKeyState = (pool: DatabasePool, input: Session) =>
  call<MsgKeyState>(pool, "SELECT bm.msg_key_state($1) AS result", [input.sessionId]);
/** replaces: the active key id this one takes the place of, or null for a first key. Anything else is BM409 msg_key_exists. At most 5 a day (BM422 msg_key_limit). */
export const msgKeyCreate = (pool: DatabasePool, input: Session & { readonly keyId: string; readonly publicKey: string; readonly wraps: readonly MsgWrapInput[]; readonly replaces: string | null }) =>
  call<MsgKeyState>(pool, "SELECT bm.msg_key_create($1,$2,$3,$4::jsonb,$5) AS result",
    [input.sessionId, input.keyId, input.publicKey, JSON.stringify(input.wraps), input.replaces]);
/** The copy it replaces is kept 30 days, or 365 without a recent passkey sign-in. At most 10 a day (BM422 msg_wrap_limit). */
export const msgWrapSet = (pool: DatabasePool, input: Session & { readonly keyId: string; readonly wrap: MsgWrapInput }) =>
  call<MsgKeyState>(pool, "SELECT bm.msg_wrap_set($1,$2,$3::jsonb) AS result", [input.sessionId, input.keyId, JSON.stringify(input.wrap)]);

type PinAccess = Session & { readonly membershipId: string; readonly locationId: string };
export const msgPinAccess = (pool: DatabasePool, input: PinAccess) =>
  call<MsgPinAccess>(pool, "SELECT bm.msg_pin_access_read($1,$2,$3) AS result", [input.sessionId, input.membershipId, input.locationId]);
/** Needs a passkey sign-in in the last 10 minutes (BM403 passkey_step_up). */
export const msgPinAccessSet = (pool: DatabasePool, input: PinAccess & { readonly on: boolean }) =>
  call<MsgPinAccess>(pool, "SELECT bm.msg_pin_access_set($1,$2,$3,$4) AS result", [input.sessionId, input.membershipId, input.locationId, input.on]);

export interface MessagePurge { readonly status: "idle" | "processed"; readonly messages: number; readonly announcements: number; readonly photos: number; readonly key_copies: number; readonly more: boolean }
/** Worker: one batch of chat older than a year, announcements older than three years, photos never sent and replaced key copies past their time. `more`: run it again soon. */
export async function purgeExpiredMessages(pool: DatabasePool, batchLimit = 200): Promise<MessagePurge> {
  return withWorkerTransaction(pool, async (client) => {
    const row = (await client.query<{ result: MessagePurge }>("SELECT bm.msg_purge($1) AS result", [batchLimit])).rows[0]?.result;
    if (row === undefined) throw new Error("Message purge unavailable.");
    return row;
  });
}
