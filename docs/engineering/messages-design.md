# Messages: design and contract (25 Dec 2026)

Status: Messages is on `main` (PR 353, migration head 285). Replies and editing private messages (migration 286) are built on `feat/messages-reply`: not merged, not deployed.
Screens: https://claude.ai/artifact/WD1LJaV42TmCombkcJXkje (sample people).

## Owner decisions
1. One **Messages** page: Announcements, Team chat (one per location), Private one-to-one chats between people who share a location, including its managers.
2. Reading is recorded automatically. There is no "I read it" button. **Only the sender or poster** can learn who read something. Not managers, not the owner. The server must not return read data to anyone else.
3. A private chat can be read by its two people only. No report, support, export, audit or owner path shows it.
4. Private chats use full end-to-end encryption, **and a person gets all previous messages back on a new device**.
5. Employees post announcements directly, with no approval. They cannot pin unless given that access.
6. Chat is kept one year, announcements three years.

## Defaults we chose (label them as such; owner may change)
- Managers, partners and the owner can pin. Employees cannot until "Pin announcements" is switched on in People & access.
- Only managers, partners and the owner can mark an announcement urgent.
- Photos: one per message, at most 1 MB after resizing on the device. No video or voice.
- Author can edit and remove any own message, private ones too, at any time. Nobody else can, whatever their role. An edited message shows "Edited", a removed one "Message removed".
- A team or private message can answer another one of the same chat (approved 25 Dec 2026, see "Replies and edits"). Announcements get no replies.
- A person can block another in private chat.
- Phone alert text never carries message content.

## Who is at a location (audience)
Active membership in the tenant AND (primary_owner, or partner with all stores, or an active in-date assignment at the location, any role; `store_partner` people count through their assignments). Support sessions, accountants, guests without a login and revoked people are never included. Chat is available off shift. Two people share a private chat if there is at least one location where both are in the audience. If they stop sharing one, both can still read, nobody can send.

**Guests** (owner, 26 Dec 2026, migration 287). A guest (an active `bm.guest_passes` row at the location) is in the audience like an employee, but sees only announcements and team messages they wrote, that were sent to them, or that are pinned now. "Sent to them" is their row in `bm.msg_reads`, so a guest who returns sees both stays and not the time between. `bm.msg_shown` is the one rule: lists, the home page, one item, readers, photos, marking as read, and what a reply quotes (`reply_to.hidden`: "A message from before you joined") all use it. Any new read of a team message or announcement must too. Every person carries `guest`; the purple "Guest" tag stays on what a guest wrote after the access ended. Private chats are not limited.

## Private chat encryption (version 1)

Only WebCrypto. No new dependencies, no home-made primitives.

### Keys
- Each user has one active **account key pair**: ECDH P-256, made on their device. `key_id` = lowercase hex SHA-256 of the raw 65-byte public key.
- The private key leaves the device only wrapped (AES-256-GCM over PKCS8). The server stores the public key and the wrapped copies.
- **On a device**: the private key is re-imported as a *non-extractable* CryptoKey and kept in IndexedDB, indexed by user id. If the person chooses "This is a shared phone", it stays in memory for that tab only.

### Getting old messages back
Two ways to unwrap, either one is enough:
1. **Recovery code** (always made): 28 characters of Crockford base32 = 140 random bits, shown as 7 groups of 4. Wrapping key = HKDF-SHA-256(code bytes, salt = 32 random bytes, info = `bm-messages/v1/recovery`). It is high-entropy, so it cannot be guessed offline. **Never replace it with a short PIN**: the server holds the wrapped copy, so a PIN could be guessed by anyone with the database.
2. **Passkey** (offered when supported): WebAuthn PRF output from the person's own passkey, HKDF-SHA-256 with info `bm-messages/v1/passkey`. The PRF salt is random, stored per wrap. Browsers or passkeys without PRF fall back to the code. PRF is only a convenience: the recovery code always exists.

AES-GCM AAD for wraps: UTF-8 of `bm-messages/v1/wrap|<user_id>|<key_id>|<recovery|passkey>`.

All ciphertext stays on the server, so once the private key is unwrapped on a new phone every earlier message opens. The server never receives the code, the PRF output, the private key or message text, in a request, a log, an error or telemetry.

