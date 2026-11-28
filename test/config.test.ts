import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { ConfigError, preflightBody, request, toWei } from "../src/config";
import { buildExample, EXAMPLE } from "./example";

beforeAll(buildExample, 120_000);

describe("amounts", () => {
  test("ether, gwei and wei become wei; anything else is left alone", () => {
    expect(toWei("10 ether")).toBe("10000000000000000000");
    expect(toWei("1.5 ether")).toBe("1500000000000000000");
    expect(toWei("5 gwei")).toBe("5000000000");
    expect(toWei("7 wei")).toBe("7");
    expect(toWei("123")).toBe("123");
    expect(toWei("$deployer")).toBe("$deployer");
  });

  test("more decimals than the unit has is an error", () => {
    expect(() => toWei("1.5 wei")).toThrow(ConfigError);
  });
});

describe("sapper.json", () => {
  test("the example becomes the request the API takes", () => {
    const body = request(EXAMPLE, "sapper.json", { repository: "acme/rewards", pullRequest: 42 });
    expect(body.contracts).toHaveLength(1);
    const [vault] = body.contracts;
    expect(vault!.name).toBe("RewardsVault");
    expect(vault!.bytecode).toMatch(/^0x60/);
    expect(vault!.args).toEqual(["5000000000000000000"]);
    expect(Object.keys(vault!.source)).toEqual(["src/RewardsVault.sol"]);
    expect(body.setup).toEqual([
      { to: "$RewardsVault", fn: "initialize(address)", args: ["$deployer"], value: "0" },
      { to: "$RewardsVault", fn: "fund()", args: [], value: "10000000000000000000" },
    ]);
    expect(body.rules.map((r) => (r as { id: string }).id)).toEqual(["owner-fixed", "reserves-cover-unpaid"]);
    expect(body.context).toEqual({ repository: "acme/rewards", pullRequest: 42 });
  });

  test("a missing config, build or rules file says what to do", () => {
    const empty = mkdtempSync(join(tmpdir(), "sapper-action-"));
    expect(() => request(empty, "sapper.json", {})).toThrow("No sapper.json");

    writeFileSync(join(empty, "sapper.json"), JSON.stringify({ contracts: [{ name: "RewardsVault" }] }));
    expect(() => request(empty, "sapper.json", {})).toThrow("Run forge build first.");

    writeFileSync(join(empty, "sapper.json"), JSON.stringify({ contracts: [] }));
    expect(() => request(empty, "sapper.json", {})).toThrow("sapper.json: contracts must list at least one contract to deploy.");

    const rulesMissing = mkdtempSync(join(tmpdir(), "sapper-action-"));
    writeFileSync(join(rulesMissing, "sapper.json"), JSON.stringify({ contracts: [{ name: "RewardsVault" }], rules: "rules.json", out: relative(rulesMissing, join(EXAMPLE, "out")) }));
    expect(() => request(rulesMissing, "sapper.json", {})).toThrow("points to a rules file at rules.json");
  });

  test("a contract the build does not contain is named in the error", () => {
    const dir = mkdtempSync(join(tmpdir(), "sapper-action-"));
    writeFileSync(join(dir, "sapper.json"), JSON.stringify({ contracts: [{ name: "Missing" }], out: "out" }));
    Bun.spawnSync(["mkdir", "-p", join(dir, "out")]);
    expect(() => request(dir, "sapper.json", {})).toThrow("No artifact for Missing");
  });
});

describe("sources", () => {
  test("only files inside the project are read, even when a sibling folder shares its name", () => {
    const base = mkdtempSync(join(tmpdir(), "sapper-action-"));
    const root = join(base, "project");
    for (const dir of [join(root, "src"), join(root, "out", "Vault.sol"), join(base, "project-keys")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, "src", "Vault.sol"), "contract Vault {}");
    writeFileSync(join(base, "project-keys", "Keys.sol"), "secret");
    writeFileSync(join(base, "Outside.sol"), "secret");
    const metadata = { sources: { "src/Vault.sol": {}, "../project-keys/Keys.sol": {}, "../Outside.sol": {}, [join(base, "Outside.sol")]: {} } };
    writeFileSync(join(root, "out", "Vault.sol", "Vault.json"), JSON.stringify({ abi: [], bytecode: { object: "0x6080" }, metadata }));
    writeFileSync(join(root, "sapper.json"), JSON.stringify({ contracts: [{ name: "Vault" }] }));
    expect(Object.keys(request(root, "sapper.json", {}).contracts[0]!.source)).toEqual(["src/Vault.sol"]);
  });

  test("sources past the size limit are cut, with a warning", () => {
    const warnings: string[] = [];
    const compiled = () => ({ bytecode: "0x6080", abi: [], sources: { "src/A.sol": "a".repeat(100_000), "src/B.sol": "b".repeat(30_000), "src/C.sol": "c" } });
    const body = preflightBody({ contracts: [{ name: "A" }] }, { root: ".", label: "sapper.json", compiled, context: {}, warn: (w) => warnings.push(w) });
    expect(Object.values(body.contracts[0]!.source).join("")).toHaveLength(120_000);
    expect(warnings).toEqual(["Your sources pass 120,000 characters, so the Breaker reads only the first 120,000. The compiled contracts are sent in full."]);

    const quiet: string[] = [];
    preflightBody({ contracts: [{ name: "A" }] }, { root: ".", label: "sapper.json", compiled: () => ({ bytecode: "0x6080", abi: [], sources: { "src/A.sol": "a" } }), context: {}, warn: (w) => quiet.push(w) });
    expect(quiet).toEqual([]);
  });
});

