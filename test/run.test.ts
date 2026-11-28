import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFunctionData, erc20Abi, keccak256, maxUint256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DISCLOSURE_MESSAGE, sealedBoxPublicKey } from "../src/disclosure";
import { PERMIT2 } from "../src/pay";
import type { Preflight } from "../src/render";
import { run } from "../src/run";
import { buildExample, EXAMPLE } from "./example";

beforeAll(buildExample, 120_000);

const SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const TITLE = "Anyone can take over the vault";
// Anvil's third dev key: a test wallet, never funded anywhere.
const PAYMENT_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";

const preflight = (status: Preflight["status"], findings = { Critical: 0, High: 0, Medium: 0, Low: 0 }) =>
  ({ id: "run-1", status, chainId: 4663, chain: "Robinhood Chain", forkBlock: 118_000_000, contracts: ["RewardsVault"], rules: 2, findings, report: "https://sapperagents.com/dashboard#ci/run-1", title: TITLE }) as Preflight;

type Call = { method: string; path: string; headers: Record<string, string>; body: Record<string, unknown> | null };

// Sapper's API as the action sees it: POST /preflight, then the run's status until it finishes. `poll` answers
// the nth status request instead of `statuses`.
function sapperApi(opts: { statuses: Preflight[]; start?: (call: Call) => Response; poll?: (n: number) => Response; disclosure?: () => Response; status?: () => Response }) {
  const calls: Call[] = [];
  let polls = 0;
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const call: Call = { method: init?.method ?? "GET", path: u.pathname + u.search, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    if (u.pathname === "/chains") return Response.json({ chains: [{ id: 4663, name: "Robinhood Chain" }] });
    // Production's /status, trimmed: what tells Sapper's API apart from another server.
    if (u.pathname === "/status") return opts.status ? opts.status() : Response.json({ ok: true, updatedAt: "2026-11-28T18:56:51.223Z", components: [{ id: "api", name: "Workspace API", status: "operational" }] });
    if (u.pathname === "/disclosure/message") return opts.disclosure ? opts.disclosure() : Response.json({ message: DISCLOSURE_MESSAGE });
    if (u.pathname === "/preflight" && call.method === "POST") return opts.start ? opts.start(call) : Response.json({ id: "run-1", chain: "Robinhood Chain" }, { status: 202 });
    if (u.pathname === "/preflight/run-1") return opts.poll ? opts.poll(polls++) : Response.json(opts.statuses[Math.min(polls++, opts.statuses.length - 1)]);
    return Response.json({ error: "not found" }, { status: 404 });
  }) as typeof fetch;
  return { calls, fetcher };
}

const BOT = { login: "github-actions[bot]", type: "Bot" };

// GitHub's REST API for one pull request: check runs and issue comments, posted as the workflow's bot.
function githubApi(seed: { id: number; body: string; user: { login: string; type: string } }[] = [], opts: { editable?: boolean } = {}) {
  const calls: Call[] = [];
  const comments = [...seed];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path: u.pathname, headers: {}, body });
    if (u.pathname.endsWith("/check-runs") && method === "POST") return Response.json({ id: 7 }, { status: 201 });
    if (u.pathname.includes("/check-runs/")) return Response.json({ id: 7 });
    if (u.pathname.endsWith("/issues/42/comments") && method === "GET") return Response.json(comments);
    if (u.pathname.endsWith("/issues/42/comments")) {
      comments.push({ id: comments.length + 1, body: body.body, user: BOT });
      return Response.json(comments.at(-1), { status: 201 });
    }
    const edit = /\/issues\/comments\/(\d+)$/.exec(u.pathname);
    if (edit && opts.editable === false) return Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });
    if (edit) {
      comments.find((c) => c.id === Number(edit[1]))!.body = body.body;
      return Response.json({ id: Number(edit[1]) });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { calls, comments, fetcher };
}

const checkPatches = (github: ReturnType<typeof githubApi>) => github.calls.filter((c) => c.method === "PATCH" && c.path.includes("/check-runs/")).map((c) => c.body!);

// GITHUB_OUTPUT, read back from the name<<delimiter form.
function outputs(file: string) {
  const found: Record<string, string> = {};
  for (const m of readFileSync(file, "utf8").matchAll(/^([\w-]+)<<(\S+)\n([\s\S]*?)\n\2$/gm)) found[m[1]!] = m[3]!;
  return found;
}

// A pull_request event for #42. `pr` replaces fields of the pull request, such as its head or its author.
function workflow(env: Record<string, string> = {}, pr: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sapper-action-"));
  const event = join(dir, "event.json");
  writeFileSync(event, JSON.stringify({ pull_request: { number: 42, user: { login: "octocat", type: "User" }, head: { sha: SHA, repo: { full_name: "acme/rewards" } }, base: { repo: { full_name: "acme/rewards" } }, ...pr } }));
  const files = { summary: join(dir, "summary.md"), output: join(dir, "output.txt") };
  writeFileSync(files.summary, "");
  writeFileSync(files.output, "");
  return {
    files,
    env: {
      SAPPER_DIRECTORY: EXAMPLE, SAPPER_API: "https://api.sapper.test", GITHUB_TOKEN: "github-test-token", GITHUB_REPOSITORY: "acme/rewards",
      GITHUB_EVENT_PATH: event, GITHUB_API_URL: "https://api.github.test", GITHUB_STEP_SUMMARY: files.summary, GITHUB_OUTPUT: files.output, GITHUB_HEAD_REF: "feature/rewards",
      ...env,
    },
  };
}

const FORK = { head: { sha: SHA, repo: { full_name: "someone/rewards" } } };