If someone loses every device, passkey and the code, nobody can restore the messages. They "Start again" with a new key pair. Old messages stay unreadable for them. The screens say this plainly before setup finishes, and setup cannot finish until the person types back two groups of the code.

A lost code can be replaced (new code, same key pair) after unwrapping with the passkey or old code. The new wrap takes the place of the old one.

A replaced copy is **retired, not deleted**, so someone with a stolen session cannot destroy a person's history by writing a useless copy over a good one (the server cannot tell whether a copy is valid):
- Replaced by a session with a passkey sign-in in the last 10 minutes: kept 30 days. By any other session: 365 days. Nothing is refused for lack of a passkey, because that would lock out someone who lost it.
- Copies of a key that was replaced ("Start again") stay 365 days after that, whoever did it.
- `msgKeyState.wraps` returns every copy still kept, so an earlier code or passkey still opens its key. The worker clears them afterwards.
- Each such change sends the person, and nobody else, the notice "Your private chat security changed".
- Per person and 24 hours: 5 new keys, 10 wrap changes.

### Messages
- Shared secret = ECDH(my private, their public), 256 bits. Per-message key = HKDF-SHA-256(shared secret, salt = 16 random bytes, info = `bm-messages/v1/message|<conversation_id>|<low key_id>|<high key_id>`), key ids in byte order.
- AES-256-GCM, 12 random bytes IV, 128-bit tag. AAD = UTF-8 of `bm-messages/v1/message|<conversation_id>|<message_id>|<sender user_id>|<sender key_id>|<recipient key_id>`, and for an edited message also `|<revision>` (2, 3, ...). The first revision has no number, so messages from before editing open unchanged. `message_id` is a UUIDv4 made by the sender's device; the server refuses a reused id.
- Plaintext = UTF-8 JSON `{"v":1,"text":string,"photo":null|{"id":uuid,"key":b64url,"iv":b64url,"sha256":hex,"type":"image/jpeg","w":n,"h":n},"reply_to":uuid}`, where `reply_to` is left out when the message answers none, preceded by a 4-byte big-endian length and zero-padded to a multiple of 256 bytes.
- A photo is encrypted with its own random AES-256-GCM key. AAD = `bm-messages/v1/photo|<conversation_id>|<photo_id>`. The key travels inside the message.
- Every message names both key ids. Old public keys stay on the server, so old messages open after the other person starts again.
- Binary in JSON is base64url without padding.

### Replies and edits
**Replies.** A private reply carries the id of the original inside the encrypted content. The server is not told: a request that names it is refused, a CHECK keeps `reply_to` empty on private rows, and the app never asks for a quoted message by its id. The phone looks the original up among the pages it has loaded. The name and text of a quote always come from that message, never from the reply, so nobody can put words in another person's mouth. While the original is not loaded, the quote says "An earlier message. Tap to show it."; a tap loads older pages, at most 10 at a time.
A team reply is sent with `reply_to`. The server checks that the original is in the same team chat and not removed (one answer, BM409 `msg_reply`, for every reason), and gives the original as it is now with each reply. A message sent again after a lost answer is given back even if the original was removed meanwhile.
A quote follows its original: new words after an edit, "Message removed", and "Original message no longer available" once the original is cleared after a year. There is no foreign key, so removing or clearing an original never touches its replies. A removed team reply also forgets what it answered.
The unsent reply target is one id for each chat, kept with the unsent words. It is part of the draft's signature, so the same words to another message are another message.

**The small photo in a quote** (owner, 27 Dec 2026, migration 288). A quote and the "Replying to" bar show a small copy of the original's photo. In team chat the reply names it (`original.photo_id`) and `/photos/{id}` still decides who gets it. In private chat a quote never asks for a photo: the request, right after a reply arrives, would tell the server which message is answered. So the chat always loads its newest 20 photos, newest first, whether or not anything answers them (`private-photos.ts`), and the quote uses what is already open on the phone. For an older photo it shows a camera until that part of the chat was on the screen.

