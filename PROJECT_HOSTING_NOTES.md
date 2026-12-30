# Project Hosting, Domain & Deployment Notes

> এই ফাইলে প্রজেক্টের GitHub, ডোমেইন, এবং Firebase সংক্রান্ত সকল তথ্য সংরক্ষণ করা হয়েছে, যাতে ভবিষ্যতে যেকোনো সেশনে প্রজেক্টটি বিশ্লেষণ ও আপডেট করা সহজ হয়।

## 1. Project Identity
- **Project Name:** PayXGroup.com (`playxgroup.com`, previously `PayX.Market` / `payxmarket.cyou`)
- **Workspace Path:** `/storage/emulated/0/Abir project`
- **Architecture:**
  - `index.html`: মূল ফ্রন্টএন্ড SPA (Tailwind CSS CDN + ইনলাইন JS, স্ট্যাটিক হোস্টিং ফলব্যাকসহ)
  - `admin.html`: পূর্ণাঙ্গ অ্যাডমিন প্যানেল (Node API + স্ট্যাটিক `localStorage` ফলব্যাক `payx_admin_db_v1`)
  - `server.js`: লোকাল/সার্ভার Node.js REST API (`PORT || 8080`)
  - `data/database.json`: প্রাথমিক ডাটাবেস

## 2. GitHub Repository
- **GitHub Account:** `anderson250j-cmyk`
- **Account Email (Owner):** `anderson250j@gmail.com`
- **Repository URL:** `https://github.com/anderson250j-cmyk/payx-mart.git`
- **Default Branch:** `main`
- **GitHub Pages:** Enabled (`github-pages` environment)

## 3. Domain & Cloudflare Details
- **Primary Domain:** `https://playxgroup.com` (এবং `www.playxgroup.com`)
- **Previous Domain:** `https://payxmarket.cyou` (পুরোনো ডোমেইন)
- **Admin Portal URL:** `https://playxgroup.com/admin` (অথবা `/admin.html`)
- **Cloudflare Account Gmail:** `foisalmia1020@gmail.com`
- **Cloudflare Account ID:** `3fceba1a8af2593ada32cfb8631927cd`
- **Cloudflare Zone ID:** `34def11cb88459b2c334d2c258a8d5fa` (`playxgroup.com`) · Previous (`payxmarket.cyou`): `59d7b9a8fd3c1127f974f4aa72dc0ff8`
- **Cloudflare Nameservers (`playxgroup.com`):** `kyle.ns.cloudflare.com`, `robin.ns.cloudflare.com`
- **Cloudflare Pages Project:** `payxmarket` (`payxmarket.pages.dev`)
- **DNS Records:** `CNAME @ -> payxmarket.pages.dev`, `CNAME www -> payxmarket.pages.dev` (Proxied)
- **Auto-Deploy:** GitHub Actions (`.github/workflows/deploy-cloudflare.yml`) — `main` ব্রাঞ্চে পুশ করলেই `CLOUDFLARE_API_TOKEN` ও `CLOUDFLARE_ACCOUNT_ID` সিক্রেট ব্যবহার করে স্বয়ংক্রিয়ভাবে `playxgroup.com` / `payxmarket.pages.dev`-এ ডিপ্লয় হয়।

## 5. Success TopUp Live Telecom API Integration
- **Proxy Function:** `functions/api/successtopup/[[action]].js` (Cloudflare Pages Function)
- **Live Endpoints:**
  - `/api/successtopup/drives?type=regular&operator=ALL`
  - `/api/successtopup/drives?type=drive&operator=ALL`
  - `/api/successtopup/balance`
  - `/api/successtopup/recharge`
  - `/api/successtopup/status`
  - `/api/successtopup/bill-pay`
- **Credentials Storage:** Cloudflare Pages encrypted environment variables (`SUCCESSTOPUP_KEY`, `SUCCESSTOPUP_SECRET`) — কখনোই ফ্রন্টএন্ড বা GitHub-এ হার্ডকোড করা যাবে না।

## 6. Admin Security Architecture (Server-Side, Unencrypted Source)
- **Auth Proxy Function:** `functions/api/admin/[[action]].js` (Cloudflare Pages Function)
- **Protections Enabled:**
  - Server-side salted SHA-256 password verification with constant-time comparison (`timingSafeEqual`).
  - HMAC-SHA256 signed `HttpOnly; Secure; SameSite=Strict` session cookie (`payx_adm_session`, 12h expiry).
  - User-Agent fingerprint binding to prevent stolen cookie replay.
  - Per-IP brute-force lockout (5 wrong attempts -> 15 min block, HTTP `429`).
  - Fail-closed `503` if server auth secrets are missing.
  - Removed all hardcoded client-side PINs (`AR2026`, `78900`) and `sessionStorage`/`localStorage` auth bypasses.
  - `MutationObserver` anti-DOM-tamper guard on `#admin-workspace-view` in `admin.html`.
- **Cloudflare Secret Env Vars:** `ADMIN_USERNAME`, `ADMIN_PASSWORD_SALT`, `ADMIN_PASSWORD_HASH`, `ADMIN_SESSION_SECRET` (stored encrypted in Cloudflare Pages `production` & `preview`).
- **Source Code:** Unencrypted / readable for easy future updates.

## 7. Cloudflare D1 Cloud Database & Free Auto Payment Gateway
- **D1 Database Name:** `payxmarket-db`
- **D1 Database UUID:** `25cfc33e-50fa-4769-83a4-da982a91f80b` (Region: `APAC`, Bound as `DB` in Cloudflare Pages `production` & `preview`)
- **Schema File:** `db/schema.sql` (`users`, `transactions`, `deposits`, `sms_payments`, `settings`, `bundles`, `products`)
- **Shared Server Helpers:** `lib/server.js`
- **Cloud API Routes:**
  - `functions/api/auth/[[action]].js` — `register`, `login`, `logout`, `me` (real hashed passwords + `HttpOnly` cookie `payx_user_session`)
  - `functions/api/orders/[[action]].js` — `create` (atomic D1 wallet deduction + live Success TopUp API + auto-refund on failure), `my`
  - `functions/api/payment/[[action]].js` — `info`, `submit` (instant TrxID auto-match + duplicate protection), `webhook` (SMS Forwarder webhook authenticated by encrypted `PAYMENT_WEBHOOK_SECRET`), `my`
  - `functions/api/admin/[[action]].js` — Full D1-backed admin CRUD (`stats`, `users`, `user/balance`, `user/role`, `user/status`, `user/delete`, `transactions`, `transaction/status`, `deposits`, `deposit/action`, `settings`, `webhook-info`)
- **Auto Payment Webhook URL:** `https://playxgroup.com/api/payment/webhook` (Header: `X-Webhook-Secret: <PAYMENT_WEBHOOK_SECRET>`)

## 4. Firebase Hosting Details
- **Firebase Account Gmail:** `anderson250j@gmail.com`
- **Firebase CLI:** `firebase-tools` (`16.0.1`, `pnpm` গ্লোবাল ইনস্টল)
- **Firebase / GCP Project ID:** `payx-market` (Project Number: `9100931706`, Display Name: `PayX Market`)
- **Default Hosting URL:** `https://payx-market.web.app` / `https://payx-market.firebaseapp.com`
- **Hosting Config:** `firebase.json` (`public: "."`, `cleanUrls: true`) এবং `.firebaserc` (`default: "payx-market"`)
- **Deploy Command:** `firebase deploy --only hosting`
