async function tursoPipelineTop(env, statements) {
  const res = await fetch(`${env.TURSO_URL}/v2/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.TURSO_AUTH_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ requests: statements }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(errText);
  }
  return res.json();
}

// Barcode column (added the first time it's needed). Codes are scanned at checkout.
async function ensureBarcodeColumn(env) {
  if (globalThis.__ttBarcodeCol) return;
  const r = await tursoPipelineTop(env, [{ type: "execute", stmt: { sql: "ALTER TABLE products ADD COLUMN barcode TEXT" } }, { type: "close" }]);
  const res = r.results && r.results[0];
  if (res && res.type === "error" && !/duplicate column/i.test(JSON.stringify(res.error))) throw new Error(JSON.stringify(res.error));
  globalThis.__ttBarcodeCol = true;
}
async function barcodeOwner(env, code, notId) {
  const r = await tursoPipelineTop(env, [{ type: "execute", stmt: { sql: "SELECT id, name FROM products WHERE barcode IS NOT NULL AND lower(trim(barcode)) = lower(trim(?)) AND id != ?",
    args: [{ type: "text", value: String(code) }, { type: "text", value: String(notId || "") }] } }, { type: "close" }]);
  return rowsToObjects(getExecResult(r, 0))[0] || null;
}

function rowsToObjects(execResult) {
  const { cols, rows } = execResult;
  return rows.map(row => {
    const obj = {};
    cols.forEach((col, i) => {
      const v = row[i];
      obj[col.name] = v.type === "null" ? null : v.value;
    });
    return obj;
  });
}

function getExecResult(pipelineResult, index) {
  const r = pipelineResult.results[index];
  if (r.type === "error") throw new Error(JSON.stringify(r.error));
  return r.response.result;
}

async function checkRatesNotice(env) {
  const NOTICE_URL = "https://www.revenue.state.mn.us/local-sales-tax-notices";

  await tursoPipelineTop(env, [
    { type: "execute", stmt: { sql: `CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )` } },
    { type: "close" },
  ]);

  const res = await fetch(NOTICE_URL, { headers: { "User-Agent": "timber-twine-pos-rate-checker" } });
  const text = await res.text();

  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const hashHex = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");

  const result = await tursoPipelineTop(env, [
    { type: "execute", stmt: { sql: "SELECT key, value FROM app_settings WHERE key IN ('notices_hash','stale','stale_since')" } },
    { type: "close" },
  ]);
  const rows = rowsToObjects(getExecResult(result, 0));
  const settings = {};
  rows.forEach(r => { settings[r.key] = r.value; });

  const now = new Date().toISOString();
  const previousHash = settings.notices_hash;
  const isFirstRun = previousHash === undefined;
  const changed = !isFirstRun && previousHash !== hashHex;

  const statements = [
    {
      type: "execute",
      stmt: {
        sql: "INSERT INTO app_settings (key, value) VALUES ('notices_hash', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        args: [{ type: "text", value: hashHex }],
      },
    },
    {
      type: "execute",
      stmt: {
        sql: "INSERT INTO app_settings (key, value) VALUES ('last_checked_at', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        args: [{ type: "text", value: now }],
      },
    },
  ];

  if (changed) {
    statements.push({
      type: "execute",
      stmt: {
        sql: "INSERT INTO app_settings (key, value) VALUES ('stale', '1') ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      },
    });
    statements.push({
      type: "execute",
      stmt: {
        sql: "INSERT INTO app_settings (key, value) VALUES ('stale_since', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        args: [{ type: "text", value: now }],
      },
    });
  }

  statements.push({ type: "close" });
  await tursoPipelineTop(env, statements);

  return { checkedAt: now, changed, isFirstRun };
}

async function ensureEventsSchema(env) {
  // Self-healing: creates the events table, adds sales.event_id if missing,
  // and seeds the default fallback event. Safe to call on every relevant
  // request; ADD COLUMN is wrapped since SQLite has no "IF NOT EXISTS" for it.
  await tursoPipelineTop(env, [
    { type: "execute", stmt: { sql: `CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      location TEXT,
      event_date TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )` } },
    { type: "close" },
  ]);
  try {
    await tursoPipelineTop(env, [
      { type: "execute", stmt: { sql: "ALTER TABLE sales ADD COLUMN event_id TEXT" } },
      { type: "close" },
    ]);
  } catch (err) {
    // column already exists; ignore
  }
  await tursoPipelineTop(env, [
    {
      type: "execute",
      stmt: {
        sql: "INSERT OR IGNORE INTO events (id, name, location, event_date) VALUES ('event-none', 'Non-Event Sales', NULL, NULL)",
      },
    },
    { type: "close" },
  ]);
}

async function ensureCreatorsSchema(env) {
  // Self-healing: creates the creators table, adds sales.creator_id if
  // missing, and seeds the default creator (Alison).
  await tursoPipelineTop(env, [
    { type: "execute", stmt: { sql: `CREATE TABLE IF NOT EXISTS creators (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )` } },
    { type: "close" },
  ]);
  try {
    await tursoPipelineTop(env, [
      { type: "execute", stmt: { sql: "ALTER TABLE sales ADD COLUMN creator_id TEXT" } },
      { type: "close" },
    ]);
  } catch (err) {
    // column already exists; ignore
  }
  await tursoPipelineTop(env, [
    {
      type: "execute",
      stmt: {
        sql: "INSERT OR IGNORE INTO creators (id, name) VALUES ('creator-alison', 'Alison')",
      },
    },
    { type: "close" },
  ]);
}

async function ensurePaymentTypesSchema(env) {
  // Self-healing: creates the payment_types table and seeds the defaults.
  // sales.payment_method already stores the plain name string (e.g. "card",
  // "cash"), so no column needs to be added to sales for this — this table
  // just supplies the selectable list and each type's tax behavior.
  await tursoPipelineTop(env, [
    { type: "execute", stmt: { sql: `CREATE TABLE IF NOT EXISTS payment_types (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      tax_inclusive INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )` } },
    { type: "close" },
  ]);
  await tursoPipelineTop(env, [
    { type: "execute", stmt: { sql: "INSERT OR IGNORE INTO payment_types (id, name, tax_inclusive) VALUES ('pt-card', 'card', 0)" } },
    { type: "execute", stmt: { sql: "INSERT OR IGNORE INTO payment_types (id, name, tax_inclusive) VALUES ('pt-cash', 'cash', 1)" } },
    { type: "execute", stmt: { sql: "INSERT OR IGNORE INTO payment_types (id, name, tax_inclusive) VALUES ('pt-venmo', 'venmo', 1)" } },
    { type: "close" },
  ]);
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkRatesNotice(env));
  },

  async fetch(request, env) {
    const allowedOrigin = "https://jengrovdahl.github.io";
    const corsHeaders = {
      "Access-Control-Allow-Origin": allowedOrigin,
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });

    const url = new URL(request.url);
    const tursoPipeline = (statements) => tursoPipelineTop(env, statements);

    try {
      // ---- GET /payment-types ----
      if (url.pathname === "/payment-types" && request.method === "GET") {
        await ensurePaymentTypesSchema(env);
        const result = await tursoPipeline([
          { type: "execute", stmt: { sql: "SELECT id, name, tax_inclusive FROM payment_types ORDER BY (id = 'pt-card') DESC, (id = 'pt-cash') DESC, name ASC" } },
          { type: "close" },
        ]);
        const rows = rowsToObjects(getExecResult(result, 0));
        const paymentTypes = rows.map(r => ({
          id: r.id,
          name: r.name,
          taxInclusive: String(r.tax_inclusive) === "1",
        }));
        return json({ paymentTypes });
      }

      // ---- POST /payment-types (create or update) ----
      if (url.pathname === "/payment-types" && request.method === "POST") {
        await ensurePaymentTypesSchema(env);
        const body = await request.json();
        const { id, name, taxInclusive } = body;
        if (!name || !String(name).trim()) {
          return json({ error: "Missing name" }, 400);
        }
        const ptId = id || `pt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        await tursoPipeline([
          {
            type: "execute",
            stmt: {
              sql: `INSERT INTO payment_types (id, name, tax_inclusive) VALUES (?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                      name=excluded.name,
                      tax_inclusive=excluded.tax_inclusive`,
              args: [
                { type: "text", value: ptId },
                { type: "text", value: String(name).trim() },
                { type: "integer", value: String(taxInclusive === false ? 0 : 1) },
              ],
            },
          },
          { type: "close" },
        ]);
        return json({ ok: true, id: ptId });
      }

      // ---- GET /goal-counts  — this maker's counts toward joint booth goals (The Crooked Acorn) ----
      if (url.pathname === "/goal-counts" && request.method === "GET") {
        await tursoPipeline([
          { type: "execute", stmt: { sql: "CREATE TABLE IF NOT EXISTS goal_counts (key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (datetime('now')))" } },
          { type: "close" },
        ]);
        const result = await tursoPipeline([
          { type: "execute", stmt: { sql: "SELECT key, count, updated_at FROM goal_counts" } },
          { type: "close" },
        ]);
        const counts = {};
        rowsToObjects(getExecResult(result, 0)).forEach(r => { counts[r.key] = Number(r.count) || 0; });
        return json({ counts });
      }

      // ---- POST /goal-counts  { key, count } — set one count (keys look like "event|item|size") ----
      if (url.pathname === "/goal-counts" && request.method === "POST") {
        const body = await request.json();
        const key = String((body && body.key) || "").trim();
        const count = Math.max(0, Math.floor(Number(body && body.count) || 0));
        if (!key || key.length > 200) return json({ error: "Missing key" }, 400);
        await tursoPipeline([
          { type: "execute", stmt: { sql: "CREATE TABLE IF NOT EXISTS goal_counts (key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (datetime('now')))" } },
          { type: "execute", stmt: {
            sql: "INSERT INTO goal_counts (key, count, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET count=excluded.count, updated_at=excluded.updated_at",
            args: [{ type: "text", value: key }, { type: "integer", value: String(count) }],
          } },
          { type: "close" },
        ]);
        return json({ ok: true, key, count });
      }

      // ---- POST /stock-adjust  { id, delta } — add or remove stock by a relative amount (Booth Goals +/−).
      //      Relative, so two devices tapping at once can't overwrite each other. Also turns stock tracking on.
      if (url.pathname === "/stock-adjust" && request.method === "POST") {
        const body = await request.json();
        const id = String((body && body.id) || "").trim();
        const delta = Math.trunc(Number(body && body.delta) || 0);
        if (!id || id.length > 200) return json({ error: "Missing id" }, 400);
        if (Math.abs(delta) > 10000) return json({ error: "Bad delta" }, 400);
        const result = await tursoPipeline([
          { type: "execute", stmt: { sql: "UPDATE products SET stock = MAX(0, stock + ?), track_stock = 1 WHERE id = ?",
            args: [{ type: "integer", value: String(delta) }, { type: "text", value: id }] } },
          { type: "execute", stmt: { sql: "SELECT stock FROM products WHERE id = ?", args: [{ type: "text", value: id }] } },
          { type: "close" },
        ]);
        const rows = rowsToObjects(getExecResult(result, 1));
        if (!rows.length) return json({ error: "No product with that id" }, 404);
        return json({ ok: true, id, stock: Number(rows[0].stock) || 0 });
      }

      // ---- POST /price  { id, price } — change only a product's price (Booth Goals keeps goal and catalog prices in sync) ----
      if (url.pathname === "/price" && request.method === "POST") {
        const body = await request.json();
        const id = String((body && body.id) || "").trim();
        const price = Math.round(Number(body && body.price) * 100) / 100;
        if (!id || id.length > 200 || !Number.isFinite(price) || price < 0 || price > 100000) return json({ error: "Bad id or price" }, 400);
        const result = await tursoPipeline([
          { type: "execute", stmt: { sql: "UPDATE products SET price = ? WHERE id = ?", args: [{ type: "float", value: price }, { type: "text", value: id }] } },
          { type: "execute", stmt: { sql: "SELECT price FROM products WHERE id = ?", args: [{ type: "text", value: id }] } },
          { type: "close" },
        ]);
        const rows = rowsToObjects(getExecResult(result, 1));
        if (!rows.length) return json({ error: "No product with that id" }, 404);
        return json({ ok: true, id, price: Number(rows[0].price) });
      }

      // ---- POST /sold  { items: [{ id, since }] } — units sold per product since a time (Booth Goals "Sold") ----
      if (url.pathname === "/sold" && request.method === "POST") {
        const body = await request.json();
        const items = (Array.isArray(body && body.items) ? body.items : []).slice(0, 300)
          .map(i => ({ id: String(i.id || "").slice(0, 200), since: String(i.since || "1970-01-01") }))
          .filter(i => i.id);
        if (!items.length) return json({ sold: {} });
        const stmts = items.map(i => ({ type: "execute", stmt: {
          sql: "SELECT COALESCE(SUM(si.quantity), 0) AS n FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE si.product_id = ? AND julianday(s.created_at) >= julianday(?)",
          args: [{ type: "text", value: i.id }, { type: "text", value: i.since }] } }));
        const result = await tursoPipeline([...stmts, { type: "close" }]);
        const sold = {};
        items.forEach((i, n) => { const r = rowsToObjects(getExecResult(result, n))[0]; sold[i.id] = Number(r && r.n) || 0; });
        return json({ sold });
      }

      // ---- GET /creators ----
      if (url.pathname === "/creators" && request.method === "GET") {
        await ensureCreatorsSchema(env);
        const result = await tursoPipeline([
          { type: "execute", stmt: { sql: "SELECT id, name FROM creators ORDER BY (id = 'creator-alison') DESC, name ASC" } },
          { type: "close" },
        ]);
        const rows = rowsToObjects(getExecResult(result, 0));
        const creators = rows.map(r => ({ id: r.id, name: r.name }));
        return json({ creators });
      }

      // ---- POST /creators (create or update) ----
      if (url.pathname === "/creators" && request.method === "POST") {
        await ensureCreatorsSchema(env);
        const body = await request.json();
        const { id, name } = body;
        if (!name || !String(name).trim()) {
          return json({ error: "Missing name" }, 400);
        }
        const creatorId = id || `creator-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        await tursoPipeline([
          {
            type: "execute",
            stmt: {
              sql: `INSERT INTO creators (id, name) VALUES (?, ?)
                    ON CONFLICT(id) DO UPDATE SET name=excluded.name`,
              args: [
                { type: "text", value: creatorId },
                { type: "text", value: String(name).trim() },
              ],
            },
          },
          { type: "close" },
        ]);
        return json({ ok: true, id: creatorId });
      }

      // ---- GET /events ----
      if (url.pathname === "/events" && request.method === "GET") {
        await ensureEventsSchema(env);
        const result = await tursoPipeline([
          { type: "execute", stmt: { sql: "SELECT id, name, location, event_date FROM events ORDER BY (id = 'event-none') DESC, event_date DESC, name ASC" } },
          { type: "close" },
        ]);
        const rows = rowsToObjects(getExecResult(result, 0));
        const events = rows.map(r => ({
          id: r.id,
          name: r.name,
          location: r.location,
          eventDate: r.event_date,
        }));
        return json({ events });
      }

      // ---- POST /events (create or update) ----
      if (url.pathname === "/events" && request.method === "POST") {
        await ensureEventsSchema(env);
        const body = await request.json();
        const { id, name, location, eventDate } = body;
        if (!name || !String(name).trim()) {
          return json({ error: "Missing name" }, 400);
        }
        const eventId = id || `event-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        await tursoPipeline([
          {
            type: "execute",
            stmt: {
              sql: `INSERT INTO events (id, name, location, event_date) VALUES (?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                      name=excluded.name,
                      location=excluded.location,
                      event_date=excluded.event_date`,
              args: [
                { type: "text", value: eventId },
                { type: "text", value: String(name).trim() },
                location ? { type: "text", value: String(location) } : { type: "null" },
                eventDate ? { type: "text", value: String(eventDate) } : { type: "null" },
              ],
            },
          },
          { type: "close" },
        ]);
        return json({ ok: true, id: eventId });
      }

      // ---- GET /products ----
      if (url.pathname === "/products" && request.method === "GET") {
        await ensureBarcodeColumn(env);
        const result = await tursoPipeline([
          { type: "execute", stmt: { sql: "SELECT id, name, category, price, stock, track_stock, variable_price, barcode FROM products ORDER BY name" } },
          { type: "close" },
        ]);
        const rows = rowsToObjects(getExecResult(result, 0));
        const products = rows.map(r => ({
          id: r.id,
          name: r.name,
          category: r.category,
          price: parseFloat(r.price),
          stock: parseInt(r.stock, 10),
          trackStock: String(r.track_stock) === "1",
          variablePrice: String(r.variable_price) === "1",
          barcode: r.barcode ? String(r.barcode) : null,
        }));
        return json({ products });
      }

      // ---- POST /products (create or update) ----
      if (url.pathname === "/products" && request.method === "POST") {
        const body = await request.json();
        const { id, name, category, price, stock, trackStock, variablePrice } = body;
        const hasValidPrice = typeof price === "number" && !isNaN(price);
        if (!name || (!variablePrice && !hasValidPrice)) {
          return json({ error: "Missing name or price" }, 400);
        }
        const normalizedPrice = hasValidPrice ? price : 0;
        const productId = id || `p-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        // Barcode is only changed when the request includes it (older screens that don't send it keep the code).
        const hasBarcode = Object.prototype.hasOwnProperty.call(body, "barcode");
        const barcode = hasBarcode && body.barcode ? String(body.barcode).trim() : null;
        if (hasBarcode) {
          await ensureBarcodeColumn(env);
          if (barcode) { const o = await barcodeOwner(env, barcode, productId); if (o) return json({ error: `That barcode is already used by ${o.name}.` }, 409); }
        }
        await tursoPipeline([
          {
            type: "execute",
            stmt: {
              sql: `INSERT INTO products (id, name, category, price, stock, track_stock, variable_price) VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                      name=excluded.name,
                      category=excluded.category,
                      price=excluded.price,
                      stock=excluded.stock,
                      track_stock=excluded.track_stock,
                      variable_price=excluded.variable_price`,
              args: [
                { type: "text", value: productId },
                { type: "text", value: String(name) },
                { type: "text", value: String(category || "") },
                { type: "float", value: normalizedPrice },
                { type: "integer", value: String(Number.isFinite(stock) ? stock : 0) },
                { type: "integer", value: String(trackStock === false ? 0 : 1) },
                { type: "integer", value: String(variablePrice === true ? 1 : 0) },
              ],
            },
          },
          ...(hasBarcode ? [{ type: "execute", stmt: { sql: "UPDATE products SET barcode = ? WHERE id = ?",
            args: [barcode ? { type: "text", value: barcode } : { type: "null" }, { type: "text", value: productId }] } }] : []),
          { type: "close" },
        ]);
        return json({ ok: true, id: productId });
      }

      // ---- POST /barcodes  { codes: [{ id, barcode }] } — set or clear several at once ----
      if (url.pathname === "/barcodes" && request.method === "POST") {
        await ensureBarcodeColumn(env);
        const body = await request.json().catch(() => ({}));
        const codes = Array.isArray(body.codes) ? body.codes.filter(c => c && c.id) : [];
        if (!codes.length) return json({ error: "No codes" }, 400);
        const cur = rowsToObjects(getExecResult(await tursoPipeline([{ type: "execute", stmt: { sql: "SELECT id, name, barcode FROM products" } }, { type: "close" }]), 0));
        const changing = new Set(codes.map(c => String(c.id)));
        const taken = {};
        cur.forEach(p => { if (p.barcode && !changing.has(String(p.id))) taken[String(p.barcode).trim().toLowerCase()] = p.name; });
        for (const c of codes) {
          const b = String(c.barcode || "").trim().toLowerCase(); if (!b) continue;
          if (taken[b]) return json({ error: `Barcode ${c.barcode} is already used by ${taken[b]}. Nothing was saved.` }, 409);
          taken[b] = (cur.find(p => String(p.id) === String(c.id)) || {}).name || c.id;
        }
        await tursoPipeline([
          ...codes.map(c => ({ type: "execute", stmt: { sql: "UPDATE products SET barcode = ? WHERE id = ?",
            args: [String(c.barcode || "").trim() ? { type: "text", value: String(c.barcode).trim() } : { type: "null" }, { type: "text", value: String(c.id) }] } })),
          { type: "close" },
        ]);
        return json({ ok: true, count: codes.length });
      }

      // ---- DELETE /products?id=... ----
      if (url.pathname === "/products" && request.method === "DELETE") {
        const id = url.searchParams.get("id");
        if (!id) return json({ error: "Missing id" }, 400);
        await tursoPipeline([
          { type: "execute", stmt: { sql: "DELETE FROM products WHERE id = ?", args: [{ type: "text", value: id }] } },
          { type: "close" },
        ]);
        return json({ ok: true });
      }

      // ---- POST /sale (create) ----
      if (url.pathname === "/sale" && request.method === "POST") {
        await ensureEventsSchema(env);
        await ensureCreatorsSchema(env);
        const body = await request.json();
        const { subtotal, tax, total, items, paymentMethod, location, createdAt, eventId, creatorId, id } = body;
        if (
          typeof subtotal !== "number" ||
          typeof tax !== "number" ||
          typeof total !== "number" ||
          !Array.isArray(items)
        ) {
          return json({ error: "Missing or invalid fields" }, 400);
        }

        // Accept a client-generated id (used for the offline retry queue) so
        // a retried request after a dropped connection can't create a
        // duplicate sale — combined with INSERT OR IGNORE below, resubmitting
        // the same sale id is always safe.
        const saleId = (typeof id === "string" && id.trim() !== "")
          ? id
          : `sale-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const hasCreatedAt = typeof createdAt === "string" && createdAt.trim() !== "";
        const resolvedEventId = (typeof eventId === "string" && eventId.trim() !== "") ? eventId : "event-none";
        const resolvedCreatorId = (typeof creatorId === "string" && creatorId.trim() !== "") ? creatorId : "creator-alison";

        const saleArgs = [
          { type: "text", value: saleId },
          { type: "float", value: subtotal },
          { type: "float", value: tax },
          { type: "float", value: total },
          location ? { type: "text", value: String(location) } : { type: "null" },
          paymentMethod ? { type: "text", value: String(paymentMethod) } : { type: "null" },
          { type: "text", value: resolvedEventId },
          { type: "text", value: resolvedCreatorId },
        ];
        if (hasCreatedAt) saleArgs.push({ type: "text", value: createdAt });

        const statements = [
          {
            type: "execute",
            stmt: {
              sql: hasCreatedAt
                ? "INSERT OR IGNORE INTO sales (id, subtotal, tax, total, county, payment_method, event_id, creator_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
                : "INSERT OR IGNORE INTO sales (id, subtotal, tax, total, county, payment_method, event_id, creator_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
              args: saleArgs,
            },
          },
        ];

        for (const item of items) {
          statements.push({
            type: "execute",
            stmt: {
              sql: "INSERT OR IGNORE INTO sale_items (id, sale_id, product_id, description, unit_price, quantity, line_total) VALUES (?, ?, ?, ?, ?, ?, ?)",
              args: [
                { type: "text", value: `${saleId}-${item.key}` },
                { type: "text", value: saleId },
                item.id ? { type: "text", value: String(item.id) } : { type: "null" },
                { type: "text", value: String(item.name) },
                { type: "float", value: item.price },
                { type: "integer", value: String(item.qty) },
                { type: "float", value: item.price * item.qty },
              ],
            },
          });

          // Take the sold quantity out of inventory. changes() reports how
          // many rows the INSERT OR IGNORE just above actually inserted: 1
          // for a brand-new line, 0 if this sale was already recorded (a
          // retry after a dropped connection). So stock is only ever
          // reduced once per sale line, no matter how many times the same
          // sale is re-sent. Never goes below zero, skips untracked items,
          // and is a harmless no-op for custom lines with no product id.
          const qty = parseInt(item.qty, 10);
          if (item.id && Number.isFinite(qty) && qty > 0) {
            statements.push({
              type: "execute",
              stmt: {
                sql: "UPDATE products SET stock = MAX(0, stock - ?) WHERE id = ? AND track_stock = 1 AND changes() > 0",
                args: [
                  { type: "integer", value: String(qty) },
                  { type: "text", value: String(item.id) },
                ],
              },
            });
          }
        }

        statements.push({ type: "close" });

        await tursoPipeline(statements);
        return json({ ok: true, saleId });
      }

      // ---- GET /sales?from=&to=&eventId=&creatorId=&product= (history) ----
      if (url.pathname === "/sales" && request.method === "GET") {
        await ensureEventsSchema(env);
        await ensureCreatorsSchema(env);
        const fromUtc = url.searchParams.get("fromUtc");
        const toUtc = url.searchParams.get("toUtc");
        const eventId = url.searchParams.get("eventId");
        const creatorId = url.searchParams.get("creatorId");
        const product = url.searchParams.get("product");
        let sql = "SELECT id, subtotal, tax, total, county, payment_method, created_at, event_id, creator_id FROM sales";
        const args = [];
        const conditions = [];
        if (fromUtc) { conditions.push("created_at >= ?"); args.push({ type: "text", value: fromUtc }); }
        if (toUtc) { conditions.push("created_at <= ?"); args.push({ type: "text", value: toUtc }); }
        if (eventId) { conditions.push("event_id = ?"); args.push({ type: "text", value: eventId }); }
        if (creatorId) { conditions.push("creator_id = ?"); args.push({ type: "text", value: creatorId }); }
        if (product) {
          conditions.push("id IN (SELECT sale_id FROM sale_items WHERE description LIKE ?)");
          args.push({ type: "text", value: `%${product}%` });
        }
        if (conditions.length) sql += " WHERE " + conditions.join(" AND ");
        sql += " ORDER BY created_at DESC";

        const result = await tursoPipeline([
          { type: "execute", stmt: { sql, args } },
          { type: "execute", stmt: { sql: "SELECT id, sale_id, description, unit_price, quantity, line_total FROM sale_items" } },
          { type: "close" },
        ]);

        const saleRows = rowsToObjects(getExecResult(result, 0));
        const itemRows = rowsToObjects(getExecResult(result, 1));

        const itemsBySale = {};
        for (const it of itemRows) {
          if (!itemsBySale[it.sale_id]) itemsBySale[it.sale_id] = [];
          itemsBySale[it.sale_id].push({
            description: it.description,
            unitPrice: parseFloat(it.unit_price),
            quantity: parseInt(it.quantity, 10),
            lineTotal: parseFloat(it.line_total),
          });
        }

        const sales = saleRows.map(s => ({
          id: s.id,
          subtotal: parseFloat(s.subtotal),
          tax: parseFloat(s.tax),
          total: parseFloat(s.total),
          location: s.county,
          paymentMethod: s.payment_method,
          createdAt: s.created_at,
          eventId: s.event_id || "event-none",
          creatorId: s.creator_id || "creator-alison",
          items: itemsBySale[s.id] || [],
        }));

        return json({ sales });
      }

      // ---- PATCH /sales (edit) ----
      if (url.pathname === "/sales" && request.method === "PATCH") {
        await ensureEventsSchema(env);
        await ensureCreatorsSchema(env);
        const body = await request.json();
        const { id, subtotal, tax, total, paymentMethod, location, createdAt, eventId, creatorId } = body;
        if (!id) return json({ error: "Missing id" }, 400);
        const hasCreatedAt = typeof createdAt === "string" && createdAt.trim() !== "";
        const hasEventId = typeof eventId === "string" && eventId.trim() !== "";
        const hasCreatorId = typeof creatorId === "string" && creatorId.trim() !== "";
        const updateArgs = [
          { type: "float", value: subtotal },
          { type: "float", value: tax },
          { type: "float", value: total },
          paymentMethod ? { type: "text", value: String(paymentMethod) } : { type: "null" },
          location ? { type: "text", value: String(location) } : { type: "null" },
        ];
        if (hasCreatedAt) updateArgs.push({ type: "text", value: createdAt });
        if (hasEventId) updateArgs.push({ type: "text", value: eventId });
        if (hasCreatorId) updateArgs.push({ type: "text", value: creatorId });
        updateArgs.push({ type: "text", value: id });
        const setClauses = ["subtotal = ?", "tax = ?", "total = ?", "payment_method = ?", "county = ?"];
        if (hasCreatedAt) setClauses.push("created_at = ?");
        if (hasEventId) setClauses.push("event_id = ?");
        if (hasCreatorId) setClauses.push("creator_id = ?");
        await tursoPipeline([
          {
            type: "execute",
            stmt: {
              sql: `UPDATE sales SET ${setClauses.join(", ")} WHERE id = ?`,
              args: updateArgs,
            },
          },
          { type: "close" },
        ]);
        return json({ ok: true });
      }

      // ---- DELETE /sales?id=... ----
      if (url.pathname === "/sales" && request.method === "DELETE") {
        const id = url.searchParams.get("id");
        if (!id) return json({ error: "Missing id" }, 400);
        await tursoPipeline([
          { type: "execute", stmt: { sql: "DELETE FROM sale_items WHERE sale_id = ?", args: [{ type: "text", value: id }] } },
          { type: "execute", stmt: { sql: "DELETE FROM sales WHERE id = ?", args: [{ type: "text", value: id }] } },
          { type: "close" },
        ]);
        return json({ ok: true });
      }

      // ---- GET /rates-status ----
      if (url.pathname === "/rates-status" && request.method === "GET") {
        const result = await tursoPipeline([
          { type: "execute", stmt: { sql: "SELECT key, value FROM app_settings WHERE key IN ('last_checked_at','stale','stale_since')" } },
          { type: "close" },
        ]);
        const rows = rowsToObjects(getExecResult(result, 0));
        const settings = {};
        rows.forEach(r => { settings[r.key] = r.value; });
        return json({
          lastCheckedAt: settings.last_checked_at || null,
          possiblyStale: settings.stale === "1",
          staleSince: settings.stale_since || null,
        });
      }

      // ---- POST /admin/check-rates-now (manual trigger, same logic as the nightly cron) ----
      if (url.pathname === "/admin/check-rates-now" && request.method === "POST") {
        const result = await checkRatesNotice(env);
        return json(result);
      }

      // ---- POST /admin/clear-rates-flag ----
      if (url.pathname === "/admin/clear-rates-flag" && request.method === "POST") {
        await tursoPipeline([
          { type: "execute", stmt: { sql: "INSERT INTO app_settings (key, value) VALUES ('stale', '0') ON CONFLICT(key) DO UPDATE SET value=excluded.value" } },
          { type: "close" },
        ]);
        return json({ ok: true });
      }

      // ---- POST /admin/migrate-variable-price (adds column if missing) ----
      if (url.pathname === "/admin/migrate-variable-price" && request.method === "POST") {
        try {
          await tursoPipeline([
            { type: "execute", stmt: { sql: "ALTER TABLE products ADD COLUMN variable_price INTEGER NOT NULL DEFAULT 0" } },
            { type: "close" },
          ]);
          return json({ ok: true, added: true });
        } catch (err) {
          return json({ ok: true, added: false, note: String(err && err.message ? err.message : err) });
        }
      }

      // ---- POST /admin/init-schema (idempotent, one-time table setup) ----
      if (url.pathname === "/admin/init-schema" && request.method === "POST") {
        await tursoPipeline([
          { type: "execute", stmt: { sql: `CREATE TABLE IF NOT EXISTS products (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            category TEXT NOT NULL,
            price REAL NOT NULL,
            stock INTEGER NOT NULL DEFAULT 0,
            track_stock INTEGER NOT NULL DEFAULT 1,
            variable_price INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
          )` } },
          { type: "execute", stmt: { sql: `CREATE TABLE IF NOT EXISTS custom_orders (
            id TEXT PRIMARY KEY,
            description TEXT NOT NULL,
            hours REAL,
            hourly_rate REAL,
            calculated_price REAL,
            final_price REAL NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
          )` } },
          { type: "execute", stmt: { sql: `CREATE TABLE IF NOT EXISTS sales (
            id TEXT PRIMARY KEY,
            subtotal REAL NOT NULL,
            tax REAL NOT NULL,
            total REAL NOT NULL,
            county TEXT,
            payment_method TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
          )` } },
          { type: "execute", stmt: { sql: `CREATE TABLE IF NOT EXISTS sale_items (
            id TEXT PRIMARY KEY,
            sale_id TEXT NOT NULL REFERENCES sales(id),
            product_id TEXT,
            description TEXT NOT NULL,
            unit_price REAL NOT NULL,
            quantity INTEGER NOT NULL,
            line_total REAL NOT NULL
          )` } },
          { type: "close" },
        ]);
        return json({ ok: true, message: "Schema initialized" });
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: "Turso error", detail: String(err && err.message ? err.message : err) }, 502);
    }
  },
};
