(() => {
  "use strict";

  const INVENTORY_URL = "/functions/v1/app/api/inventory";
  const POLL_INTERVAL_MS = 4000;
  const STORAGE_KEY = "campus-closet-bag-v1";
  const desktopQuery = window.matchMedia("(min-width: 1024px)");
  const reduceMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

  let products = [];
  let productById = new Map();
  let inventoryLoaded = false;
  let inventoryError = false;
  let inventorySignature = "";
  let inventoryMetaSignature = "";
  let refreshPromise = null;

  /* ------------------------------------------------------------------------
     Product artwork (inline SVG so it stays crisp and uses the page fonts)
     ------------------------------------------------------------------------ */
  function hoodieArt(variant, uid, label) {
    const palette =
      variant === "blue"
        ? {
            bodyA: "#4f7bff",
            bodyB: "#2c55ea",
            bodyC: "#1a39b6",
            hoodBack: "#1937ae",
            hoodInner: "#0f237f",
            seam: "#0c1d6c",
            cuff: "#1c3bbd",
            band: "#1d3dc2",
            cuffRib: "rgba(8, 20, 80, 0.34)",
            pocket: "rgba(9, 22, 92, 0.27)",
            print: "#fff3d6",
            cord: "#fff3d6",
            tip: "#ff6b3d",
            highlight: "rgba(255, 255, 255, 0.26)",
            shadow: "rgba(7, 17, 70, 0.24)",
            tag: "#ff6b3d"
          }
        : {
            bodyA: "#e3e4e0",
            bodyB: "#bfc2bc",
            bodyC: "#8c908b",
            hoodBack: "#7b7f7a",
            hoodInner: "#595d59",
            seam: "#4d514d",
            cuff: "#858984",
            band: "#878b86",
            cuffRib: "rgba(40, 44, 42, 0.28)",
            pocket: "rgba(32, 36, 34, 0.17)",
            print: "#2147d4",
            cord: "#fffbf0",
            tip: "#ff6b3d",
            highlight: "rgba(255, 255, 255, 0.52)",
            shadow: "rgba(36, 40, 38, 0.2)",
            tag: "#ff6b3d"
          };

    const bandRibs = Array.from({ length: 14 }, (_, index) => {
      const x = (136 + index * 11.5).toFixed(1);
      return `M${x} 332V361`;
    }).join(" ");

    const cuffs = `
      <rect x="31" y="274" width="72" height="26" rx="10" fill="${palette.cuff}" transform="rotate(13 67 287)"/>
      <path d="M43 278V298M55 278V298M67 278V298M79 278V298M91 278V298" fill="none" stroke="${palette.cuffRib}" stroke-width="2.5" stroke-linecap="round" opacity=".7" transform="rotate(13 67 287)"/>
      <rect x="317" y="274" width="72" height="26" rx="10" fill="${palette.cuff}" transform="rotate(-13 353 287)"/>
      <path d="M329 278V298M341 278V298M353 278V298M365 278V298M377 278V298" fill="none" stroke="${palette.cuffRib}" stroke-width="2.5" stroke-linecap="round" opacity=".7" transform="rotate(-13 353 287)"/>
    `;

    const a11y = label
      ? `role="img" aria-label="${label}"`
      : `aria-hidden="true" focusable="false"`;

    return `
      <svg class="art-svg" viewBox="0 0 420 420" ${a11y}>
        <defs>
          <linearGradient id="hoodie-body-${uid}" x1="0.12" y1="0.04" x2="0.86" y2="0.96">
            <stop offset="0" stop-color="${palette.bodyA}"/>
            <stop offset="0.52" stop-color="${palette.bodyB}"/>
            <stop offset="1" stop-color="${palette.bodyC}"/>
          </linearGradient>
          <clipPath id="hoodie-band-${uid}">
            <rect x="125" y="331" width="170" height="30" rx="11"/>
          </clipPath>
        </defs>

        <ellipse cx="210" cy="389" rx="138" ry="11" fill="#171614" opacity=".16"/>

        <!-- hood -->
        <path d="M154 98C151 55 175 32 210 32C245 32 269 55 266 98C254 116 235 124 210 124C185 124 166 116 154 98Z" fill="${palette.hoodBack}"/>
        <path d="M170 92C170 58 188 45 210 45C232 45 250 58 250 92C240 108 226 113 210 113C194 113 180 108 170 92Z" fill="${palette.hoodInner}"/>
        <path d="M164 87C166 54 184 39 207 37" fill="none" stroke="${palette.highlight}" stroke-width="5" stroke-linecap="round"/>
        <path d="M174 95C187 108 197 112 210 112C223 112 233 108 246 95" fill="none" stroke="${palette.seam}" stroke-width="5" stroke-linecap="round" opacity=".65"/>

        <!-- body and sleeves -->
        <path d="M151 104C121 110 98 126 82 154L34 252C28 266 34 281 49 287L79 299C92 303 102 294 106 281L130 216L130 334C130 344 138 352 148 352L272 352C282 352 290 344 290 334L290 216L314 281C318 294 328 303 341 299L371 287C386 281 392 266 386 252L338 154C322 126 299 110 269 104C254 116 234 124 210 124C186 124 166 116 151 104Z" fill="url(#hoodie-body-${uid})"/>
        <path d="M151 104C166 116 186 124 210 124C234 124 254 116 269 104" fill="none" stroke="${palette.seam}" stroke-width="3.5" stroke-linecap="round" opacity=".25"/>

        <!-- soft folds and highlights -->
        <path d="M97 157C87 181 67 229 53 262" fill="none" stroke="${palette.highlight}" stroke-width="7" stroke-linecap="round"/>
        <path d="M323 157C333 181 353 229 367 262" fill="none" stroke="${palette.highlight}" stroke-width="7" stroke-linecap="round" opacity=".6"/>
        <path d="M130 216C134 238 134 278 133 323" fill="none" stroke="${palette.shadow}" stroke-width="4" stroke-linecap="round"/>
        <path d="M290 216C286 238 286 278 287 323" fill="none" stroke="${palette.shadow}" stroke-width="4" stroke-linecap="round"/>
        <path d="M129 207C139 200 144 193 146 183" fill="none" stroke="${palette.shadow}" stroke-width="5" stroke-linecap="round"/>
        <path d="M291 207C281 200 276 193 274 183" fill="none" stroke="${palette.shadow}" stroke-width="5" stroke-linecap="round"/>

        <!-- kangaroo pocket -->
        <path d="M160 262H260L277 322C279 330 274 334 266 334H154C146 334 141 330 143 322Z" fill="${palette.pocket}"/>
        <path d="M161 264L148 321" fill="none" stroke="${palette.cuff}" stroke-width="5" stroke-linecap="round"/>
        <path d="M259 264L272 321" fill="none" stroke="${palette.cuff}" stroke-width="5" stroke-linecap="round"/>
        <path d="M166 270H254" fill="none" stroke="${palette.highlight}" stroke-width="2.5" stroke-linecap="round" opacity=".5"/>

        <!-- ribbed hem -->
        <rect x="125" y="331" width="170" height="30" rx="11" fill="${palette.band}"/>
        <g clip-path="url(#hoodie-band-${uid})" fill="none" stroke="${palette.cuffRib}" stroke-width="2.5" opacity=".75">
          <path d="${bandRibs}"/>
        </g>
        <path d="M131 334H289" fill="none" stroke="${palette.highlight}" stroke-width="2.5" stroke-linecap="round" opacity=".5"/>

        <!-- cuffs -->
        ${cuffs}

        <!-- drawstrings -->
        <path d="M198 115C195 137 192 160 189 188" fill="none" stroke="${palette.shadow}" stroke-width="8" stroke-linecap="round" opacity=".45" transform="translate(2 3)"/>
        <path d="M226 115C230 135 234 156 238 182" fill="none" stroke="${palette.shadow}" stroke-width="8" stroke-linecap="round" opacity=".45" transform="translate(2 3)"/>
        <path d="M196 112C193 134 190 158 187 186" fill="none" stroke="${palette.cord}" stroke-width="5.5" stroke-linecap="round"/>
        <path d="M224 112C228 132 232 154 236 180" fill="none" stroke="${palette.cord}" stroke-width="5.5" stroke-linecap="round"/>
        <rect x="182" y="184" width="10" height="15" rx="4" fill="${palette.tip}" transform="rotate(12 187 191)"/>
        <rect x="231" y="178" width="10" height="15" rx="4" fill="${palette.tip}" transform="rotate(-10 236 185)"/>

        <!-- chest print -->
        <g text-anchor="middle" fill="${palette.print}">
          <text x="210" y="201" font-family="Anton, Impact, sans-serif" font-size="27" letter-spacing="1.8">CAMPUS</text>
          <text x="210" y="217" font-family="'Space Mono', monospace" font-size="8" font-weight="700" letter-spacing="1.5">ATHLETIC DEPT. · 2026</text>
        </g>
        <path d="M166 225H254" fill="none" stroke="${palette.print}" stroke-width="1.5" stroke-linecap="round" opacity=".45"/>

        <!-- hem label -->
        <rect x="266" y="337" width="16" height="16" rx="3" fill="${palette.tag}" stroke="${palette.seam}" stroke-width="1.8"/>
        <path d="M274 341V349M270 345H278" fill="none" stroke="#171614" stroke-width="2" stroke-linecap="round"/>
      </svg>
    `;
  }

  function toteArt(uid, label) {
    const a11y = label
      ? `role="img" aria-label="${label}"`
      : `aria-hidden="true" focusable="false"`;

    return `
      <svg class="art-svg" viewBox="0 0 420 420" ${a11y}>
        <defs>
          <linearGradient id="tote-canvas-${uid}" x1="0.1" y1="0" x2="0.86" y2="1">
            <stop offset="0" stop-color="#f6ebd1"/>
            <stop offset="0.6" stop-color="#ecdbb8"/>
            <stop offset="1" stop-color="#dcc59b"/>
          </linearGradient>
        </defs>

        <ellipse cx="210" cy="392" rx="138" ry="11" fill="#171614" opacity=".16"/>

        <!-- handles -->
        <path d="M142 162C142 42 278 42 278 162" fill="none" stroke="#171614" stroke-width="18" stroke-linecap="round"/>
        <path d="M142 162C142 42 278 42 278 162" fill="none" stroke="#b38f58" stroke-width="10" stroke-linecap="round"/>
        <path d="M119 163C121 20 299 20 301 163" fill="none" stroke="#171614" stroke-width="20" stroke-linecap="round"/>
        <path d="M119 163C121 20 299 20 301 163" fill="none" stroke="#dfc591" stroke-width="11" stroke-linecap="round"/>

        <!-- bag body -->
        <path d="M102 145H318L336 364C337 376 329 386 316 386H104C91 386 83 376 84 364Z" fill="url(#tote-canvas-${uid})"/>
        <path d="M102 145H126L112 386H104C91 386 83 376 84 364Z" fill="#bfa678" opacity=".46"/>
        <path d="M318 145H294L308 386H316C329 386 337 376 336 364Z" fill="#b69c6d" opacity=".36"/>
        <path d="M102 145H318L336 364C337 376 329 386 316 386H104C91 386 83 376 84 364Z" fill="none" stroke="#171614" stroke-width="5" stroke-linejoin="round"/>

        <!-- seams and creases -->
        <path d="M104 161H316" fill="none" stroke="#171614" stroke-width="2.5" stroke-dasharray="7 7" opacity=".5"/>
        <path d="M94 364H326" fill="none" stroke="#171614" stroke-width="2.5" stroke-dasharray="7 7" opacity=".38"/>
        <path d="M124 312C139 324 146 341 143 361" fill="none" stroke="#171614" stroke-width="3.5" stroke-linecap="round" opacity=".16"/>
        <path d="M298 304C287 319 281 337 284 356" fill="none" stroke="#171614" stroke-width="3.5" stroke-linecap="round" opacity=".16"/>

        <!-- campus union print -->
        <g text-anchor="middle">
          <path d="M210 180V200M202 184.5L218 195.5M218 184.5L202 195.5" fill="none" stroke="#2147d4" stroke-width="4.6" stroke-linecap="round"/>
          <text x="210" y="242" font-family="Anton, Impact, sans-serif" font-size="52" letter-spacing="1" fill="#1f43cf">CAMPUS</text>
          <text x="210" y="288" font-family="Anton, Impact, sans-serif" font-size="52" letter-spacing="1" fill="#1f43cf">UNION</text>
          <rect x="148" y="301" width="124" height="23" rx="11.5" fill="#ff6b3d" stroke="#171614" stroke-width="2.5"/>
          <text x="210" y="317" font-family="'Space Mono', monospace" font-weight="700" font-size="10" letter-spacing="1.6" fill="#171614">EST. 2026</text>
        </g>

        <!-- swing tag -->
        <g transform="rotate(10 329 164)">
          <rect x="319" y="144" width="22" height="34" rx="4" fill="#ff6b3d" stroke="#171614" stroke-width="3"/>
          <circle cx="330" cy="153" r="3" fill="#f3ecdd" stroke="#171614" stroke-width="2"/>
          <path d="M330 162V171M326.5 166.5H333.5" fill="none" stroke="#171614" stroke-width="2" stroke-linecap="round"/>
        </g>
      </svg>
    `;
  }

  function art(kind, uid, label = "") {
    return kind === "tote" ? toteArt(uid, label) : hoodieArt(kind, uid, label);
  }

  /* ------------------------------------------------------------------------
     Helpers + state
     ------------------------------------------------------------------------ */
  function escapeHtml(value) {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function formatSGD(amount) {
    const value = Math.round(amount * 100) / 100;
    return `S$${Number.isInteger(value) ? value : value.toFixed(2)}`;
  }

  function stockLevel(product) {
    if (product.stock <= 0) return "out";
    if (product.stock === 1) return "low";
    return "ok";
  }

  function prefersReducedMotion() {
    return reduceMotionQuery.matches;
  }

  function normalizeInventory(payload) {
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.products)) {
      throw new Error("Invalid inventory response.");
    }
    const stages = ["stage-butter", "stage-orange", "stage-mint"];
    const list = payload.products.map((raw) => {
      if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(raw.id)) {
        throw new Error("Invalid product in inventory response.");
      }
      const price = Number(raw.price);
      const stock = Number(raw.stock);
      if (!Number.isInteger(price) || price < 0 || !Number.isInteger(stock) || stock < 0) {
        throw new Error("Invalid price or stock in inventory response.");
      }
      const swatch = typeof raw.swatch === "string" && /^#[0-9a-fA-F]{3,8}$/.test(raw.swatch) ? raw.swatch : "#3e6bff";
      return {
        id: raw.id,
        no: String(raw.no ?? ""),
        name: String(raw.name ?? ""),
        colorName: String(raw.colorName ?? ""),
        detail: String(raw.detail ?? ""),
        price,
        stock,
        art: raw.art === "tote" || raw.art === "grey" ? raw.art : "blue",
        artLabel: String(raw.artLabel ?? ""),
        stageClass: stages.includes(raw.stageClass) ? raw.stageClass : "stage-butter",
        swatch
      };
    });
    return { currency: String(payload.currency || "SGD"), products: list, updatedAt: payload.updatedAt ?? null };
  }

  function loadRawCart() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const clean = {};
      Object.entries(parsed).forEach(([id, qty]) => {
        if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) && Number.isInteger(qty) && qty > 0) {
          clean[id] = qty;
        }
      });
      return clean;
    } catch (error) {
      return {};
    }
  }

  let cart = loadRawCart();

  function clampCartToProducts() {
    let changed = false;
    Object.keys(cart).forEach((id) => {
      const product = productById.get(id);
      if (!product || product.stock <= 0) {
        delete cart[id];
        changed = true;
      } else if (cart[id] > product.stock) {
        cart[id] = product.stock;
        changed = true;
      }
    });
    return changed;
  }

  function saveCart() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cart));
    } catch (error) {
      /* Storage can be blocked in private contexts; the cart still works in memory. */
    }
  }

  function getAddState(product) {
    const qty = cart[product.id] || 0;
    if (product.stock <= 0) {
      return { state: "sold", label: "Sold out", icon: "×", disabled: true };
    }
    if (qty >= product.stock) {
      return { state: "max", label: "Last one in your cart", icon: "✓", disabled: true };
    }
    return { state: "add", label: "Add to bag", icon: "+", disabled: false };
  }

  /* ------------------------------------------------------------------------
     Elements
     ------------------------------------------------------------------------ */
  const els = {
    productGrid: document.getElementById("productGrid"),
    desktopCart: document.getElementById("desktopCart"),
    sheetCart: document.getElementById("sheetCart"),
    desktopCount: document.getElementById("desktopCount"),
    sheetCount: document.getElementById("sheetCount"),
    headerCount: document.getElementById("headerCount"),
    mobileCount: document.getElementById("mobileCount"),
    mobileSub: document.getElementById("mobileSub"),
    mobileTotal: document.getElementById("mobileTotal"),
    headerBagBtn: document.getElementById("headerBagBtn"),
    openBagBtn: document.getElementById("openBagBtn"),
    closeBagBtn: document.getElementById("closeBagBtn"),
    bagDialog: document.getElementById("bagDialog"),
    bagPanel: document.getElementById("bagPanel"),
    toast: document.getElementById("toast"),
    boardList: document.getElementById("boardList"),
    tickerTrack: document.getElementById("tickerTrack")
  };

  /* ------------------------------------------------------------------------
     Live inventory state
     ------------------------------------------------------------------------ */
  function renderBoard() {
    if (!els.boardList) return;
    if (!inventoryLoaded) {
      els.boardList.innerHTML = `<li class="board-loading">${inventoryError ? "Live stock unavailable." : "Loading live stock…"}</li>`;
      return;
    }
    els.boardList.innerHTML = products
      .map(
        (product) => `
          <li>
            <span class="board-dot" style="--dot:${product.swatch}" aria-hidden="true"></span>
            <span class="board-name">${escapeHtml(product.name)}</span>
            <span class="board-tag${product.stock <= 0 ? " is-out" : ""}">${product.stock} left</span>
            <strong>${formatSGD(product.price)}</strong>
          </li>`
      )
      .join("");
  }

  function renderTicker() {
    if (!els.tickerTrack) return;
    if (!inventoryLoaded) {
      const loading = `<div class="ticker-group"><span>${inventoryError ? "LIVE STOCK UNAVAILABLE" : "LOADING THE DROP"}</span><span class="ticker-star" aria-hidden="true">✦</span></div>`;
      els.tickerTrack.innerHTML = loading + loading;
      return;
    }
    const labels = [
      ...products.map((product) => `${product.name.toUpperCase()} — ${product.stock} LEFT`),
      "STUDENT PRICES",
      "ALL PRICES IN SGD",
      "DROP 01 · SMALL BATCH"
    ];
    const group = labels
      .map((label) => `<span>${escapeHtml(label)}</span><span class="ticker-star" aria-hidden="true">✦</span>`)
      .join("");
    els.tickerTrack.innerHTML = `<div class="ticker-group">${group}</div><div class="ticker-group">${group}</div>`;
  }

  function renderLoadingState() {
    els.productGrid.setAttribute("aria-busy", "true");
    els.productGrid.innerHTML = '<div class="grid-state" role="status">Loading the drop…</div>';
    renderBoard();
    renderTicker();
  }

  function renderInventoryErrorState() {
    els.productGrid.setAttribute("aria-busy", "false");
    els.productGrid.innerHTML = `
      <div class="grid-state" role="alert">
        <strong>Live stock is unavailable.</strong>
        <span>We couldn't reach the Campus Closet inventory. Check your connection and try again.</span>
        <button type="button" data-retry>Retry live stock</button>
      </div>`;
    renderBoard();
    renderTicker();
  }

  function retryInventory() {
    inventoryError = false;
    if (!inventoryLoaded) renderLoadingState();
    void refreshInventory();
  }

  function updateProductCardStock(product) {
    const card = els.productGrid.querySelector(`[data-product-card="${product.id}"]`);
    if (!card) return;
    const sold = product.stock <= 0;
    card.classList.toggle("is-sold", sold);
    const pill = card.querySelector(".stock-pill");
    if (pill) {
      pill.dataset.level = stockLevel(product);
      pill.innerHTML = `<i class="stock-dot" aria-hidden="true"></i>${product.stock} left`;
    }
    const stage = card.querySelector(".product-stage");
    if (!stage) return;
    let stamp = stage.querySelector(".sold-stamp");
    if (sold && !stamp) {
      stamp = document.createElement("span");
      stamp.className = "sold-stamp";
      stamp.setAttribute("aria-hidden", "true");
      stamp.textContent = "Sold out";
      stage.appendChild(stamp);
    } else if (!sold && stamp) {
      stamp.remove();
    }
  }

  function applyInventoryPayload(payload) {
    const inventory = normalizeInventory(payload);
    const stockSignature = inventory.products.map((product) => `${product.id}:${product.stock}`).join("|");
    const metaSignature = JSON.stringify(inventory.products.map(({ stock, ...meta }) => meta));
    const firstLoad = !inventoryLoaded;
    const structureChanged = firstLoad || inventoryMetaSignature !== metaSignature;
    const stockChanged = inventorySignature !== stockSignature;

    products = inventory.products;
    productById = new Map(products.map((product) => [product.id, product]));
    inventoryLoaded = true;
    inventoryError = false;

    const cartChanged = clampCartToProducts();
    if (cartChanged) {
      saveCart();
      showToast("Your bag was updated to match live stock.");
    }

    if (structureChanged) {
      renderProducts();
      renderBoard();
      renderTicker();
    } else if (stockChanged) {
      products.forEach(updateProductCardStock);
      syncProductButtons();
      renderBoard();
      renderTicker();
    }
    if (structureChanged || stockChanged || cartChanged) renderCart();

    inventorySignature = stockSignature;
    inventoryMetaSignature = metaSignature;
    els.productGrid.setAttribute("aria-busy", "false");
  }

  function refreshInventory() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      try {
        const response = await fetch(INVENTORY_URL, {
          headers: { Accept: "application/json" },
          cache: "no-store"
        });
        if (!response.ok) throw new Error(`Inventory request failed with ${response.status}`);
        const payload = await response.json();
        applyInventoryPayload(payload);
        return true;
      } catch (error) {
        inventoryError = true;
        if (!inventoryLoaded) {
          renderInventoryErrorState();
          renderCart();
        }
        return false;
      } finally {
        refreshPromise = null;
      }
    })();
    return refreshPromise;
  }

  function startInventorySync() {
    window.setInterval(() => {
      if (!document.hidden) void refreshInventory();
    }, POLL_INTERVAL_MS);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) void refreshInventory();
    });
    window.addEventListener("focus", () => void refreshInventory());
    window.addEventListener("online", () => void refreshInventory());
  }

  /* ------------------------------------------------------------------------
     Product rendering
     ------------------------------------------------------------------------ */
  function renderProducts() {
    els.productGrid.innerHTML = products.map((product, index) => {
      const sold = product.stock <= 0;
      return `
        <article class="product-card${sold ? " is-sold" : ""}" data-product-card="${product.id}" style="--i:${index};--swatch:${product.swatch}" aria-labelledby="product-name-${product.id}">
          <div class="product-stage ${product.stageClass}">
            <span class="product-no">NO. ${escapeHtml(product.no)}</span>
            <span class="stock-pill" data-level="${stockLevel(product)}">
              <i class="stock-dot" aria-hidden="true"></i>${product.stock} left
            </span>
            <div class="product-art">${art(product.art, `c-${product.id}`, escapeHtml(product.artLabel))}</div>
            ${sold ? '<span class="sold-stamp" aria-hidden="true">Sold out</span>' : ""}
          </div>
          <div class="product-body">
            <div class="product-head">
              <h3 class="product-name" id="product-name-${product.id}">${escapeHtml(product.name)}</h3>
              <span class="price" aria-label="Price ${formatSGD(product.price)}">${formatSGD(product.price)}</span>
            </div>
            <p class="product-meta"><span class="swatch" aria-hidden="true"></span>${escapeHtml(product.colorName)} · ${escapeHtml(product.detail)}</p>
            <button class="add-btn" type="button" data-add="${product.id}" data-state="add">
              <span>Add to bag</span><span class="add-icon" aria-hidden="true">+</span>
            </button>
          </div>
        </article>
      `;
    }).join("");
    syncProductButtons();
  }

  function syncProductButtons() {
    els.productGrid.querySelectorAll("[data-add]").forEach((button) => {
      const product = productById.get(button.dataset.add);
      if (!product) return;
      const view = getAddState(product);
      button.disabled = view.disabled;
      button.dataset.state = view.state;
      button.innerHTML = `<span>${view.label}</span><span class="add-icon" aria-hidden="true">${view.icon}</span>`;
    });
  }

  /* ------------------------------------------------------------------------
     Cart rendering
     ------------------------------------------------------------------------ */
  function emptyCartMarkup() {
    return `
      <div class="cart-empty">
        <div class="empty-bag" aria-hidden="true">
          <svg viewBox="0 0 48 48">
            <path d="M10 17h28l2 24H8l2-24Z" fill="#FFFDF7" stroke="#171614" stroke-width="2.5" stroke-linejoin="round"/>
            <path d="M18 17v-3a6 6 0 0 1 12 0v3" fill="none" stroke="#171614" stroke-width="2.5" stroke-linecap="round"/>
            <path d="M24 24v10M19 28l10 2M29 28l-10 2" fill="none" stroke="#FF6B3D" stroke-width="2.5" stroke-linecap="round"/>
          </svg>
        </div>
        <h3>Your bag is empty.</h3>
        <p>Add something good from the drop and your total will show up right here.</p>
        <button class="empty-link" type="button" data-browse>
          Browse the drop
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14m0 0-5-5m5 5 5-5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      </div>
    `;
  }

  function cartMarkup(lines, count, total, scope) {
    if (lines.length === 0) return emptyCartMarkup();

    const items = lines.map(({ product, qty }) => {
      const atMax = qty >= product.stock;
      const safeName = escapeHtml(product.name);
      const decreaseLabel = qty === 1 ? `Remove ${safeName} from bag` : `Decrease ${safeName} quantity`;
      const increaseLabel = atMax ? `Maximum stock for ${safeName} reached` : `Increase ${safeName} quantity`;
      return `
        <div class="cart-line">
          <div class="cart-thumb ${product.stageClass}" aria-hidden="true">${art(product.art, `${scope}-${product.id}`)}</div>
          <div class="cart-line-main">
            <div class="cart-line-top">
              <div>
                <p class="cart-name">${safeName}</p>
                <p class="cart-unit">${formatSGD(product.price)} each · max ${product.stock}</p>
              </div>
              <button class="remove-btn" type="button" data-remove="${product.id}" aria-label="Remove ${safeName} from bag">×</button>
            </div>
            <div class="cart-line-bottom">
              <div class="qty-stepper" role="group" aria-label="Quantity for ${safeName}">
                <button type="button" data-dec="${product.id}" aria-label="${decreaseLabel}">−</button>
                <output class="qty-value" aria-label="${qty} in bag">${qty}</output>
                <button type="button" data-inc="${product.id}" aria-label="${increaseLabel}"${atMax ? " disabled" : ""}>+</button>
              </div>
              <span class="line-total" aria-label="Line total ${formatSGD(product.price * qty)}">${formatSGD(product.price * qty)}</span>
            </div>
          </div>
        </div>
      `;
    }).join("");

    return `
      <div class="cart-lines">${items}</div>
      <div class="cart-summary">
        <div class="summary-row"><span>Items</span><span>${count}</span></div>
        <div class="summary-row"><span>Currency</span><span>SGD</span></div>
        <div class="total-row">
          <span class="total-label">Total</span>
          <span class="total-amount" aria-label="Total ${formatSGD(total)}">${formatSGD(total)}</span>
        </div>
        <p class="cart-note"><span class="note-mark" aria-hidden="true">*</span><span>Demo bag only — no account, payment or checkout.</span></p>
        <button class="clear-btn" type="button" data-clear>Clear bag</button>
      </div>
    `;
  }

  function renderCart() {
    const lines = products.filter((product) => (cart[product.id] || 0) > 0).map((product) => ({
      product,
      qty: cart[product.id]
    }));
    const count = lines.reduce((sum, line) => sum + line.qty, 0);
    const total = lines.reduce((sum, line) => sum + line.qty * line.product.price, 0);
    const itemWord = count === 1 ? "item" : "items";

    els.headerCount.textContent = String(count);
    els.mobileCount.textContent = String(count);
    els.desktopCount.textContent = String(count);
    els.sheetCount.textContent = String(count);
    els.mobileSub.textContent = `${count} ${itemWord}`;
    els.mobileTotal.textContent = formatSGD(total);

    els.headerBagBtn.setAttribute("aria-label", `Open your bag, ${count} ${itemWord}, total ${formatSGD(total)}`);
    els.openBagBtn.setAttribute("aria-label", `View your bag, ${count} ${itemWord}, total ${formatSGD(total)}`);

    const sheetScroll = els.sheetCart.scrollTop;
    els.desktopCart.innerHTML = cartMarkup(lines, count, total, "d");
    els.sheetCart.innerHTML = cartMarkup(lines, count, total, "s");
    els.sheetCart.scrollTop = sheetScroll;
  }

  /* ------------------------------------------------------------------------
     Cart actions
     ------------------------------------------------------------------------ */
  let toastTimer = null;

  function showToast(message) {
    window.clearTimeout(toastTimer);
    els.toast.textContent = message;
    els.toast.classList.add("is-visible");
    toastTimer = window.setTimeout(() => {
      els.toast.classList.remove("is-visible");
    }, 2300);
  }

  function bumpMobileBar() {
    els.openBagBtn.classList.remove("is-bumped");
    void els.openBagBtn.offsetWidth;
    els.openBagBtn.classList.add("is-bumped");
  }

  function commit(addedId = null) {
    saveCart();
    syncProductButtons();
    renderCart();
    if (addedId) {
      const product = productById.get(addedId);
      if (product) showToast(`${product.name} added to your bag.`);
      bumpMobileBar();
    }
  }

  function addToCart(id) {
    const product = productById.get(id);
    if (!product || product.stock <= 0) return;
    const current = cart[id] || 0;
    if (current >= product.stock) return;
    cart[id] = current + 1;
    commit(id);
  }

  function changeQty(id, delta) {
    const product = productById.get(id);
    if (!product) return;
    const next = (cart[id] || 0) + delta;
    if (next <= 0) {
      delete cart[id];
    } else {
      cart[id] = Math.min(next, product.stock);
    }
    commit();
  }

  function removeFromCart(id) {
    if (!cart[id]) return;
    delete cart[id];
    commit();
  }

  function clearBag() {
    if (Object.keys(cart).length === 0) return;
    cart = {};
    commit();
  }

  /* ------------------------------------------------------------------------
     Mobile sheet + navigation
     ------------------------------------------------------------------------ */
  function openBag() {
    if (desktopQuery.matches) {
      els.bagPanel.scrollIntoView({
        behavior: prefersReducedMotion() ? "auto" : "smooth",
        block: "nearest"
      });
      els.bagPanel.focus({ preventScroll: true });
      return;
    }

    renderCart();
    els.sheetCart.scrollTop = 0;
    if (!els.bagDialog.open) els.bagDialog.showModal();
    document.documentElement.classList.add("sheet-open");
  }

  function closeBag() {
    if (els.bagDialog.open) els.bagDialog.close();
    document.documentElement.classList.remove("sheet-open");
  }

  function browseDrop() {
    if (els.bagDialog.open) closeBag();
    const shop = document.getElementById("shop");
    if (shop) {
      shop.scrollIntoView({
        behavior: prefersReducedMotion() ? "auto" : "smooth",
        block: "start"
      });
    }
  }

  els.headerBagBtn.addEventListener("click", openBag);
  els.openBagBtn.addEventListener("click", openBag);
  els.closeBagBtn.addEventListener("click", closeBag);

  els.bagDialog.addEventListener("click", (event) => {
    if (event.target === els.bagDialog) closeBag();
  });

  els.bagDialog.addEventListener("close", () => {
    document.documentElement.classList.remove("sheet-open");
    if (!desktopQuery.matches) els.openBagBtn.focus({ preventScroll: true });
  });

  desktopQuery.addEventListener("change", (event) => {
    if (event.matches && els.bagDialog.open) {
      els.bagDialog.close();
    }
  });

  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest("button");
    if (!button || button.disabled) return;

    const { add, inc, dec, remove, clear, browse } = button.dataset;

    if (button.hasAttribute("data-retry")) {
      retryInventory();
    } else if (add) {
      addToCart(add);
    } else if (inc) {
      changeQty(inc, 1);
    } else if (dec) {
      changeQty(dec, -1);
    } else if (remove) {
      removeFromCart(remove);
    } else if (clear !== undefined) {
      clearBag();
    } else if (browse !== undefined) {
      browseDrop();
    }
  });

  /* ------------------------------------------------------------------------
     Boot
     ------------------------------------------------------------------------ */
  renderLoadingState();
  renderCart();
  void refreshInventory();
  startInventorySync();
})();