describe("a pull request check", () => {
  test("a confirmed Critical fails the job, and GitHub sees only counts and a link", async () => {
    const sapper = sapperApi({ statuses: [preflight("scanning"), preflight("confirming"), preflight("found", { Critical: 1, High: 0, Medium: 0, Low: 0 })] });
    const github = githubApi();
    const logs: string[] = [];
    const w = workflow({ SAPPER_TOKEN: "ci-token", SAPPER_FAIL_ON: "high" });

    expect(await run(w.env, { log: (l) => logs.push(l), sapperFetch: sapper.fetcher, githubFetch: github.fetcher, intervalMs: 1 })).toBe(1);

    const start = sapper.calls.find((c) => c.path === "/preflight")!;
    expect(start.headers.authorization).toBe("Bearer ci-token");
    expect(start.body).toMatchObject({ contracts: [{ name: "RewardsVault", args: ["5000000000000000000"] }], context: { repository: "acme/rewards", pullRequest: 42, sha: SHA, ref: "feature/rewards" } });

    expect(github.comments).toHaveLength(1);
    expect(github.calls.filter((c) => c.method === "POST" && c.path.endsWith("/comments"))).toHaveLength(1);
    expect(github.calls.some((c) => c.method === "PATCH" && c.path.includes("/issues/comments/"))).toBe(true);
    expect(github.comments[0]!.body).toContain("Sapper preflight · 1 confirmed finding");
    expect(github.comments[0]!.body).toContain("| 1 | 0 | 0 | 0 |");
    expect(github.calls.find((c) => c.method === "POST" && c.path.endsWith("/check-runs"))!.body!.head_sha).toBe(SHA);
    expect(github.calls.find((c) => c.method === "PATCH" && c.path.includes("/check-runs/"))!.body!.conclusion).toBe("failure");

    const output = readFileSync(w.files.output, "utf8");
    expect(outputs(w.files.output)).toEqual({ result: "found", "report-url": "https://sapperagents.com/dashboard#ci/run-1", critical: "1", high: "0" });

    const published = [readFileSync(w.files.summary, "utf8"), output, ...github.comments.map((c) => c.body), ...github.calls.map((c) => JSON.stringify(c.body ?? {})), ...logs].join("\n");
    expect(published).not.toContain(TITLE);
  });

  test("a pass succeeds and fail-on never keeps a finding from failing the job", async () => {
    const passed = sapperApi({ statuses: [preflight("passed")] });
    const github = githubApi();
    expect(await run(workflow({ SAPPER_TOKEN: "ci-token" }).env, { log: () => {}, sapperFetch: passed.fetcher, githubFetch: github.fetcher, intervalMs: 1 })).toBe(0);
    expect(github.calls.find((c) => c.method === "PATCH" && c.path.includes("/check-runs/"))!.body!.conclusion).toBe("success");

    const found = sapperApi({ statuses: [preflight("found", { Critical: 2, High: 0, Medium: 0, Low: 0 })] });
    expect(await run(workflow({ SAPPER_TOKEN: "ci-token", SAPPER_FAIL_ON: "never" }).env, { log: () => {}, sapperFetch: found.fetcher, githubFetch: githubApi().fetcher, intervalMs: 1 })).toBe(0);
  });

  test("a pull request from a fork has no secrets and is skipped with a notice", async () => {
    const sapper = sapperApi({ statuses: [] });
    const logs: string[] = [];
    expect(await run(workflow({}, FORK).env, { log: (l) => logs.push(l), sapperFetch: sapper.fetcher, githubFetch: githubApi().fetcher })).toBe(0);
    expect(logs).toEqual(["::notice::Sapper skipped this pull request: it comes from a fork, and GitHub does not pass secrets to workflows run for forks."]);
    expect(sapper.calls).toHaveLength(0);
  });

  test("without a token or a payment key the job fails and says what to set", async () => {
    const logs: string[] = [];
    expect(await run(workflow().env, { log: (l) => logs.push(l), sapperFetch: sapperApi({ statuses: [] }).fetcher, githubFetch: githubApi().fetcher })).toBe(1);
    expect(logs.join("\n")).toContain("Set token");
  });

  test("a refused request fails the check and posts Sapper's reason", async () => {
    const sapper = sapperApi({ statuses: [], start: () => Response.json({ error: "This CI token was revoked." }, { status: 401 }) });
    const github = githubApi();
    expect(await run(workflow({ SAPPER_TOKEN: "revoked" }).env, { log: () => {}, sapperFetch: sapper.fetcher, githubFetch: github.fetcher })).toBe(1);
    expect(github.comments[0]!.body).toContain("Not started");
    expect(github.comments[0]!.body).toContain("This CI token was revoked.");
    expect(github.calls.find((c) => c.method === "PATCH" && c.path.includes("/check-runs/"))!.body!.conclusion).toBe("failure");
  });
});

describe("paying per run", () => {
  // Sapper's own lane on Robinhood Chain: an x402 v1 offer for USDG, paid with a transfer authorization.
  const offer = (amount: string) =>
    Response.json({ x402Version: 1, accepts: [{ scheme: "exact", network: "eip155:4663", maxAmountRequired: amount, asset: USDG, payTo: "0x60e558Ee58D0Da59013567e4b789795713c85663", maxTimeoutSeconds: 600, extra: { name: "Global Dollar", version: "1" } }] }, { status: 402 });

  test("the wallet signs the offered amount once and the run starts", async () => {
    const sapper = sapperApi({ statuses: [preflight("passed")], start: (call) => (call.headers["x-payment"] ? Response.json({ id: "run-1", chain: "Robinhood Chain" }, { status: 202 }) : offer("25000000")) });
    const logs: string[] = [];
    expect(await run(workflow({ SAPPER_PAYMENT_KEY: PAYMENT_KEY, SAPPER_MAX_PRICE: "25" }).env, { log: (l) => logs.push(l), sapperFetch: sapper.fetcher, githubFetch: githubApi().fetcher, intervalMs: 1 })).toBe(0);

    const paid = sapper.calls.filter((c) => c.path === "/preflight" && c.headers["x-payment"]);
    expect(paid).toHaveLength(1);
    const payment = JSON.parse(atob(paid[0]!.headers["x-payment"]!));
    expect(payment).toMatchObject({ x402Version: 1, scheme: "exact", network: "eip155:4663" });
    expect(payment.payload.authorization.value).toBe("25000000");
    expect(payment.payload.authorization.from).toBe(privateKeyToAccount(PAYMENT_KEY).address.toLowerCase());
    const signature = await privateKeyToAccount(PAYMENT_KEY).signMessage({ message: DISCLOSURE_MESSAGE });
    expect(paid[0]!.body!.disclosureKey).toBe(sealedBoxPublicKey(Buffer.from(keccak256(signature).slice(2), "hex")));
    expect(logs.join("\n")).toContain("paid 25 USDG on Robinhood Chain");
  });

  test("an offer above max-price is refused before anything is signed", async () => {
    const sapper = sapperApi({ statuses: [], start: () => offer("25000000") });
    const logs: string[] = [];
    expect(await run(workflow({ SAPPER_PAYMENT_KEY: PAYMENT_KEY, SAPPER_MAX_PRICE: "10" }).env, { log: (l) => logs.push(l), sapperFetch: sapper.fetcher, githubFetch: githubApi().fetcher })).toBe(1);
    expect(sapper.calls.some((c) => c.headers["x-payment"])).toBe(false);
    expect(logs.join("\n")).toContain("above the max-price of $10");
  });
});

