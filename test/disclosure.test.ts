import { expect, test } from "bun:test";
import { keccak256, verifyMessage } from "viem";
import { DISCLOSURE_MESSAGE, sealedBoxPublicKey } from "../src/disclosure";

// Anvil's second dev key signed Sapper's disclosure message. The console derives this public key from the same
// signature, so a report sealed to it opens there for that wallet.
const SIGNATURE = "0x9798b0546c3ad08ef155700064c81b3f94dd29d698a3fa760d85f5c7f7d0ba6640bf0742a5e472288da29f52aa60fbf9513e96ccd20922d54d17fc7c7b61c47d1c";
const PUBLIC_KEY = "JRI1uLfSrJxyNpYUaRhZSZ9hTZc4B5AloJM7pCVKyHA";

test("the action derives the same report key as the console", async () => {
  expect(await verifyMessage({ address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", message: DISCLOSURE_MESSAGE, signature: SIGNATURE })).toBe(true);
  expect(sealedBoxPublicKey(Buffer.from(keccak256(SIGNATURE).slice(2), "hex"))).toBe(PUBLIC_KEY);
});
