import fs from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = process.env.BASE_URL || "http://127.0.0.1:4173/";
const CDP = process.env.CDP_URL || "http://127.0.0.1:9222";
const STAFF_TOKEN = process.env.STAFF_TOKEN || "campus-local-test-token-2026";
const OUT = fileURLToPath(new URL("../preview/", import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const target = await (await fetch(`${CDP}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener("open", resolve, { once: true });
  ws.addEventListener("error", reject, { once: true });
});

let seq = 0;
const pending = new Map();
const issues = [];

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
    issues.push(`log.${msg.params.entry.level}: ${msg.params.entry.text}`);
  }
});

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const result = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true
  });
  if (result.exceptionDetails) {
    throw new Error(`Evaluation failed: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`);
  }
  return result.result.value;
}

async function waitFor(predicate, { timeout = 7000, interval = 120, label = "condition" } = {}) {
  const start = Date.now();
  let lastError;
  while (Date.now() - start < timeout) {
    try {
      if (await predicate()) return true;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? ` (${lastError.message})` : ""}`);
}

const waitForCards = () => waitFor(async () => {
  const ready = await evaluate(`document.readyState === "complete" && document.querySelectorAll(".product-card").length === 3`);
  return ready;
}, { label: "three live product cards" });

async function waitForReady(extra = 350) {
  await waitForCards();
  await evaluate(`document.fonts.ready.then(() => true)`);
  await sleep(extra);
}

async function navigate(url = BASE, fresh = false) {
  if (fresh) {
    await send("Page.navigate", { url });
    await waitForCards();
    await evaluate(`localStorage.clear(); location.reload(); true`);
    await waitForReady();
  } else {
    await send("Page.navigate", { url });
    await waitForReady();
  }
}

async function reload() {
  await evaluate(`location.reload(); true`);
  await sleep(250);
  await waitForReady();
}

async function shot(name, fullPage = false) {
  let params = { format: "png", fromSurface: true };
  if (fullPage) {
    const metrics = await send("Page.getLayoutMetrics");
    const size = metrics.cssContentSize;
    params = {
      ...params,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 }
    };
  }
  const { data } = await send("Page.captureScreenshot", params);
  const buf = Buffer.from(data, "base64");
  fs.writeFileSync(`${OUT}/${name}`, buf);
  return `${name} (${Math.round(buf.length / 1024)} KB)`;
}

const results = [];
function check(name, condition, details = "") {
  results.push({ name, ok: !!condition, details });
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${details ? ` — ${details}` : ""}`);
}

const API = `${BASE}functions/v1/app/api`;
async function api(path, { method = "GET", body, token = STAFF_TOKEN } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  try {
    json = await res.json();
  } catch (error) {
    // ignore
  }
  return { status: res.status, body: json };
}

async function resetStock() {
  for (const [id, stock] of [["blue-hoodie", 1], ["grey-hoodie", 4], ["tote-bag", 0]]) {
    const res = await api(`/products/${id}/stock`, { method: "PUT", body: { stock } });
    if (res.status !== 200) throw new Error(`Failed to reset ${id}: ${res.status}`);
  }
}

const readState = () => evaluate(`(() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => [...document.querySelectorAll(s)];
  const lines = (root) => qa(root + " .cart-line").map((l) => ({
    name: l.querySelector(".cart-name").textContent,
    qty: Number(l.querySelector(".qty-value").textContent),
    line: l.querySelector(".line-total").textContent,
    plusDisabled: l.querySelector("[data-inc]").disabled
  }));
  const cards = qa(".product-card").map((card) => ({
    id: card.dataset.productCard,
    name: card.querySelector(".product-name").textContent,
    price: card.querySelector(".price").textContent,
    stock: card.querySelector(".stock-pill").textContent.replace(/\\s+/g, " ").trim(),
    level: card.querySelector(".stock-pill").dataset.level,
    buttonText: card.querySelector(".add-btn").textContent.replace(/\\s+/g, " ").trim(),
    state: card.querySelector(".add-btn").dataset.state,
    disabled: card.querySelector(".add-btn").disabled,
    sold: card.classList.contains("is-sold"),
    stamp: card.querySelector(".sold-stamp")?.textContent ?? null
  }));
  return {
    headerCount: q("#headerCount").textContent,
    mobileCount: q("#mobileCount").textContent,
    desktopCount: q("#desktopCount").textContent,
    sheetCount: q("#sheetCount").textContent,
    mobileSub: q("#mobileSub").textContent,
    mobileTotal: q("#mobileTotal").textContent,
    desktopTotal: q("#desktopCart .total-amount")?.textContent ?? null,
    sheetTotal: q("#sheetCart .total-amount")?.textContent ?? null,
    desktopLines: lines("#desktopCart"),
    sheetLines: lines("#sheetCart"),
    desktopEmpty: !!q("#desktopCart .cart-empty"),
    sheetEmpty: !!q("#sheetCart .cart-empty"),
    cards,
    buttons: Object.fromEntries(cards.map((card) => [card.id, {
      label: card.buttonText,
      state: card.state,
      disabled: card.disabled
    }])),
    board: qa("#boardList li").map((li) => li.textContent.replace(/\\s+/g, " ").trim()),
    ticker: q("#tickerTrack")?.textContent.replace(/\\s+/g, " ").trim() ?? "",
    storage: localStorage.getItem("campus-closet-bag-v1"),
    toast: q("#toast").textContent,
    toastVisible: q("#toast").classList.contains("is-visible"),
    dialogOpen: q("#bagDialog")?.open ?? false,
    sheetOpenClass: document.documentElement.classList.contains("sheet-open"),
    busy: q("#productGrid")?.getAttribute("aria-busy")
  };
})()`);

const click = (selector) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error(${JSON.stringify(`Missing ${selector}`)}); el.click(); return true; })()`);

