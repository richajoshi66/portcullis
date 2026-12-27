# Changelog

Notable changes to Portcullis. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

### Added

- Repository scaffold.
- The gateway Worker: an MCP proxy at `/mcp/{upstream}` for the 2026-07-28 revision and the 2025 revisions, with routing headers checked against the body, a streamed body limit, and RFC 9728 protected resource metadata.
- Bearer-token authentication (JWKS or, outside production, a shared secret), audience-bound per RFC 8707, with each upstream's own credential replacing the client's token.
- A hash-chained audit trail: events queued from each request, appended by a single consumer to D1, anchored daily in R2, and verified in windows through an admin API.
- `portcullis verify-audit`, online or offline.
- Architecture rules in ESLint with canaries; CI with lint, format, types, tests with 90% coverage floors, gitleaks and a dependency audit.
- AGENTS.md, architecture, threat model, security policy and four decision records.