**Unsent words** (owner, 27 Dec 2026). Phones drop a page that waits too long and load it again, so what is typed (text, photo, reply target, a new announcement) is kept on the phone: `saved-draft.ts`. IndexedDB `bm-message-drafts`, AES-256-GCM with a non-extractable key made there, AAD = the box's id, so no message text lies readable in storage. This protects against looking through the storage, not against someone who can run code in the app. Nothing about it is sent. It goes when the message is sent or emptied, at sign-out, and after 7 days. The attempt's id is kept too: a message that arrived while the page went is recognised in the chat and not sent twice; its photo gets a new id, because a private photo is encrypted afresh. On a shared phone a private chat keeps unsent words in the tab only, like the key, and the browser asks before the page goes. The edit sheets are not kept.

**Pinned messages** (owner, 27 Dec 2026, migration 289). Anyone in a team chat, and either person in a private one, can pin a message or take a pin away (`msg_messages.chat_pinned_at/by`, `PATCH /items/{id} {pinned}`, at most 3 for each chat, BM409 `msg_chat_pin_limit`). It is not the pin of an announcement (`pinned`), which needs pin access. Both show above the team chat, pinned announcements always first. Every page of a chat carries its pins, so they reach other screens with the next check. A removed message loses its pin; an edit keeps it. A guest does not get a pinned message from before they had access. In a private chat the server learns which message is pinned and by whom, never the words; pinning needs a chat one can write in, unpinning does not.

**An open chat on a phone** is fixed to the visible part of the window (`room-frame.ts`), so the keyboard never slides the header away or leaves a gap.

**Edits of private messages.** An edit is a whole new envelope, with a new salt and IV, for the keys in use now. The photo and `reply_to` go along inside. Its revision is `msg_messages.version`: the author seals `expected_version + 1` into the AAD. The database checks the author, the chat, that it is not removed, the version, that writing is allowed now, and both active keys. It overwrites the old ciphertext and starts "read" again. The same envelope sent again after a lost answer is one edit.
"Edited" in a private chat comes from the sealed revision, not from a flag of the server. The server cannot show an older envelope as the current revision. It can still hold an edit back and go on giving the older revision with its own number, as it can hold back a new message; a screen that already has the newer one keeps it.

**A page opened before this release** keeps working until it is loaded again. It shows a private reply without its quote. It keeps showing the words it already opened when they are edited, and shows an edited message it opens for the first time as "can't be opened". It reports version 1 as read, which the server does not count for an edited message, so the author never sees a false "Read".

### A changed key
The device remembers each contact's key id the first time it sees it (IndexedDB). If it later differs, the chat shows "<Name>'s security key changed" and sending stops until the person continues. A "Check security number" screen shows 60 digits, identical on both phones: SHA-256 of `bm-messages/v1/number|` + low key id + high key id, taken as 12 groups of 5 digits (each group = 5-byte window mod 100000, windows from an iterated SHA-256 stream).

### What this does and does not protect
Protected: database, backups, server logs, the owner, managers, support, exports.
Not protected, and to be said honestly: who talks to whom and when; a person who shows or forwards a chat; an unlocked phone; a malicious change to the web app itself (a browser app gets its code from the server); no forward secrecy (a stolen private key opens old messages), which is the price of getting history back.

Limits found in the review of 25 Dec 2026, accepted and to be said when asked:
- The server can drop, delay or reorder messages and set their times: `seq` and `created_at` are not authenticated. Replaying a message under another id, chat or direction is stopped by the AAD.
- The first contact trusts the server. "Protected: the database" is true for reading what is stored, not against an active operator who swaps keys before two people first talk. The security number is the check for that.
- Key pairs are static. Whoever holds a person's private key can also forge messages to that person, and a recipient could make a message that looks like the other person's. Messages are not proof of who wrote them.
- Removing or editing a message overwrites the live row. Encrypted copies stay in backups until those expire.
- The size of a photo is not padded.
- Tapping a quote whose original is far back loads older pages and stops at the one that has it. The server sees that pages were asked for, as when someone scrolls back, so it could guess the page (50 messages), not the message.
- Someone who starts again from a stolen inbox gets a working identity towards contacts who press Continue. It never opens old messages.

