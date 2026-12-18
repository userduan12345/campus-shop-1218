import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createLocalStore } from "./local-server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_DIR = path.join(ROOT, "campus-store-manager");
const SERVER_PATH = path.join(PLUGIN_DIR, "server.mjs");
const OUT = path.join(ROOT, "preview");
const CDP = process.env.CDP_URL || "http://127.0.0.1:9222";
const STAFF_TOKEN = "plugin-local-test-token-2026";
const WRONG_TOKEN = "wrong-plugin-token-2026";
const RESOURCE_URI = "ui://campus-store-manager/main.html";
const DEFAULT_SITE_URL = "https://campus-closet-4b9lh5vryyh.qoder.website";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SEED = [
  { id: "blue-hoodie", no: "01", name: "Blue Hoodie", color_name: "Cobalt blue", detail: "Heavyweight fleece", price: 29, stock: 1, art: "blue", art_label: "Cobalt blue hoodie", stage_class: "stage-butter", swatch: "#3e6bff", sort_order: 1 },
  { id: "grey-hoodie", no: "02", name: "Grey Hoodie", color_name: "Stone grey", detail: "Heavyweight fleece", price: 29, stock: 4, art: "grey", art_label: "Stone grey hoodie", stage_class: "stage-orange", swatch: "#b9bcb6", sort_order: 2 },
  { id: "tote-bag", no: "03", name: "Tote Bag", color_name: "Natural canvas", detail: "Thick cotton tote", price: 9, stock: 0, art: "tote", art_label: "Natural canvas campus tote bag", stage_class: "stage-mint", swatch: "#e2cda4", sort_order: 3 }
];

