import assert from "node:assert/strict";
import { createLocalStore } from "./local-server.mjs";

const STAFF_TOKEN = "api-test-staff-token";
const server = createLocalStore({ staffToken: STAFF_TOKEN });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

const api = (path, options = {}) => fetch(`${base}/functions/v1/app/api${path}`, options);
const auth = { authorization: `Bearer ${STAFF_TOKEN}` };
const jsonHeaders = (extra = {}) => ({ "content-type": "application/json", ...extra });

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS  ${name}`);
}

try {
  await test("health endpoint is public", async () => {
    const res = await api("/health");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, service: "campus-inventory" });
    assert.equal(res.headers.get("cache-control"), "no-store");
  });

  await test("inventory returns the three initial products with seed stock", async () => {
    const res = await api("/inventory");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.currency, "SGD");
    assert.equal(body.products.length, 3);
    assert.deepEqual(
      body.products.map(({ id, price, stock }) => [id, price, stock]),
      [
        ["blue-hoodie", 29, 1],
        ["grey-hoodie", 29, 4],
        ["tote-bag", 9, 0]
      ],
    );
    assert.ok(body.updatedAt);
  });

  await test("single product endpoint works and unknown ids are 404", async () => {
    const res = await api("/products/blue-hoodie");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.product.name, "Blue Hoodie");
    assert.equal((await api("/products/does-not-exist")).status, 404);
  });

  await test("staff session requires the configured bearer or X-Staff-Token header", async () => {
    assert.equal((await api("/staff/session")).status, 401);
    assert.equal((await api("/staff/session", { headers: { authorization: "Bearer wrong" } })).status, 401);
    assert.equal((await api("/staff/session", { headers: { "x-staff-token": "wrong" } })).status, 401);
    assert.equal((await api("/staff/session", { headers: { "x-staff-token": "" } })).status, 401);
    const ok = await api("/staff/session", { headers: auth });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, role: "staff" });
    const custom = await api("/staff/session", { headers: { "x-staff-token": STAFF_TOKEN } });
    assert.equal(custom.status, 200);
    assert.deepEqual(await custom.json(), { ok: true, role: "staff" });
  });

  await test("staff inventory read requires the bearer token and matches the public catalog", async () => {
    assert.equal((await api("/staff/inventory")).status, 401);
    assert.equal((await api("/staff/inventory", { headers: { authorization: "Bearer wrong" } })).status, 401);
    const staffRes = await api("/staff/inventory", { headers: auth });
    assert.equal(staffRes.status, 200);
    const staff = await staffRes.json();
    const publicBody = await (await api("/inventory")).json();
    assert.equal(staff.currency, "SGD");
    assert.deepEqual(staff.products, publicBody.products);
  });

  await test("unauthorized product updates and stock mutations are rejected and change nothing", async () => {
    const updateBody = {
      name: "Hacked Hoodie",
      colorName: "Black",
      detail: "Changed",
      price: 1,
      stock: 99
    };
    for (const headers of [
      jsonHeaders(),
      jsonHeaders({ authorization: "Bearer wrong" }),
      jsonHeaders({ "x-staff-token": "wrong" })
    ]) {
      const res = await api("/products/blue-hoodie", {
        method: "PUT",
        headers,
        body: JSON.stringify(updateBody)
      });
      assert.equal(res.status, 401);
    }
    for (const [method, path, body] of [
      ["POST", "/products/blue-hoodie/sell-one", undefined],
      ["POST", "/products/blue-hoodie/restock", undefined],
      ["PUT", "/products/blue-hoodie/stock", { stock: 99 }]
    ]) {
      const res = await api(path, {
        method,
        headers: body ? jsonHeaders() : undefined,
        body: body ? JSON.stringify(body) : undefined
      });
      assert.equal(res.status, 401, `${method} ${path}`);
    }
    const products = (await (await api("/inventory")).json()).products;
    assert.deepEqual(products.map((p) => p.stock), [1, 4, 0]);
    assert.equal(products[0].name, "Blue Hoodie");
    assert.equal(products[0].price, 29);
  });

  await test("authorized staff can update product details and stock and public reads reflect it", async () => {
    const updatedBody = {
      name: "Blue Hoodie Deluxe",
      colorName: "Cobalt blue",
      detail: "Heavyweight fleece",
      price: 31,
      stock: 2
    };
    const res = await api("/products/blue-hoodie", {
      method: "PUT",
      headers: jsonHeaders(auth),
      body: JSON.stringify(updatedBody)
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.product.id, "blue-hoodie");
    assert.equal(body.product.name, "Blue Hoodie Deluxe");
    assert.equal(body.product.colorName, "Cobalt blue");
    assert.equal(body.product.detail, "Heavyweight fleece");
    assert.equal(body.product.price, 31);
    assert.equal(body.product.stock, 2);
    assert.equal(body.products.find((p) => p.id === "blue-hoodie").name, "Blue Hoodie Deluxe");

    const publicBody = await (await api("/inventory")).json();
    const publicProduct = publicBody.products.find((p) => p.id === "blue-hoodie");
    assert.equal(publicProduct.name, "Blue Hoodie Deluxe");
    assert.equal(publicProduct.price, 31);
    assert.equal(publicProduct.stock, 2);
    assert.equal((await (await api("/products/blue-hoodie")).json()).product.name, "Blue Hoodie Deluxe");
    assert.ok(body.updatedAt);

    const restoredBody = {
      name: "Blue Hoodie",
      colorName: "Cobalt blue",
      detail: "Heavyweight fleece",
      price: 29,
      stock: 1
    };
    const restored = await api("/products/blue-hoodie", {
      method: "PUT",
      headers: jsonHeaders(auth),
      body: JSON.stringify(restoredBody)
    });
    assert.equal(restored.status, 200);
    assert.equal((await restored.json()).product.name, "Blue Hoodie");
    assert.equal((await (await api("/products/blue-hoodie")).json()).product.stock, 1);
  });

  await test("product update validates fields, rejects extra or missing keys, and leaves data unchanged", async () => {
    const valid = {
      name: "Blue Hoodie",
      colorName: "Cobalt blue",
      detail: "Heavyweight fleece",
      price: 29,
      stock: 1
    };
    const cases = [
      [{ ...valid, extra: "nope" }, 400, "invalid_input"],
      [{ name: valid.name, colorName: valid.colorName, detail: valid.detail, price: valid.price }, 400, "invalid_input"],
      [{ ...valid, name: "   " }, 400, "invalid_name"],
      [{ ...valid, name: "x".repeat(121) }, 400, "invalid_name"],
      [{ ...valid, name: 123 }, 400, "invalid_name"],
      [{ ...valid, colorName: "" }, 400, "invalid_color"],
      [{ ...valid, colorName: "x".repeat(81) }, 400, "invalid_color"],
      [{ ...valid, detail: "" }, 400, "invalid_detail"],
      [{ ...valid, detail: "x".repeat(81) }, 400, "invalid_detail"],
      [{ ...valid, price: -1 }, 400, "invalid_price"],
      [{ ...valid, price: 1000000 }, 400, "invalid_price"],
      [{ ...valid, price: 1.5 }, 400, "invalid_price"],
      [{ ...valid, price: "29" }, 400, "invalid_price"],
      [{ ...valid, stock: -1 }, 400, "invalid_stock"],
      [{ ...valid, stock: 10000 }, 400, "invalid_stock"],
      [{ ...valid, stock: 2.5 }, 400, "invalid_stock"],
      [{ ...valid, stock: "3" }, 400, "invalid_stock"]
    ];
    for (const [body, status, code] of cases) {
      const res = await api("/products/blue-hoodie", {
        method: "PUT",
        headers: jsonHeaders(auth),
        body: JSON.stringify(body)
      });
      assert.equal(res.status, status, JSON.stringify(body));
      assert.equal((await res.json()).error.code, code, JSON.stringify(body));
    }

    const wrongType = await api("/products/blue-hoodie", {
      method: "PUT",
      headers: { ...auth, "content-type": "text/plain" },
      body: JSON.stringify(valid)
    });
    assert.equal(wrongType.status, 400);
    assert.equal((await wrongType.json()).error.code, "invalid_content_type");

    const missing = await api("/products/does-not-exist", {
      method: "PUT",
      headers: jsonHeaders(auth),
      body: JSON.stringify(valid)
    });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, "product_not_found");

    const product = (await (await api("/products/blue-hoodie")).json()).product;
    assert.equal(product.name, "Blue Hoodie");
    assert.equal(product.price, 29);
    assert.equal(product.stock, 1);
  });

  await test("sell-one decrements blue hoodie from 1 to 0 and refuses to go negative", async () => {
    const first = await api("/products/blue-hoodie/sell-one", { method: "POST", headers: auth });
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.equal(body.product.stock, 0);
    assert.equal(body.products.find((p) => p.id === "blue-hoodie").stock, 0);

    const second = await api("/products/blue-hoodie/sell-one", { method: "POST", headers: auth });
    assert.equal(second.status, 409);
    assert.equal((await second.json()).error.code, "out_of_stock");

    const after = (await (await api("/products/blue-hoodie")).json()).product;
    assert.equal(after.stock, 0);
  });

  await test("restock increases stock and accepts an explicit quantity", async () => {
    const one = await api("/products/blue-hoodie/restock", { method: "POST", headers: auth });
    assert.equal(one.status, 200);
    assert.equal((await one.json()).product.stock, 1);

    const bump = await api("/products/grey-hoodie/restock", {
      method: "POST",
      headers: jsonHeaders(auth),
      body: JSON.stringify({ quantity: 3 })
    });
    assert.equal(bump.status, 200);
    assert.equal((await bump.json()).product.stock, 7);
  });

  await test("restock validates quantity and enforces the stock ceiling", async () => {
    for (const quantity of [0, -1, 1.5, "2", 1001]) {
      const res = await api("/products/grey-hoodie/restock", {
        method: "POST",
        headers: jsonHeaders(auth),
        body: JSON.stringify({ quantity })
      });
      assert.equal(res.status, 400, `quantity ${JSON.stringify(quantity)}`);
      assert.equal((await res.json()).error.code, "invalid_quantity");
    }
    const limit = await api("/products/grey-hoodie/stock", {
      method: "PUT",
      headers: jsonHeaders(auth),
      body: JSON.stringify({ stock: 9999 })
    });
    assert.equal(limit.status, 200);
    const overflow = await api("/products/grey-hoodie/restock", { method: "POST", headers: auth });
    assert.equal(overflow.status, 409);
    assert.equal((await overflow.json()).error.code, "stock_limit");
  });

  await test("manual stock edit validates bounds and rejects negative values", async () => {
    for (const stock of [-1, 10000, 2.5, "3", null]) {
      const res = await api("/products/grey-hoodie/stock", {
        method: "PUT",
        headers: jsonHeaders(auth),
        body: JSON.stringify({ stock })
      });
      assert.equal(res.status, 400, `stock ${JSON.stringify(stock)}`);
      assert.equal((await res.json()).error.code, "invalid_stock");
    }
    const zero = await api("/products/tote-bag/stock", {
      method: "PUT",
      headers: jsonHeaders(auth),
      body: JSON.stringify({ stock: 0 })
    });
    assert.equal(zero.status, 200);
    assert.equal((await zero.json()).product.stock, 0);
  });

  await test("request body validation rejects wrong content type, malformed JSON and oversized bodies", async () => {
    const wrongType = await api("/products/grey-hoodie/stock", {
      method: "PUT",
      headers: { ...auth, "content-type": "text/plain" },
      body: JSON.stringify({ stock: 5 })
    });
    assert.equal(wrongType.status, 400);
    assert.equal((await wrongType.json()).error.code, "invalid_content_type");

    const malformed = await api("/products/grey-hoodie/stock", {
      method: "PUT",
      headers: jsonHeaders(auth),
      body: "{bad"
    });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).error.code, "invalid_input");

    const oversized = await api("/products/grey-hoodie/stock", {
      method: "PUT",
      headers: jsonHeaders(auth),
      body: JSON.stringify({ stock: 5, padding: "x".repeat(5000) })
    });
    assert.equal(oversized.status, 413);
    assert.equal((await oversized.json()).error.code, "payload_too_large");
  });

  await test("wrong methods and unknown routes return 405/404", async () => {
    assert.equal((await api("/inventory", { method: "POST" })).status, 405);
    assert.equal((await api("/staff/inventory", { method: "POST", headers: auth })).status, 405);
    assert.equal((await api("/products/tote-bag", { method: "DELETE", headers: auth })).status, 405);
    assert.equal((await api("/products/tote-bag", { method: "PUT", headers: auth })).status, 400);
    assert.equal((await api("/unknown")).status, 404);
    assert.equal((await fetch(`${base}/functions/v1/app/not-api`)).status, 404);
  });

  await test("concurrent sell-one requests never oversell or go negative", async () => {
    await api("/products/grey-hoodie/stock", {
      method: "PUT",
      headers: jsonHeaders(auth),
      body: JSON.stringify({ stock: 4 })
    });
    const attempts = await Promise.all(
      Array.from({ length: 12 }, () => api("/products/grey-hoodie/sell-one", { method: "POST", headers: auth }))
    );
    const ok = attempts.filter((res) => res.status === 200);
    const conflicts = attempts.filter((res) => res.status === 409);
    assert.equal(ok.length, 4, `successful sells: ${ok.length}`);
    assert.equal(conflicts.length, 8, `rejected sells: ${conflicts.length}`);
    const final = (await (await api("/products/grey-hoodie")).json()).product;
    assert.equal(final.stock, 0);
  });

  await test("response bodies never contain environment or credential material", async () => {
    const bodies = await Promise.all([
      api("/inventory").then((r) => r.text()),
      api("/products/blue-hoodie").then((r) => r.text()),
      api("/products/blue-hoodie/sell-one", { method: "POST", headers: { authorization: "Bearer nope" } }).then((r) => r.text()),
      api("/staff/session", { headers: auth }).then((r) => r.text()),
      api("/staff/inventory", { headers: auth }).then((r) => r.text()),
      api("/staff/inventory").then((r) => r.text()),
      api("/products/blue-hoodie", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "X", colorName: "Y", detail: "Z", price: 1, stock: 1 })
      }).then((r) => r.text())
    ]);
    for (const text of bodies) {
      assert.ok(!text.includes(STAFF_TOKEN));
      assert.ok(!text.toLowerCase().includes("database_url"));
      assert.ok(!text.toLowerCase().includes("qoder_database"));
    }
  });

  console.log(`\n${passed} API tests passed.`);
} finally {
  await new Promise((resolve) => server.close(resolve));
}