const io = (sapper: { fetcher: typeof fetch }, github: { fetcher: typeof fetch }, logs: string[] = []) => ({ log: (l: string) => logs.push(l), sapperFetch: sapper.fetcher, githubFetch: github.fetcher, intervalMs: 1, retryMs: 1 });

describe("inputs are checked before anything is sent", () => {
  test("timeout-minutes must be a whole number of minutes from 1 to 360", async () => {
    for (const minutes of ["abc", "0", "-5", "361", "Infinity", "1.5", "1e1", "0x10"]) {
      const sapper = sapperApi({ statuses: [preflight("scanning")] });
      const github = githubApi();
      const logs: string[] = [];
      expect(await run(workflow({ SAPPER_TOKEN: "ci-token", SAPPER_TIMEOUT_MINUTES: minutes }).env, io(sapper, github, logs))).toBe(1);
      expect(logs).toEqual([`::error::timeout-minutes must be a whole number of minutes from 1 to 360, got ${minutes}.`]);
      expect(sapper.calls).toHaveLength(0);
      expect(github.calls).toHaveLength(0);
    }
  });

  test("a payment key that is not a key fails before the check exists, and the key is never repeated", async () => {
    const outOfRange = `0x${"f".repeat(64)}`;
    for (const key of ["not-a-key", outOfRange, `0x${"0".repeat(64)}`]) {
      const sapper = sapperApi({ statuses: [] });
      const github = githubApi();
      const logs: string[] = [];
      expect(await run(workflow({ SAPPER_PAYMENT_KEY: key }).env, io(sapper, github, logs))).toBe(1);
      expect(logs.join("\n")).toContain("payment-key must be a wallet's private key");
      expect(logs.join("\n")).not.toContain(key);
      expect(logs.join("\n")).not.toContain(BigInt(outOfRange).toString());
      expect(sapper.calls).toHaveLength(0);
      expect(github.calls).toHaveLength(0);
    }
  });

  test("a payment key pasted without 0x or with a trailing newline still pays from that wallet", async () => {
    const sapper = sapperApi({ statuses: [preflight("passed")], start: (call) => (call.headers["x-payment"] ? Response.json({ id: "run-1" }, { status: 202 }) : usdgOffer("25000000")) });
    expect(await run(workflow({ SAPPER_PAYMENT_KEY: ` ${PAYMENT_KEY.slice(2)}\n` }).env, io(sapper, githubApi()))).toBe(0);
    const paid = sapper.calls.find((c) => c.headers["x-payment"])!;
    expect(JSON.parse(atob(paid.headers["x-payment"]!)).payload.authorization.from).toBe(privateKeyToAccount(PAYMENT_KEY).address.toLowerCase());
  });

  test("conflicting or malformed inputs are refused with what to change", async () => {
    const cases: [Record<string, string>, string][] = [
      [{ SAPPER_TOKEN: "ci-token", SAPPER_PAYMENT_KEY: PAYMENT_KEY }, "Set token or payment-key, and leave the other empty."],
      [{ SAPPER_TOKEN: "ci-token", SAPPER_API: "http://api.sapper.test" }, "api-url must be an https URL"],
      [{ SAPPER_PAYMENT_KEY: PAYMENT_KEY, SAPPER_DISCLOSURE_KEY: "short" }, "disclosure-key must be a public key of 43 base64url characters, without padding."],
    ];
    for (const [env, message] of cases) {
      const sapper = sapperApi({ statuses: [] });
      const logs: string[] = [];
      expect(await run(workflow(env).env, io(sapper, githubApi(), logs))).toBe(1);
      expect(logs.join("\n")).toContain(message);
      expect(sapper.calls).toHaveLength(0);
    }
  });

  test("boolean inputs ignore case, and http is allowed for a local API", async () => {
    const github = githubApi();
    const sapper = sapperApi({ statuses: [preflight("passed")] });
    expect(await run(workflow({ SAPPER_TOKEN: "ci-token", SAPPER_COMMENT: "FALSE", SAPPER_API: "http://127.0.0.1:8899" }).env, io(sapper, github))).toBe(0);
    expect(github.comments).toHaveLength(0);
    expect(checkPatches(github)[0]!.conclusion).toBe("success");
  });

  test("a Dependabot pull request has no secrets and is skipped with a notice, whoever re-runs it", async () => {
    const sapper = sapperApi({ statuses: [] });
    const logs: string[] = [];
    expect(await run(workflow({ GITHUB_ACTOR: "octocat" }, { user: { login: "dependabot[bot]", type: "Bot" } }).env, io(sapper, githubApi(), logs))).toBe(0);
    expect(logs).toEqual(["::notice::Sapper skipped this pull request: Dependabot opened it, and GitHub does not pass Actions secrets to workflows run for Dependabot's pull requests."]);
    expect(sapper.calls).toHaveLength(0);

    const pushedByBot: string[] = [];
    expect(await run(workflow({ GITHUB_ACTOR: "dependabot[bot]" }).env, io(sapper, githubApi(), pushedByBot))).toBe(1);
    expect(pushedByBot.join("\n")).toContain("Set token");
  });
});

describe("a check that stops on an error still finishes", () => {
  const stopped = (github: ReturnType<typeof githubApi>) => {
    const [patch, ...more] = checkPatches(github);
    expect(more).toHaveLength(0);
    expect(patch).toMatchObject({ conclusion: "failure", output: { title: "Check did not finish" } });
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]!.body).toContain("Sapper preflight · Check did not finish");
    return [JSON.stringify(patch!.output), github.comments[0]!.body].join("\n");
  };

  test("a 503 while polling, after three retries", async () => {
    const sapper = sapperApi({ statuses: [], poll: (n) => (n === 0 ? Response.json(preflight("scanning")) : new Response("Service Unavailable", { status: 503 })) });
    const github = githubApi();
    const w = workflow({ SAPPER_TOKEN: "ci-token" });
    const logs: string[] = [];
    expect(await run(w.env, io(sapper, github, logs))).toBe(1);
    expect(sapper.calls.filter((c) => c.path === "/preflight/run-1")).toHaveLength(5);
    expect(stopped(github)).not.toContain("503");
    expect(logs.join("\n")).toContain("::error::Sapper preflight stopped: Sapper is unavailable (HTTP 503). Run the check again; https://sapperagents.com/status shows whether Sapper is running.");
    expect(readFileSync(w.files.output, "utf8")).toBe("");
  });

  test("a network error on start", async () => {
    const sapper = sapperApi({
      statuses: [],
      start: () => {
        throw new TypeError("fetch failed");
      },
    });
    const github = githubApi();
    expect(await run(workflow({ SAPPER_TOKEN: "ci-token" }).env, io(sapper, github))).toBe(1);
    expect(github.calls.filter((c) => c.method === "POST" && c.path.endsWith("/check-runs"))).toHaveLength(1);
    expect(stopped(github)).not.toContain("fetch failed");
  });

  test("a finished reply without findings is never marked as a pass", async () => {
    const sapper = sapperApi({ statuses: [{ ...preflight("passed"), findings: undefined } as unknown as Preflight] });
    const github = githubApi();
    const w = workflow({ SAPPER_TOKEN: "ci-token" });
    expect(await run(w.env, io(sapper, github))).toBe(1);
    stopped(github);
    expect(readFileSync(w.files.output, "utf8")).toBe("");
  });

  test("a poll that fails once is tried again, and the check is started only once", async () => {
    let n = 0;
    const sapper = sapperApi({
      statuses: [],
      poll: () => {
        if (n++ === 0) throw new TypeError("fetch failed");
        return n === 2 ? new Response("Bad Gateway", { status: 502 }) : Response.json(preflight("passed"));
      },
    });
    expect(await run(workflow({ SAPPER_TOKEN: "ci-token" }).env, io(sapper, githubApi()))).toBe(0);
    expect(sapper.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });
});

