import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { application } from "../functions/routes.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, "..");
const WEB_ROOT = path.join(PROJECT_ROOT, "web");

const INITIAL_PRODUCTS = [
  {
    id: "blue-hoodie",
    no: "01",
    name: "Blue Hoodie",
    color_name: "Cobalt blue",
    detail: "Heavyweight fleece",
    price: 29,
    stock: 1,
    art: "blue",
    art_label: "Cobalt blue hoodie",
    stage_class: "stage-butter",
    swatch: "#3e6bff",
    sort_order: 1
  },
  {
    id: "grey-hoodie",
    no: "02",
    name: "Grey Hoodie",
    color_name: "Stone grey",
    detail: "Heavyweight fleece",
    price: 29,
    stock: 4,
    art: "grey",
    art_label: "Stone grey hoodie",
    stage_class: "stage-orange",
    swatch: "#b9bcb6",
    sort_order: 2
  },
  {
    id: "tote-bag",
    no: "03",
    name: "Tote Bag",
    color_name: "Natural canvas",
    detail: "Thick cotton tote",
    price: 9,
    stock: 0,
    art: "tote",
    art_label: "Natural canvas campus tote bag",
    stage_class: "stage-mint",
    swatch: "#e2cda4",
    sort_order: 3
  }
];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon"
};

class InMemoryDatabase {
  constructor(rows) {
    this.tables = {
      products: rows.map((row) => ({ updated_at: "2026-12-17T08:00:00.000Z", ...row }))
    };
  }

  from(table) {
    return new Query(this.tables[table] ?? []);
  }
}

class Query {
  constructor(rows, options = {}) {
    this.rows = rows;
    this.filters = options.filters ?? [];
    this.action = options.action ?? null;
    this.payload = options.payload ?? null;
    this.columns = options.columns ?? null;
    this.orderBy = options.orderBy ?? null;
    this.limitCount = options.limitCount ?? null;
  }

  clone(overrides) {
    return new Query(this.rows, {
      filters: this.filters,
      action: this.action,
      payload: this.payload,
      columns: this.columns,
      orderBy: this.orderBy,
      limitCount: this.limitCount,
      ...overrides
    });
  }

  select(columns) {
    return this.clone({ columns });
  }

  update(payload) {
    return this.clone({ action: "update", payload });
  }

  eq(column, value) {
    return this.clone({ filters: [...this.filters, [column, value]] });
  }

  order(column, options = {}) {
    return this.clone({ orderBy: { column, ascending: options.ascending !== false } });
  }

  limit(count) {
    return this.clone({ limitCount: count });
  }

  then(resolve, reject) {
    return Promise.resolve()
      .then(() => this.execute())
      .then(resolve, reject);
  }

  execute() {
    let matched = this.rows.filter((row) => this.filters.every(([column, value]) => row[column] === value));

    if (this.action === "update") {
      matched.forEach((row) => Object.assign(row, this.payload));
    }

    if (this.orderBy) {
      const { column, ascending } = this.orderBy;
      matched = [...matched].sort((left, right) => {
        const a = left[column];
        const b = right[column];
        if (a === b) return 0;
        return (a < b ? -1 : 1) * (ascending ? 1 : -1);
      });
    }

    if (Number.isInteger(this.limitCount)) matched = matched.slice(0, this.limitCount);

    if (this.columns) {
      const wanted = this.columns
        .split(",")
        .map((column) => column.trim())
        .filter((column) => column.length > 0 && column !== "*");
      matched = matched.map((row) => Object.fromEntries(wanted.map((column) => [column, row[column]])));
    }

    return { data: matched.map((row) => ({ ...row })), error: null };
  }
}

class LocalBackendError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function createLocalStore({ staffToken, webRoot = WEB_ROOT, seed = INITIAL_PRODUCTS, identity = { user_id: "local-staff", name: "Local Staff", picture: null } } = {}) {
  const token = staffToken || process.env.STAFF_TOKEN || randomBytes(18).toString("hex");
  const db = new InMemoryDatabase(seed);
  const handle = application({
    db,
    BackendError: LocalBackendError,
    getEnv: (name) => (name === "STAFF_TOKEN" ? token : undefined)
  });

  return http.createServer(async (req, res) => {
    try {
      const requestUrl = new URL(req.url, "http://127.0.0.1");
      if (requestUrl.pathname === "/__qoder_auth/me") {
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff"
        });
        res.end(JSON.stringify(identity));
        return;
      }
      if (requestUrl.pathname === "/functions/v1/app/api" || requestUrl.pathname.startsWith("/functions/v1/app/api/")) {
        const headers = new Headers();
        Object.entries(req.headers).forEach(([key, value]) => {
          if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
        });
        const hasBody = !["GET", "HEAD"].includes((req.method || "GET").toUpperCase());
        let body = null;
        if (hasBody) {
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 64 * 1024) {
              res.writeHead(413, { "content-type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ error: { code: "payload_too_large", message: "Payload too large" } }));
              return;
            }
            chunks.push(chunk);
          }
          body = Buffer.concat(chunks);
        }
        const webRequest = new Request(`http://127.0.0.1${requestUrl.pathname}${requestUrl.search}`, {
          method: (req.method || "GET").toUpperCase(),
          headers,
          body: body && body.length ? body : undefined
        });
        let response;
        try {
          response = await handle({ request: webRequest });
        } catch (error) {
          if (error instanceof LocalBackendError) {
            response = new Response(JSON.stringify({ error: { code: error.code } }), {
              status: error.status,
              headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
            });
          } else {
            response = new Response(JSON.stringify({ error: { code: "internal_error" } }), {
              status: 500,
              headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
            });
          }
        }
        res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
        res.end(await response.text());
        return;
      }

      if ((req.method || "GET").toUpperCase() !== "GET" && (req.method || "GET").toUpperCase() !== "HEAD") {
        res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
        res.end("Method Not Allowed");
        return;
      }

      const relativePath = decodeURIComponent(requestUrl.pathname === "/" ? "/index.html" : requestUrl.pathname);
      const target = path.resolve(webRoot, `.${relativePath}`);
      if (!target.startsWith(webRoot + path.sep) && target !== webRoot) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }

      let data;
      try {
        data = await fs.readFile(target);
      } catch (error) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }
      const type = MIME[path.extname(target).toLowerCase()] || "application/octet-stream";
      res.writeHead(200, {
        "content-type": type,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff"
      });
      res.end((req.method || "GET").toUpperCase() === "HEAD" ? undefined : data);
    } catch (error) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end("Internal Server Error");
    }
  });
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  const port = Number(process.env.PORT || 4173);
  const host = process.env.HOST || "127.0.0.1";
  const staffToken = process.env.STAFF_TOKEN || randomBytes(18).toString("hex");
  const server = createLocalStore({ staffToken });
  server.listen(port, host, () => {
    console.log(`Campus Closet local runtime: http://${host}:${port}/`);
    console.log(`Shared inventory API: http://${host}:${port}/functions/v1/app/api/inventory`);
    if (!process.env.STAFF_TOKEN) {
      console.log("Local test STAFF_TOKEN (for this process only):");
      console.log(staffToken);
    }
  });
}
