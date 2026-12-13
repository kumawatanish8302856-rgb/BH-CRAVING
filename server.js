require("dotenv").config();
const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const webpush = require("web-push");
const { neon } = require("@neondatabase/serverless");

const PORT = Number(process.env.PORT || 8000);
const BRAND_NAME = "HOSTEL CRAVING";
const MAIN_PHONE = "8302856814";
const ADMIN_PIN = process.env.ADMIN_PIN || "3943";
const MASTER_PIN = process.env.MASTER_PIN || "0000";

if (!process.env.DATABASE_URL) {
  console.error("ERROR: DATABASE_URL is missing in .env");
  process.exit(1);
}

const sql = neon(process.env.DATABASE_URL);
let vapidPublicKey = process.env.VAPID_PUBLIC_KEY || "";
let vapidPrivateKey = process.env.VAPID_PRIVATE_KEY || "";

const DEFAULT_FOOD = [
  { id: "p1", n: "Uncle Chipps Spicy Treat", p: 30, q: 50, e: "", img: "uncle-chipps-spicy-treat.jpg", sellerPhone: MAIN_PHONE, sellerName: BRAND_NAME },
  { id: "p2", n: "Lay's Cream & Onion", p: 30, q: 50, e: "", img: "lays-cream-onion.jpg", sellerPhone: MAIN_PHONE, sellerName: BRAND_NAME },
  { id: "p3", n: "Lay's Magic Masala", p: 30, q: 50, e: "", img: "lays-magic-masala.jpg", sellerPhone: MAIN_PHONE, sellerName: BRAND_NAME }
];

async function initDb() {
  await sql.query(`
    CREATE TABLE IF NOT EXISTS sellers (
      phone VARCHAR(20) PRIMARY KEY,
      name TEXT NOT NULL,
      created_at BIGINT NOT NULL
    )
  `);

  await sql.query(`
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      price INTEGER NOT NULL CHECK (price > 0),
      qty INTEGER NOT NULL CHECK (qty >= 0),
      emoji TEXT NOT NULL DEFAULT '🍿',
      img TEXT NOT NULL DEFAULT '',
      seller_phone VARCHAR(20) NOT NULL DEFAULT '8302856814',
      seller_name TEXT NOT NULL DEFAULT 'HOSTEL CRAVING',
      created_at BIGINT NOT NULL
    )
  `);

  await sql.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customer_name TEXT NOT NULL,
      customer_phone VARCHAR(20) NOT NULL,
      hostel VARCHAR(10) NOT NULL,
      room TEXT NOT NULL,
      method VARCHAR(20) NOT NULL,
      total INTEGER NOT NULL,
      otp2 VARCHAR(2) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      verified_by TEXT DEFAULT '',
      items JSONB NOT NULL,
      created_at BIGINT NOT NULL,
      completed_at BIGINT
    )
  `);

  await sql.query(
    `INSERT INTO sellers (phone, name, created_at) VALUES ($1, $2, $3) ON CONFLICT (phone) DO NOTHING`,
    [MAIN_PHONE, BRAND_NAME, Date.now()]
  );

  const countRows = await sql.query(`SELECT COUNT(*)::int AS cnt FROM products`);
  if (countRows[0].cnt === 0) {
    const now = Date.now();
    for (let i = 0; i < DEFAULT_FOOD.length; i++) {
      const f = DEFAULT_FOOD[i];
      await sql.query(
        `INSERT INTO products (id, name, price, qty, emoji, img, seller_phone, seller_name, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING`,
        [f.id, f.n, f.p, f.q, f.e, f.img, f.sellerPhone, f.sellerName, now + i]
      );
    }
  }
  await sql.query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  await sql.query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      subscription JSONB NOT NULL,
      created_at BIGINT NOT NULL
    )
  `);

  if (!vapidPublicKey || !vapidPrivateKey) {
    const existing = await sql.query(`SELECT value FROM app_settings WHERE key = 'vapid_keys'`);
    if (existing.length) {
      try {
        const parsed = JSON.parse(existing[0].value);
        vapidPublicKey = parsed.publicKey || "";
        vapidPrivateKey = parsed.privateKey || "";
      } catch {}
    }
    if (!vapidPublicKey || !vapidPrivateKey) {
      const generated = webpush.generateVAPIDKeys();
      await sql.query(
        `INSERT INTO app_settings (key, value) VALUES ('vapid_keys', $1) ON CONFLICT (key) DO NOTHING`,
        [JSON.stringify(generated)]
      );
      const reread = await sql.query(`SELECT value FROM app_settings WHERE key = 'vapid_keys'`);
      const parsed = JSON.parse(reread[0].value);
      vapidPublicKey = parsed.publicKey;
      vapidPrivateKey = parsed.privateKey;
    }
  }
  webpush.setVapidDetails("mailto:kumawatanish8302856@gmail.com", vapidPublicKey, vapidPrivateKey);

  console.log("Neon Postgres tables ready.");
}

