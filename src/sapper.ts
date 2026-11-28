import { BaseError, createPublicClient, createWalletClient, decodeFunctionData, defineChain, encodeFunctionData, erc20Abi, getAddress, http, isAddress, keccak256, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sealedBoxPublicKey } from "./disclosure";
import { chainIdOf, costOf, kindOf, laneText, paymentHeaders, PERMIT2, pickLane, preflightMessage, readOffer, signPayment, type Lane, type LaneKind } from "./pay";
import { FINISHED, type Preflight } from "./render";

type Fetch = typeof fetch;

export class Refused extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

// Pull request checks have not opened on this API yet. Nothing ran, and nothing about the request is wrong.
export class NotOpen extends Refused {
  constructor() {
    super(NOT_OPEN, 404);
  }
}

// The request never reached Sapper: the connection was refused, the name did not resolve or no answer came in time.
// Polls retry it; starts and payments never do.
export class Unreachable extends Error {}

// A Permit2 lane the paying wallet has not approved yet. Nothing was charged; the approval is one transaction from
// that wallet on the lane's chain, then the same run again.
export class NeedsApproval extends Refused {
  constructor(message: string, readonly approve: { to: Address; data: Hex; chainId: number }) {
    super(message, 412);
  }
}

// How a run is paid. A CI token runs on the workspace's monthly compute budget or its scan time. A payment key
// pays the x402 offer on the lane it picks, or with its own scan time.
export type Auth =
  | { token: string; payWith?: "budget" | "scan-time" }
  | { paymentKey: Hex; payWith?: "x402" | "scan-time"; lane?: LaneKind; maxPrice: bigint; disclosureKey?: string; approve?: { rpc?: string } };

export type Started = { id: string; chain?: string; paid?: string };

// Public endpoints for the one transaction a Permit2 lane may need first. Another chain needs `approve.rpc`.
const RPC: Record<number, string> = { 99901: "https://rpc.elysium.kinetiq.xyz" };
const KNOWN: Record<number, string> = { 8453: "Base", 99901: "Elysium", 4663: "Robinhood Chain" };

const TIMEOUT_MS = 30_000;
const NOT_OPEN = "Pull request checks are not open yet, so nothing ran. They open with Sapper's Elysium release; https://sapperagents.com/status shows what runs today.";
const STATUS_PAGE = "https://sapperagents.com/status";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The only approval a Permit2 lane may ask for: the lane's own token approving Permit2. Anything else is refused
// before it is shown or sent.
function permit2Approval(lane: Lane, tx: Record<string, unknown>) {
  const refuse = () => new Refused("Sapper asked for an approval other than the lane's token approving Permit2, so nothing was sent or charged.", 412);
  const data = String(tx.data ?? "").toLowerCase() as Hex;
  if (typeof tx.to !== "string" || !isAddress(tx.to) || getAddress(tx.to) !== getAddress(lane.asset)) throw refuse();
  let call;
  try {
    call = decodeFunctionData({ abi: erc20Abi, data });
  } catch {
    throw refuse();
  }
  if (call.functionName !== "approve") throw refuse();
  const [spender, amount] = call.args;
  if (getAddress(spender) !== PERMIT2 || encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] }) !== data) throw refuse();
  return { to: getAddress(tx.to), data, chainId: chainIdOf(lane) };
}

// viem's one-line reason, without the endpoint or any address: an RPC URL often carries a provider key.
const reason = (err: unknown) =>
  (err instanceof BaseError ? err.shortMessage : "The RPC endpoint did not answer.").replace(/https?:\/\/\S+/g, "the RPC endpoint").replace(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g, "an address");

export const dollars = (micro: bigint) => `$${(Number(micro) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })}`;

// The most a spending cap may be. Sapper's one-off price is $25 today; a cap far above it is more likely a typo
// than a decision.
export const MAX_PRICE_CAP = 1_000;