// A project that reuses the example's build, with its own sapper.json and, when given, its own rules file.
const example = JSON.parse(readFileSync(join(EXAMPLE, "sapper.json"), "utf8"));
const exampleRules = JSON.parse(readFileSync(join(EXAMPLE, "sapper.rules.json"), "utf8"));
function project(cfg: Record<string, unknown>, rules: unknown = exampleRules) {
  const dir = mkdtempSync(join(tmpdir(), "sapper-action-"));
  writeFileSync(join(dir, "sapper.json"), JSON.stringify({ out: relative(dir, join(EXAMPLE, "out")), ...cfg }));
  writeFileSync(join(dir, "sapper.rules.json"), JSON.stringify(rules));
  return dir;
}
const problems = (dir: string) => {
  try {
    request(dir, "sapper.json", {});
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as Error).message.split("\n");
  }
  throw new Error("sapper.json was accepted");
};

describe("sapper.json is checked before anything is sent", () => {
  test("the example passes, and so do amounts in any documented form", () => {
    expect(() => request(project(example), "sapper.json", {})).not.toThrow();
    for (const amount of ["5 ether", "5ether", "1.5 ether", "5000000000000000000", 5]) {
      expect(() => request(project({ ...example, contracts: [{ name: "RewardsVault", args: [amount] }] }), "sapper.json", {})).not.toThrow();
    }
  });

  test("an unknown field is an error, so a typo such as rule for rules is caught", () => {
    const { rules, ...rest } = example;
    expect(problems(project({ ...rest, rule: rules }))).toEqual(["sapper.json: unknown field rule. Its fields are contracts, setup, rules, watchTokens, primary, out and chainId."]);
    expect(problems(project(example, [{ ...exampleRules[0], severty: "High" }]))).toEqual([
      "sapper.rules.json: unknown field [0].severty. A rule's fields are id, description, lhs, op, rhs and severity.",
    ]);
    expect(problems(project({ ...example, contracts: [{ name: "RewardsVault", args: ["5 ether"], arg: [] }] }))).toEqual([
      "sapper.json: unknown field contracts[0].arg. A contract's fields are name, path, args and value.",
    ]);
  });

  test("op and severity come from the documented sets, and every problem is listed", () => {
    expect(problems(project(example, [{ ...exampleRules[0], op: "=" }, { ...exampleRules[1], severity: "Severe" }]))).toEqual([
      'sapper.rules.json: [0].op is "=". Use one of == != >= <= > <.',
      'sapper.rules.json: [1].severity is "Severe". Use Critical, High, Medium or Low.',
    ]);
    expect(problems(project({ ...example, rules: [{ ...exampleRules[0], op: "===" }] }))).toEqual(['sapper.json: rules[0].op is "===". Use one of == != >= <= > <.']);
  });

  test("amounts must be wei or a number with ether, gwei or wei", () => {
    const hint = 'Write a whole number of wei, or a number with ether, gwei or wei, such as "5 ether".';
    expect(problems(project({ ...example, contracts: [{ name: "RewardsVault", args: ["5 eth"] }] }))).toEqual([`sapper.json: contracts[0].args[0] is "5 eth", and uint256 takes a number. ${hint}`]);
    expect(problems(project({ ...example, setup: [example.setup[0], { ...example.setup[1], value: "10 Ether" }] }))).toEqual([`sapper.json: setup[1].value is "10 Ether", which is not an amount. ${hint}`]);
    expect(problems(project(example, [{ ...exampleRules[0], rhs: { const: "lots" } }]))).toEqual([`sapper.rules.json: [0].rhs.const is "lots". ${hint} A constant may also be $deployer or $<ContractName>.`]);
  });

  test("calls must exist in the contract's ABI and get as many arguments as they take", () => {
    expect(problems(project({ ...example, setup: [{ to: "$RewardsVault", fn: "init(address)", args: ["$deployer"] }] }))).toEqual(["sapper.json: setup[0].fn: RewardsVault has no function init(address)."]);
    expect(problems(project({ ...example, setup: [{ to: "$RewardsVault", fn: "initialize(uint256)", args: ["1"] }] }))).toEqual(["sapper.json: setup[0].fn: RewardsVault has no function initialize(uint256). It has initialize(address)."]);
    expect(problems(project({ ...example, setup: [{ to: "$RewardsVault", fn: "initialize(address)" }] }))).toEqual(["sapper.json: setup[0].args: initialize(address) takes 1 argument, and 0 are given."]);
    expect(problems(project({ ...example, setup: [{ to: "$RewardsVault", fn: "init address" }] }))).toEqual(['sapper.json: setup[0].fn is "init address", which is not a function signature such as "initialize(address)".']);
    expect(problems(project(example, [{ ...exampleRules[0], lhs: { call: { target: "$RewardsVault", fn: "admin() view returns (address)" } } }]))).toEqual(["sapper.rules.json: [0].lhs.call.fn: RewardsVault has no function admin()."]);
    expect(problems(project({ ...example, contracts: [{ name: "RewardsVault" }] }))).toEqual(["sapper.json: contracts[0].args: RewardsVault's constructor takes 1 argument, and 0 are given."]);
  });

  test("primary and every $reference name a contract the config deploys", () => {
    expect(problems(project({ ...example, primary: "Vault" }))).toEqual(['sapper.json: primary is "Vault", which is not one of the contracts listed (RewardsVault).']);
    expect(problems(project({ ...example, setup: [{ to: "$Vault", fn: "fund()" }] }))).toEqual(["sapper.json: setup[0].to is $Vault, which is not $deployer or a contract in contracts (RewardsVault)."]);
  });

  test("a file that is not JSON is named, and its text is never repeated", () => {
    const dir = mkdtempSync(join(tmpdir(), "sapper-action-"));
    writeFileSync(join(dir, "sapper.json"), "##\n# token sapper_ci_secret\n");
    expect(() => request(dir, "sapper.json", {})).toThrow(/^sapper\.json is not valid JSON/);
    try {
      request(dir, "sapper.json", {});
    } catch (err) {
      expect((err as Error).message).not.toContain("sapper_ci_secret");
      expect((err as Error).message).not.toContain("#");
    }
    writeFileSync(join(dir, "sapper.json"), '{"contracts": [');
    expect(() => request(dir, "sapper.json", {})).toThrow("sapper.json is not valid JSON: it ends before the JSON is complete.");
  });

  test("config and the rules file must be inside the project", () => {
    const dir = project(example);
    for (const outside of ["../sapper.json", "/etc/hosts"]) expect(() => request(dir, outside, {})).toThrow(`config must name a file inside working-directory, and ${outside} is outside it.`);
    expect(() => request(project({ ...example, rules: "../../etc/hosts" }), "sapper.json", {})).toThrow("sapper.json: rules points to ../../etc/hosts, outside the project.");
  });
});

