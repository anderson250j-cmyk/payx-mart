# PayXGroup.com (`playxgroup.com`)
> বাংলাদেশি প্রিমিয়াম মাল্টি-সার্ভিস প্ল্যাটফর্ম — অটো মোবাইল রিচার্জ, ড্রাইভ ও রেগুলার অফার, বিল পে, ই-কমার্স শপ, VIP মেম্বারশিপ, রেফার অ্যান্ড আর্ন ও পূর্ণাঙ্গ অ্যাডমিন কন্ট্রোল প্যানেল।

- **Primary Domain:** https://playxgroup.com *(www.playxgroup.com)*
- **Previous Domain:** https://payxmarket.cyou
- **Admin Panel:** https://playxgroup.com/admin
- **GitHub Repository:** https://github.com/anderson250j-cmyk/payx-mart (`main`)
- **Hosting & Database:** Cloudflare Pages (`payxmarket`) + Cloudflare Pages Functions + Cloudflare D1 (`payxmarket-db`)

---

## 🎨 ডিজাইন ও থিম

- **ইউজার প্যানেল (`index.html`):** Wine Maroon ও Deepened Gold থিম — মোবাইল-ফার্স্ট রেসপনসিভ লেআউট + পার্সিস্টেন্ট ডেস্কটপ সাইডবার।
- **অ্যাডমিন প্যানেল (`admin.html`):** Electric Purple + Obsidian Black 60 FPS থিম (`backdrop-blur` মুক্ত), ফিক্সড সাইডবার ও মোবাইল বটম ডক।
- **লোগো ও ব্র্যান্ডিং:** টপবার, মেনুবার ও সাইডবার লোগোতে `PayXGroup` এবং পেজ টাইটেলে `PayXGroup.com — One Platform. Endless Possibilities.`।
- **ভাষা ও ডার্ক মোড:** সম্পূর্ণ **বাংলা ↔ English** টগল ইঞ্জিন এবং ডার্ক/লাইট মোড সাপোর্ট।

---

## 📱 ইউজার প্যানেলের মূল ফিচারসমূহ (`index.html`)

1. **Google সাইন-ইন ও বাধ্যতামূলক লোকেশন গেট:**
   - Google Identity Services দিয়ে সরাসরি লগইন/সাইন-আপ (`HttpOnly` সেশন কুকি)।
   - ইউজারের **প্রোফাইল ছবি আপলোড**, প্রিভিউ ও এডিট/ডিলিট পপআপ।
   - স্মার্ট লোকেশন ক্যাপচার: প্রথমে GPS + Wi-Fi ফলব্যাক, ইন-অ্যাপ ব্রাউজারের জন্য `Chrome-এ খুলুন` বাটন এবং Cloudflare Edge IP (`request.cf`) অটো-লোকেশন ফলব্যাক।
2. **মোবাইল রিচার্জ ও লাইভ API অফারসমূহ:**
   - **SuccessTopUp Live API** ইন্টিগ্রেশন (GP, Robi, Airtel, Banglalink, Teletalk, Skitto, Brilliant, Alap — অটো অপারেটর ডিটেকশন ও প্লেসহোল্ডারসহ)।
   - **Drive Offers**, **Regular Packs**, **Combo Bundles** ও **Bill Pay**।
   - **Low-Balance Auto-Queue & Auto-Retry:** API ব্যালেন্স কম থাকলে অর্ডার `Pending`-এ থেকে যায় এবং ব্যালেন্স যোগ হলে স্বয়ংক্রিয়ভাবে সম্পন্ন হয়।
   - লাইভ **Offer Discount** ও **VIP ডিসকাউন্ট** সার্ভার-সাইড থেকে নিরাপদভাবে হিসাব হয়।
3. **ই-কমার্স শপ ও লাইভ অর্ডার ট্র্যাকিং:**
   - `Physical Product` ও `Digital Product` ক্যাটাগরি (ইমোজি বা আপলোড করা ছবিসহ)।
   - Wallet ও Cash on Delivery (COD) চেকআউট।
   - অর্ডার করার সাথে সাথেই **`Order Pending`** স্ট্যাটাস ও নোটিফিকেশন বেল আপডেট।
   - **`My Orders`**-এ **৫-ধাপের প্রগ্রেস ট্র্যাকার:** `Order Pending` → `Order In Process` → `Order In Transit` → `Assign For Delivery` → `Delivered`।
