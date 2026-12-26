import { createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  decryptMessage, decryptPhoto, encryptMessage, encryptPhoto, fromBase64Url, generateAccountKey, importPublicKey, MAX_CIPHERTEXT_BYTES, MessageCryptoError, newRecoveryCode,
  normalizeRecoveryCode, recoveryCodeGroups, recoveryGroupMatches, securityNumber, toBase64Url, toDeviceKey, unwrapWithCode, unwrapWithPrf, wrapWithCode, wrapWithPrf,
  type AccountKey, type MsgEnvelope, type MsgWrap, type PrivateContent
} from "../../apps/web/lib/message-crypto";

// Private chat encryption, version 1 (docs/engineering/messages-design.md).
interface VectorPerson { user_id: string; key_id: string; public_key: string; private_pkcs8: string }
const vector = JSON.parse(readFileSync("tests/unit/fixtures/message-crypto-v1.json", "utf8")) as {
  conversation_id: string; amira: VectorPerson & { recovery_code: string; recovery_wrap: MsgWrap; prf_output: string; passkey_wrap: MsgWrap }; ben: VectorPerson;
  messages: { id: string; sender_user_id: string; envelope: MsgEnvelope; content: PrivateContent }[];
  photo: { id: string; encrypted: string; jpeg: string }; security_number: string;
};
const { amira, ben, conversation_id: conversationId } = vector;
const ids = { userId: amira.user_id, keyId: amira.key_id };
const bytes = (text: string) => Buffer.from(text, "base64url");
const vectorKey = (person: VectorPerson) => crypto.subtle.importKey("pkcs8", bytes(person.private_pkcs8), { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
const [first, second] = vector.messages as [typeof vector.messages[0], typeof vector.messages[0]];
const uuid = () => crypto.randomUUID();
const code = async (work: Promise<unknown>) => await work.then(() => "opened", (error: unknown) => error instanceof MessageCryptoError ? error.code : `other: ${String(error)}`);
const text = (value: string): PrivateContent => ({ v: 1, text: value, photo: null });
/** The same value with one bit changed. */
const flipped = (value: string) => { const raw = bytes(value), at = raw.length >> 1; raw[at] = (raw[at] ?? 0) ^ 1; return raw.toString("base64url"); };

describe("frozen version 1 vectors", () => {
  it("opens the stored messages for both people", async () => {
    for (const message of [first, second]) {
      for (const [me, other] of [[amira, ben], [ben, amira]] as const) {
        expect(await decryptMessage({ myPrivate: await vectorKey(me), otherPublicKey: other.public_key, conversationId, messageId: message.id, senderUserId: message.sender_user_id, envelope: message.envelope })).toEqual(message.content);
      }
    }
  });
  it("opens the stored key with the code and with the passkey value", async () => {
    for (const key of [await unwrapWithCode(amira.recovery_wrap, amira.recovery_code, ids), await unwrapWithPrf(amira.passkey_wrap, bytes(amira.prf_output), ids)]) {
      expect(Buffer.from(await crypto.subtle.exportKey("pkcs8", key)).toString("base64url")).toBe(amira.private_pkcs8);
    }
  });
  it("opens the stored photo and gives the stored security number", async () => {
    const photo = second.content.photo; if (photo === null) throw new Error("vector");
    expect(Buffer.from(await decryptPhoto(bytes(vector.photo.encrypted), photo, conversationId, vector.photo.id)).toString("base64url")).toBe(vector.photo.jpeg);
    expect(await securityNumber(amira.key_id, ben.key_id)).toBe(vector.security_number);
  });
  // A second implementation, written from the design with node:crypto: the format is the documented one, not just self-consistent.
  it("matches the documented format", () => {
    const priv = createPrivateKey({ key: bytes(ben.private_pkcs8), format: "der", type: "pkcs8" }), raw = bytes(amira.public_key);
    expect(createHash("sha256").update(raw).digest("hex")).toBe(amira.key_id);
    const pub = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") } });
    const open = (key: Buffer, iv: string, sealed: string, aad: string) => {
      const data = bytes(sealed), cipher = createDecipheriv("aes-256-gcm", key, bytes(iv)); cipher.setAAD(Buffer.from(aad)); cipher.setAuthTag(data.subarray(-16));
      return Buffer.concat([cipher.update(data.subarray(0, -16)), cipher.final()]);
    };
    const e = first.envelope, [low, high] = [e.sender_key_id, e.recipient_key_id].sort();
    const key = Buffer.from(hkdfSync("sha256", diffieHellman({ privateKey: priv, publicKey: pub }), bytes(e.salt), `bm-messages/v1/message|${conversationId}|${low}|${high}`, 32));
    const plain = open(key, e.iv, e.ciphertext, `bm-messages/v1/message|${conversationId}|${first.id}|${amira.user_id}|${e.sender_key_id}|${e.recipient_key_id}`);
    expect(plain.length % 256).toBe(0);
    expect(JSON.parse(plain.subarray(4, 4 + plain.readUInt32BE(0)).toString("utf8"))).toEqual(first.content);
    for (const [wrap, secret, kind] of [[amira.recovery_wrap, Buffer.from(amira.recovery_code.replaceAll("-", "")), "recovery"], [amira.passkey_wrap, bytes(amira.prf_output), "passkey"]] as const) {
      const wrapKey = Buffer.from(hkdfSync("sha256", secret, bytes(wrap.salt), `bm-messages/v1/${kind}`, 32));
      expect(open(wrapKey, wrap.iv, wrap.wrapped, `bm-messages/v1/wrap|${amira.user_id}|${amira.key_id}|${kind}`).toString("base64url")).toBe(amira.private_pkcs8);
    }
    let block = createHash("sha256").update(`bm-messages/v1/number|${[amira.key_id, ben.key_id].sort().join("")}`).digest(); const next = createHash("sha256").update(block).digest();
    block = Buffer.concat([block, next]);
    expect(Array.from({ length: 12 }, (_, at) => String(block.readUIntBE(at * 5, 5) % 100_000).padStart(5, "0")).join(" ")).toBe(vector.security_number);
  });
});

interface Person { userId: string; key: AccountKey }
const person = async (): Promise<Person> => ({ userId: uuid(), key: await generateAccountKey() });
async function send(from: Person, to: Person, content: PrivateContent, chat = conversationId) {
  const id = uuid();
  return { id, sender_user_id: from.userId, envelope: await encryptMessage({ myPrivate: from.key.privateKey, myKeyId: from.key.keyId, theirPublicKey: to.key.publicKey, theirKeyId: to.key.keyId, conversationId: chat, messageId: id, senderUserId: from.userId, content }) };
}
type Stored = Awaited<ReturnType<typeof send>>;
/** What a phone does: finds the other key the envelope names among the public keys the server keeps. */
async function read(myPrivate: CryptoKey, myKeyIds: string[], publicKeys: Map<string, string>, stored: Stored) {
  const { sender_key_id: s, recipient_key_id: r } = stored.envelope, other = publicKeys.get(myKeyIds.includes(s) ? r : s);
  if (other === undefined) throw new Error("no key");
  return (await decryptMessage({ myPrivate, otherPublicKey: other, conversationId, messageId: stored.id, senderUserId: stored.sender_user_id, envelope: stored.envelope })).text;
}

describe("history on a new device", () => {
  it("both people read everything again from server-held data plus the code, or the passkey value", async () => {
    const a = await person(), b = await person(), codes = [newRecoveryCode(), newRecoveryCode()], prf = crypto.getRandomValues(new Uint8Array(32));
    const history: Stored[] = [];
    for (let n = 0; n < 6; n += 1) history.push(await (n % 2 === 0 ? send(a, b, text(`from a ${n}`)) : send(b, a, text(`from b ${n}`))));
    const people = [a, b];
    // Everything the server holds, as JSON.
    const server = JSON.parse(JSON.stringify({
      history, keys: people.map((p) => [p.key.keyId, p.key.publicKey]),
      wraps: await Promise.all(people.map((p, at) => wrapWithCode(p.key.privateKey, codes[at] ?? "", { userId: p.userId, keyId: p.key.keyId }))),
      passkey: await wrapWithPrf(a.key.privateKey, prf, toBase64Url(new Uint8Array(32)), "Y3JlZA", { userId: a.userId, keyId: a.key.keyId })
    })) as { history: Stored[]; keys: [string, string][]; wraps: MsgWrap[]; passkey: MsgWrap };
    const all = history.map((_, n) => `from ${n % 2 === 0 ? "a" : "b"} ${n}`), publicKeys = new Map(server.keys);
    for (const [at, p] of people.entries()) {
      const device = await toDeviceKey(await unwrapWithCode(server.wraps[at] as MsgWrap, codes[at] ?? "", { userId: p.userId, keyId: p.key.keyId }));
      expect(await Promise.all(server.history.map((m) => read(device, [p.key.keyId], publicKeys, m)))).toEqual(all);
    }
    const device = await toDeviceKey(await unwrapWithPrf(server.passkey, prf, { userId: a.userId, keyId: a.key.keyId }));
    expect(await Promise.all(server.history.map((m) => read(device, [a.key.keyId], publicKeys, m)))).toEqual(all);
    // Nothing the server holds contains a code, the passkey value or any text.
    const held = JSON.stringify(server.history.map((m) => m.envelope)) + JSON.stringify([server.wraps, server.passkey]);
    for (const secret of [...codes, ...codes.map((c) => c.replaceAll("-", "")), toBase64Url(prf), "from a"]) expect(held).not.toContain(secret);
  });
  it("old messages still open for the first person after the other starts again, and not for the one who lost the key", async () => {
    const a = await person(), b = await person(), old = await send(a, b, text("before")), bNew = { userId: b.userId, key: await generateAccountKey() }, fresh = await send(bNew, a, text("after"));
    const publicKeys = new Map([a, b, bNew].map((p) => [p.key.keyId, p.key.publicKey]));
    expect([await read(a.key.privateKey, [a.key.keyId], publicKeys, old), await read(a.key.privateKey, [a.key.keyId], publicKeys, fresh)]).toEqual(["before", "after"]);
    expect(await read(bNew.key.privateKey, [b.key.keyId, bNew.key.keyId], publicKeys, fresh)).toBe("after");
    expect(await code(read(bNew.key.privateKey, [b.key.keyId, bNew.key.keyId], publicKeys, old))).toBe("CANNOT_OPEN");
  });
});

describe("replies and edits", () => {
  const original = "40000000-0000-4000-8000-000000000001";
  /** Written from the design with node:crypto, to check the format and not only that the module agrees with itself. */
  function openAs(aad: string, writer: Person, envelope: MsgEnvelope, pkcs8: Buffer): string {
    const raw = bytes(writer.key.publicKey), [low, high] = [envelope.sender_key_id, envelope.recipient_key_id].sort();
    const pub = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") } });
    const key = Buffer.from(hkdfSync("sha256", diffieHellman({ privateKey: createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" }), publicKey: pub }), bytes(envelope.salt), `bm-messages/v1/message|${conversationId}|${low}|${high}`, 32));
    const data = bytes(envelope.ciphertext), cipher = createDecipheriv("aes-256-gcm", key, bytes(envelope.iv)); cipher.setAAD(Buffer.from(aad)); cipher.setAuthTag(data.subarray(-16));
    const plain = Buffer.concat([cipher.update(data.subarray(0, -16)), cipher.final()]);
    return plain.subarray(4, 4 + plain.readUInt32BE(0)).toString("utf8");
  }
  it("a first version keeps the old format, with or without a reply; an edit has its number sealed in", async () => {
    const a = await person(), b = await person(), id = uuid(), pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", b.key.privateKey));
    const seal = (content: PrivateContent, revision?: number) => encryptMessage({ myPrivate: a.key.privateKey, myKeyId: a.key.keyId, theirPublicKey: b.key.publicKey, theirKeyId: b.key.keyId, conversationId, messageId: id, senderUserId: a.userId, content, ...(revision === undefined ? {} : { revision }) });
    const aad = `bm-messages/v1/message|${conversationId}|${id}|${a.userId}|${a.key.keyId}|${b.key.keyId}`;
    expect(openAs(aad, a, await seal(text("plain")), pkcs8)).toBe('{"v":1,"text":"plain","photo":null}');
    // A page from before replies reads text and photo and passes over the rest: it shows the answer without the quote.
    expect(JSON.parse(openAs(aad, a, await seal({ ...text("answer"), reply_to: original }), pkcs8))).toEqual({ v: 1, text: "answer", photo: null, reply_to: original });
    const edited = await seal({ ...text("better"), reply_to: original }, 2);
    expect(JSON.parse(openAs(`${aad}|2`, a, edited, pkcs8))).toMatchObject({ text: "better", reply_to: original });
    expect(() => openAs(aad, a, edited, pkcs8)).toThrow(); // what a page from before editing would try
  });
  it("an envelope opens only as the revision it was sealed for", async () => {
    const a = await person(), b = await person(), id = uuid(), where = { conversationId, messageId: id, senderUserId: a.userId };
    const versions = await Promise.all([1, 2, 3, 23].map(async (revision) => [revision, await encryptMessage({ ...where, myPrivate: a.key.privateKey, myKeyId: a.key.keyId, theirPublicKey: b.key.publicKey, theirKeyId: b.key.keyId, content: text(`words ${revision}`), revision })] as const));
    for (const [sealedAs, envelope] of versions) for (const [claimed] of versions) {
      const open = decryptMessage({ ...where, myPrivate: b.key.privateKey, otherPublicKey: a.key.publicKey, envelope, revision: claimed });
      if (claimed === sealedAs) expect((await open).text).toBe(`words ${sealedAs}`); else expect(await code(open), `${sealedAs} as ${claimed}`).toBe("CANNOT_OPEN");
    }
    const [, first] = versions[0] ?? []; if (first === undefined) throw new Error("vector");
    for (const revision of [0, -1, 1.5, Number.NaN, "2" as unknown as number]) expect(await code(decryptMessage({ ...where, myPrivate: b.key.privateKey, otherPublicKey: a.key.publicKey, envelope: first, revision }))).toBe("BAD_INPUT");
    expect(new Set(versions.flatMap(([, envelope]) => [envelope.salt, envelope.iv])).size).toBe(8);
  });
  it("what a reply answers is a message id or nothing, and does not show in the size", async () => {
    const a = await person(), b = await person(), publicKeys = new Map([[a.key.keyId, a.key.publicKey]]);
    expect(await code(send(a, b, { ...text("x"), reply_to: "not an id" }))).toBe("BAD_INPUT");
    const plain = await send(a, b, text("x")), reply = await send(a, b, { ...text("x"), reply_to: original });
    expect(reply.envelope.ciphertext).toHaveLength(plain.envelope.ciphertext.length); expect(JSON.stringify(reply)).not.toContain(original);
    expect(await read(b.key.privateKey, [b.key.keyId], publicKeys, reply)).toBe("x");
    const longest = await send(a, b, { ...text("€".repeat(4000)), reply_to: original }); expect(bytes(longest.envelope.ciphertext).length).toBeLessThanOrEqual(MAX_CIPHERTEXT_BYTES);
  });
});

describe("refusing what was changed", () => {
  it("any changed part of a message stops it opening", async () => {
    const a = await person(), b = await person(), stranger = await person(), m = await send(a, b, text("open the safe at 9"));
    const base = { myPrivate: b.key.privateKey, otherPublicKey: a.key.publicKey, conversationId, messageId: m.id, senderUserId: a.userId, envelope: m.envelope }, e = m.envelope;
    expect((await decryptMessage(base)).text).toBe("open the safe at 9");
    for (const field of ["ciphertext", "iv", "salt"] as const) expect(await code(decryptMessage({ ...base, envelope: { ...e, [field]: flipped(e[field]) } })), field).toBe("CANNOT_OPEN");
    expect(await code(decryptMessage({ ...base, conversationId: uuid() }))).toBe("CANNOT_OPEN");
    expect(await code(decryptMessage({ ...base, messageId: uuid() }))).toBe("CANNOT_OPEN");
    expect(await code(decryptMessage({ ...base, senderUserId: b.userId }))).toBe("CANNOT_OPEN");
    expect(await code(decryptMessage({ ...base, envelope: { ...e, recipient_key_id: stranger.key.keyId } }))).toBe("CANNOT_OPEN");
    expect(await code(decryptMessage({ ...base, envelope: { ...e, sender_key_id: stranger.key.keyId } }))).toBe("KEY_MISMATCH");
    expect(await code(decryptMessage({ ...base, envelope: { ...e, sender_key_id: e.recipient_key_id, recipient_key_id: e.sender_key_id } }))).toBe("CANNOT_OPEN");
    expect(await code(decryptMessage({ ...base, envelope: { ...e, sender_key_id: e.recipient_key_id, recipient_key_id: e.sender_key_id }, senderUserId: b.userId }))).toBe("CANNOT_OPEN");
    expect(await code(decryptMessage({ ...base, otherPublicKey: stranger.key.publicKey }))).toBe("KEY_MISMATCH");
    expect(await code(decryptMessage({ ...base, myPrivate: stranger.key.privateKey }))).toBe("CANNOT_OPEN");
  });
  it("refuses badly shaped values before using them", async () => {
    const a = await person(), b = await person(), m = await send(a, b, text("x")), base = { myPrivate: b.key.privateKey, otherPublicKey: a.key.publicKey, conversationId, messageId: m.id, senderUserId: a.userId };
    for (const change of [{ v: 2 }, { iv: "AAAA" }, { salt: "" }, { ciphertext: "AAAA" }, { ciphertext: `${m.envelope.ciphertext}=` }, { ciphertext: "A".repeat(40_000) }, { sender_key_id: a.key.keyId.toUpperCase() }]) {
      expect(await code(decryptMessage({ ...base, envelope: { ...m.envelope, ...change } as MsgEnvelope })), JSON.stringify(change).slice(0, 40)).toBe("BAD_INPUT");
    }
    expect(await code(decryptMessage({ ...base, messageId: "x|y", envelope: m.envelope }))).toBe("BAD_INPUT");
    expect(() => fromBase64Url("AB", 1)).toThrow(MessageCryptoError); // not the canonical spelling of one byte
    expect(() => fromBase64Url("A+/A", 3)).toThrow(MessageCryptoError);
  });
  it("a public key must be on the curve and match its id", async () => {
    const a = await person(), b = await person(), raw = bytes(b.key.publicKey); raw[40] = (raw[40] ?? 0) ^ 1;
    const off = raw.toString("base64url"), offId = createHash("sha256").update(raw).digest("hex");
    expect(await code(importPublicKey(off, offId))).toBe("BAD_INPUT");
    expect(await code(importPublicKey(b.key.publicKey, a.key.keyId))).toBe("KEY_MISMATCH");
    expect(await code(encryptMessage({ myPrivate: a.key.privateKey, myKeyId: a.key.keyId, theirPublicKey: b.key.publicKey, theirKeyId: offId, conversationId, messageId: uuid(), senderUserId: a.userId, content: text("x") }))).toBe("KEY_MISMATCH");
  });
  it("a wrapped key opens only with its own secret, person, key and kind", async () => {
    const a = await person(), b = await person(), mine = { userId: a.userId, keyId: a.key.keyId }, secret = newRecoveryCode(), prf = crypto.getRandomValues(new Uint8Array(32));
    const wrap = await wrapWithCode(a.key.privateKey, secret, mine), passkey = await wrapWithPrf(a.key.privateKey, prf, toBase64Url(prf), "Y3JlZA", mine);
    expect(await code(unwrapWithCode(wrap, newRecoveryCode(), mine))).toBe("WRONG_SECRET");
    expect(await code(unwrapWithCode(wrap, "1234", mine))).toBe("BAD_INPUT");
    expect(await code(unwrapWithCode(wrap, secret, { ...mine, userId: b.userId }))).toBe("WRONG_SECRET");
    expect(await code(unwrapWithCode(wrap, secret, { ...mine, keyId: b.key.keyId }))).toBe("WRONG_SECRET");
    for (const field of ["salt", "iv", "wrapped"] as const) expect(await code(unwrapWithCode({ ...wrap, [field]: flipped(wrap[field]) }, secret, mine)), field).toBe("WRONG_SECRET");
    expect(await code(unwrapWithPrf(passkey, crypto.getRandomValues(new Uint8Array(32)), mine))).toBe("WRONG_SECRET");
    expect(await code(unwrapWithCode(passkey, secret, mine))).toBe("BAD_INPUT");
    expect(await code(wrapWithCode(a.key.privateKey, secret, { ...mine, keyId: b.key.keyId }))).toBe("KEY_MISMATCH");
  });
  it("errors never repeat the secret", async () => {
    const wrong = newRecoveryCode(), error: unknown = await unwrapWithCode(amira.recovery_wrap, wrong, ids).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MessageCryptoError);
    expect(`${(error as Error).message}${(error as Error).stack ?? ""}${JSON.stringify(error)}`).not.toContain(wrong);
    expect((error as Error).cause).toBeUndefined();
  });
});

describe("what the server can see", () => {
  it("padding hides short lengths, and the same text never looks the same twice", async () => {
    const a = await person(), b = await person(), empty = JSON.stringify(text("")).length;
    const size = async (length: number) => bytes((await send(a, b, text("a".repeat(length)))).envelope.ciphertext).length;
    expect(await size(1)).toBe(272); expect(await size(252 - empty)).toBe(272); expect(await size(253 - empty)).toBe(528);
    const [one, two] = [await send(a, b, text("same")), await send(a, b, text("same"))];
    for (const field of ["ciphertext", "iv", "salt"] as const) expect(one.envelope[field]).not.toBe(two.envelope[field]);
  });
  it("the longest message fits and a longer or empty one is refused", async () => {
    const a = await person(), b = await person(), longest = await send(a, b, text("€".repeat(4000)));
    expect(bytes(longest.envelope.ciphertext).length).toBeLessThanOrEqual(MAX_CIPHERTEXT_BYTES);
    expect(await code(send(a, b, text("a".repeat(4001))))).toBe("TOO_LONG");
    expect(await code(send(a, b, text("  ")))).toBe("BAD_INPUT");
  });
  it("the device copy of the key can't be read out, and still opens messages", async () => {
    const a = await person(), b = await person(), device = await toDeviceKey(b.key.privateKey), m = await send(a, b, text("hi"));
    expect(device.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("pkcs8", device)).rejects.toThrow();
    expect(await read(device, [b.key.keyId], new Map([[a.key.keyId, a.key.publicKey]]), m)).toBe("hi");
  });
});

describe("photos", () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6]);
  it("round trip, and any change or another chat is refused", async () => {
    const id = uuid(), { encrypted, photo } = await encryptPhoto(jpeg, conversationId, id);
    expect(await decryptPhoto(encrypted, photo, conversationId, id)).toEqual(jpeg);
    const changed = encrypted.slice(); changed[3] = (changed[3] ?? 0) ^ 1;
    expect(await code(decryptPhoto(changed, photo, conversationId, id))).toBe("CANNOT_OPEN");
    expect(await code(decryptPhoto(changed, { ...photo, sha256: createHash("sha256").update(changed).digest("hex") }, conversationId, id))).toBe("CANNOT_OPEN");
    expect(await code(decryptPhoto(encrypted, photo, uuid(), id))).toBe("CANNOT_OPEN");
    expect(await code(decryptPhoto(encrypted, photo, conversationId, uuid()))).toBe("BAD_INPUT");
    expect(await code(decryptPhoto(encrypted, { ...photo, key: flipped(photo.key) }, conversationId, id))).toBe("CANNOT_OPEN");
  });
  it("takes only a JPEG that fits", async () => {
    expect(await code(encryptPhoto(new Uint8Array([1, 2, 3, 4]), conversationId, uuid()))).toBe("BAD_INPUT");
    const big = new Uint8Array(1_100_000); big.set(jpeg);
    expect(await code(encryptPhoto(big, conversationId, uuid()))).toBe("TOO_LONG");
  });
});

describe("recovery code and security number", () => {
  it("makes 7 groups of 4 and reads them however they are typed", () => {
    const made = newRecoveryCode();
    expect(made).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){6}$/u);
    const plain = made.replaceAll("-", "");
    for (const typed of [made, plain, made.toLowerCase(), ` ${made.replaceAll("-", " ")}\n`, made.replaceAll("-", "–"), plain.replaceAll("0", "o").replaceAll("1", "l"), plain.replaceAll("0", "O").replaceAll("1", "I")]) expect(normalizeRecoveryCode(typed)).toBe(plain);
    for (const bad of ["", plain.slice(1), `${plain}A`, `U${plain.slice(1)}`, `!${plain.slice(1)}`, "A".repeat(500)]) expect(normalizeRecoveryCode(bad)).toBeNull();
    expect(new Set(Array.from({ length: 50 }, newRecoveryCode)).size).toBe(50);
  });
  it("checks a group the person typed back", () => {
    const made = "ABCD-01EF-GHJK-MNPQ-RSTV-WXYZ-2345";
    expect(recoveryCodeGroups(made)).toHaveLength(7);
    expect(recoveryGroupMatches(made, 1, " oLef ")).toBe(true);
    expect(recoveryGroupMatches(made, 1, "ABCD")).toBe(false);
    expect(recoveryGroupMatches(made, 7, "")).toBe(false);
  });
  it("the security number is the same on both sides and different for another key", async () => {
    const [a, b, c] = [await person(), await person(), await person()], number = await securityNumber(a.key.keyId, b.key.keyId);
    expect(number).toMatch(/^\d{5}(?: \d{5}){11}$/u);
    expect(await securityNumber(b.key.keyId, a.key.keyId)).toBe(number);
    expect(await securityNumber(a.key.keyId, c.key.keyId)).not.toBe(number);
  });
});