const results = [];
function check(name, condition, details = "") {
  results.push({ name, ok: !!condition, details });
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${details ? ` — ${details}` : ""}`);
}

async function startStore(port = 0) {
  const server = createLocalStore({ staffToken: STAFF_TOKEN, seed: SEED });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const actualPort = server.address().port;
  return {
    server,
    port: actualPort,
    baseUrl: `http://127.0.0.1:${actualPort}`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

class McpClient {
  constructor(envOverrides = {}) {
    const env = { ...process.env };
    delete env.CAMPUS_INVENTORY_URL;
    delete env.CAMPUS_STAFF_TOKEN;
    delete env.CAMPUS_SITE_URL;
    Object.assign(env, envOverrides);
    this.proc = spawn(process.execPath, [SERVER_PATH], { cwd: PLUGIN_DIR, env, stdio: ["pipe", "pipe", "pipe"] });
    this.seq = 0;
    this.pending = new Map();
    this.stderr = "";
    this.buffer = "";
    this.allResponses = [];
    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
    });
    this.proc.stdout.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");
      let index;
      while ((index = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          continue;
        }
        if (message.id !== undefined && this.pending.has(message.id)) {
          const entry = this.pending.get(message.id);
          this.pending.delete(message.id);
          clearTimeout(entry.timer);
          this.allResponses.push(message);
          if (message.error) entry.reject(new Error(message.error.message));
          else entry.resolve(message.result);
        }
      }
    });
    this.proc.on("exit", (code) => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`Plugin server exited (${code}): ${this.stderr.slice(0, 300)}`));
      }
      this.pending.clear();
    });
  }

  request(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}`));
      }, 8000);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  close() {
    try {
      this.proc.kill();
    } catch (error) {
      // ignore
    }
  }
}

const APP_CAPABILITIES = {
  extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } }
};

async function initializeClient(client, protocolVersion = "2025-11-25", capabilities = APP_CAPABILITIES) {
  return client.request("initialize", {
    protocolVersion,
    capabilities,
    clientInfo: { name: "plugin-tests", version: "1.0.0" }
  });
}

async function callTool(client, name, args = {}) {
  return client.request("tools/call", { name, arguments: args });
}

async function readResource(client) {
  return client.request("resources/read", { uri: RESOURCE_URI });
}

async function runServerTests() {
  console.log("\n--- Plugin server protocol + launcher metadata ---");
  const client = new McpClient();
  try {
    const init = await initializeClient(client);
    check(
      "initialize negotiates protocol and identifies version 0.2.0",
      init.protocolVersion === "2025-11-25" && init.serverInfo?.name === "campus-store-manager" && init.serverInfo?.version === "0.2.0"
    );

    const listed = await client.request("tools/list", {});
    const names = listed.tools.map((tool) => tool.name);
    check("tools/list exposes only the launcher tool", names.length === 1 && names[0] === "open_store_manager", names.join(", "));
    const openTool = listed.tools.find((tool) => tool.name === "open_store_manager");
    check(
      "open_store_manager is an app-only global entrypoint",
      openTool?._meta?.ui?.resourceUri === RESOURCE_URI &&
        openTool?._meta?.ui?.visibility?.join(",") === "app" &&
        openTool?._meta?.["qoder/ui"]?.entrypoints?.[0]?.type === "global"
    );
    check("launcher tool is annotated read-only", openTool?.annotations?.readOnlyHint === true);
    check(
      "no inventory API tools remain on the plugin server",
      !["get_inventory", "configure_connection", "sell_one", "restock_product", "set_stock"].some((name) => names.includes(name))
    );

    const resources = await client.request("resources/list", {});
    const resource = resources.resources.find((item) => item.uri === RESOURCE_URI);
    check("resources/list advertises the MCP App HTML resource", resource?.mimeType === "text/html;profile=mcp-app");

    const read = await readResource(client);
    const html = read.contents[0].text;
    const meta = read.contents[0]._meta?.["qoder/ui"];
    check(
      "resource HTML prefers inline mode with fullscreen available",
      read.contents[0].mimeType === "text/html;profile=mcp-app" &&
        meta?.preferredDisplayMode === "inline" &&
        meta?.availableDisplayModes?.includes("inline") &&
        meta?.availableDisplayModes?.includes("fullscreen")
    );
    check(
      "resource HTML inlines fonts and launcher script without placeholders",
      html.includes("@font-face") &&
        html.includes("Anton") &&
        html.includes("Campus Store Manager") &&
        html.includes("Manage Inventory") &&
        !html.includes("/* INLINE_FONTS */") &&
        !html.includes("/* APP_SCRIPT */") &&
        !html.includes("/* APP_ART */") &&
        !html.includes("CampusStoreArt")
    );
    check(
      "resource HTML contains no token value, secret env name, or store API paths",
      !html.includes(STAFF_TOKEN) &&
        !html.includes(WRONG_TOKEN) &&
        !html.includes("STAFF_TOKEN") &&
        !html.includes("CAMPUS_INVENTORY_URL") &&
        !html.includes("CAMPUS_STAFF_TOKEN") &&
        !html.includes("/functions/v1")
    );

    const plain = new McpClient();
    try {
      await initializeClient(plain, "2025-06-18", {});
      const plainTools = (await plain.request("tools/list", {})).tools;
      check("non-App hosts receive no launcher entrypoint", Array.isArray(plainTools) && plainTools.length === 0);
    } finally {
      plain.close();
    }

    const opened = await callTool(client, "open_store_manager", {});
    check(
      "open_store_manager returns the published private site admin URL",
      opened.isError === false &&
        opened.structuredContent?.ok === true &&
        opened.structuredContent?.siteUrl === DEFAULT_SITE_URL &&
        opened.structuredContent?.adminUrl === `${DEFAULT_SITE_URL}/admin.html` &&
        opened.content?.[0]?.text.includes(`${DEFAULT_SITE_URL}/admin.html`)
    );
    check("launcher result never includes a staff token", !JSON.stringify(opened).includes(STAFF_TOKEN) && !JSON.stringify(opened).includes(WRONG_TOKEN));

    const extra = await callTool(client, "open_store_manager", { staffToken: WRONG_TOKEN });
    check(
      "launcher rejects unexpected arguments and never echoes them",
      extra.isError === true &&
        extra.structuredContent?.error?.code === "invalid_arguments" &&
        !JSON.stringify(extra).includes(WRONG_TOKEN)
    );
    const unknown = await callTool(client, "configure_connection", { siteUrl: "http://127.0.0.1:1", staffToken: WRONG_TOKEN });
    check(
      "removed inventory tools are rejected",
      unknown.isError === true && unknown.structuredContent?.error?.code === "unknown_tool" && !JSON.stringify(unknown).includes(WRONG_TOKEN)
    );

    const serverSource = fs.readFileSync(SERVER_PATH, "utf8");
    const pageSource = fs.readFileSync(path.join(PLUGIN_DIR, "app.js"), "utf8");
    check(
      "plugin server has no network or staff-token handling code",
      !/\bfetch\s*\(/.test(serverSource) &&
        !/node:https?|undici/.test(serverSource) &&
        !serverSource.includes("STAFF_TOKEN") &&
        !serverSource.includes("Authorization")
    );
    check(
      "launcher page script has no network, cookie, storage, or token code",
      !/\bfetch\s*\(/.test(pageSource) &&
        !/XMLHttpRequest|localStorage|sessionStorage|document\.cookie|Authorization|STAFF_TOKEN|staffToken/i.test(pageSource)
    );
    check(
      "plugin responses and stderr contain no staff token",
      !client.allResponses.some((message) => JSON.stringify(message).includes(STAFF_TOKEN)) &&
        !client.stderr.includes(STAFF_TOKEN) &&
        !client.stderr.includes(WRONG_TOKEN)
    );
  } finally {
    client.close();
  }

  console.log("\n--- CAMPUS_SITE_URL override + no network calls ---");
  let hits = 0;
  const watcher = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unexpected plugin request" }));
  });
  await new Promise((resolve) => watcher.listen(0, "127.0.0.1", resolve));
  const watcherBase = `http://127.0.0.1:${watcher.address().port}`;
  const overrideClient = new McpClient({ CAMPUS_SITE_URL: `${watcherBase}/admin.html` });
  const invalidClient = new McpClient({ CAMPUS_SITE_URL: "http://example.com" });
  try {
    await initializeClient(overrideClient);
    const overrideOpen = await callTool(overrideClient, "open_store_manager", {});
    check(
      "CAMPUS_SITE_URL override normalizes to the site base and admin page",
      overrideOpen.structuredContent?.siteUrl === watcherBase &&
        overrideOpen.structuredContent?.adminUrl === `${watcherBase}/admin.html`,
      JSON.stringify(overrideOpen.structuredContent)
    );
    await sleep(200);
    check("plugin server never calls the site API directly", hits === 0, `hits=${hits}`);

    await initializeClient(invalidClient);
    const fallbackOpen = await callTool(invalidClient, "open_store_manager", {});
    check(
      "invalid remote HTTP override falls back to the published HTTPS site",
      fallbackOpen.structuredContent?.adminUrl === `${DEFAULT_SITE_URL}/admin.html`
    );
    await sleep(100);
    check("invalid override triggers no network call", hits === 0, `hits=${hits}`);
  } finally {
    overrideClient.close();
    invalidClient.close();
    await new Promise((resolve) => watcher.close(resolve));
  }
}