await send("Page.enable");
await send("Runtime.enable");
await send("Log.enable");

try {
  await resetStock();

  /* ============================ LIVE LOAD + UI ============================ */
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await navigate(BASE, true);

  let state = await readState();
  check("Storefront loads three products from the shared inventory API", state.cards.length === 3 && state.busy === "false", JSON.stringify(state.cards.map((c) => c.id)));
  check("Blue hoodie: S$29, 1 left, in stock", state.cards[0].name === "Blue Hoodie" && state.cards[0].price === "S$29" && state.cards[0].stock === "1 left" && !state.cards[0].disabled && state.cards[0].level === "low", JSON.stringify(state.cards[0]));
  check("Grey hoodie: S$29, 4 left, in stock", state.cards[1].name === "Grey Hoodie" && state.cards[1].price === "S$29" && state.cards[1].stock === "4 left" && !state.cards[1].disabled && state.cards[1].level === "ok", JSON.stringify(state.cards[1]));
  check("Tote bag: S$9, 0 left, sold out and disabled", state.cards[2].name === "Tote Bag" && state.cards[2].price === "S$9" && state.cards[2].stock === "0 left" && state.cards[2].disabled && state.cards[2].sold && state.cards[2].stamp === "Sold out" && state.cards[2].state === "sold", JSON.stringify(state.cards[2]));
  check("Hero price board and ticker are generated from live inventory", state.board.length === 3 && state.board[0] === "Blue Hoodie 1 left S$29" && state.board[2] === "Tote Bag 0 left S$9" && state.ticker.includes("BLUE HOODIE — 1 LEFT") && state.ticker.includes("TOTE BAG — 0 LEFT"), JSON.stringify(state.board));

  const nudgeInfo = await evaluate(`(() => {
    const root = getComputedStyle(document.documentElement);
    return {
      bg: root.getPropertyValue("--site-bg").trim(),
      radius: root.getPropertyValue("--site-radius").trim(),
      space: root.getPropertyValue("--site-space").trim(),
      type: root.getPropertyValue("--site-type").trim(),
      motion: root.getPropertyValue("--site-motion").trim(),
      titleSize: getComputedStyle(document.querySelector(".hero-title")).fontSize,
      boardRadius: getComputedStyle(document.querySelector(".price-board")).borderRadius,
      overflow: document.documentElement.scrollWidth - innerWidth
    };
  })()`);
  check("Design variables are consumed and layout does not overflow", nudgeInfo.bg === "#f3ecdd" && nudgeInfo.titleSize !== "0px" && parseFloat(nudgeInfo.boardRadius) > 0 && nudgeInfo.overflow === 0, JSON.stringify(nudgeInfo));

  /* ============================ CART BEHAVIOUR ============================ */
  state = await readState();
  check("Initial bag is empty at S$0", state.headerCount === "0" && state.mobileTotal === "S$0" && state.desktopEmpty, `${state.headerCount}/${state.mobileTotal}`);

  await click('[data-add="blue-hoodie"]');
  state = await readState();
  check("Add blue hoodie → 1 item, S$29", state.headerCount === "1" && state.mobileTotal === "S$29" && state.desktopTotal === "S$29" && state.desktopLines[0].qty === 1, JSON.stringify(state.desktopLines));
  check("Blue add button locks at max stock", state.buttons["blue-hoodie"].disabled && state.buttons["blue-hoodie"].state === "max" && state.buttons["blue-hoodie"].label === "Last one in your cart✓", JSON.stringify(state.buttons["blue-hoodie"]));

  await click('[data-add="blue-hoodie"]');
  state = await readState();
  check("Cannot add blue hoodie past stock of 1", state.headerCount === "1" && state.mobileTotal === "S$29", `${state.headerCount}/${state.mobileTotal}`);

  /* ====================== STEP 4 WORKFLOW: SELL OUT + RESTOCK ====================== */
  const sell = await api("/products/blue-hoodie/sell-one", { method: "POST" });
  check("Plugin API: Sell One turns blue hoodie stock 1 → 0", sell.status === 200 && sell.body.product.stock === 0, JSON.stringify(sell.body.product));

  await waitFor(async () => {
    const s = await readState();
    return s.cards[0].stock === "0 left" && s.cards[0].sold && s.cards[0].disabled && s.cards[0].buttonText.startsWith("Sold out");
  }, { timeout: 7500, label: "storefront to show Sold Out after polling" });

  state = await readState();
  check("Storefront automatically shows Sold Out and disables Add to bag", state.cards[0].stock === "0 left" && state.cards[0].sold && state.cards[0].stamp === "Sold out" && state.cards[0].disabled && state.cards[0].state === "sold", JSON.stringify(state.cards[0]));
  check("Bag is reconciled when the last blue hoodie sells out", state.headerCount === "0" && state.mobileTotal === "S$0" && state.desktopEmpty && state.storage === "{}" && state.toast === "Your bag was updated to match live stock.", JSON.stringify({ storage: state.storage, toast: state.toast }));
  check("Hero board and ticker reflect zero stock", state.board[0] === "Blue Hoodie 0 left S$29" && state.ticker.includes("BLUE HOODIE — 0 LEFT"), JSON.stringify(state.board[0]));

  const again = await api("/products/blue-hoodie/sell-one", { method: "POST" });
  check("Negative inventory is rejected with 409 out_of_stock", again.status === 409 && again.body.error.code === "out_of_stock", JSON.stringify(again));

  const restock = await api("/products/blue-hoodie/restock", { method: "POST" });
  check("Plugin API: Restock turns blue hoodie stock 0 → 1", restock.status === 200 && restock.body.product.stock === 1, JSON.stringify(restock.body.product));

  await waitFor(async () => {
    const s = await readState();
    return s.cards[0].stock === "1 left" && !s.cards[0].sold && !s.cards[0].disabled;
  }, { timeout: 7500, label: "storefront to re-enable blue hoodie after restock" });

  state = await readState();
  check("Storefront removes Sold Out state and allows adding again", state.cards[0].stock === "1 left" && !state.cards[0].sold && state.cards[0].stamp === null && !state.cards[0].disabled && state.cards[0].state === "add", JSON.stringify(state.cards[0]));

  await click('[data-add="blue-hoodie"]');
  state = await readState();
  check("Customer can add the restocked blue hoodie to the bag", state.headerCount === "1" && state.mobileTotal === "S$29" && state.desktopLines[0].name === "Blue Hoodie", JSON.stringify(state.desktopLines));

  await click("#desktopCart [data-clear]");

  /* ============================ CLAMPING ON STOCK DROP ============================ */
  for (let i = 0; i < 3; i += 1) await click('[data-add="grey-hoodie"]');
  state = await readState();
  check("Add grey hoodie three times → 3 items, S$87", state.headerCount === "3" && state.mobileTotal === "S$87" && state.desktopLines[0].qty === 3, `${state.headerCount}/${state.mobileTotal}`);

  const lower = await api("/products/grey-hoodie/stock", { method: "PUT", body: { stock: 2 } });
  check("Manual stock edit sets grey hoodie to 2", lower.status === 200 && lower.body.product.stock === 2);
  await evaluate(`window.dispatchEvent(new Event("focus")); true`);
  await waitFor(async () => {
    const s = await readState();
    return s.cards[1].stock === "2 left" && s.desktopLines[0]?.qty === 2;
  }, { label: "cart to clamp from 3 to 2" });
  state = await readState();
  check("Cart clamps to live stock and keeps totals correct", state.headerCount === "2" && state.mobileTotal === "S$58" && state.desktopLines[0].qty === 2 && state.buttons["grey-hoodie"].disabled && state.buttons["grey-hoodie"].label === "Last one in your cart✓", JSON.stringify({ lines: state.desktopLines, buttons: state.buttons["grey-hoodie"] }));
  check("Storefront keeps its original stock pill level for 2 remaining", state.cards[1].level === "ok", state.cards[1].level);

  /* ============================ MANUAL EDIT + SOLD OUT FOR TOTE ============================ */
  await api("/products/tote-bag/stock", { method: "PUT", body: { stock: 2 } });
  await evaluate(`window.dispatchEvent(new Event("focus")); true`);
  await waitFor(async () => {
    const s = await readState();
    return s.cards[2].stock === "2 left" && !s.cards[2].disabled;
  }, { label: "tote to become purchasable" });
  await click('[data-add="tote-bag"]');
  state = await readState();
  check("Manually edited tote stock unlocks Add to bag", state.cards[2].stock === "2 left" && !state.cards[2].sold && state.headerCount === "3" && state.mobileTotal === "S$67", `${state.headerCount}/${state.mobileTotal}`);

  await api("/products/tote-bag/stock", { method: "PUT", body: { stock: 0 } });
  await evaluate(`window.dispatchEvent(new Event("focus")); true`);
  await waitFor(async () => {
    const s = await readState();
    return s.cards[2].stock === "0 left" && s.cards[2].disabled && s.desktopLines.every((line) => line.name !== "Tote Bag");
  }, { label: "tote to sell out and leave the bag" });
  state = await readState();
  check("Tote reaching zero removes it from bag and shows Sold Out", state.cards[2].sold && state.cards[2].disabled && state.headerCount === "2" && state.mobileTotal === "S$58", `${state.headerCount}/${state.mobileTotal}`);

  /* ============================ VISUAL + PERSISTENCE ============================ */
  await evaluate(`document.getElementById("shop").scrollIntoView({ behavior: "instant", block: "start" }); window.scrollBy(0, -70); true`);
  await sleep(350);
  console.log("SHOT", await shot("live-desktop-shop.png"));

  await reload();
  state = await readState();
  check("Bag survives reload after live reconciliation", state.headerCount === "2" && state.mobileTotal === "S$58" && state.cards[0].stock === "1 left" && state.cards[1].stock === "2 left" && state.cards[2].stock === "0 left", JSON.stringify({ count: state.headerCount, total: state.mobileTotal, cards: state.cards.map((c) => c.stock) }));

  /* ============================ MOBILE ============================ */
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true, screenWidth: 390, screenHeight: 844 });
  await send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await send("Page.navigate", { url: BASE });
  await waitForReady();

  const mobileLayout = await evaluate(`(() => {
    const q = (s) => document.querySelector(s);
    const r = (el) => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; };
    return {
      viewport: [innerWidth, innerHeight],
      scrollWidth: document.documentElement.scrollWidth,
      gridCols: getComputedStyle(q("#productGrid")).gridTemplateColumns,
      bagPanel: getComputedStyle(q("#bagPanel")).display,
      mobileBar: getComputedStyle(q("#mobileBar")).display,
      card: r(q(".product-card")),
      bar: r(q("#mobileBar"))
    };
  })()`);
  state = await readState();
  check("Mobile layout: no overflow, single column, bar replaces sidebar", mobileLayout.scrollWidth === 390 && mobileLayout.bagPanel === "none" && mobileLayout.mobileBar === "block" && mobileLayout.gridCols.split(" ").length === 1, JSON.stringify(mobileLayout));
  check("Mobile bar shows persisted live bag total", state.mobileTotal === "S$58" && state.mobileSub === "2 items", `${state.mobileTotal}/${state.mobileSub}`);

  await evaluate(`window.scrollTo({ top: document.getElementById("shop").offsetTop - 66, behavior: "instant" }); true`);
  await sleep(350);
  console.log("SHOT", await shot("live-mobile-shop.png"));

  await click("#openBagBtn");
  await sleep(300);
  state = await readState();
  check("Mobile bag sheet opens with live cart lines and total", state.dialogOpen && state.sheetOpenClass && state.sheetLines.length === 1 && state.sheetLines[0].name === "Grey Hoodie" && state.sheetLines[0].qty === 2 && state.sheetTotal === "S$58", JSON.stringify(state.sheetLines));
  console.log("SHOT", await shot("live-mobile-sheet.png"));

  await click("#closeBagBtn");
  await sleep(250);
  await click("#openBagBtn");
  await sleep(250);
  await click('#sheetCart [data-clear]');
  await sleep(200);
  state = await readState();
  check("Clearing from the mobile sheet empties the bag", state.dialogOpen && state.sheetEmpty && state.mobileTotal === "S$0" && state.headerCount === "0", `${state.mobileTotal}/${state.sheetCount}`);
  await click("#closeBagBtn");
  await sleep(200);

  /* ============================ ERROR + RETRY STATE ============================ */
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setTouchEmulationEnabled", { enabled: false });
  const { identifier } = await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__failInventory = true;
      const realFetch = window.fetch.bind(window);
      window.fetch = (...args) => {
        const url = String(args[0] ?? "");
        if (window.__failInventory && url.includes("/api/inventory")) return Promise.reject(new Error("offline"));
        return realFetch(...args);
      };
    })();`
  });
  await send("Page.navigate", { url: BASE });
  await waitFor(async () => evaluate(`!!document.querySelector('#productGrid [data-retry]')`), { timeout: 4000, label: "inventory error state" });
  const errorState = await evaluate(`({
    role: document.querySelector("#productGrid .grid-state")?.getAttribute("role"),
    text: document.querySelector("#productGrid .grid-state")?.textContent.replace(/\\s+/g, " ").trim(),
    board: document.getElementById("boardList").textContent.trim(),
    retry: document.querySelector("#productGrid [data-retry]")?.textContent.trim()
  })`);
  check("Inventory failure shows a clear error state with Retry (no stale/mock products)", errorState.role === "alert" && errorState.retry === "Retry live stock" && errorState.text.includes("Live stock is unavailable") && errorState.board === "Live stock unavailable.", JSON.stringify(errorState));

  await evaluate(`window.__failInventory = false; true`);
  await click('#productGrid [data-retry]');
  await waitForCards();
  state = await readState();
  check("Retry recovers and renders live inventory", state.cards.length === 3 && state.cards[0].stock === "1 left" && state.cards[1].stock === "2 left" && state.busy === "false", JSON.stringify(state.cards.map((c) => c.stock)));
  await send("Page.removeScriptToEvaluateOnNewDocument", { identifier });

  /* ============================ RESPONSIVE CHECKS ============================ */
  await evaluate(`localStorage.clear(); true`);
  for (const [w, h] of [[1440, 1000], [1024, 800], [768, 900], [390, 844], [360, 800]]) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 700, screenWidth: w, screenHeight: h });
    await send("Page.navigate", { url: BASE });
    await waitForReady(300);
    const info = await evaluate(`(() => {
      const q = (s) => document.querySelector(s);
      const roundel = q(".roundel").getBoundingClientRect();
      const targets = [...document.querySelectorAll(".board-head span, .board-title, .board-list li, .board-foot span")];
      const overlaps = targets.filter((el) => {
        const r = el.getBoundingClientRect();
        const ox = Math.min(roundel.right, r.right) - Math.max(roundel.left, r.left);
        const oy = Math.min(roundel.bottom, r.bottom) - Math.max(roundel.top, r.top);
        return ox > 0 && oy > 0;
      }).map((el) => el.textContent.trim().slice(0, 30));
      return {
        sw: document.documentElement.scrollWidth,
        iw: innerWidth,
        cols: getComputedStyle(q("#productGrid")).gridTemplateColumns.split(" ").length,
        cardW: Math.round(q(".product-card").getBoundingClientRect().width),
        overlaps
      };
    })()`);
    check(`Responsive ${w}px: no overflow, ${info.cols} column(s), card ${info.cardW}px, roundel clear`, info.sw === info.iw && info.overlaps.length === 0, JSON.stringify(info));
  }

  /* ============================ CLIENT SECRET HYGIENE ============================ */
  const shipped = await Promise.all([
    fetch(BASE).then((r) => r.text()),
    fetch(`${BASE}styles.css`).then((r) => r.text()),
    fetch(`${BASE}app.js`).then((r) => r.text())
  ]);
  const joined = shipped.join("\n");
  check("Storefront client files contain no database credentials or staff token", !/QODER_DATABASE|DATABASE_URL|SUPABASE_|service_role|STAFF_TOKEN|campus-local-test-token/i.test(joined), `${joined.length} chars scanned`);
  check("Storefront client no longer contains hardcoded product inventory", !/blue-hoodie|grey-hoodie|tote-bag|Cobalt blue|Stone grey|Natural canvas/i.test(shipped[2]) && !/Blue Hoodie|Grey Hoodie|Tote Bag/i.test(shipped[0]), "app.js + index.html scanned");

  console.log("\nCONSOLE/LOG ISSUES:", JSON.stringify(issues));
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} storefront checks passed`);
  if (failed.length) {
    console.log("FAILED:", failed.map((f) => f.name).join(" | "));
    process.exitCode = 1;
  }
} finally {
  ws.close();
}
