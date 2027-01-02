/**
 * Streets Of Punjab — Admin API Worker (ready to deploy, not yet live)
 * --------------------------------------------------------------------
 * Secure admin backend for https://streetsofpunjabofficial.github.io/admin/
 *
 * Required KV binding : ORDERS (existing binding -> sop-orders namespace)
 * Required secrets    : ADMIN_USERNAME, ADMIN_PASSWORD_HASH, SESSION_SECRET
 *   ADMIN_PASSWORD_HASH format: pbkdf2$<iterations>$<saltBase64>$<hashBase64>
 *
 * Generate a password hash locally (Node.js) — never commit the password:
 *   const c = require("crypto");
 *   const salt = c.randomBytes(16);
 *   const hash = c.pbkdf2Sync("YOUR_STRONG_PASSWORD", salt, 210000, 32, "sha256");
 *   console.log(`pbkdf2$210000$${salt.toString("base64")}$${hash.toString("base64")}`);
 * Then set secrets with:  wrangler secret put ADMIN_PASSWORD_HASH   (etc.)
 *
 * IMPORTANT: This admin code is meant to be MERGED into the existing
 * sop-order-relay worker (live on workers.dev, KV binding ORDERS ->
 * sop-orders), preserving its current /order, /auth and /status behavior
 * and all existing KV data. Do NOT deploy it as a separate replacement
 * worker, and back up the existing code/data before merging.
 */

const ALLOWED_ORIGIN = "https://streetsofpunjabofficial.github.io";
const TOKEN_TTL_SECONDS = 8 * 60 * 60; // 8 hours
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_SECONDS = 15 * 60;
const DEFAULT_SETTINGS = {
  store_open: true,
  ordering_paused: true,   // keep paused until Razorpay payment is live
  prepaid_only: true,      // order received only after payment succeeds
  default_prep_minutes: 20,
  kot_auto_print: false,
  printer_width: 80,
  razorpay_status: "coming_soon",
};
const ORDER_STATUSES = [
  "pending", "accepted", "preparing", "ready",
  "rider_booked", "out_for_delivery", "delivered",
  "completed", "rejected", "cancelled",
];