function mapProduct(row) {
  return {
    id: row.id,
    n: row.name,
    p: Number(row.price),
    q: Number(row.qty),
    e: row.emoji || "",
    img: row.img || "",
    sellerPhone: row.seller_phone,
    sellerName: row.seller_name
  };
}

function mapOrder(row, includeOtp) {
  let items = [];
  if (Array.isArray(row.items)) items = row.items;
  else if (typeof row.items === "string") {
    try { items = JSON.parse(row.items); } catch { items = []; }
  }
  const out = {
    id: row.id,
    customerName: row.customer_name,
    customerPhone: row.customer_phone,
    hostel: row.hostel,
    room: row.room,
    method: row.method,
    total: Number(row.total),
    status: row.status,
    verifiedBy: row.verified_by || "",
    items: Array.isArray(items) ? items : [],
    createdAt: Number(row.created_at),
    completedAt: row.completed_at ? Number(row.completed_at) : null
  };
  if (includeOtp) out.otp2 = row.otp2;
  return out;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 6 * 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function cleanPhone(v) {
  return String(v || "").replace(/\D/g, "").slice(-10);
}

function isAdminReq() {
  return true;
}
function isSellerOrAdminReq() {
  return true;
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === "/" || rel === "/index.html") rel = "/BH CRAVING.html";
  if (rel === "/admin" || rel === "/admin/") rel = "/admin.html";
  const safePath = path.normalize(rel).replace(/^(\.\.[/\\])+/, "");
  const fullPath = path.join(__dirname, safePath);
  if (!fullPath.startsWith(__dirname)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(fullPath, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }
    const ext = path.extname(fullPath).toLowerCase();
    const noCache = ext === ".html" || ext === ".webmanifest" || safePath.endsWith("admin-sw.js");
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": noCache ? "no-store" : "public, max-age=3600"
    });
    res.end(data);
  });
}

let wss = null;

function wsSend(client, data) {
  if (client && client.readyState === 1) {
    try { client.send(JSON.stringify(data)); } catch {}
  }
}

function broadcastAdmins(payload) {
  if (!wss) return;
  for (const client of wss.clients) {
    if (client.isAdmin) wsSend(client, payload);
  }
}

function broadcastAll(payload) {
  if (!wss) return;
  for (const client of wss.clients) {
    wsSend(client, payload);
  }
}

function notifyOrderVerified(order) {
  if (!wss || !order) return;
  broadcastAdmins({ type: "order_verified", order });
  for (const client of wss.clients) {
    if (client.orderId && client.orderId === order.id) {
      wsSend(client, {
        type: "order_verified",
        orderId: order.id,
        status: order.status,
        completedAt: order.completedAt
      });
    }
  }
  broadcastAll({ type: "products_updated", action: "stock_deducted" });
}

