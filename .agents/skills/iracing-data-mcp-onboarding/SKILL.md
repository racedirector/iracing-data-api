---
name: iracing-data-mcp-onboarding
description: Set up iRacing MCP over local stdio or embed its HTTP handler.
---

# iRacing Data MCP onboarding

Read [repository guidance](../../../AGENTS.md),
[app guidance](../../../apps/iracing-data-mcp/AGENTS.md), and
[runtime documentation](../../../apps/iracing-data-mcp/README.md).

## Local stdio

Static resources load lazily. Use the local-only `refresh_static_cache` tool to
replace one cars/tracks/car-classes or car/track/series asset dataset; see the
app README for exact selectors and failure semantics. HTTP callers cannot refresh
the local credential owner's snapshots.

From the repository root, install dependencies and build:

```sh
pnpm install --frozen-lockfile
pnpm --filter '@iracing-data/iracing-data-mcp...' build
pnpm iracing-data auth login --scope iracing.auth
pnpm exec dotenv -e .env -- iracing-data-mcp serve
```

Login creates `.iracing-data/iracing-data-mcp/credentials.json`. Never paste
credentials into chat. Select another document with `IRACING_CREDENTIALS` or
`iracing-data-mcp serve --credentials /absolute/path/to/credentials.json`.
Explicit flags take precedence. Never silently fall back to another account.

Clients execute `pnpm exec dotenv -e .env -- iracing-data-mcp serve` from
the repository root. After publication, install
`@iracing-data/iracing-data-mcp@next` and execute `iracing-data-mcp serve`.
The executable never loads `.env`; copy [the example](../../../.env.example)
without overwriting user configuration and use an external loader.

Set `IRACING_AUTH_CLIENT` and, for confidential registrations,
`IRACING_AUTH_SECRET` to the original registration. `IRACING_ACCESS_TOKEN`
is an explicit alternative that bypasses file-backed restoration.
The command validates options at startup but reads credentials on demand.
The OAuth client owns refresh and persistence. Use only one refresh owner
per credential document. Logs belong on stderr; stdout belongs to MCP.
The shared `createTokenProvider` takes an injected `sessionStore` and explicit
`sessionKey`; it retains that store lifecycle and propagates restoration
failures without logging. The local `serve` command instead restores a fresh
document store per serialized invocation so external CLI logins are observed
without restart, and reports actionable auth diagnostics while tool results use
`AUTHORIZATION_REQUIRED` / `TOKEN_REFRESH_FAILED`.

Both transports accept the same `services` contract. Compose it with
`createMcpServices(createFetchQueries(tokenProvider))`, retaining that lazy query
owner and token-provider lifecycle across requests. Query getters instantiate
only the selected adapters, once per owner; they do not cache token values or
request context. See the app's composition tests for these lifetime guarantees.

## HTTP

For local development, use
`pnpm --filter @iracing-data/iracing-data-mcp dev --transport http`.
This builds the app and its workspace dependencies and watches app source/configuration, restarting the listener on
changes (including recovery after build errors). It does not watch dependencies.
The development launcher loads the root `.env` without overriding inherited
values and runs from the repository root, matching root-relative credential paths
in the workspace command above. Restart after editing `.env`. The published executable still does
not load environment files. See the runtime
README's development watch instructions for environment loading and stdio use.

`iracing-data-mcp serve --transport http` serves `/mcp` on
`127.0.0.1:3000`; other routes return empty 404 responses. It uses the
host-selected account without authenticating callers. Do not expose this
development listener publicly or describe it as authenticated.

Embedding hosts use `createHttpTransport({services, serveOptions})` and forward
requests to `handler.fetch(request)` at their chosen path. They own caller
verification and account selection. `createMcpServices` composes explicit
services from selected capabilities; actor-based composition remains available.
Multi-user request-scope integration is deferred; the fixed query composition
does not require a DI container.

## Verification

Run the package build/tests, packaging smoke test, and `pnpm verify`.
Only perform live tool calls with available credentials when requested;
synthetic tests do not prove upstream authorization.
Do not restore OAuth ingress, JWT verification, Docker importers, or session
registries for onboarding.
