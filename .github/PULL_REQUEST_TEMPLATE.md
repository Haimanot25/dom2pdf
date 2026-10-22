## What and why

<!-- The problem this solves, and how you verified it does. -->

## Related issue

<!-- Closes #NNN — or "none" for small fixes. -->

## Checklist

- [ ] Tests cover the changed behavior (unit: `packages/*/test`, e2e: `tests/`)
- [ ] Full gate passes locally:
      `pnpm lint && pnpm typecheck && pnpm test:unit && pnpm build && pnpm test:e2e`
- [ ] Docs moved with behavior (`docs/*.md` / README) — nothing documented before it works
- [ ] No swallowed exceptions — a check that cannot run reports `skipped` with a reason
- [ ] Error codes unchanged, or new codes documented in `docs/api.md`