4. **রিয়েল-টাইম নোটিফিকেশন সেন্টার:**
   - সব হেডারে লাইভ আনরেড কাউন্টার ব্যাজ, অ্যাডমিনের পাঠানো স্ট্যাটাস আপডেট ও `সব পড়া হয়েছে` কন্ট্রোল।
5. **Premium VIP Membership ও Refer & Earn:**
   - VIP মেম্বারদের জন্য সব অফার ও শপে অ্যাডমিন-নির্ধারিত শতাংশ (%) ছাড়।
   - ইউনিক শিমারিং **Refer & Earn** টিকিট বাটন ও ডাইনামিক রেফার কোড/বোনাস মোডাল।
6. **সুসজ্জিত মেনু ও নেভিগেশন:**
   - **টপ বার (ডেস্কটপ ও সব পেজে একই ৫টি বাটন):** `Recharge`, `Game`, `AR Hub`, `Shop`, `Profile`।
   - **সাইডবার / ৩-লাইন ড্রয়ার:** `Main Menu`, `Wallet & Account`, `Settings & Security`, `Help & Legal` (এবং নিচে পিন করা `Logout`)।

---

## 🛠️ অ্যাডমিন প্যানেলের মূল ফিচারসমূহ (`admin.html`)

- **সাইডবার সেকশন:** `Main Management`, `Services & Commerce`, `Finance & Payouts`, `Content & UI`।
- **Dashboard Overview:** Cloudflare D1 থেকে রিয়েল-টাইম KPI ও সাম্প্রতিক অ্যাক্টিভিটি; **Super Admin** মেনুতে লাইভ ৩টি SuccessTopUp ব্যালেন্স (`Main`, `Drive`, `Bank`)।
- **User Management:** ডেস্কটপ টেবিল ও মোবাইল ১-লাইন ড্রয়ার, ইউজার অ্যাভাটার, VIP কন্ট্রোল, ব্যালেন্স অ্যাড/ডিডাক্ট, রোল/ব্লক/ডিলিট এবং **ইন-অ্যাপ ইন্টার‍্যাক্টিভ ম্যাপ (Leaflet + OpenStreetMap)** (ডটে ক্লিক করলে অ্যাকাউন্ট খোলার তারিখ ও ঠিকানা)।
- **Transactions & Balance Requests:** লাইভ রিসেলার API অর্ডার ডিসপ্যাচ/অটো-রিট্রাই, রিফান্ড সুরক্ষা ও অ্যাড মানি রিকোয়েস্ট অ্যাপ্রুভ/রিজেক্ট।
- **Live Offers & Discount:** Drive, Regular ও Bundle — সব লাইভ অফার দেখা এবং **Single / Multiple / All** সিলেক্ট করে `%` বা `৳` ডিসকাউন্ট সেট/রিমুভ।
- **Shop — Customer's Orders & Shop Products:**
  - ক্লিন ৫-কলাম সিঙ্গেল-লাইন ডেস্কটপ টেবিল (কলাম-বাই-কলাম এক্সপ্যান্ডেবল ড্রয়ার) ও ৪-পার্ট মোবাইল কার্ড ড্রয়ার।
  - ড্রয়ারের শুরুতে কাস্টমারের প্রোফাইল ছবি ও **`👑 VIP` / `Free`** ব্যাজ।
  - **৩-ক্লিক সেফ স্ট্যাটাস আপডেট** (স্ট্যাটাস পিল → ড্রয়ার ড্রপডাউন → `Save` → কনফার্মেশন পপআপ) যা সরাসরি ইউজারের নোটিফিকেশনে আপডেট পাঠায়।
  - `Shop Products` ট্যাবে `Physical Product` / `Digital Product` তৈরি/এডিট ও ডিভাইস থেকে ছবি আপলোড।
