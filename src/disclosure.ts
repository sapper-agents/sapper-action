import { createHash, createPrivateKey, createPublicKey } from "node:crypto";

// The message whose signature derives a payer's disclosure key, word for word as the Sapper console, the agent
// clients and @sapper-agents/mcp sign it. A different message derives a key the console cannot open.
export const DISCLOSURE_MESSAGE = "Sapper disclosure key\n\nSigning this message creates the key that opens your private Sapper findings. It does not authorize any transaction.";

// The public half of libsodium's crypto_box_seed_keypair: the secret key is the first 32 bytes of
// SHA-512(seed) and the public key is its X25519 base point multiple. Sapper's console derives the
// same key from the same wallet signature, which is how a payer opens a sealed report there.
export function sealedBoxPublicKey(seed: Uint8Array) {
  const secret = createHash("sha512").update(seed).digest().subarray(0, 32);
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), secret]);
  const spki = createPublicKey(createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" });
  return Buffer.from(spki.subarray(spki.length - 32)).toString("base64url");
}