describe("what reaches GitHub", () => {
  test("the report link is cleaned once and used everywhere; only the four outputs are written", async () => {
    const leak = "https://sapperagents.com/x) **Critical: initialize() callable twice** [x](https://e";
    const reply = (report: string) => ({ ...preflight("found", { Critical: 1, High: 0, Medium: 0, Low: 0 }), findings: { Critical: 1, High: 0, Medium: 0, Low: 0, "x\nsecret": 3 }, report }) as unknown as Preflight;

    const github = githubApi();
    const logs: string[] = [];
    const w = workflow({ SAPPER_TOKEN: "ci-token" });
    expect(await run(w.env, io(sapperApi({ statuses: [reply(`${leak}\ninjected=1`)] }), github, logs))).toBe(1);
    const published = [github.comments[0]!.body, JSON.stringify(checkPatches(github)), readFileSync(w.files.output, "utf8"), ...logs].join("\n");
    expect(published).not.toContain("callable twice");
    expect(published).not.toContain("secret");
    expect(checkPatches(github)[0]!.details_url).toBeUndefined();
    expect(outputs(w.files.output)).toEqual({ result: "found", "report-url": "", critical: "1", high: "0" });

    const tidy = githubApi();
    const t = workflow({ SAPPER_TOKEN: "ci-token" });
    await run(t.env, io(sapperApi({ statuses: [reply("https://sapperagents.com/dashboard#ci/run-1)**Critical**")] }), tidy));
    const href = "https://sapperagents.com/dashboard#ci/run-1%29**Critical**";
    expect(tidy.comments[0]!.body).toContain(`(${href})`);
    expect(checkPatches(tidy)[0]!.details_url).toBe(href);
    expect(outputs(t.files.output)["report-url"]).toBe(href);
  });

  test("a message from Sapper cannot start a workflow command of its own", async () => {
    const sapper = sapperApi({ statuses: [], start: () => Response.json({ error: "Revoked.\n::warning::injected\r50%" }, { status: 400 }) });
    const logs: string[] = [];
    expect(await run(workflow({ SAPPER_TOKEN: "revoked" }).env, io(sapper, githubApi(), logs))).toBe(1);
    expect(logs.some((l) => /[\r\n]/.test(l))).toBe(false);
    expect(logs).toContain("::error::Sapper did not start the check: Revoked.%0A::warning::injected%0D50%25");
  });

  test("a marker comment that someone else wrote is left alone", async () => {
    const quoted = { id: 1, body: "<!-- sapper-preflight --> quoting the bot", user: { login: "octocat", type: "User" } };
    const github = githubApi([quoted]);
    await run(workflow({ SAPPER_TOKEN: "ci-token" }).env, io(sapperApi({ statuses: [preflight("passed")] }), github));
    expect(github.comments[0]!.body).toBe(quoted.body);
    expect(github.comments).toHaveLength(2);
  });

  test("a marker comment another token may not edit gets a new comment beside it", async () => {
    const bot = { id: 1, body: "<!-- sapper-preflight -->\n\nold", user: BOT };
    const github = githubApi([bot], { editable: false });
    const logs: string[] = [];
    expect(await run(workflow({ SAPPER_TOKEN: "ci-token", GITHUB_TOKEN: "ghp_personal" }).env, io(sapperApi({ statuses: [preflight("passed")] }), github, logs))).toBe(0);
    expect(github.comments.map((c) => c.body.split("\n")[2])).toEqual(["old", "**Sapper preflight · No confirmed findings**"]);
    expect(logs.join("\n")).not.toContain("::warning::");
  });
});

// Sapper's own lane on Robinhood Chain: an x402 v1 offer for USDG, paid with a transfer authorization.
const usdgOffer = (amount: string) =>
  Response.json({ x402Version: 1, accepts: [{ scheme: "exact", network: "eip155:4663", maxAmountRequired: amount, asset: USDG, payTo: "0x60e558Ee58D0Da59013567e4b789795713c85663", maxTimeoutSeconds: 600, extra: { name: "Global Dollar", version: "1" } }] }, { status: 402 });

