const REQUEST_TIMEOUT_MS = 10000;
const MAX_RESPONSE_BYTES = 65536;
const DEFAULT_LIST_LIMIT = 40;
const MAX_LIST_LIMIT = 100;

export class ForwardError extends Error {
  constructor(code, state, detail = null) {
    super(code);
    this.name = "ForwardError";
    this.code = code;
    this.state = state;
    this.detail = detail;
    this.httpStatus = null;
    this.upstreamCode = null;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedString(value, maximum = 256) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    value === value.trim() &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function isSessionId(value) {
  return boundedString(value) && value !== "." && value !== "..";
}

export function creditCents(value) {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d{0,11})(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const cents = Number(whole) * 100 + Number((fraction + "00").slice(0, 2));
  return cents > 0 ? cents : null;
}

function serverOrigin(connection) {
  let origin;
  try {
    origin = new URL(connection.apiOrigin);
  } catch {
    throw new ForwardError("service_not_configured", "unavailable");
  }
  if (origin.protocol !== "https:" || origin.origin !== connection.apiOrigin) {
    throw new ForwardError("service_not_configured", "unavailable");
  }
  if (!connection.token) throw new ForwardError("missing_pat", "unavailable");
  if (!boundedString(connection.token, 8192)) throw new ForwardError("invalid_pat", "unavailable");
  return origin;
}

function requireServerString(value, maximum = 256) {
  if (!boundedString(value, maximum)) throw new ForwardError("service_not_configured", "unavailable");
}

async function forwardJson(connection, url, body, idempotencyKey, unknownCode, fetcher) {
  const failure = (detail = null) =>
    new ForwardError(unknownCode || "forward_response_invalid", unknownCode ? "unknown" : "error", detail);
  let reader;
  let rejected;
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = connection.signal ? AbortSignal.any([connection.signal, deadline]) : deadline;
  const abort = () => {
    void reader?.cancel().catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const headers = {
      Authorization: "Bearer " + connection.token,
      Accept: "application/json",
    };
    if (body) {
      headers["Content-Type"] = "application/json";
      if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    }
    const response = await fetcher(url, {
      method: body ? "POST" : "GET",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      signal,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status === 401) rejected = new ForwardError("invalid_pat", "unavailable");
    else if (response.status === 403) rejected = new ForwardError("insufficient_forward_permissions", "unavailable");
    else if (response.status === 429) rejected = new ForwardError("forward_rate_limited", "unavailable");
    else if ([400, 404, 409, 422].includes(response.status)) {
      rejected = new ForwardError(
        unknownCode === "creation_unconfirmed"
          ? "session_creation_rejected"
          : unknownCode === "dispatch_unconfirmed"
            ? "message_submission_rejected"
            : unknownCode === "tool_result_unconfirmed"
              ? "tool_result_submission_rejected"
              : "forward_read_rejected",
        "error",
      );
    } else if (response.status !== 200) {
      rejected = unknownCode ? failure() : new ForwardError("forward_read_unavailable", "unavailable");
    }
    if (rejected) rejected.httpStatus = response.status;
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("Content-Type") || "")) {
      await response.body?.cancel().catch(() => {});
      throw rejected ?? failure("content_type");
    }
    reader = response.body?.getReader();
    if (!reader) throw rejected ?? failure("missing_body");
    const chunks = [];
    let size = 0;
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw failure("too_large");
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let result;
    try {
      result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw rejected ?? failure("parse_error");
    }
    if (rejected) {
      const code = isRecord(result) && isRecord(result.error) ? result.error.code : undefined;
      if (typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code)) rejected.upstreamCode = code;
      if (response.status === 403 && code === "template_access_denied") {
        throw new ForwardError("template_access_denied", "unavailable");
      }
      if (
        (response.status === 404 && code === "identity_not_found") ||
        (response.status === 409 && code === "identity_disabled")
      ) {
        throw new ForwardError("identity_unavailable", "unavailable");
      }
      if (response.status === 404 && code === "template_not_found") {
        throw new ForwardError("template_unavailable", "unavailable");
      }
      throw rejected;
    }
    return result;
  } catch (error) {
    await reader?.cancel().catch(() => {});
    if (error instanceof ForwardError) throw error;
    throw rejected ?? (unknownCode ? failure("request_error") : new ForwardError("forward_read_unavailable", "unavailable"));
  } finally {
    signal.removeEventListener("abort", abort);
    reader?.releaseLock();
  }
}

