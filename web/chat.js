const CHAT_URL = "/functions/v1/app/api/chat";
const HEALTH_URL = "/functions/v1/app/api/chat/health";
const INVENTORY_URL = "/functions/v1/app/api/inventory";
const TOOL_NAME = "lookup_stock_and_price";
const MAX_ROUNDS = 4;
const CHAT_TIMEOUT_MS = 60000;
const HEALTH_TIMEOUT_MS = 10000;
const LOOKUP_TIMEOUT_MS = 10000;
const MAX_CHAT_BYTES = 65536;
const MAX_INVENTORY_BYTES = 65536;
const LIVE_UNVERIFIED_TEXT = "Live inventory data could not be verified right now.";
const SESSION_EXPIRED_TEXT =
  "Your session has expired, so live inventory data could not be verified. Sign in again and retry.";

class ChatClientError extends Error {
  constructor(code) {
    super(code);
    this.name = "ChatClientError";
    this.code = code;
  }
}

class ChatHttpError extends Error {
  constructor(status, body) {
    super("http_error");
    this.name = "ChatHttpError";
    this.status = status;
    this.body = body;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasControlCharacters(value) {
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
}

function normalizeTokens(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function optionalProductText(value) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.length > 200 || hasControlCharacters(value)) {
    throw new Error("invalid_inventory_payload");
  }
  return value;
}

export function normalizeProductsPayload(payload) {
  if (
    !isRecord(payload) ||
    payload.currency !== "SGD" ||
    !Array.isArray(payload.products) ||
    payload.products.length > 100
  ) {
    throw new Error("invalid_inventory_payload");
  }
  const seen = new Set();
  return payload.products.map((product) => {
    if (!isRecord(product)) throw new Error("invalid_inventory_payload");
    const { id, name, price, stock } = product;
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || seen.has(id)) {
      throw new Error("invalid_inventory_payload");
    }
    seen.add(id);
    if (typeof name !== "string") throw new Error("invalid_inventory_payload");
    const cleanName = name.trim();
    if (
      !cleanName ||
      [...cleanName].length > 120 ||
      hasControlCharacters(cleanName)
    ) {
      throw new Error("invalid_inventory_payload");
    }
    if (!Number.isInteger(price) || price < 0 || price > 999999) {
      throw new Error("invalid_inventory_payload");
    }
    if (!Number.isInteger(stock) || stock < 0 || stock > 9999) {
      throw new Error("invalid_inventory_payload");
    }
    return {
      id,
      name: cleanName,
      price,
      stock,
      colorName: optionalProductText(product.colorName),
      detail: optionalProductText(product.detail),
      artLabel: optionalProductText(product.artLabel),
    };
  });
}

export function matchProduct(products, query) {
  const list = Array.isArray(products) ? products : [];
  const queryText = typeof query === "string" ? query.trim() : "";
  const queryTokens = normalizeTokens(queryText);
  if (!queryTokens.length) return { status: "all", matches: list.slice() };
  const queryPhrase = queryTokens.join(" ");
  if (["all", "all products", "everything"].includes(queryPhrase)) {
    return { status: "all", matches: list.slice() };
  }
  const queryId = queryText.toLowerCase().replace(/[^a-z0-9-]+/g, "");
  const exact = list.filter(
    (product) =>
      (queryId && product.id === queryId) ||
      normalizeTokens(product.name).join(" ") === queryPhrase,
  );
  if (exact.length === 1) return { status: "one", matches: exact };
  if (exact.length > 1) return { status: "ambiguous", matches: exact };
  const matches = list.filter((product) => {
    const haystack = new Set([
      ...normalizeTokens(product.name),
      ...normalizeTokens(product.id),
      ...normalizeTokens(product.colorName),
      ...normalizeTokens(product.detail),
      ...normalizeTokens(product.artLabel),
    ]);
    return queryTokens.every((token) => haystack.has(token));
  });
  if (matches.length === 1) return { status: "one", matches };
  if (matches.length > 1) return { status: "ambiguous", matches };
  return { status: "none", matches: [] };
}

