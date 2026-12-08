const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Compte bancaire relié par un utilisateur (référence opaque chez le prestataire de paiement)
CREATE TABLE IF NOT EXISTS bank_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  holder TEXT NOT NULL,
  iban_masked TEXT NOT NULL,
  provider_ref TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS loans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lender_id INTEGER NOT NULL REFERENCES users(id),
  borrower_email TEXT NOT NULL,
  borrower_id INTEGER REFERENCES users(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  escrow_cents INTEGER NOT NULL DEFAULT 0,
  repaid_cents INTEGER NOT NULL DEFAULT 0,
  due_date TEXT NOT NULL,
  note TEXT,
  -- awaiting_deposit | pending_borrower | disbursing | active | repayment_processing
  -- | late | repaid | cancelled | declined
  status TEXT NOT NULL,
  deposit_ref TEXT,        -- PSP : paiement du dépôt (ex. PaymentIntent Stripe)
  deposit_charge TEXT,     -- PSP : charge du dépôt (source des virements)
  deposit_session TEXT,    -- PSP : session de paiement hébergée
  repayment_ref TEXT,      -- PSP : prélèvement de remboursement en cours
  mandate_accepted_at TEXT,
  disbursed_at TEXT,
  repaid_at TEXT,
  last_attempt_date TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  loan_id INTEGER NOT NULL REFERENCES loans(id),
  -- deposit | disbursement | repayment | refund | failed_repayment
  type TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  message TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Profil Stripe d'un utilisateur : compte Connect (recevoir) + client/mandat SEPA (payer)
CREATE TABLE IF NOT EXISTS stripe_profiles (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  account_id TEXT,
  customer_id TEXT,
  payment_method_id TEXT,
  iban_masked TEXT
);

-- Comptes du prestataire de paiement SIMULÉ (remplacé par un vrai PSP en production)
CREATE TABLE IF NOT EXISTS sim_accounts (
  ref TEXT PRIMARY KEY,
  iban TEXT NOT NULL,
  balance_cents INTEGER NOT NULL
);
`;

function openDb(file) {
  if (file && file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file || ':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // Migration légère pour les bases créées avec la première version
  const cols = db.prepare('PRAGMA table_info(loans)').all().map((c) => c.name);
  for (const c of ['deposit_ref', 'deposit_charge', 'deposit_session', 'repayment_ref']) {
    if (!cols.includes(c)) db.exec(`ALTER TABLE loans ADD COLUMN ${c} TEXT`);
  }
  return db;
}

/** Exécute fn dans une transaction SQLite (tout ou rien). */
function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

module.exports = { openDb, tx };