export async function createForwardSession(connection, fetcher = fetch) {
  const origin = serverOrigin(connection);
  requireServerString(connection.identityId);
  requireServerString(connection.templateId);
  requireServerString(connection.idempotencyKey, 128);
  const cents = creditCents(connection.maxCreditCost);
  if (cents === null) throw new ForwardError("invalid_budget", "error");
  const result = await forwardJson(
    connection,
    new URL("/api/v1/forward/sessions", origin),
    {
      identity_id: connection.identityId,
      template_id: connection.templateId,
      budget: { type: "limit", max_credit_cost: connection.maxCreditCost },
    },
    connection.idempotencyKey,
    "creation_unconfirmed",
    fetcher,
  );
  if (
    !isRecord(result) ||
    result.type !== "session" ||
    !isSessionId(result.id) ||
    result.identity_id !== connection.identityId ||
    !isRecord(result.template) ||
    result.template.id !== connection.templateId ||
    !isRecord(result.budget) ||
    result.budget.type !== "limit" ||
    creditCents(result.budget.max_credit_cost) !== cents ||
    typeof result.status !== "string" ||
    !["idle", "running", "rescheduling", "canceling", "terminated"].includes(result.status)
  ) {
    throw new ForwardError("creation_unconfirmed", "unknown");
  }
  return { sessionId: result.id, status: result.status, maxCreditCost: result.budget.max_credit_cost };
}

export async function inspectForwardSession(connection, fetcher = fetch) {
  const origin = serverOrigin(connection);
  if (!isSessionId(connection.sessionId)) throw new ForwardError("service_not_configured", "unavailable");
  const result = await forwardJson(
    connection,
    new URL("/api/v1/forward/sessions/" + encodeURIComponent(connection.sessionId), origin),
    undefined,
    undefined,
    undefined,
    fetcher,
  );
  if (
    !isRecord(result) ||
    result.type !== "session" ||
    result.id !== connection.sessionId ||
    !isSessionId(result.identity_id) ||
    !isRecord(result.template) ||
    !isSessionId(result.template.id) ||
    !isRecord(result.budget) ||
    result.budget.type !== "limit" ||
    creditCents(result.budget.max_credit_cost) === null ||
    typeof result.status !== "string" ||
    !["idle", "running", "rescheduling", "canceling", "terminated"].includes(result.status) ||
    (result.archived_at !== undefined && result.archived_at !== null)
  ) {
    throw new ForwardError("forward_response_invalid", "error");
  }
  let usage = null;
  if (result.usage !== undefined) {
    if (
      !isRecord(result.usage) ||
      typeof result.usage.total_credits !== "number" ||
      !Number.isFinite(result.usage.total_credits) ||
      result.usage.total_credits < 0
    ) {
      throw new ForwardError("forward_response_invalid", "error");
    }
    usage = { totalCredits: result.usage.total_credits };
  }
  return {
    sessionId: result.id,
    identityId: result.identity_id,
    templateId: result.template.id,
    maxCreditCost: result.budget.max_credit_cost,
    status: result.status,
    usage,
  };
}