async function sendWebPushToAdmins(payload) {
  if (!vapidPublicKey || !vapidPrivateKey) return 0;
  let rows = [];
  try {
    rows = await sql.query(`SELECT endpoint, subscription FROM push_subscriptions`);
  } catch {
    return 0;
  }
  if (!rows.length) return 0;
  const body = JSON.stringify(payload);
  let sent = 0;
  await Promise.allSettled(
    rows.map(async (row) => {
      let sub = row.subscription;
      if (typeof sub === "string") {
        try { sub = JSON.parse(sub); } catch { return; }
      }
      try {
        await webpush.sendNotification(sub, body, { urgency: "high", TTL: 86400 });
        sent++;
      } catch (err) {
        if (err && (err.statusCode === 404 || err.statusCode === 410)) {
          await sql.query(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [row.endpoint]).catch(() => {});
        } else {
          console.error("WebPush send error:", err && (err.statusCode || err.message));
        }
      }
    })
  );
  return sent;
}

async function handleApi(req, res, urlObj) {
  const p = urlObj.pathname;
  const m = req.method;

  try {
    if (m === "GET" && p === "/api/health") {
      await sql.query("SELECT 1");
      return sendJson(res, 200, { ok: true, db: "neon" });
    }

    if (m === "GET" && p === "/api/push/vapid-key") {
      if (!isAdminReq(req)) return sendJson(res, 403, { error: "Admin PIN required" });
      return sendJson(res, 200, { publicKey: vapidPublicKey });
    }

    if (m === "POST" && p === "/api/push/subscribe") {
      if (!isAdminReq(req)) return sendJson(res, 403, { error: "Admin PIN required" });
      const b = await readBody(req);
      const sub = b && b.subscription;
      if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
        return sendJson(res, 400, { error: "Invalid push subscription" });
      }
      await sql.query(
        `INSERT INTO push_subscriptions (endpoint, subscription, created_at)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (endpoint) DO UPDATE SET subscription = EXCLUDED.subscription, created_at = EXCLUDED.created_at`,
        [String(sub.endpoint), JSON.stringify(sub), Date.now()]
      );
      const cntRows = await sql.query(`SELECT COUNT(*)::int AS cnt FROM push_subscriptions`);
      return sendJson(res, 200, { ok: true, count: cntRows[0].cnt });
    }

    if (m === "POST" && p === "/api/push/test") {
      if (!isAdminReq(req)) return sendJson(res, 403, { error: "Admin PIN required" });
      const b = await readBody(req).catch(() => ({}));
      const delayMs = Math.max(0, Math.min(15000, Number(b && b.delayMs) || 0));
      const payload = {
        title: "🔔 HOSTEL CRAVING Order Alert",
        body: delayMs
          ? "App band hone ke baad bhi notification aa gaya! Naya order aate hi aise hi alert milega."
          : "Background + closed-app push notifications active hain!",
        url: "/admin#orders",
        tag: "hc-test-alert-" + Date.now()
      };
      if (delayMs > 0) {
        const cntRows = await sql.query(`SELECT COUNT(*)::int AS cnt FROM push_subscriptions`);
        const count = cntRows[0].cnt;
        if (count > 0) {
          setTimeout(() => {
            sendWebPushToAdmins(payload).catch(() => {});
          }, delayMs);
        }
        return sendJson(res, 200, { ok: true, scheduled: true, count, delayMs });
      }
      const sent = await sendWebPushToAdmins(payload);
      return sendJson(res, 200, { ok: true, sent });
    }

    if (m === "GET" && p === "/api/products") {
      const rows = await sql.query("SELECT * FROM products ORDER BY created_at ASC");
      return sendJson(res, 200, { products: rows.map(mapProduct) });
    }

    if (m === "POST" && p === "/api/products") {
      if (!isAdminReq(req)) return sendJson(res, 403, { error: "Admin PIN required" });
      const b = await readBody(req);
      const name = String(b.n || "").trim();
      const price = Number(b.p);
      const qty = Number(b.q);
      if (!name || !Number.isInteger(price) || price <= 0 || !Number.isInteger(qty) || qty < 0) {
        return sendJson(res, 400, { error: "Valid title, price aur non-negative stock bharo." });
      }
      const id = "p_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6);
      const sellerPhone = cleanPhone(b.sellerPhone) || MAIN_PHONE;
      const sellerName = String(b.sellerName || BRAND_NAME).trim() || BRAND_NAME;
      const rows = await sql.query(
        `INSERT INTO products (id, name, price, qty, emoji, img, seller_phone, seller_name, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [id, name, price, qty, b.e || "🍿", String(b.img || ""), sellerPhone, sellerName, Date.now()]
      );
      const product = mapProduct(rows[0]);
      broadcastAll({ type: "products_updated", action: "created", product });
      return sendJson(res, 201, { product });
    }

    const prodMatch = p.match(/^\/api\/products\/([^/]+)$/);
    if (prodMatch) {
      const id = decodeURIComponent(prodMatch[1]);
      if (!isAdminReq(req)) return sendJson(res, 403, { error: "Admin PIN required" });
      if (m === "PATCH") {
        const b = await readBody(req);
        const cur = await sql.query("SELECT * FROM products WHERE id = $1", [id]);
        if (!cur.length) return sendJson(res, 404, { error: "Product not found" });
        const row = cur[0];
        const nextName = b.n !== undefined ? String(b.n).trim() : row.name;
        const nextPrice = b.p !== undefined ? Number(b.p) : Number(row.price);
        let nextQty = Number(row.qty);
        if (b.delta !== undefined) nextQty = Math.max(0, nextQty + Number(b.delta));
        else if (b.q !== undefined) nextQty = Number(b.q);
        const nextImg = b.img !== undefined ? String(b.img) : row.img;
        if (!nextName || !Number.isInteger(nextPrice) || nextPrice <= 0 || !Number.isInteger(nextQty) || nextQty < 0) {
          return sendJson(res, 400, { error: "Invalid product fields" });
        }
        const u = await sql.query(
          `UPDATE products SET name=$1, price=$2, qty=$3, img=$4 WHERE id=$5 RETURNING *`,
          [nextName, nextPrice, nextQty, nextImg, id]
        );
        const product = mapProduct(u[0]);
        broadcastAll({ type: "products_updated", action: "updated", product });
        return sendJson(res, 200, { product });
      }
      if (m === "DELETE") {
        await sql.query("DELETE FROM products WHERE id = $1", [id]);
        broadcastAll({ type: "products_updated", action: "deleted", productId: id });
        return sendJson(res, 200, { ok: true });
      }
    }

    if (m === "POST" && p === "/api/auth/admin") {
      return sendJson(res, 200, { ok: true, role: "admin" });
    }

    if (m === "POST" && p === "/api/auth/seller") {
      const b = await readBody(req);
      const mode = b.mode;
      const phone = cleanPhone(b.phone);
      if (phone.length !== 10) {
        return sendJson(res, 400, { error: "Valid 10-digit mobile number daalo." });
      }
      if (mode === "new") {
        const name = String(b.name || "").trim();
        if (name.length < 2) return sendJson(res, 400, { error: "Please enter your valid name." });
        const up = await sql.query(
          `INSERT INTO sellers (phone, name, created_at) VALUES ($1, $2, $3)
           ON CONFLICT (phone) DO UPDATE SET name = EXCLUDED.name RETURNING phone, name, created_at`,
          [phone, name, Date.now()]
        );
        return sendJson(res, 200, { role: "seller", seller: up[0] });
      }
      const found = await sql.query("SELECT phone, name, created_at FROM sellers WHERE phone = $1", [phone]);
      if (!found.length) {
        return sendJson(res, 404, { error: "Ye number registered nahi hai. Pehle 'New Seller' se register karein." });
      }
      return sendJson(res, 200, { role: "seller", seller: found[0] });
    }

    if (m === "GET" && p === "/api/orders") {
      if (!isSellerOrAdminReq(req)) return sendJson(res, 403, { error: "Seller or Admin login required" });
      const rows = await sql.query("SELECT * FROM orders ORDER BY created_at DESC LIMIT 200");
      return sendJson(res, 200, { orders: rows.map((row) => mapOrder(row, false)) });
    }

    if (m === "POST" && p === "/api/orders") {
      const b = await readBody(req);
      const customerName = String(b.customerName || "").trim();
      const customerPhone = cleanPhone(b.customerPhone);
      const hostel = String(b.hostel || "").trim();
      const room = String(b.room || "").trim();
      const method = b.method === "Online" ? "Online" : "Cash";
      const reqItems = Array.isArray(b.items) ? b.items : [];

      if (customerName.length < 2) return sendJson(res, 400, { error: "Apna valid name daalo." });
      if (customerPhone.length !== 10) return sendJson(res, 400, { error: "Valid 10-digit phone number daalo." });
      if (!["BH1", "BH2", "GH"].includes(hostel)) return sendJson(res, 400, { error: "Hostel select karo (BH1, BH2 ya GH)." });
      if (!room) return sendJson(res, 400, { error: "Room number daalo pehle." });
      if (!reqItems.length) return sendJson(res, 400, { error: "Cart empty hai." });

      const ids = [...new Set(reqItems.map((it) => String(it.id || "")))];
      const dbProds = await sql.query("SELECT * FROM products WHERE id = ANY($1)", [ids]);
      const prodMap = {};
      dbProds.forEach((row) => { prodMap[row.id] = row; });

      const orderItems = [];
      const qtyByProd = {};
      let total = 0;
      for (const it of reqItems) {
        const qty = Number(it.qty);
        const prod = prodMap[String(it.id || "")];
        if (!prod || !Number.isInteger(qty) || qty <= 0) {
          return sendJson(res, 400, { error: "Invalid item in cart." });
        }
        qtyByProd[prod.id] = (qtyByProd[prod.id] || 0) + qty;
        if (Number(prod.qty) < qtyByProd[prod.id]) {
          return sendJson(res, 400, { error: prod.name + " ka stock kam hai ya sold out ho gaya hai." });
        }
        const subtotal = Number(prod.price) * qty;
        total += subtotal;
        orderItems.push({
          id: prod.id,
          name: prod.name,
          qty,
          price: Number(prod.price),
          subtotal,
          sellerPhone: prod.seller_phone,
          sellerName: prod.seller_name
        });
      }

      const id = "ORD-" + Date.now().toString(36).toUpperCase();
      const otp2 = String(Math.floor(10 + Math.random() * 90));
      const now = Date.now();

      // Stock is NOT deducted here; it is deducted only when OTP is verified by the seller/admin.
      const insertedRows = await sql.query(
        `INSERT INTO orders (id, customer_name, customer_phone, hostel, room, method, total, otp2, status, items, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9::jsonb, $10) RETURNING *`,
        [id, customerName, customerPhone, hostel, room, method, total, otp2, JSON.stringify(orderItems), now]
      );
      const createdOrder = mapOrder(insertedRows[0], false);
      broadcastAdmins({ type: "order_created", order: createdOrder });
      const itemSummary = orderItems.map((it) => `${it.name} x${it.qty}`).join(", ");
      await Promise.race([
        sendWebPushToAdmins({
          title: `🛎️ New Order — ${createdOrder.hostel} Room ${createdOrder.room} (₹${createdOrder.total})`,
          body: `${createdOrder.customerName} (${createdOrder.customerPhone}) · ${itemSummary}`,
          orderId: createdOrder.id,
          url: "/admin#orders",
          tag: "hc-order-" + createdOrder.id
        }),
        new Promise((resolve) => setTimeout(resolve, 1500))
      ]);
      return sendJson(res, 201, { order: mapOrder(insertedRows[0], true) });
    }

    if (m === "DELETE" && p === "/api/orders") {
      if (!isAdminReq(req)) return sendJson(res, 403, { error: "Admin PIN required" });
      await sql.query("DELETE FROM orders");
      broadcastAdmins({ type: "orders_cleared" });
      return sendJson(res, 200, { ok: true });
    }

    const orderStatusMatch = p.match(/^\/api\/orders\/([^/]+)\/status$/);
    if (orderStatusMatch && m === "GET") {
      const id = decodeURIComponent(orderStatusMatch[1]);
      const rows = await sql.query("SELECT id, status, completed_at FROM orders WHERE id = $1", [id]);
      if (!rows.length) return sendJson(res, 404, { error: "Order not found" });
      return sendJson(res, 200, {
        id: rows[0].id,
        status: rows[0].status,
        completedAt: rows[0].completed_at ? Number(rows[0].completed_at) : null
      });
    }

    const verifyMatch = p.match(/^\/api\/orders\/([^/]+)\/verify$/);
    if (verifyMatch && m === "POST") {
      if (!isSellerOrAdminReq(req)) return sendJson(res, 403, { error: "Seller or Admin login required" });
      const id = decodeURIComponent(verifyMatch[1]);
      const b = await readBody(req);
      const otp2 = String(b.otp2 || "").trim();
      if (!/^\d{2}$/.test(otp2)) {
        return sendJson(res, 400, { error: "Please enter the 2-digit number." });
      }
      const cur = await sql.query("SELECT * FROM orders WHERE id = $1", [id]);
      if (!cur.length) return sendJson(res, 404, { error: "Order not found" });
      if (cur[0].status === "completed") {
        return sendJson(res, 400, { error: "Ye order pehle hi verify ho chuka hai." });
      }
      if (cur[0].otp2 !== otp2) {
        return sendJson(res, 400, { error: "Galat 2-digit number! Customer ke phone se sahi 2-digit code pooch kar daalo." });
      }

      let orderItems = [];
      if (Array.isArray(cur[0].items)) orderItems = cur[0].items;
      else if (typeof cur[0].items === "string") {
        try { orderItems = JSON.parse(cur[0].items); } catch { orderItems = []; }
      }

      const qtyByProd = {};
      for (const it of orderItems) {
        const pid = String(it && it.id ? it.id : "");
        const q = Number(it && it.qty ? it.qty : 0);
        if (pid && Number.isInteger(q) && q > 0) {
          qtyByProd[pid] = (qtyByProd[pid] || 0) + q;
        }
      }

      const prodIds = Object.keys(qtyByProd);
      const existingMap = {};
      if (prodIds.length) {
        const prodRows = await sql.query("SELECT id, name, qty FROM products WHERE id = ANY($1)", [prodIds]);
        prodRows.forEach((row) => { existingMap[row.id] = row; });
        for (const pid of prodIds) {
          const prod = existingMap[pid];
          if (prod && Number(prod.qty) < qtyByProd[pid]) {
            return sendJson(res, 400, {
              error: prod.name + " ka stock kam hai (" + prod.qty + " bacha hai). Quantity check karo."
            });
          }
        }
      }

      try {
        const verifiedBy = String(b.verifiedBy || "Admin");
        const completedAt = Date.now();
        const txRes = await sql.transaction((tx) => {
          const queries = [];
          for (const pid of prodIds) {
            if (existingMap[pid]) {
              queries.push(
                tx.query(`UPDATE products SET qty = qty - $1 WHERE id = $2 AND qty >= $1`, [qtyByProd[pid], pid])
              );
            }
          }
          queries.push(
            tx.query(
              `UPDATE orders SET status='completed', completed_at=$1, verified_by=$2 WHERE id=$3 AND status <> 'completed' RETURNING *`,
              [completedAt, verifiedBy, id]
            )
          );
          return queries;
        });
        const updRows = txRes[txRes.length - 1];
        if (!updRows || !updRows.length) {
          return sendJson(res, 400, { error: "Order verify nahi ho saka. Dubara try karein." });
        }
        const verifiedOrder = mapOrder(updRows[0], false);
        notifyOrderVerified(verifiedOrder);
        return sendJson(res, 200, { order: verifiedOrder });
      } catch (txErr) {
        return sendJson(res, 400, { error: "Stock kam hai ya order verify nahi ho saka." });
      }
    }

    const orderIdMatch = p.match(/^\/api\/orders\/([^/]+)$/);
    if (orderIdMatch && m === "DELETE") {
      if (!isAdminReq(req)) return sendJson(res, 403, { error: "Admin PIN required" });
      const id = decodeURIComponent(orderIdMatch[1]);
      await sql.query("DELETE FROM orders WHERE id = $1", [id]);
      broadcastAdmins({ type: "order_deleted", orderId: id });
      return sendJson(res, 200, { ok: true });
    }

    if (m === "GET" && (p === "/api/admin/summary" || p === "/api/master/summary")) {
      if (!isAdminReq(req)) return sendJson(res, 403, { error: "Admin PIN required" });
      const [sRows, pRows, oRows] = await Promise.all([
        sql.query("SELECT phone, name, created_at FROM sellers ORDER BY created_at ASC"),
        sql.query("SELECT * FROM products ORDER BY created_at ASC"),
        sql.query("SELECT * FROM orders ORDER BY created_at DESC LIMIT 300")
      ]);
      return sendJson(res, 200, {
        sellers: sRows,
        products: pRows.map(mapProduct),
        orders: oRows.map((row) => mapOrder(row, false))
      });
    }

    const sellerDelMatch = p.match(/^\/api\/sellers\/([^/]+)$/);
    if (sellerDelMatch && m === "DELETE") {
      if (!isAdminReq(req)) return sendJson(res, 403, { error: "Admin PIN required" });
      const phone = cleanPhone(decodeURIComponent(sellerDelMatch[1]));
      if (phone === MAIN_PHONE) return sendJson(res, 400, { error: "Main store cannot be removed" });
      await sql.query("DELETE FROM products WHERE seller_phone = $1", [phone]);
      await sql.query("DELETE FROM sellers WHERE phone = $1", [phone]);
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: "API route not found" });
  } catch (err) {
    console.error("API error:", err);
    return sendJson(res, 500, { error: err.message || "Server error" });
  }
}

initDb()
  .then(() => {
    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      if (urlObj.pathname.startsWith("/api/")) {
        return handleApi(req, res, urlObj);
      }
      return serveStatic(req, res, urlObj.pathname);
    });

    wss = new WebSocketServer({ server, path: "/ws" });
    wss.on("connection", (ws) => {
      ws.isAlive = true;
      ws.isAdmin = false;
      ws.orderId = "";

      ws.on("pong", () => { ws.isAlive = true; });
      ws.on("message", (raw) => {
        let msg = null;
        try { msg = JSON.parse(String(raw || "")); } catch { return; }
        if (!msg || typeof msg !== "object") return;

        if (msg.type === "auth" && msg.role === "admin") {
          ws.isAdmin = true;
          wsSend(ws, { type: "auth_ok", role: "admin" });
        } else if (msg.type === "subscribe") {
          ws.orderId = String(msg.orderId || "").trim();
        } else if (msg.type === "ping") {
          wsSend(ws, { type: "pong" });
        }
      });
    });

    const wsHeartbeat = setInterval(() => {
      if (!wss) return;
      for (const client of wss.clients) {
        if (client.isAlive === false) {
          client.terminate();
          continue;
        }
        client.isAlive = false;
        try { client.ping(); } catch {}
      }
    }, 25000);
    wss.on("close", () => clearInterval(wsHeartbeat));

    server.listen(PORT, "0.0.0.0", () => {
      console.log(`HOSTEL CRAVING server running at http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize Neon DB:", err);
    process.exit(1);
  });
