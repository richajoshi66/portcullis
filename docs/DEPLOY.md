# Deploying to Cloudflare

> **Not yet run against a real account.** These steps follow the configuration that the tests and `pnpm check:bundle` exercise locally. No public deployment of this project exists yet.

The gateway is one Worker using D1 (the audit chain, policies, tools, calls, approvals), a Queue (audit events to the single chain writer), R2 (daily anchors), and Durable Objects (rate-limit buckets and sessions). All of them are on Cloudflare's free plan. Its limits to keep in mind are 100,000 requests a day, 10 ms of CPU per request, and D1's daily write cap.

## 1. Create the resources

```sh
cd packages/gateway
npx wrangler login
npx wrangler d1 create portcullis                      # prints a database_id
npx wrangler queues create portcullis-audit
npx wrangler r2 bucket create portcullis-audit-anchors
```

## 2. Write a production config

Copy `wrangler.jsonc` to `wrangler.production.jsonc` and change:

- `d1_databases[0].database_id`: the id printed above.
- `vars`:
  - `APP_ENV`: `production`. This is also the default when it is missing. Production refuses a shared JWT secret. Upstreams must use HTTPS outside local development, and the JWKS URL always.
  - `PUBLIC_URL`: the Worker's HTTPS origin, such as `https://portcullis.example.workers.dev`. Tokens must name it as their audience, unless you set `JWT_AUDIENCE`.
  - `JWT_ISSUER` and `JWT_JWKS_URL`: your identity provider's issuer and its JWKS endpoint.
  - `UPSTREAMS`: a JSON map from a short name to each MCP server's URL, such as `{"notes": "https://notes.example/mcp"}`.
  - Optional: `APPROVAL_WAIT_SECONDS` (default 20; the harness found the wait is what makes approvals work, see [ADR 11](adr/0011-approvals-as-single-use-grants.md)), `CACHE_SECONDS` (15), `SESSION_IDLE_SECONDS` (3600), `MAX_BODY_BYTES` (1 MiB), and `ADMIN_ROLE` (`portcullis:admin`).

## 3. Secrets, schema, deploy

```sh
npx wrangler secret put UPSTREAM_NOTES_TOKEN -c wrangler.production.jsonc    # one per upstream: the credential the gateway presents
npx wrangler d1 migrations apply portcullis --remote -c wrangler.production.jsonc
npx wrangler deploy -c wrangler.production.jsonc
```

A fresh gateway denies every tool call until a policy is stored. Start from [`policies/starter.yaml`](../packages/gateway/policies/starter.yaml), rename its tools to match your servers, and check it against traffic you have recorded:

```sh
node packages/cli/src/main.ts policy dry-run --policy my-policy.yaml --file records.jsonl --roles roles.json
curl -X PUT "$PUBLIC_URL/api/policies" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/yaml" --data-binary @my-policy.yaml
```

## 4. Check it

```sh
curl "$PUBLIC_URL/health"
PORTCULLIS_TOKEN=$ADMIN_TOKEN node packages/cli/src/main.ts verify-audit --url "$PUBLIC_URL"
```

The first anchor is written by the cron trigger at 00:05 UTC.

## The dashboard

The dashboard calls `/api` on its own origin, and the gateway sends no CORS headers. Serve its build (`pnpm --filter @portcullis/dashboard build`, output in `packages/dashboard/dist`) under the same hostname as the Worker. For example, use Workers static assets or a route that sends `/api/*` and `/mcp/*` to the gateway. Or run it locally with `pnpm --filter @portcullis/dashboard dev`, which forwards `/api` to a gateway on port 8787. Serving the dashboard from the Worker itself is not built yet.