export async function sendForwardText(connection, message, fetcher = fetch) {
  const origin = serverOrigin(connection);
  if (!isSessionId(connection.sessionId)) throw new ForwardError("service_not_configured", "unavailable");
  requireServerString(connection.idempotencyKey, 128);
  if (typeof message !== "string" || !message.trim() || message.length > 2000) {
    throw new ForwardError("invalid_message", "error");
  }
  const result = await forwardJson(
    connection,
    new URL("/api/v1/forward/sessions/" + encodeURIComponent(connection.sessionId) + "/events", origin),
    { events: [{ type: "user.message", content: [{ type: "text", text: message }] }] },
    connection.idempotencyKey,
    "dispatch_unconfirmed",
    fetcher,
  );
  const event = isRecord(result) && Array.isArray(result.data) && result.data.length === 1 ? result.data[0] : null;
  if (
    !isRecord(event) ||
    event.type !== "user.message" ||
    event.session_id !== connection.sessionId ||
    !boundedString(event.id) ||
    !Array.isArray(event.content) ||
    event.content.length !== 1 ||
    !isRecord(event.content[0]) ||
    event.content[0].type !== "text" ||
    event.content[0].text !== message
  ) {
    throw new ForwardError("dispatch_unconfirmed", "unknown");
  }
  return event.id;
}

export async function sendForwardToolResults(connection, results, fetcher = fetch) {
  const origin = serverOrigin(connection);
  if (!isSessionId(connection.sessionId)) throw new ForwardError("service_not_configured", "unavailable");
  requireServerString(connection.idempotencyKey, 128);
  if (!Array.isArray(results) || results.length < 1 || results.length > 8) {
    throw new ForwardError("invalid_tool_result", "error");
  }
  const ids = new Set();
  for (const result of results) {
    if (
      !isRecord(result) ||
      !boundedString(result.id, 128) ||
      ids.has(result.id) ||
      typeof result.text !== "string" ||
      !result.text.trim() ||
      result.text.length > 2048 ||
      typeof result.isError !== "boolean"
    ) {
      throw new ForwardError("invalid_tool_result", "error");
    }
    ids.add(result.id);
  }
  const events = results.map((result) => ({
    type: "user.custom_tool_result",
    custom_tool_use_id: result.id,
    content: [{ type: "text", text: result.text }],
    ...(result.isError ? { is_error: true } : {}),
  }));
  const result = await forwardJson(
    connection,
    new URL("/api/v1/forward/sessions/" + encodeURIComponent(connection.sessionId) + "/events", origin),
    { events },
    connection.idempotencyKey,
    "tool_result_unconfirmed",
    fetcher,
  );
  if (!isRecord(result) || !Array.isArray(result.data) || result.data.length !== results.length) {
    throw new ForwardError("tool_result_unconfirmed", "unknown");
  }
  const seen = new Set();
  const eventIds = [];
  for (const event of result.data) {
    if (
      !isRecord(event) ||
      event.type !== "user.custom_tool_result" ||
      event.session_id !== connection.sessionId ||
      !boundedString(event.id) ||
      seen.has(event.id) ||
      !boundedString(event.custom_tool_use_id, 128) ||
      !ids.has(event.custom_tool_use_id)
    ) {
      throw new ForwardError("tool_result_unconfirmed", "unknown");
    }
    seen.add(event.id);
    eventIds.push(event.id);
  }
  const covered = new Set(result.data.map((event) => event.custom_tool_use_id));
  if (covered.size !== ids.size || [...ids].some((id) => !covered.has(id))) {
    throw new ForwardError("tool_result_unconfirmed", "unknown");
  }
  return { eventIds, lastEventId: eventIds.at(-1) };
}