// "25" or "2.5" US dollars to micro-dollars, for a client's spending cap: above 0, at most MAX_PRICE_CAP.
export function dollarUnits(amount: string) {
  const m = /^\$?(\d+)(?:\.(\d{1,6}))?$/.exec(amount.trim());
  const units = m ? BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0")) : 0n;
  if (units <= 0n || units > BigInt(MAX_PRICE_CAP) * 1_000_000n) throw new RangeError(`max-price must be an amount in US dollars above 0 and at most ${MAX_PRICE_CAP.toLocaleString("en-US")}, such as 25, got ${amount}.`);
  return units;
}

type Reply = { res: Response; body: Record<string, unknown>; json: boolean };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const said = (body: Record<string, unknown>) => (typeof body.error === "string" && body.error) || (typeof body.message === "string" && body.message) || "";

// Names the host, never the full URL, and says what to check.
function unreachable(err: unknown, api: string) {
  const host = URL.parse(api)?.host || api;
  const code = (err as { cause?: { code?: string } } | null)?.cause?.code;
  if (err instanceof Error && err.name === "TimeoutError") return `Sapper at ${host} did not answer within ${TIMEOUT_MS / 1000} seconds. Run the check again; ${STATUS_PAGE} shows whether Sapper is running.`;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `Could not reach Sapper: ${host} does not resolve. Check api-url.`;
  if (code === "ECONNREFUSED") return `Could not reach Sapper: ${host} refused the connection. Check api-url.`;
  return `Could not reach Sapper at ${host}. Check api-url, then run the check again.`;
}

export class Sapper {
  private names?: Record<number, string>;

  constructor(readonly api: string, readonly fetcher: Fetch = fetch, readonly agent = "sapper-action") {}

