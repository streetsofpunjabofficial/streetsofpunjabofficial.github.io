# Streets Of Punjab — Admin Panel Backend Setup

The admin panel page lives at `admin/index.html` and is published at
<https://streetsofpunjabofficial.github.io/admin/>.

- Opening `/admin/` shows **only a secure login screen**.
- Opening `/admin/?preview=1` shows the full dashboard design with clearly
  labelled **sample data** (nothing real, nothing saved). Use this to judge
  the look before the backend login is deployed.
- Real login works only after `merged-worker.js` is deployed to Cloudflare
  with the secret below. No password or secret exists in the website code
  or in this repository.

## What `merged-worker.js` is

`merged-worker.js` (version 3) is the **existing live Worker
`sop-order-relay` with the admin API merged in**. It was built from an
exact backup of the current live code (version 2), so every existing
customer route keeps its exact behavior:

| Route | Purpose |
|---|---|
| `GET /` | Health check (reports version 3 after deploy) |
| `POST /order` | Create order — now blocked while ordering is paused or prepaid-only |
| `GET /status?id=…` | Customer live order status |
| `GET /decide?…` | Accept/reject link from the order alert |
| `POST /status` | Status update with `READ_KEY` |
| `POST /auth` | Customer mobile + 4-digit PIN account |
| `GET /orders?key=…` | Order list with `READ_KEY` |

New admin routes added by the merge:

| Route | Auth | Purpose |
|---|---|---|
| `POST /admin/login` | — | Admin login, returns signed session token (8 hours) |
| `GET /admin/orders` | Admin | List orders, newest first |
| `POST /admin/orders/:id/status` | Admin | Accept / reject / preparing / ready / out for delivery / delivered, with prep time |
| `GET /admin/menu` | Admin | Load menu (91 items by default) |
| `PUT /admin/menu` | Admin | Save prices and availability |
| `GET /admin/settings` | Admin | Load store settings |
| `PUT /admin/settings` | Admin | Save store open/paused, prep time, KOT options |

Defaults are safe: `ordering_paused: true` and `prepaid_only: true`, so no
customer order is accepted until Razorpay payment is live and the admin
unpauses ordering. COD stays off; an order is received only after payment
succeeds. A customer claiming "paid" from the browser is never trusted.

## Deploy steps (Cloudflare dashboard)

The Worker already has everything else it needs: the KV binding
**`ORDERS`** → `sop-orders` (do not rename or recreate it) and the
existing `READ_KEY` secret. Do not touch those.

1. **Set the admin password secret.** Cloudflare Dashboard →
   Workers & Pages → `sop-order-relay` → **Settings → Variables and
   Secrets** → Add → type **Secret**:
   - Name: `ADMIN_PASSWORD`
   - Value: the admin password **Kumar types himself** (never share it in
     chat or GitHub).
   - Optional, same place: `ADMIN_USERNAME` = `streetsofpunjab`
     (this is already the default when the secret is unset), and
     `SESSION_SECRET` = a long random string (when unset, sessions are
     signed with the existing `READ_KEY`).
   - Instead of `ADMIN_PASSWORD` you may set `ADMIN_PASSWORD_HASH`
     (PBKDF2, format `pbkdf2$iterations$saltBase64$hashBase64`); if both
     are set, the hash wins.
2. **Back up the current code.** Open the Worker's code editor, select
   all, and save the current version 2 code somewhere safe before
   replacing it. (Muse also holds a v2 backup:
   `backup-worker-v2.js`.)
3. **Paste the merged code.** Replace the editor contents with the full
   contents of `backend/merged-worker.js` from this repository:
   <https://raw.githubusercontent.com/streetsofpunjabofficial/streetsofpunjabofficial.github.io/main/backend/merged-worker.js>
4. **Deploy.** Click **Deploy** in the editor and wait for confirmation.
5. **Test.**
   - Open `https://sop-order-relay.sudhanshubeherah14.workers.dev/` —
     it should report `"version": 3`.
   - Open <https://streetsofpunjabofficial.github.io/admin/> and sign in
     with username `streetsofpunjab` and the password from step 1.
   - Check the dashboard loads orders, menu and settings, and that a
     customer order-status page still works.

## Rollback

If anything looks wrong after deploying, paste the saved version 2 backup
code back into the `sop-order-relay` editor and deploy again. Orders,
customer accounts and KV data are untouched either way — the merged code
uses the same `ORDERS` KV namespace and the same order record shape.
Admin menu/settings saved from the panel live under `admin:menu` /
`admin:settings` keys and are simply ignored by the old code.

## How admin login works

1. Kumar opens `/admin/` and enters username + password.
2. The page sends them over HTTPS to `POST /admin/login`.
3. The Worker verifies the password server-side (the password itself is
   never stored in code or returned) and issues an HMAC-SHA256 signed
   session token that expires after 8 hours.
4. The page keeps the token only in `sessionStorage` (cleared when the
   tab closes) and sends it as a Bearer token for orders, menu and
   settings. An expired or invalid token returns the user to login.
5. Wrong passwords are rate-limited per IP: 5 failed attempts, then a
   15-minute lockout.

## Security notes

- CORS is restricted to `https://streetsofpunjabofficial.github.io`.
- The admin page contains no password, token or secret. Anyone opening
  `/admin/` or guessing `admin.html` only reaches the login screen.
- Admin order responses never include the order `accept_token` or any
  customer PIN hash.
- Keep `ordering_paused` ON and `prepaid_only` ON until Razorpay
  checkout and payment verification are deployed and tested end to end.
- Change the admin password if it is ever shared; setting a new
  `ADMIN_PASSWORD` secret and redeploying is enough.
