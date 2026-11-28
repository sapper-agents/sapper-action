# Maintainers

This repository mirrors `integrations/github-action` in Sapper's private monorepo, at the root so GitHub can run it as `sapper-agents/sapper-action`. The API it calls lives in the monorepo, and the monorepo's own tests run this action against that API end to end.

Last synced from monorepo commit `a092cbedc4a13ddfdff8726decb09cdaddfa164f`.

## What maps where

| Here | Monorepo |
|---|---|
| `action.yml`, `src/`, `dist/`, `example/` | the same paths under `integrations/github-action/` |
| `package.json`, `README.md`, `tsconfig.json` | the same files, with this repository's metadata and test setup, and the README's Development and License sections |
| `src/pay.ts` | the same code. This copy is sapper-sdk's `agents/typescript/client/src/pay.ts` byte for byte, so its comments name public paths where the monorepo copy names monorepo paths |
| `bun.lock`, `.gitignore`, `test/`, `LICENSE`, `MAINTAINERS.md`, `.github/` | kept here |

## Syncing

```sh
git -C <monorepo> archive <commit> integrations/github-action | tar -x --strip-components=2 -C .
# Keep this repository's versions of these files, then merge any code change in them by hand.
git checkout -- package.json README.md tsconfig.json bun.lock .gitignore src/pay.ts
# src/pay.ts changes only by copying sapper-sdk's agent client copy over it.
cmp src/pay.ts <sapper-sdk>/agents/typescript/client/src/pay.ts
# Nothing private may come back in a comment.
! grep -rnE "integrations/|services/|web/" src action.yml example README.md
bun install --frozen-lockfile && bun run typecheck && bun test && bun run build
git diff
```

A fix made here goes into `integrations/github-action` in the same form, so the next sync carries it back.

## Releases

Tag a release once CI is green, and point the README's `uses:` lines at it:

```sh
git tag -s v0.2.0 -m "sapper-action v0.2.0" && git push origin v0.2.0
```

Listing on GitHub Marketplace is done by the owner from the repository's release page (Publish this Action to the GitHub Marketplace).