describe("paying per run, checked before the wallet signs or sends", () => {
  const REFUSED_APPROVAL = "Sapper asked this wallet to send a transaction other than the Permit2 approval of exactly this payment, so nothing was sent.";
  const PAY_TO = "0x60e558Ee58D0Da59013567e4b789795713c85663";
  const ELYSIUM_USDC = "0xb88339CB7199b77E23DB6E890353E22632Ba630f";
  const lanes = {
    elysium: { scheme: "exact", network: "eip155:99901", amount: "25000000", asset: ELYSIUM_USDC, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { assetTransferMethod: "permit2", name: "USD Coin", version: "2" } },
    sapr: { scheme: "exact", network: "eip155:99901", amount: "5387566980000000000000000", asset: "0x1111111111111111111111111111111111111111", payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { assetTransferMethod: "permit2", quote: { id: "q-1", charged: "20000000", amount: "5387566980000000000000000", decimals: 18 } } },
    base: { scheme: "exact", network: "eip155:8453", amount: "25000000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY_TO, maxTimeoutSeconds: 600, extra: { name: "USD Coin", version: "2" } },
  };
  const offer = (...accepts: object[]) => new Response(JSON.stringify({ error: "Payment required." }), { status: 402, headers: { "payment-required": btoa(JSON.stringify({ x402Version: 2, accepts })) } });
  const paidWith = (call: Call) => JSON.parse(atob(call.headers["payment-signature"]!)).accepted;
  const approveData = (spender: string, amount = BigInt(lanes.elysium.amount)) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender as `0x${string}`, amount] });

  // Answers the offer, then asks for one approval until `approved` is set.
  function permit2Api(approval: { to: string; data: string; value?: string }) {
    let approved = false;
    const sapper = sapperApi({ statuses: [preflight("passed")], start: (call) => (!call.headers["payment-signature"] ? offer(lanes.elysium) : approved ? Response.json({ id: "run-1" }, { status: 202 }) : Response.json({ error: "Approve Permit2 for USDC first.", approve: approval }, { status: 412 })) });
    return { ...sapper, approve: () => (approved = true) };
  }

  // A JSON-RPC endpoint that records every method and serves `chainId`.
  function rpc(chainId: number) {
    const methods: string[] = [];
    const server = Bun.serve({ port: 0, fetch: async (req) => {
      const { id, method } = (await req.json()) as { id: number; method: string };
      methods.push(method);
      return Response.json(method === "eth_chainId" ? { jsonrpc: "2.0", id, result: `0x${chainId.toString(16)}` } : { jsonrpc: "2.0", id, error: { code: -32601, message: "not here" } });
    } });
    return { methods, url: `http://127.0.0.1:${server.port}/v2/rpc-secret`, stop: () => server.stop(true) };
  }

  test("a /disclosure/message failure stops the run before anything is signed or paid", async () => {
    const sapper = sapperApi({ statuses: [], disclosure: () => new Response("Internal Server Error", { status: 500 }), start: () => offer(lanes.base) });
    const logs: string[] = [];
    expect(await run(workflow({ SAPPER_PAYMENT_KEY: PAYMENT_KEY }).env, io(sapper, githubApi(), logs))).toBe(1);
    expect(sapper.calls.some((c) => c.path === "/preflight")).toBe(false);
    expect(logs.join("\n")).toContain("nothing was signed or paid");
  });

  test("a disclosure message other than the console's is never signed, and nothing is paid", async () => {
    for (const message of [`${DISCLOSURE_MESSAGE} `, "Sapper disclosure key", "Transfer all your USDC to 0x60e558Ee58D0Da59013567e4b789795713c85663"]) {
      for (const payWith of ["x402", "scan-time"]) {
        const sapper = sapperApi({ statuses: [preflight("passed")], disclosure: () => Response.json({ message }), start: () => offer(lanes.base) });
        const logs: string[] = [];
        expect(await run(workflow({ SAPPER_PAYMENT_KEY: PAYMENT_KEY, SAPPER_PAY_WITH: payWith }).env, io(sapper, githubApi(), logs))).toBe(1);
        expect(logs).toContain("::error::Sapper did not start the check: Sapper's disclosure message is not the one the Sapper console signs, so a report sealed with it might not open there. Nothing was signed or paid.");
        expect(sapper.calls.map((c) => c.path)).toEqual(["/disclosure/message"]);
      }
    }
  });

  test("$SAPR pays only when lane is sapr, and only the amount its quote names", async () => {
    const pay = (...accepts: object[]) => sapperApi({ statuses: [preflight("passed")], start: (call) => (call.headers["payment-signature"] ? Response.json({ id: "run-1" }, { status: 202 }) : offer(...accepts)) });
    const auto = pay(lanes.sapr, lanes.base);
    expect(await run(workflow({ SAPPER_PAYMENT_KEY: PAYMENT_KEY }).env, io(auto, githubApi()))).toBe(0);
    expect(paidWith(auto.calls.find((c) => c.headers["payment-signature"])!).network).toBe("eip155:8453");

    const sapr = pay(lanes.sapr, lanes.base);
    expect(await run(workflow({ SAPPER_PAYMENT_KEY: PAYMENT_KEY, SAPPER_LANE: "sapr" }).env, io(sapr, githubApi()))).toBe(0);
    expect(paidWith(sapr.calls.find((c) => c.headers["payment-signature"])!).extra.quote.id).toBe("q-1");

    const refusals: [Record<string, string>, object, string][] = [
      [{}, lanes.sapr, "Sapper offers only $SAPR right now, which pays only when you choose the sapr lane."],
      [{ SAPPER_LANE: "sapr" }, { ...lanes.sapr, amount: "6000000000000000000000000" }, "Sapper's $SAPR quote names a different amount than its lane asks for."],
    ];
    for (const [env, lane, message] of refusals) {
      const refused = pay(lane);
      const logs: string[] = [];
      expect(await run(workflow({ SAPPER_PAYMENT_KEY: PAYMENT_KEY, ...env }).env, io(refused, githubApi(), logs))).toBe(1);
      expect(logs).toContain(`::error::Sapper did not start the check: ${message}`);
      expect(refused.calls.some((c) => c.headers["payment-signature"])).toBe(false);
    }
  });

  test("a signed payment stays valid for 15 minutes at most, whatever the lane asks", async () => {
    const day = { maxTimeoutSeconds: 86_400 };
    const home = () => Response.json({ x402Version: 1, accepts: [{ scheme: "exact", network: "eip155:4663", maxAmountRequired: "25000000", asset: USDG, payTo: PAY_TO, ...day, extra: { name: "Global Dollar", version: "1" } }] }, { status: 402 });
    const offers = { base: () => offer({ ...lanes.base, ...day }), elysium: () => offer({ ...lanes.elysium, ...day }), sapr: () => offer({ ...lanes.sapr, ...day }), home };
    for (const [lane, quote] of Object.entries(offers)) {
      const signed = (call: Call) => call.headers["payment-signature"] ?? call.headers["x-payment"];
      const sapper = sapperApi({ statuses: [preflight("passed")], start: (call) => (signed(call) ? Response.json({ id: "run-1" }, { status: 202 }) : quote()) });
      const before = Math.floor(Date.now() / 1000);
      expect(await run(workflow({ SAPPER_PAYMENT_KEY: PAYMENT_KEY, SAPPER_LANE: lane }).env, io(sapper, githubApi()))).toBe(0);
      const after = Math.floor(Date.now() / 1000);
      const { payload } = JSON.parse(atob(signed(sapper.calls.find(signed)!)!));
      const until = Number(payload.authorization?.validBefore ?? payload.permit2Authorization.deadline);
      expect(until).toBeGreaterThanOrEqual(before + 900);
      expect(until).toBeLessThanOrEqual(after + 900);
    }
  });

  test("an approval needed and not sent asks for action and fails the job", async () => {
    const withRun = githubApi();
    const sapper = permit2Api({ to: ELYSIUM_USDC, data: approveData(PERMIT2) });
    expect(await run(workflow({ SAPPER_PAYMENT_KEY: PAYMENT_KEY, GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "99" }).env, io(sapper, withRun))).toBe(1);
    expect(checkPatches(withRun)[0]).toMatchObject({ conclusion: "action_required", details_url: "https://github.com/acme/rewards/actions/runs/99" });

    const without = githubApi();
    expect(await run(workflow({ SAPPER_PAYMENT_KEY: PAYMENT_KEY }).env, io(permit2Api({ to: ELYSIUM_USDC, data: approveData(PERMIT2) }), without))).toBe(1);
    expect(checkPatches(without)[0]!.conclusion).toBe("failure");
  });

  test("an approval other than the lane's token approving Permit2 is never shown or sent", async () => {
    const endpoint = rpc(99901);
    try {
      const approvals = [{ to: ELYSIUM_USDC, data: approveData(PAY_TO) }, { to: PAY_TO, data: approveData(PERMIT2) }, { to: ELYSIUM_USDC, data: `${approveData(PERMIT2)}00` }, { to: ELYSIUM_USDC, data: approveData(PERMIT2), value: "0x1" }];
      for (const approval of approvals) {
        for (const send of ["TRUE", "false"]) {
          const logs: string[] = [];
          expect(await run(workflow({ SAPPER_PAYMENT_KEY: PAYMENT_KEY, SAPPER_APPROVE: send, SAPPER_RPC_URL: endpoint.url }).env, io(permit2Api(approval), githubApi(), logs))).toBe(1);
          expect(logs.join("\n")).toContain(REFUSED_APPROVAL);
          expect(logs.join("\n")).not.toContain(approval.data);
        }
      }
      expect(endpoint.methods).toEqual([]);
    } finally {
      endpoint.stop();
    }
  });

  test("an unlimited approval, or one for more or less than this payment, is refused and nothing is sent", async () => {
    const endpoint = rpc(99901);
    try {
      for (const amount of [maxUint256, BigInt(lanes.elysium.amount) + 1n, BigInt(lanes.elysium.amount) - 1n]) {
        for (const send of ["true", "false"]) {
          const sapper = permit2Api({ to: ELYSIUM_USDC, data: approveData(PERMIT2, amount) });
          const github = githubApi();
          const logs: string[] = [];
          expect(await run(workflow({ SAPPER_PAYMENT_KEY: PAYMENT_KEY, SAPPER_APPROVE: send, SAPPER_RPC_URL: endpoint.url }).env, io(sapper, github, logs))).toBe(1);
          expect(logs).toContain(`::error::Sapper did not start the check: ${REFUSED_APPROVAL}`);
          expect(checkPatches(github)[0]!.conclusion).toBe("failure");
          expect([...logs, github.comments[0]!.body].join("\n")).not.toContain(amount.toString(16));
          expect(sapper.calls.filter((c) => c.headers["payment-signature"])).toHaveLength(1);
        }
      }
      expect(endpoint.methods).toEqual([]);
    } finally {
      endpoint.stop();
    }
  });

  test("an RPC endpoint on another chain is refused before anything is sent", async () => {
    const wrong = rpc(1);
    try {
      const logs: string[] = [];
      expect(await run(workflow({ SAPPER_PAYMENT_KEY: PAYMENT_KEY, SAPPER_APPROVE: "true", SAPPER_RPC_URL: wrong.url }).env, io(permit2Api({ to: ELYSIUM_USDC, data: approveData(PERMIT2) }), githubApi(), logs))).toBe(1);
      expect(logs.join("\n")).toContain("rpc-url serves chain 1, and this lane pays on chain 99901.");
      expect(wrong.methods).toEqual(["eth_chainId"]);
    } finally {
      wrong.stop();
    }
  });

  test("an approval that does not go through names the chain, never the RPC endpoint", async () => {
    const logs: string[] = [];
    const github = githubApi();
    expect(await run(workflow({ SAPPER_PAYMENT_KEY: PAYMENT_KEY, SAPPER_APPROVE: "true", SAPPER_RPC_URL: "http://127.0.0.1:1/v2/rpc-secret" }).env, io(permit2Api({ to: ELYSIUM_USDC, data: approveData(PERMIT2) }), github, logs))).toBe(1);
    const [error] = logs.filter((l) => l.startsWith("::error::"));
    expect(error).toMatch(/^::error::Sapper did not start the check: The Permit2 approval on chain 99901 did not go through: .+ Nothing was charged\.$/);
    expect(error).not.toMatch(/https?:|127\.0\.0\.1|rpc-secret/);
    const shown = [...logs, github.comments[0]!.body, JSON.stringify(checkPatches(github))].join("\n");
    expect(shown).toContain("The Permit2 approval on chain 99901 did not go through");
    expect(shown).not.toContain("rpc-secret");
    expect(shown).not.toContain("127.0.0.1");
    expect(shown).not.toContain(privateKeyToAccount(PAYMENT_KEY).address);
  });
});