function toolError() {
  return { isError: true, text: LIVE_UNVERIFIED_TEXT };
}

export function toolResultForAction(action, payload) {
  if (!isRecord(action) || action.name !== TOOL_NAME) return toolError();
  const rawInput = action.input === undefined ? {} : action.input;
  if (!isRecord(rawInput) || Object.keys(rawInput).some((key) => key !== "product")) {
    return toolError();
  }
  let query = "";
  if (Object.hasOwn(rawInput, "product") && rawInput.product !== undefined && rawInput.product !== null) {
    if (typeof rawInput.product !== "string") return toolError();
    query = rawInput.product.trim();
    if ([...query].length > 200 || hasControlCharacters(query)) return toolError();
  }
  let products;
  try {
    products = normalizeProductsPayload(payload);
  } catch {
    return toolError();
  }
  const result = matchProduct(products, query);
  if (result.status === "all") {
    return {
      isError: false,
      text: JSON.stringify({
        products: result.matches.map((product) => ({
          name: product.name,
          priceSGD: product.price,
          stock: product.stock,
        })),
      }),
    };
  }
  if (result.status === "one") {
    const product = result.matches[0];
    return {
      isError: false,
      text: JSON.stringify({
        name: product.name,
        priceSGD: product.price,
        stock: product.stock,
      }),
    };
  }
  if (result.status === "ambiguous") {
    return {
      isError: false,
      text: JSON.stringify({
        status: "ambiguous",
        matches: result.matches.map((product) => product.name),
      }),
    };
  }
  return { isError: false, text: JSON.stringify({ status: "not_found", matches: [] }) };
}

function createTimeoutSignal(timeoutMs, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
    },
  };
}

async function readBoundedJson(response, maxBytes) {
  const contentType = response.headers.get("content-type") || "";
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    await response.body?.cancel().catch(() => {});
    throw new ChatClientError("invalid_response");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new ChatClientError("invalid_response");
  let size = 0;
  const chunks = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ChatClientError("invalid_response");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ChatClientError) throw error;
    throw new ChatClientError("invalid_response");
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ChatClientError("invalid_response");
  }
}

async function readMaybeJson(response, maxBytes) {
  const contentType = response.headers.get("content-type") || "";
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  try {
    return await readBoundedJson(response, maxBytes);
  } catch {
    return null;
  }
}

