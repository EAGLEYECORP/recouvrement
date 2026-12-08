const { tx } = require('./db');
const { normalizeIban, isValidIban, maskIban } = require('./iban');

class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const euros = (cents) =>
  (cents / 100).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Logique métier des prêts.
 * `provider` : prestataire de paiement (voir payments/simulated.js).
 * `today()`  : renvoie la date du jour au format YYYY-MM-DD (injectable pour les tests).
 */
function createLoanService(db, provider, { today = () => new Date().toISOString().slice(0, 10) } = {}) {
  const q = {
    user: db.prepare('SELECT id, name, email FROM users WHERE id = ?'),
    userByEmail: db.prepare('SELECT id, name, email FROM users WHERE email = ?'),
    account: db.prepare('SELECT * FROM bank_accounts WHERE user_id = ?'),
    loan: db.prepare('SELECT * FROM loans WHERE id = ?'),
    notify: db.prepare('INSERT INTO notifications (user_id, message) VALUES (?, ?)'),
    txn: db.prepare('INSERT INTO transactions (loan_id, type, amount_cents, detail) VALUES (?, ?, ?, ?)'),
  };

  function notify(userId, message) {
    if (userId) q.notify.run(userId, message);
  }

  function requireAccount(userId, who = 'Vous') {
    const acc = q.account.get(userId);
    if (!acc) throw new AppError(400, `${who} devez d'abord relier un compte bancaire.`);
    return acc;
  }

  function requireLoan(id) {
    const loan = q.loan.get(Number(id));
    if (!loan) throw new AppError(404, 'Prêt introuvable.');
    return loan;
  }

  // ---------------------------------------------------------------- comptes

  function linkBankAccount(userId, { holder, iban }) {
    holder = String(holder || '').trim();
    if (!holder) throw new AppError(400, 'Le nom du titulaire est requis.');
    if (!isValidIban(iban)) throw new AppError(400, 'IBAN invalide.');
    if (q.account.get(userId)) throw new AppError(409, 'Un compte est déjà relié.');
    const clean = normalizeIban(iban);
    return tx(db, () => {
      const { ref } = provider.linkAccount({ holder, iban: clean });
      db.prepare('INSERT INTO bank_accounts (user_id, holder, iban_masked, provider_ref) VALUES (?, ?, ?, ?)')
        .run(userId, holder, maskIban(clean), ref);
      return getAccount(userId);
    });
  }

  function getAccount(userId) {
    const acc = q.account.get(userId);
    if (!acc) return null;
    return {
      holder: acc.holder,
      iban: acc.iban_masked,
      balance_cents: provider.balance(acc.provider_ref),
      provider: provider.name,
    };
  }

  // ---------------------------------------------------------------- prêts

  /** Le prêteur crée le prêt et dépose immédiatement les fonds sur le compte séquestre. */
  function createLoan(lenderId, { borrowerEmail, amountCents, dueDate, note }) {
    const lender = q.user.get(lenderId);
    const email = String(borrowerEmail || '').trim().toLowerCase();
    amountCents = Math.round(Number(amountCents));

    if (!email.includes('@')) throw new AppError(400, "L'e-mail de l'ami est invalide.");
    if (email === lender.email) throw new AppError(400, 'Vous ne pouvez pas vous prêter à vous-même.');
    if (!Number.isInteger(amountCents) || amountCents <= 0) throw new AppError(400, 'Montant invalide.');
    if (amountCents > 10_000_00) throw new AppError(400, 'Montant maximum : 10 000 €.');
    if (!ISO_DATE.test(String(dueDate || ''))) throw new AppError(400, "Date d'échéance invalide.");
    if (dueDate <= today()) throw new AppError(400, "La date d'échéance doit être dans le futur.");

    const acc = requireAccount(lenderId);

    return tx(db, () => {
      const debit = provider.debit(acc.provider_ref, amountCents, 'Dépôt prêt entre amis');
      if (!debit.ok) throw new AppError(402, `Dépôt impossible : ${debit.reason}.`);

      const borrower = q.userByEmail.get(email);
      const { lastInsertRowid } = db.prepare(`
        INSERT INTO loans (lender_id, borrower_email, borrower_id, amount_cents, escrow_cents, due_date, note, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_borrower')`)
        .run(lenderId, email, borrower ? borrower.id : null, amountCents, amountCents, dueDate,
          note ? String(note).slice(0, 280) : null);
      const loanId = Number(lastInsertRowid);

      q.txn.run(loanId, 'deposit', amountCents, `Dépôt de ${lender.name} sur le compte séquestre`);
      notify(borrower?.id,
        `${lender.name} vous prête ${euros(amountCents)}. Reliez votre compte et acceptez pour recevoir l'argent.`);
      return getLoan(loanId, lenderId);
    });
  }

  /** L'emprunteur accepte : mandat de prélèvement automatique à l'échéance + versement des fonds. */
  function acceptLoan(borrowerId, loanId) {
    const borrower = q.user.get(borrowerId);
    const loan = requireLoan(loanId);
    if (loan.borrower_email !== borrower.email) throw new AppError(403, "Ce prêt ne vous est pas destiné.");
    if (loan.status !== 'pending_borrower') throw new AppError(409, 'Ce prêt a déjà été traité.');
    const acc = requireAccount(borrowerId);

    return tx(db, () => {
      provider.credit(acc.provider_ref, loan.escrow_cents, 'Versement prêt entre amis');
      db.prepare(`UPDATE loans SET status = 'active', borrower_id = ?, escrow_cents = 0,
                  mandate_accepted_at = datetime('now'), disbursed_at = datetime('now') WHERE id = ?`)
        .run(borrowerId, loan.id);
      q.txn.run(loan.id, 'disbursement', loan.escrow_cents, `Versé à ${borrower.name}`);
      notify(loan.lender_id,
        `${borrower.name} a accepté votre prêt de ${euros(loan.amount_cents)}. Remboursement automatique le ${frDate(loan.due_date)}.`);
      return getLoan(loan.id, borrowerId);
    });
  }

  function declineLoan(borrowerId, loanId) {
    const borrower = q.user.get(borrowerId);
    const loan = requireLoan(loanId);
    if (loan.borrower_email !== borrower.email) throw new AppError(403, "Ce prêt ne vous est pas destiné.");
    if (loan.status !== 'pending_borrower') throw new AppError(409, 'Ce prêt a déjà été traité.');
    return refundToLender(loan, 'declined', `${borrower.name} a refusé le prêt. Les fonds vous ont été restitués.`, borrowerId);
  }

  function cancelLoan(lenderId, loanId) {
    const loan = requireLoan(loanId);
    if (loan.lender_id !== lenderId) throw new AppError(403, "Vous n'êtes pas le prêteur.");
    if (loan.status !== 'pending_borrower') throw new AppError(409, "Le prêt ne peut plus être annulé : l'argent a été versé.");
    const r = refundToLender(loan, 'cancelled', null, lenderId);
    if (loan.borrower_id) notify(loan.borrower_id, `Le prêt de ${euros(loan.amount_cents)} a été annulé par le prêteur.`);
    return r;
  }

  function refundToLender(loan, status, message, viewerId) {
    const acc = requireAccount(loan.lender_id, 'Le prêteur');
    return tx(db, () => {
      provider.credit(acc.provider_ref, loan.escrow_cents, 'Remboursement dépôt');
      db.prepare('UPDATE loans SET status = ?, escrow_cents = 0 WHERE id = ?').run(status, loan.id);
      q.txn.run(loan.id, 'refund', loan.escrow_cents, 'Dépôt restitué au prêteur');
      if (message) notify(loan.lender_id, message);
      return getLoan(loan.id, viewerId);
    });
  }

  /**
   * Tente de prélever l'emprunteur et de créditer le prêteur.
   * Utilisé par le planificateur (à l'échéance) et par le remboursement anticipé.
   */
  function attemptRepayment(loan, { manual = false } = {}) {
    const borrower = q.user.get(loan.borrower_id);
    const lender = q.user.get(loan.lender_id);
    const bAcc = q.account.get(loan.borrower_id);
    const lAcc = q.account.get(loan.lender_id);
    const due = loan.amount_cents - loan.repaid_cents;
    const day = today();

    return tx(db, () => {
      const debit = bAcc ? provider.debit(bAcc.provider_ref, due, 'Remboursement prêt entre amis')
        : { ok: false, reason: 'Aucun compte relié' };

      if (!debit.ok) {
        db.prepare(`UPDATE loans SET status = 'late', attempts = attempts + 1, last_attempt_date = ? WHERE id = ?`)
          .run(day, loan.id);
        q.txn.run(loan.id, 'failed_repayment', due, debit.reason);
        if (!manual) {
          notify(borrower.id,
            `Le virement automatique de ${euros(due)} vers ${lender.name} a échoué (${debit.reason}). Nouvel essai demain — pensez à approvisionner votre compte 🙏`);
          notify(lender.id,
            `Le remboursement de ${borrower.name} (${euros(due)}) n'a pas pu être prélevé aujourd'hui. Nouvel essai automatique demain.`);
        }
        return { ok: false, reason: debit.reason };
      }

      provider.credit(lAcc.provider_ref, due, 'Remboursement prêt entre amis');
      db.prepare(`UPDATE loans SET status = 'repaid', repaid_cents = amount_cents, repaid_at = datetime('now'),
                  attempts = attempts + 1, last_attempt_date = ? WHERE id = ?`).run(day, loan.id);
      q.txn.run(loan.id, 'repayment', due,
        manual ? `Remboursement anticipé de ${borrower.name}` : `Virement automatique du ${frDate(day)}`);
      notify(lender.id, `💸 ${borrower.name} vous a remboursé ${euros(due)}. Prêt soldé !`);
      notify(borrower.id, `✅ Votre remboursement de ${euros(due)} à ${lender.name} a été effectué. Prêt soldé.`);
      return { ok: true };
    });
  }

  function repayNow(borrowerId, loanId) {
    const loan = requireLoan(loanId);
    if (loan.borrower_id !== borrowerId) throw new AppError(403, "Vous n'êtes pas l'emprunteur.");
    if (!['active', 'late'].includes(loan.status)) throw new AppError(409, 'Ce prêt ne peut pas être remboursé.');
    const r = attemptRepayment(loan, { manual: true });
    if (!r.ok) throw new AppError(402, `Remboursement impossible : ${r.reason}.`);
    return getLoan(loan.id, borrowerId);
  }

  /** Appelé par le planificateur : prélève tous les prêts arrivés à échéance (1 tentative / jour). */
  function runDueRepayments() {
    const day = today();
    const due = db.prepare(`
      SELECT * FROM loans
      WHERE status IN ('active', 'late') AND due_date <= ?
        AND (last_attempt_date IS NULL OR last_attempt_date < ?)`).all(day, day);
    const results = due.map((loan) => ({ loanId: loan.id, ...attemptRepayment(loan) }));
    return { date: day, processed: results.length, results };
  }

  // ---------------------------------------------------------------- lecture

  function decorate(loan, viewerId) {
    const lender = q.user.get(loan.lender_id);
    const borrower = loan.borrower_id ? q.user.get(loan.borrower_id) : q.userByEmail.get(loan.borrower_email);
    return {
      ...loan,
      role: loan.lender_id === viewerId ? 'lender' : 'borrower',
      lender: { name: lender.name, email: lender.email },
      borrower: borrower ? { name: borrower.name, email: borrower.email } : { name: null, email: loan.borrower_email },
      transactions: db.prepare('SELECT type, amount_cents, detail, created_at FROM transactions WHERE loan_id = ? ORDER BY id').all(loan.id),
    };
  }

  function getLoan(loanId, viewerId) {
    const loan = requireLoan(loanId);
    const viewer = q.user.get(viewerId);
    if (loan.lender_id !== viewerId && loan.borrower_email !== viewer.email) throw new AppError(403, 'Accès refusé.');
    return decorate(loan, viewerId);
  }

  function listLoans(userId) {
    const user = q.user.get(userId);
    const rows = db.prepare('SELECT * FROM loans WHERE lender_id = ? OR borrower_email = ? ORDER BY id DESC')
      .all(userId, user.email);
    return rows.map((l) => decorate(l, userId));
  }

  return {
    linkBankAccount, getAccount,
    createLoan, acceptLoan, declineLoan, cancelLoan, repayNow,
    runDueRepayments, getLoan, listLoans,
  };
}

function frDate(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

module.exports = { createLoanService, AppError };