describe("contracts in subdirectories", () => {
  // Foundry's layout when two files share a name: out/RewardsVault.sol/ for src/RewardsVault.sol and
  // out/v2/RewardsVault.sol/ for src/v2/RewardsVault.sol.
  function twoVaults() {
    const root = mkdtempSync(join(tmpdir(), "sapper-action-"));
    for (const [source, code] of [["src/RewardsVault.sol", "0x6001"], ["src/v2/RewardsVault.sol", "0x6002"]] as const) {
      const dir = join(root, "out", source.replace(/^src\//, ""));
      mkdirSync(dir, { recursive: true });
      mkdirSync(join(root, source, ".."), { recursive: true });
      writeFileSync(join(root, source), `contract RewardsVault {} // ${source}`);
      writeFileSync(join(dir, "RewardsVault.json"), JSON.stringify({ abi: [], bytecode: { object: code }, metadata: { sources: { [source]: {} }, settings: { compilationTarget: { [source]: "RewardsVault" } } } }));
    }
    return (path?: string) => {
      writeFileSync(join(root, "sapper.json"), JSON.stringify({ contracts: [{ name: "RewardsVault", ...(path ? { path } : {}) }] }));
      return () => request(root, "sapper.json", {}).contracts[0]!;
    };
  }

  test("path picks the artifact by its full source path", () => {
    const vaults = twoVaults();
    expect(vaults("src/v2/RewardsVault.sol")()).toMatchObject({ bytecode: "0x6002", source: { "src/v2/RewardsVault.sol": "contract RewardsVault {} // src/v2/RewardsVault.sol" } });
    expect(vaults("src/RewardsVault.sol")()).toMatchObject({ bytecode: "0x6001", source: { "src/RewardsVault.sol": "contract RewardsVault {} // src/RewardsVault.sol" } });
    expect(vaults("./src/v2/RewardsVault.sol")().bytecode).toBe("0x6002");
  });

  test("a path that matches nothing, or no path for a shared name, is an error that lists the files", () => {
    const vaults = twoVaults();
    expect(vaults("src/Nope.sol")).toThrow('No artifact for RewardsVault in src/Nope.sol under out/. RewardsVault is defined in src/RewardsVault.sol and src/v2/RewardsVault.sol; set "path" to one of those.');
    expect(vaults("RewardsVault.sol")).toThrow("No artifact for RewardsVault in RewardsVault.sol under out/.");
    expect(vaults()).toThrow('RewardsVault is defined in more than one file (src/RewardsVault.sol and src/v2/RewardsVault.sol). Add "path" to its entry in sapper.json.');
  });
});
