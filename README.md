# Campus Closet

A mobile-first campus shop demo built as a private [Qoder Site](https://qoder.com). It serves live product inventory from a Qoder Sites database, lets shoppers build a local SGD cart, provides a staff-only inventory admin page, and includes an AI stock assistant powered by Qoder Cloud Agents.

> This is a demonstration project. It has no user accounts, payments, or checkout. Cart state stays in the browser.

## Features

- **Live storefront** — Product cards show price and current stock from the site's inventory API (Blue Hoodie S$29, Grey Hoodie S$29, Tote Bag S$9 by default).
- **Stock-aware cart** — Local cart totals in SGD. Add-to-cart is disabled at the available stock limit, sold-out items are marked, and the final unit shows "Last one in your cart".
- **Stock assistant chat** — A storefront chat widget connected to a Qoder Cloud Agents Forward template through a same-origin Sites Function. The agent calls the `lookup_stock_and_price` custom tool and answers with the matched product name, price in SGD, and stock count.
- **Staff inventory admin** — `/admin.html` lets authorized staff view and edit product details, price, and stock. Changes appear on the storefront without redeploying.
- **Campus Store Manager plugin** — A Qoder Desktop plugin that opens the admin page in the default browser. The plugin does not store, request, or forward the staff token.
- **Zero third-party dependencies** — No npm packages or build step are required.

## Architecture

```text
Browser
  │  same-origin requests through the Qoder Sites gateway
  ▼
Qoder Sites static site (web/)
  ├── storefront and cart (index.html, app.js, styles.css)
  ├── staff admin (admin.html, admin.js, admin.css)
  └── chat widget (chat.js)
        │
        ▼
Qoder Sites Edge Function (functions/index.ts → routes.mjs)
  ├── inventory API → Qoder Sites database
  ├── staff API (server-side STAFF_TOKEN check via X-Staff-Token)
  └── chat relay (chat.mjs, forward.mjs)
        │  server-side Authorization: Bearer for Qoder Cloud Agents
        ▼
Qoder Cloud Agents Forward API
```

### Chat tool boundary

1. The browser posts a shopper question to `/functions/v1/app/api/chat`.
2. The Function reads the platform-managed `QODER_PAT`, creates a Forward session, sends the message, and polls for `requires_action`.
3. Only the `lookup_stock_and_price` tool call is exposed to the browser.
4. The browser performs a same-origin read of `/functions/v1/app/api/inventory` using the shopper's existing site session.
5. The browser sends back only the matched product name, price in SGD, and stock count as a `user.custom_tool_result`.
6. Session cookies, `STAFF_TOKEN`, and `QODER_PAT` are never forwarded to Qoder Cloud Agents.

Continuation state between tool calls is encrypted with AES-GCM, bound to the shopper and request with additional authenticated data, and expires after ten minutes.

## Repository layout

```text
web/                     Static storefront and admin app (deployed web root)
  index.html, app.js, styles.css
  admin.html, admin.js, admin.css
  chat.js
  assets/fonts/
functions/               Qoder Sites Edge Function source
  index.ts               Deno entry point
  routes.mjs             Inventory, staff, and chat routing
  chat.mjs               Chat relay, validation, continuation encryption
  forward.mjs            Forward API client
dev/                     Local runtime and test scripts
  local-server.mjs       In-memory storefront and inventory API
  api-tests.mjs          Inventory and staff API tests
  chat-tests.mjs         Chat relay tests with a fake Forward API
  plugin-tests.mjs       Plugin UI and server tests (needs headless Chrome)
  storefront-e2e.mjs     Browser end-to-end checks (needs headless Chrome)
  admin-e2e.mjs          Admin browser checks (needs headless Chrome)
campus-store-manager/    Qoder Desktop plugin source
  .qoder-plugin/plugin.json
  server.mjs             Stdio MCP server
  app.html, app.js
  README.md
```

`web/` is the publishable web directory. Root-level copies of `index.html`, `app.js`, `chat.js`, `styles.css`, and `assets/` are local development artifacts and are not part of the repository.

## Requirements

- Node.js 22 or later (local runtime and tests)
- A Qoder account with access to the Qoder Site
- For deployment: Qoder Sites with the `database` and `functions` backend capabilities
- For live chat: the `qoder` backend capability, a Forward identity, and a Forward template
- Optional: Qoder Desktop for the Campus Store Manager plugin

## Local development

Start the local runtime with an in-memory inventory database:

```sh
node dev/local-server.mjs
```

It serves `http://127.0.0.1:4173/` and mounts the Function routes under `/functions/v1/app/api/`. Set `STAFF_TOKEN` to choose the staff token; if it is omitted, a random token is printed for that process.

```sh
STAFF_TOKEN=local-dev-token PORT=4173 node dev/local-server.mjs
```

The local runtime covers the storefront, cart, inventory API, admin page, and staff writes. The live AI chat relay requires a deployed Qoder Sites Function with the `qoder` capability and is not served by the local runtime.

Run the dependency-free checks:

```sh
node dev/api-tests.mjs
node dev/chat-tests.mjs
```

The browser-based scripts (`dev/storefront-e2e.mjs`, `dev/admin-e2e.mjs`, `dev/plugin-tests.mjs`) expect a local server and a headless Chrome instance exposed at `CDP_URL` (default `http://127.0.0.1:9222`).

Plugin syntax check:

```sh
cd campus-store-manager
npm run check
```

## Deployment on Qoder Sites

1. Create or reuse a Qoder Sites project and bind this directory to it.
2. Prepare the site with:
   - Web directory: `web`
   - Function directory: `functions`
   - Database access: read/write
   - Required secret: `STAFF_TOKEN`
3. Create the `products` table with the columns used by `functions/routes.mjs`:
   `id`, `no`, `name`, `color_name`, `detail`, `price`, `stock`, `art`, `art_label`, `stage_class`, `swatch`, `sort_order`, `updated_at`.
4. Set `STAFF_TOKEN` in Qoder Sites application secrets. Never commit it.
5. Publish the site and keep the desired access policy.

To enable the stock assistant chat:

1. Approve and enable the platform-managed `qoder` backend capability for the site. This provisions the server-side `QODER_PAT` used by the Function.
2. Create a Forward identity and template. The template should expose one client-side custom tool named `lookup_stock_and_price` with an input object containing an optional `product` string, disable built-in tools, and instruct the agent to return only the matched product name, current SGD price, and current stock, or ask for clarification when the product is ambiguous.
3. Update the deployment values near the top of `functions/chat.mjs`:
   - `siteId` and `origin`: your Qoder Sites site
   - `identityId`: your Forward identity
   - `templateId`: your Forward template
4. Publish the site again so the Function runs with the updated configuration.

The checked-in values in `functions/chat.mjs` identify the original demo deployment. They are not credentials, but forks must replace them with their own site and Forward resources.

## API reference

All routes are mounted under `<site>/functions/v1/app/api/`.

| Method | Path | Access | Purpose |
| --- | --- | --- | --- |
| GET | `/inventory` | Site session | Live storefront catalog |
| GET | `/products/:id` | Site session | Single product lookup |
| GET | `/chat/health` | Site session | Chat configuration health |
| POST | `/chat` | Site session | Start a chat turn or submit tool results |
| GET | `/staff/session` | Staff token | Verify staff access |
| GET | `/staff/inventory` | Staff token | Full inventory for the admin page |
| PUT | `/products/:id` | Staff token | Update product details, price, and stock |
| PUT | `/products/:id/stock` | Staff token | Set stock directly |
| POST | `/products/:id/restock` | Staff token | Add stock |
| POST | `/products/:id/sell-one` | Staff token | Decrement stock by one |

Staff endpoints accept `X-Staff-Token: <token>` or `Authorization: Bearer <token>`. The admin page uses `X-Staff-Token` because the Qoder Sites gateway strips the standard `Authorization` header before requests reach the Function.

## Security notes

- Keep `STAFF_TOKEN` and `QODER_PAT` server-side only.
- Do not place secrets in browser code, chat payloads, logs, or the plugin.
- The admin page validates the staff token on every read and write; being signed in to Qoder alone is not sufficient for staff actions.
- Chat messages and tool results are validated and bounded on the server. The relay exposes only `lookup_stock_and_price` and rejects tampered, mismatched, or cross-shopper continuations.
- The storefront and admin API sit behind the Qoder Sites access policy. Signed-out requests to a private site are rejected by the Qoder Sites gateway before reaching the Function.

## Plugin

The `campus-store-manager` Qoder Desktop plugin opens `<site>/admin.html` in the default browser and leaves Qoder sign-in to the browser. Its local server does not call the site API or handle the staff token. See `campus-store-manager/README.md` for installation and configuration, including the optional `CAMPUS_SITE_URL` override.

## Fonts

The interface bundles Anton, DM Sans, Instrument Serif, and Space Mono from Google Fonts, distributed under the SIL Open Font License 1.1. See `THIRD_PARTY_NOTICES.md` for upstream links.

## License

[MIT](LICENSE)