const HARNESS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<title>Plugin UI Test Host</title>
<style>
html, body { margin: 0; padding: 0; background: #f3ecdd; }
#appFrame { display: block; width: 100%; height: 1200px; border: 0; }
</style>
</head>
<body>
<iframe id="appFrame" src="/app.html" title="Campus Store Manager"></iframe>
<script>
(function () {
  const frame = document.getElementById("appFrame");
  const log = { requests: [], notifications: [], sizes: [], links: [] };
  const hostState = { theme: "light", displayMode: "inline" };
  window.__hostLog = log;
  window.__hostState = hostState;
  async function callBridge(method, params) {
    const res = await fetch("/bridge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data && data.error ? data.error.message : "bridge failed");
    return data.result;
  }
  window.__hostPost = function (message) {
    frame.contentWindow.postMessage(message, "*");
  };
  window.__setTheme = function (theme) {
    hostState.theme = theme;
    frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: Object.assign({}, hostState) }, "*");
  };
  window.__setDisplayMode = function (displayMode) {
    hostState.displayMode = displayMode;
    frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: Object.assign({}, hostState) }, "*");
  };
  window.addEventListener("message", function (event) {
    if (event.source !== frame.contentWindow) return;
    const msg = event.data;
    if (!msg || msg.jsonrpc !== "2.0") return;
    if (typeof msg.method === "string") {
      if (msg.id === undefined) {
        log.notifications.push(msg.method);
        if (msg.method === "ui/notifications/size-changed") log.sizes.push(msg.params);
        if (msg.method === "ui/notifications/initialized") {
          callBridge("tools/call", { name: "open_store_manager", arguments: {} }).then(function (result) {
            frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: result }, "*");
          }).catch(function () {});
        }
        return;
      }
      log.requests.push({
        method: msg.method,
        name: msg.params && msg.params.name,
        args: msg.params && msg.params.arguments,
        url: msg.params && msg.params.url
      });
      if (msg.method === "ui/initialize") {
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2026-01-26",
            hostCapabilities: { serverTools: true, openLinks: {} },
            hostContext: Object.assign({}, hostState)
          }
        }, "*");
      } else if (msg.method === "tools/call") {
        callBridge("tools/call", msg.params).then(function (result) {
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: result }, "*");
        }).catch(function (error) {
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: error.message } }, "*");
        });
      } else if (msg.method === "ui/open-link") {
        log.links.push(msg.params && msg.params.url);
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
      } else if (msg.method === "ping") {
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
      } else {
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not supported" } }, "*");
      }
      return;
    }
  });
})();
</script>
</body>
</html>`;

async function startHarness(pluginHtml, client) {
  const server = http.createServer(async (req, res) => {
    try {
      const requestUrl = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && (requestUrl.pathname === "/" || requestUrl.pathname === "/app.html" || requestUrl.pathname === "/standalone.html")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(requestUrl.pathname === "/" ? HARNESS_HTML : pluginHtml);
        return;
      }
      if (req.method === "GET" && requestUrl.pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "POST" && requestUrl.pathname === "/bridge") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const result = await client.request(body.method, body.params);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ result }));
        return;
      }
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

function createCdp() {
  return new Promise(async (resolve, reject) => {
    let target;
    try {
      target = await (await fetch(`${CDP}/json/new?about:blank`, { method: "PUT" })).json();
    } catch (error) {
      reject(new Error(`Cannot connect to headless Chrome at ${CDP}: ${error.message}`));
      return;
    }
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    const pending = new Map();
    const issues = [];
    let seq = 0;
    const send = (method, params = {}) => new Promise((resolveSend, rejectSend) => {
      const id = ++seq;
      pending.set(id, { resolve: resolveSend, reject: rejectSend });
      ws.send(JSON.stringify({ id, method, params }));
    });
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id) {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") issues.push(`exception: ${msg.params.exceptionDetails.text}`);
      if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        issues.push(`console.error: ${msg.params.args.map((entry) => entry.value ?? entry.description).join(" ")}`);
      }
      if (msg.method === "Log.entryAdded" && ["error", "warning"].includes(msg.params.entry.level)) {
        issues.push(`log.${msg.params.entry.level}: ${msg.params.entry.text}`);
      }
    });
    ws.addEventListener("error", reject);
    ws.addEventListener("open", async () => {
      await send("Page.enable");
      await send("Runtime.enable");
      await send("Log.enable");
      await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
      resolve({
        target,
        ws,
        send,
        issues,
        async evaluate(expression) {
          const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
          if (result.exceptionDetails) {
            throw new Error(`Evaluation failed: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`);
          }
          return result.result.value;
        },
        async close() {
          ws.close();
          try {
            await fetch(`${CDP}/json/close/${target.id}`);
          } catch (error) {
            // ignore
          }
        }
      });
    });
  });
}

const UI_STATE_EXPR = `(() => {
  const frame = document.getElementById("appFrame");
  const doc = frame && frame.contentDocument;
  if (!doc) return null;
  const q = (selector) => doc.querySelector(selector);
  const qa = (selector) => [...doc.querySelectorAll(selector)];
  const btn = q("#manageBtn");
  const hero = q(".hero-card");
  const rootStyle = doc.defaultView.getComputedStyle(doc.documentElement);
  return {
    title: doc.title,
    theme: doc.documentElement.dataset.theme || "",
    siteUrl: q("#siteUrl") ? q("#siteUrl").textContent : "",
    siteUrlTitle: q("#siteUrl") ? q("#siteUrl").title : "",
    manageLabel: q("#manageBtnLabel") ? q("#manageBtnLabel").textContent : "",
    manageDisabled: btn ? btn.disabled : null,
    manageBusy: btn ? btn.getAttribute("aria-busy") : null,
    manageVisible: btn ? btn.getBoundingClientRect().height > 0 && btn.getBoundingClientRect().width > 0 : false,
    manageWidth: btn ? Math.round(btn.getBoundingClientRect().width) : 0,
    manageBackground: btn ? doc.defaultView.getComputedStyle(btn).backgroundColor : "",
    manageColor: btn ? doc.defaultView.getComputedStyle(btn).color : "",
    launchStatus: q("#launchStatus") ? q("#launchStatus").textContent : "",
    launchErrorHidden: q("#launchError") ? q("#launchError").hidden : null,
    launchErrorText: q("#launchError") ? q("#launchError").textContent : "",
    facts: qa(".facts li").map((item) => item.textContent.replace(/\\s+/g, " ").trim()),
    heroBackground: hero ? doc.defaultView.getComputedStyle(hero).backgroundColor : "",
    bodyBackground: doc.defaultView.getComputedStyle(doc.body).backgroundColor,
    bodyFont: doc.defaultView.getComputedStyle(doc.body).fontFamily,
    heroFont: q(".hero-title") ? doc.defaultView.getComputedStyle(q(".hero-title")).fontFamily : "",
    brandFont: q(".brand-name") ? doc.defaultView.getComputedStyle(q(".brand-name")).fontFamily : "",
    themePaper: rootStyle.getPropertyValue("--paper").trim(),
    fontsStatus: doc.fonts ? doc.fonts.status : "",
    scrollWidth: doc.documentElement.scrollWidth,
    clientWidth: doc.documentElement.clientWidth,
    storageCount: doc.defaultView.localStorage.length + doc.defaultView.sessionStorage.length,
    cookie: doc.cookie,
    pageHeight: q(".page") ? Math.ceil(q(".page").getBoundingClientRect().height) : 0
  };
})()`;

async function saveScreenshot(cdp, name) {
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, name), Buffer.from(shot.data, "base64"));
}

async function runUiTests() {
  console.log("\n--- Plugin launcher UI inside simulated Qoder host ---");
  const store = await startStore();
  const client = new McpClient({ CAMPUS_SITE_URL: store.baseUrl });
  await initializeClient(client);
  const read = await readResource(client);
  const pluginHtml = read.contents[0].text;
  const harness = await startHarness(pluginHtml, client);
  const cdp = await createCdp();
  const rawResponses = [];
  const originalRequest = client.request.bind(client);
  client.request = async (method, params) => {
    const result = await originalRequest(method, params);
    rawResponses.push(JSON.stringify(result));
    return result;
  };

  const evaluate = (expression) => cdp.evaluate(expression);
  const uiState = () => evaluate(UI_STATE_EXPR);
  const hostLog = () => evaluate("window.__hostLog");
  const waitFor = async (predicate, label, timeout = 8000) => {
    const start = Date.now();
    let lastError;
    while (Date.now() - start < timeout) {
      try {
        if (await predicate()) return true;
      } catch (error) {
        lastError = error;
      }
      await sleep(120);
    }
    throw new Error(`Timed out waiting for ${label}${lastError ? ` (${lastError.message})` : ""}`);
  };

  try {
    await cdp.send("Page.navigate", { url: `${harness.baseUrl}/` });
    await waitFor(async () => {
      const state = await uiState();
      return state && state.manageDisabled === false && state.siteUrl === store.baseUrl;
    }, "ready launcher");
    await evaluate("document.getElementById('appFrame').contentDocument.fonts.ready.then(() => true)");

    let state = await uiState();
    const initialLog = await hostLog();
    check("launcher renders with the published site label", state.title === "Campus Store Manager" && state.siteUrl === store.baseUrl && state.siteUrlTitle === store.baseUrl);
    check("Manage Inventory button is visible, enabled, and exact", state.manageVisible && state.manageDisabled === false && state.manageLabel === "Manage Inventory");
    check("status line shows the launcher is ready", state.launchStatus.includes("Ready") && state.launchErrorHidden === true && state.launchErrorText === "");
    check("three security facts explain the launcher boundary", state.facts.length === 3 && state.facts.some((fact) => fact.includes("No secrets here")) && state.facts.some((fact) => fact.includes("Server checks the staff token")));
    check(
      "inline launch emits a valid size notification",
      initialLog.notifications.includes("ui/notifications/initialized") &&
        initialLog.sizes.length >= 1 &&
        initialLog.sizes.every((size) => size.width > 0 && size.height > 0)
    );
    check(
      "launcher requests only initialization and the launcher tool before click",
      initialLog.requests.every((request) => request.method === "ui/initialize" || (request.method === "tools/call" && request.name === "open_store_manager" && Object.keys(request.args || {}).length === 0)) &&
        !initialLog.requests.some((request) => request.method === "ui/open-link")
    );
    check("page has no cookie or local/session storage state", state.storageCount === 0 && state.cookie === "");
    check("embedded brand fonts load inside the plugin", state.bodyFont.includes("DM Sans") && state.heroFont.includes("Anton") && state.brandFont.includes("Anton") && state.fontsStatus === "loaded");
    await saveScreenshot(cdp, "plugin-launcher-desktop-light.png");

    await evaluate("document.getElementById('appFrame').contentDocument.getElementById('manageBtn').click()");
    await waitFor(async () => (await hostLog()).links.length === 1, "ui/open-link request");
    let log = await hostLog();
    state = await uiState();
    const expectedUrl = `${store.baseUrl}/admin.html`;
    check("clicking Manage Inventory asks the host to open the admin page", log.requests.filter((request) => request.method === "ui/open-link").length === 1 && log.links[0] === expectedUrl && log.requests.find((request) => request.method === "ui/open-link").url === expectedUrl, log.links[0]);
    check("launch success updates status and re-enables the button", state.launchStatus.includes("Admin opened in your default browser") && state.launchErrorHidden === true && state.manageDisabled === false && state.manageBusy === "false" && state.manageLabel === "Manage Inventory");
    check(
      "launcher requests carry no staff token or credentials",
      log.requests.every((request) => !JSON.stringify(request).includes(STAFF_TOKEN) && !JSON.stringify(request).includes(WRONG_TOKEN)) &&
        !JSON.stringify(log).includes("staffToken")
    );
    const hostResources = await evaluate("performance.getEntriesByType('resource').map((entry) => entry.name)");
    check(
      "plugin page makes no direct request to the private site or its API",
      !hostResources.some((url) => url.includes(store.baseUrl) || url.includes("/functions/v1")),
      hostResources.filter((url) => url.includes(store.baseUrl) || url.includes("/functions/v1")).join(", ")
    );

    await evaluate("document.getElementById('appFrame').contentDocument.getElementById('manageBtn').click()");
    await waitFor(async () => (await hostLog()).links.length === 2, "second ui/open-link request");
    log = await hostLog();
    state = await uiState();
    check("Manage Inventory can be clicked again and opens the same admin URL", log.links[1] === expectedUrl && state.manageDisabled === false && state.launchStatus.includes("Admin opened in your default browser"));

    await evaluate("window.__setTheme('dark')");
    await waitFor(async () => (await uiState()).theme === "dark", "dark host theme");
    state = await uiState();
    check("dark host theme updates the launcher surface", state.themePaper === "#161512" && state.bodyBackground === "rgb(22, 21, 18)" && state.manageDisabled === false);
    check("dark launcher button keeps high-contrast ink on paper", state.manageBackground === "rgb(243, 236, 221)" && state.manageColor === "rgb(22, 21, 18)", `bg=${state.manageBackground} color=${state.manageColor}`);
    await saveScreenshot(cdp, "plugin-launcher-desktop-dark.png");
    await evaluate("window.__setTheme('light')");
    await waitFor(async () => (await uiState()).theme === "light", "light host theme");

    const sizesBefore = (await hostLog()).sizes.length;
    await evaluate("window.__setDisplayMode('fullscreen')");
    await sleep(200);
    const sizesFullscreen = (await hostLog()).sizes.length;
    await evaluate("window.__setDisplayMode('inline')");
    await waitFor(async () => (await hostLog()).sizes.length > sizesFullscreen, "inline size update after display change");
    check("size notifications stop in fullscreen and resume in inline mode", sizesFullscreen === sizesBefore && (await hostLog()).sizes.at(-1).height > 0);

    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(250);
    state = await uiState();
    check("mobile 390px layout fits without horizontal overflow", state.scrollWidth <= state.clientWidth && state.manageVisible && state.manageWidth <= state.clientWidth && state.siteUrl === store.baseUrl, `scroll=${state.scrollWidth} client=${state.clientWidth}`);
    await saveScreenshot(cdp, "plugin-launcher-mobile-light.png");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 360, height: 780, deviceScaleFactor: 2, mobile: true });
    await sleep(200);
    state = await uiState();
    check("narrow 360px layout still fits", state.scrollWidth <= state.clientWidth && state.manageDisabled === false, `scroll=${state.scrollWidth} client=${state.clientWidth}`);

    const standalone = await createCdp();
    try {
      await standalone.send("Page.navigate", { url: `${harness.baseUrl}/standalone.html` });
      await waitFor(async () => (await standalone.evaluate("document.readyState === 'complete' && Boolean(document.getElementById('manageBtn'))")), "standalone page load");
      const solo = await standalone.evaluate(`(() => ({
        disabled: document.getElementById("manageBtn").disabled,
        siteUrl: document.getElementById("siteUrl").textContent,
        status: document.getElementById("launchStatus").textContent,
        error: document.getElementById("launchError").textContent
      }))()`);
      check("standalone page disables the launcher and asks for Qoder", solo.disabled === true && solo.siteUrl === "Open inside Qoder" && solo.status.includes("Open Campus Store Manager inside Qoder") && !solo.error);
      check("standalone page produces no console errors", standalone.issues.length === 0, standalone.issues.join(" | "));
    } finally {
      await standalone.close();
    }

    check("launcher UI produces no console errors or exceptions", cdp.issues.length === 0, cdp.issues.join(" | "));
    check(
      "tool results and launcher HTML never contain a staff token",
      !rawResponses.some((text) => text.includes(STAFF_TOKEN) || text.includes(WRONG_TOKEN)) &&
        !pluginHtml.includes(STAFF_TOKEN) &&
        !pluginHtml.includes("STAFF_TOKEN") &&
        !JSON.stringify(log).includes(STAFF_TOKEN)
    );
  } finally {
    await cdp.close();
    await harness.close();
    client.close();
    await store.close();
  }
}

try {
  await runServerTests();
  await runUiTests();
} catch (error) {
  console.error(`\nTest run crashed: ${error.stack || error.message}`);
  results.push({ name: "test run completed", ok: false, details: error.message });
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} plugin checks passed`);
if (failed.length) {
  console.log("\nFailures:");
  for (const item of failed) console.log(` - ${item.name}${item.details ? ` — ${item.details}` : ""}`);
  process.exitCode = 1;
}