Wording: "Only the two of you can read this" holds for the owner, managers, support, exports and backups, with these exceptions one tap away. Do not write "nobody can ever", "deleted everywhere" or "we cannot".

## Database (migrations 284 and 286; append-only, existing files are never edited)
Tables in `bm`, FORCE RLS, executor-only policy, no grants to `bm_app` or `bm_worker`. Only session-first SECURITY DEFINER functions named `bm.msg_*` are granted to `bm_app`. Rows are tenant-scoped; keys belong to a (tenant_id, user_id).

Tables (names may be refined): `msg_channels` (kind `announcements|team|private`, location or user pair), `msg_messages` (with a per-channel increasing `seq`), `msg_reads`, `msg_photos` (bytea, at most 1,100,000 bytes), `msg_user_keys`, `msg_key_wraps`, `msg_blocks`, `msg_pin_access`.
`msg_messages` has a CHECK: private rows have ciphertext and no plaintext body or title; other rows have no ciphertext. `reply_to` (286) is allowed on team rows only, and a private row with `version > 1` always has `edited_at`.

## TypeScript boundary: `packages/database/src/messages.ts`
All take `(pool, { sessionId, ... })` and return exactly these JSON shapes. Times are UTC ISO strings. Errors: SQLSTATE BM403/BM404/BM409/BM422 with a `msg_*` constraint.

