const crypto = require('node:crypto');

/**
 * Prestataire de paiement SIMULÉ.
 *
 * Il implémente la même interface qu'un vrai PSP (Stripe Connect, Mangopay,
 * Lemonway, GoCardless…) mais tient les soldes dans SQLite. Chaque compte
 * relié reçoit un solde de démonstration pour pouvoir tester le parcours.
 *
 * Interface attendue d'un prestataire :
 *   linkAccount({ holder, iban })        -> { ref }
 *   balance(ref)                         -> number (centimes)
 *   debit(ref, cents, label)             -> { ok: true } | { ok: false, reason }
 *   credit(ref, cents, label)            -> { ok: true }
 */
function createSimulatedProvider(db, { startingBalanceCents = 100000 } = {}) {
  return {
    name: 'simulated',

    linkAccount({ iban }) {
      const ref = 'sim_' + crypto.randomBytes(8).toString('hex');
      db.prepare('INSERT INTO sim_accounts (ref, iban, balance_cents) VALUES (?, ?, ?)')
        .run(ref, iban, startingBalanceCents);
      return { ref };
    },

    balance(ref) {
      const row = db.prepare('SELECT balance_cents FROM sim_accounts WHERE ref = ?').get(ref);
      return row ? row.balance_cents : 0;
    },

    debit(ref, cents) {
      const row = db.prepare('SELECT balance_cents FROM sim_accounts WHERE ref = ?').get(ref);
      if (!row) return { ok: false, reason: 'Compte introuvable' };
      if (row.balance_cents < cents) return { ok: false, reason: 'Provision insuffisante' };
      db.prepare('UPDATE sim_accounts SET balance_cents = balance_cents - ? WHERE ref = ?').run(cents, ref);
      return { ok: true };
    },

    credit(ref, cents) {
      db.prepare('UPDATE sim_accounts SET balance_cents = balance_cents + ? WHERE ref = ?').run(cents, ref);
      return { ok: true };
    },

    /** Uniquement pour la démo : ajuster un solde. */
    setBalance(ref, cents) {
      db.prepare('UPDATE sim_accounts SET balance_cents = ? WHERE ref = ?').run(cents, ref);
    },
  };
}

module.exports = { createSimulatedProvider };
