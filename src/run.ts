import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Hex } from "viem";
import { ConfigError, request } from "./config";
import { fromEnv, Publisher } from "./github";
import { comment, FAIL_ON, refusal, summary, verdict, type FailOn, type Preflight } from "./render";
import { LANE_KINDS, type LaneKind } from "./pay";
import { dollarUnits, NeedsApproval, Refused, Sapper, type Auth, type Started } from "./sapper";

type Env = NodeJS.ProcessEnv;
type Io = { log: (line: string) => void; sapperFetch?: typeof fetch; githubFetch?: typeof fetch; intervalMs?: number };

const CHECK = "Sapper preflight";

function units(amount: string) {
  try {
    return dollarUnits(amount);
  } catch (err) {
    throw new ConfigError((err as Error).message);
  }
}

// token: budget (default) or scan-time. payment-key: x402 (default) or scan-time.
export function authFromEnv(env: Env): Auth | string | null {
  const payWith = (env.SAPPER_PAY_WITH || "").toLowerCase();
  const lane = (env.SAPPER_LANE || "").toLowerCase();
  if (lane && !LANE_KINDS.includes(lane as LaneKind)) return `lane must be one of ${LANE_KINDS.join(", ")}.`;
  if (env.SAPPER_TOKEN) {
    if (payWith && payWith !== "budget" && payWith !== "scan-time") return "With a CI token, pay-with is budget or scan-time.";
    return { token: env.SAPPER_TOKEN, payWith: payWith === "scan-time" ? "scan-time" : "budget" };
  }
  if (env.SAPPER_PAYMENT_KEY) {
    if (payWith && payWith !== "x402" && payWith !== "scan-time") return "With a payment key, pay-with is x402 or scan-time.";
    return {
      paymentKey: env.SAPPER_PAYMENT_KEY as Hex,
      payWith: payWith === "scan-time" ? "scan-time" : "x402",
      maxPrice: units(env.SAPPER_MAX_PRICE || "25"),
      ...(lane ? { lane: lane as LaneKind } : {}),
      ...(env.SAPPER_DISCLOSURE_KEY ? { disclosureKey: env.SAPPER_DISCLOSURE_KEY } : {}),
      ...(env.SAPPER_APPROVE === "true" ? { approve: env.SAPPER_RPC_URL ? { rpc: env.SAPPER_RPC_URL } : {} } : {}),
    };
  }
  return null;
}

function write(file: string | undefined, text: string) {
  if (file) appendFileSync(file, text);
}

// Returns the exit code: 1 when a confirmed finding reaches the fail-on severity or Sapper refused the
// request, 0 otherwise.
export async function run(env: Env, io: Io): Promise<number> {
  const failOn = (env.SAPPER_FAIL_ON || "high").toLowerCase() as FailOn;
  if (!FAIL_ON.includes(failOn)) {
    io.log(`::error::fail-on must be one of ${FAIL_ON.join(", ")}`);
    return 1;
  }
  const gh = fromEnv(env, env.GITHUB_TOKEN ?? "");
  const publish = new Publisher(gh, io.githubFetch);
  const sapper = new Sapper(env.SAPPER_API || "https://api.sapperagents.com", io.sapperFetch);
  const flush = () => publish.warnings.splice(0).forEach((w) => io.log(`::warning::${w}`));

  let auth: Auth;
  let found: Auth | string | null;
  try {
    found = authFromEnv(env);
  } catch (err) {
    io.log(`::error::${(err as Error).message}`);
    return 1;
  }
  if (typeof found === "string") {
    io.log(`::error::${found}`);
    return 1;
  }
  if (found) auth = found;
  else if (gh.fromFork) {
    io.log("::notice::Sapper skipped this pull request: it comes from a fork, and GitHub does not pass secrets to workflows run for forks.");
    return 0;
  } else {
    io.log("::error::Set token (a CI token from the Sapper console) or payment-key (a wallet that pays per run).");
    return 1;
  }

  let body;
  try {
    const chainId = env.SAPPER_CHAIN_ID ? Number(env.SAPPER_CHAIN_ID) : undefined;
    if (chainId !== undefined && (!Number.isInteger(chainId) || chainId <= 0)) throw new ConfigError(`chain-id must be a chain id such as 99901, got ${env.SAPPER_CHAIN_ID}.`);
    body = request(resolve(env.SAPPER_DIRECTORY || "."), env.SAPPER_CONFIG || "sapper.json", {
      ...(gh.repository ? { repository: gh.repository } : {}),
      ...(gh.ref ? { ref: gh.ref } : {}),
      ...(/^[0-9a-f]{7,64}$/.test(gh.sha) ? { sha: gh.sha } : {}),
      ...(gh.pullRequest !== null ? { pullRequest: gh.pullRequest } : {}),
      ...(gh.runUrl ? { runUrl: gh.runUrl } : {}),
    });
    if (chainId) body = { ...body, chainId };
  } catch (err) {
    io.log(`::error::${(err as Error).message}`);
    return 1;
  }

  const check = await publish.startCheck(CHECK);
  let started: Started;
  try {
    started = await sapper.start(body, auth);
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    if (err instanceof NeedsApproval) {
      const steps = `Send this transaction from the paying wallet on chain ${err.approve.chainId}, then run the check again (or set approve-permit2: true): to ${err.approve.to}, data ${err.approve.data}`;
      io.log(`::warning::${err.message} ${steps}`);
      await publish.finishCheck(check, "neutral", "Waiting for a Permit2 approval", `${err.message}\n\n${steps}`);
      flush();
      return 1;
    }
    io.log(`::error::Sapper did not start the check: ${err.message}`);
    await publish.finishCheck(check, "failure", "Not started", err.message);
    if (env.SAPPER_COMMENT !== "false") await publish.upsertComment(refusal(err.message, gh.sha));
    flush();
    return 1;
  }
  io.log(`Sapper preflight ${started.id} started${started.chain ? ` on ${started.chain}` : ""}${started.paid ? `, paid ${started.paid}` : ", on your monthly compute budget"}.`);

  const post = async (p: Preflight) => {
    if (env.SAPPER_COMMENT !== "false") await publish.upsertComment(comment(p, { failOn, sha: gh.sha }));
  };
  const timeoutMs = Number(env.SAPPER_TIMEOUT_MINUTES || 30) * 60_000;
  const result = await sapper.wait(started.id, { timeoutMs, intervalMs: io.intervalMs ?? 10_000, onChange: async (p) => (p.status === "queued" || p.status === "scanning" ? post(p) : undefined) });

  const v = verdict(result, failOn);
  await publish.finishCheck(check, v.conclusion, v.title, summary(result, { failOn, sha: gh.sha }), result.report || undefined);
  await post(result);
  write(env.GITHUB_STEP_SUMMARY, summary(result, { failOn, sha: gh.sha }));
  write(env.GITHUB_OUTPUT, [`result=${result.status}`, `report-url=${result.report}`, ...Object.entries(result.findings).map(([s, n]) => `${s.toLowerCase()}=${n}`)].join("\n") + "\n");
  flush();
  io.log(`Sapper preflight: ${v.title}. ${result.report}`);
  if (v.failed) io.log(`::error::Sapper confirmed a finding at or above ${failOn}. Open the sealed report: ${result.report}`);
  return v.failed ? 1 : 0;
}
