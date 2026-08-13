export default {
  async fetch(request, env) {
    const allowedOrigin = "https://jengrovdahl.github.io";
    const corsHeaders = {
      "Access-Control-Allow-Origin": allowedOrigin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return new Response(JSON.stringify({ error: "Invalid JSON" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { subtotal, tax, total, items, paymentMethod, location } = body;
    if (
      typeof subtotal !== "number" ||
      typeof tax !== "number" ||
      typeof total !== "number" ||
      !Array.isArray(items)
    ) {
      return new Response(JSON.stringify({ error: "Missing or invalid fields" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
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

    const tursoRes = await fetch(`${env.TURSO_URL}/v2/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.TURSO_AUTH_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ requests: statements }),
    });

    if (!tursoRes.ok) {
      const errText = await tursoRes.text();
      return new Response(JSON.stringify({ error: "Turso error", detail: errText }), {
        status: 502,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ ok: true, saleId }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  },
};
