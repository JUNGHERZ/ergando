// Secrets at rest (the vault builds on it): sealed with AES-256-GCM under the
// master key ERGANDO_MASTER_KEY, which lives only in the core's environment.
// Each sealed value carries the id of the key that sealed it (a short
// fingerprint, not the key): a wrong key is recognised at once and said so,
// instead of failing somewhere later. Additional data binds a value to the
// record it belongs to, so a sealed value cannot be moved to another.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/** A sealed value as stored */
export interface Sealed {
  v: 1;
  /** Fingerprint of the key that sealed it */
  key: string;
  iv: string;
  tag: string;
  data: string;
}

/** The value was sealed with another master key than the one configured */
export class WrongMasterKey extends Error {
  constructor(readonly sealedWith: string) {
    super(`ERGANDO_MASTER_KEY passt nicht zu den gespeicherten Geheimnissen (sie wurden mit Schlüssel ${sealedWith} versiegelt)`);
    this.name = "WrongMasterKey";
  }
}

/**
 * The master key from its environment value: 32 bytes as base64 (44
 * characters) or hex (64 characters); null when it is not set. Anything else
 * is a configuration error and says so.
 */
export function parseMasterKey(raw: string | undefined): Buffer | null {
  const value = (raw ?? "").trim();
  if (value === "") return null;
  const key = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "base64");
  if (key.length !== 32 || (!/^[0-9a-fA-F]{64}$/.test(value) && key.toString("base64").replace(/=+$/, "") !== value.replace(/=+$/, ""))) {
    throw new Error("ERGANDO_MASTER_KEY muss 32 Bytes sein, als Base64 (44 Zeichen) oder hex (64 Zeichen); erzeugen etwa mit: openssl rand -base64 32");
  }
  return key;
}

/** GCM's IV and tag as seal() writes them; open() takes nothing else */
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class SecretBox {
  /** A short fingerprint of the key: it tells keys apart and gives nothing of the key away */
  readonly keyId: string;

  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new Error("Der Hauptschlüssel muss 32 Bytes haben");
    this.keyId = createHash("sha256").update("ergando-master-key").update(key).digest("hex").slice(0, 12);
  }

  seal(plain: string, bound: string): Sealed {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(bound, "utf8"));
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return { v: 1, key: this.keyId, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
  }

  open(sealed: Sealed, bound: string): string {
    if (sealed.key !== this.keyId) throw new WrongMasterKey(sealed.key);
    // Only the format seal() writes: version 1, a 12-byte IV and the full 16-byte tag. GCM would
    // otherwise accept a tag cut short, and a shorter tag is easier to forge
    const iv = typeof sealed.iv === "string" ? Buffer.from(sealed.iv, "base64") : Buffer.alloc(0);
    const tag = typeof sealed.tag === "string" ? Buffer.from(sealed.tag, "base64") : Buffer.alloc(0);
    if (sealed.v !== 1 || iv.length !== IV_BYTES || tag.length !== TAG_BYTES || typeof sealed.data !== "string") {
      throw new Error("Der versiegelte Wert hat nicht das Format, in dem Ergando versiegelt");
    }
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(bound, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]).toString("utf8");
  }
}
