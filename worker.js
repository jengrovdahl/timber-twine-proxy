export default {
  async fetch(request, env) {
    const allowedOrigin = "https://jengrovdahl.github.io";
    const corsHeaders = {
      "Access-Control-Allow-Origin": allowedOrigin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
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

    async function tursoPipeline(statements) {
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

    const url = new URL(request.url);

    try {
      // ---- GET /products ----
      if (url.pathname === "/products" && request.method === "GET") {
        const result = await tursoPipeline([
          {
            type: "execute",
            stmt: { sql: "SELECT id, name, category, price, stock, track_stock FROM products ORDER BY name" },
          },
          { type: "close" },
        ]);
        const execRes = result.results[0];
        if (execRes.type === "error") throw new Error(JSON.stringify(execRes.error));
        const rows = rowsToObjects(execRes.response.result);
        const products = rows.map(r => ({
          id: r.id,
          name: r.name,
          category: r.category,
          price: parseFloat(r.price),
          stock: parseInt(r.stock, 10),
          trackStock: String(r.track_stock) === "1",
        }));
        return json({ products });
      }

      // ---- POST /products (create or update) ----
      if (url.pathname === "/products" && request.method === "POST") {
        const body = await request.json();
        const { id, name, category, price, stock, trackStock } = body;
        if (!name || typeof price !== "number" || isNaN(price)) {
          return json({ error: "Missing name or price" }, 400);
        }
        const productId = id || `p-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        await tursoPipeline([
          {
            type: "execute",
            stmt: {
              sql: `INSERT INTO products (id, name, category, price, stock, track_stock) VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                      name=excluded.name,
                      category=excluded.category,
                      price=excluded.price,
                      stock=excluded.stock,
                      track_stock=excluded.track_stock`,
              args: [
                { type: "text", value: productId },
                { type: "text", value: String(name) },
                { type: "text", value: String(category || "") },
                { type: "float", value: price },
                { type: "integer", value: String(Number.isFinite(stock) ? stock : 0) },
                { type: "integer", value: String(trackStock === false ? 0 : 1) },
              ],
            },
          },
          { type: "close" },
        ]);
        return json({ ok: true, id: productId });
      }

      // ---- POST /sale ----
      if (url.pathname === "/sale" && request.method === "POST") {
        const body = await request.json();
        const { subtotal, tax, total, items, paymentMethod, location } = body;
        if (
          typeof subtotal !== "number" ||
          typeof tax !== "number" ||
          typeof total !== "number" ||
          !Array.isArray(items)
        ) {
          return json({ error: "Missing or invalid fields" }, 400);
        }

        const saleId = `sale-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

        const statements = [
          {
            type: "execute",
            stmt: {
              sql: "INSERT INTO sales (id, subtotal, tax, total, county, payment_method) VALUES (?, ?, ?, ?, ?, ?)",
              args: [
                { type: "text", value: saleId },
                { type: "float", value: subtotal },
                { type: "float", value: tax },
                { type: "float", value: total },
                location ? { type: "text", value: String(location) } : { type: "null" },
                paymentMethod ? { type: "text", value: String(paymentMethod) } : { type: "null" },
              ],
            },
          },
        ];

        for (const item of items) {
          statements.push({
            type: "execute",
            stmt: {
              sql: "INSERT INTO sale_items (id, sale_id, product_id, description, unit_price, quantity, line_total) VALUES (?, ?, ?, ?, ?, ?, ?)",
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
        }

        statements.push({ type: "close" });

        await tursoPipeline(statements);
        return json({ ok: true, saleId });
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: "Turso error", detail: String(err && err.message ? err.message : err) }, 502);
    }
  },
};