export async function listForwardEvents(connection, afterId = null, fetcher = fetch, limit = DEFAULT_LIST_LIMIT) {
  const origin = serverOrigin(connection);
  if (!isSessionId(connection.sessionId)) throw new ForwardError("service_not_configured", "unavailable");
  if (afterId !== null && !boundedString(afterId)) throw new ForwardError("invalid_cursor", "error");
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new ForwardError("service_not_configured", "unavailable");
  }
  const url = new URL(
    "/api/v1/forward/sessions/" + encodeURIComponent(connection.sessionId) + "/events",
    origin,
  );
  url.searchParams.set("limit", String(limit));
  url.searchParams.set("order", "asc");
  url.searchParams.set("include_tool_calls", "true");
  url.searchParams.set("include_thinking", "false");
  if (afterId !== null) url.searchParams.set("after_id", afterId);
  const result = await forwardJson(connection, url, undefined, undefined, undefined, fetcher);
  const invalid = (detail = "list_invalid") => new ForwardError("forward_response_invalid", "error", detail);
  if (
    !isRecord(result) ||
    !Array.isArray(result.data) ||
    result.data.length > limit ||
    typeof result.has_more !== "boolean"
  ) {
    throw invalid("list_shape");
  }
  const ids = new Set();
  const events = result.data.map((event) => {
    if (!isRecord(event)) throw invalid("event_shape");
    if (!boundedString(event.id)) throw invalid("event_id");
    if (!boundedString(event.type)) throw invalid("event_type");
    if (event.session_id !== connection.sessionId) throw invalid("event_session");
    if (ids.has(event.id)) throw invalid("event_duplicate");
    if (event.id === afterId) throw invalid("event_cursor_echo");
    ids.add(event.id);
    if (event.session_thread_id !== undefined && event.session_thread_id !== null) {
      return { id: event.id, type: "unknown" };
    }
    if (event.type === "user.message" || event.type === "agent.message") {
      if (!Array.isArray(event.content)) throw invalid("message_content");
      const texts = [];
      for (const block of event.content) {
        if (!isRecord(block)) throw invalid("message_block");
        if (block.type === "text") {
          if (typeof block.text !== "string") throw invalid("message_text");
          texts.push(block.text);
        }
      }
      const text = texts.join("\n");
      if (new TextEncoder().encode(text).byteLength > 8192) throw invalid("message_too_large");
      return text ? { id: event.id, type: event.type, text } : { id: event.id, type: "unknown" };
    }
    if (event.type === "agent.custom_tool_use") {
      if (!boundedString(event.name, 128) || !isRecord(event.input)) throw invalid("custom_tool_shape");
      let inputBytes;
      try {
        inputBytes = new TextEncoder().encode(JSON.stringify(event.input)).byteLength;
      } catch {
        throw invalid("custom_tool_input");
      }
      if (inputBytes > 2048) throw invalid("custom_tool_too_large");
      return { id: event.id, type: event.type, name: event.name, input: event.input };
    }
    if (event.type === "agent.tool_use" || event.type === "agent.mcp_tool_use") {
      return { id: event.id, type: "unsupported_tool_use" };
    }
    if (event.type === "session.status_idle") {
      let stopReason = event.stop_reason;
      if (typeof stopReason === "string") stopReason = { type: stopReason, event_ids: [] };
      if (!isRecord(stopReason) || !boundedString(stopReason.type, 64)) throw invalid("stop_reason_shape");
      let eventIds = [];
      if (stopReason.event_ids !== undefined) {
        if (!Array.isArray(stopReason.event_ids) || stopReason.event_ids.length > 16) throw invalid("stop_reason_ids_shape");
        const actionIds = new Set();
        for (const id of stopReason.event_ids) {
          if (!boundedString(id, 128) || actionIds.has(id)) throw invalid("stop_reason_id");
          actionIds.add(id);
        }
        eventIds = [...stopReason.event_ids];
      }
      if (stopReason.type === "requires_action" && eventIds.length === 0) throw invalid("requires_action_no_ids");
      return { id: event.id, type: event.type, stopReason: { type: stopReason.type, eventIds } };
    }
    if (
      ["session.status_running", "session.status_terminated", "session.error", "session.status_rescheduled"].includes(
        event.type,
      )
    ) {
      return { id: event.id, type: event.type };
    }
    return { id: event.id, type: "unknown" };
  });
  const lastId = events.at(-1)?.id ?? null;
  if (result.has_more && lastId === null) throw invalid("has_more_no_last");
  return { events, lastId, hasMore: result.has_more };
}
