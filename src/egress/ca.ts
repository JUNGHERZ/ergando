// Ergando's egress CA: the certificate a sandbox with the network
// allowlist trusts, so that the egress proxy can open an HTTPS connection
// where it puts a value in, with a certificate for the host signed here.
// Made by the core on first need (ECDSA P-256), the certificate stored in
// MongoDB, the key sealed with ERGANDO_MASTER_KEY like a vault's values and
// opened only in the core's memory. Only the certificate ever leaves the core.
// Without a master key there is no CA: the proxy then passes every connection
// through as it is, and no value is put in.

// tsyringe, which @peculiar/x509 uses, needs the Reflect polyfill loaded first
import "reflect-metadata";
import * as x509 from "@peculiar/x509";
import { createPrivateKey, randomBytes, webcrypto } from "node:crypto";
import type { Collection, Db } from "mongodb";
import { WrongMasterKey, type SecretBox, type Sealed } from "../core/secret-box.js";
import { said, say, type Said } from "../i18n/said.js";

type CryptoKey = webcrypto.CryptoKey;
type CryptoKeyPair = webcrypto.CryptoKeyPair;

x509.cryptoProvider.set(webcrypto as never);

const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
/** The CA's one document and what its sealed key is bound to */
const CA_ID = "egress";
const CA_BOUND = "egress-ca";
/** How long the CA holds, and a host's certificate (renewed an hour before it runs out) */
const CA_VALID_MS = 10 * 365 * 86_400_000;
const LEAF_VALID_MS = 24 * 3_600_000;
const LEAF_RENEW_MS = 3_600_000;
/** Hosts whose certificates stay in memory */
const LEAF_CACHE = 1_000;

interface CaDoc {
  _id: string;
  cert: string;
  key: Sealed;
  created_at: Date;
}

interface LoadedCa {
  cert: string;
  x509: x509.X509Certificate;
  key: CryptoKey;
}

/** A host's certificate and key in PEM, for a TLS server */
export interface Leaf {
  cert: string;
  key: string;
}

function serial(): string {
  // Positive, 16 bytes
  const b = randomBytes(16);
  b[0] = b[0]! & 0x7f;
  return b.toString("hex");
}

async function keyPem(key: CryptoKey): Promise<string> {
  const der = Buffer.from(await webcrypto.subtle.exportKey("pkcs8", key));
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" }).export({ format: "pem", type: "pkcs8" }).toString();
}

async function importKey(pem: string): Promise<CryptoKey> {
  const der = createPrivateKey(pem).export({ format: "der", type: "pkcs8" });
  return webcrypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}

/** A new CA: its certificate in PEM and its key */
export async function makeCa(name = "Ergando Egress CA"): Promise<{ cert: string; key: CryptoKey; keyPem: string }> {
  const keys = (await webcrypto.subtle.generateKey(ALG, true, ["sign", "verify"])) as CryptoKeyPair;
  const now = Date.now();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: serial(),
    name: `CN=${name} ${randomBytes(4).toString("hex")}, O=Ergando`,
    notBefore: new Date(now - 3_600_000),
    notAfter: new Date(now + CA_VALID_MS),
    keys: keys as never,
    signingAlgorithm: ALG,
    extensions: [
      // A CA that signs host certificates only, none of its own kind
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey as never),
    ],
  });
  return { cert: cert.toString("pem"), key: keys.privateKey, keyPem: await keyPem(keys.privateKey) };
}

/** A certificate for `host` signed by the CA, with the given public key */
export async function makeLeaf(ca: { x509: x509.X509Certificate; key: CryptoKey }, host: string, publicKey: CryptoKey, now = Date.now()): Promise<string> {
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: serial(),
    subject: `CN=${host}`,
    issuer: ca.x509.subject,
    notBefore: new Date(now - 3_600_000),
    notAfter: new Date(now + LEAF_VALID_MS),
    signingKey: ca.key as never,
    publicKey: publicKey as never,
    signingAlgorithm: ALG,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
      new x509.SubjectAlternativeNameExtension([{ type: "dns", value: host }]),
      await x509.AuthorityKeyIdentifierExtension.create(ca.x509, false),
    ],
  });
  return cert.toString("pem");
}

export class EgressCa {
  private loading: Promise<LoadedCa | null> | null = null;
  private leafKeys: Promise<{ pair: CryptoKeyPair; pem: string }> | null = null;
  private readonly leaves = new Map<string, Leaf & { until: number }>();
  private problem: Said | null = null;

  constructor(
    private readonly db: Db,
    private readonly box: SecretBox | null,
    private readonly log: (line: string) => void = () => {},
  ) {}

  private get col(): Collection<CaDoc> {
    return this.db.collection<CaDoc>("egress_ca");
  }

