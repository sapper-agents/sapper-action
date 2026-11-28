import { encodeFunctionData, erc20Abi, getAddress, toHex, type Address, type Hex, type LocalAccount } from "viem";

// Paying for one run from the door's x402 offer with a local EVM key, as the MCP helper (sapper-sdk, mcp/lib/pay.mjs)
// pays for a one-off scan: an EIP-3009 authorization on Base or on the home chain's own lane, or a Permit2 witness
// transfer to the x402 proxy for USDC and $SAPR on Elysium. Solana lanes need a Solana wallet and are skipped.
// The agent client (sapper-sdk, agents/typescript/client/src/pay.ts) carries this file unchanged.

export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
export const X402_PERMIT2_PROXY = "0x402085c248EeA27D92E8b30b2C58ed07f9E20001";
const BASE = "eip155:8453";
// The longest a signed payment stays valid, whatever the lane asks for.
const MAX_WINDOW_SECONDS = 900;

export type Lane = { scheme: string; network: string; amount: string; asset: string; payTo: string; maxTimeoutSeconds?: number; extra?: Record<string, unknown> };
export type Offer = { x402Version: number; resource?: { url: string; description?: string; mimeType?: string }; accepts: Lane[]; error?: string };
export type LaneKind = "base" | "elysium" | "sapr" | "home";
export const LANE_KINDS: LaneKind[] = ["base", "elysium", "sapr", "home"];
export type Payment = { x402Version: 2; resource?: Offer["resource"]; accepted: Lane; payload: Record<string, unknown> };
// What signs a payment: a viem account, or any wallet that signs EIP-712 typed data.
export type TypedDataSigner = Pick<LocalAccount, "address" | "signTypedData">;

// Base64 of UTF-8 JSON, in Node and in browsers alike.
const toBase64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const fromBase64 = (b64: string) => new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));

const eip3009Types = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

const permit2Types = {
  PermitWitnessTransferFrom: [
    { name: "permitted", type: "TokenPermissions" },
    { name: "spender", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "witness", type: "Witness" },
  ],
  TokenPermissions: [
    { name: "token", type: "address" },
    { name: "amount", type: "uint256" },
  ],
  Witness: [
    { name: "to", type: "address" },
    { name: "validAfter", type: "uint256" },
  ],
} as const;

export { eip3009Types, permit2Types };

const quoteOf = (lane: Lane) => lane.extra?.quote as { id: string; charged: string; amount?: string } | undefined;

export function kindOf(lane: Lane): LaneKind | null {
  if (lane.scheme !== "exact" || !lane.network.startsWith("eip155:")) return null;
  if (lane.extra?.assetTransferMethod === "permit2") return quoteOf(lane) ? "sapr" : "elysium";
  return lane.network === BASE ? "base" : "home";
}

export const chainIdOf = (lane: Lane) => Number(lane.network.split(":")[1]);

// The offer as PAYMENT-REQUIRED carries it, or the v1 body's list when the door sends no v2 offer (a Robinhood Chain
// home with only its own lane).
export function readOffer(header: string | null, body: Record<string, unknown>): Offer {
  if (header) return JSON.parse(fromBase64(header)) as Offer;
  const v1 = (body.accepts ?? []) as (Lane & { maxAmountRequired: string; resource?: string })[];
  return { x402Version: 1, accepts: v1.map(({ maxAmountRequired, resource: _resource, ...l }) => ({ ...l, amount: maxAmountRequired })), ...(body.error ? { error: String(body.error) } : {}) };
}

// The lane asked for, or else the first lane of the offer a key can pay, in the offer's order. $SAPR is priced by
// Sapper's own quote, so it pays only when asked for by name, and only for the amount that quote names.
export function pickLane(offer: Offer, wanted?: LaneKind) {
  const signable = offer.accepts.filter((l) => kindOf(l));
  const lane = wanted ? signable.find((l) => kindOf(l) === wanted) : signable.find((l) => kindOf(l) !== "sapr");
  if (lane && kindOf(lane) === "sapr" && quoteOf(lane)!.amount !== lane.amount) throw new RangeError("Sapper's $SAPR quote names a different amount than its lane asks for.");
  if (lane) return lane;
  const have = signable.map(kindOf).join(", ") || "none";
  if (!wanted && have === "sapr") throw new RangeError("Sapper offers only $SAPR right now, which pays only when you choose the sapr lane.");
  throw new RangeError(wanted ? `Sapper does not offer the ${wanted} lane right now. Lanes a payment key can pay: ${have}.` : "Sapper offered no lane a payment key can pay. A CI token runs on your monthly compute budget or your scan time.");
}

// The run's price in micro-dollars: the lane's amount for USDC and USDG (six decimals), the quote's value for $SAPR.
export const costOf = (lane: Lane) => BigInt(quoteOf(lane)?.charged ?? lane.amount);