function makeRequestId() {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") return cryptoApi.randomUUID();
  const bytes = new Uint8Array(16);
  cryptoApi.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeActionInput(input) {
  if (!isRecord(input) || Object.keys(input).some((key) => key !== "product")) return null;
  if (!Object.hasOwn(input, "product") || input.product === undefined || input.product === null) return {};
  if (typeof input.product !== "string") return null;
  const trimmed = input.product.trim();
  if (!trimmed) return {};
  if ([...trimmed].length > 200 || hasControlCharacters(trimmed)) return null;
  return { product: trimmed };
}

function validateChatResponse(body, expectedRequestId) {
  const invalid = () => new ChatClientError("invalid_response");
  if (!isRecord(body) || body.requestId !== expectedRequestId) throw invalid();
  if (body.state === "answered") {
    if (Object.keys(body).some((key) => !["state", "requestId", "answer", "usage"].includes(key))) {
      throw invalid();
    }
    if (typeof body.answer !== "string" || !body.answer.trim()) throw invalid();
    const answer = body.answer.trim();
    if ([...answer].length > 8192 || hasControlCharacters(answer)) throw invalid();
    let usage = null;
    if (body.usage !== undefined && body.usage !== null) {
      if (
        !isRecord(body.usage) ||
        Object.keys(body.usage).some((key) => key !== "totalCredits") ||
        typeof body.usage.totalCredits !== "number" ||
        !Number.isFinite(body.usage.totalCredits) ||
        body.usage.totalCredits < 0
      ) {
        throw invalid();
      }
      usage = { totalCredits: body.usage.totalCredits };
    }
    return { state: "answered", answer, usage };
  }
  if (body.state === "requires_action") {
    if (Object.keys(body).some((key) => !["state", "requestId", "continuation", "actions"].includes(key))) {
      throw invalid();
    }
    if (
      typeof body.continuation !== "string" ||
      body.continuation.length < 20 ||
      body.continuation.length > 4096 ||
      !/^[A-Za-z0-9_.-]+$/.test(body.continuation)
    ) {
      throw invalid();
    }
    if (!Array.isArray(body.actions) || body.actions.length < 1 || body.actions.length > 8) {
      throw invalid();
    }
    const ids = new Set();
    const actions = body.actions.map((action) => {
      if (
        !isRecord(action) ||
        Object.keys(action).length !== 3 ||
        !Object.hasOwn(action, "id") ||
        !Object.hasOwn(action, "name") ||
        !Object.hasOwn(action, "input") ||
        typeof action.id !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(action.id) ||
        ids.has(action.id) ||
        typeof action.name !== "string" ||
        !action.name ||
        action.name.length > 128
      ) {
        throw invalid();
      }
      const input = normalizeActionInput(action.input);
      if (!input) throw invalid();
      ids.add(action.id);
      return { id: action.id, name: action.name, input };
    });
    return { state: "requires_action", continuation: body.continuation, actions };
  }
  throw invalid();
}

function mapChatError(error) {
  if (error instanceof ChatHttpError) {
    if (error.status === 401 || error.status === 403) return new ChatClientError("sign_in_required");
    if (error.status === 409) return new ChatClientError("session_expired");
    if (error.status === 503) return new ChatClientError("chat_unavailable");
    return new ChatClientError("chat_unavailable");
  }
  if (error instanceof ChatClientError) return error;
  return new ChatClientError("chat_unavailable");
}

export function userMessageForError(error) {
  const code = error && typeof error === "object" ? error.code : "";
  if (code === "cancelled") return "";
  if (code === "invalid_message") return "Type a product question first.";
  if (code === "sign_in_required" || code === "session_expired") return SESSION_EXPIRED_TEXT;
  return "Live inventory data could not be verified right now. Please try again later.";
}

function healthMessage(code) {
  if (code === "sign_in_required") {
    return "Sign in to Qoder to check live stock and prices. Live inventory data could not be verified.";
  }
  return "Live stock chat is unavailable right now, so live inventory data could not be verified.";
}

export function createChatClient(options = {}) {
  const fetchImpl = options.fetchImpl || ((...args) => globalThis.fetch(...args));
  const endpoints = {
    chat: CHAT_URL,
    health: HEALTH_URL,
    inventory: INVENTORY_URL,
    ...(options.endpoints || {}),
  };
  const chatTimeoutMs = options.chatTimeoutMs || CHAT_TIMEOUT_MS;
  const healthTimeoutMs = options.healthTimeoutMs || HEALTH_TIMEOUT_MS;
  const lookupTimeoutMs = options.lookupTimeoutMs || LOOKUP_TIMEOUT_MS;

  async function fetchJson(url, { method = "GET", headers = {}, body, timeoutMs, maxBytes, signal }) {
    const timeout = createTimeoutSignal(timeoutMs, signal);
    try {
      let response;
      try {
        response = await fetchImpl(url, {
          method,
          headers: { Accept: "application/json", ...headers },
          body,
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
          signal: timeout.signal,
        });
      } catch {
        throw new ChatClientError(signal?.aborted ? "cancelled" : "unavailable");
      }
      if (!response.ok) {
        const errorBody = await readMaybeJson(response, 4096);
        throw new ChatHttpError(response.status, errorBody);
      }
      return await readBoundedJson(response, maxBytes);
    } finally {
      timeout.cleanup();
    }
  }

  async function checkHealth() {
    try {
      const body = await fetchJson(endpoints.health, {
        method: "GET",
        timeoutMs: healthTimeoutMs,
        maxBytes: 2048,
      });
      if (!isRecord(body) || body.state !== "ready") {
        return { ok: false, code: "service_unavailable" };
      }
      return { ok: true };
    } catch (error) {
      if (error instanceof ChatHttpError) {
        if (error.status === 401 || error.status === 403) return { ok: false, code: "sign_in_required" };
        if (error.status === 503) return { ok: false, code: "service_unavailable" };
        return { ok: false, code: "unavailable" };
      }
      return { ok: false, code: "unavailable" };
    }
  }

  async function fetchInventory(signal) {
    try {
      return await fetchJson(endpoints.inventory, {
        method: "GET",
        timeoutMs: lookupTimeoutMs,
        maxBytes: MAX_INVENTORY_BYTES,
        signal,
      });
    } catch (error) {
      if (error instanceof ChatHttpError) {
        if (error.status === 401 || error.status === 403) throw new ChatClientError("session_expired");
        throw new ChatClientError("lookup_failed");
      }
      if (error instanceof ChatClientError && error.code === "cancelled") throw error;
      throw new ChatClientError("lookup_failed");
    }
  }

  async function ask(message, { onStatus, signal } = {}) {
    const text = typeof message === "string" ? message.trim() : "";
    if (!text || [...text].length > 2000 || hasControlCharacters(text)) {
      throw new ChatClientError("invalid_message");
    }
    const notify = (status) => {
      if (typeof onStatus === "function") {
        try {
          onStatus(status);
        } catch {
          /* UI status callback is best-effort. */
        }
      }
    };
    const requestId = makeRequestId();
    notify("Checking live stock…");
    let responseBody;
    try {
      responseBody = await fetchJson(endpoints.chat, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestId, message: text }),
        timeoutMs: chatTimeoutMs,
        maxBytes: MAX_CHAT_BYTES,
        signal,
      });
    } catch (error) {
      throw mapChatError(error);
    }
    let current = validateChatResponse(responseBody, requestId);
    let rounds = 0;
    let lookupFailed = false;

    while (true) {
      if (current.state === "answered") {
        if (lookupFailed) throw new ChatClientError("lookup_failed");
        return { answer: current.answer, requestId, usage: current.usage, rounds };
      }
      if (rounds >= MAX_ROUNDS) throw new ChatClientError("chat_unavailable");
      notify("Looking up live stock…");
      const results = [];
      for (const action of current.actions) {
        if (signal?.aborted) throw new ChatClientError("cancelled");
        let result;
        if (lookupFailed) {
          result = { isError: true, text: LIVE_UNVERIFIED_TEXT };
        } else if (action.name !== TOOL_NAME) {
          lookupFailed = true;
          result = { isError: true, text: LIVE_UNVERIFIED_TEXT };
        } else {
          try {
            const payload = await fetchInventory(signal);
            result = toolResultForAction(action, payload);
            if (result.isError) lookupFailed = true;
          } catch (error) {
            if (error instanceof ChatClientError && error.code === "cancelled") throw error;
            if (error instanceof ChatClientError && error.code === "session_expired") throw error;
            lookupFailed = true;
            result = { isError: true, text: LIVE_UNVERIFIED_TEXT };
          }
        }
        results.push({ id: action.id, text: result.text, isError: result.isError });
      }
      rounds += 1;
      if (rounds > MAX_ROUNDS) throw new ChatClientError("chat_unavailable");
      notify("Checking the live answer…");
      let nextBody;
      try {
        nextBody = await fetchJson(endpoints.chat, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            requestId,
            continuation: current.continuation,
            results,
          }),
          timeoutMs: chatTimeoutMs,
          maxBytes: MAX_CHAT_BYTES,
          signal,
        });
      } catch (error) {
        throw mapChatError(error);
      }
      current = validateChatResponse(nextBody, requestId);
    }
  }

  return { checkHealth, ask };
}

