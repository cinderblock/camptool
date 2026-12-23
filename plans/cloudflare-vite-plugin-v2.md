# Cloudflare Vite plugin v2 (`cloudflare.config.ts` + `cf`)

**Status (2026-12-22): not ready for this app. On v1 (`^1.72.3`) until the
blockers below clear.**

## What happened

PR #22 took `@cloudflare/vite-plugin` to v2 with green GitHub checks, which
didn't run the Cloudflare build. Workers Builds then failed on every push from
`f4542d2`:

> Found `wrangler.jsonc` but no `cloudflare.config.ts`. The Cloudflare Vite
> plugin no longer reads Wrangler configuration files

The site stayed up on `9105820`, but nothing new deployed. CI
(`.github/workflows/build.yml`) now runs `cf:build` and a `wrangler deploy
--dry-run` on pull requests, so a v2 bump shows red.

## Why not v2 yet

v2 reads only `cloudflare.config.ts`, and its output can only be deployed by
`cf deploy`, not wrangler. Checked with `cf` 1.3.0:

1. **`cf deploy` deletes variables set in the dashboard.** We keep
   `PUBLIC_BASE_URL`, `CAMP_SUBDOMAINS` and `LEGACY_HOSTS` there
   (`keep_vars: true`), so one file serves every deployment. `cf` has no
   equivalent: `cf migrate` reports it as unsupported, and `cf deploy` uploads
   with `keepVars` false. Secrets are kept. Asked for in
   <https://github.com/cloudflare/cf/issues/197>, closed as not planned;
   tracked in <https://github.com/cloudflare/cf/discussions/763>.
2. **`cf d1 migrations apply` takes a database ID**, not the binding name. We
   keep resource IDs out of the repo so a fork deploys as is.
3. **The Workers Builds deploy command has to change with the code**, from
   `wrangler d1 migrations apply DB --remote && wrangler deploy` to the `cf`
   equivalents. The e2e scripts, `scripts/import-to-d1.ts` and the docs call
   wrangler too.

`cf migrate` converts the rest cleanly: name, compatibility date and flags,
placement, observability, D1, R2 and the three rate limits.

## When to try again

When `cf` can keep dashboard variables (discussion 763). Or sooner, by storing
the three variables as Secrets on the Worker, which survive `cf deploy` but
can't be read back in the dashboard.

Gotchas for then: `cf` doesn't run under Bun (`bunx cf` uses Node, which is
fine), and `cf migrate` refuses to run in a workspace root (run it on a copy of
`wrangler.jsonc`, `package.json` without `workspaces`, and `vite.config.ts`).
