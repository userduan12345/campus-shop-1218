import {
  ForwardError,
  createForwardSession,
  inspectForwardSession,
  sendForwardText,
  sendForwardToolResults,
  listForwardEvents,
} from "./forward.mjs";

const TOOL_NAME = "lookup_stock_and_price";
const MAX_BODY_BYTES = 16384;
const MAX_MESSAGE_CHARS = 2000;
const MAX_TOOL_TEXT_CHARS = 2048;
const MAX_ACTIONS = 8;
const MAX_ANSWER_CHARS = 8192;

const DEFAULT_CONFIG = Object.freeze({
  apiOrigin: "https://api.qoder.com",
  siteId: "01a28315-831e-7c82-a9bb-dea2d8e206e3",
  origin: "https://campus-closet-4b9lh5vryyh.qoder.website",
  identityId: "idn_4147a4121029b9e42515b93f",
  templateId: "tmpl_7853e702d7e5f05f83d19efe",
  maxCreditCost: "1.00",
  continuationTtlMs: 10 * 60 * 1000,
  turnTimeoutMs: 45000,
  pollIntervalMs: 250,
  listLimit: 40,
  maxToolRounds: 4,
  maxBodyBytes: MAX_BODY_BYTES,
});

class ChatError extends Error {
  constructor(code, state, status, detail = null) {
    super(code);
    this.name = "ChatError";
    this.code = code;
    this.state = state;
    this.status = status;
    this.detail = detail;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  if (!isRecord(value)) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function hasControlCharacters(value) {
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

function bytesToBase64Url(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("invalid base64url");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function stateKey(token) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode("campus-closet-chat-state-v1:" + token),
  );
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

function stateAad(siteId, userId, requestId) {
  return new TextEncoder().encode(JSON.stringify(["campus-closet-chat-v1", siteId, userId, requestId]));
}

function parseRequestId(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(value)) {
    throw new ChatError("invalid_request", "error", 400);
  }
  return value;
}

function parseMessage(value) {
  if (typeof value !== "string" || value.length > MAX_MESSAGE_CHARS * 2) {
    throw new ChatError("invalid_request", "error", 400);
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    [...trimmed].length > MAX_MESSAGE_CHARS ||
    hasControlCharacters(trimmed)
  ) {
    throw new ChatError("invalid_request", "error", 400);
  }
  return trimmed;
}

function parseResults(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ACTIONS) {
    throw new ChatError("invalid_request", "error", 400);
  }
  const ids = new Set();
  return value.map((item) => {
    if (!hasExactKeys(item, ["id", "text", "isError"])) {
      throw new ChatError("invalid_request", "error", 400);
    }
    if (
      typeof item.id !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(item.id) ||
      ids.has(item.id) ||
      typeof item.text !== "string" ||
      typeof item.isError !== "boolean"
    ) {
      throw new ChatError("invalid_request", "error", 400);
    }
    ids.add(item.id);
    const text = item.text.trim();
    if (!text || [...text].length > MAX_TOOL_TEXT_CHARS || hasControlCharacters(text)) {
      throw new ChatError("invalid_request", "error", 400);
    }
    return { id: item.id, text, isError: item.isError };
  });
}

function sanitizeToolInput(input) {
  if (!isRecord(input)) return null;
  if (Object.keys(input).some((key) => key !== "product")) return null;
  if (!Object.hasOwn(input, "product") || input.product === undefined || input.product === null) return {};
  if (typeof input.product !== "string") return null;
  const trimmed = input.product.trim();
  if (!trimmed) return {};
  if ([...trimmed].length > 200 || hasControlCharacters(trimmed)) return null;
  return { product: trimmed };
}

function parseStoredInput(value) {
  if (!isRecord(value)) return null;
  if (Object.keys(value).some((key) => key !== "product")) return null;
  if (!Object.hasOwn(value, "product")) return {};
  if (typeof value.product !== "string") return null;
  const trimmed = value.product.trim();
  if (!trimmed || [...trimmed].length > 200 || hasControlCharacters(trimmed)) return null;
  return { product: trimmed };
}

function isSafeId(value) {
  return typeof value === "string" && value.length >= 1 && value.length <= 256 && /^[A-Za-z0-9_.:-]+$/.test(value);
}

export function createChatHandler(options = {}) {
  const config = { ...DEFAULT_CONFIG, ...(options.config || {}) };
  const getEnv = options.getEnv || (() => undefined);
  const requireUser = options.requireUser;
  const fetcher = options.fetcher || ((...args) => globalThis.fetch(...args));
  const wait = options.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now || (() => Date.now());

  async function forwardCall(fn, unknownCode, unknownState) {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof ForwardError || error instanceof ChatError) throw error;
      throw new ForwardError(unknownCode || "forward_read_unavailable", unknownState || "unavailable");
    }
  }

  function readToken() {
    let value;
    try {
      value = getEnv("QODER_PAT");
    } catch {
      return null;
    }
    if (typeof value !== "string" || !value || value.length > 8192) return null;
    return value;
  }

  function authenticate(ctx) {
    if (typeof requireUser !== "function") return null;
    const user = requireUser(ctx);
    if (!isRecord(user) || typeof user.id !== "string" || !user.id || user.id.length > 256) return null;
    return user.id;
  }

  function originAllowed(request) {
    if (request.headers.get("origin") !== config.origin) return false;
    const fetchSite = request.headers.get("sec-fetch-site");
    if (fetchSite !== null && fetchSite !== "same-origin") return false;
    return true;
  }

  async function sealState(token, userId, requestId, state) {
    const key = await stateKey(token);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: stateAad(config.siteId, userId, requestId) },
      key,
      new TextEncoder().encode(JSON.stringify(state)),
    );
    return bytesToBase64Url(iv) + "." + bytesToBase64Url(new Uint8Array(ciphertext));
  }

  async function openState(token, userId, requestId, raw) {
    const invalid = () => new ChatError("invalid_continuation", "error", 400);
    if (typeof raw !== "string" || raw.length < 20 || raw.length > 4096) throw invalid();
    const parts = raw.split(".");
    if (parts.length !== 2) throw invalid();
    let iv;
    let ciphertext;
    try {
      iv = base64UrlToBytes(parts[0]);
      ciphertext = base64UrlToBytes(parts[1]);
    } catch {
      throw invalid();
    }
    if (iv.length !== 12 || ciphertext.length < 16) throw invalid();
    let plain;
    try {
      const key = await stateKey(token);
      plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: stateAad(config.siteId, userId, requestId) },
        key,
        ciphertext,
      );
    } catch {
      throw invalid();
    }
    let state;
    try {
      state = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(plain)));
    } catch {
      throw invalid();
    }
    if (
      !isRecord(state) ||
      state.v !== 1 ||
      !isSafeId(state.s) ||
      !isSafeId(state.c) ||
      !Array.isArray(state.a) ||
      state.a.length < 1 ||
      state.a.length > MAX_ACTIONS ||
      !Number.isInteger(state.x) ||
      !Number.isInteger(state.r) ||
      state.r < 0 ||
      state.r > config.maxToolRounds
    ) {
      throw invalid();
    }
    const actions = [];
    const ids = new Set();
    for (const action of state.a) {
      if (
        !hasExactKeys(action, ["i", "n", "p"]) ||
        !isSafeId(action.i) ||
        ids.has(action.i) ||
        action.n !== TOOL_NAME
      ) {
        throw invalid();
      }
      const input = parseStoredInput(action.p);
      if (!input) throw invalid();
      ids.add(action.i);
      actions.push({ id: action.i, name: action.n, input });
    }
    if (now() > state.x) throw new ChatError("session_expired", "error", 409);
    return { s: state.s, c: state.c, a: actions, r: state.r };
  }

  async function ensureSessionIdle(token, sessionId, status) {
    let current = status;
    const deadline = now() + Math.min(10000, config.turnTimeoutMs);
    while (current !== "idle") {
      if (current === "terminated") throw new ChatError("session_expired", "error", 409);
      if (now() >= deadline) throw new ChatError("chat_timeout", "unknown", 504);
      await wait(Math.min(config.pollIntervalMs, Math.max(1, deadline - now())));
      const inspected = await forwardCall(
        () =>
          inspectForwardSession({ apiOrigin: config.apiOrigin, token, sessionId }, fetcher),
        "forward_read_unavailable",
        "unavailable",
      );
      if (inspected.identityId !== config.identityId || inspected.templateId !== config.templateId) {
        throw new ForwardError("forward_response_invalid", "error");
      }
      current = inspected.status;
    }
  }

  async function inspectUsage(token, sessionId) {
    try {
      const inspected = await forwardCall(
        () =>
          inspectForwardSession({ apiOrigin: config.apiOrigin, token, sessionId }, fetcher),
        "forward_read_unavailable",
        "unavailable",
      );
      if (inspected.identityId !== config.identityId || inspected.templateId !== config.templateId) {
        return null;
      }
      return inspected.usage;
    } catch {
      return null;
    }
  }

  async function advanceTurn({ token, sessionId, cursor }) {
    const deadline = now() + config.turnTimeoutMs;
    let afterId = cursor;
    let answer = "";
    let idle = null;
    let pages = 0;
    const customTools = new Map();
    const unsupported = new Set();
    while (true) {
      if (now() >= deadline) throw new ChatError("chat_timeout", "unknown", 504);
      pages += 1;
      if (pages > 200) throw new ChatError("chat_timeout", "unknown", 504);
      const page = await forwardCall(
        () =>
          listForwardEvents(
            { apiOrigin: config.apiOrigin, token, sessionId },
            afterId,
            fetcher,
            config.listLimit,
          ),
        "forward_read_unavailable",
        "unavailable",
      );
      for (const event of page.events) {
        if (event.type === "agent.message" && typeof event.text === "string") {
          const text = event.text.trim();
          if (text) answer = text;
        } else if (event.type === "agent.custom_tool_use") {
          const input = sanitizeToolInput(event.input);
          if (!input) throw new ChatError("chat_unavailable", "error", 502, "tool_input_invalid");
          customTools.set(event.id, { id: event.id, name: event.name, input });
        } else if (event.type === "unsupported_tool_use") {
          unsupported.add(event.id);
        } else if (event.type === "session.status_idle" && event.stopReason) {
          idle = event.stopReason;
        } else if (event.type === "session.status_terminated") {
          throw new ChatError("session_expired", "error", 409);
        } else if (event.type === "session.error") {
          throw new ChatError("chat_unavailable", "error", 502, "session_error");
        }
      }
      if (page.lastId) afterId = page.lastId;
      if (idle) break;
      if (!page.hasMore) {
        const remaining = deadline - now();
        if (remaining <= 0) throw new ChatError("chat_timeout", "unknown", 504);
        await wait(Math.min(config.pollIntervalMs, remaining));
      }
    }
    if (idle.type === "end_turn") {
      const text = answer.trim();
      if (!text || text.length > MAX_ANSWER_CHARS) {
        throw new ChatError("chat_unavailable", "error", 502, text ? "answer_too_long" : "empty_answer");
      }
      return { kind: "answered", answer: text, cursor: afterId };
    }
    if (idle.type === "requires_action") {
      if (!Array.isArray(idle.eventIds) || idle.eventIds.length === 0 || idle.eventIds.length > MAX_ACTIONS) {
        throw new ChatError("chat_unavailable", "error", 502, "bad_action_list");
      }
      const actions = [];
      const seen = new Set();
      for (const id of idle.eventIds) {
        if (seen.has(id)) throw new ChatError("chat_unavailable", "error", 502, "duplicate_action");
        seen.add(id);
        if (unsupported.has(id) || !customTools.has(id)) {
          throw new ChatError("chat_unavailable", "error", 502, "missing_custom_tool");
        }
        const tool = customTools.get(id);
        if (tool.name !== TOOL_NAME) {
          throw new ChatError("chat_unavailable", "error", 502, "unexpected_tool");
        }
        actions.push(tool);
      }
      return { kind: "actions", actions, cursor: afterId };
    }
    throw new ChatError("chat_unavailable", "error", 502, "idle_" + idle.type);
  }

  async function outcomeResponse({ outcome, token, userId, requestId, sessionId, rounds, usage }) {
    if (outcome.kind === "answered") {
      return json({ state: "answered", requestId, answer: outcome.answer, usage: usage ?? null });
    }
    const state = {
      v: 1,
      s: sessionId,
      c: outcome.cursor,
      a: outcome.actions.map((action) => ({ i: action.id, n: action.name, p: action.input })),
      x: now() + config.continuationTtlMs,
      r: rounds,
    };
    const continuation = await sealState(token, userId, requestId, state);
    return json({
      state: "requires_action",
      requestId,
      continuation,
      actions: outcome.actions.map((action) => ({
        id: action.id,
        name: action.name,
        input: action.input,
      })),
    });
  }

  async function runQuestion(token, userId, requestId, message) {
    const sessionHash = await sha256Hex("campus-closet-chat-session-v1|" + userId + "|" + requestId);
    const messageHash = await sha256Hex("campus-closet-chat-message-v1|" + userId + "|" + requestId);
    const session = await forwardCall(
      () =>
        createForwardSession(
          {
            apiOrigin: config.apiOrigin,
            token,
            identityId: config.identityId,
            templateId: config.templateId,
            maxCreditCost: config.maxCreditCost,
            idempotencyKey: "csm-s-" + sessionHash.slice(0, 48),
          },
          fetcher,
        ),
      "creation_unconfirmed",
      "unknown",
    );
    await ensureSessionIdle(token, session.sessionId, session.status);
    const messageEventId = await forwardCall(
      () =>
        sendForwardText(
          {
            apiOrigin: config.apiOrigin,
            token,
            sessionId: session.sessionId,
            idempotencyKey: "csm-m-" + messageHash.slice(0, 48),
          },
          message,
          fetcher,
        ),
      "dispatch_unconfirmed",
      "unknown",
    );
    const outcome = await advanceTurn({ token, sessionId: session.sessionId, cursor: messageEventId });
    const usage = await inspectUsage(token, session.sessionId);
    return outcomeResponse({
      outcome,
      token,
      userId,
      requestId,
      sessionId: session.sessionId,
      rounds: 0,
      usage,
    });
  }

  async function runContinuation(token, userId, requestId, continuation, results) {
    const state = await openState(token, userId, requestId, continuation);
    if (state.r >= config.maxToolRounds) throw new ChatError("session_expired", "error", 409);
    if (results.length !== state.a.length) throw new ChatError("invalid_continuation", "error", 400);
    const pending = new Map(state.a.map((action) => [action.id, action]));
    const byId = new Map();
    for (const result of results) {
      if (!pending.has(result.id) || byId.has(result.id)) {
        throw new ChatError("invalid_continuation", "error", 400);
      }
      byId.set(result.id, result);
    }
    const ordered = state.a.map((action) => {
      const result = byId.get(action.id);
      return { id: action.id, text: result.text, isError: result.isError };
    });
    const keyHash = await sha256Hex(
      "campus-closet-chat-tool-v1|" +
        userId +
        "|" +
        requestId +
        "|" +
        state.c +
        "|" +
        state.r +
        "|" +
        ordered.map((result) => result.id).join(","),
    );
    const sent = await forwardCall(
      () =>
        sendForwardToolResults(
          {
            apiOrigin: config.apiOrigin,
            token,
            sessionId: state.s,
            idempotencyKey: "csm-t-" + keyHash.slice(0, 48),
          },
          ordered,
          fetcher,
        ),
      "tool_result_unconfirmed",
      "unknown",
    );
    const outcome = await advanceTurn({ token, sessionId: state.s, cursor: sent.lastEventId });
    const usage = await inspectUsage(token, state.s);
    return outcomeResponse({
      outcome,
      token,
      userId,
      requestId,
      sessionId: state.s,
      rounds: state.r + 1,
      usage,
    });
  }

  async function readJsonBody(request) {
    const contentType = request.headers.get("content-type") || "";
    if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
      throw new ChatError("invalid_request", "error", 400);
    }
    const lengthHeader = request.headers.get("content-length");
    if (lengthHeader !== null) {
      const length = Number(lengthHeader);
      if (!Number.isFinite(length) || length < 0 || length > config.maxBodyBytes) {
        throw new ChatError("payload_too_large", "error", 413);
      }
    }
    const reader = request.body?.getReader();
    if (!reader) throw new ChatError("invalid_request", "error", 400);
    let size = 0;
    const chunks = [];
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > config.maxBodyBytes) {
          throw new ChatError("payload_too_large", "error", 413);
        }
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (size === 0) throw new ChatError("invalid_request", "error", 400);
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let parsed;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new ChatError("invalid_request", "error", 400);
    }
    if (!isRecord(parsed)) throw new ChatError("invalid_request", "error", 400);
    return parsed;
  }

  function forwardFailure(error) {
    const code = error.code;
    if (
      [
        "missing_pat",
        "invalid_pat",
        "insufficient_forward_permissions",
        "template_access_denied",
        "identity_unavailable",
        "template_unavailable",
        "service_not_configured",
      ].includes(code)
    ) {
      return json({ error: { code: "service_unavailable", state: "unavailable" } }, 503);
    }
    if (code === "forward_rate_limited") {
      return json({ error: { code: "chat_busy", state: "unavailable" } }, 503);
    }
    if (
      [
        "session_creation_rejected",
        "message_submission_rejected",
        "tool_result_submission_rejected",
        "forward_read_rejected",
        "forward_response_invalid",
        "creation_unconfirmed",
        "dispatch_unconfirmed",
        "tool_result_unconfirmed",
        "invalid_message",
        "invalid_tool_result",
        "invalid_budget",
        "invalid_cursor",
      ].includes(code)
    ) {
      return json({ error: { code: "chat_unavailable", state: error.state === "unknown" ? "unknown" : "error" } }, 502);
    }
    return json({ error: { code: "chat_unavailable", state: "unavailable" } }, 503);
  }

  async function handleChatPost(ctx) {
    const request = ctx.request;
    if (!originAllowed(request)) {
      return json({ error: { code: "forbidden_origin", state: "error" } }, 403);
    }
    const userId = authenticate(ctx);
    if (!userId) {
      return json({ error: { code: "unauthorized", state: "error" } }, 401);
    }
    const token = readToken();
    if (!token) {
      return json({ error: { code: "service_not_configured", state: "unavailable" } }, 503);
    }
    try {
      const body = await readJsonBody(request);
      const hasMessage = Object.hasOwn(body, "message");
      const hasContinuation = Object.hasOwn(body, "continuation");
      if (hasMessage === hasContinuation) {
        throw new ChatError("invalid_request", "error", 400);
      }
      if (hasMessage) {
        if (!hasExactKeys(body, ["requestId", "message"])) {
          throw new ChatError("invalid_request", "error", 400);
        }
        const requestId = parseRequestId(body.requestId);
        const message = parseMessage(body.message);
        return await runQuestion(token, userId, requestId, message);
      }
      if (!hasExactKeys(body, ["requestId", "continuation", "results"])) {
        throw new ChatError("invalid_request", "error", 400);
      }
      const requestId = parseRequestId(body.requestId);
      if (typeof body.continuation !== "string") {
        throw new ChatError("invalid_continuation", "error", 400);
      }
      const results = parseResults(body.results);
      return await runContinuation(token, userId, requestId, body.continuation, results);
    } catch (error) {
      if (error instanceof ChatError) {
        try { console.error(JSON.stringify({ scope: "campus-chat", kind: "chat", code: error.code, state: error.state, status: error.status, detail: error.detail })); } catch {}
        return json({ error: { code: error.code, state: error.state } }, error.status);
      }
      if (error instanceof ForwardError) {
        try { console.error(JSON.stringify({ scope: "campus-chat", kind: "forward", code: error.code, state: error.state, detail: error.detail, status: error.httpStatus, upstreamCode: error.upstreamCode })); } catch {}
        return forwardFailure(error);
      }
      return json({ error: { code: "chat_unavailable", state: "unavailable" } }, 500);
    }
  }

  return async function handleChat(ctx, path, method) {
    if (!ctx || !ctx.request) {
      return json({ error: { code: "chat_unavailable", state: "unavailable" } }, 503);
    }
    if (path === "/api/chat/health") {
      if (method !== "GET") {
        return json({ error: { code: "method_not_allowed", state: "error" } }, 405, { allow: "GET" });
      }
      const userId = authenticate(ctx);
      if (!userId) {
        return json({ error: { code: "unauthorized", state: "error" } }, 401);
      }
      if (!readToken()) {
        return json({ error: { code: "service_not_configured", state: "unavailable" } }, 503);
      }
      return json({ state: "ready" });
    }
    if (path === "/api/chat") {
      if (method !== "POST") {
        return json({ error: { code: "method_not_allowed", state: "error" } }, 405, { allow: "POST" });
      }
      return handleChatPost(ctx);
    }
    return json({ error: { code: "not_found", state: "error" } }, 404);
  };
}
