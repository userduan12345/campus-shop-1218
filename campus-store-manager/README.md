# Campus Store Manager

A Qoder plugin that launches the private Campus Closet inventory admin page in your default browser.

## What it does

- Shows the published private site URL and a **Manage Inventory** button.
- Opens `<site>/admin.html` in your default browser through the Qoder host's external-link capability.
- Leaves Qoder sign-in to the browser: the private site sits behind the Qoder login gateway.
- Never asks for, stores, or forwards the staff token, and its local server does not call the private site's API.

The plugin only launches the admin page. Inventory reads, edits, and server-side staff authorization live on the Campus Closet site.

## Open it in Qoder

1. Install and enable the `campus-store-manager` plugin.
2. Open **Campus Store Manager** from Qoder's plugin/More entry.
3. Click **Manage Inventory**. Your default browser opens the private admin page.
4. Sign in with Qoder if prompted, then enter the staff token on the admin page to unlock editing.

## Staff inventory admin

The admin page is part of the existing Campus Closet site at `/admin.html`.

- Unlocks with the same `STAFF_TOKEN` secret already used by the store's staff endpoints.
- Reads inventory through `GET /functions/v1/app/api/staff/inventory` with the staff token in the `X-Staff-Token` header.
- Saves product name, color, detail, price and stock through `PUT /functions/v1/app/api/products/:id` with the same staff header.
- Keeps the staff token in the tab's memory only; it is cleared by **Lock admin** and when the page is closed.
- Being signed in to Qoder is not enough on its own: every admin read and write is verified on the server by the existing staff token check.
- Saved changes appear on the storefront automatically through its existing 4-second inventory refresh, without redeploying the site.

## Shared inventory API

Staff endpoints accept the token in `X-Staff-Token: <token>` or `Authorization: Bearer <token>`. The admin page uses `X-Staff-Token` because Qoder Sites strips `Authorization` at the gateway by default.

Under `<site>/functions/v1/app/api`:

- `GET /inventory` — public live catalog used by the storefront.
- `GET /staff/session` — staff-only; verifies the staff token.
- `GET /staff/inventory` — staff-only; returns the full inventory payload for the admin page.
- `GET /products/:id` — public single-product lookup.
- `PUT /products/:id` — staff-only; updates product details and stock.
- `POST /products/:id/sell-one` — staff-only.
- `POST /products/:id/restock` — staff-only.
- `PUT /products/:id/stock` — staff-only.

## Configuration

| Setting | Where | Notes |
| --- | --- | --- |
| `STAFF_TOKEN` | Qoder Sites → site Settings → Application Secrets | Required for the admin page and staff writes. Enter it in the Sites UI; never commit it. |
| `CAMPUS_SITE_URL` | Optional plugin server environment | Overrides the published site URL. Defaults to the Campus Closet site. |

For local testing, `CAMPUS_SITE_URL` may be an `http://localhost` or `http://127.0.0.1` URL. Credentials, query strings and fragments are rejected.

## Development checks

Requires Node.js 22 or later. There are no third-party dependencies and no build step.

```sh
npm run check
```

`npm start` runs the stdio MCP server; it does not serve a web page. Opening `app.html` directly without the Qoder host only shows the standalone shell because the server injects fonts and the page script at startup.