/* ---------------- helpers ---------------- */
function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": origin === ALLOWED_ORIGIN ? origin : ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
function json(request, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...corsHeaders(request),
    },
  });
}
const enc = new TextEncoder();
function b64url(bytes) {
  let s = "";
  new Uint8Array(bytes).forEach(b => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(str) {
  const s = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const bin = atob(s + pad);
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
function timingSafeEqual(a, b) {
  const x = typeof a === "string" ? enc.encode(a) : new Uint8Array(a);
  const y = typeof b === "string" ? enc.encode(b) : new Uint8Array(b);
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}
async function kvGet(env, key, fallback) {
  const v = await env.ORDERS.get(key, "json");
  return v === null || v === undefined ? fallback : v;
}
async function getSettings(env) {
  return { ...DEFAULT_SETTINGS, ...(await kvGet(env, "settings", {})) };
}
async function getOrders(env) { return kvGet(env, "orders", []); }
async function saveOrders(env, orders) {
  await env.ORDERS.put("orders", JSON.stringify(orders.slice(0, 1000)));
}

/* ---------------- auth ---------------- */
async function verifyPassword(password, stored) {
  try {
    const [scheme, iterStr, saltB64, hashB64] = String(stored || "").split("$");
    if (scheme !== "pbkdf2") return false;
    const iterations = parseInt(iterStr, 10);
    if (!iterations || iterations < 50000) return false;
    const salt = Uint8Array.from(atob(saltB64), c => c.charCodeAt(0));
    const expected = Uint8Array.from(atob(hashB64), c => c.charCodeAt(0));
    const key = await crypto.subtle.importKey(
      "raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, expected.length * 8);
    return timingSafeEqual(new Uint8Array(bits), expected);
  } catch { return false; }
}
async function hmacKey(env) {
  return crypto.subtle.importKey(
    "raw", enc.encode(env.SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function signToken(env, username) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { sub: username, iat: now, exp: now + TOKEN_TTL_SECONDS };
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(body));
  return body + "." + b64url(sig);
}
async function verifyToken(env, token) {
  try {
    const [body, sig] = String(token || "").split(".");
    if (!body || !sig) return null;
    const ok = await crypto.subtle.verify(
      "HMAC", await hmacKey(env), b64urlDecode(sig), enc.encode(body));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
    if (!payload.exp || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}
async function requireAdmin(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  return verifyToken(env, token);
}
async function handleLogin(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const rlKey = "login_attempts:" + ip;
  const attempts = Number(await env.ORDERS.get(rlKey)) || 0;
  if (attempts >= LOGIN_MAX_ATTEMPTS)
    return json(request, { ok: false, error: "Too many login attempts. Please wait 15 minutes." }, 429);

  const body = await request.json().catch(() => ({}));
  const username = String(body.username || "");
  const password = String(body.password || "");
  const userOk = timingSafeEqual(username, env.ADMIN_USERNAME || "");
  const passOk = await verifyPassword(password, env.ADMIN_PASSWORD_HASH);
  if (!userOk || !passOk) {
    await env.ORDERS.put(rlKey, String(attempts + 1),
      { expirationTtl: LOGIN_WINDOW_SECONDS });
    return json(request, { ok: false, error: "Incorrect username or password." }, 401);
  }
  await env.ORDERS.delete(rlKey);
  const token = await signToken(env, username);
  return json(request, { ok: true, token, expires_in: TOKEN_TTL_SECONDS });
}

/* ---------------- routes ---------------- */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method;

    if (method === "OPTIONS")
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    if (!env.ORDERS)
      return json(request, { ok: false, error: "Server storage is not configured." }, 500);

    /* ---- public: order status (compatible with existing /status shape) ---- */
    if (path === "/status" && method === "GET") {
      const id = url.searchParams.get("id") || "";
      const order = (await getOrders(env)).find(o => o.order_id === id);
      if (!order) return json(request, { ok: false, error: "Order not found." }, 404);
      return json(request, {
        ok: true, order_id: order.order_id, status: order.status,
        items: order.items, grand_total: order.grand_total, rider: order.rider || "",
      });
    }

    /* ---- public: create order (blocked while paused / unpaid) ---- */
    if (path === "/order" && method === "POST") {
      const settings = await getSettings(env);
      if (!settings.store_open || settings.ordering_paused)
        return json(request, { ok: false, error: "Online ordering is paused. Payment setup is coming soon." }, 403);
      const body = await request.json().catch(() => ({}));
      if (settings.prepaid_only && body.payment_status !== "paid")
        return json(request, { ok: false, error: "Payment is required before the order is received." }, 402);
      if (!body.customer_name || !body.customer_mobile || !body.items)
        return json(request, { ok: false, error: "Missing order details." }, 400);
      const orders = await getOrders(env);
      const order = {
        order_id: body.order_id || "SOP-" + Date.now(),
        status: "pending",
        type: body.type || "Delivery",
        items: body.items,
        subtotal: Number(body.subtotal || 0),
        tax: Number(body.tax || 0),
        delivery_charge: Number(body.delivery_charge || 0),
        grand_total: Number(body.grand_total || 0),
        payment_status: body.payment_status || "unpaid",
        payment_method: body.payment_method || "UPI (Razorpay)",
        customer_name: String(body.customer_name),
        customer_mobile: String(body.customer_mobile),
        house_flat_landmark: body.house_flat_landmark || "",
        detected_address: body.detected_address || "",
        maps_pin: body.maps_pin || "",
        note: body.note || "",
        created_at: new Date().toISOString(),
      };
      orders.unshift(order);
      await saveOrders(env, orders);
      return json(request, { ok: true, order_id: order.order_id, status: order.status }, 201);
    }

    /* ---- admin login ---- */
    if (path === "/admin/login" && method === "POST") {
      if (!env.ADMIN_USERNAME || !env.ADMIN_PASSWORD_HASH || !env.SESSION_SECRET)
        return json(request, { ok: false, error: "Admin login is not configured yet." }, 503);
      return handleLogin(request, env);
    }

    /* ---- everything below requires a valid admin token ---- */
    if (path.startsWith("/admin/")) {
      const admin = await requireAdmin(request, env);
      if (!admin) return json(request, { ok: false, error: "Session expired. Please sign in again." }, 401);

      if (path === "/admin/orders" && method === "GET")
        return json(request, { ok: true, orders: await getOrders(env) });

      const statusMatch = path.match(/^\/admin\/orders\/([^/]+)\/status$/);
      if (statusMatch && (method === "POST" || method === "PATCH")) {
        const id = decodeURIComponent(statusMatch[1]);
        const body = await request.json().catch(() => ({}));
        if (!ORDER_STATUSES.includes(body.status))
          return json(request, { ok: false, error: "Invalid order status." }, 400);
        const orders = await getOrders(env);
        const order = orders.find(o => o.order_id === id);
        if (!order) return json(request, { ok: false, error: "Order not found." }, 404);
        order.status = body.status;
        if (body.prep_minutes) order.prep_minutes = Number(body.prep_minutes);
        if (body.rider) order.rider = String(body.rider);
        order.updated_at = new Date().toISOString();
        await saveOrders(env, orders);
        return json(request, { ok: true, order });
      }

      if (path === "/admin/menu" && method === "GET")
        return json(request, { ok: true, menu: await kvGet(env, "menu", []) });
      if (path === "/admin/menu" && method === "PUT") {
        const body = await request.json().catch(() => ({}));
        if (!Array.isArray(body.menu))
          return json(request, { ok: false, error: "Menu must be a list." }, 400);
        const menu = body.menu.map(m => ({
          id: String(m.id || ""), name: String(m.name || ""),
          cat: String(m.cat || m.category || "Menu"),
          price: Math.max(0, Number(m.price || 0)),
          available: m.available !== false,
        })).filter(m => m.name);
        await env.ORDERS.put("menu", JSON.stringify(menu));
        return json(request, { ok: true, menu });
      }

      if (path === "/admin/settings" && method === "GET")
        return json(request, { ok: true, settings: await getSettings(env) });
      if (path === "/admin/settings" && method === "PUT") {
        const body = await request.json().catch(() => ({}));
        const incoming = body.settings || body;
        const settings = {
          ...await getSettings(env),
          store_open: incoming.store_open !== false,
          ordering_paused: incoming.ordering_paused !== false,
          prepaid_only: incoming.prepaid_only !== false,
          default_prep_minutes: Math.min(90, Math.max(5, Number(incoming.default_prep_minutes || 20))),
          kot_auto_print: !!incoming.kot_auto_print,
          printer_width: Number(incoming.printer_width) === 58 ? 58 : 80,
          razorpay_status: "coming_soon",
        };
        await env.ORDERS.put("settings", JSON.stringify(settings));
        return json(request, { ok: true, settings });
      }

      return json(request, { ok: false, error: "Not found." }, 404);
    }

    return json(request, { ok: false, error: "Not found." }, 404);
  },
};