```ts
export interface MsgPerson { user_id: string; name: string; role: "owner" | "partner" | "manager" | "employee" }
export interface MsgReceipt { read_count: number; audience_count: number }              // present ONLY on the caller's own messages
export interface MsgPost {                                                               // announcement
  id: string; location_id: string; location_name: string; author: MsgPerson; mine: boolean; title: string; body: string;
  photo_id: string | null; pinned: boolean; urgent: boolean; created_at: string; edited_at: string | null; unread: boolean;
  removed: boolean; version: number; can_pin: boolean; receipt?: MsgReceipt }
export interface MsgTeamMessage { id: string; seq: number; author: MsgPerson; mine: boolean; body: string | null; photo_id: string | null;
  reply_to: { id: string; original: MsgOriginal | null /* no longer kept */ } | null; created_at: string; edited_at: string | null; removed: boolean; version: number; receipt?: MsgReceipt }
export interface MsgOriginal { author: MsgPerson; mine: boolean; body: string | null /* 300 characters */; photo: boolean; photo_id: string | null; removed: boolean; version: number }
export interface MsgEnvelope { v: 1; sender_key_id: string; recipient_key_id: string; salt: string; iv: string; ciphertext: string }
export interface MsgPrivateMessage { id: string; seq: number; sender_user_id: string; mine: boolean; envelope: MsgEnvelope | null;
  photo_id: string | null; created_at: string; edited_at: string | null; removed: boolean; version: number; read?: boolean }        // read ONLY on the caller's own messages
export interface MsgPublicKey { key_id: string; public_key: string; created_at: string; active: boolean }
export interface MsgPrivateChat { id: string; other: MsgPerson; can_send: boolean; blocked_by_me: boolean; unread: number; last: MsgPrivateMessage | null }

msgHome({ locationId })              -> { location: {id, name}; people_count: number; can_urgent: boolean; can_pin: boolean;
                                          announcements: MsgPost[] /* pinned first, newest, max 20 */; team: { unread: number; last: MsgTeamMessage | null };
                                          private: MsgPrivateChat[]; key: { ready: boolean; key_id: string | null } ; me: MsgPerson }
msgUnread({})                        -> { unread: number; capped: boolean }               // all locations, for the menu badge
msgPosts({ locationId, beforeId? })  -> { items: MsgPost[]; next: string | null }
msgPost({ id })                      -> MsgPost
msgPostCreate({ id, locationId, title, body, photoId?, pinned, urgent }) -> MsgPost
msgPostEdit({ id, title, body, expectedVersion }) -> MsgPost
msgPostPin({ id, pinned })           -> MsgPost
msgTeam({ locationId, beforeSeq?, afterSeq? }) -> { items: MsgTeamMessage[] /* ascending, max 50 */; has_more: boolean; people_count: number }
msgTeamSend({ id, locationId, body, photoId?, replyTo? }) -> MsgTeamMessage
msgTeamEdit({ id, body, expectedVersion }) -> MsgTeamMessage
msgRead({ ids, versions? })                     -> { ok: true }                                      // max 100; own and unavailable ids are ignored silently
msgRemove({ id })                    -> { ok: true }                                      // own only; private ciphertext and photo bytes are wiped
msgReaders({ id })                   -> { read: { person: MsgPerson; at: string }[]; not_yet: MsgPerson[] }   // author only, otherwise BM404
msgPeople({ locationId })            -> { items: (MsgPerson & { has_key: boolean; chat_id: string | null })[] }
msgPrivateOpen({ userId })           -> MsgPrivateChat                                    // get or create, idempotent
msgPrivateMessages({ chatId, beforeSeq?, afterSeq? }) -> { chat: MsgPrivateChat; items: MsgPrivateMessage[]; has_more: boolean; keys: { mine: MsgPublicKey[]; theirs: MsgPublicKey[] } }
msgPrivateSend({ id, chatId, envelope, photoId? }) -> MsgPrivateMessage                   // BM409 msg_key_changed when recipient_key_id is not their active key
msgPrivateEdit({ id, chatId, envelope, expectedVersion }) -> MsgPrivateMessage           // own only; BM409 msg_changed, and the refusals of msgPrivateSend
msgBlock({ userId, blocked })        -> { ok: true }
msgPhotoAdd({ id, locationId | chatId, mediaType, bytes }) -> { id: string }              // unattached photos are cleared after 24 h
msgPhoto({ id })                     -> { media_type: string; bytes: Buffer; encrypted: boolean }
msgKeyState({})                      -> { user_id: string; key: MsgPublicKey | null; keys: MsgPublicKey[] /* all of the caller's own */; wraps: MsgWrap[] /* every kept one: in use first, then newest */ }
msgKeyCreate({ keyId, publicKey, wraps, replaces: string | null }) -> same as msgKeyState // replaces must equal the active key id; needs one recovery wrap; BM422 msg_key_limit after 5 in 24 h
msgWrapSet({ keyId, wrap })          -> same as msgKeyState                               // replaces the recovery wrap, or adds/replaces a passkey's wrap; BM422 msg_wrap_limit after 10 in 24 h
msgPinAccess({ membershipId, locationId }) -> { on: boolean; editable: boolean }          // same authority as person access
msgPinAccessSet({ membershipId, locationId, on }) -> { on: boolean; editable: boolean }   // passkey step-up, like person access
interface MsgWrap { kind: "recovery" | "passkey"; credential_id: string | null; prf_salt: string | null; salt: string; iv: string; wrapped: string;
  key_id: string; retired_at: string | null }                                            // these two only in replies; what is sent is MsgWrapInput, without them
```
Limits: title 1-120, body 1-4000, ciphertext at most 24 KB. 100 photos per person in 24 h (BM422 `msg_photo_limit`), at most 20 waiting for their message. A sender's own stale key is BM409 `msg_own_key_changed`.

A caller sees `receipt`/`read` keys only on own messages; for others the key is absent, not null.

"Read" always means the current words. When the author edits a post, a team message or a private message, earlier readers no longer count and see it as unread again, without a new notice. An edit that changes nothing does nothing. An edit by an author who may not pin takes the post off the pin.

The people a message goes to are fixed when it is sent. Someone who joins the location later can read it, but it does not count as unread for them. `audience_count` leaves out the author and people who left without reading.

`msgPrivateMessages.keys` holds, on every page, the active key of each person and every key used by any message still kept in that chat, because a new device decides which keys to trust the first time it opens the chat. Keys never used in the chat are left out.

Worker: `purgeExpiredMessages(pool)` removes chat older than 1 year, announcements older than 3 years (with reads and photos) unattached photos after 24 h, and retired key copies past their time, in small batches, on the worker's schedule.

Notices: new kinds `announcement`, `message` and `message_key` in the existing inbox. At most one unread notice per person per channel. Push only, never email. When the person is an employee outside a published shift window, the notice goes to the inbox with no push, unless the announcement is urgent. Titles contain no names or content: "New announcement", "New team message", "New private message". `message_key` ("Your private chat security changed") goes only to the person whose keys changed, also off shift, one for each change, never by email. A private notice opens `/messages?location=<id>&view=private&id=<chat id>`. None of these notices is in the owner's customer export: they would show who was written to and when it was read.