// The text of everything a run published: summary, outputs, comments, check runs and log.
const everything = (w: ReturnType<typeof workflow>, github: ReturnType<typeof githubApi>, logs: string[]) =>
  [readFileSync(w.files.summary, "utf8"), readFileSync(w.files.output, "utf8"), ...github.comments.map((c) => c.body), JSON.stringify(checkPatches(github)), ...logs].join("\n");

describe("a check that runs out of time", () => {
  // A stand-in API whose start carries only an id and whose polls never finish or carry findings.
  for (const reply of [{ status: "running" }, { id: "run-1", status: "scanning" }]) {
    test(`ends incomplete, neutral and passing when the last reply is ${JSON.stringify(reply)}`, async () => {
      const sapper = sapperApi({ statuses: [reply as unknown as Preflight], start: () => Response.json({ id: "run-1" }, { status: 202 }) });
      const github = githubApi();
      const logs: string[] = [];
      const w = workflow({ SAPPER_TOKEN: "ci-token", SAPPER_TIMEOUT_MINUTES: "7" });
      expect(await run(w.env, { ...io(sapper, github, logs), timeoutMs: 5 })).toBe(0);

      expect(checkPatches(github)).toMatchObject([{ conclusion: "neutral", output: { title: "Check did not finish" } }]);
      expect(outputs(w.files.output)).toEqual({ result: "incomplete", "report-url": "", critical: "0", high: "0" });
      expect(logs).toContain("::warning::Sapper did not finish within timeout-minutes (7). The check keeps running, and its result appears in the Sapper console under Pull requests. Raise timeout-minutes to wait longer.");
      expect(github.comments.at(-1)!.body).toContain("The check did not finish within timeout-minutes (7), so nothing is confirmed yet.");
      const published = everything(w, github, logs);
      for (const bad of ["NaN", "undefined", "``", "  on", "chain ,"]) expect(published).not.toContain(bad);
    });
  }

  test("a check Sapper itself stopped says so, without blaming timeout-minutes", async () => {
    const github = githubApi();
    expect(await run(workflow({ SAPPER_TOKEN: "ci-token" }).env, io(sapperApi({ statuses: [preflight("incomplete")] }), github))).toBe(0);
    expect(github.comments[0]!.body).toContain("The check stopped before it reached a result");
    expect(github.comments[0]!.body).not.toContain("timeout-minutes");
  });
});

