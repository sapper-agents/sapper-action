// Everything a pull request shows. Public repositories are the default assumption, so the input is the
// public preflight summary only: outcome, severity counts and the console link. Nothing else is read.

export const MARKER = "<!-- sapper-preflight -->";

export const SEVERITIES = ["Critical", "High", "Medium", "Low"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const FAIL_ON = ["critical", "high", "medium", "low", "never"] as const;
export type FailOn = (typeof FAIL_ON)[number];

export type Preflight = {
  id: string;
  status: "queued" | "scanning" | "confirming" | "passed" | "found" | "incomplete" | "advisory";
  chainId?: number;
  // The chain's name as the API gives it.
  chain?: string;
  forkBlock: number | null;
  contracts: string[];
  rules: number;
  findings: Record<Severity, number>;
  report: string;
  // Why an advisory could not be confirmed, when Sapper says. "hypercore": the path calls HyperCore.
  reason?: "hypercore";
};

// What the pull request already knows from its own sapper.json, for a reply that leaves it out.
export type Declared = { contracts: string[]; rules: number };

export type Verdict = { conclusion: "success" | "failure" | "neutral"; failed: boolean; title: string };

export const FINISHED: Preflight["status"][] = ["passed", "found", "incomplete", "advisory"];

// The report link, cleaned once for every place it appears: an https URL (http only on this machine), with no
// whitespace or control characters, at most 2,048 characters. Parentheses are encoded so it cannot close the
// Markdown link it sits in.
export function safeUrl(value: unknown) {
  const text = typeof value === "string" ? value : "";
  if (text.length > 2048 || /[\s\p{Cc}]/u.test(text)) return "";
  const url = URL.parse(text);
  const local = url?.hostname === "localhost" || url?.hostname === "127.0.0.1";
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && local))) return "";
  const href = url.href.replace(/\(/g, "%28").replace(/\)/g, "%29");
  return href.length <= 2048 ? href : "";
}

const count = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);

// Copies the fields a pull request may show, so a richer response can never leak through. A field the reply
// leaves out or garbles is dropped, or taken from what the pull request declared.
export function publicOnly(p: Preflight, declared?: Declared): Preflight {
  const n = (s: Severity) => Math.max(0, Math.floor(Number(p.findings?.[s] ?? 0)) || 0);
  const contracts = (Array.isArray(p.contracts) ? p.contracts : []).map(String).filter((c) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(c));
  const chainId = count(p.chainId);
  return {
    id: String(p.id ?? ""),
    status: p.status,
    ...(chainId ? { chainId } : {}),
    ...(typeof p.chain === "string" && /^[A-Za-z0-9 .()-]{1,40}$/.test(p.chain) ? { chain: p.chain } : {}),
    forkBlock: count(p.forkBlock),
    contracts: contracts.length ? contracts : (declared?.contracts ?? []),
    rules: count(p.rules) ?? declared?.rules ?? 0,
    findings: { Critical: n("Critical"), High: n("High"), Medium: n("Medium"), Low: n("Low") },
    report: safeUrl(p.report),
    ...(p.reason === "hypercore" ? { reason: p.reason } : {}),
  };
}

const total = (p: Preflight) => SEVERITIES.reduce((sum, s) => sum + p.findings[s], 0);

export function blocking(p: Preflight, failOn: FailOn) {
  if (failOn === "never") return 0;
  const upTo = SEVERITIES.indexOf((failOn[0]!.toUpperCase() + failOn.slice(1)) as Severity);
  return SEVERITIES.slice(0, upTo + 1).reduce((sum, s) => sum + p.findings[s], 0);
}

export function verdict(raw: Preflight, failOn: FailOn): Verdict {
  const p = publicOnly(raw);
  const n = total(p);
  if (p.status === "found") {
    const failed = blocking(p, failOn) > 0;
    return { conclusion: failed ? "failure" : "neutral", failed, title: `${n} confirmed ${n === 1 ? "finding" : "findings"}` };
  }
  if (p.status === "passed") return { conclusion: "success", failed: false, title: "No confirmed findings" };
  if (p.status === "incomplete") return { conclusion: "neutral", failed: false, title: "Check did not finish" };
  if (p.status === "advisory") return { conclusion: "neutral", failed: false, title: "Advisory, nothing confirmed" };
  return { conclusion: "neutral", failed: false, title: "Checking" };
}

