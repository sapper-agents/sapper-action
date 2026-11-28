import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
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

// Sapper's API as the action sees it: POST /preflight, then the run's status until it finishes.
function sapperApi(opts: { statuses: Preflight[]; start?: (call: Call) => Response }) {
  const calls: Call[] = [];
  let polls = 0;
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const call: Call = { method: init?.method ?? "GET", path: u.pathname + u.search, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    if (u.pathname === "/chains") return Response.json({ chains: [{ id: 4663, name: "Robinhood Chain" }] });
    if (u.pathname === "/disclosure/message") return Response.json({ message: "Open my Sapper reports" });
    if (u.pathname === "/preflight" && call.method === "POST") return opts.start ? opts.start(call) : Response.json({ id: "run-1", chain: "Robinhood Chain" }, { status: 202 });
    if (u.pathname === "/preflight/run-1") return Response.json(opts.statuses[Math.min(polls++, opts.statuses.length - 1)]);
    return Response.json({ error: "not found" }, { status: 404 });
  }) as typeof fetch;
  return { calls, fetcher };
}

// GitHub's REST API for one pull request: check runs and issue comments.
function githubApi() {
  const calls: Call[] = [];
  const comments: { id: number; body: string }[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path: u.pathname, headers: {}, body });
    if (u.pathname.endsWith("/check-runs") && method === "POST") return Response.json({ id: 7 }, { status: 201 });
    if (u.pathname.includes("/check-runs/")) return Response.json({ id: 7 });
    if (u.pathname.endsWith("/issues/42/comments") && method === "GET") return Response.json(comments);
    if (u.pathname.endsWith("/issues/42/comments")) {
      comments.push({ id: comments.length + 1, body: body.body });
      return Response.json(comments.at(-1), { status: 201 });
    }
    const edit = /\/issues\/comments\/(\d+)$/.exec(u.pathname);
    if (edit) {
      comments.find((c) => c.id === Number(edit[1]))!.body = body.body;
      return Response.json({ id: Number(edit[1]) });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { calls, comments, fetcher };
}

function workflow(env: Record<string, string> = {}, fork = false) {
  const dir = mkdtempSync(join(tmpdir(), "sapper-action-"));
  const event = join(dir, "event.json");
  const head = fork ? "someone/rewards" : "acme/rewards";
  writeFileSync(event, JSON.stringify({ pull_request: { number: 42, head: { sha: SHA, repo: { full_name: head } }, base: { repo: { full_name: "acme/rewards" } } } }));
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
    expect(output).toContain("result=found");
    expect(output).toContain("critical=1");
    expect(output).toContain("report-url=https://sapperagents.com/dashboard#ci/run-1");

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
    expect(await run(workflow({}, true).env, { log: (l) => logs.push(l), sapperFetch: sapper.fetcher, githubFetch: githubApi().fetcher })).toBe(0);
    expect(logs.join("\n")).toContain("::notice::Sapper skipped this pull request");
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
    expect(typeof paid[0]!.body!.disclosureKey).toBe("string");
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
