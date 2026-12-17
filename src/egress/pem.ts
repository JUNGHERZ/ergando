// What a sandbox's spec may carry as Ergando's egress CA: one
// certificate in PEM, never a key. Checked by the engine before it writes the
// file into a sandbox; without the X.509 library, so the runner loads none.

import { X509Certificate } from "node:crypto";

/** Whether a text is one certificate in PEM (what a sandbox's spec may carry as its egress CA) */
export function isCertificatePem(text: string): boolean {
  if (text.length > 16 * 1024 || !/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?$/.test(text)) return false;
  try {
    new X509Certificate(text);
    return true;
  } catch {
    return false;
  }
}
