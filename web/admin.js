(() => {
  "use strict";

  const API_BASE = "/functions/v1/app/api";
  const MAX_NAME = 120;
  const MAX_COLOR = 80;
  const MAX_DETAIL = 80;
  const MAX_PRICE = 999999;
  const MAX_STOCK = 9999;
  const LOW_STOCK = 3;

  const ERROR_COPY = {
    unauthorized: "That staff token wasn't accepted. Check the token and try again.",
    staff_not_configured:
      "Staff access isn't configured on this site yet. Add the STAFF_TOKEN secret in Qoder Sites settings, then try again.",
    invalid_name: "Product name must be 1–120 characters.",
    invalid_color: "Color must be 1–80 characters.",
    invalid_detail: "Detail must be 1–80 characters.",
    invalid_price: "Price must be a whole number from S$0 to S$999,999.",
    invalid_stock: "Stock must be a whole number from 0 to 9,999.",
    invalid_input: "Some fields were rejected. Check the values and try again.",
    invalid_content_type: "The request was rejected by the inventory API. Refresh and try again.",
    product_not_found: "That product no longer exists. Refresh inventory.",
    write_conflict: "Another change happened at the same time. Refresh and try again.",
    stock_limit: "Stock cannot exceed 9,999 units.",
    inventory_corrupt: "Inventory data needs attention on the server. Refresh and try again.",
    inventory_unavailable: "The inventory service is temporarily unavailable. Try again shortly.",
    network_error: "Could not reach the site inventory API. Check your connection and try again."
  };

  const $ = (id) => document.getElementById(id);
  const refs = {
    authPanel: $("authPanel"),
    adminPanel: $("adminPanel"),
    unlockForm: $("unlockForm"),
    tokenInput: $("staffToken"),
    showToken: $("showToken"),
    unlockError: $("unlockError"),
    unlockBtn: $("unlockBtn"),
    unlockBtnLabel: $("unlockBtnLabel"),
    adminSub: $("adminSub"),
    refreshBtn: $("refreshBtn"),
    lockBtn: $("lockBtn"),
    statProducts: $("statProducts"),
    statUnits: $("statUnits"),
    statSoldOut: $("statSoldOut"),
    statLowNote: $("statLowNote"),
    globalBanner: $("globalBanner"),
    productList: $("productList"),
    emptyState: $("emptyState"),
    emptyRefreshBtn: $("emptyRefreshBtn"),
    signedInBadge: $("signedInBadge"),
    signedInText: $("signedInText")
  };

  const state = {
    token: "",
    products: [],
    updatedAt: null,
    busy: false,
    statuses: new Map()
  };

  class ApiError extends Error {
    constructor(code, status, message) {
      super(message || ERROR_COPY[code] || "Something went wrong. Try again.");
      this.code = code;
      this.status = status;
      this.isAuth = status === 401 || status === 403 || code === "unauthorized";
    }
  }

  function messageForError(code, status, supplied) {
    if (typeof supplied === "string" && supplied.trim() && supplied.length < 240) return supplied.trim();
    if (ERROR_COPY[code]) return ERROR_COPY[code];
    if (status === 401 || status === 403) return ERROR_COPY.unauthorized;
    if (status >= 500) return ERROR_COPY.inventory_unavailable;
    return "Something went wrong. Try again.";
  }

  async function api(path, { method = "GET", body } = {}) {
    const headers = {
      Accept: "application/json",
      "X-Staff-Token": state.token
    };
    const init = {
      method,
      headers,
      credentials: "same-origin",
      cache: "no-store"
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    let response;
    try {
      response = await fetch(`${API_BASE}${path}`, init);
    } catch {
      throw new ApiError("network_error", 0);
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok) {
      const rawError = payload && payload.error;
      const code =
        typeof rawError === "string"
          ? rawError
          : rawError && typeof rawError.code === "string"
            ? rawError.code
            : payload && typeof payload.code === "string"
              ? payload.code
              : response.status === 401
                ? "unauthorized"
                : "request_failed";
      const supplied =
        rawError && typeof rawError === "object" && typeof rawError.message === "string"
          ? rawError.message
          : payload && typeof payload.message === "string"
            ? payload.message
            : "";
      throw new ApiError(
        code,
        response.status,
        messageForError(code, response.status, supplied && !/internal|error/i.test(supplied) ? supplied : "")
      );
    }

    return payload;
  }

  function formatClock(value) {
    const date = value ? new Date(value) : new Date();
    if (Number.isNaN(date.getTime())) return "just now";
    return date.toLocaleTimeString("en-SG", { hour: "2-digit", minute: "2-digit" });
  }

  function findProduct(id) {
    return state.products.find((product) => product.id === id) || null;
  }

  function findCard(id) {
    return Array.from(refs.productList.querySelectorAll("[data-product-id]")).find(
      (card) => card.dataset.productId === id
    ) || null;
  }

  function setCardStatus(id, tone, text) {
    state.statuses.set(id, { tone, text });
    const card = findCard(id);
    if (!card) return;
    const status = card.querySelector("[data-status]");
    if (!status) return;
    status.textContent = text;
    if (tone) status.dataset.tone = tone;
    else delete status.dataset.tone;
  }

  function setGlobalBanner(text, tone) {
    if (!text) {
      refs.globalBanner.hidden = true;
      refs.globalBanner.textContent = "";
      delete refs.globalBanner.dataset.tone;
      return;
    }
    refs.globalBanner.textContent = text;
    refs.globalBanner.hidden = false;
    refs.globalBanner.dataset.tone = tone || "";
  }

  function renderSummary() {
    const products = state.products;
    const units = products.reduce(
      (sum, product) => sum + (Number.isInteger(product.stock) ? product.stock : 0),
      0
    );
    const soldOut = products.filter((product) => product.stock <= 0).length;
    const low = products.filter(
      (product) => product.stock > 0 && product.stock < LOW_STOCK
    ).length;

    refs.statProducts.textContent = String(products.length);
    refs.statUnits.textContent = units.toLocaleString("en-SG");
    refs.statSoldOut.textContent = String(soldOut);
    refs.statLowNote.textContent = `${low} low stock`;

    const count = products.length;
    refs.adminSub.textContent = `${count} product${count === 1 ? "" : "s"} · SGD · last update ${formatClock(state.updatedAt)}`;
  }

  function stockLabel(stock) {
    if (stock <= 0) return "Sold out";
    if (stock === 1) return "1 unit left";
    return `${stock} units left`;
  }

  function stockLevel(stock) {
    if (stock <= 0) return "out";
    if (stock < LOW_STOCK) return "low";
    return "ok";
  }

  function safeSwatch(value) {
    return typeof value === "string" && /^#[0-9a-f]{3,8}$/i.test(value) ? value : "#d8d2c4";
  }

  function makeField(labelText, fieldName, value, options = {}) {
    const label = document.createElement("label");
    label.className = `field ${options.className || ""}`.trim();

    const span = document.createElement("span");
    span.textContent = labelText;
    label.appendChild(span);

    const input = document.createElement("input");
    input.name = fieldName;
    input.dataset.field = fieldName;
    input.value = value === undefined || value === null ? "" : String(value);
    input.required = true;
    input.autocomplete = "off";
    input.spellcheck = false;
    if (options.type) input.type = options.type;
    if (options.maxLength) input.maxLength = options.maxLength;
    if (options.min !== undefined) input.min = String(options.min);
    if (options.max !== undefined) input.max = String(options.max);
    if (options.step !== undefined) input.step = String(options.step);
    if (options.inputMode) input.inputMode = options.inputMode;

    label.appendChild(input);
    return label;
  }

  function createProductCard(product) {
    const card = document.createElement("article");
    card.className = "admin-product";
    card.dataset.productId = product.id;

    const head = document.createElement("header");
    head.className = "product-head";

    const swatch = document.createElement("span");
    swatch.className = "product-swatch";
    swatch.style.setProperty("--swatch", safeSwatch(product.swatch));
    swatch.setAttribute("aria-hidden", "true");
    head.appendChild(swatch);

    const copy = document.createElement("div");
    copy.className = "product-head-copy";

    const no = document.createElement("span");
    no.className = "product-no";
    no.textContent = `NO. ${product.no || "—"} · ${product.id}`;
    copy.appendChild(no);

    const title = document.createElement("h2");
    title.className = "product-title";
    title.textContent = product.name;
    copy.appendChild(title);

    const meta = document.createElement("p");
    meta.className = "product-meta";
    meta.textContent = `${product.colorName} · ${product.detail} · S$${product.price}`;
    copy.appendChild(meta);
    head.appendChild(copy);

    const pill = document.createElement("span");
    pill.className = "stock-pill";
    pill.dataset.stockPill = "";
    pill.dataset.level = stockLevel(product.stock);
    pill.textContent = stockLabel(product.stock);
    head.appendChild(pill);

    card.appendChild(head);

    const form = document.createElement("form");
    form.className = "product-form";
    form.noValidate = true;

    const grid = document.createElement("div");
    grid.className = "field-grid";
    grid.appendChild(
      makeField("Product name", "name", product.name, {
        className: "field-name",
        maxLength: MAX_NAME
      })
    );
    grid.appendChild(
      makeField("Color", "colorName", product.colorName, {
        className: "field-color",
        maxLength: MAX_COLOR
      })
    );
    grid.appendChild(
      makeField("Detail", "detail", product.detail, {
        className: "field-detail",
        maxLength: MAX_DETAIL
      })
    );
    grid.appendChild(
      makeField("Price (S$)", "price", product.price, {
        className: "field-price",
        type: "number",
        min: 0,
        max: MAX_PRICE,
        step: 1,
        inputMode: "numeric"
      })
    );
    grid.appendChild(
      makeField("Stock", "stock", product.stock, {
        className: "field-stock",
        type: "number",
        min: 0,
        max: MAX_STOCK,
        step: 1,
        inputMode: "numeric"
      })
    );
    form.appendChild(grid);

    const foot = document.createElement("div");
    foot.className = "form-foot";

    const status = document.createElement("p");
    status.className = "form-status";
    status.dataset.status = "";
    status.setAttribute("role", "status");
    const existingStatus = state.statuses.get(product.id);
    if (existingStatus) {
      status.textContent = existingStatus.text;
      if (existingStatus.tone) status.dataset.tone = existingStatus.tone;
    }
    foot.appendChild(status);

    const buttons = document.createElement("div");
    buttons.className = "form-buttons";

    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "btn-quiet";
    resetBtn.dataset.reset = "";
    resetBtn.textContent = "Reset";
    resetBtn.addEventListener("click", () => {
      const current = findProduct(product.id);
      if (!current) return;
      fillForm(form, current);
      clearInvalid(form);
      setCardStatus(product.id, "", "");
    });
    buttons.appendChild(resetBtn);

    const saveBtn = document.createElement("button");
    saveBtn.type = "submit";
    saveBtn.className = "btn-save";
    saveBtn.dataset.save = "";
    saveBtn.textContent = "Save changes";
    buttons.appendChild(saveBtn);

    foot.appendChild(buttons);
    form.appendChild(foot);

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      await saveProduct(product.id, form);
    });

    card.appendChild(form);
    return card;
  }

  function renderProducts() {
    refs.productList.textContent = "";
    refs.productList.setAttribute("aria-busy", "false");

    if (!state.products.length) {
      refs.emptyState.hidden = false;
      return;
    }
    refs.emptyState.hidden = true;

    const fragment = document.createDocumentFragment();
    for (const product of state.products) {
      fragment.appendChild(createProductCard(product));
    }
    refs.productList.appendChild(fragment);
  }

  function applyInventory(payload) {
    state.products = Array.isArray(payload && payload.products) ? payload.products : [];
    state.updatedAt = (payload && payload.updatedAt) || new Date().toISOString();
    renderSummary();
    renderProducts();
  }

  function fillForm(form, product) {
    const values = {
      name: product.name,
      colorName: product.colorName,
      detail: product.detail,
      price: product.price,
      stock: product.stock
    };
    for (const [field, value] of Object.entries(values)) {
      const input = form.querySelector(`[data-field="${field}"]`);
      if (input) input.value = value === undefined || value === null ? "" : String(value);
    }
  }

  function clearInvalid(form) {
    for (const input of form.querySelectorAll("[data-field]")) {
      input.removeAttribute("aria-invalid");
    }
  }

  function validateForm(form) {
    const values = {};
    const errors = {};
    const inputs = {};
    for (const input of form.querySelectorAll("[data-field]")) {
      inputs[input.dataset.field] = input;
      input.removeAttribute("aria-invalid");
    }

    const name = (inputs.name.value || "").trim();
    if (!name || name.length > MAX_NAME) errors.name = ERROR_COPY.invalid_name;
    values.name = name;

    const colorName = (inputs.colorName.value || "").trim();
    if (!colorName || colorName.length > MAX_COLOR) errors.colorName = ERROR_COPY.invalid_color;
    values.colorName = colorName;

    const detail = (inputs.detail.value || "").trim();
    if (!detail || detail.length > MAX_DETAIL) errors.detail = ERROR_COPY.invalid_detail;
    values.detail = detail;

    const priceRaw = (inputs.price.value || "").trim();
    const price = /^\d+$/.test(priceRaw) ? Number(priceRaw) : NaN;
    if (!Number.isInteger(price) || price < 0 || price > MAX_PRICE) {
      errors.price = ERROR_COPY.invalid_price;
    }
    values.price = price;

    const stockRaw = (inputs.stock.value || "").trim();
    const stock = /^\d+$/.test(stockRaw) ? Number(stockRaw) : NaN;
    if (!Number.isInteger(stock) || stock < 0 || stock > MAX_STOCK) {
      errors.stock = ERROR_COPY.invalid_stock;
    }
    values.stock = stock;

    const keys = Object.keys(errors);
    if (keys.length) {
      for (const key of keys) {
        if (inputs[key]) inputs[key].setAttribute("aria-invalid", "true");
      }
      if (inputs[keys[0]]) inputs[keys[0]].focus();
      return { ok: false, error: errors[keys[0]] };
    }
    return { ok: true, values };
  }

  function setFormBusy(form, busy) {
    form.dataset.busy = busy ? "true" : "false";
    for (const control of form.querySelectorAll("input, button")) {
      control.disabled = busy;
    }
    const save = form.querySelector("[data-save]");
    if (save) save.textContent = busy ? "Saving…" : "Save changes";
  }

  function sameValues(product, values) {
    return (
      product.name === values.name &&
      product.colorName === values.colorName &&
      product.detail === values.detail &&
      product.price === values.price &&
      product.stock === values.stock
    );
  }

  async function saveProduct(id, form) {
    if (state.busy || form.dataset.busy === "true") return;
    const current = findProduct(id);
    if (!current) {
      setGlobalBanner(ERROR_COPY.product_not_found, "error");
      return;
    }

    const validation = validateForm(form);
    if (!validation.ok) {
      setCardStatus(id, "error", validation.error);
      return;
    }
    if (sameValues(current, validation.values)) {
      setCardStatus(id, "", "No changes to save.");
      return;
    }

    state.busy = true;
    setFormBusy(form, true);
    setCardStatus(id, "", "Saving changes…");
    try {
      const payload = await api(`/products/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: validation.values
      });
      const products = Array.isArray(payload && payload.products) ? payload.products : state.products;
      state.products = products;
      state.updatedAt = (payload && payload.updatedAt) || new Date().toISOString();
      state.statuses.clear();
      state.statuses.set(id, {
        tone: "ok",
        text: "Saved. The storefront updates within a few seconds."
      });
      setGlobalBanner("");
      renderSummary();
      renderProducts();
    } catch (error) {
      const message =
        error instanceof ApiError ? error.message : ERROR_COPY.inventory_unavailable;
      if (error instanceof ApiError && error.isAuth) {
        lockAdmin(message);
        return;
      }
      setFormBusy(form, false);
      setCardStatus(id, "error", message);
    } finally {
      state.busy = false;
    }
  }

  function setAuthBusy(busy) {
    refs.unlockBtn.disabled = busy;
    refs.tokenInput.disabled = busy;
    refs.showToken.disabled = busy;
    refs.unlockBtnLabel.textContent = busy ? "Checking staff access…" : "Unlock inventory";
  }

  function lockAdmin(message) {
    state.token = "";
    state.products = [];
    state.updatedAt = null;
    state.busy = false;
    state.statuses.clear();
    refs.productList.textContent = "";
    refs.productList.setAttribute("aria-busy", "false");
    refs.emptyState.hidden = true;
    refs.globalBanner.hidden = true;
    refs.adminPanel.hidden = true;
    refs.authPanel.hidden = false;
    refs.tokenInput.value = "";
    refs.tokenInput.type = "password";
    refs.showToken.checked = false;
    refs.unlockError.textContent = message || "";
    setAuthBusy(false);
    refs.tokenInput.focus();
  }

  async function refreshInventory() {
    if (!state.token || state.busy) return;
    refs.refreshBtn.disabled = true;
    refs.productList.setAttribute("aria-busy", "true");
    setGlobalBanner("");
    try {
      const payload = await api("/staff/inventory");
      state.statuses.clear();
      applyInventory(payload);
    } catch (error) {
      const message =
        error instanceof ApiError ? error.message : ERROR_COPY.inventory_unavailable;
      if (error instanceof ApiError && error.isAuth) {
        lockAdmin(message);
        return;
      }
      setGlobalBanner(message, "error");
    } finally {
      refs.refreshBtn.disabled = false;
      refs.productList.setAttribute("aria-busy", "false");
    }
  }

  async function unlock(event) {
    event.preventDefault();
    if (state.busy) return;
    refs.unlockError.textContent = "";
    const token = refs.tokenInput.value.trim();
    refs.tokenInput.value = "";
    refs.tokenInput.type = "password";
    refs.showToken.checked = false;
    if (!token) {
      refs.unlockError.textContent = "Enter the staff token to unlock editing.";
      refs.tokenInput.focus();
      return;
    }

    state.token = token;
    state.busy = true;
    setAuthBusy(true);
    try {
      await api("/staff/session");
      const payload = await api("/staff/inventory");
      state.statuses.clear();
      state.busy = false;
      applyInventory(payload);
      setGlobalBanner("");
      refs.authPanel.hidden = true;
      refs.adminPanel.hidden = false;
    } catch (error) {
      state.token = "";
      state.busy = false;
      const message =
        error instanceof ApiError ? error.message : ERROR_COPY.inventory_unavailable;
      refs.unlockError.textContent = message;
      refs.tokenInput.focus();
    } finally {
      state.busy = false;
      setAuthBusy(false);
    }
  }

  async function loadSignedIn() {
    try {
      const response = await fetch("/__qoder_auth/me", {
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store"
      });
      if (!response.ok) return;
      const me = await response.json();
      const name = me && typeof me.name === "string" ? me.name.trim() : "";
      const userId =
        me && typeof me.user_id === "string"
          ? me.user_id
          : me && typeof me.id === "string"
            ? me.id
            : "";
      const label = name || userId;
      if (!label) return;
      refs.signedInBadge.textContent = `Signed in · ${label}`;
      refs.signedInBadge.hidden = false;
      refs.signedInText.textContent =
        name && userId && name !== userId
          ? `Signed in to Qoder as ${name} (${userId}).`
          : `Signed in to Qoder as ${label}.`;
      refs.signedInText.hidden = false;
    } catch {
      /* The private-site gateway owns Qoder sign-in; this banner is optional. */
    }
  }

  refs.unlockForm.addEventListener("submit", unlock);
  refs.showToken.addEventListener("change", () => {
    refs.tokenInput.type = refs.showToken.checked ? "text" : "password";
  });
  refs.refreshBtn.addEventListener("click", refreshInventory);
  refs.emptyRefreshBtn.addEventListener("click", refreshInventory);
  refs.lockBtn.addEventListener("click", () => lockAdmin(""));
  window.addEventListener("pagehide", () => {
    state.token = "";
  });

  loadSignedIn();
})();