## HTTP: `/api/v1/messages/...` (bodies and replies are the shapes above, snake_case)
| Route | Methods |
|---|---|
| `/home?location=` | GET |
| `/unread` | GET |
| `/posts?location=&before=` | GET, POST |
| `/posts/{id}` | GET, PATCH `{title, body, expected_version}` or `{pinned}` |
| `/team?location=&before=&after=` | GET, POST `{id, body, photo_id, reply_to}` |
| `/team/{id}` | PATCH `{body, expected_version}` |
| `/reads` | POST `{ids, versions}` |
| `/items/{id}` | DELETE |
| `/items/{id}/readers` | GET |
| `/people?location=` | GET |
| `/private` | POST `{user_id}` |
| `/private/{chatId}?before=&after=` | GET, POST `{id, envelope, photo_id}`, PATCH `{id, envelope, expected_version}` |
| `/blocks` | PUT `{user_id, blocked}` |
| `/photos` | POST octet-stream, headers `x-photo-id`, `x-photo-type`, and `?location=` or `?chat=` |
| `/photos/{id}` | GET |
| `/keys` | GET, POST `{key_id, public_key, wraps, replaces}` |
| `/keys/{keyId}/wraps` | PUT (one wrap) |
| `/pin-access?membership=&location=` | GET, PUT `{membership_id, location_id, on}` |

Same-origin checks, `no-store`, rate limits, `{code, message}` errors as in `document-routes.ts`. 409 `KEY_CHANGED` for a stale recipient key. Encrypted photos are served as `application/octet-stream` with `nosniff`; plain photos are re-encoded or checked as JPEG/PNG/WebP before storing. Private requests are never logged with bodies.

## Browser module: `apps/web/lib/message-crypto.ts` (pure) and `apps/web/lib/message-keys.ts` (IndexedDB, WebAuthn)
```ts
// message-crypto.ts
generateAccountKey(): Promise<{ keyId; publicKey: string; privateKey: CryptoKey /* extractable, setup only */ }>
newRecoveryCode(): string; normalizeRecoveryCode(text): string | null   // accepts lower case, spaces, dashes, O->0, I/L->1
wrapWithCode(privateKey, code, { userId, keyId }): Promise<MsgWrapInput>;  unwrapWithCode(wrap, code, ids): Promise<CryptoKey /* extractable */>
wrapWithPrf(privateKey, prf, prfSalt, credentialId, ids): Promise<MsgWrapInput>; unwrapWithPrf(wrap, prf, ids): Promise<CryptoKey>
encryptMessage({ myPrivate, myKeyId, theirPublicKey, theirKeyId, conversationId, messageId, senderUserId, content, revision? }): Promise<MsgEnvelope>
decryptMessage({ myPrivate, otherPublicKey, conversationId, messageId, senderUserId, envelope, revision? }): Promise<PrivateContent>
encryptPhoto(bytes, conversationId, photoId); decryptPhoto(bytes, meta, conversationId, photoId); securityNumber(keyIdA, keyIdB): Promise<string>
// message-keys.ts
loadDeviceKey(userId): Promise<{ keyId; privateKey } | null>          // null after "shared phone" tab closes
setUpPrivateChat({ userId, sharedPhone, usePasskey }): two steps: prepare() -> { code }, confirm() -> uploads, stores
unlockWithCode(code, { userId, sharedPhone }); unlockWithPasskey({ userId, sharedPhone }); passkeyUnlockSupported(): Promise<boolean>
replaceRecoveryCode(...); startAgain(...); forgetDevice(userId)
knownKey(contactUserId), rememberKey(contactUserId, keyId)
```
Before using any public key from the server the browser checks that `key_id` is its hash.

## Rollback
Redeploy the previous release; the migrations can stay. The release before 286 can send with it (`msg_team_send` has a default for the reply). It shows replies without their quotes, and private messages that were edited as "can't be opened" until the newer release is back; nothing is lost.
