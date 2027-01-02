/* Streets Of Punjab — merged order relay + admin worker (v3)
 *
 * This is the existing sop-order-relay Worker (v2 backup:
 * backup-worker-v2.js) with the secure admin API merged in. All existing
 * customer routes keep their exact behavior:
 *   GET  /            health
 *   POST /order       create order (now blocked while ordering is paused
 *                     or prepaid-only — see admin settings)
 *   GET  /status      customer live status
 *   GET  /decide      accept/reject link from the order alert
 *   POST /status      status update with READ_KEY
 *   POST /auth        customer mobile + 4-digit PIN account
 *   GET  /orders      order list with READ_KEY
 * New admin routes (Bearer token from POST /admin/login):
 *   POST /admin/login, GET /admin/orders,
 *   POST /admin/orders/:id/status, GET/PUT /admin/menu,
 *   GET/PUT /admin/settings
 *
 * Required secret (set in Cloudflare dashboard, never in code/GitHub):
 *   ADMIN_PASSWORD        the admin password Kumar chooses himself
 *                         (or ADMIN_PASSWORD_HASH instead, format
 *                          pbkdf2$iterations$saltBase64$hashBase64)
 * Optional secrets:
 *   ADMIN_USERNAME        defaults to "streetsofpunjab" when unset
 *   SESSION_SECRET        signs admin sessions; falls back to READ_KEY
 * Existing setup is preserved: READ_KEY secret and the ORDERS KV binding
 * (namespace sop-orders). Rollback = paste the v2 backup code back and
 * deploy. Ordering defaults to paused + prepaid-only: no COD, and an
 * order is received only after payment succeeds (Razorpay, coming soon).
 */
