#!/usr/bin/env bun
/**
 * Prints the Chrome extension ID a manifest `key` gives: the first 32 hex digits of the SHA-256 of
 * the key's DER bytes, each digit 0-f written as a letter a-p. Chrome and the Web Store compute it
 * the same way, so this tells whether a key copied from the Store gives the Store item's ID.
 *
 *   bun scripts/extension-id.ts                 the ID of extension/manifest.json's key
 *   bun scripts/extension-id.ts '<public key>'  the ID of a key (base64, with or without PEM lines)
 */
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as Path from "node:path";

export function extensionIdFromKey(key: string): string {
  const base64 = key.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, "").replace(/\s+/g, "");
  const der = Buffer.from(base64, "base64");
  if (der.length === 0 || der.toString("base64") !== base64) throw new Error("the key is not base64");
  const hex = Crypto.createHash("sha256").update(der).digest("hex").slice(0, 32);
  return [...hex].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join("");
}

if (import.meta.main) {
  const given = process.argv[2];
  const key =
    given ??
    (JSON.parse(FS.readFileSync(Path.resolve(import.meta.dirname, "../extension/manifest.json"), "utf8")) as { key: string }).key;
  console.log(extensionIdFromKey(key));
}