  private async send(path: string, init: RequestInit = {}): Promise<Reply> {
    let res: Response;
    try {
      res = await this.fetcher(`${this.api.replace(/\/$/, "")}${path}`, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), headers: { "content-type": "application/json", "user-agent": this.agent, ...(init.headers ?? {}) } });
    } catch (err) {
      throw new Unreachable(unreachable(err, this.api));
    }
    const parsed: unknown = await res.json().catch(() => null);
    return { res, body: isObject(parsed) ? parsed : {}, json: isObject(parsed) };
  }

  // A refusal says what to do next. Sapper's own message comes first when it sent one.
  private refused({ res, body, json }: Reply, token = false): Refused {
    const s = res.status;
    const text = said(body);
    if (s >= 200 && s < 300) return new Refused(`Sapper sent an unexpected reply (HTTP ${s}). Check that api-url is Sapper's API.`, s);
    if (token && (s === 401 || (s === 403 && !text))) return new Refused(`${text || "Sapper refused the CI token."} Check the secret passed as token: it must hold a CI token from the Sapper console that has not been revoked.`, s);
    if (s === 429) return new Refused(text || "Sapper is limiting this account: too many checks are running, or this month's compute budget is used up. Run the check again later, or check the budget in the Sapper console.", s);
    if (s >= 500 || !json) return new Refused(`Sapper is unavailable (HTTP ${s}). Run the check again; ${STATUS_PAGE} shows whether Sapper is running.`, s);
    return new Refused(text || `Sapper refused the request (HTTP ${s}).`, s);
  }

  // A 404 with no message of its own means the API has no pull request checks yet, but only when the same base
  // answers /status the way Sapper's API does. Otherwise api-url points somewhere else.
  private async notStarted(reply: Reply, token = false): Promise<Refused> {
    if (reply.res.status !== 404 || said(reply.body)) return this.refused(reply, token);
    if (await this.answersLikeSapper()) return new NotOpen();
    return new Refused(`${this.api} does not answer like Sapper's API: it has no /preflight, and its /status is not Sapper's. Check api-url.`, 404);
  }

  private async answersLikeSapper() {
    try {
      const { body } = await this.send("/status");
      return typeof body.ok === "boolean" && Array.isArray(body.components);
    } catch {
      return false;
    }
  }

  // The run id names the poll URL, so only a plain id is followed.
  private started(body: Record<string, unknown>) {
    if (typeof body.id !== "string" || !/^[\w-]{1,128}$/.test(body.id)) throw new Error("Sapper accepted the check but sent no run id the action can follow. Its result appears in the Sapper console under Pull requests.");
    return { id: body.id, ...(typeof body.chain === "string" && body.chain ? { chain: body.chain } : {}) };
  }

  // Chain names as the API gives them: the home chain and the chains it watches.
  async namer() {
    if (!this.names) {
      const { res, body } = await this.send("/chains");
      const listed = res.ok ? ((body.chains ?? []) as { id: number; name: string }[]) : [];
      this.names = { ...KNOWN, ...Object.fromEntries(listed.map((c) => [c.id, c.name])) };
    }
    const names = this.names;
    return (id: number) => names[id] ?? `chain ${id}`;
  }

  // A payer opens its report in the console by signing in with the paying wallet, so by default the
  // report is sealed to the key that wallet's signature derives.
  async payerKey(paymentKey: Hex) {
    const { res, body } = await this.send("/disclosure/message");
    if (!res.ok || typeof body.message !== "string") throw new Refused("Sapper did not send the message that derives the paying wallet's report key, so nothing was signed or paid. Run the check again, or set disclosure-key.", res.status);
    const signature = await privateKeyToAccount(paymentKey).signMessage({ message: body.message });
    return sealedBoxPublicKey(Buffer.from(keccak256(signature).slice(2), "hex"));
  }

  async start(request: object & { context?: { repository?: string; sha?: string } }, auth: Auth): Promise<Started> {
    if ("token" in auth) {
      const scanTime = auth.payWith === "scan-time";
      const { res, body, json } = await this.send("/preflight", { method: "POST", headers: { authorization: `Bearer ${auth.token}`, ...(scanTime ? { "sapper-payment": "scan-time" } : {}) }, body: JSON.stringify(request) });
      if (res.status !== 202) throw await this.notStarted({ res, body, json }, true);
      return { ...this.started(body), ...(scanTime ? { paid: "with your workspace's scan time" } : {}) };
    }
    const account = privateKeyToAccount(auth.paymentKey);
    const disclosureKey = auth.disclosureKey ?? (await this.payerKey(auth.paymentKey));
    if (auth.payWith === "scan-time") return this.withScanTime(request, account.address, auth.paymentKey, disclosureKey);

    const payload = JSON.stringify({ ...request, disclosureKey });
    const name = await this.namer();
    let quote = await this.send("/preflight", { method: "POST", body: payload });
    for (let attempt = 0; ; attempt++) {
      if (quote.res.status !== 402) throw await this.notStarted(quote);
      const offer = readOffer(quote.res.headers.get("payment-required"), quote.body);
      let lane: Lane;
      try {
        // $SAPR moves with its market, so a run pays in it only when the workflow asks for the sapr lane.
        lane = pickLane(auth.lane ? offer : { ...offer, accepts: offer.accepts.filter((l) => kindOf(l) !== "sapr") }, auth.lane);
      } catch (err) {
        throw new Refused((err as Error).message, 402);
      }
      const cost = costOf(lane);
      if (cost > auth.maxPrice) throw new Refused(`Sapper asks ${dollars(cost)} per run (${laneText(lane, name)}), above the max-price of ${dollars(auth.maxPrice)} set for this workflow.`, 402);
      const payment = await signPayment(account, lane, offer.resource);
      let paid = await this.send("/preflight", { method: "POST", headers: paymentHeaders(payment), body: payload });
      if (paid.res.status === 412 && paid.body.approve) {
        const approve = permit2Approval(lane, paid.body.approve as Record<string, unknown>);
        if (!auth.approve) throw new NeedsApproval(`${String(paid.body.error ?? "This lane needs a Permit2 approval first.")} Nothing was charged.`, approve);
        await this.sendApproval(auth.paymentKey, approve, auth.approve.rpc);
        paid = await this.send("/preflight", { method: "POST", headers: paymentHeaders(payment), body: payload });
      }
      // A $SAPR quote can expire between the offer and the payment; Sapper then answers with a fresh offer.
      if (paid.res.status === 402 && paid.res.headers.get("payment-required") && attempt === 0) {
        quote = paid;
        continue;
      }
      if (paid.res.status !== 202) throw await this.notStarted(paid);
      return { ...this.started(paid.body), paid: laneText(lane, name) };
    }
  }

  private async withScanTime(request: { context?: { repository?: string; sha?: string } }, payer: Address, key: Hex, disclosureKey: string): Promise<Started> {
    const challenge = await this.send(`/preflight/challenge?payer=${payer}`);
    if (!challenge.res.ok) throw await this.notStarted(challenge);
    const nonce = String(challenge.body.challenge);
    const signature = await privateKeyToAccount(key).signMessage({ message: preflightMessage(payer, Number(challenge.body.chainId), nonce, request.context ?? {}) });
    const started = await this.send("/preflight", { method: "POST", headers: { "sapper-payment": "scan-time" }, body: JSON.stringify({ ...request, disclosureKey, scanTime: { payer, challenge: nonce, signature } }) });
    if (started.res.status !== 202) throw await this.notStarted(started);
    return { ...this.started(started.body), paid: `with the scan time of ${getAddress(payer)}` };
  }

  // Signed for the lane's chain, after the endpoint confirms it serves that chain.
  private async sendApproval(key: Hex, tx: { to: Address; data: Hex; chainId: number }, rpc = RPC[tx.chainId]) {
    if (!rpc) throw new Refused(`Set rpc-url to an endpoint for chain ${tx.chainId} so the action can send the Permit2 approval. Nothing was charged.`, 412);
    const chain = defineChain({ id: tx.chainId, name: `chain ${tx.chainId}`, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
    const transport = http(rpc, { timeout: TIMEOUT_MS });
    try {
      const client = createPublicClient({ chain, transport });
      const served = await client.getChainId();
      if (served !== tx.chainId) throw new Refused(`rpc-url serves chain ${served}, and this lane pays on chain ${tx.chainId}. Nothing was sent or charged.`, 412);
      const hash = await createWalletClient({ account: privateKeyToAccount(key), chain, transport }).sendTransaction({ to: tx.to, data: tx.data });
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Refused(`The Permit2 approval ${hash} reverted. Nothing was charged.`, 412);
    } catch (err) {
      if (err instanceof Refused) throw err;
      throw new Refused(`The Permit2 approval did not go through: ${reason(err)} Nothing was charged.`, 412);
    }
  }

  // A poll is safe to repeat, so a 5xx or a dropped connection is tried again three times, 1, 2 and 4 seconds
  // apart. Payments and starts are never repeated.
  async status(id: string, retryMs = 1_000): Promise<Preflight> {
    for (let attempt = 0; ; attempt++) {
      const last = attempt === 3;
      try {
        const reply = await this.send(`/preflight/${id}`);
        if (reply.res.ok && reply.json) return reply.body as unknown as Preflight;
        if (reply.res.status < 500 || last) throw this.refused(reply);
      } catch (err) {
        if (err instanceof Refused || last) throw err;
      }
      await sleep(retryMs * 2 ** attempt);
    }
  }

  // Polls until the check finishes or the deadline passes. At the deadline the last reply comes back as
  // `incomplete` with `timedOut` set: the check itself keeps running on Sapper's side.
  async wait(id: string, opts: { timeoutMs: number; intervalMs: number; retryMs?: number; onChange?: (p: Preflight) => Promise<void> }): Promise<Preflight & { timedOut?: true }> {
    const deadline = Date.now() + opts.timeoutMs;
    let last = "";
    while (true) {
      const p = await this.status(id, opts.retryMs);
      if (FINISHED.includes(p.status)) return p;
      if (p.status !== last) {
        last = p.status;
        await opts.onChange?.(p);
      }
      if (Date.now() > deadline) return { ...p, status: "incomplete", timedOut: true };
      await sleep(opts.intervalMs);
    }
  }
}
