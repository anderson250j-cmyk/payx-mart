# Project Hosting, Domain & Deployment Notes

> এই ফাইলে প্রজেক্টের GitHub, ডোমেইন, এবং Firebase সংক্রান্ত সকল তথ্য সংরক্ষণ করা হয়েছে, যাতে ভবিষ্যতে যেকোনো সেশনে প্রজেক্টটি বিশ্লেষণ ও আপডেট করা সহজ হয়।

## 1. Project Identity
- **Project Name:** PayX.Market (PayX.Mart)
- **Workspace Path:** `/storage/emulated/0/Antigravity/lucceass-topup`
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

## 3. Domain Details
- **Primary Domain:** `https://payxmarket.cyou`
- **Admin Portal URL:** `https://payxmarket.cyou/admin` (অথবা `/admin.html`)
- **CDN / Proxy:** Cloudflare (DNS/Proxy সক্রিয়)

## 4. Firebase Hosting Details
- **Firebase Account Gmail:** `anderson250j@gmail.com`
- **Firebase CLI:** `firebase-tools` (`16.0.1`, `pnpm` গ্লোবাল ইনস্টল)
- **Firebase / GCP Project ID:** `payx-market-cyou` (Project Number: `590074130874`, Display Name: `PayX Market`)
- **Default Hosting URL:** `https://payx-market-cyou.web.app` / `https://payx-market-cyou.firebaseapp.com`
- **Hosting Config:** `firebase.json` (`public: "."`, `cleanUrls: true`) এবং `.firebaserc` (`default: "payx-market-cyou"`)
- **Deploy Command:** `firebase deploy --only hosting`
