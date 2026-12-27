# 1. Enforce architecture rules with ESLint, and prove them with canaries

Date: 2026-12-27. Status: accepted.

## Context

A security gateway is only as trustworthy as its boundaries. Four of them matter from the first milestone: outbound HTTP leaves through one place (so the credential swap and header allowlist cannot be skipped), configuration is read in one place (so it fails closed in one place), Cloudflare's platform types stay behind storage ports (so a Node adapter stays possible), and the code that decides (protocol checks, audit hashing, later the policy engine) is pure: no I/O, no clock, no randomness. Pure decisions can be tested exhaustively and replayed exactly, which the policy dry run in milestone 5 depends on.

## Options considered

1. **A README section.** Free, and ignored under pressure.
2. **dependency-cruiser.** Good at import graphs, but it cannot forbid `Date.now()`, a global `fetch` or a type name, so a second tool would be needed anyway.
3. **ESLint's built-in restriction rules, configured per path, plus canaries.** `no-restricted-globals`, `no-restricted-imports`, `no-restricted-syntax` and typescript-eslint's `no-restricted-types` cover all four boundaries with no custom plugin. A rule only proves itself by failing, so `scripts/architecture.test.ts` lints a deliberately bad snippet per rule through ESLint's API and fails if any of them passes; an allowed control per rule fails if a rule over-reaches.

## Decision

Option 3. The rules live in `eslint.config.js`; the canaries run in CI as `pnpm check:architecture`.

## Consequences

- Deleting or loosening a rule turns CI red, because its canary starts passing.
- The rules read source, not behaviour: `globalThis["fe" + "tch"]` would pass. Code review covers the obvious escape hatches; the rest is accepted.
- Adding a rule costs a few lines of config and two canaries. Milestone 2 extends `decisions-are-pure` to `policy/`.