function initChatUi() {
  const launcher = document.getElementById("chatLauncher");
  const panel = document.getElementById("chatPanel");
  const closeBtn = document.getElementById("chatCloseBtn");
  const log = document.getElementById("chatLog");
  const statusEl = document.getElementById("chatStatus");
  const form = document.getElementById("chatForm");
  const input = document.getElementById("chatInput");
  const sendBtn = document.getElementById("chatSendBtn");
  const sendLabel = document.getElementById("chatSendLabel");
  if (!launcher || !panel || !closeBtn || !log || !statusEl || !form || !input || !sendBtn || !sendLabel) {
    return;
  }
  if (launcher.dataset.chatBound === "true") return;
  launcher.dataset.chatBound = "true";

  const client = createChatClient();
  const state = {
    open: false,
    busy: false,
    healthState: "unknown",
    controller: null,
  };

  function setStatus(text) {
    statusEl.textContent = text || "";
  }

  function appendMessage(role, text, isError = false) {
    if (!text) return;
    const item = document.createElement("div");
    item.className =
      "chat-msg " + (role === "user" ? "chat-msg--user" : "chat-msg--assistant") + (isError ? " chat-msg--error" : "");
    const label = document.createElement("span");
    label.className = "chat-msg-label";
    label.textContent = role === "user" ? "YOU" : "STOCK DESK";
    const body = document.createElement("p");
    body.textContent = text;
    item.append(label, body);
    log.append(item);
    const messages = log.querySelectorAll(".chat-msg");
    for (let index = 0; index < messages.length - 24; index += 1) messages[index].remove();
    log.scrollTop = log.scrollHeight;
  }

  function syncBusy(busy) {
    input.disabled = busy;
    sendBtn.disabled = busy;
    sendBtn.setAttribute("aria-busy", busy ? "true" : "false");
    sendLabel.textContent = busy ? "Checking…" : "Send";
  }

  async function ensureReady() {
    if (state.healthState === "ready") return true;
    state.healthState = "checking";
    setStatus("Checking live stock connection…");
    const result = await client.checkHealth();
    setStatus("");
    if (result.ok) {
      state.healthState = "ready";
      return true;
    }
    state.healthState = result.code || "unavailable";
    appendMessage("assistant", healthMessage(state.healthState), true);
    return false;
  }

  function setOpen(open) {
    if (state.open === open) return;
    state.open = open;
    panel.hidden = !open;
    launcher.setAttribute("aria-expanded", open ? "true" : "false");
    document.body.classList.toggle("chat-open", open);
    if (open) {
      input.focus();
      void ensureReady();
    } else {
      if (state.controller) {
        state.controller.abort();
        state.controller = null;
      }
      setStatus("");
      launcher.focus();
    }
  }

  launcher.addEventListener("click", () => setOpen(!state.open));
  closeBtn.addEventListener("click", () => setOpen(false));
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !state.open) return;
    if (document.querySelector("dialog[open]")) return;
    event.preventDefault();
    setOpen(false);
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (state.busy) return;
    const message = input.value.trim();
    if (!message) {
      input.focus();
      return;
    }
    state.busy = true;
    input.value = "";
    syncBusy(true);
    appendMessage("user", message);
    try {
      if (!(await ensureReady())) return;
      state.controller = new AbortController();
      const result = await client.ask(message, {
        onStatus: (text) => {
          if (state.open) setStatus(text);
        },
        signal: state.controller.signal,
      });
      if (state.open) {
        setStatus("");
        appendMessage("assistant", result.answer);
      }
    } catch (error) {
      if (!(error instanceof ChatClientError && error.code === "cancelled")) {
        const text = userMessageForError(error);
        if (state.open) {
          setStatus("");
          appendMessage("assistant", text, true);
        }
        if (error instanceof ChatClientError && (error.code === "sign_in_required" || error.code === "session_expired")) {
          state.healthState = "sign_in_required";
        }
      }
    } finally {
      state.busy = false;
      state.controller = null;
      syncBusy(false);
      if (state.open) input.focus();
    }
  });
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initChatUi, { once: true });
  } else {
    initChatUi();
  }
}
