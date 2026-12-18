import { readFile } from "node:fs/promises";

const resourceUri = "ui://campus-store-manager/main.html";
const DEFAULT_SITE_URL = "https://campus-closet-4b9lh5vryyh.qoder.website";
const VERSION = "0.2.0";

const appScript = (await readFile(new URL("./app.js", import.meta.url), "utf8")).replaceAll(
  "</script",
  "<\\/script"
);
const fontFiles = [
  ["Anton", "400", "anton-latin.woff2"],
  ["DM Sans", "400 700", "dm-sans-latin.woff2"],
  ["Instrument Serif", "400", "instrument-serif-italic-latin.woff2", "italic"],
  ["Space Mono", "700", "space-mono-bold-latin.woff2"]
];
const fontFaces = (
  await Promise.all(
    fontFiles.map(async ([family, weight, file, style = "normal"]) => {
      const bytes = await readFile(new URL(`./assets/fonts/${file}`, import.meta.url));
      return `@font-face { font-family: "${family}"; font-style: ${style}; font-weight: ${weight}; font-display: swap; src: url("data:font/woff2;base64,${bytes.toString("base64")}") format("woff2"); }`;
    })
  )
).join("\n");
const html = (await readFile(new URL("./app.html", import.meta.url), "utf8"))
  .replace("/* INLINE_FONTS */", () => fontFaces)
  .replace("/* APP_SCRIPT */", () => appScript);

function normalizeSiteBase(raw) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 500) return DEFAULT_SITE_URL;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return DEFAULT_SITE_URL;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return DEFAULT_SITE_URL;
  if (url.username || url.password || url.search || url.hash) return DEFAULT_SITE_URL;
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname)) {
    return DEFAULT_SITE_URL;
  }
  let pathname = url.pathname.replace(/\/+$/, "");
  for (const suffix of ["/admin.html", "/functions/v1/app/api", "/functions/v1/app"]) {
    if (pathname.endsWith(suffix)) pathname = pathname.slice(0, -suffix.length);
  }
  const base = `${url.origin}${pathname}`.replace(/\/+$/, "");
  return base || url.origin;
}

const siteBase = normalizeSiteBase(process.env.CAMPUS_SITE_URL);
const adminUrl = `${siteBase}/admin.html`;

let offersApps = false;
const emptySchema = { type: "object", properties: {}, additionalProperties: false };
const tools = [
  {
    name: "open_store_manager",
    title: "Campus Store Manager",
    description:
      "Open Campus Store Manager to launch the private Campus Closet inventory admin page in your default browser.",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { resourceUri, visibility: ["app"] },
      "qoder/ui": { entrypoints: [{ type: "global" }] }
    }
  }
];

function successResult(payload) {
  return {
    content: [
      {
        type: "text",
        text: `Manage Inventory opens ${payload.adminUrl} in your default browser.`
      }
    ],
    structuredContent: payload,
    isError: false
  };
}

function errorResult(code, message) {
  return {
    content: [{ type: "text", text: message }],
    structuredContent: { ok: false, error: { code, message } },
    isError: true
  };
}

function launcherPayload() {
  return {
    ok: true,
    siteUrl: siteBase,
    adminUrl
  };
}

function handleToolCall(name, args) {
  if (name !== "open_store_manager") {
    return errorResult("unknown_tool", "Unknown tool.");
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return errorResult("invalid_arguments", "Tool arguments must be an object.");
  }
  if (Object.keys(args).length > 0) {
    return errorResult("invalid_arguments", "This tool does not accept arguments.");
  }
  return successResult(launcherPayload());
}

const reply = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

function handle(request) {
  if (!request || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    reply({ id: null, error: { code: -32600, message: "Invalid request" } });
    return;
  }
  if (request.id === undefined) return;
  if (typeof request.id !== "string" && typeof request.id !== "number") {
    reply({ id: null, error: { code: -32600, message: "Invalid request identifier" } });
    return;
  }
  const { id, method, params = {} } = request;
  const fail = (code, message) => reply({ id, error: { code, message } });
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return fail(-32602, "Parameters must be an object");
  }

  switch (method) {
    case "initialize": {
      const mimeTypes = params.capabilities?.extensions?.["io.modelcontextprotocol/ui"]?.mimeTypes;
      offersApps = Array.isArray(mimeTypes) && mimeTypes.includes("text/html;profile=mcp-app");
      return reply({
        id,
        result: {
          protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(
            params.protocolVersion
          )
            ? params.protocolVersion
            : "2025-11-25",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "campus-store-manager", version: VERSION }
        }
      });
    }
    case "ping":
      return reply({ id, result: {} });
    case "tools/list":
      return reply({ id, result: { tools: offersApps ? tools : [] } });
    case "resources/list":
      return reply({
        id,
        result: {
          resources: [
            {
              uri: resourceUri,
              name: "Campus Store Manager",
              description: "Launcher for the private Campus Closet inventory admin page",
              mimeType: "text/html;profile=mcp-app"
            }
          ]
        }
      });
    case "resources/read": {
      if (params.uri !== resourceUri) return fail(-32602, "Resource not found");
      return reply({
        id,
        result: {
          contents: [
            {
              uri: params.uri,
              mimeType: "text/html;profile=mcp-app",
              text: html,
              _meta: {
                "qoder/ui": {
                  availableDisplayModes: ["inline", "fullscreen"],
                  preferredDisplayMode: "inline"
                }
              }
            }
          ]
        }
      });
    }
    case "tools/call": {
      const args = params.arguments ?? {};
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        return fail(-32602, "Tool arguments must be an object");
      }
      if (typeof params.name !== "string") return fail(-32602, "Tool name must be a string");
      reply({ id, result: handleToolCall(params.name, args) });
      return;
    }
    default:
      return fail(-32601, "Method not supported");
  }
}

const maxLineBytes = 64 * 1024;
let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  let end;
  while ((end = buffer.indexOf(10)) !== -1) {
    const line = buffer.subarray(0, end);
    buffer = buffer.subarray(end + 1);
    if (line.length > maxLineBytes) {
      process.stderr.write("Request exceeds the input limit\n");
      process.exit(1);
    }
    const text = line.toString("utf8").trim();
    if (!text) continue;
    try {
      handle(JSON.parse(text));
    } catch {
      reply({ id: null, error: { code: -32700, message: "Invalid JSON" } });
    }
  }
  if (buffer.length > maxLineBytes) {
    process.stderr.write("Request exceeds the input limit\n");
    process.exit(1);
  }
});
