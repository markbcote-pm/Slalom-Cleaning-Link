import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bookings (
  uid TEXT PRIMARY KEY,
  check_in TEXT NOT NULL,
  check_out TEXT NOT NULL,
  summary TEXT,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'active',          -- active | cancelled
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cleanings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_uid TEXT UNIQUE,                        -- null for days added by hand
  source TEXT NOT NULL,                           -- airbnb | manual
  date TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL,                           -- awaiting_approval | approved | declined | cancelled | completed | paid
  approval_token TEXT UNIQUE,
  approved_by TEXT,
  approved_at TEXT,
  group_notified_at TEXT,                         -- last time the shared text heard about this cleaning
  group_known_date TEXT,                          -- the date the shared text currently believes
  amount_cents INTEGER,
  paid_at TEXT,
  paid_method TEXT,
  paid_by TEXT,
  sequence INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS group_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cleaning_id INTEGER NOT NULL,
  kind TEXT NOT NULL,                             -- confirmed | added | moved | cancelled | custom
  body TEXT NOT NULL,
  status TEXT NOT NULL,                           -- pending | sent | skipped | superseded
  token TEXT UNIQUE NOT NULL,
  decided_by TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cleaning_id INTEGER,
  stage TEXT NOT NULL,
  detail TEXT,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,                          -- sms | email | group
  to_addr TEXT,
  subject TEXT,
  body TEXT NOT NULL,
  status TEXT NOT NULL,                           -- sent | dry_run | failed
  error TEXT,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,                               -- when the text was sent
  author TEXT,
  phone TEXT,
  body TEXT NOT NULL,
  source TEXT NOT NULL,                           -- group | sms | manual
  cleaning_id INTEGER,                            -- the cleaning it's about
  booking_uid TEXT,                               -- the stay before that cleaning
  tags TEXT,                                      -- supplies, condition
  followup TEXT,                                  -- open | done (Airbnb follow-up on that stay)
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  note_id INTEGER,
  cleaning_id INTEGER,
  status TEXT NOT NULL,                           -- open | done
  created_by TEXT,
  created_at TEXT NOT NULL,
  done_at TEXT,
  done_by TEXT
);
-- Payment texts from the group ("done, $140" / "paid") the app couldn't tie to one cleaning.
CREATE TABLE IF NOT EXISTS text_matches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id INTEGER,
  kind TEXT NOT NULL,                             -- done | paid
  body TEXT NOT NULL,
  author TEXT,
  amount_cents INTEGER,
  method TEXT,
  at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',         -- pending | applied | dismissed
  cleaning_ids TEXT,                              -- what it was applied to, comma separated
  decided_by TEXT,
  created_at TEXT NOT NULL
);
-- Photos the cleaner sent after a cleaning, saved to share with the next guest.
CREATE TABLE IF NOT EXISTS photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cleaning_id INTEGER NOT NULL,
  file TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  added_by TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
-- The rental as a business: money in and out, counted on the day it moved (cash basis).
-- Cleaner payments stay on the cleanings table and are added in as expenses when reporting.
CREATE TABLE IF NOT EXISTS money (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,                             -- income | expense
  date TEXT NOT NULL,                             -- YYYY-MM-DD the money came in or went out
  amount_cents INTEGER NOT NULL,                  -- income: what you received; expense: what you paid
  fee_cents INTEGER,                              -- income only: Airbnb's host fee taken out before the payout
  category TEXT NOT NULL,
  party TEXT,                                     -- who paid you, or who you paid
  booking_uid TEXT,                               -- the stay this income is for
  note TEXT,
  method TEXT,
  paid_by TEXT,                                   -- Mark or Danielle
  source TEXT NOT NULL DEFAULT 'manual',          -- manual | airbnb_csv | airbnb_pdf
  ext_ref TEXT UNIQUE,                            -- Airbnb import key, so re-importing doesn't double count
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- City lodging tax (TOT) returns, one per quarter ('2026-Q4'). Amounts are worked out from the money
-- and bookings tables; these columns hold only what was typed in by hand, the city's form, and the payment.
CREATE TABLE IF NOT EXISTS tot_returns (
  period TEXT PRIMARY KEY,
  gross_cents INTEGER,                            -- Line 1 typed in by hand (NULL = from income)
  ded30_cents INTEGER, dedfed_cents INTEGER, dedother_cents INTEGER,
  nights1 INTEGER, nights2 INTEGER, nights3 INTEGER, -- typed in by hand (NULL = from the calendar)
  note TEXT,
  template_file TEXT,                             -- the city's PDF for this quarter, under DATA_DIR/tot
  template_by TEXT,
  paid_on TEXT, paid_cents INTEGER, method TEXT, confirmation TEXT, paid_by TEXT,
  money_id INTEGER,                               -- the matching expense on Payments
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Airbnb's booking emails, read from the owner's Gmail (gmailsync.js): what each guest paid.
CREATE TABLE IF NOT EXISTS airbnb_reservations (
  code TEXT PRIMARY KEY,                          -- confirmation code, e.g. HMABCD1234
  guest_name TEXT, check_in TEXT, check_out TEXT, nights INTEGER,
  guest_paid_cents INTEGER,                       -- the guest's total, as the booking email shows it
  guest_fee_cents INTEGER,                        -- Airbnb's guest service fee (0 with host-only fees)
  host_fee_cents INTEGER, host_rate REAL, payout_cents INTEGER,
  status TEXT NOT NULL DEFAULT 'confirmed',       -- confirmed | paid | cancelled
  booked_at TEXT, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS gmail_seen (msg_id TEXT PRIMARY KEY, kind TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  money_id INTEGER,                               -- an expense or income entry
  cleaning_id INTEGER,                            -- or a cleaner payment
  file TEXT NOT NULL,                             -- stored under DATA_DIR/receipts
  name TEXT,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL
);
`;

export function openDb(config) {
  let file = config.dbFile;
  if (!file) {
    fs.mkdirSync(config.dataDir, { recursive: true });
    file = path.join(config.dataDir, 'cleaning.db');
  }
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // Migrations for databases created by earlier versions
  const cols = db.prepare('PRAGMA table_info(bookings)').all().map(c => c.name);
  if (!cols.includes('guest_name')) db.exec('ALTER TABLE bookings ADD COLUMN guest_name TEXT');
  if (!cols.includes('source')) db.exec("ALTER TABLE bookings ADD COLUMN source TEXT NOT NULL DEFAULT 'airbnb'");  // airbnb | personal
  // Cleaner confirmation: set when Mark marks that Jenn said yes, or when a cleaning was
  // arranged with her directly. Older arranged cleanings are backfilled from their history.
  const ccols = db.prepare('PRAGMA table_info(cleanings)').all().map(c => c.name);
  if (!ccols.includes('paid_by')) db.exec('ALTER TABLE cleanings ADD COLUMN paid_by TEXT');  // Mark or Danielle
  if (!ccols.includes('photos_token')) db.exec('ALTER TABLE cleanings ADD COLUMN photos_token TEXT');  // secret link to share photos with a guest
  if (!ccols.includes('cleaner_confirmed_at')) {
    db.exec('ALTER TABLE cleanings ADD COLUMN cleaner_confirmed_at TEXT');
    db.exec(`UPDATE cleanings SET cleaner_confirmed_at = updated_at WHERE group_known_date = date AND id IN
      (SELECT cleaning_id FROM events WHERE stage = 'Cleaner texted' AND detail LIKE 'Arranged directly%')`);
  }
  return db;
}

export function tx(db, fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}