const list = (names: string[]) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
const code = (names: string[]) => (names.length ? list(names.map((n) => `\`${n}\``)) : "your contracts");
export const chainOf = (p: Preflight) => p.chain ?? (p.chainId ? `chain ${p.chainId}` : "");
export const where = (p: Preflight) => `a private fork${chainOf(p) ? ` of ${chainOf(p)}` : ""}${p.forkBlock !== null ? ` at block ${p.forkBlock.toLocaleString("en-US")}` : ""}`;
const rulesText = (n: number) => (n === 0 ? "with no declared rules, so only value moved to an outside account counts" : `against your ${n === 1 ? "rule" : `${n} rules`}`);

// `waited` is set when the action stopped waiting at timeout-minutes, rather than Sapper stopping the check.
function body(p: Preflight, failOn: FailOn, waited?: number) {
  const them = p.contracts.length === 1 ? "it" : "them";
  const link = p.report ? `[Open the run in the Sapper console](${p.report})` : "";
  switch (p.status) {
    case "found": {
      const table = ["| Critical | High | Medium | Low |", "| :-: | :-: | :-: | :-: |", `| ${SEVERITIES.map((s) => p.findings[s]).join(" | ")} |`].join("\n");
      const gate = blocking(p, failOn) > 0 ? `This check fails on ${failOn === "critical" ? "Critical" : `${failOn[0]!.toUpperCase()}${failOn.slice(1)} or higher`}.` : "";
      return [
        `Sapper deployed ${code(p.contracts)} on ${where(p)} and attacked ${them} ${rulesText(p.rules)}. A staked Checker replayed each finding from scratch on a fresh fork.`,
        table,
        [`The report is sealed to your disclosure key.`, link ? `${link} to read it.` : "", gate].filter(Boolean).join(" "),
      ];
    }
    case "passed":
      return [
        `Sapper deployed ${code(p.contracts)} on ${where(p)} and attacked ${them} ${rulesText(p.rules)}. No attack broke a rule or moved value to an outside account.`,
        `A pass covers these contracts and rules on this fork; it does not replace an audit.${link ? ` ${link}.` : ""}`,
      ];
    case "advisory":
      return [
        `Sapper deployed ${code(p.contracts)} on ${where(p)} and attacked ${them} ${rulesText(p.rules)}. ${p.reason === "hypercore" ? "The attack path it found calls HyperCore, which a fork cannot copy" : "It found an attack path that a fork cannot replay"}, so nothing was confirmed.`,
        `The advisory is sealed to your disclosure key.${link ? ` ${link} to read it.` : ""}`,
      ];
    case "incomplete":
      if (waited) return [`The check did not finish within timeout-minutes (${waited}), so nothing is confirmed yet. It keeps running, and its result appears in the Sapper console.${link ? ` ${link}.` : ""}`];
      return [`The check stopped before it reached a result, so nothing is confirmed either way. Run it again, or check your compute budget in the console.${link ? ` ${link}.` : ""}`];
    default:
      return [`Sapper is deploying ${code(p.contracts)} on ${where(p)} and attacking ${them} ${rulesText(p.rules)}. This comment updates when the check finishes.`];
  }
}

const commit = (sha?: string) => (sha ? `Commit \`${sha.slice(0, 7)}\`` : "");
const footer = (sha: string | undefined, where: "comment" | "summary") => `<sub>${[commit(sha), `This ${where} shows counts only. The details stay in your sealed report.`].filter(Boolean).join(" · ")}</sub>`;

type Render = { failOn: FailOn; sha?: string; declared?: Declared; waited?: number };

export function comment(raw: Preflight, opts: Render) {
  const p = publicOnly(raw, opts.declared);
  const v = verdict(p, opts.failOn);
  return [MARKER, `**Sapper preflight · ${v.title}**`, ...body(p, opts.failOn, opts.waited), footer(opts.sha, "comment")].join("\n\n") + "\n";
}

export function summary(raw: Preflight, opts: Render) {
  const p = publicOnly(raw, opts.declared);
  const v = verdict(p, opts.failOn);
  return [`## Sapper preflight · ${v.title}`, ...body(p, opts.failOn, opts.waited), footer(opts.sha, "summary")].join("\n\n") + "\n";
}

// For requests Sapper refused (a bad config, a revoked token), and for checks that stopped on an error. The
// message comes from Sapper's API or from this action and describes the request, never a finding.
export function refusal(message: string, sha?: string, title = "Not started") {
  const clean = message.replace(/[<>]/g, "").slice(0, 500);
  return [MARKER, `**Sapper preflight · ${title}**`, clean, ...(sha ? [`<sub>${commit(sha)}</sub>`] : [])].join("\n\n") + "\n";
}
