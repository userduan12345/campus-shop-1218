import assert from "node:assert/strict";
import { createChatHandler } from "../functions/chat.mjs";
import { application } from "../functions/routes.mjs";
import {
  createChatClient,
  matchProduct,
  normalizeProductsPayload,
  toolResultForAction,
  userMessageForError,
} from "../web/chat.js";

const ORIGIN = "https://campus-closet-4b9lh5vryyh.qoder.website";
const FAKE_PAT = "fake-qoder-pat-for-tests-only";
const STAFF_SECRET = "staff-secret-should-never-leak";
const SHOPPER_COOKIE = "session=shopper-cookie-secret";

const LIVE_PAYLOAD = {
  currency: "SGD",
  updatedAt: "2026-12-17T10:00:00.000Z",
  products: [
    {
      id: "blue-hoodie",
      no: 1,
      name: "Blue Hoodie",
      colorName: "Cobalt",
      detail: "Heavyweight fleece",
      price: 29,
      stock: 1,
      art: "hoodie",
      artLabel: "Blue hoodie",
      stageClass: "stage-blue",
      swatch: "#2b50e2",
      sortOrder: 1,
      updatedAt: "2026-12-17T10:00:00.000Z",
    },
    {
      id: "grey-hoodie",
      no: 2,
      name: "Grey Hoodie",
      colorName: "Heather",
      detail: "Heavyweight fleece",
      price: 29,
      stock: 4,
      art: "hoodie",
      artLabel: "Grey hoodie",
      stageClass: "stage-grey",
      swatch: "#8a8a8a",
      sortOrder: 2,
      updatedAt: "2026-12-17T10:00:00.000Z",
    },
    {
      id: "tote-bag",
      no: 3,
      name: "Tote Bag",
      colorName: "Natural",
      detail: "Canvas carryall",
      price: 9,
      stock: 0,
      art: "tote",
      artLabel: "Tote bag",
      stageClass: "stage-tote",
      swatch: "#d8c7a3",
      sortOrder: 3,
      updatedAt: "2026-12-17T10:00:00.000Z",
    },
  ],
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function createFakeForward(options = {}) {
  let sessionSeq = 0;
  let eventSeq = 0;
  const sessions = new Map();
  const calls = [];
  const nextEventId = () => `evt_${++eventSeq}`;

  async function fetcher(url, init = {}) {
    const target = new URL(String(url));
    const method = (init.method || "GET").toUpperCase();
    const headers = { ...(init.headers || {}) };
    const rawBody = typeof init.body === "string" ? init.body : null;
    const body = rawBody ? JSON.parse(rawBody) : null;
    calls.push({
      method,
      origin: target.origin,
      pathname: target.pathname,
      search: target.search,
      headers,
      credentials: init.credentials,
      redirect: init.redirect,
      cache: init.cache,
      body,
      rawBody,
    });
    if (options.failure) return options.failure(url, init, { method, target, body });

    if (method === "POST" && target.pathname === "/api/v1/forward/sessions") {
      sessionSeq += 1;
      const id = `ses_test_${sessionSeq}`;
      const session = {
        id,
        identity_id: body.identity_id,
        template_id: body.template_id,
        budget: body.budget,
        events: [],
        status: "idle",
        usage: { total_credits: 0.12 },
      };
      sessions.set(id, session);
      return jsonResponse({
        type: "session",
        id,
        identity_id: body.identity_id,
        template: { id: body.template_id },
        budget: body.budget,
        status: "idle",
      });
    }

    const sessionMatch = target.pathname.match(/^\/api\/v1\/forward\/sessions\/([^/]+)$/);
    if (sessionMatch && method === "GET") {
      const session = sessions.get(decodeURIComponent(sessionMatch[1]));
      if (!session) return jsonResponse({ error: { code: "not_found" } }, 404);
      return jsonResponse({
        type: "session",
        id: session.id,
        identity_id: session.identity_id,
        template: { id: session.template_id },
        budget: session.budget,
        status: session.status,
        usage: session.usage,
      });
    }

    const eventsMatch = target.pathname.match(/^\/api\/v1\/forward\/sessions\/([^/]+)\/events$/);
    if (eventsMatch) {
      const session = sessions.get(decodeURIComponent(eventsMatch[1]));
      if (!session) return jsonResponse({ error: { code: "not_found" } }, 404);
      if (method === "GET") {
        const afterId = target.searchParams.get("after_id");
        const limit = Number(target.searchParams.get("limit") || "40");
        let start = 0;
        if (afterId) {
          const index = session.events.findIndex((event) => event.id === afterId);
          start = index === -1 ? session.events.length : index + 1;
        }
        const data = session.events.slice(start, start + limit);
        const hasMore = start + data.length < session.events.length;
        return jsonResponse({
          data,
          first_id: data[0]?.id ?? null,
          last_id: data.at(-1)?.id ?? null,
          has_more: hasMore,
        });
      }
      if (method === "POST") {
        const events = body?.events;
        if (!Array.isArray(events) || events.length === 0) {
          return jsonResponse({ error: { code: "bad_request" } }, 400);
        }
        const created = [];
        for (const event of events) {
          if (event.type === "user.message") {
            const createdEvent = {
              id: nextEventId(),
              type: "user.message",
              session_id: session.id,
              content: event.content,
            };
            session.events.push(createdEvent);
            created.push(createdEvent);
            const toolId = nextEventId();
            const toolEvent = {
              id: toolId,
              type: "agent.custom_tool_use",
              session_id: session.id,
              name: "lookup_stock_and_price",
              input: options.toolInput ?? { product: "Blue Hoodie" },
            };
            const idleEvent = {
              id: nextEventId(),
              type: "session.status_idle",
              session_id: session.id,
              stop_reason: { type: "requires_action", event_ids: [toolId] },
            };
            session.events.push(toolEvent, idleEvent);
          } else if (event.type === "user.custom_tool_result") {
            if (Object.hasOwn(event, "session_thread_id")) {
              return jsonResponse({ error: { code: "session_thread_id_not_allowed" } }, 400);
            }
            const createdEvent = {
              id: nextEventId(),
              type: "user.custom_tool_result",
              session_id: session.id,
              custom_tool_use_id: event.custom_tool_use_id,
              content: event.content,
            };
            session.events.push(createdEvent);
            created.push(createdEvent);
            const answer =
              typeof options.finalAnswer === "function"
                ? options.finalAnswer(event)
                : options.finalAnswer ?? "Blue Hoodie is S$29 and 1 unit is in stock.";
            const answerEvent = {
              id: nextEventId(),
              type: "agent.message",
              session_id: session.id,
              content: [{ type: "text", text: answer }],
            };
            const idleEvent = {
              id: nextEventId(),
              type: "session.status_idle",
              session_id: session.id,
              stop_reason: { type: "end_turn" },
            };
            session.events.push(answerEvent, idleEvent);
          } else {
            return jsonResponse({ error: { code: "unsupported_event" } }, 400);
          }
        }
        return jsonResponse({ data: created });
      }
    }
    return jsonResponse({ error: { code: "unhandled" } }, 404);
  }

  return { fetcher, calls, sessions };
}

function makeHandler({ fetcher, requireUser = () => ({ id: "shopper-001" }), getEnv, now, wait, config } = {}) {
  return createChatHandler({
    fetcher,
    requireUser,
    getEnv: getEnv || ((name) => (name === "QODER_PAT" ? FAKE_PAT : undefined)),
    now,
    wait,
    config: { pollIntervalMs: 1, ...(config || {}) },
  });
}

function chatRequest(body, options = {}) {
  const headers = {
    "content-type": "application/json",
    origin: ORIGIN,
    "sec-fetch-site": "same-origin",
    cookie: SHOPPER_COOKIE,
    ...(options.headers || {}),
  };
  for (const [key, value] of Object.entries(headers)) {
    if (value === null || value === undefined) delete headers[key];
  }
  const method = options.method || "POST";
  const payload = method === "GET" || method === "HEAD" ? undefined : body;
  return new Request(`${ORIGIN}/functions/v1/app/api/chat`, {
    method,
    headers,
    body: payload === undefined ? undefined : typeof payload === "string" ? payload : JSON.stringify(payload),
  });
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS  ${name}`);
}

try {
  await test("authenticated question round trip returns tool action and ties result to original call", async () => {
    const fake = createFakeForward();
    const handler = makeHandler({ fetcher: fake.fetcher });
    const requestId = "req_roundtrip_0001";
    const message = "What is the price and stock of the Blue Hoodie?";
    const first = await handler(
      { request: chatRequest({ requestId, message }) },
      "/api/chat",
      "POST",
    );
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.state, "requires_action");
    assert.equal(firstBody.requestId, requestId);
    assert.ok(typeof firstBody.continuation === "string" && firstBody.continuation.length > 20);
    assert.deepEqual(firstBody.actions, [
      { id: "evt_2", name: "lookup_stock_and_price", input: { product: "Blue Hoodie" } },
    ]);
    assert.ok(!firstBody.continuation.includes("ses_test_1"));
    const firstText = JSON.stringify(firstBody);
    for (const forbidden of [FAKE_PAT, SHOPPER_COOKIE, STAFF_SECRET, "ses_test_1"]) {
      assert.ok(!firstText.includes(forbidden), `first response leaked ${forbidden}`);
    }

    const createCall = fake.calls.find((call) => call.pathname === "/api/v1/forward/sessions");
    assert.ok(createCall);
    assert.equal(createCall.origin, "https://api.qoder.com");
    assert.equal(createCall.headers.Authorization, `Bearer ${FAKE_PAT}`);
    assert.equal(createCall.credentials, "omit");
    assert.equal(createCall.redirect, "error");
    assert.equal(createCall.cache, "no-store");
    assert.ok(!Object.keys(createCall.headers).some((key) => key.toLowerCase() === "cookie"));
    assert.ok(!Object.keys(createCall.headers).some((key) => key.toLowerCase() === "x-staff-token"));
    assert.deepEqual(createCall.body, {
      identity_id: "idn_4147a4121029b9e42515b93f",
      template_id: "tmpl_7853e702d7e5f05f83d19efe",
      budget: { type: "limit", max_credit_cost: "1.00" },
    });
    assert.ok(createCall.headers["Idempotency-Key"].startsWith("csm-s-"));
    assert.ok(!createCall.rawBody.includes(FAKE_PAT));
    assert.ok(!createCall.rawBody.includes("shopper-cookie-secret"));

    const messageCall = fake.calls.find((call) => call.method === "POST" && call.pathname.endsWith("/events") && call.body?.events?.[0]?.type === "user.message");
    assert.ok(messageCall);
    assert.equal(messageCall.headers.Authorization, `Bearer ${FAKE_PAT}`);
    assert.deepEqual(messageCall.body, {
      events: [{ type: "user.message", content: [{ type: "text", text: message }] }],
    });
    assert.ok(!Object.keys(messageCall.headers).some((key) => key.toLowerCase() === "cookie"));

    const listCall = fake.calls.find((call) => call.method === "GET" && call.pathname.endsWith("/events"));
    assert.ok(listCall);
    const query = new URLSearchParams(listCall.search);
    assert.equal(query.get("limit"), "40");
    assert.equal(query.get("order"), "asc");
    assert.equal(query.get("include_tool_calls"), "true");
    assert.equal(query.get("include_thinking"), "false");
    assert.equal(query.get("after_id"), "evt_1");

    const lookup = toolResultForAction(firstBody.actions[0], LIVE_PAYLOAD);
    assert.equal(lookup.isError, false);
    assert.equal(lookup.text, '{"name":"Blue Hoodie","priceSGD":29,"stock":1}');
    const parsedLookup = JSON.parse(lookup.text);
    assert.deepEqual(Object.keys(parsedLookup).sort(), ["name", "priceSGD", "stock"]);

    const second = await handler(
      {
        request: chatRequest({
          requestId,
          continuation: firstBody.continuation,
          results: [{ id: firstBody.actions[0].id, text: lookup.text, isError: false }],
        }),
      },
      "/api/chat",
      "POST",
    );
    assert.equal(second.status, 200);
    const secondBody = await second.json();
    assert.equal(secondBody.state, "answered");
    assert.equal(secondBody.requestId, requestId);
    assert.equal(secondBody.answer, "Blue Hoodie is S$29 and 1 unit is in stock.");
    assert.deepEqual(secondBody.usage, { totalCredits: 0.12 });
    const secondText = JSON.stringify(secondBody);
    for (const forbidden of [FAKE_PAT, SHOPPER_COOKIE, STAFF_SECRET, "ses_test_1"]) {
      assert.ok(!secondText.includes(forbidden), `second response leaked ${forbidden}`);
    }

    const toolCall = fake.calls.find((call) => call.body?.events?.[0]?.type === "user.custom_tool_result");
    assert.ok(toolCall);
    assert.equal(toolCall.headers.Authorization, `Bearer ${FAKE_PAT}`);
    assert.equal(toolCall.credentials, "omit");
    assert.ok(!Object.keys(toolCall.headers).some((key) => key.toLowerCase() === "cookie"));
    assert.deepEqual(toolCall.body, {
      events: [
        {
          type: "user.custom_tool_result",
          custom_tool_use_id: "evt_2",
          content: [{ type: "text", text: '{"name":"Blue Hoodie","priceSGD":29,"stock":1}' }],
        },
      ],
    });
    assert.ok(!Object.hasOwn(toolCall.body.events[0], "session_thread_id"));
    assert.ok(!toolCall.rawBody.includes(FAKE_PAT));
    assert.ok(!toolCall.rawBody.includes("shopper-cookie-secret"));
  });

  await test("matching is exact-first, asks to clarify ambiguity, and returns only allowed fields", async () => {
    const products = normalizeProductsPayload(LIVE_PAYLOAD);
    assert.equal(matchProduct(products, "Blue Hoodie").status, "one");
    assert.equal(matchProduct(products, "blue-hoodie").status, "one");
    assert.equal(matchProduct(products, "blue").status, "one");
    assert.equal(matchProduct(products, "tote bag").status, "one");
    assert.equal(matchProduct(products, "hoodie").status, "ambiguous");
    assert.deepEqual(
      matchProduct(products, "hoodie").matches.map((product) => product.name),
      ["Blue Hoodie", "Grey Hoodie"],
    );
    assert.equal(matchProduct(products, "cap").status, "none");
    assert.equal(matchProduct(products, "").status, "all");

    const unique = toolResultForAction(
      { name: "lookup_stock_and_price", input: { product: "blue hoodie" } },
      LIVE_PAYLOAD,
    );
    assert.deepEqual(JSON.parse(unique.text), { name: "Blue Hoodie", priceSGD: 29, stock: 1 });

    const all = toolResultForAction({ name: "lookup_stock_and_price", input: {} }, LIVE_PAYLOAD);
    assert.deepEqual(JSON.parse(all.text), {
      products: [
        { name: "Blue Hoodie", priceSGD: 29, stock: 1 },
        { name: "Grey Hoodie", priceSGD: 29, stock: 4 },
        { name: "Tote Bag", priceSGD: 9, stock: 0 },
      ],
    });

    const ambiguous = toolResultForAction(
      { name: "lookup_stock_and_price", input: { product: "hoodie" } },
      LIVE_PAYLOAD,
    );
    assert.equal(ambiguous.isError, false);
    assert.deepEqual(JSON.parse(ambiguous.text), {
      status: "ambiguous",
      matches: ["Blue Hoodie", "Grey Hoodie"],
    });
    assert.ok(!ambiguous.text.includes("priceSGD"));
    assert.ok(!ambiguous.text.includes("stock"));
    assert.ok(!ambiguous.text.includes("29"));

    const none = toolResultForAction(
      { name: "lookup_stock_and_price", input: { product: "cap" } },
      LIVE_PAYLOAD,
    );
    assert.deepEqual(JSON.parse(none.text), { status: "not_found", matches: [] });

    const unsupported = toolResultForAction(
      { name: "delete_inventory", input: {} },
      LIVE_PAYLOAD,
    );
    assert.equal(unsupported.isError, true);
    assert.ok(unsupported.text.includes("could not be verified"));

    const badPayload = toolResultForAction(
      { name: "lookup_stock_and_price", input: { product: "Blue Hoodie" } },
      { currency: "USD", products: [] },
    );
    assert.equal(badPayload.isError, true);
    assert.ok(badPayload.text.includes("could not be verified"));
  });

  await test("browser client uses same-origin session inventory and sends only matched fields", async () => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      const target = new URL(String(url), ORIGIN);
      const method = (init.method || "GET").toUpperCase();
      const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
      calls.push({
        pathname: target.pathname,
        method,
        headers: { ...(init.headers || {}) },
        credentials: init.credentials,
        cache: init.cache,
        redirect: init.redirect,
        body,
      });
      if (target.pathname.endsWith("/api/chat/health") && method === "GET") {
        return jsonResponse({ state: "ready" });
      }
      if (target.pathname.endsWith("/api/inventory") && method === "GET") {
        return jsonResponse(LIVE_PAYLOAD);
      }
      if (target.pathname.endsWith("/api/chat") && method === "POST") {
        if (body && typeof body.message === "string") {
          return jsonResponse({
            state: "requires_action",
            requestId: body.requestId,
            continuation: "cont_abcdefghijklmnopqrstuvwxyz0123456789",
            actions: [
              { id: "evt_9", name: "lookup_stock_and_price", input: { product: "Blue Hoodie" } },
            ],
          });
        }
        if (body && typeof body.continuation === "string" && Array.isArray(body.results)) {
          return jsonResponse({
            state: "answered",
            requestId: body.requestId,
            answer: "Blue Hoodie is S$29 and 1 unit is left.",
            usage: { totalCredits: 0.12 },
          });
        }
      }
      return jsonResponse({ error: { code: "not_found" } }, 404);
    };
    const client = createChatClient({ fetchImpl });
    assert.deepEqual(await client.checkHealth(), { ok: true });
    const result = await client.ask("How much is the Blue Hoodie?");
    assert.equal(result.answer, "Blue Hoodie is S$29 and 1 unit is left.");
    assert.equal(result.rounds, 1);

    const inventoryCalls = calls.filter((call) => call.pathname === "/functions/v1/app/api/inventory");
    assert.equal(inventoryCalls.length, 1);
    assert.equal(inventoryCalls[0].method, "GET");
    assert.equal(inventoryCalls[0].credentials, "same-origin");
    assert.equal(inventoryCalls[0].cache, "no-store");
    assert.equal(inventoryCalls[0].redirect, "error");
    assert.equal(inventoryCalls[0].headers.Accept, "application/json");
    for (const forbidden of ["authorization", "Authorization", "x-staff-token", "X-Staff-Token", "cookie", "Cookie"]) {
      assert.ok(!Object.hasOwn(inventoryCalls[0].headers, forbidden));
    }
    const chatCalls = calls.filter((call) => call.pathname === "/functions/v1/app/api/chat");
    assert.equal(chatCalls.length, 2);
    for (const call of chatCalls) {
      assert.equal(call.method, "POST");
      assert.equal(call.credentials, "same-origin");
      assert.equal(call.headers["Content-Type"], "application/json");
      for (const forbidden of ["authorization", "x-staff-token", "cookie"]) {
        assert.ok(!Object.hasOwn(call.headers, forbidden));
      }
    }
    assert.deepEqual(chatCalls[1].body.results, [
      { id: "evt_9", text: '{"name":"Blue Hoodie","priceSGD":29,"stock":1}', isError: false },
    ]);
    assert.equal(chatCalls[1].body.requestId, chatCalls[0].body.requestId);
    assert.ok(!JSON.stringify(calls).includes(FAKE_PAT));
  });

  await test("browser client handles ambiguity, lookup failure, and expired shopper session fail-closed", async () => {
    async function runScenario({ product = "Blue Hoodie", inventoryStatus = 200, finalAnswer = "Blue Hoodie is S$29 and 1 unit is left." }) {
      const calls = [];
      const fetchImpl = async (url, init = {}) => {
        const target = new URL(String(url), ORIGIN);
        const method = (init.method || "GET").toUpperCase();
        const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
        calls.push({ pathname: target.pathname, method, body });
        if (target.pathname.endsWith("/api/inventory") && method === "GET") {
          if (inventoryStatus !== 200) return jsonResponse({ error: { code: "lookup_failed" } }, inventoryStatus);
          return jsonResponse(LIVE_PAYLOAD);
        }
        if (target.pathname.endsWith("/api/chat") && method === "POST") {
          if (body && typeof body.message === "string") {
            return jsonResponse({
              state: "requires_action",
              requestId: body.requestId,
              continuation: "cont_abcdefghijklmnopqrstuvwxyz0123456789",
              actions: [{ id: "evt_9", name: "lookup_stock_and_price", input: { product } }],
            });
          }
          if (body && typeof body.continuation === "string") {
            return jsonResponse({
              state: "answered",
              requestId: body.requestId,
              answer: finalAnswer,
              usage: null,
            });
          }
        }
        return jsonResponse({ error: { code: "not_found" } }, 404);
      };
      const client = createChatClient({ fetchImpl });
      let result = null;
      let error = null;
      try {
        result = await client.ask("Check stock");
      } catch (caught) {
        error = caught;
      }
      return { calls, result, error };
    }

    const ambiguous = await runScenario({
      product: "hoodie",
      finalAnswer: "Which hoodie do you mean, Blue Hoodie or Grey Hoodie?",
    });
    assert.equal(ambiguous.error, null);
    assert.equal(ambiguous.result.answer, "Which hoodie do you mean, Blue Hoodie or Grey Hoodie?");
    const ambiguousContinuation = ambiguous.calls.find((call) => call.body?.results);
    assert.equal(ambiguousContinuation.body.results.length, 1);
    assert.equal(ambiguousContinuation.body.results[0].isError, false);
    assert.deepEqual(JSON.parse(ambiguousContinuation.body.results[0].text), {
      status: "ambiguous",
      matches: ["Blue Hoodie", "Grey Hoodie"],
    });
    assert.ok(!ambiguousContinuation.body.results[0].text.includes("priceSGD"));

    const expired = await runScenario({ inventoryStatus: 401 });
    assert.ok(expired.error);
    assert.equal(expired.error.code, "session_expired");
    assert.ok(userMessageForError(expired.error).includes("session has expired"));
    assert.ok(userMessageForError(expired.error).includes("could not be verified"));
    assert.equal(expired.calls.filter((call) => call.body?.continuation).length, 0);

    const failed = await runScenario({
      inventoryStatus: 500,
      finalAnswer: "Blue Hoodie costs S$29 and 1 is left.",
    });
    assert.ok(failed.error);
    assert.equal(failed.error.code, "lookup_failed");
    assert.ok(userMessageForError(failed.error).includes("could not be verified"));
    assert.ok(!userMessageForError(failed.error).includes("S$29"));
    const failedContinuation = failed.calls.find((call) => call.body?.results);
    assert.equal(failedContinuation.body.results[0].isError, true);
    assert.ok(failedContinuation.body.results[0].text.includes("could not be verified"));
    assert.ok(!failedContinuation.body.results[0].text.includes("29"));

    let healthCalls = 0;
    const signedOut = createChatClient({
      fetchImpl: async () => {
        healthCalls += 1;
        return jsonResponse({ error: { code: "sites_gateway_login_required" } }, 401);
      },
    });
    assert.deepEqual(await signedOut.checkHealth(), { ok: false, code: "sign_in_required" });
    assert.equal(healthCalls, 1);
  });

  await test("server guards authentication, origin, headers, schema, and size", async () => {
    const fake = createFakeForward();
    const handler = makeHandler({ fetcher: fake.fetcher });
    const validBody = { requestId: "req_guard_00000001", message: "Blue Hoodie?" };

    for (const origin of [null, "https://evil.example"]) {
      const response = await handler(
        { request: chatRequest(validBody, { headers: { origin } }) },
        "/api/chat",
        "POST",
      );
      assert.equal(response.status, 403);
      assert.equal((await response.json()).error.code, "forbidden_origin");
    }
    const crossSite = await handler(
      { request: chatRequest(validBody, { headers: { "sec-fetch-site": "cross-site" } }) },
      "/api/chat",
      "POST",
    );
    assert.equal(crossSite.status, 403);
    assert.equal(fake.calls.length, 0);

    const anonymous = makeHandler({ fetcher: fake.fetcher, requireUser: () => null });
    assert.equal((await anonymous({ request: chatRequest(validBody) }, "/api/chat", "POST")).status, 401);
    const healthRequest = new Request(`${ORIGIN}/functions/v1/app/api/chat/health`, { method: "GET" });
    assert.equal((await anonymous({ request: healthRequest }, "/api/chat/health", "GET")).status, 401);
    assert.equal((await anonymous({ request: healthRequest }, "/api/chat/health", "POST")).status, 405);
    assert.equal((await anonymous({ request: chatRequest(validBody, { method: "GET", headers: { "content-type": null } }) }, "/api/chat", "GET")).status, 405);

    const signedIn = makeHandler({ fetcher: fake.fetcher });
    const health = await signedIn({ request: healthRequest }, "/api/chat/health", "GET");
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { state: "ready" });

    const noToken = makeHandler({ fetcher: fake.fetcher, getEnv: () => undefined });
    const healthMissing = await noToken({ request: healthRequest }, "/api/chat/health", "GET");
    assert.equal(healthMissing.status, 503);
    assert.equal((await healthMissing.json()).error.code, "service_not_configured");
    const chatMissing = await noToken({ request: chatRequest(validBody) }, "/api/chat", "POST");
    assert.equal(chatMissing.status, 503);
    assert.equal((await chatMissing.json()).error.code, "service_not_configured");
    assert.equal(fake.calls.length, 0);

    const wrongType = await handler(
      { request: chatRequest(validBody, { headers: { "content-type": "text/plain" } }) },
      "/api/chat",
      "POST",
    );
    assert.equal(wrongType.status, 400);
    assert.equal(wrongType.headers.get("cache-control"), "no-store");
    assert.equal(wrongType.headers.get("x-content-type-options"), "nosniff");

    const malformed = await handler(
      { request: chatRequest("{not json", { headers: { "content-type": "application/json" } }) },
      "/api/chat",
      "POST",
    );
    assert.equal(malformed.status, 400);

    const extraKey = await handler(
      { request: chatRequest({ ...validBody, extra: true }) },
      "/api/chat",
      "POST",
    );
    assert.equal(extraKey.status, 400);

    const shortId = await handler(
      { request: chatRequest({ requestId: "short", message: "Blue?" }) },
      "/api/chat",
      "POST",
    );
    assert.equal(shortId.status, 400);

    const both = await handler(
      { request: chatRequest({ ...validBody, continuation: "cont_abcdefghijklmnopqrstuvwxyz" }) },
      "/api/chat",
      "POST",
    );
    assert.equal(both.status, 400);

    const oversizedBody = JSON.stringify({ requestId: "req_guard_00000001", message: "a".repeat(17000) });
    const oversized = await handler(
      { request: chatRequest(oversizedBody) },
      "/api/chat",
      "POST",
    );
    assert.equal(oversized.status, 413);
    assert.equal(fake.calls.length, 0);
  });

  await test("continuation rejects tampering, wrong shopper, mismatched results, and expiry", async () => {
    const fake = createFakeForward();
    const handler = makeHandler({ fetcher: fake.fetcher });
    const requestId = "req_continue_00001";
    const first = await handler(
      { request: chatRequest({ requestId, message: "Blue Hoodie price?" }) },
      "/api/chat",
      "POST",
    );
    const firstBody = await first.json();
    assert.equal(firstBody.state, "requires_action");
    const callCountAfterFirst = fake.calls.length;

    const otherHandler = makeHandler({ fetcher: fake.fetcher, requireUser: () => ({ id: "shopper-002" }) });
    const wrongUser = await otherHandler(
      {
        request: chatRequest({
          requestId,
          continuation: firstBody.continuation,
          results: [{ id: "evt_2", text: '{"name":"Blue Hoodie","priceSGD":29,"stock":1}', isError: false }],
        }),
      },
      "/api/chat",
      "POST",
    );
    assert.equal(wrongUser.status, 400);
    assert.equal((await wrongUser.json()).error.code, "invalid_continuation");

    const tamperIndex = 4;
    const tampered =
      firstBody.continuation.slice(0, tamperIndex) +
      (firstBody.continuation[tamperIndex] === "A" ? "B" : "A") +
      firstBody.continuation.slice(tamperIndex + 1);
    const tamperedResponse = await handler(
      {
        request: chatRequest({
          requestId,
          continuation: tampered,
          results: [{ id: "evt_2", text: '{"name":"Blue Hoodie","priceSGD":29,"stock":1}', isError: false }],
        }),
      },
      "/api/chat",
      "POST",
    );
    assert.equal(tamperedResponse.status, 400);
    assert.equal((await tamperedResponse.json()).error.code, "invalid_continuation");

    const wrongResultId = await handler(
      {
        request: chatRequest({
          requestId,
          continuation: firstBody.continuation,
          results: [{ id: "evt_wrong", text: '{"name":"Blue Hoodie","priceSGD":29,"stock":1}', isError: false }],
        }),
      },
      "/api/chat",
      "POST",
    );
    assert.equal(wrongResultId.status, 400);
    assert.equal((await wrongResultId.json()).error.code, "invalid_continuation");
    assert.equal(fake.calls.length, callCountAfterFirst);

    let clock = 1_000_000;
    const timedFake = createFakeForward();
    const timedHandler = createChatHandler({
      fetcher: timedFake.fetcher,
      requireUser: () => ({ id: "shopper-001" }),
      getEnv: (name) => (name === "QODER_PAT" ? FAKE_PAT : undefined),
      now: () => clock,
      wait: async (ms) => {
        clock += ms;
      },
      config: { pollIntervalMs: 1 },
    });
    const timedFirst = await timedHandler(
      { request: chatRequest({ requestId: "req_expire_0000001", message: "Blue Hoodie?" }) },
      "/api/chat",
      "POST",
    );
    const timedBody = await timedFirst.json();
    assert.equal(timedBody.state, "requires_action");
    clock += 10 * 60 * 1000 + 1;
    const expired = await timedHandler(
      {
        request: chatRequest({
          requestId: "req_expire_0000001",
          continuation: timedBody.continuation,
          results: [{ id: "evt_2", text: '{"name":"Blue Hoodie","priceSGD":29,"stock":1}', isError: false }],
        }),
      },
      "/api/chat",
      "POST",
    );
    assert.equal(expired.status, 409);
    assert.equal((await expired.json()).error.code, "session_expired");
  });

  await test("upstream Forward failures are mapped safely without leaking details", async () => {
    const failing = createFakeForward({
      failure: async () =>
        jsonResponse(
          { error: { code: "template_access_denied", message: "internal secret detail" } },
          403,
        ),
    });
    const handler = makeHandler({ fetcher: failing.fetcher });
    const response = await handler(
      { request: chatRequest({ requestId: "req_failure_000001", message: "Blue Hoodie?" }) },
      "/api/chat",
      "POST",
    );
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.deepEqual(body, { error: { code: "service_unavailable", state: "unavailable" } });
    const text = JSON.stringify(body);
    assert.ok(!text.includes("internal secret detail"));
    assert.ok(!text.includes(FAKE_PAT));
  });

  await test("route prefix delegates chat endpoints before inventory routes", async () => {
    class DummyBackendError extends Error {
      constructor(code, status) {
        super(code);
        this.code = code;
        this.status = status;
      }
    }
    const handle = application({
      db: null,
      BackendError: DummyBackendError,
      getEnv: () => undefined,
      chat: async (ctx, path, method) =>
        jsonResponse({ path, method, hasRequest: Boolean(ctx?.request) }),
    });
    const prefix = "/functions/v1/app-d0123456789abcdef0123456789abcdef";
    const health = await handle({ request: new Request(`${ORIGIN}${prefix}/api/chat/health`) });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { path: "/api/chat/health", method: "GET", hasRequest: true });
    const chat = await handle({
      request: new Request(`${ORIGIN}${prefix}/api/chat`, { method: "POST" }),
    });
    assert.equal(chat.status, 200);
    assert.deepEqual(await chat.json(), { path: "/api/chat", method: "POST", hasRequest: true });
  });

  console.log(`
${passed} chat tests passed.`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
