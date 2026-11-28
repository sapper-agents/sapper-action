import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { ConfigError, request, toWei } from "../src/config";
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
