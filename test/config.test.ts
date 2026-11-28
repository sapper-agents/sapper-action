import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
    expect(() => request(empty, "sapper.json", {})).toThrow("lists no contracts");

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