const SYMBOLS: Record<string, string> = { "Global Dollar": "USDG", "USD Coin": "USDC", USDC: "USDC" };
const units = (amount: bigint, decimals: number) => {
  const whole = amount / 10n ** BigInt(decimals);
  const frac = (amount % 10n ** BigInt(decimals)).toString().padStart(decimals, "0").slice(0, 6).replace(/0+$/, "");
  return `${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
};

// "25 USDC on Elysium", "5,387,566.98 $SAPR on Elysium (20 USDC of value)", in the chain names the API gave.
export function laneText(lane: Lane, chainName: (id: number) => string) {
  const where = chainName(chainIdOf(lane));
  const quote = quoteOf(lane) as { charged: string; decimals?: number } | undefined;
  if (quote) return `${units(BigInt(lane.amount), quote.decimals ?? 18)} $SAPR on ${where} (${units(BigInt(quote.charged), 6)} USDC of value)`;
  const symbol = SYMBOLS[String(lane.extra?.name ?? "")] ?? (lane.extra?.assetTransferMethod === "permit2" ? "USDC" : String(lane.extra?.name ?? "USDC"));
  return `${units(BigInt(lane.amount), 6)} ${symbol} on ${where}`;
}

// A v2 PaymentPayload for one lane.
export async function signPayment(account: TypedDataSigner, lane: Lane, resource?: Offer["resource"], now = Math.floor(Date.now() / 1000)): Promise<Payment> {
  const chainId = chainIdOf(lane);
  const base = { x402Version: 2 as const, ...(resource ? { resource } : {}), accepted: lane };
  const kind = kindOf(lane);
  const window = (fallback: number) => Math.min(lane.maxTimeoutSeconds ?? fallback, MAX_WINDOW_SECONDS);
  if (kind === "base" || kind === "home") {
    const authorization = { from: account.address.toLowerCase() as Address, to: lane.payTo.toLowerCase() as Address, value: lane.amount, validAfter: String(now - 60), validBefore: String(now + window(600)), nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) };
    const signature = await account.signTypedData({
      domain: { name: String(lane.extra?.name), version: String(lane.extra?.version), chainId, verifyingContract: getAddress(lane.asset) },
      types: eip3009Types,
      primaryType: "TransferWithAuthorization",
      message: { ...authorization, from: getAddress(authorization.from), to: getAddress(authorization.to), value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore), nonce: authorization.nonce as Hex },
    });
    return { ...base, payload: { signature, authorization } };
  }
  const nonce = BigInt(toHex(crypto.getRandomValues(new Uint8Array(32)))).toString();
  const permit2Authorization = {
    from: account.address,
    permitted: { token: getAddress(lane.asset), amount: lane.amount },
    spender: X402_PERMIT2_PROXY,
    nonce,
    deadline: String(now + window(300)),
    // As the stock x402 client signs it: valid from the start, until the lane's timeout.
    witness: { to: getAddress(lane.payTo), validAfter: "0" },
  };
  const signature = await account.signTypedData({
    domain: { name: "Permit2", chainId, verifyingContract: PERMIT2 },
    types: permit2Types,
    primaryType: "PermitWitnessTransferFrom",
    message: {
      permitted: { token: permit2Authorization.permitted.token, amount: BigInt(lane.amount) },
      spender: X402_PERMIT2_PROXY,
      nonce: BigInt(nonce),
      deadline: BigInt(permit2Authorization.deadline),
      witness: { to: permit2Authorization.witness.to as Address, validAfter: BigInt(permit2Authorization.witness.validAfter) },
    },
  });
  return { ...base, payload: { signature, permit2Authorization } };
}

// The one transaction a Permit2 lane may ask a payer to send first: approving Permit2 for exactly the lane's amount of
// its token, on its chain, with no value. Anything else Sapper asks for is refused before it reaches the wallet.
export function checkApproval(lane: Lane, tx: { chainId: number; to: string; data: string; value?: unknown }) {
  const exact = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PERMIT2, BigInt(lane.amount)] });
  const ok = tx.chainId === chainIdOf(lane) && tx.to.toLowerCase() === lane.asset.toLowerCase() && tx.data.toLowerCase() === exact && tx.value === undefined;
  if (!ok) throw new RangeError("Sapper asked this wallet to send a transaction other than the Permit2 approval of exactly this payment, so nothing was sent.");
}

const encode = (v: unknown) => toBase64(JSON.stringify(v));

// The door reads a v2 payment from PAYMENT-SIGNATURE. Its own lane on the home chain is the x402 v1 form it has
// always taken.
export function paymentHeaders(p: Payment): Record<string, string> {
  if (kindOf(p.accepted) === "home") return { "x-payment": encode({ x402Version: 1, scheme: "exact", network: p.accepted.network, payload: p.payload }) };
  return { "payment-signature": encode(p) };
}

// The scan-time message for a key without a CI token, exactly as the API words it.
export const preflightMessage = (payer: Address, chainId: number, nonce: string, context: { repository?: string; sha?: string }) =>
  `Sapper pull request check\nPay for this check with scan time from the wallet below.\n\nWallet: ${getAddress(payer)}\nRepository: ${context.repository ?? "-"}\nCommit: ${context.sha ?? "-"}\nChain: ${chainId}\nChallenge: ${nonce}`;
