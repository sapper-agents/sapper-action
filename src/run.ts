import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ConfigError, request } from "./config";
import { fromEnv, Publisher } from "./github";
import { comment, FAIL_ON, publicOnly, refusal, safeUrl, summary, verdict, type FailOn, type Preflight } from "./render";
import { LANE_KINDS, type LaneKind } from "./pay";
import { dollarUnits, NeedsApproval, NotOpen, Refused, Sapper, type Auth, type Started } from "./sapper";

type Env = NodeJS.ProcessEnv;
type Io = { log: (line: string) => void; sapperFetch?: typeof fetch; githubFetch?: typeof fetch; intervalMs?: number; retryMs?: number; timeoutMs?: number };

const CHECK = "Sapper preflight";
const UNFINISHED = "Sapper could not finish this check, so nothing is confirmed either way. The job log says what stopped it. Run the check again; if it stops again, see https://sapperagents.com/status.";

// Escaped as @actions/core escapes command data, so text from a reply cannot end the line and start a command.
export const annotation = (kind: "error" | "warning" | "notice", message: string) => `::${kind}::${message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`;

// true or false in any case, around any whitespace; empty takes the default.
function flag(env: Env, name: string, input: string, fallback: boolean) {
  const v = (env[name] ?? "").trim().toLowerCase();
  if (!v) return fallback;
  if (v !== "true" && v !== "false") throw new ConfigError(`${input} must be true or false, got ${env[name]}.`);
  return v === "true";
}

function units(amount: string) {
  try {
    return dollarUnits(amount);
  } catch (err) {
    throw new ConfigError((err as Error).message);
  }
}

// Trimmed and 0x-prefixed, or null. The curve is checked here because viem's own error repeats the key.
function paymentKey(raw: string) {
  const key = (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) return null;
  try {
    privateKeyToAccount(key);
    return key;
  } catch {
    return null;
  }
}

// The inputs every run reads, checked before anything is sent.
function inputs(env: Env) {
  const failOn = ((env.SAPPER_FAIL_ON ?? "").trim() || "high").toLowerCase() as FailOn;
  if (!FAIL_ON.includes(failOn)) throw new ConfigError(`fail-on must be one of ${FAIL_ON.join(", ")}, got ${env.SAPPER_FAIL_ON}.`);
  const minutes = (env.SAPPER_TIMEOUT_MINUTES ?? "").trim() || "30";
  if (!/^\d+$/.test(minutes) || Number(minutes) < 1 || Number(minutes) > 360) throw new ConfigError(`timeout-minutes must be a whole number of minutes from 1 to 360, got ${env.SAPPER_TIMEOUT_MINUTES}.`);
  const api = (env.SAPPER_API ?? "").trim() || "https://api.sapperagents.com";
  if (!safeUrl(api)) throw new ConfigError("api-url must be an https URL. Plain http works only on localhost or 127.0.0.1.");
  const chain = (env.SAPPER_CHAIN_ID ?? "").trim();
  if (chain && !(/^\d+$/.test(chain) && Number(chain) > 0)) throw new ConfigError(`chain-id must be a chain id such as 99901 (Elysium) or 4663 (Robinhood Chain), got ${env.SAPPER_CHAIN_ID}.`);
  flag(env, "SAPPER_SKIP_BUILD", "skip-build", false);
  flag(env, "SAPPER_APPROVE", "approve-permit2", false);
  return { failOn, minutes: Number(minutes), api, chainId: chain ? Number(chain) : undefined, commenting: flag(env, "SAPPER_COMMENT", "comment", true) };
}

// token: budget (default) or scan-time. payment-key: x402 (default) or scan-time. Whitespace alone is no credential.
export function authFromEnv(env: Env): Auth | string | null {
  const payWith = (env.SAPPER_PAY_WITH ?? "").trim().toLowerCase();
  const lane = (env.SAPPER_LANE ?? "").trim().toLowerCase();
  const token = (env.SAPPER_TOKEN ?? "").trim();
  const key = (env.SAPPER_PAYMENT_KEY ?? "").trim();
  if (lane && !LANE_KINDS.includes(lane as LaneKind)) return `lane must be one of ${LANE_KINDS.join(", ")}.`;
  if (token && key) return "Set token or payment-key, and leave the other empty.";
  if (token) {
    if (payWith && payWith !== "budget" && payWith !== "scan-time") return "With a CI token, pay-with must be budget or scan-time.";
    return { token, payWith: payWith === "scan-time" ? "scan-time" : "budget" };
  }
  if (key) {
    if (payWith && payWith !== "x402" && payWith !== "scan-time") return "With a payment key, pay-with must be x402 or scan-time.";
    const valid = paymentKey(key);
    if (!valid) return "payment-key must be a wallet's private key: 64 hex characters, with or without 0x.";
    const disclosureKey = (env.SAPPER_DISCLOSURE_KEY ?? "").trim();
    if (disclosureKey && !/^[A-Za-z0-9_-]{43}$/.test(disclosureKey)) return "disclosure-key must be a public key of 43 base64url characters, without padding.";
    const rpc = (env.SAPPER_RPC_URL ?? "").trim();
    return {
      paymentKey: valid,
      payWith: payWith === "scan-time" ? "scan-time" : "x402",
      maxPrice: units((env.SAPPER_MAX_PRICE ?? "").trim() || "25"),
      ...(lane ? { lane: lane as LaneKind } : {}),
      ...(disclosureKey ? { disclosureKey } : {}),
      ...(flag(env, "SAPPER_APPROVE", "approve-permit2", false) ? { approve: rpc ? { rpc } : {} } : {}),
    };
  }
  return null;
}

