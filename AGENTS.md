# Repository guidance

## Purpose

This project exposes the currently open Figma document through a small HTTP API. Agents receive one secret share URL, read its `llms.txt`, and use `GET` and `POST` requests.

## Architecture

```text
Agent → HTTP API (:8765) → loopback relay (:3055) → Figma API Plugin
```

- `src/api/server.mjs` owns all public routes, access control, idempotency, live documentation, and local plugin-management routes.
- `src/relay/server.js` is an internal Bun WebSocket relay bound to `127.0.0.1`.
- `src/plugin/` runs inside Figma and executes the command dispatcher in `code.js`.
- `scripts/` contains the Windows bootstrap and service controllers.
- `start.cmd` is the only user-facing start command on Windows.

## Development checks

```powershell
node --check .\src\api\server.mjs
node --check .\src\api\health.mjs
node --check .\src\relay\server.js
.\start.cmd
```

There is no build step. The plugin JavaScript and HTML are runtime artifacts and must remain directly executable by Figma.

## Rules

- Keep the public interface HTTP-only.
- Keep `/local/control/*` loopback-only and inaccessible through Cloudflare.
- Keep the relay loopback-only; never expose port `3055`.
- Read operations work in both access modes. Write operations require write mode and `Idempotency-Key`.
- Preserve stable JSON error bodies and the generated `llms.txt`/OpenAPI descriptions when routes change.
- Error responses must link to the nearest valid documentation scope: service, share, or individual route/operation.
- Preserve progress updates for long plugin work.
