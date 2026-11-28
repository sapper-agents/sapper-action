# Maintainers

This repository mirrors `integrations/github-action` in Sapper's private monorepo, at the root so GitHub can run it as `sapper-agents/sapper-action`. The API it calls lives in the monorepo, and the monorepo's own tests run this action against that API end to end.

Last synced from monorepo commit `a092cbedc4a13ddfdff8726decb09cdaddfa164f`.

## What maps where

| Here | Monorepo |
|---|---|
| `action.yml`, `src/`, `dist/`, `example/`, `bun.lock` | the same paths under `integrations/github-action/` |
| `package.json`, `README.md`, `tsconfig.json` | the same files, with this repository's metadata, test setup and availability note added |
| `test/`, `LICENSE`, `MAINTAINERS.md`, `.github/` | kept here |

`src/pay.ts` names its sibling copies by their public paths in sapper-sdk; the monorepo copy names the monorepo paths. The code is the same.

## Syncing

```sh
git -C <monorepo> archive <commit> integrations/github-action | tar -x --strip-components=2 -C .
git checkout -- package.json README.md tsconfig.json   # keep this repository's versions, then merge any change by hand
bun install && bun test && bun run build && git diff --exit-code -- dist
```

A fix made here goes into `integrations/github-action` in the same form, so the next sync carries it back.

## Releases

Tag a release once CI is green, and point the README's `uses:` lines at it:

```sh
git tag -s v0.1.1 -m "sapper-action v0.1.1" && git push origin v0.1.1
```

Listing on GitHub Marketplace is done by the owner from the repository's release page (Publish this Action to the GitHub Marketplace).
