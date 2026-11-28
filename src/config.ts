import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseAbiItem, toFunctionSignature, type AbiFunction, type AbiParameter } from "viem";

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
const AMOUNT = /^(\d+)(?:\.(\d+))?\s*(ether|gwei|wei)$/;
const AMOUNT_HINT = 'Write a whole number of wei, or a number with ether, gwei or wei, such as "5 ether".';
const DEPENDENCY = /(^|\/)(lib|dependencies|node_modules)\//;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const OPS = ["==", "!=", ">=", "<=", ">", "<"];
const SEVERITIES = ["Critical", "High", "Medium", "Low"];

export function toWei(text: string) {
  const m = AMOUNT.exec(text.trim());
  if (!m) return text;
  const decimals = UNITS[m[3]!]!;
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new ConfigError(`${text} has more decimals than ${m[3]} allows.`);
  return (BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0")).toString();
}

const amounts = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(amounts);
  if (typeof v === "string") return toWei(v);
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, amounts(x)]));
  return v;
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const and = (items: string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
const shown = (v: unknown) => (typeof v === "bigint" ? `${v}` : (JSON.stringify(v) ?? String(v)));
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

// The path stays inside root once resolved, as the sources read from build metadata must.
const within = (root: string, path: string) => {
  const inside = relative(resolve(root), resolve(root, path));
  return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
};

// Parse errors name the file and, when the engine reports it, the line and column. The engine's own message is
// never repeated, because it can quote the file's text.
function readJson(file: string, label: string): unknown {
  const text = readFileSync(file, "utf8");
  try {
    return JSON.parse(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    const at = /\(line (\d+) column (\d+)\)/.exec(message);
    if (at) throw new ConfigError(`${label} is not valid JSON: the error is at line ${at[1]}, column ${at[2]}.`);
    if (/end of JSON input|Unexpected EOF/.test(message)) throw new ConfigError(`${label} is not valid JSON: it ends before the JSON is complete.`);
    throw new ConfigError(`${label} is not valid JSON.`);
  }
}

// A wei amount: a whole number, or a number with a unit.
const isWei = (v: unknown) =>
  typeof v === "bigint" ? v >= 0n : typeof v === "number" ? Number.isInteger(v) && v >= 0 : typeof v === "string" && (/^\d+$/.test(v.trim()) || AMOUNT.test(v.trim()));

// What an integer parameter takes: an amount, a negative or hex integer, or a $reference.
const isInteger = (v: unknown) => isWei(v) || (typeof v === "number" && Number.isInteger(v)) || (typeof v === "string" && /^(-\d+|0x[0-9a-fA-F]+|\$\w+)$/.test(v.trim()));

function known(v: unknown, at: string, whose: string, fields: string[], out: string[]): v is Record<string, unknown> {
  if (!isObject(v)) {
    out.push(`${at} must be an object.`);
    return false;
  }
  for (const key of Object.keys(v)) if (!fields.includes(key)) out.push(`unknown field ${at ? `${at}.` : ""}${key}. ${whose} fields are ${and(fields)}.`);
  return true;
}

function wei(v: unknown, at: string, out: string[]) {
  if (v !== undefined && !isWei(v)) out.push(`${at} is ${shown(v)}, which is not an amount. ${AMOUNT_HINT}`);
}

// An address, or a $reference to the deployer or a contract the check deploys.
function target(v: unknown, at: string, names: string[], out: string[]) {
  if (typeof v !== "string") return out.push(`${at} must be an address, $deployer or $<ContractName>.`);
  if (v.startsWith("$") && v !== "$deployer" && !names.includes(v.slice(1))) out.push(`${at} is ${v}, which is not $deployer or a contract in contracts (${and(names)}).`);
  else if (!v.startsWith("$") && !ADDRESS.test(v)) out.push(`${at} must be an address, $deployer or $<ContractName>.`);
}

// Everything sapper.json can get wrong before the build is read: field names, types, amounts, references and the
// primary contract. Rules are checked on their own, since they may live in another file.
function checkConfig(cfg: unknown, out: string[]): cfg is Config {
  if (!isObject(cfg)) {
    out.push("the file must be a JSON object.");
    return false;
  }
  known(cfg, "", "Its", ["contracts", "setup", "rules", "watchTokens", "primary", "out", "chainId"], out);
  if (!Array.isArray(cfg.contracts) || cfg.contracts.length === 0) {
    out.push("contracts must list at least one contract to deploy.");
    return false;
  }
  cfg.contracts.forEach((c, i) => {
    const at = `contracts[${i}]`;
    if (!known(c, at, "A contract's", ["name", "path", "args", "value"], out)) return;
    if (typeof c.name !== "string" || !IDENTIFIER.test(c.name)) out.push(`${at}.name must be a contract name, such as RewardsVault.`);
    if (c.path !== undefined && typeof c.path !== "string") out.push(`${at}.path must be a source path, such as src/RewardsVault.sol.`);
    if (c.args !== undefined && !Array.isArray(c.args)) out.push(`${at}.args must be an array.`);
    wei(c.value, `${at}.value`, out);
  });
  const names = cfg.contracts.filter(isObject).map((c) => String(c.name));
  if (cfg.setup !== undefined && !Array.isArray(cfg.setup)) out.push("setup must be an array of calls.");
  else
    (cfg.setup ?? []).forEach((s: unknown, i: number) => {
      const at = `setup[${i}]`;
      if (!known(s, at, "A setup call's", ["to", "fn", "args", "value"], out)) return;
      target(s.to, `${at}.to`, names, out);
      if (s.fn !== undefined && typeof s.fn !== "string") out.push(`${at}.fn must be a function signature, such as "initialize(address)".`);
      if (s.args !== undefined && !Array.isArray(s.args)) out.push(`${at}.args must be an array.`);
      wei(s.value, `${at}.value`, out);
    });
  if (cfg.rules !== undefined && typeof cfg.rules !== "string" && !Array.isArray(cfg.rules)) out.push("rules must be the path of a rules file, or an array of rules.");
  if (cfg.watchTokens !== undefined && !(Array.isArray(cfg.watchTokens) && cfg.watchTokens.every((t) => typeof t === "string"))) out.push("watchTokens must be an array of addresses.");
  if (cfg.primary !== undefined && !names.includes(cfg.primary as string)) out.push(`primary is ${shown(cfg.primary)}, which is not one of the contracts listed (${and(names)}).`);
  if (cfg.out !== undefined && typeof cfg.out !== "string") out.push("out must be the path of Foundry's build directory.");
  if (cfg.chainId !== undefined && !(Number.isInteger(cfg.chainId) && (cfg.chainId as number) > 0)) out.push("chainId must be a chain id such as 99901.");
  return out.length === 0;
}

function operand(v: unknown, at: string, names: string[], out: string[]) {
  if (!isObject(v) || ("call" in v) === ("const" in v)) return out.push(`${at} must be { "call": { "target", "fn" } } or { "const": value }.`);
  if (!known(v, at, "An operand's", ["call", "const"], out)) return;
  if ("const" in v) {
    const c = v.const;
    const ok = (typeof c === "number" && Number.isInteger(c)) || (typeof c === "string" && (/^-?\d+$/.test(c.trim()) || AMOUNT.test(c.trim()) || c.startsWith("$")));
    if (!ok) out.push(`${at}.const is ${shown(c)}. ${AMOUNT_HINT} A constant may also be $deployer or $<ContractName>.`);
    else if (typeof c === "string" && c.startsWith("$")) target(c, `${at}.const`, names, out);
    return;
  }
  if (!known(v.call, `${at}.call`, "A call's", ["target", "fn", "args"], out)) return;
  target(v.call.target, `${at}.call.target`, names, out);
  if (typeof v.call.fn !== "string") out.push(`${at}.call.fn must be a view function signature, such as "owner() view returns (address)".`);
  if (v.call.args !== undefined && !Array.isArray(v.call.args)) out.push(`${at}.call.args must be an array.`);
}

function checkRules(rules: unknown, base: string, names: string[], out: string[]): rules is Record<string, unknown>[] {
  if (!Array.isArray(rules)) {
    out.push(`${base || "the file"} must be a JSON array of rules, in the same format as registering a contract in the console.`);
    return false;
  }
  rules.forEach((r, i) => {
    const at = `${base}[${i}]`;
    if (!known(r, at, "A rule's", ["id", "description", "lhs", "op", "rhs", "severity"], out)) return;
    if (!OPS.includes(r.op as string)) out.push(`${at}.op is ${shown(r.op)}. Use one of ${OPS.join(" ")}.`);
    if (r.severity !== undefined && !SEVERITIES.includes(r.severity as string)) out.push(`${at}.severity is ${shown(r.severity)}. Use Critical, High, Medium or Low.`);
    operand(r.lhs, `${at}.lhs`, names, out);
    operand(r.rhs, `${at}.rhs`, names, out);
  });
  return out.length === 0;
}

// Integer parameters, inside arrays and tuples too, take amounts. Anything else is left to Sapper's encoder.
function integers(p: AbiParameter, v: unknown, at: string, out: string[]) {
  if (p.type.endsWith("]")) {
    if (Array.isArray(v)) v.forEach((x, i) => integers({ ...p, type: p.type.slice(0, p.type.lastIndexOf("[")) }, x, `${at}[${i}]`, out));
  } else if (p.type === "tuple") {
    if (Array.isArray(v)) ((p as { components?: readonly AbiParameter[] }).components ?? []).forEach((c, i) => integers(c, v[i], `${at}[${i}]`, out));
  } else if (/^u?int\d*$/.test(p.type) && !isInteger(v)) {
    out.push(`${at} is ${shown(v)}, and ${p.type} takes a number. ${AMOUNT_HINT}`);
  }
}

function args(inputs: readonly AbiParameter[], given: unknown[], at: string, what: string, out: string[]) {
  if (given.length !== inputs.length) return out.push(`${at}: ${what} takes ${count(inputs.length, "argument")}, and ${given.length} ${given.length === 1 ? "is" : "are"} given.`);
  inputs.forEach((p, i) => integers(p, given[i], `${at}[${i}]`, out));
}

const functions = (abi: unknown[]) => abi.filter((x): x is AbiFunction => isObject(x) && x.type === "function");

// A call's signature must parse, take as many arguments as it is given, and exist on the contract it targets
// when that contract is one the check deploys.
function call(abis: Map<string, unknown[]>, to: string, fn: string, given: unknown[], at: string, out: string[]) {
  let item: AbiFunction;
  try {
    item = parseAbiItem(`function ${fn.replace(/^function\s+/, "")}`) as AbiFunction;
  } catch {
    return out.push(`${at}.fn is ${shown(fn)}, which is not a function signature such as "initialize(address)".`);
  }
  const sig = toFunctionSignature(item);
  const abi = to.startsWith("$") ? abis.get(to.slice(1)) : undefined;
  if (abi && !functions(abi).some((f) => toFunctionSignature(f) === sig)) {
    const same = functions(abi).filter((f) => f.name === item.name).map((f) => toFunctionSignature(f));
    return out.push(`${at}.fn: ${to.slice(1)} has no function ${sig}${same.length ? `. It has ${and(same)}` : ""}.`);
  }
  args(item.inputs, given, `${at}.args`, sig, out);
}

function fail(...lists: [string, string[]][]) {
  const lines = lists.flatMap(([label, problems]) => problems.map((p) => `${label}: ${p}`));
  if (lines.length) throw new ConfigError(lines.join("\n"));
}

type Operand = { call: { target: string; fn: string; args?: unknown[] } } | { const: string | number };
type Artifact = { abi: unknown[]; bytecode: { object: string }; metadata?: { sources?: Record<string, unknown>; settings?: { compilationTarget?: Record<string, string> } } };

// Foundry writes out/<File>.sol/<Contract>.json, adding the file's directories when two files share a name. The
// compilation target in each artifact names the full source path, so `path` is matched against that.
function foundry(root: string, out: string, c: Contract): Compiled {
  const dir = join(root, out);
  if (!existsSync(dir)) throw new ConfigError(`No build output at ${out}/. Run forge build first.`);
  const found = (readdirSync(dir, { recursive: true }) as string[])
    .filter((f) => basename(f) === `${c.name}.json` && !f.startsWith(`build-info${sep}`))
    .map((f) => {
      const a = readJson(join(dir, f), join(out, f)) as Artifact;
      return { a, source: Object.keys(a.metadata?.settings?.compilationTarget ?? {})[0] ?? relative(dir, join(dir, f, "..")) };
    });
  const want = c.path?.replace(/^\.\//, "");
  const matches = want ? found.filter((f) => f.source === want) : found;
  const where = and(found.map((f) => f.source));
  if (found.length === 0) throw new ConfigError(`No artifact for ${c.name} under ${out}/.`);
  if (matches.length === 0) throw new ConfigError(`No artifact for ${c.name} in ${c.path} under ${out}/. ${c.name} is defined in ${where}; set "path" to one of those.`);
  if (matches.length > 1) throw new ConfigError(`${c.name} is defined in more than one file (${where}). Add "path" to its entry in sapper.json.`);
  const { a } = matches[0]!;
  if (!a.bytecode?.object || a.bytecode.object === "0x") throw new ConfigError(`${c.name} has no creation code. Abstract contracts and interfaces cannot be deployed.`);
  const sources: Record<string, string> = {};
  for (const path of Object.keys(a.metadata?.sources ?? {})) {
    if (DEPENDENCY.test(path) || !within(root, path) || !existsSync(resolve(root, path))) continue;
    sources[path] = readFileSync(resolve(root, path), "utf8");
  }
  return { bytecode: a.bytecode.object, abi: a.abi, sources };
}

export type Context = { repository?: string; ref?: string; sha?: string; pullRequest?: number; runUrl?: string };

// Turns a deployment description into the body POST /preflight takes, after checking it against the build, so a
// mistake is reported here before anything is sent. `label` names where the description came from in error
// messages; `compiled` reads one contract from the build output; `warn` hears when the sources were cut at the size
// limit.
export function preflightBody(cfg: Config, opts: { root: string; label: string; compiled: (c: Contract) => Compiled; context: Context; warn?: (message: string) => void }) {
  const problems: string[] = [];
  if (!checkConfig(cfg, problems)) fail([opts.label, problems]);
  const names = cfg.contracts.map((c) => c.name);

  let rawRules: unknown = cfg.rules ?? [];
  let rulesLabel = opts.label;
  let base = "rules";
  if (typeof rawRules === "string") {
    if (!within(opts.root, rawRules)) throw new ConfigError(`${opts.label}: rules points to ${rawRules}, outside the project. Keep the rules file inside it.`);
    const file = resolve(opts.root, rawRules);
    if (!existsSync(file)) throw new ConfigError(`${opts.label} points to a rules file at ${rawRules}, which does not exist.`);
    [rulesLabel, base] = [rawRules, ""];
    rawRules = readJson(file, rawRules);
  }
  const ruleProblems: string[] = [];
  if (!checkRules(rawRules, base, names, ruleProblems)) fail([rulesLabel, ruleProblems]);
  const rules = rawRules as { lhs: Operand; rhs: Operand }[];

  const built = cfg.contracts.map((c) => opts.compiled(c));
  const abis = new Map(cfg.contracts.map((c, i) => [c.name, built[i]!.abi]));
  cfg.contracts.forEach((c, i) => {
    const ctor = built[i]!.abi.find((x) => isObject(x) && x.type === "constructor") as { inputs?: AbiParameter[] } | undefined;
    args(ctor?.inputs ?? [], c.args ?? [], `contracts[${i}].args`, `${c.name}'s constructor`, problems);
  });
  (cfg.setup ?? []).forEach((s, i) => s.fn && call(abis, s.to, s.fn, s.args ?? [], `setup[${i}]`, problems));
  rules.forEach((r, i) => {
    for (const side of ["lhs", "rhs"] as const) {
      const o = r[side];
      if ("call" in o) call(abis, o.call.target, o.call.fn, o.call.args ?? [], `${base}[${i}].${side}.call`, ruleProblems);
    }
  });
  fail([opts.label, problems], [rulesLabel, ruleProblems]);

  let left = MAX_SOURCE_CHARS;
  let cut = false;
  const contracts = cfg.contracts.map((c, i) => {
    const b = built[i]!;
    // The project's own files, without dependencies, so the Breaker reads your code.
    const source: Record<string, string> = {};
    for (const [path, text] of Object.entries(b.sources)) {
      if (DEPENDENCY.test(path)) continue;
      if (text.length > left) cut = true;
      if (left <= 0) continue;
      source[path] = text.slice(0, left);
      left -= source[path].length;
    }
    return { name: c.name, bytecode: b.bytecode, abi: b.abi, args: amounts(c.args ?? []), value: toWei(String(c.value ?? "0")), source };
  });
  if (cut) opts.warn?.(`Your sources pass ${MAX_SOURCE_CHARS.toLocaleString("en-US")} characters, so the Breaker reads only the first ${MAX_SOURCE_CHARS.toLocaleString("en-US")}. The compiled contracts are sent in full.`);
  const setup = (cfg.setup ?? []).map((s) => ({ to: s.to, ...(s.fn ? { fn: s.fn } : {}), args: amounts(s.args ?? []), value: toWei(String(s.value ?? "0")) }));
  const value = (o: Operand) => ("const" in o ? { const: toWei(String(o.const)) } : { call: { ...o.call, ...(o.call.args ? { args: amounts(o.call.args) } : {}) } });
  return {
    contracts,
    setup,
    rules: rules.map((r): Record<string, unknown> => ({ ...r, lhs: value(r.lhs), rhs: value(r.rhs) })),
    watchTokens: cfg.watchTokens ?? [],
    ...(cfg.primary ? { primary: cfg.primary } : {}),
    ...(cfg.chainId ? { chainId: cfg.chainId } : {}),
    context: opts.context,
  };
}

export function request(root: string, file: string, context: Context, warn?: (message: string) => void) {
  if (!within(root, file)) throw new ConfigError(`config must name a file inside working-directory, and ${file} is outside it.`);
  const path = resolve(root, file);
  if (!existsSync(path)) throw new ConfigError(`No ${file} in ${root}. See the example in the action's README.`);
  const cfg = readJson(path, file);
  const out = isObject(cfg) && typeof cfg.out === "string" ? cfg.out : "out";
  return preflightBody(cfg as Config, { root, label: file, compiled: (c) => foundry(root, out, c), context, warn });
}