- **Notice Board, Auto Slider, Membership (VIP) ও Refer & Earn UI Editor:** সাইটের নোটিশ, হিরো স্লাইডার, VIP প্ল্যান ও রেফার কার্ড/মোডালের সব লেখা ও ইমোজি অ্যাডমিন প্যানেল থেকে লাইভ এডিটযোগ্য।

---

## 🗂️ প্রজেক্ট স্ট্রাকচার

```text
/storage/emulated/0/Abir project
├── index.html                        # মূল ইউজার প্যানেল (SPA)
├── admin.html                        # অ্যাডমিন কন্ট্রোল প্যানেল
├── lib/server.js                     # শেয়ার্ড সিকিউরিটি, D1 মাইগ্রেশন, ডিসকাউন্ট ও অটো-রিট্রাই হেল্পার
├── db/schema.sql                     # Cloudflare D1 ডাটাবেস স্কিমা
├── functions/api/
│   ├── bootstrap.js                  # পাবলিক লাইভ সেটিংস, স্লাইডার, বান্ডেল, প্রোডাক্ট ও অফার ডিসকাউন্ট
│   ├── notice.js                     # লাইভ নোটিশ এন্ডপয়েন্ট
│   ├── auth/[[action]].js            # Google/email auth, avatar, location (GPS + IP fallback)
│   ├── orders/[[action]].js          # লাইভ API অর্ডার, ডিসকাউন্ট ভেরিফিকেশন ও ইউজার নোটিফিকেশন
│   ├── shop/[[action]].js            # শপ চেকআউট (Wallet + COD) ও Order Pending নোটিফিকেশন
│   ├── wallet/[[action]].js          # VIP মেম্বারশিপ ও ওয়ালেট অ্যাকশন
│   ├── payment/[[action]].js         # অটো পেমেন্ট ও SMS Forwarder ওয়েবহুক
│   ├── successtopup/[[action]].js    # SuccessTopUp API প্রক্সি (পাবলিক drives, প্রোটেক্টেড ট্রানজেকশন)
│   └── admin/[[action]].js           # পূর্ণাঙ্গ অ্যাডমিন CRUD, লাইভ অফার, স্লাইডার ও শপ অর্ডার API
├── .github/workflows/deploy-cloudflare.yml
├── PROJECT_HOSTING_NOTES.md          # ডোমেইন, Cloudflare ও D1 নোট
└── README.md
```

---

## 🔐 সার্ভার সিকিউরিটি ও এনভায়রনমেন্ট ভ্যারিয়েবল

সব সংবেদনশীল সিক্রেট শুধুমাত্র **Cloudflare Pages Encrypted Environment Variables**-এ সংরক্ষিত (কখনোই GitHub বা ফ্রন্টএন্ডে নয়):
- `ADMIN_USERNAME`, `ADMIN_PASSWORD_SALT`, `ADMIN_PASSWORD_HASH`, `ADMIN_SESSION_SECRET`
- `SUCCESSTOPUP_KEY`, `SUCCESSTOPUP_SECRET`
- `PAYMENT_WEBHOOK_SECRET`
- D1 Binding: `DB` (`payxmarket-db`)

---

## 🚀 ডিপ্লয়মেন্ট ও লোকাল টেস্ট

### লাইভ ডিপ্লয় (Cloudflare Pages)
`main` ব্রাঞ্চে পুশ করলেই `.github/workflows/deploy-cloudflare.yml` স্বয়ংক্রিয়ভাবে Cloudflare Pages (`payxmarket`)-এ ডিপ্লয় করে:
```bash
git push origin main
```

### লোকাল স্ট্যাটিক প্রিভিউ (Termux)
```bash
python3 -m http.server 8080 --directory "/storage/emulated/0/Abir project"
```
এরপর ব্রাউজারে `http://localhost:8080` (ইউজার প্যানেল) অথবা `http://localhost:8080/admin.html` (অ্যাডমিন প্যানেল) ভিজিট করুন। *(API/D1 এন্ডপয়েন্টগুলো লাইভ Cloudflare Pages Functions-এ চলে।)*