  /** Why there is no CA (no master key, or making it failed), or null; a code of the server's catalog */
  get unavailable(): Said | null {
    return this.box ? this.problem : said("egress.no_master_key");
  }

  /** The CA's certificate in PEM, made on first need; null without a master key */
  async certificate(): Promise<string | null> {
    return (await this.ca())?.cert ?? null;
  }

  private ca(): Promise<LoadedCa | null> {
    if (!this.box) return Promise.resolve(null);
    this.loading ??= this.load().catch((err: unknown) => {
      this.loading = null;
      this.problem = said("egress.ca_failed", { error: err instanceof Error ? err.message : String(err) });
      this.log(`[egress] ${say("de", this.problem)}`);
      return null;
    });
    return this.loading;
  }

  private async load(): Promise<LoadedCa> {
    const box = this.box!;
    const doc = await this.col.findOne({ _id: CA_ID });
    if (doc) {
      try {
        const ca = { cert: doc.cert, x509: new x509.X509Certificate(doc.cert), key: await importKey(box.open(doc.key, CA_BOUND)) };
        this.problem = null;
        return ca;
      } catch (err) {
        if (!(err instanceof WrongMasterKey)) throw err;
        // Sealed under another master key: a CA is no secret worth keeping, a new one replaces it (sandboxes get it
        // with their next command)
        this.log("[egress] Die Egress-CA war mit einem anderen Hauptschlüssel versiegelt; eine neue ersetzt sie");
      }
    }
    const made = await makeCa();
    const sealed = box.seal(made.keyPem, CA_BOUND);
    const fresh: CaDoc = { _id: CA_ID, cert: made.cert, key: sealed, created_at: new Date() };
    if (doc) {
      // Only the one this process found: another process may have replaced it already, then that one holds
      const res = await this.col.replaceOne({ _id: CA_ID, "key.key": doc.key.key, cert: doc.cert }, fresh);
      if (res.matchedCount === 0) return this.load();
    } else {
      try {
        await this.col.insertOne(fresh);
      } catch (err) {
        // Another process made one at the same time: that one holds
        if ((err as { code?: number }).code === 11000) return this.load();
        throw err;
      }
      this.log("[egress] Egress-CA angelegt (ECDSA P-256, Schlüssel mit ERGANDO_MASTER_KEY versiegelt)");
    }
    this.problem = null;
    return { cert: made.cert, x509: new x509.X509Certificate(made.cert), key: made.key };
  }

  /** A certificate and key for one host, signed by the CA; kept until an hour before they run out. Null without a CA */
  async leaf(host: string): Promise<Leaf | null> {
    const now = Date.now();
    const cached = this.leaves.get(host);
    if (cached && cached.until - LEAF_RENEW_MS > now) return { cert: cached.cert, key: cached.key };
    const ca = await this.ca();
    if (!ca) return null;
    // One key for every host's certificate: it never leaves this process
    this.leafKeys ??= (async () => {
      const pair = (await webcrypto.subtle.generateKey(ALG, true, ["sign", "verify"])) as CryptoKeyPair;
      return { pair, pem: await keyPem(pair.privateKey) };
    })();
    const keys = await this.leafKeys;
    const cert = await makeLeaf(ca, host, keys.pair.publicKey, now);
    this.leaves.delete(host);
    if (this.leaves.size >= LEAF_CACHE) this.leaves.delete(this.leaves.keys().next().value!);
    this.leaves.set(host, { cert, key: keys.pem, until: now + LEAF_VALID_MS });
    return { cert, key: keys.pem };
  }
}

/** A CA in memory only (tests, the sandbox check): the same certificates as EgressCa, nothing stored */
export class MemoryCa {
  private readonly leaves = new Map<string, Leaf>();
  private keys: Promise<{ pair: CryptoKeyPair; pem: string }> | null = null;
  readonly unavailable = null;

  private constructor(private readonly ca: LoadedCa) {}

  static async create(name = "Ergando Test CA"): Promise<MemoryCa> {
    const made = await makeCa(name);
    return new MemoryCa({ cert: made.cert, x509: new x509.X509Certificate(made.cert), key: made.key });
  }

  get cert(): string {
    return this.ca.cert;
  }

  async certificate(): Promise<string> {
    return this.ca.cert;
  }

  async leaf(host: string): Promise<Leaf> {
    const cached = this.leaves.get(host);
    if (cached) return cached;
    this.keys ??= (async () => {
      const pair = (await webcrypto.subtle.generateKey(ALG, true, ["sign", "verify"])) as CryptoKeyPair;
      return { pair, pem: await keyPem(pair.privateKey) };
    })();
    const keys = await this.keys;
    const leaf = { cert: await makeLeaf(this.ca, host, keys.pair.publicKey), key: keys.pem };
    this.leaves.set(host, leaf);
    return leaf;
  }
}
