import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

// sapper.json, next to foundry.toml. The Hardhat plugin takes the same shape from hardhat.config or its
// own sapper.json. Amounts may be written as "10 ether" or "5 gwei" anywhere a number goes.
export type Contract = { name: string; path?: string; args?: unknown[]; value?: string };
export type Config = {
  contracts: Contract[];
  setup?: { to: string; fn?: string; args?: unknown[]; value?: string }[];
  rules?: string | unknown[];
  watchTokens?: string[];
  primary?: string;
  out?: string;
  // The chain the contracts deploy onto for the check: the home chain by default, or another chain Sapper watches.
  chainId?: number;
};

// What a build tool produced for one contract: creation code, ABI and the project's own source files
// (path to text), the contract's own file first.
export type Compiled = { bytecode: string; abi: unknown[]; sources: Record<string, string> };

export class ConfigError extends Error {}

const MAX_SOURCE_CHARS = 120_000;
const UNITS: Record<string, number> = { ether: 18, gwei: 9, wei: 0 };
const DEPENDENCY = /(^|\/)(lib|dependencies|node_modules)\//;

export function toWei(text: string) {
  const m = /^(\d+)(?:\.(\d+))?\s*(ether|gwei|wei)$/.exec(text.trim());
  if (!m) return text;
  const decimals = UNITS[m[3]!]!;
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new ConfigError(`${text} has more decimals than ${m[3]} allows`);
  return (BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0")).toString();
}

const amounts = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(amounts);
  if (typeof v === "string") return toWei(v);
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, amounts(x)]));
  return v;
};

type Artifact = { abi: unknown[]; bytecode: { object: string }; metadata?: { sources?: Record<string, unknown>; settings?: { compilationTarget?: Record<string, string> } } };

function foundry(root: string, out: string, c: Contract): Compiled {
  const dir = join(root, out);
  if (!existsSync(dir)) throw new ConfigError(`No build output at ${out}/. Run forge build first.`);
  const candidates = c.path ? [join(dir, basename(c.path), `${c.name}.json`)] : readdirSync(dir).map((d) => join(dir, d, `${c.name}.json`));
  const found = candidates.filter(existsSync);
  if (found.length === 0) throw new ConfigError(`No artifact for ${c.name}${c.path ? ` in ${c.path}` : ""} under ${out}/.`);
  if (found.length > 1) throw new ConfigError(`${c.name} is defined in more than one file. Add "path" to its entry in sapper.json.`);
  const a = JSON.parse(readFileSync(found[0]!, "utf8")) as Artifact;
  if (!a.bytecode?.object || a.bytecode.object === "0x") throw new ConfigError(`${c.name} has no creation code. Abstract contracts and interfaces cannot be deployed.`);
  const sources: Record<string, string> = {};
  for (const path of Object.keys(a.metadata?.sources ?? {})) {
    const file = resolve(root, path);
    const inside = relative(resolve(root), file);
    if (DEPENDENCY.test(path) || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside) || !existsSync(file)) continue;
    sources[path] = readFileSync(file, "utf8");
  }
  return { bytecode: a.bytecode.object, abi: a.abi, sources };
}

export type Context = { repository?: string; ref?: string; sha?: string; pullRequest?: number; runUrl?: string };

// Turns a deployment description into the body POST /preflight takes. `label` names where the
// description came from in error messages; `compiled` reads one contract from the build output; `warn` hears
// when the sources were cut at the size limit.
export function preflightBody(cfg: Config, opts: { root: string; label: string; compiled: (c: Contract) => Compiled; context: Context; warn?: (message: string) => void }) {
  if (!Array.isArray(cfg.contracts) || cfg.contracts.length === 0) throw new ConfigError(`${opts.label} lists no contracts to deploy.`);
  let left = MAX_SOURCE_CHARS;
  let cut = false;
  const contracts = cfg.contracts.map((c) => {
    const built = opts.compiled(c);
    // The project's own files, without dependencies, so the Breaker reads your code.
    const source: Record<string, string> = {};
    for (const [path, text] of Object.entries(built.sources)) {
      if (DEPENDENCY.test(path)) continue;
      if (text.length > left) cut = true;
      if (left <= 0) continue;
      source[path] = text.slice(0, left);
      left -= source[path].length;
    }
    return { name: c.name, bytecode: built.bytecode, abi: built.abi, args: amounts(c.args ?? []), value: toWei(String(c.value ?? "0")), source };
  });
  if (cut) opts.warn?.(`Your sources pass ${MAX_SOURCE_CHARS.toLocaleString("en-US")} characters, so the Breaker reads only the first ${MAX_SOURCE_CHARS.toLocaleString("en-US")}. The compiled contracts are sent in full.`);
  const setup = (cfg.setup ?? []).map((s) => ({ to: s.to, ...(s.fn ? { fn: s.fn } : {}), args: amounts(s.args ?? []), value: toWei(String(s.value ?? "0")) }));
  let rawRules: unknown = cfg.rules ?? [];
  if (typeof rawRules === "string") {
    const file = join(opts.root, rawRules);
    if (!existsSync(file)) throw new ConfigError(`${opts.label} points to a rules file at ${rawRules}, and there is none.`);
    rawRules = JSON.parse(readFileSync(file, "utf8"));
  }
  if (!Array.isArray(rawRules)) throw new ConfigError("Rules must be a JSON array, in the same format as contract registrations.");
  const rules = rawRules.map((r: { rhs?: { const?: unknown }; lhs?: { const?: unknown } }) => ({
    ...r,
    ...(r.lhs && "const" in r.lhs ? { lhs: { const: toWei(String(r.lhs.const)) } } : {}),
    ...(r.rhs && "const" in r.rhs ? { rhs: { const: toWei(String(r.rhs.const)) } } : {}),
  }));
  if (cfg.chainId !== undefined && (!Number.isInteger(cfg.chainId) || cfg.chainId <= 0)) throw new ConfigError(`${opts.label}: chainId must be a chain id such as 99901.`);
  return { contracts, setup, rules, watchTokens: cfg.watchTokens ?? [], ...(cfg.primary ? { primary: cfg.primary } : {}), ...(cfg.chainId ? { chainId: cfg.chainId } : {}), context: opts.context };
}

export function request(root: string, file: string, context: Context, warn?: (message: string) => void) {
  const path = join(root, file);
  if (!existsSync(path)) throw new ConfigError(`No ${file} in ${root}. See the example in the action's README.`);
  const cfg = JSON.parse(readFileSync(path, "utf8")) as Config;
  const out = cfg.out ?? "out";
  return preflightBody(cfg, { root, label: file, compiled: (c) => foundry(root, out, c), context, warn });
}
