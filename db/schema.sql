-- PayxMarket Production Schema (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  phone TEXT UNIQUE NOT NULL,
  email TEXT DEFAULT '',
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'Retailer',
  wallet_balance REAL NOT NULL DEFAULT 0,
  drive_balance REAL NOT NULL DEFAULT 0,
  reward_coins INTEGER NOT NULL DEFAULT 0,
  lifetime_spend REAL NOT NULL DEFAULT 0,
  avatar_url TEXT DEFAULT '',
  is_vip INTEGER NOT NULL DEFAULT 0,
  vip_expires_at TEXT DEFAULT '',
  location_lat REAL,
  location_lng REAL,
  location_address TEXT DEFAULT '',
  location_updated_at TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trx_id TEXT UNIQUE NOT NULL,
  user_id INTEGER,
  user_name TEXT DEFAULT '',
  user_phone TEXT DEFAULT '',
  target_number TEXT DEFAULT '',
  operator TEXT DEFAULT '',
  category TEXT NOT NULL DEFAULT 'recharge',
  title TEXT NOT NULL,
  tx_type TEXT NOT NULL DEFAULT 'debit',
  amount REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'Pending',
  api_response TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deposit_code TEXT UNIQUE NOT NULL,
  user_id INTEGER NOT NULL,
  user_name TEXT DEFAULT '',
  user_phone TEXT DEFAULT '',
  method TEXT NOT NULL,
  sender_number TEXT DEFAULT '',
  trx_id TEXT UNIQUE NOT NULL,
  amount REAL NOT NULL,
  target_balance TEXT NOT NULL DEFAULT 'main',
  status TEXT NOT NULL DEFAULT 'Pending',
  verified_by TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS sms_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  method TEXT NOT NULL,
  sender_number TEXT DEFAULT '',
  trx_id TEXT UNIQUE NOT NULL,
  amount REAL NOT NULL,
  raw_sms TEXT DEFAULT '',
  used INTEGER NOT NULL DEFAULT 0,
  used_by_deposit TEXT DEFAULT '',
  received_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bundles (
  id TEXT PRIMARY KEY,
  op TEXT NOT NULL DEFAULT 'সকল অপারেটর',
  title TEXT NOT NULL,
  price REAL NOT NULL,
  validity TEXT DEFAULT '৩০ দিন',
  cashback TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Physical Product',
  emoji TEXT DEFAULT '📦',
  image_url TEXT DEFAULT '',
  description TEXT DEFAULT '',
  price REAL NOT NULL,
  stock INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS device_locks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  device_token_hash TEXT DEFAULT '',
  device_fp_hash TEXT DEFAULT '',
  device_hw_hash TEXT DEFAULT '',
  signup_ip TEXT DEFAULT '',
  device_info TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS admin_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  trx_id TEXT DEFAULT '',
  user_name TEXT DEFAULT '',
  user_phone TEXT DEFAULT '',
  amount REAL DEFAULT 0,
  target_tab TEXT DEFAULT 'transactions',
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS referrals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  referrer_id INTEGER NOT NULL,
  referred_id INTEGER UNIQUE NOT NULL,
  referral_code TEXT NOT NULL,
  has_signed_up INTEGER NOT NULL DEFAULT 1,
  has_deposited INTEGER NOT NULL DEFAULT 0,
  has_recharged INTEGER NOT NULL DEFAULT 0,
  progress INTEGER NOT NULL DEFAULT 50,
  successful_recharges INTEGER NOT NULL DEFAULT 0,
  coins_earned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS referral_rewards_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trx_id TEXT UNIQUE NOT NULL,
  referral_id INTEGER NOT NULL,
  referrer_id INTEGER NOT NULL,
  referred_id INTEGER NOT NULL,
  amount REAL NOT NULL,
  coins INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tutorials (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL DEFAULT 'general',
  title TEXT NOT NULL,
  description TEXT DEFAULT '',
  video_url TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_tx_user ON transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_dep_user ON deposits(user_id);
CREATE INDEX IF NOT EXISTS idx_dep_status ON deposits(status);
CREATE INDEX IF NOT EXISTS idx_sms_trx ON sms_payments(trx_id);
CREATE INDEX IF NOT EXISTS idx_adm_notif_read ON admin_notifications(is_read, id);
CREATE INDEX IF NOT EXISTS idx_ref_referrer ON referrals(referrer_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ref_referred_uniq ON referrals(referred_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_dev_lock_token_uniq ON device_locks(device_token_hash) WHERE device_token_hash != '';
CREATE INDEX IF NOT EXISTS idx_dev_lock_fp ON device_locks(device_fp_hash);
CREATE INDEX IF NOT EXISTS idx_dev_lock_hw_ip ON device_locks(device_hw_hash, signup_ip);
CREATE INDEX IF NOT EXISTS idx_dev_lock_user ON device_locks(user_id);
