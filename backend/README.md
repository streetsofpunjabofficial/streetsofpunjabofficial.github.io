# Streets Of Punjab — Admin Panel Backend Setup

The admin panel page lives at `admin/index.html` and is published at
<https://streetsofpunjabofficial.github.io/admin/>.

- Opening `/admin/` shows **only a secure login screen**.
- Opening `/admin/?preview=1` shows the full dashboard design with clearly
  labelled **sample data** (nothing real, nothing saved). Use this to judge
  the look before the backend login is deployed.
- Real login works only after `admin-worker.js` is deployed to Cloudflare
  with the storage and secrets below. No password or secret exists in the
  website code or in this repository.

## ⚠️ Before you deploy — back up first

The live ordering backend today is the existing Cloudflare Worker
`sop-order-relay` on workers.dev (`/order`, `/auth`, `/status`), last
updated 30 Dec 2026, with one binding: KV namespace binding **`ORDERS`**
pointing to `sop-orders` (no D1/R2, no custom domain/routes).

**The admin code in `admin-worker.js` is meant to be merged into this
existing worker** — preserving its current `/order`, `/auth` and `/status`
behavior and all existing KV data — **not deployed as a separate
replacement worker.** The safe path is:

1. Back up the existing worker code and its `sop-orders` KV data.
2. Merge the admin routes (`/admin/*`) and security helpers from
   `admin-worker.js` into the existing worker code, keeping the existing
   customer `/auth` logic and order storage shape intact.
3. Add the admin secrets (below), deploy the merged worker, and test admin
   login plus a customer status check.
4. Keep ordering paused until Razorpay payment is live and verified.

## 1. KV namespace — already exists, keep it

The existing worker already has the binding you need:

```
Binding name : ORDERS
Namespace    : sop-orders
```

Do not create a new namespace or rename the binding. The merged admin code
uses `env.ORDERS` for orders, menu, settings and login rate-limiting, in
the same namespace as the existing order data. Settings default
to `ordering_paused: true` and `prepaid_only: true`, so no customer order
is accepted until payment is ready and the admin unpauses ordering.

## 2. Set the secrets (names only — values stay secret)

Set these three secrets on the worker. Never put their values in GitHub,
chat, or the website code.

| Secret name | What it is |
|---|---|
| `ADMIN_USERNAME` | The admin login username Kumar chooses |
| `ADMIN_PASSWORD_HASH` | PBKDF2 hash of the admin password, format `pbkdf2$iterations$saltBase64$hashBase64` |
| `SESSION_SECRET` | A long random string used to sign login sessions |

Generate the password hash locally with Node.js (see the helper comment at
the top of `admin-worker.js`), then set each secret:

```bash
wrangler secret put ADMIN_USERNAME
wrangler secret put ADMIN_PASSWORD_HASH
wrangler secret put SESSION_SECRET
```

Or set them in Cloudflare Dashboard → your worker → **Settings →
Variables and Secrets**.

## 3. Deploy the merged worker

After merging (step above) and setting the secrets, deploy the existing
`sop-order-relay` worker — for example from the Cloudflare dashboard code
editor, or with Wrangler from the merged code folder:

```bash
wrangler deploy
```

The admin page already talks to
`https://sop-order-relay.sudhanshubeherah14.workers.dev`, so no page change
is needed when the merged code goes live on the same worker.

## 4. How admin login then works

1. Kumar opens `/admin/` and enters username + password.
2. The page sends them over HTTPS to `POST /admin/login`.
3. The worker verifies the password against the PBKDF2 hash (the real
   password is never stored anywhere) and returns a signed session token
   that expires after 8 hours.
4. The page keeps the token only in `sessionStorage` (cleared when the tab
   closes) and sends it as a Bearer token for orders, menu and settings.
5. Wrong passwords are rate-limited (5 attempts, then a 15-minute lock),
   and an expired session returns the user to the login screen.

## API summary

| Route | Auth | Purpose |
|---|---|---|
| `POST /admin/login` | — | Admin login, returns session token |
| `GET /admin/orders` | Admin | List orders |
| `POST /admin/orders/:id/status` | Admin | Accept / reject / preparing / ready / out for delivery / delivered |
| `GET /admin/menu` | Admin | Load menu |
| `PUT /admin/menu` | Admin | Save prices and availability |
| `GET /admin/settings` | Admin | Load store settings |
| `PUT /admin/settings` | Admin | Save store open/paused, prep time, KOT options |
| `POST /order` | Public | Create order — rejected while paused or unpaid |
| `GET /status?id=…` | Public | Customer order status |

## Security notes

- CORS is restricted to `https://streetsofpunjabofficial.github.io`.
- Passwords are verified with PBKDF2 (210,000 iterations recommended) and
  timing-safe comparison; sessions are HMAC-SHA256 signed.
- The admin page contains no password, token or secret. Anyone opening
  `/admin/` or guessing `admin.html` only reaches the login screen.
- Keep `ordering_paused` ON and `prepaid_only` ON until Razorpay checkout
  and payment verification are deployed and tested end to end. An order
  must be received only after payment succeeds — COD stays off.
- Rotate `SESSION_SECRET` and the admin password if they are ever shared.