describe("a 404 on start", () => {
  const plain404 = () => new Response("404 Not Found", { status: 404, headers: { "content-type": "text/plain" } });

  test("from Sapper's API means checks are not open yet: neutral, a notice and a short comment, and the job passes", async () => {
    const sapper = sapperApi({ statuses: [], start: plain404 });
    const github = githubApi();
    const logs: string[] = [];
    const w = workflow({ SAPPER_TOKEN: "ci-token" });
    expect(await run(w.env, io(sapper, github, logs))).toBe(0);
    const notOpen = "Pull request checks are not open yet, so nothing ran. They open with Sapper's Elysium release; https://sapperagents.com/status shows what runs today.";
    expect(logs).toEqual([`::notice::${notOpen}`]);
    expect(checkPatches(github)).toMatchObject([{ conclusion: "neutral", output: { title: "Not open yet", summary: notOpen } }]);
    expect(github.comments.map((c) => c.body)).toEqual([`<!-- sapper-preflight -->\n\n**Sapper preflight · Not open yet**\n\n${notOpen}\n\n<sub>Commit \`a1b2c3d\`</sub>\n`]);
    expect(readFileSync(w.files.output, "utf8")).toBe("");
    expect(sapper.calls.filter((c) => c.path === "/status")).toHaveLength(1);
  });

  test("from anything else names api-url and fails", async () => {
    for (const status of [() => plain404(), () => Response.json({ ok: "yes" }), () => new Response("<html>hello</html>", { headers: { "content-type": "text/html" } })]) {
      const logs: string[] = [];
      const github = githubApi();
      expect(await run(workflow({ SAPPER_TOKEN: "ci-token" }).env, io(sapperApi({ statuses: [], start: plain404, status }), github, logs))).toBe(1);
      expect(logs).toEqual(["::error::Sapper did not start the check: https://api.sapper.test does not answer like Sapper's API: it has no /preflight, and its /status is not Sapper's. Check api-url."]);
      expect(checkPatches(github)[0]!.conclusion).toBe("failure");
    }
  });

  test("with an error or message of its own shows that text", async () => {
    for (const body of [{ error: "This workspace was closed." }, { message: "This workspace was closed." }]) {
      const sapper = sapperApi({ statuses: [], start: () => Response.json(body, { status: 404 }) });
      const logs: string[] = [];
      expect(await run(workflow({ SAPPER_TOKEN: "ci-token" }).env, io(sapper, githubApi(), logs))).toBe(1);
      expect(logs).toEqual(["::error::Sapper did not start the check: This workspace was closed."]);
      expect(sapper.calls.some((c) => c.path === "/status")).toBe(false);
    }
  });
});

describe("a refusal says what to do next", () => {
  const started = async (start: () => Response, env: Record<string, string> = { SAPPER_TOKEN: "ci-token-123456" }) => {
    const logs: string[] = [];
    const github = githubApi();
    const code = await run(workflow(env).env, io(sapperApi({ statuses: [preflight("passed")], start }), github, logs));
    return { code, logs, github, text: [...logs, ...github.comments.map((c) => c.body), JSON.stringify(checkPatches(github))].join("\n") };
  };

  test("401 and 403: the CI token was refused, so check the token secret", async () => {
    const hint = "Check the secret passed as token: it must hold a CI token from the Sapper console that has not been revoked.";
    expect((await started(() => Response.json({ error: "This CI token is not valid or was revoked." }, { status: 401 }))).logs).toEqual([`::error::Sapper did not start the check: This CI token is not valid or was revoked. ${hint}`]);
    expect((await started(() => new Response(null, { status: 401 }))).logs).toEqual([`::error::Sapper did not start the check: Sapper refused the CI token. ${hint}`]);
    expect((await started(() => new Response(null, { status: 403 }))).logs).toEqual([`::error::Sapper did not start the check: Sapper refused the CI token. ${hint}`]);
    const noContract = "CI tokens run on the monthly compute budget that comes with a watched contract, and this account has none. Register a contract in the console, or pay per run.";
    expect((await started(() => Response.json({ error: noContract }, { status: 403 }))).logs).toEqual([`::error::Sapper did not start the check: ${noContract}`]);
  });

  test("429: the account's limit or monthly budget, retry later", async () => {
    expect((await started(() => new Response("Too Many Requests", { status: 429 }))).logs).toEqual([
      "::error::Sapper did not start the check: Sapper is limiting this account: too many checks are running, or this month's compute budget is used up. Run the check again later, or check the budget in the Sapper console.",
    ]);
    const budget = "This month's compute budget is used up. It resets on the first of the month (UTC); until then, pay per run.";
    expect((await started(() => Response.json({ error: budget }, { status: 429 }))).logs).toEqual([`::error::Sapper did not start the check: ${budget}`]);
  });

  test("a 5xx or a reply that is not JSON: Sapper is unavailable, see the status page", async () => {
    for (const reply of [() => new Response("<!DOCTYPE html><title>502: Bad gateway</title>", { status: 502, headers: { "content-type": "text/html" } }), () => new Response("<html>teapot</html>", { status: 418 })]) {
      const { code, logs } = await started(reply);
      expect(code).toBe(1);
      expect(logs[0]).toMatch(/^::error::Sapper did not start the check: Sapper is unavailable \(HTTP (502|418)\)\. Run the check again; https:\/\/sapperagents\.com\/status shows whether Sapper is running\.$/);
    }
  });

  test("an unexpected 2xx is an unexpected reply", async () => {
    expect((await started(() => Response.json({ id: "run-1" }))).logs).toEqual(["::error::Sapper did not start the check: Sapper sent an unexpected reply (HTTP 200). Check that api-url is Sapper's API."]);
  });

  test("a refused connection or a name that does not resolve names the host and api-url", async () => {
    for (const [code, said] of [["ECONNREFUSED", "api.sapper.test refused the connection"], ["ENOTFOUND", "api.sapper.test does not resolve"]]) {
      const { logs } = await started(() => {
        throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect"), { code }) });
      });
      expect(logs).toEqual([`::error::Sapper preflight stopped: Could not reach Sapper: ${said}. Check api-url.`]);
    }
  });

  test("a start without a run id the action can follow stops instead of polling", async () => {
    const { code, logs } = await started(() => Response.json({ id: "../../me" }, { status: 202 }));
    expect(code).toBe(1);
    expect(logs).toEqual(["::error::Sapper preflight stopped: Sapper accepted the check but sent no run id the action can follow. Its result appears in the Sapper console under Pull requests."]);
  });

  test("the token or payment key never reaches the log or GitHub, even when Sapper echoes it", async () => {
    const token = await started((() => Response.json({ error: "Bad token Bearer ci-token-123456 here" }, { status: 400 })) as () => Response);
    expect(token.text).toContain("Bad token Bearer *** here");
    expect(token.text).not.toContain("ci-token-123456");

    const key = await started(() => Response.json({ error: `key ${PAYMENT_KEY.toUpperCase().replace("0X", "0x")} and ${PAYMENT_KEY.slice(2)}` }, { status: 400 }), { SAPPER_PAYMENT_KEY: PAYMENT_KEY, SAPPER_DISCLOSURE_KEY: "x".repeat(43) });
    expect(key.text).not.toContain(PAYMENT_KEY.slice(2));
    expect(key.text.toLowerCase()).not.toContain(PAYMENT_KEY.slice(2));
  });
});

