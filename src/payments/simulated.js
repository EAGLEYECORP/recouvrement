const crypto = require('node:crypto');
const { normalizeIban, isValidIban, maskIban } = require('../iban');
const { AppError } = require('../errors');

/**
 * Prestataire de paiement SIMULÉ (développement / démo).
 * Les soldes sont tenus dans la base Postgres ; tout est instantané.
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
  const accountOf = (userId) => db.get('SELECT * FROM bank_accounts WHERE user_id = ?', [userId]);
  const balance = async (ref) => (await db.get('SELECT balance_cents FROM sim_accounts WHERE ref = ?', [ref]))?.balance_cents ?? 0;

  async function debit(userId, cents) {
    const acc = await accountOf(userId);
    if (!acc) return { ok: false, reason: 'Aucun compte relié' };
    // Débit atomique : échoue si la provision est insuffisante
    const r = await db.run('UPDATE sim_accounts SET balance_cents = balance_cents - ? WHERE ref = ? AND balance_cents >= ?',
      [cents, acc.provider_ref, cents]);
    return r.changes === 1 ? { ok: true } : { ok: false, reason: 'Provision insuffisante' };
  }

  async function credit(userId, cents) {
    const acc = await accountOf(userId);
    if (!acc) throw new AppError(400, 'Aucun compte relié pour recevoir les fonds.');
    await db.run('UPDATE sim_accounts SET balance_cents = balance_cents + ? WHERE ref = ?', [cents, acc.provider_ref]);
  }

  return {
    name: 'simulated',
    kind: 'form',

    async getAccount(user) {
      const acc = await accountOf(user.id);
      if (!acc) return { ready: false, canPay: false, canReceive: false };
      return { ready: true, canPay: true, canReceive: true, holder: acc.holder, iban: acc.iban_masked, balance_cents: await balance(acc.provider_ref) };
    },

    async linkAccount(user, { holder, iban }) {
      holder = String(holder || '').trim().slice(0, 80);
      if (!holder) throw new AppError(400, 'Le nom du titulaire est requis.');
      if (!isValidIban(iban)) throw new AppError(400, 'IBAN invalide.');
      if (await accountOf(user.id)) throw new AppError(409, 'Un compte est déjà relié.');
      const clean = normalizeIban(iban);
      const ref = 'sim_' + crypto.randomBytes(8).toString('hex');
      await db.run('INSERT INTO sim_accounts (ref, iban, balance_cents) VALUES (?, ?, ?)', [ref, clean, startingBalanceCents]);
      const r = await db.run(`INSERT INTO bank_accounts (user_id, holder, iban_masked, provider_ref) VALUES (?, ?, ?, ?)
                              ON CONFLICT (user_id) DO NOTHING`, [user.id, holder, maskIban(clean), ref]);
      if (r.changes !== 1) throw new AppError(409, 'Un compte est déjà relié.');
    },

    async collectDeposit(loan, lender) {
      const r = await debit(lender.id, loan.amount_cents);
      return r.ok ? { status: 'succeeded', ref: 'sim_dep_' + loan.id } : { status: 'failed', reason: r.reason };
    },
    async abandonDeposit() {},
    async disburse(loan, borrower) { await credit(borrower.id, loan.amount_cents); },
    async refundDeposit(loan) { await credit(loan.lender_id, loan.amount_cents); },

    async collectRepayment(loan, borrower) {
      const r = await debit(borrower.id, loan.amount_cents - loan.repaid_cents);
      return r.ok ? { status: 'succeeded', ref: 'sim_rep_' + loan.id } : { status: 'failed', reason: r.reason };
    },
    async checkRepayment() { return { status: 'processing' }; },
    async payLender(loan, lender) { await credit(lender.id, loan.amount_cents - loan.repaid_cents); },

    /** Démo uniquement : fixer un solde. */
    async setBalance(userId, cents) {
      const acc = await accountOf(userId);
      if (!acc) throw new AppError(400, 'Aucun compte relié.');
      await db.run('UPDATE sim_accounts SET balance_cents = ? WHERE ref = ?', [cents, acc.provider_ref]);
    },
  };
}

module.exports = { createSimulatedProvider };
