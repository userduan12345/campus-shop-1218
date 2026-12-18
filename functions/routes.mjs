const PRODUCT_COLUMNS =
  'id,no,name,color_name,detail,price,stock,art,art_label,stage_class,swatch,sort_order,updated_at';
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_STOCK = 9999;
const MAX_RESTOCK = 1000;
const MAX_PRICE = 999999;
const MAX_NAME_LENGTH = 120;
const MAX_COLOR_LENGTH = 80;
const MAX_DETAIL_LENGTH = 80;
const MAX_BODY_BYTES = 4096;
const PRODUCT_UPDATE_FIELDS = ['name', 'colorName', 'detail', 'price', 'stock'];

export function application({ db, BackendError, getEnv = () => undefined, chat = null }) {
  const fail = (code, status) => {
    throw new BackendError(code, status);
  };

  const toRows = result => {
    if (result?.error) {
      const error = result.error;
      const status =
        Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 503;
      const code =
        typeof error.code === 'string' && /^[a-z0-9_]{1,64}$/.test(error.code)
          ? error.code
          : 'inventory_unavailable';
      fail(code, status);
    }
    return result?.data ?? [];
  };

  async function run(query) {
    let result;
    try {
      result = await query;
    } catch (error) {
      if (error instanceof BackendError) throw error;
      fail('inventory_unavailable', 503);
    }
    return toRows(result);
  }

  function normalizeProduct(row) {
    return {
      id: row.id,
      no: row.no,
      name: row.name,
      colorName: row.color_name,
      detail: row.detail,
      price: row.price,
      stock: row.stock,
      art: row.art,
      artLabel: row.art_label,
      stageClass: row.stage_class,
      swatch: row.swatch,
      sortOrder: row.sort_order,
      updatedAt: row.updated_at,
    };
  }

  async function inventoryPayload() {
    const rows = await run(
      db.from('products').select(PRODUCT_COLUMNS).order('sort_order', { ascending: true }).limit(100),
    );
    const products = rows.map(normalizeProduct);
    const updatedAt =
      products.reduce((latest, product) => {
        const stamp = product.updatedAt || '';
        return stamp > latest ? stamp : latest;
      }, '') || null;
    return { currency: 'SGD', products, updatedAt };
  }

  async function inventoryAfterChange(productId) {
    const inventory = await inventoryPayload();
    return {
      ...inventory,
      product: inventory.products.find(product => product.id === productId) ?? null,
    };
  }

  function timingSafeEqual(left, right) {
    const length = Math.max(left.length, right.length);
    let diff = left.length ^ right.length;
    for (let index = 0; index < length; index += 1) {
      diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
    }
    return diff === 0;
  }

  function requireStaff(request) {
    const expected = getEnv('STAFF_TOKEN');
    if (typeof expected !== 'string' || expected.length === 0) {
      fail('staff_not_configured', 503);
    }
    const custom = request.headers.get('x-staff-token');
    const header = request.headers.get('authorization') || '';
    const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim());
    const presented = custom !== null && custom.trim() !== '' ? custom.trim() : match ? match[1] : '';
    if (!presented) fail('unauthorized', 401);
    const encoder = new TextEncoder();
    if (!timingSafeEqual(encoder.encode(presented), encoder.encode(expected))) {
      fail('unauthorized', 401);
    }
  }

  async function readJson(request) {
    const contentType = (request.headers.get('content-type') || '').toLowerCase();
    if (!contentType.startsWith('application/json')) fail('invalid_content_type', 400);
    const reader = request.body?.getReader();
    if (!reader) fail('invalid_input', 400);
    let size = 0;
    const chunks = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_BODY_BYTES) {
          await reader.cancel();
          fail('payload_too_large', 413);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    let body;
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      fail('invalid_input', 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail('invalid_input', 400);
    return body;
  }

  async function mutateStock(productId, computeNext) {
    if (!ID_PATTERN.test(productId)) fail('product_not_found', 404);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const found = await run(
        db.from('products').select('id,stock').eq('id', productId).limit(1),
      );
      if (!found.length) fail('product_not_found', 404);
      const current = found[0].stock;
      if (!Number.isInteger(current) || current < 0 || current > MAX_STOCK) {
        fail('inventory_corrupt', 503);
      }
      const next = computeNext(current);
      if (next === current) return;
      const updated = await run(
        db
          .from('products')
          .update({ stock: next, updated_at: new Date().toISOString() })
          .eq('id', productId)
          .eq('stock', current)
          .select(PRODUCT_COLUMNS),
      );
      if (updated.length === 1) return;
      if (updated.length > 1) fail('inventory_unavailable', 503);
    }
    fail('write_conflict', 409);
  }

  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });

  return async ctx => {
    const request = ctx?.request ?? ctx;
    const pathname = new URL(request.url).pathname;
    const prefix = pathname.match(/^\/(?:functions\/v1\/)?(?:app|app-d[0-9a-f]{32})(\/.*)?$/);
    if (!prefix) fail('not_found', 404);
    const path = prefix[1] || '/';
    const method = request.method.toUpperCase();

    if (path === '/api/chat' || path === '/api/chat/health') {
      if (typeof chat !== 'function') fail('chat_unavailable', 503);
      return chat(ctx, path, method);
    }

    if (path === '/api/health') {
      if (method !== 'GET') fail('method_not_allowed', 405);
      return json({ ok: true, service: 'campus-inventory' });
    }

    if (path === '/api/inventory') {
      if (method !== 'GET') fail('method_not_allowed', 405);
      return json(await inventoryPayload());
    }

    if (path === '/api/staff/session') {
      if (method !== 'GET') fail('method_not_allowed', 405);
      requireStaff(request);
      return json({ ok: true, role: 'staff' });
    }

    if (path === '/api/staff/inventory') {
      if (method !== 'GET') fail('method_not_allowed', 405);
      requireStaff(request);
      return json(await inventoryPayload());
    }

    const productMatch = path.match(/^\/api\/products\/([a-z0-9][a-z0-9-]{0,63})$/);
    if (productMatch) {
      const productId = productMatch[1];
      if (method === 'GET') {
        const rows = await run(
          db.from('products').select(PRODUCT_COLUMNS).eq('id', productId).limit(1),
        );
        if (!rows.length) fail('product_not_found', 404);
        return json({ currency: 'SGD', product: normalizeProduct(rows[0]) });
      }
      if (method !== 'PUT') fail('method_not_allowed', 405);
      requireStaff(request);
      const body = await readJson(request);
      for (const key of Object.keys(body)) {
        if (!PRODUCT_UPDATE_FIELDS.includes(key)) fail('invalid_input', 400);
      }
      for (const key of PRODUCT_UPDATE_FIELDS) {
        if (!(key in body)) fail('invalid_input', 400);
      }
      if (typeof body.name !== 'string') fail('invalid_name', 400);
      const name = body.name.trim();
      if (!name || name.length > MAX_NAME_LENGTH) fail('invalid_name', 400);
      if (typeof body.colorName !== 'string') fail('invalid_color', 400);
      const colorName = body.colorName.trim();
      if (!colorName || colorName.length > MAX_COLOR_LENGTH) fail('invalid_color', 400);
      if (typeof body.detail !== 'string') fail('invalid_detail', 400);
      const detail = body.detail.trim();
      if (!detail || detail.length > MAX_DETAIL_LENGTH) fail('invalid_detail', 400);
      if (!Number.isInteger(body.price) || body.price < 0 || body.price > MAX_PRICE) {
        fail('invalid_price', 400);
      }
      if (!Number.isInteger(body.stock) || body.stock < 0 || body.stock > MAX_STOCK) {
        fail('invalid_stock', 400);
      }
      const updated = await run(
        db
          .from('products')
          .update({
            name,
            color_name: colorName,
            detail,
            price: body.price,
            stock: body.stock,
            updated_at: new Date().toISOString(),
          })
          .eq('id', productId)
          .select(PRODUCT_COLUMNS),
      );
      if (!updated.length) fail('product_not_found', 404);
      if (updated.length > 1) fail('inventory_unavailable', 503);
      return json(await inventoryAfterChange(productId));
    }

    const mutationMatch = path.match(
      /^\/api\/products\/([a-z0-9][a-z0-9-]{0,63})\/(sell-one|restock|stock)$/,
    );
    if (mutationMatch) {
      const [, productId, action] = mutationMatch;

      if (action === 'sell-one') {
        if (method !== 'POST') fail('method_not_allowed', 405);
        requireStaff(request);
        await mutateStock(productId, current => {
          if (current <= 0) fail('out_of_stock', 409);
          return current - 1;
        });
        return json(await inventoryAfterChange(productId));
      }

      if (action === 'restock') {
        if (method !== 'POST') fail('method_not_allowed', 405);
        requireStaff(request);
        let quantity = 1;
        if (request.headers.get('content-type')) {
          const body = await readJson(request);
          if (body.quantity !== undefined) {
            if (!Number.isInteger(body.quantity) || body.quantity < 1 || body.quantity > MAX_RESTOCK) {
              fail('invalid_quantity', 400);
            }
            quantity = body.quantity;
          }
        }
        await mutateStock(productId, current => {
          const next = current + quantity;
          if (next > MAX_STOCK) fail('stock_limit', 409);
          return next;
        });
        return json(await inventoryAfterChange(productId));
      }

      if (method !== 'PUT') fail('method_not_allowed', 405);
      requireStaff(request);
      const body = await readJson(request);
      if (!Number.isInteger(body.stock) || body.stock < 0 || body.stock > MAX_STOCK) {
        fail('invalid_stock', 400);
      }
      const target = body.stock;
      await mutateStock(productId, () => target);
      return json(await inventoryAfterChange(productId));
    }

    fail('not_found', 404);
  };
}
