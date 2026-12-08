const crypto = require('node:crypto');
const { normalizeIban, isValidIban, maskIban } = require('../iban');
const { AppError } = require('../errors');

/**
 * Prestataire de paiement SIMULÉ (développement / démo).
 * Les soldes sont tenus dans SQLite ; tout est instantané.
 *
 * Interface commune des prestataires (voir aussi stripe.js) :
 *   name, kind ('form' | 'hosted')
 *   getAccount(user)                       -> { ready, canPay, canReceive, holder?, iban?, balance_cents? }
 *   linkAccount(user, { holder, iban })    (kind 'form')
 *   collectDeposit(loan, lender, ctx)      -> { status: 'succeeded' | 'redirect' | 'failed', url?, reason? }
 *   abandonDeposit(loan)
 *   disburse(loan, borrower)               -> verse le dépôt à l'emprunteur
 *   refundDeposit(loan)                    -> restitue le dépôt au prêteur
 *   collectRepayment(loan, borrower, ctx)  -> { status: 'succeeded' | 'processing' | 'failed', ref?, reason? }
 *   checkRepayment(loan)                   -> idem (pour les prélèvements asynchrones)
 *   payLender(loan, lender)                -> reverse le remboursement au prêteur
 */
function createSimulatedProvider(db, { startingBalanceCents = 100000 } = {}) {
  const accountOf = (userId) => db.prepare('SELECT * FROM bank_accounts WHERE user_id = ?').get(userId);
  const balance = (ref) => db.prepare('SELECT balance_cents FROM sim_accounts WHERE ref = ?').get(ref)?.balance_cents ?? 0;

  function debit(userId, cents) {
    const acc = accountOf(userId);
    if (!acc) return { ok: false, reason: 'Aucun compte relié' };
    if (balance(acc.provider_ref) < cents) return { ok: false, reason: 'Provision insuffisante' };
    db.prepare('UPDATE sim_accounts SET balance_cents = balance_cents - ? WHERE ref = ?').run(cents, acc.provider_ref);
    return { ok: true };
  }

  function credit(userId, cents) {
    const acc = accountOf(userId);
    if (!acc) throw new AppError(400, 'Aucun compte relié pour recevoir les fonds.');
    db.prepare('UPDATE sim_accounts SET balance_cents = balance_cents + ? WHERE ref = ?').run(cents, acc.provider_ref);
  }

  return {
    name: 'simulated',
    kind: 'form',

    async getAccount(user) {
      const acc = accountOf(user.id);
      if (!acc) return { ready: false, canPay: false, canReceive: false };
      return { ready: true, canPay: true, canReceive: true, holder: acc.holder, iban: acc.iban_masked, balance_cents: balance(acc.provider_ref) };
    },

    async linkAccount(user, { holder, iban }) {
      holder = String(holder || '').trim();
      if (!holder) throw new AppError(400, 'Le nom du titulaire est requis.');
      if (!isValidIban(iban)) throw new AppError(400, 'IBAN invalide.');
      if (accountOf(user.id)) throw new AppError(409, 'Un compte est déjà relié.');
      const clean = normalizeIban(iban);
      const ref = 'sim_' + crypto.randomBytes(8).toString('hex');
      db.prepare('INSERT INTO sim_accounts (ref, iban, balance_cents) VALUES (?, ?, ?)').run(ref, clean, startingBalanceCents);
      db.prepare('INSERT INTO bank_accounts (user_id, holder, iban_masked, provider_ref) VALUES (?, ?, ?, ?)')
        .run(user.id, holder, maskIban(clean), ref);
    },

    async collectDeposit(loan, lender) {
      const r = debit(lender.id, loan.amount_cents);
      return r.ok ? { status: 'succeeded', ref: 'sim_dep_' + loan.id } : { status: 'failed', reason: r.reason };
    },
    async abandonDeposit() {},
    async disburse(loan, borrower) { credit(borrower.id, loan.amount_cents); },
    async refundDeposit(loan) { credit(loan.lender_id, loan.amount_cents); },

    async collectRepayment(loan, borrower) {
      const r = debit(borrower.id, loan.amount_cents - loan.repaid_cents);
      return r.ok ? { status: 'succeeded', ref: 'sim_rep_' + loan.id } : { status: 'failed', reason: r.reason };
    },
    async checkRepayment() { return { status: 'processing' }; },
    async payLender(loan, lender) { credit(lender.id, loan.amount_cents - loan.repaid_cents); },

    /** Démo uniquement : fixer un solde. */
    setBalance(userId, cents) {
      const acc = accountOf(userId);
      if (!acc) throw new AppError(400, 'Aucun compte relié.');
      db.prepare('UPDATE sim_accounts SET balance_cents = ? WHERE ref = ?').run(cents, acc.provider_ref);
    },
  };
}

module.exports = { createSimulatedProvider };
