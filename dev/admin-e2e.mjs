import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalStore } from "./local-server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "preview");
const CDP = process.env.CDP_URL || "http://127.0.0.1:9222";
const STAFF_TOKEN = "admin-local-test-token-2026";
const WRONG_TOKEN = "wrong-admin-token-2026";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
function check(name, condition, details = "") {
  results.push({ name, ok: !!condition, details });
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${details ? ` — ${details}` : ""}`);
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
        issues.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
      }
      if (msg.method === "Log.entryAdded" && ["error", "warning"].includes(msg.params.entry.level)) {
        issues.push(`log.${msg.params.entry.level} [${msg.params.entry.url || ""}]: ${msg.params.entry.text}`);
      }
    });
    ws.addEventListener("error", reject);
    ws.addEventListener("open", async () => {
      await send("Page.enable");
      await send("Runtime.enable");
      await send("Log.enable");
      await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false });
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

async function shot(cdp, name, fullPage = false) {
  let params = { format: "png", fromSurface: true };
  if (fullPage) {
    const metrics = await cdp.send("Page.getLayoutMetrics");
    const size = metrics.cssContentSize;
    params = {
      ...params,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 }
    };
  }
  const { data } = await cdp.send("Page.captureScreenshot", params);
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, name), Buffer.from(data, "base64"));
}

async function waitFor(predicate, label, timeout = 8000) {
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
}

const server = createLocalStore({
  staffToken: STAFF_TOKEN,
  identity: { user_id: "local-staff", name: "Local Staff", picture: null }
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const BASE = `http://127.0.0.1:${server.address().port}`;
const API = `${BASE}/functions/v1/app/api`;

async function api(pathName, { method = "GET", body, token } = {}) {
  const headers = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${API}${pathName}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  try {
    json = await res.json();
  } catch (error) {
    json = null;
  }
  return { status: res.status, body: json };
}

const ADMIN_STATE_EXPR = `(() => {
  const TOKEN = ${JSON.stringify(STAFF_TOKEN)};
  const q = (selector) => document.querySelector(selector);
  const qa = (selector) => [...document.querySelectorAll(selector)];
  const field = (card, name) => card.querySelector('[data-field="' + name + '"]');
  const storage = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    storage.push([key, localStorage.getItem(key)]);
  }
  for (let i = 0; i < sessionStorage.length; i += 1) {
    const key = sessionStorage.key(i);
    storage.push([key, sessionStorage.getItem(key)]);
  }
  return {
    authHidden: q("#authPanel").hidden,
    adminHidden: q("#adminPanel").hidden,
    authDisplay: getComputedStyle(q("#authPanel")).display,
    adminDisplay: getComputedStyle(q("#adminPanel")).display,
    productCards: qa("#productList [data-product-id]").length,
    products: qa("#productList [data-product-id]").map((card) => ({
      id: card.dataset.productId,
      title: card.querySelector(".product-title").textContent.trim(),
      meta: card.querySelector(".product-meta").textContent.trim(),
      pill: card.querySelector("[data-stock-pill]").textContent.trim(),
      level: card.querySelector("[data-stock-pill]").dataset.level,
      name: field(card, "name").value,
      colorName: field(card, "colorName").value,
      detail: field(card, "detail").value,
      price: field(card, "price").value,
      stock: field(card, "stock").value,
      nameInvalid: field(card, "name").getAttribute("aria-invalid") === "true",
      priceInvalid: field(card, "price").getAttribute("aria-invalid") === "true",
      stockInvalid: field(card, "stock").getAttribute("aria-invalid") === "true",
      status: card.querySelector("[data-status]").textContent.trim(),
      statusTone: card.querySelector("[data-status]").dataset.tone || ""
    })),
    statProducts: q("#statProducts").textContent.trim(),
    statUnits: q("#statUnits").textContent.trim(),
    statSoldOut: q("#statSoldOut").textContent.trim(),
    statLowNote: q("#statLowNote").textContent.trim(),
    adminSub: q("#adminSub").textContent.trim(),
    unlockError: q("#unlockError").textContent.trim(),
    unlockLabel: q("#unlockBtnLabel").textContent.trim(),
    unlockDisabled: q("#unlockBtn").disabled,
    tokenValue: q("#staffToken").value,
    tokenType: q("#staffToken").type,
    showToken: q("#showToken").checked,
    signedBadge: q("#signedInBadge").hidden ? "" : q("#signedInBadge").textContent.trim(),
    signedText: q("#signedInText").hidden ? "" : q("#signedInText").textContent.trim(),
    globalBanner: q("#globalBanner").hidden ? "" : q("#globalBanner").textContent.trim(),
    savedAt: q("#adminSub").textContent,
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    htmlHasToken: document.documentElement.outerHTML.includes(TOKEN),
    bodyHasToken: document.body.innerText.includes(TOKEN),
    storageHasToken: storage.some(([key, value]) => String(key).includes(TOKEN) || String(value || "").includes(TOKEN)),
    storageCount: storage.length,
    cookieHasToken: document.cookie.includes(TOKEN),
    apiCalls: (window.__apiCalls || []).slice()
  };
})()`;

const STOREFRONT_STATE_EXPR = `(() => {
  const cards = [...document.querySelectorAll(".product-card")].map((card) => ({
    id: card.dataset.productCard,
    name: card.querySelector(".product-name").textContent.trim(),
    price: card.querySelector(".price").textContent.trim(),
    meta: card.querySelector(".product-meta").textContent.replace(/\\s+/g, " ").trim(),
    stock: card.querySelector(".stock-pill").textContent.replace(/\\s+/g, " ").trim(),
    level: card.querySelector(".stock-pill").dataset.level,
    sold: card.classList.contains("is-sold"),
    buttonText: card.querySelector(".add-btn").textContent.replace(/\\s+/g, " ").trim(),
    buttonState: card.querySelector(".add-btn").dataset.state,
    buttonDisabled: card.querySelector(".add-btn").disabled
  }));
  return {
    cards,
    byId: Object.fromEntries(cards.map((card) => [card.id, card])),
    cartCount: document.querySelector("#headerCount").textContent.trim(),
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth
  };
})()`;

const admin = await createCdp();
const storefront = await createCdp();
try {
  console.log("--- Admin page locked state + server authorization ---");
  const adminHtml = await (await fetch(`${BASE}/admin.html`)).text();
  const adminJs = await (await fetch(`${BASE}/admin.js`)).text();
  const adminCss = await (await fetch(`${BASE}/admin.css`)).text();
  check(
    "admin page files contain no staff token value",
    !adminHtml.includes(STAFF_TOKEN) && !adminJs.includes(STAFF_TOKEN) && !adminCss.includes(STAFF_TOKEN)
  );

  const noTokenRead = await api("/staff/inventory");
  const wrongTokenRead = await api("/staff/inventory", { token: WRONG_TOKEN });
  check(
    "admin inventory read requires a valid staff bearer token on the server",
    noTokenRead.status === 401 && wrongTokenRead.status === 401 && !Array.isArray(noTokenRead.body) && !Array.isArray(wrongTokenRead.body)
  );
  const unauthorizedEdit = await api("/products/blue-hoodie", {
    method: "PUT",
    body: { name: "Hacked Hoodie", colorName: "Red", detail: "No", price: 1, stock: 99 }
  });
  const wrongTokenEdit = await api("/products/blue-hoodie", {
    method: "PUT",
    token: WRONG_TOKEN,
    body: { name: "Hacked Hoodie", colorName: "Red", detail: "No", price: 1, stock: 99 }
  });
  const publicAfterUnauthorized = await api("/inventory");
  const blueAfterUnauthorized = publicAfterUnauthorized.body.products.find((item) => item.id === "blue-hoodie");
  check(
    "unauthorized writes are rejected and leave inventory unchanged",
    unauthorizedEdit.status === 401 &&
      wrongTokenEdit.status === 401 &&
      blueAfterUnauthorized.name === "Blue Hoodie" &&
      blueAfterUnauthorized.price === 29 &&
      blueAfterUnauthorized.stock === 1
  );

  await admin.send("Page.navigate", { url: `${BASE}/admin.html` });
  await waitFor(async () => await admin.evaluate("document.readyState === 'complete' && Boolean(document.getElementById('unlockForm'))"), "admin page load");
  await waitFor(async () => (await admin.evaluate(ADMIN_STATE_EXPR)).signedBadge.includes("Local Staff"), "signed-in badge");
  await admin.evaluate(`(() => {
    window.__apiCalls = [];
    const originalFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.includes("/functions/v1/app/api")) {
        window.__apiCalls.push({
          url,
          method: (init && init.method) || "GET",
          body: init && typeof init.body === "string" ? init.body : "",
          headerNames: init && init.headers ? Object.keys(init.headers).map((key) => key.toLowerCase()) : []
        });
      }
      return originalFetch(input, init);
    };
    return true;
  })()`);

  let state = await admin.evaluate(ADMIN_STATE_EXPR);
  check(
    "locked admin page shows Qoder session identity but no inventory data",
    state.authHidden === false &&
      state.authDisplay !== "none" &&
      state.adminHidden === true &&
      state.adminDisplay === "none" &&
      state.productCards === 0 &&
      state.signedBadge === "Signed in · Local Staff" &&
      state.signedText === "Signed in to Qoder as Local Staff (local-staff)."
  );
  check("locked page has no stored token, cookie, or secret in DOM", state.storageCount === 0 && state.htmlHasToken === false && state.bodyHasToken === false && state.cookieHasToken === false);
  await shot(admin, "admin-locked-light.png", true);

  const setToken = async (value) => admin.evaluate(`(() => {
    const input = document.getElementById("staffToken");
    input.focus();
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("unlockForm").requestSubmit();
    return true;
  })()`);

  await setToken(WRONG_TOKEN);
  await waitFor(async () => (await admin.evaluate(ADMIN_STATE_EXPR)).unlockError.length > 0, "wrong-token error");
  state = await admin.evaluate(ADMIN_STATE_EXPR);
  check(
    "wrong staff token is rejected and leaves editing locked",
    state.unlockError.includes("wasn't accepted") &&
      state.adminHidden === true &&
      state.authHidden === false &&
      state.productCards === 0 &&
      state.tokenValue === "" &&
      state.tokenType === "password" &&
      state.showToken === false &&
      state.unlockLabel === "Unlock inventory" &&
      state.unlockDisabled === false
  );
  check(
    "wrong token is never stored or rendered",
    state.htmlHasToken === false &&
      !state.unlockError.includes(WRONG_TOKEN) &&
      state.apiCalls.length === 1 &&
      state.apiCalls[0].url.endsWith("/staff/session")
  );

  console.log("--- Authorized admin editing ---");
  await setToken(STAFF_TOKEN);
  await waitFor(async () => {
    const current = await admin.evaluate(ADMIN_STATE_EXPR);
    return current.adminHidden === false && current.productCards === 3;
  }, "unlocked inventory dashboard");
  state = await admin.evaluate(ADMIN_STATE_EXPR);
  const initialBlue = state.products.find((item) => item.id === "blue-hoodie");
  const initialGrey = state.products.find((item) => item.id === "grey-hoodie");
  const initialTote = state.products.find((item) => item.id === "tote-bag");
  check("unlocking visually replaces the auth panel with the dashboard", state.authDisplay === "none" && state.adminDisplay !== "none");
  check(
    "staff unlock loads the three shared products with initial values",
    initialBlue?.name === "Blue Hoodie" &&
      initialBlue?.colorName === "Cobalt blue" &&
      initialBlue?.detail === "Heavyweight fleece" &&
      initialBlue?.price === "29" &&
      initialBlue?.stock === "1" &&
      initialGrey?.stock === "4" &&
      initialTote?.stock === "0"
  );
  check(
    "dashboard summary and stock pills reflect live inventory",
    state.statProducts === "3" &&
      state.statUnits === "5" &&
      state.statSoldOut === "1" &&
      state.statLowNote === "1 low stock" &&
      initialBlue?.pill === "1 unit left" &&
      initialBlue?.level === "low" &&
      initialGrey?.pill === "4 units left" &&
      initialGrey?.level === "ok" &&
      initialTote?.pill === "Sold out" &&
      initialTote?.level === "out" &&
      state.adminSub.includes("3 products") &&
      state.adminSub.includes("SGD")
  );
  check(
    "unlock clears the token input and keeps the staff token out of DOM and storage",
    state.tokenValue === "" &&
      state.tokenType === "password" &&
      state.showToken === false &&
      state.htmlHasToken === false &&
      state.bodyHasToken === false &&
      state.storageHasToken === false &&
      state.storageCount === 0 &&
      state.cookieHasToken === false,
    `storage=${state.storageCount}`
  );
  check(
    "unlock calls only the server-verified session and staff inventory endpoints",
    state.apiCalls.length === 3 &&
      state.apiCalls[1].url.endsWith("/staff/session") &&
      state.apiCalls[2].url.endsWith("/staff/inventory") &&
      state.apiCalls.every(
        (call) =>
          call.method === "GET" &&
          !call.url.includes(STAFF_TOKEN) &&
          !call.body.includes(STAFF_TOKEN) &&
          call.headerNames.includes("x-staff-token") &&
          !call.headerNames.includes("authorization")
      )
  );

  await storefront.send("Page.navigate", { url: `${BASE}/` });
  await waitFor(async () => await storefront.evaluate("document.readyState === 'complete' && document.querySelectorAll('.product-card').length === 3"), "storefront load");
  await storefront.evaluate("document.fonts.ready.then(() => true)");
  let shop = await storefront.evaluate(STOREFRONT_STATE_EXPR);
  check(
    "storefront starts with the seeded catalog",
    shop.byId["blue-hoodie"].name === "Blue Hoodie" &&
      shop.byId["blue-hoodie"].price === "S$29" &&
      shop.byId["blue-hoodie"].stock === "1 left" &&
      shop.byId["tote-bag"].sold === true
  );

  const setField = async (id, field, value) => admin.evaluate(`(() => {
    const card = document.querySelector('#productList [data-product-id="' + ${JSON.stringify(id)} + '"]');
    const input = card.querySelector('[data-field="' + ${JSON.stringify(field)} + '"]');
    input.focus();
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  const submitProduct = async (id) => admin.evaluate(`(() => {
    const form = document.querySelector('#productList [data-product-id="' + ${JSON.stringify(id)} + '"] .product-form');
    form.requestSubmit();
    return true;
  })()`);
  const clickReset = async (id) => admin.evaluate(`(() => {
    document.querySelector('#productList [data-product-id="' + ${JSON.stringify(id)} + '"] [data-reset]').click();
    return true;
  })()`);

  const callsBeforeInvalid = (await admin.evaluate(ADMIN_STATE_EXPR)).apiCalls.length;
  await setField("blue-hoodie", "name", "");
  await setField("blue-hoodie", "stock", "-1");
  await setField("blue-hoodie", "price", "1.5");
  await submitProduct("blue-hoodie");
  await waitFor(async () => (await admin.evaluate(ADMIN_STATE_EXPR)).products.find((item) => item.id === "blue-hoodie").status.includes("Product name must be"), "client validation error");
  state = await admin.evaluate(ADMIN_STATE_EXPR);
  let blueForm = state.products.find((item) => item.id === "blue-hoodie");
  check(
    "invalid fields are blocked in the browser with inline errors",
    blueForm.nameInvalid === true &&
      blueForm.stockInvalid === true &&
      blueForm.priceInvalid === true &&
      blueForm.statusTone === "error" &&
      state.apiCalls.length === callsBeforeInvalid
  );
  await clickReset("blue-hoodie");
  state = await admin.evaluate(ADMIN_STATE_EXPR);
  blueForm = state.products.find((item) => item.id === "blue-hoodie");
  check("Reset restores saved values and clears validation state", blueForm.name === "Blue Hoodie" && blueForm.stock === "1" && blueForm.price === "29" && blueForm.nameInvalid === false && blueForm.status === "");

  await submitProduct("blue-hoodie");
  await waitFor(async () => (await admin.evaluate(ADMIN_STATE_EXPR)).products.find((item) => item.id === "blue-hoodie").status.includes("No changes"), "unchanged save no-op");
  state = await admin.evaluate(ADMIN_STATE_EXPR);
  check("saving unchanged values does not call the API", state.apiCalls.length === callsBeforeInvalid && state.products.find((item) => item.id === "blue-hoodie").status === "No changes to save.");
  await clickReset("blue-hoodie");

  const callsBeforeSave = state.apiCalls.length;
  await setField("blue-hoodie", "name", "Blue Hoodie Deluxe");
  await setField("blue-hoodie", "colorName", "Midnight cobalt");
  await setField("blue-hoodie", "detail", "Organic heavyweight fleece");
  await setField("blue-hoodie", "price", "35");
  await setField("blue-hoodie", "stock", "2");
  await submitProduct("blue-hoodie");
  await waitFor(async () => (await admin.evaluate(ADMIN_STATE_EXPR)).products.find((item) => item.id === "blue-hoodie").status.includes("Saved. The storefront updates"), "authorized save success");
  state = await admin.evaluate(ADMIN_STATE_EXPR);
  blueForm = state.products.find((item) => item.id === "blue-hoodie");
  const putCall = state.apiCalls[state.apiCalls.length - 1];
  check(
    "authorized save persists all edited details and stock",
    state.apiCalls.length === callsBeforeSave + 1 &&
      putCall.method === "PUT" &&
      putCall.url.endsWith("/products/blue-hoodie") &&
      JSON.parse(putCall.body).name === "Blue Hoodie Deluxe" &&
      JSON.parse(putCall.body).colorName === "Midnight cobalt" &&
      JSON.parse(putCall.body).detail === "Organic heavyweight fleece" &&
      JSON.parse(putCall.body).price === 35 &&
      JSON.parse(putCall.body).stock === 2 &&
      !putCall.body.includes(STAFF_TOKEN)
  );
  check(
    "dashboard updates summary, card text, and success status after save",
    blueForm.title === "Blue Hoodie Deluxe" &&
      blueForm.meta === "Midnight cobalt · Organic heavyweight fleece · S$35" &&
      blueForm.pill === "2 units left" &&
      blueForm.level === "low" &&
      blueForm.status === "Saved. The storefront updates within a few seconds." &&
      blueForm.statusTone === "ok" &&
      state.statUnits === "6" &&
      state.statSoldOut === "1" &&
      state.statLowNote === "1 low stock"
  );

  await storefront.send("Page.bringToFront");
  await waitFor(async () => {
    const current = await storefront.evaluate(STOREFRONT_STATE_EXPR);
    const blue = current.byId["blue-hoodie"];
    return blue.name === "Blue Hoodie Deluxe" && blue.price === "S$35" && blue.stock === "2 left";
  }, "storefront automatic refresh after edit", 14000);
  shop = await storefront.evaluate(STOREFRONT_STATE_EXPR);
  check(
    "storefront reflects edited name, price, detail, and stock without reload",
    shop.byId["blue-hoodie"].name === "Blue Hoodie Deluxe" &&
      shop.byId["blue-hoodie"].price === "S$35" &&
      shop.byId["blue-hoodie"].stock === "2 left" &&
      shop.byId["blue-hoodie"].meta.includes("Midnight cobalt") &&
      shop.byId["blue-hoodie"].meta.includes("Organic heavyweight fleece") &&
      shop.byId["blue-hoodie"].sold === false &&
      shop.byId["blue-hoodie"].buttonDisabled === false &&
      shop.byId["blue-hoodie"].buttonText.includes("Add to bag")
  );

  await setField("tote-bag", "stock", "5");
  await submitProduct("tote-bag");
  await waitFor(async () => (await admin.evaluate(ADMIN_STATE_EXPR)).products.find((item) => item.id === "tote-bag").status.includes("Saved. The storefront updates"), "tote restock save");
  state = await admin.evaluate(ADMIN_STATE_EXPR);
  check(
    "restocking the sold-out tote updates summary and unlocks the card",
    state.statUnits === "11" &&
      state.statSoldOut === "0" &&
      state.products.find((item) => item.id === "tote-bag").pill === "5 units left" &&
      state.products.find((item) => item.id === "tote-bag").level === "ok"
  );
  await storefront.send("Page.bringToFront");
  await waitFor(async () => {
    const current = await storefront.evaluate(STOREFRONT_STATE_EXPR);
    return current.byId["tote-bag"].stock === "5 left" && current.byId["tote-bag"].sold === false;
  }, "storefront tote refresh", 14000);
  shop = await storefront.evaluate(STOREFRONT_STATE_EXPR);
  check(
    "storefront turns the restocked tote from sold out into purchasable",
    shop.byId["tote-bag"].sold === false &&
      shop.byId["tote-bag"].stock === "5 left" &&
      shop.byId["tote-bag"].buttonDisabled === false &&
      shop.byId["tote-bag"].buttonText.includes("Add to bag")
  );

  await admin.send("Page.bringToFront");
  await admin.evaluate("window.scrollTo(0, 0); true");
  await sleep(150);
  await shot(admin, "admin-desktop-light.png", true);

  console.log("--- Mobile admin layout and lock flow ---");
  await admin.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(300);
  await admin.evaluate("window.scrollTo(0, 0); true");
  await sleep(100);
  state = await admin.evaluate(ADMIN_STATE_EXPR);
  check(
    "admin dashboard fits a 390px mobile viewport without horizontal overflow",
    state.scrollWidth <= state.clientWidth && state.productCards === 3 && state.adminHidden === false,
    `scroll=${state.scrollWidth} client=${state.clientWidth}`
  );
  await shot(admin, "admin-mobile-light.png", true);
  await admin.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false });
  await sleep(200);

  await admin.evaluate("document.getElementById('lockBtn').click()");
  await waitFor(async () => {
    const current = await admin.evaluate(ADMIN_STATE_EXPR);
    return current.authHidden === false && current.adminHidden === true;
  }, "admin lock");
  state = await admin.evaluate(ADMIN_STATE_EXPR);
  check(
    "Lock admin clears products, inputs, and token state",
    state.productCards === 0 &&
      state.authDisplay !== "none" &&
      state.adminDisplay === "none" &&
      state.tokenValue === "" &&
      state.tokenType === "password" &&
      state.unlockError === "" &&
      state.unlockLabel === "Unlock inventory" &&
      state.htmlHasToken === false &&
      state.storageHasToken === false &&
      state.cookieHasToken === false
  );
  check(
    "admin API calls never carry the staff token in URLs or bodies",
    state.apiCalls.every((call) => !call.url.includes(STAFF_TOKEN) && !call.body.includes(STAFF_TOKEN))
  );

  await admin.evaluate("location.reload(); true");
  await sleep(250);
  await waitFor(async () => await admin.evaluate("document.readyState === 'complete' && Boolean(document.getElementById('unlockForm'))"), "reloaded locked admin");
  state = await admin.evaluate(ADMIN_STATE_EXPR);
  check("reloading after lock requires staff unlock again", state.authHidden === false && state.authDisplay !== "none" && state.adminDisplay === "none" && state.productCards === 0);

  const lockedAttempt = await api("/products/blue-hoodie", {
    method: "PUT",
    body: { name: "Locked Hack", colorName: "Red", detail: "No", price: 1, stock: 99 }
  });
  const finalInventory = await api("/inventory");
  const finalBlue = finalInventory.body.products.find((item) => item.id === "blue-hoodie");
  const finalTote = finalInventory.body.products.find((item) => item.id === "tote-bag");
  check(
    "locked/unauthorized write cannot overwrite saved inventory",
    lockedAttempt.status === 401 &&
      finalBlue.name === "Blue Hoodie Deluxe" &&
      finalBlue.price === 35 &&
      finalBlue.stock === 2 &&
      finalTote.stock === 5
  );
  check(
    "public API exposes saved edits for the storefront",
    finalInventory.status === 200 && finalInventory.body.products.length === 3
  );

  const expected401 = admin.issues.filter((item) => item.startsWith("log.error") && item.includes("/functions/v1/app/api/staff/session") && item.includes("status of 401"));
  const unexpectedAdminIssues = admin.issues.filter((item) => !expected401.includes(item));
  check("only the intentional wrong-token 401 is logged as a network error", expected401.length === 1 && unexpectedAdminIssues.length === 0, admin.issues.join(" | "));
  check("storefront browser session logs no console errors or exceptions", storefront.issues.length === 0, storefront.issues.join(" | "));
} catch (error) {
  console.error(`\nAdmin E2E crashed: ${error.stack || error.message}`);
  results.push({ name: "admin E2E completed", ok: false, details: error.message });
} finally {
  await admin.close();
  await storefront.close();
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} admin E2E checks passed`);
if (failed.length) {
  console.log("\nFailures:");
  for (const item of failed) console.log(` - ${item.name}${item.details ? ` — ${item.details}` : ""}`);
  process.exitCode = 1;
}