const CORS = {
  "Access-Control-Allow-Origin": "https://streetsofpunjabofficial.github.io",
  "Access-Control-Allow-Methods": "POST, GET, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...CORS } });
}
function html(body, status = 200) {
  return new Response("<!doctype html><html><head><meta name=viewport content='width=device-width,initial-scale=1'><title>Streets of Punjab Order</title><style>body{font-family:system-ui,sans-serif;background:#0a1f14;color:#fff8e7;display:grid;place-items:center;min-height:100vh;margin:0;padding:20px;box-sizing:border-box}.card{background:#160408;border:2px solid #d4a017;border-radius:18px;padding:28px;max-width:420px;text-align:center}h1{font-size:24px}a{color:#f2c94c}</style></head><body><div class=card>" + body + "</div></body></html>",
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}
async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function mobileOf(v) { return String(v || "").replace(/\D/g, "").slice(-10); }
async function findOrder(env, orderId) {
  const list = await env.ORDERS.list({ prefix: "order:" });
  for (const k of list.keys) {
    if (k.name.endsWith(":" + orderId)) {
      const v = await env.ORDERS.get(k.name);
      if (v) return { key: k.name, record: JSON.parse(v) };
    }
  }
  return null;
}
const STATUSES = ["pending", "accepted", "preparing", "ready", "rider_booked", "out_for_delivery", "delivered", "rejected", "cancelled"];

/* ---------------- Admin: settings, menu, auth helpers ---------------- */
const DEFAULT_SETTINGS = {
  store_open: true,
  ordering_paused: true,
  prepaid_only: true,
  default_prep_minutes: 20,
  kot_auto_print: false,
  printer_width: 80,
  razorpay_status: "coming_soon",
};
function cleanSettings(input, base) {
  const out = { ...base };
  if (!input || typeof input !== "object") return out;
  for (const k of ["store_open", "ordering_paused", "prepaid_only", "kot_auto_print"])
    if (typeof input[k] === "boolean") out[k] = input[k];
  const prep = Number(input.default_prep_minutes);
  if (Number.isFinite(prep) && prep >= 1 && prep <= 240) out.default_prep_minutes = Math.round(prep);
  if (Number(input.printer_width) === 58 || Number(input.printer_width) === 80)
    out.printer_width = Number(input.printer_width);
  if (typeof input.razorpay_status === "string" && input.razorpay_status.length <= 40)
    out.razorpay_status = input.razorpay_status;
  return out;
}
async function getSettings(env) {
  try {
    const raw = await env.ORDERS.get("admin:settings");
    if (raw) return cleanSettings(JSON.parse(raw), DEFAULT_SETTINGS);
  } catch (e) { /* fall through to defaults */ }
  return { ...DEFAULT_SETTINGS };
}
const DEFAULT_MENU = [
  {"cat": "Soup", "name": "Sweet Corn Soup", "price": 130, "available": true},
  {"cat": "Soup", "name": "Manchow Soup", "price": 135, "available": true},
  {"cat": "Soup", "name": "Hot & Sour Soup", "price": 135, "available": true},
  {"cat": "Soup", "name": "Lemon Coriander Soup", "price": 135, "available": true},
  {"cat": "Starters", "name": "French Fries", "price": 130, "available": true},
  {"cat": "Starters", "name": "Peri Peri French Fries", "price": 145, "available": true},
  {"cat": "Starters", "name": "Crispy Corn", "price": 220, "available": true},
  {"cat": "Starters", "name": "Aloo 65", "price": 220, "available": true},
  {"cat": "Starters", "name": "Manchurian (Dry / Gravy)", "price": 230, "available": true},
  {"cat": "Starters", "name": "Vegetable Crispsies", "price": 235, "available": true},
  {"cat": "Starters", "name": "Chilli Potato (Dry / Gravy)", "price": 250, "available": true},
  {"cat": "Starters", "name": "Cheese Corn Nuggets", "price": 250, "available": true},
  {"cat": "Starters", "name": "Honey Chilly Potatoes", "price": 260, "available": true},
  {"cat": "Starters", "name": "Spring Vegetable Rolls", "price": 270, "available": true},
  {"cat": "Starters", "name": "Paneer 65", "price": 270, "available": true},
  {"cat": "Starters", "name": "Chilli Paneer (Dry / Gravy)", "price": 270, "available": true},
  {"cat": "Starters", "name": "Chilli Baby Corn (Dry / Gravy)", "price": 280, "available": true},
  {"cat": "Starters", "name": "Chilli Chaap", "price": 300, "available": true},
  {"cat": "Starters", "name": "Chilli Mushroom (Dry / Gravy)", "price": 300, "available": true},
  {"cat": "Desi Tandoori Starters", "name": "Tandoori Soya Chaap", "price": 220, "available": true},
  {"cat": "Desi Tandoori Starters", "name": "Achari Soya Chaap", "price": 220, "available": true},
  {"cat": "Desi Tandoori Starters", "name": "Haryali Soya Chaap", "price": 240, "available": true},
  {"cat": "Desi Tandoori Starters", "name": "Malai Soya Chaap", "price": 240, "available": true},
  {"cat": "Desi Tandoori Starters", "name": "Paneer Tikka", "price": 290, "available": true},
  {"cat": "Desi Tandoori Starters", "name": "Paneer Malai Tikka", "price": 290, "available": true},
  {"cat": "Desi Tandoori Starters", "name": "Paneer Achari Tikka", "price": 290, "available": true},
  {"cat": "Desi Tandoori Starters", "name": "Paneer Haryali Tikka", "price": 290, "available": true},
  {"cat": "Desi Tandoori Starters", "name": "Mushroom Tikka", "price": 300, "available": true},
  {"cat": "Desi Tandoori Starters", "name": "Mushroom Malai Tikka", "price": 300, "available": true},
  {"cat": "Desi Tandoori Starters", "name": "Seekh Kabab", "price": 200, "available": true},
  {"cat": "Desi Tandoori Starters", "name": "50/50 Starter (Tandoori Paneer / Tandoori Mushroom)", "price": 300, "available": true},
  {"cat": "Main Course", "name": "Dal Tadka", "price": 180, "available": true},
  {"cat": "Main Course", "name": "Dal Fry", "price": 180, "available": true},
  {"cat": "Main Course", "name": "Dal Makhani", "price": 230, "available": true},
  {"cat": "Main Course", "name": "Chana Masala", "price": 200, "available": true},
  {"cat": "Main Course", "name": "Mushroom Masala", "price": 270, "available": true},
  {"cat": "Main Course", "name": "Mushroom Do Pyazza", "price": 270, "available": true},
  {"cat": "Main Course", "name": "Mix Vegetable", "price": 240, "available": true},
  {"cat": "Main Course", "name": "Paneer Bhurji", "price": 290, "available": true},
  {"cat": "Main Course", "name": "Paneer Butter Masala", "price": 280, "available": true},
  {"cat": "Main Course", "name": "Paneer Do Pyaz", "price": 280, "available": true},
  {"cat": "Main Course", "name": "Paneer Tikka Masala", "price": 280, "available": true},
  {"cat": "Main Course", "name": "Mutter Paneer", "price": 280, "available": true},
  {"cat": "Main Course", "name": "Aloo Jeera", "price": 240, "available": true},
  {"cat": "Main Course", "name": "Aloo Mutter", "price": 260, "available": true},
  {"cat": "Main Course", "name": "Aloo Gobhi Masala", "price": 260, "available": true},
  {"cat": "Main Course", "name": "Aloo Palak Masala", "price": 260, "available": true},
  {"cat": "Breads & Parathas", "name": "Aloo Paratha (Curd & Carrot Pickle Included)", "price": 100, "available": true},
  {"cat": "Breads & Parathas", "name": "Gobi Paratha (Curd & Carrot Pickle Included)", "price": 120, "available": true},
  {"cat": "Breads & Parathas", "name": "Pyaaz Paratha (Curd & Carrot Pickle Included)", "price": 120, "available": true},
  {"cat": "Breads & Parathas", "name": "Mixed Paratha (Curd & Carrot Pickle Included)", "price": 120, "available": true},
  {"cat": "Breads & Parathas", "name": "Paneer Paratha (Curd & Carrot Pickle Included)", "price": 150, "available": true},
  {"cat": "Breads & Parathas", "name": "Lachha Paratha", "price": 90, "available": true},
  {"cat": "Breads & Parathas", "name": "Pudina Lachha Paratha", "price": 90, "available": true},
  {"cat": "Breads & Parathas", "name": "Chole Bhature", "price": 150, "available": true},
  {"cat": "Breads & Parathas", "name": "Amritsari Kulcha", "price": 200, "available": true},
  {"cat": "Breads & Parathas", "name": "Tandoori Roti", "price": 40, "available": true},
  {"cat": "Breads & Parathas", "name": "Tandoori Ghee Roti", "price": 50, "available": true},
  {"cat": "Breads & Parathas", "name": "Tandoori Butter Roti", "price": 50, "available": true},
  {"cat": "Breads & Parathas", "name": "Butter Naan", "price": 70, "available": true},
  {"cat": "Breads & Parathas", "name": "Garlic Butter Naan", "price": 90, "available": true},
  {"cat": "Breads & Parathas", "name": "Cheese Garlic Naan", "price": 150, "available": true},
  {"cat": "Breads & Parathas", "name": "Cheese Naan", "price": 150, "available": true},
  {"cat": "Rice & Noodles", "name": "Hakka Noodles", "price": 240, "available": true},
  {"cat": "Rice & Noodles", "name": "Schezwan Fried Rice", "price": 260, "available": true},
  {"cat": "Rice & Noodles", "name": "Schezwan Noodles", "price": 260, "available": true},
  {"cat": "Rice & Noodles", "name": "Mixed Fried Rice", "price": 260, "available": true},
  {"cat": "Rice & Noodles", "name": "Manchurian Noodles", "price": 260, "available": true},
  {"cat": "Rice & Noodles", "name": "Manchurian Fried Rice", "price": 260, "available": true},
  {"cat": "Rice & Noodles", "name": "Noodles Rice Mix", "price": 280, "available": true},
  {"cat": "Rice & Noodles", "name": "Burnt Garlic Fried Rice", "price": 280, "available": true},
  {"cat": "Rice & Noodles", "name": "Paneer Fried Rice", "price": 280, "available": true},
  {"cat": "Rice & Noodles", "name": "Paneer Noodles", "price": 280, "available": true},
  {"cat": "Rice & Noodles", "name": "Burnt Garlic Noodles", "price": 280, "available": true},
  {"cat": "Beverages", "name": "Punjabi Style Lassi (250ml)", "price": 70, "available": true},
  {"cat": "Beverages", "name": "Patiala Style Lassi (500ml)", "price": 140, "available": true},
  {"cat": "Beverages", "name": "Buttermilk (250ml)", "price": 50, "available": true},
  {"cat": "Beverages", "name": "Fresh Lime Soda (Sweet / Salted)", "price": 50, "available": true},
  {"cat": "Beverages", "name": "Masala Soda", "price": 50, "available": true},
  {"cat": "Beverages", "name": "Masala Thumbs Up", "price": 50, "available": true},
  {"cat": "Desserts", "name": "Kheer Kazaana", "price": 110, "available": true},
  {"cat": "Desserts", "name": "Carrot Halwa (Seasonal)", "price": 160, "available": true},
  {"cat": "Desserts", "name": "Fruit Cream", "price": 90, "available": true},
  {"cat": "Extras", "name": "Salad", "price": 50, "available": true},
  {"cat": "Extras", "name": "Roasted Papad", "price": 25, "available": true},
  {"cat": "Extras", "name": "Fry Papad", "price": 25, "available": true},
  {"cat": "Extras", "name": "Masala Papad", "price": 50, "available": true},
  {"cat": "Extras", "name": "Curd", "price": 20, "available": true},
  {"cat": "Extras", "name": "Raita", "price": 40, "available": true},
  {"name": "Green Chutney", "price": 30, "cat": "Extras", "available": true},
  {"cat": "Breads & Parathas", "name": "Chole Kulche", "price": 200, "available": true}
];
function cleanMenuItem(it) {
  if (!it || typeof it !== "object") return null;
  const name = String(it.name || "").trim().slice(0, 120);
  const price = Number(it.price);
  if (!name || !Number.isFinite(price) || price < 0 || price > 100000) return null;
  const item = {
    cat: String(it.cat || it.category || "Menu").trim().slice(0, 60) || "Menu",
    name,
    price: Math.round(price * 100) / 100,
    available: it.available !== false,
  };
  if (typeof it.id === "string" || typeof it.id === "number") item.id = it.id;
  return item;
}
async function getMenu(env) {
  try {
    const raw = await env.ORDERS.get("admin:menu");
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length) {
        const cleaned = parsed.map(cleanMenuItem).filter(Boolean);
        if (cleaned.length) return cleaned;
      }
    }
  } catch (e) { /* fall through to default menu */ }
  return DEFAULT_MENU;
}
function b64urlEncode(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(text) {
  const b64 = String(text).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
function b64Decode(text) {
  const bin = atob(String(text));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
async function hmacSha256(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return new Uint8Array(sig);
}
function sessionSecret(env) {
  return env.SESSION_SECRET || env.READ_KEY || "";
}
async function issueAdminToken(env, username) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { sub: username, iat: now, exp: now + 8 * 3600 };
  const payloadB64 = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await hmacSha256(sessionSecret(env), payloadB64);
  return payloadB64 + "." + b64urlEncode(sig);
}
async function verifyAdminToken(env, token) {
  const secret = sessionSecret(env);
  if (!secret || !token) return null;
  const parts = String(token).split(".");
  if (parts.length !== 2) return null;
  let payload, givenSig;
  try {
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    givenSig = b64urlDecode(parts[1]);
  } catch (e) { return null; }
  const expectedSig = await hmacSha256(secret, parts[0]);
  if (!timingSafeEqual(givenSig, expectedSig)) return null;
  if (!payload.exp || payload.exp * 1000 <= Date.now()) return null;
  return payload;
}
async function requireAdmin(req, env) {
  const header = req.headers.get("Authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  return verifyAdminToken(env, match[1].trim());
}
async function verifyAdminPassword(env, password) {
  if (env.ADMIN_PASSWORD_HASH) {
    const parts = String(env.ADMIN_PASSWORD_HASH).split("$");
    if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
    const iterations = parseInt(parts[1], 10);
    if (!Number.isFinite(iterations) || iterations < 1 || iterations > 600000) return false;
    let salt, expected;
    try { salt = b64Decode(parts[2]); expected = b64Decode(parts[3]); }
    catch (e) { return false; }
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, expected.length * 8);
    return timingSafeEqual(new Uint8Array(bits), expected);
  }
  if (env.ADMIN_PASSWORD) {
    const given = await sha256("sop-admin:" + password);
    const expected = await sha256("sop-admin:" + env.ADMIN_PASSWORD);
    return timingSafeEqual(new TextEncoder().encode(given), new TextEncoder().encode(expected));
  }
  return null; // not configured
}
function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
function adminItemsView(items) {
  if (Array.isArray(items)) return items.map(it =>
    typeof it === "string" ? { name: it, qty: 1, price: 0 }
    : { name: String((it && (it.name || it.title)) || "Item"),
        qty: num(it && (it.qty ?? it.quantity)) || 1,
        price: num(it && it.price) });
  if (typeof items === "string" && items.trim())
    return items.split("|").map(s => {
      const m = s.trim().match(/^(.*?)\s*x\s*(\d+)(?:\s*=\s*Rs\s*([\d.]+))?$/i);
      return m ? { name: m[1].trim(), qty: Number(m[2]),
                   price: m[3] ? Math.round(Number(m[3]) / Number(m[2])) : 0 }
               : { name: s.trim(), qty: 1, price: 0 };
    }).filter(x => x.name);
  return [];
}
function adminOrderView(r) {
  const grand = num(r.grand_total);
  const subtotal = num(r.subtotal ?? r.item_total);
  const delivery = num(r.delivery_charge ?? r.delivery_fee);
  let tax = 0;
  if (r.tax !== undefined && r.tax !== null && r.tax !== "") tax = num(r.tax);
  else {
    const derived = grand - subtotal - delivery;
    if (derived >= 0 && derived <= grand) tax = derived;
  }
  const lat = r.pin_lat ?? r.lat, lng = r.pin_lng ?? r.lng;
  let mapsPin = "";
  if (typeof r.maps_pin === "string" && r.maps_pin.startsWith("https://www.google.com/maps"))
    mapsPin = r.maps_pin;
  else if (lat !== undefined && lat !== "" && lng !== undefined && lng !== "" &&
           Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)))
    mapsPin = "https://www.google.com/maps?q=" + Number(lat) + "," + Number(lng);
  const received = num(r.received_at) || num(r.status_at);
  return {
    order_id: r.order_id || "",
    status: r.status || "pending",
    type: r.type || "Delivery",
    created_at: received ? new Date(received).toISOString() : (r.created_at || new Date().toISOString()),
    received_at: received || null,
    items: adminItemsView(r.items),
    subtotal,
    tax,
    delivery_charge: delivery,
    grand_total: grand,
    payment_status: (r.payment_status === "paid" || r.paid === true) ? "paid" : "unpaid",
    payment_method: r.payment_method || r.payment || "UPI (Razorpay)",
    customer_name: r.customer_name || r.name || "",
    customer_mobile: r.customer_mobile || r.mobile || "",
    house_flat_landmark: r.house_flat_landmark || r.customer_address || r.address || "",
    detected_address: r.detected_address || "",
    maps_pin: mapsPin,
    note: r.note || "",
    prep_minutes: r.prep_minutes ? num(r.prep_minutes) : null,
    eta_minutes: r.eta_minutes ? num(r.eta_minutes) : null,
    rider: r.rider || "",
  };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (url.pathname === "/") return json({ ok: true, service: "sop-order-relay", version: 3 });
    if (url.pathname === "/order" && req.method === "POST") {
      const settings = await getSettings(env);
      if (settings.ordering_paused || settings.store_open === false)
        return json({ ok: false, error: "Online ordering is paused. UPI payment via Razorpay is coming soon." }, 403);
      if (settings.prepaid_only)
        return json({ ok: false, error: "Online payment is required. UPI payment via Razorpay is coming soon — orders are received only after payment succeeds." }, 402);
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: "bad json" }, 400); }
      const required = ["order_id", "customer_name", "customer_mobile", "grand_total"];
      for (const f of required) if (!body[f]) return json({ ok: false, error: "missing " + f }, 400);
      if (mobileOf(body.customer_mobile).length < 10) return json({ ok: false, error: "bad mobile" }, 400);
      const ts = Date.now();
      const acceptToken = crypto.randomUUID().replace(/-/g, "");
      const { accept_token: _clientToken, status: _clientStatus,
              payment_status: _clientPaymentStatus, paid: _clientPaid, ...safeBody } = body;
      const record = { ...safeBody, received_at: ts, status: "pending", status_at: ts,
                       accept_token: acceptToken, payment_status: "unpaid" };
      await env.ORDERS.put("order:" + ts + ":" + body.order_id, JSON.stringify(record), { expirationTtl: 30 * 24 * 3600 });
      return json({ ok: true, order_id: body.order_id, status: "pending" });
    }
    if (url.pathname === "/status" && req.method === "GET") {
      const id = url.searchParams.get("id") || "";
      const found = await findOrder(env, id);
      if (!found) return json({ ok: false, error: "order not found" }, 404);
      const r = found.record;
      return json({ ok: true, order_id: r.order_id, status: r.status || "pending",
        status_at: r.status_at || r.received_at, received_at: r.received_at,
        items: r.items, grand_total: r.grand_total, type: r.type,
        rider: r.rider || null, eta_minutes: r.eta_minutes || null });
    }
    if (url.pathname === "/decide" && req.method === "GET") {
      const id = url.searchParams.get("id") || "";
      const token = url.searchParams.get("token") || "";
      const action = url.searchParams.get("action") || "";
      const found = await findOrder(env, id);
      if (!found || !token || found.record.accept_token !== token)
        return html("<h1>❌ Invalid link</h1><p>This order link is not valid.</p>", 403);
      const r = found.record;
      if (r.status !== "pending")
        return html("<h1>Already " + r.status + "</h1><p>Order " + id + " is already marked <b>" + r.status + "</b>.</p>");
      if (action !== "accepted" && action !== "rejected")
        return html("<h1>❌ Invalid action</h1>", 400);
      r.status = action; r.status_at = Date.now();
      await env.ORDERS.put(found.key, JSON.stringify(r), { expirationTtl: 30 * 24 * 3600 });
      return html(action === "accepted"
        ? "<h1>✅ Order Accepted</h1><p>Order <b>" + id + "</b> accepted. The customer can now see it on their screen. Please start preparing.</p><p>" + (r.items || "") + "<br><b>Total: ₹" + r.grand_total + "</b></p>"
        : "<h1>❌ Order Rejected</h1><p>Order <b>" + id + "</b> rejected. The customer has been shown this on their screen.</p>");
    }
    if (url.pathname === "/status" && req.method === "POST") {
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: "bad json" }, 400); }
      if (body.key !== env.READ_KEY) return json({ ok: false, error: "unauthorized" }, 401);
      if (!STATUSES.includes(body.status)) return json({ ok: false, error: "bad status" }, 400);
      const found = await findOrder(env, body.order_id || "");
      if (!found) return json({ ok: false, error: "order not found" }, 404);
      const r = found.record;
      r.status = body.status; r.status_at = Date.now();
      if (body.rider) r.rider = body.rider;
      if (body.eta_minutes) r.eta_minutes = body.eta_minutes;
      await env.ORDERS.put(found.key, JSON.stringify(r), { expirationTtl: 30 * 24 * 3600 });
      return json({ ok: true, order_id: r.order_id, status: r.status });
    }
    if (url.pathname === "/auth" && req.method === "POST") {
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: "bad json" }, 400); }
      const mobile = mobileOf(body.mobile);
      const pin = String(body.pin || "");
      if (mobile.length < 10) return json({ ok: false, error: "Enter a valid 10-digit mobile number." }, 400);
      if (!/^\d{4}$/.test(pin)) return json({ ok: false, error: "PIN must be exactly 4 digits." }, 400);
      const pinHash = await sha256("sop:" + mobile + ":" + pin);
      const userKey = "user:" + mobile;
      const existingRaw = await env.ORDERS.get(userKey);
      if (body.action === "register") {
        if (existingRaw) return json({ ok: false, error: "This mobile number is already registered. Please login." }, 409);
        const user = { mobile, pin_hash: pinHash, name: body.name || "", address: body.address || "",
          pin_lat: body.pin_lat || "", pin_lng: body.pin_lng || "", detected_address: body.detected_address || "",
          created_at: Date.now() };
        await env.ORDERS.put(userKey, JSON.stringify(user));
        return json({ ok: true, user: { mobile, name: user.name, address: user.address, pin_lat: user.pin_lat, pin_lng: user.pin_lng, detected_address: user.detected_address }, orders: [] });
      }
      if (!existingRaw) return json({ ok: false, error: "No account with this mobile number. Please create an account." }, 404);
      const user = JSON.parse(existingRaw);
      if (user.pin_hash !== pinHash) return json({ ok: false, error: "Wrong PIN. Please try again or call the restaurant to reset." }, 401);
      if (body.action === "save") {
        for (const f of ["name", "address", "pin_lat", "pin_lng", "detected_address"])
          if (body[f]) user[f] = body[f];
        await env.ORDERS.put(userKey, JSON.stringify(user));
        return json({ ok: true, saved: true });
      }
      const list = await env.ORDERS.list({ prefix: "order:" });
      const orders = [];
      for (const k of list.keys) {
        const v = await env.ORDERS.get(k.name);
        if (!v) continue;
        const r = JSON.parse(v);
        if (mobileOf(r.customer_mobile) === mobile)
          orders.push({ order_id: r.order_id, received_at: r.received_at, items: r.items,
            grand_total: r.grand_total, status: r.status || "pending", type: r.type });
      }
      orders.sort((a, b) => b.received_at - a.received_at);
      return json({ ok: true,
        user: { mobile, name: user.name, address: user.address, pin_lat: user.pin_lat, pin_lng: user.pin_lng, detected_address: user.detected_address },
        orders: orders.slice(0, 20) });
    }
    if (url.pathname === "/orders" && req.method === "GET") {
      if (url.searchParams.get("key") !== env.READ_KEY) return json({ ok: false, error: "unauthorized" }, 401);
      const since = parseInt(url.searchParams.get("since") || "0", 10);
      const list = await env.ORDERS.list({ prefix: "order:" });
      const out = [];
      for (const k of list.keys) {
        const ts = parseInt(k.name.split(":")[1], 10);
        if (ts > since) {
          const v = await env.ORDERS.get(k.name);
          if (v) out.push(JSON.parse(v));
        }
      }
      out.sort((a, b) => a.received_at - b.received_at);
      return json({ ok: true, orders: out });
    }

    /* ---------------- Admin API ---------------- */
    if (url.pathname === "/admin/login" && req.method === "POST") {
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: "bad json" }, 400); }
      if (!env.ADMIN_PASSWORD_HASH && !env.ADMIN_PASSWORD)
        return json({ ok: false, error: "Admin login is not set up yet" }, 503);
      if (!sessionSecret(env))
        return json({ ok: false, error: "Admin login is not set up yet" }, 503);
      const ip = req.headers.get("CF-Connecting-IP") || "unknown";
      const limitKey = "admin:login:" + ip;
      let attempts = { count: 0, first_at: Date.now() };
      try {
        const raw = await env.ORDERS.get(limitKey);
        if (raw) attempts = JSON.parse(raw);
      } catch (e) { /* treat as no attempts */ }
      if (attempts.count >= 5 && Date.now() - attempts.first_at < 15 * 60 * 1000)
        return json({ ok: false, error: "Too many failed attempts. Please try again after 15 minutes." }, 429);
      if (Date.now() - attempts.first_at >= 15 * 60 * 1000)
        attempts = { count: 0, first_at: Date.now() };
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      const expectedUsername = env.ADMIN_USERNAME || "streetsofpunjab";
      const passwordOk = await verifyAdminPassword(env, password);
      if (username !== expectedUsername || passwordOk !== true) {
        attempts.count += 1;
        await env.ORDERS.put(limitKey, JSON.stringify(attempts), { expirationTtl: 15 * 60 });
        return json({ ok: false, error: "Invalid username or password" }, 401);
      }
      try { await env.ORDERS.delete(limitKey); } catch (e) { /* best effort */ }
      const token = await issueAdminToken(env, username);
      return json({ ok: true, token, username, expires_in: 8 * 3600 });
    }
    if (url.pathname.startsWith("/admin/")) {
      const admin = await requireAdmin(req, env);
      if (!admin) return json({ ok: false, error: "unauthorized" }, 401);
      if (url.pathname === "/admin/orders" && req.method === "GET") {
        const list = await env.ORDERS.list({ prefix: "order:" });
        const records = [];
        for (const k of list.keys) {
          const v = await env.ORDERS.get(k.name);
          if (!v) continue;
          try { records.push(JSON.parse(v)); } catch (e) { /* skip bad record */ }
        }
        records.sort((a, b) => num(b.received_at) - num(a.received_at));
        return json({ ok: true, orders: records.slice(0, 500).map(adminOrderView) });
      }
      const statusMatch = url.pathname.match(/^\/admin\/orders\/(.+)\/status$/);
      if (statusMatch && req.method === "POST") {
        let body;
        try { body = await req.json(); } catch { return json({ ok: false, error: "bad json" }, 400); }
        if (!STATUSES.includes(body.status)) return json({ ok: false, error: "bad status" }, 400);
        const found = await findOrder(env, decodeURIComponent(statusMatch[1]));
        if (!found) return json({ ok: false, error: "order not found" }, 404);
        const r = found.record;
        r.status = body.status; r.status_at = Date.now();
        if (body.prep_minutes !== undefined && body.prep_minutes !== null) {
          const prep = Number(body.prep_minutes);
          if (Number.isFinite(prep) && prep >= 1 && prep <= 240) {
            r.prep_minutes = Math.round(prep);
            r.eta_minutes = Math.round(prep);
          }
        }
        if (body.eta_minutes !== undefined && body.eta_minutes !== null) {
          const eta = Number(body.eta_minutes);
          if (Number.isFinite(eta) && eta >= 1 && eta <= 240) r.eta_minutes = Math.round(eta);
        }
        if (body.rider !== undefined && body.rider !== null)
          r.rider = String(body.rider).slice(0, 120);
        await env.ORDERS.put(found.key, JSON.stringify(r), { expirationTtl: 30 * 24 * 3600 });
        return json({ ok: true, order_id: r.order_id, status: r.status });
      }
      if (url.pathname === "/admin/menu" && req.method === "GET")
        return json({ ok: true, menu: await getMenu(env) });
      if (url.pathname === "/admin/menu" && req.method === "PUT") {
        let body;
        try { body = await req.json(); } catch { return json({ ok: false, error: "bad json" }, 400); }
        if (!Array.isArray(body.menu) || body.menu.length < 1 || body.menu.length > 500)
          return json({ ok: false, error: "menu must be a list of 1 to 500 items" }, 400);
        const cleaned = body.menu.map(cleanMenuItem);
        if (cleaned.some(it => !it))
          return json({ ok: false, error: "every menu item needs a name and a valid price" }, 400);
        await env.ORDERS.put("admin:menu", JSON.stringify(cleaned));
        return json({ ok: true, menu: cleaned });
      }
      if (url.pathname === "/admin/settings" && req.method === "GET")
        return json({ ok: true, settings: await getSettings(env) });
      if (url.pathname === "/admin/settings" && req.method === "PUT") {
        let body;
        try { body = await req.json(); } catch { return json({ ok: false, error: "bad json" }, 400); }
        const current = await getSettings(env);
        const merged = cleanSettings(body.settings || body, current);
        await env.ORDERS.put("admin:settings", JSON.stringify(merged));
        return json({ ok: true, settings: merged });
      }
      return json({ ok: false, error: "not found" }, 404);
    }
    return json({ ok: false, error: "not found" }, 404);
  },
};