// Inputs that shape only a payment per run, by the variable action.yml passes each one in.
const PAYMENT_ONLY = { "disclosure-key": "SAPPER_DISCLOSURE_KEY", "max-price": "SAPPER_MAX_PRICE", lane: "SAPPER_LANE", "rpc-url": "SAPPER_RPC_URL" };

function paymentOnly(env: Env) {
  const set = Object.entries(PAYMENT_ONLY).filter(([, name]) => (env[name] ?? "").trim()).map(([input]) => input);
  return flag(env, "SAPPER_APPROVE", "approve-permit2", false) ? [...set, "approve-permit2"] : set;
}

const isObject = (v: unknown) => typeof v === "object" && v !== null;
const list = (names: string[]) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

function write(file: string | undefined, text: string) {
  if (file) appendFileSync(file, text);
}

// The heredoc form GitHub reads, with a delimiter no value can contain.
function setOutputs(file: string | undefined, values: Record<string, string>) {
  const end = `ghadelimiter_${randomUUID()}`;
  write(file, Object.entries(values).map(([name, value]) => `${name}<<${end}\n${value}\n${end}\n`).join(""));
}

// Returns the exit code: 1 when a confirmed finding reaches the fail-on severity, Sapper refused the request or
// the check stopped on an error, 0 otherwise, including before pull request checks open.
export async function run(env: Env, io: Io): Promise<number> {
  // Sapper's text is shown as it comes, except for a secret it might echo back.
  const secrets = [env.SAPPER_TOKEN, env.SAPPER_PAYMENT_KEY?.trim().replace(/^0x/i, "")].map((s) => (s ?? "").trim()).filter((s) => s.length >= 8);
  const scrub = (text: string) => secrets.reduce((t, s) => t.replace(new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "***"), text);
  const line = (text: string) => io.log(scrub(text));
  const say = (kind: "error" | "warning" | "notice", message: string) => io.log(annotation(kind, scrub(message)));
  const error = (message: string) => {
    say("error", message);
    return 1;
  };

  let given;
  let found: Auth | string | null;
  try {
    given = inputs(env);
    found = authFromEnv(env);
  } catch (err) {
    return error((err as Error).message);
  }
  if (typeof found === "string") return error(found);
  const { failOn, minutes, commenting } = given;

  const gh = fromEnv(env, (env.GITHUB_TOKEN ?? "").trim());
  if (!found) {
    if (gh.fromFork) {
      const why = env.GITHUB_EVENT_NAME === "pull_request_target" ? "the workflow passed no token or payment-key for it" : "GitHub does not pass secrets to workflows run for forks";
      say("notice", `Sapper skipped this pull request: it comes from a fork, and ${why}.`);
      return 0;
    }
    if (gh.author === "dependabot[bot]") {
      say("notice", "Sapper skipped this pull request: Dependabot opened it, and GitHub does not pass Actions secrets to workflows run for Dependabot's pull requests.");
      return 0;
    }
    return error("Set token (a CI token from the Sapper console) or payment-key (a wallet that pays per run).");
  }
  const auth = found;
  const ignored = "token" in auth ? paymentOnly(env) : [];
  if (ignored.length) say("warning", `${list(ignored)} ${ignored.length === 1 ? "applies" : "apply"} only when paying per run with payment-key, so this run ignores ${ignored.length === 1 ? "it" : "them"}.`);

  let body;
  try {
    const context = {
      ...(gh.repository ? { repository: gh.repository } : {}),
      ...(gh.ref ? { ref: gh.ref } : {}),
      ...(/^[0-9a-f]{7,64}$/.test(gh.sha) ? { sha: gh.sha } : {}),
      ...(gh.pullRequest !== null ? { pullRequest: gh.pullRequest } : {}),
      ...(gh.runUrl ? { runUrl: gh.runUrl } : {}),
    };
    body = request(resolve(env.SAPPER_DIRECTORY || "."), (env.SAPPER_CONFIG ?? "").trim() || "sapper.json", context, (w) => say("warning", w));
    if (given.chainId) body = { ...body, chainId: given.chainId };
  } catch (err) {
    return error((err as Error).message);
  }
  const declared = { contracts: body.contracts.map((c) => c.name), rules: body.rules.length };

  if (!gh.token) say("warning", "github-token is empty, so this run writes no check run and no pull request comment. The job's result and outputs still carry the outcome.");
  const publish = new Publisher(gh, io.githubFetch);
  const sapper = new Sapper(given.api, io.sapperFetch);
  const flush = () => publish.warnings.splice(0).forEach((w) => say("warning", w));
  const check = await publish.startCheck(CHECK);
  const post = async (p: Preflight, waited?: number) => {
    if (commenting) await publish.upsertComment(comment(p, { failOn, sha: gh.sha, declared, waited }));
  };
  try {
    let started: Started;
    try {
      started = await sapper.start(body, auth);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      const why = scrub(err.message);
      // Nothing ran and nothing is wrong with the pull request, so the check is neutral and the job passes.
      if (err instanceof NotOpen) {
        say("notice", why);
        await publish.finishCheck(check, "neutral", "Not open yet", why);
        if (commenting) await publish.upsertComment(refusal(why, gh.sha, "Not open yet"));
        return 0;
      }
      if (err instanceof NeedsApproval) {
        const steps = `Send this transaction from the paying wallet on chain ${err.approve.chainId}, then run the check again (or set approve-permit2: true): to ${err.approve.to}, data ${err.approve.data}`;
        say("error", `${why} ${steps}`);
        // action_required sends the reader to details_url; without the workflow run's link there is nowhere to send them.
        await publish.finishCheck(check, gh.runUrl ? "action_required" : "failure", "Waiting for a Permit2 approval", `${why}\n\n${steps}`, gh.runUrl || undefined);
        return 1;
      }
      say("error", `Sapper did not start the check: ${why}`);
      await publish.finishCheck(check, "failure", "Not started", why);
      if (commenting) await publish.upsertComment(refusal(why, gh.sha));
      return 1;
    }
    line(`Sapper preflight ${started.id} started${started.chain ? ` on ${started.chain}` : ""}${started.paid ? `, paid ${started.paid}` : ", on your monthly compute budget"}.`);

    const reply = await sapper.wait(started.id, {
      timeoutMs: io.timeoutMs ?? minutes * 60_000,
      intervalMs: io.intervalMs ?? 10_000,
      retryMs: io.retryMs,
      onChange: async (p) => (p.status === "queued" || p.status === "scanning" ? post(p) : undefined),
    });
    // Counts decide a pass or a failure, so a reply that should carry them and does not is never read as a pass.
    if ((reply.status === "passed" || reply.status === "found") && !isObject(reply.findings)) throw new Error("Sapper's finished reply carried no findings.");
    const waited = reply.status === "incomplete" && reply.timedOut ? minutes : undefined;
    const result = publicOnly(reply, declared);
    const v = verdict(result, failOn);
    const text = summary(result, { failOn, sha: gh.sha, waited });
    write(env.GITHUB_STEP_SUMMARY, text);
    setOutputs(env.GITHUB_OUTPUT, { result: result.status, "report-url": result.report, critical: String(result.findings.Critical), high: String(result.findings.High) });
    await publish.finishCheck(check, v.conclusion, v.title, text, result.report || undefined);
    await post(result, waited);
    if (waited) say("warning", `Sapper did not finish within timeout-minutes (${minutes}). The check keeps running, and its result appears in the Sapper console under Pull requests. Raise timeout-minutes to wait longer.`);
    line(`Sapper preflight: ${v.title}.${result.report ? ` ${result.report}` : ""}`);
    if (v.failed) say("error", `Sapper confirmed a finding at or above fail-on (${failOn}). ${result.report ? `Open the sealed report: ${result.report}` : "Open the sealed report in the Sapper console."}`);
    return v.failed ? 1 : 0;
  } catch (err) {
    say("error", `Sapper preflight stopped: ${err instanceof Error ? err.message : String(err)}`);
    await publish.finishCheck(check, "failure", "Check did not finish", UNFINISHED);
    if (commenting) await publish.upsertComment(refusal(UNFINISHED, gh.sha, "Check did not finish"));
    return 1;
  } finally {
    flush();
  }
}
