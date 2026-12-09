/**
 * Accès base de données — PostgreSQL.
 *   • Production : DATABASE_URL (ex. Supabase) via `pg`.
 *   • Développement / tests : PGlite (vrai Postgres en WebAssembly), en mémoire ou dans un dossier.
 *
 * Interface : db.all(sql, params), db.get(sql, params), db.run(sql, params) -> { changes, row }
 * Les requêtes peuvent utiliser `?` comme marqueur de paramètre (converti en $1, $2…).
 */

// Horodatage texte UTC « YYYY-MM-DD HH:MM:SS » (format attendu par l'interface)
const NOW = `to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT ${NOW}
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT ${NOW}
);

-- Compte bancaire relié (prestataire simulé)
CREATE TABLE IF NOT EXISTS bank_accounts (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  holder TEXT NOT NULL,
  iban_masked TEXT NOT NULL,
  provider_ref TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT ${NOW}
);

CREATE TABLE IF NOT EXISTS loans (
  id SERIAL PRIMARY KEY,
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
  deposit_ref TEXT,
  deposit_charge TEXT,
  deposit_session TEXT,
  repayment_ref TEXT,
  mandate_accepted_at TEXT,
  disbursed_at TEXT,
  repaid_at TEXT,
  last_attempt_date TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT ${NOW}
);
CREATE INDEX IF NOT EXISTS loans_borrower_email ON loans (borrower_email);
CREATE INDEX IF NOT EXISTS loans_status_due ON loans (status, due_date);

CREATE TABLE IF NOT EXISTS transactions (
  id SERIAL PRIMARY KEY,
  loan_id INTEGER NOT NULL REFERENCES loans(id),
  type TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT ${NOW}
);

CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  message TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT ${NOW}
);

-- Profil Stripe : compte Connect (recevoir) + client/mandat SEPA (payer)
CREATE TABLE IF NOT EXISTS stripe_profiles (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  account_id TEXT,
  customer_id TEXT,
  payment_method_id TEXT,
  iban_masked TEXT
);

-- Comptes du prestataire SIMULÉ (démo)
CREATE TABLE IF NOT EXISTS sim_accounts (
  ref TEXT PRIMARY KEY,
  iban TEXT NOT NULL,
  balance_cents INTEGER NOT NULL
);
`;

/** Convertit les `?` en `$1, $2…` (aucune de nos requêtes ne contient de `?` littéral). */
function toPg(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

function wrap(queryFn, close) {
  const query = (sql, params = []) => queryFn(toPg(sql), params);
  return {
    NOW,
    async all(sql, params) { return (await query(sql, params)).rows; },
    async get(sql, params) { return (await query(sql, params)).rows[0]; },
    async run(sql, params) {
      const r = await query(sql, params);
      return { changes: r.rowCount ?? r.affectedRows ?? 0, row: r.rows?.[0] };
    },
    async exec(sql) { return queryFn(sql); },
    close,
  };
}

/**
 * openDb({ url })     -> Postgres distant (pool `pg`)
 * openDb({ dir })     -> PGlite persistant dans un dossier
 * openDb()            -> PGlite en mémoire (tests)
 */
async function openDb({ url, dir, max = 5 } = {}) {
  let db;
  if (url) {
    const { Pool } = require('pg');
    const local = /localhost|127\.0\.0\.1/.test(url);
    const pool = new Pool({ connectionString: url, max, ssl: local ? false : { rejectUnauthorized: false } });
    db = wrap((sql, params) => pool.query(sql, params), () => pool.end());
  } else {
    // Nom dynamique : les bundlers serverless n'embarquent pas PGlite (dev/tests uniquement)
    const pgliteModule = '@electric-sql/pglite';
    const { PGlite } = require(pgliteModule);
    const lite = dir ? new PGlite(dir) : new PGlite();
    await lite.waitReady;
    db = wrap(async (sql, params) => {
      if (!params) { await lite.exec(sql); return { rows: [], rowCount: 0 }; }
      const r = await lite.query(sql, params);
      return { rows: r.rows, rowCount: r.affectedRows ?? 0 };
    }, () => lite.close());
  }
  await db.exec(SCHEMA);
  return db;
}

module.exports = { openDb, NOW };
