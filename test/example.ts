import { existsSync } from "node:fs";

// The example project, compiled once. The action itself never builds; its composite step runs forge first.
export const EXAMPLE = new URL("../example/", import.meta.url).pathname;

export function buildExample() {
  if (existsSync(`${EXAMPLE}out/RewardsVault.sol/RewardsVault.json`)) return;
  const forge = Bun.spawnSync(["forge", "build"], { cwd: EXAMPLE, stdout: "ignore", stderr: "pipe" });
  if (forge.exitCode !== 0) throw new Error(`forge build failed in example/: ${forge.stderr.toString()}`);
}