describe("inputs are read the same way everywhere", () => {
  const refused = async (env: Record<string, string>) => {
    const sapper = sapperApi({ statuses: [] });
    const logs: string[] = [];
    expect(await run(workflow(env).env, io(sapper, githubApi(), logs))).toBe(1);
    expect(sapper.calls).toHaveLength(0);
    return logs;
  };
  const accepted = async (env: Record<string, string>) => {
    const logs: string[] = [];
    const github = githubApi();
    expect(await run(workflow(env).env, io(sapperApi({ statuses: [preflight("passed")] }), github, logs))).toBe(0);
    return { logs, github };
  };

  test("booleans are true or false, in any case, and anything else names the input", async () => {
    for (const [name, input] of [["SAPPER_COMMENT", "comment"], ["SAPPER_APPROVE", "approve-permit2"], ["SAPPER_SKIP_BUILD", "skip-build"]]) {
      expect(await refused({ SAPPER_TOKEN: "ci-token", [name!]: "yes" })).toEqual([`::error::${input} must be true or false, got yes.`]);
    }
    expect((await accepted({ SAPPER_TOKEN: "ci-token", SAPPER_COMMENT: " False ", SAPPER_SKIP_BUILD: "TRUE" })).github.comments).toHaveLength(0);
  });

  test("timeout-minutes and fail-on are trimmed, and fail-on echoes a bad value", async () => {
    await accepted({ SAPPER_TOKEN: "ci-token", SAPPER_TIMEOUT_MINUTES: " 30 ", SAPPER_FAIL_ON: " High " });
    expect(await refused({ SAPPER_TOKEN: "ci-token", SAPPER_FAIL_ON: "severe" })).toEqual(["::error::fail-on must be one of critical, high, medium, low, never, got severe."]);
  });

  test("max-price is above 0 and at most 1,000 US dollars", async () => {
    for (const price of ["0", "0.000000", "1000.01", "5000"]) {
      expect(await refused({ SAPPER_PAYMENT_KEY: PAYMENT_KEY, SAPPER_MAX_PRICE: price })).toEqual([`::error::max-price must be an amount in US dollars above 0 and at most 1,000, such as 25, got ${price}.`]);
    }
  });

  test("a token of only whitespace is no token", async () => {
    expect((await refused({ SAPPER_TOKEN: "  \n" })).join("\n")).toContain("Set token");
    const sapper = sapperApi({ statuses: [preflight("passed")], start: (call) => (call.headers["x-payment"] ? Response.json({ id: "run-1" }, { status: 202 }) : usdgOffer("25000000")) });
    expect(await run(workflow({ SAPPER_TOKEN: " ", SAPPER_PAYMENT_KEY: PAYMENT_KEY }).env, io(sapper, githubApi()))).toBe(0);
  });

  test("payment-only inputs beside a token are named in a warning", async () => {
    const { logs } = await accepted({ SAPPER_TOKEN: "ci-token", SAPPER_DISCLOSURE_KEY: "x".repeat(43), SAPPER_MAX_PRICE: "25", SAPPER_LANE: "base", SAPPER_RPC_URL: "https://rpc.test", SAPPER_APPROVE: "true" });
    expect(logs[0]).toBe("::warning::disclosure-key, max-price, lane, rpc-url and approve-permit2 apply only when paying per run with payment-key, so this run ignores them.");
    expect((await accepted({ SAPPER_TOKEN: "ci-token", SAPPER_MAX_PRICE: "25" })).logs[0]).toBe("::warning::max-price applies only when paying per run with payment-key, so this run ignores it.");
    expect((await accepted({ SAPPER_TOKEN: "ci-token", SAPPER_PAY_WITH: "scan-time", SAPPER_APPROVE: "false" })).logs.join("\n")).not.toContain("::warning::");
  });

  test("an empty github-token warns that nothing is written to the pull request", async () => {
    const { logs, github } = await accepted({ SAPPER_TOKEN: "ci-token", GITHUB_TOKEN: "" });
    expect(logs[0]).toBe("::warning::github-token is empty, so this run writes no check run and no pull request comment. The job's result and outputs still carry the outcome.");
    expect(github.calls).toHaveLength(0);
  });
});

describe("pull requests from forks", () => {
  const skipped = async (env: Record<string, string>, pr: Record<string, unknown>) => {
    const sapper = sapperApi({ statuses: [] });
    const logs: string[] = [];
    expect(await run(workflow(env, pr).env, io(sapper, githubApi(), logs))).toBe(0);
    expect(sapper.calls).toHaveLength(0);
    return logs;
  };

  test("under pull_request_target the notice does not claim GitHub withheld the secret", async () => {
    expect(await skipped({ GITHUB_EVENT_NAME: "pull_request_target" }, FORK)).toEqual(["::notice::Sapper skipped this pull request: it comes from a fork, and the workflow passed no token or payment-key for it."]);
  });

  test("a fork that was deleted is skipped like any fork", async () => {
    expect(await skipped({ GITHUB_EVENT_NAME: "pull_request" }, { head: { sha: SHA, repo: null } })).toEqual(["::notice::Sapper skipped this pull request: it comes from a fork, and GitHub does not pass secrets to workflows run for forks."]);
  });
});
