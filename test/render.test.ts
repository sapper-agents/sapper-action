import { describe, expect, test } from "bun:test";
import { comment, MARKER, publicOnly, refusal, safeUrl, summary, verdict, type Preflight } from "../src/render";

const TITLE = "Anyone can take over the vault";
const SUMMARY = "initialize can be called a second time by any account";

// A response carrying more than the public summary. None of the extra fields may reach GitHub.
const leaky = {
  id: "0b7c4e1e-1f7a-4d43-9a43-2d6f1d3c9a10",
  status: "found",
  chainId: 4663,
  chain: "Robinhood Chain",
  forkBlock: 118_000_000,
  contracts: ["RewardsVault"],
  rules: 2,
  findings: { Critical: 1, High: 0, Medium: 0, Low: 0 },
  report: "https://sapperagents.com/dashboard#ci/0b7c4e1e-1f7a-4d43-9a43-2d6f1d3c9a10",
  title: TITLE,
  summary: SUMMARY,
  bundle: { calls: [{ data: "0xc4d66de8" }] },
  reproduction: "vm.startPrank",
} as unknown as Preflight;

describe("the pull request comment", () => {
  test("never carries finding detail, even when the response has it", () => {
    for (const text of [comment(leaky, { failOn: "high" }), summary(leaky, { failOn: "high" })]) {
      for (const s of [TITLE, SUMMARY, "c4d66de8", "vm.startPrank"]) expect(text).not.toContain(s);
      expect(text).toContain("118,000,000");
      expect(text).toContain("Robinhood Chain");
      expect(text).toContain("| 1 | 0 | 0 | 0 |");
    }
  });

  test("names the severity gate only when it fails the job", () => {
    expect(comment(leaky, { failOn: "high" })).toContain("This check fails on High or higher.");
    expect(comment(leaky, { failOn: "critical" })).toContain("This check fails on Critical.");
    expect(comment({ ...leaky, findings: { Critical: 0, High: 0, Medium: 1, Low: 0 } }, { failOn: "high" })).not.toContain("This check fails");
  });

  test("starts with the marker the action finds its own comment by, and names the commit", () => {
    const text = comment(leaky, { failOn: "high", sha: "a1b2c3d4e5f6" });
    expect(text.startsWith(MARKER)).toBe(true);
    expect(text).toContain("Commit `a1b2c3d`");
  });

  test("a refusal keeps the API's message and nothing that renders as HTML", () => {
    const text = refusal("<b>This CI token was revoked.</b>", "a1b2c3d4e5f6");
    expect(text.startsWith(MARKER)).toBe(true);
    expect(text).toContain("This CI token was revoked.");
    expect(text).not.toContain("<b>");
  });
});

describe("verdicts", () => {
  test("a confirmed finding at the gate fails the job, one below it does not", () => {
    expect(verdict(leaky, "high")).toEqual({ conclusion: "failure", failed: true, title: "1 confirmed finding" });
    const medium = { ...leaky, findings: { Critical: 0, High: 0, Medium: 2, Low: 0 } };
    expect(verdict(medium, "high")).toEqual({ conclusion: "neutral", failed: false, title: "2 confirmed findings" });
    expect(verdict(medium, "medium").failed).toBe(true);
    expect(verdict(leaky, "never").failed).toBe(false);
  });

  test("a pass succeeds; an unfinished or advisory run never fails the job", () => {
    expect(verdict({ ...leaky, status: "passed", findings: { Critical: 0, High: 0, Medium: 0, Low: 0 } }, "low").conclusion).toBe("success");
    for (const status of ["incomplete", "advisory", "scanning"] as const) expect(verdict({ ...leaky, status }, "low")).toMatchObject({ conclusion: "neutral", failed: false });
  });

  test("only the public summary survives, and only links and names that are safe to render", () => {
    const p = publicOnly({ ...leaky, report: "javascript:alert(1)", contracts: ["RewardsVault", "<img src=x>"], chain: "<script>" });
    expect(p.report).toBe("");
    expect(p.contracts).toEqual(["RewardsVault"]);
    expect(p.chain).toBeUndefined();
    expect(Object.keys(p).sort()).toEqual(["chainId", "contracts", "findings", "forkBlock", "id", "report", "rules", "status"]);
  });
});

describe("the report link", () => {
  test("is an https URL with nothing that renders or runs, or it is dropped", () => {
    expect(safeUrl("https://sapperagents.com/dashboard#ci/run-1")).toBe("https://sapperagents.com/dashboard#ci/run-1");
    expect(safeUrl("http://localhost:5200/dashboard")).toBe("http://localhost:5200/dashboard");
    expect(safeUrl("https://sapperagents.com/x)**Critical**")).toBe("https://sapperagents.com/x%29**Critical**");
    for (const bad of ["http://sapperagents.com/", "http://localhost.evil.test/", "javascript:alert(1)", "https://sapperagents.com/a b", "https://sapperagents.com/\u0007", `https://sapperagents.com/${"a".repeat(2048)}`, "", undefined, 7]) expect(safeUrl(bad)).toBe("");
  });

  test("a confirmed finding names the staked Checker that replayed it", () => {
    expect(comment(leaky, { failOn: "high" })).toContain("A staked Checker replayed each finding from scratch on a fresh fork.");
  });
});
