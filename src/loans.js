const { AppError } = require('./errors');

const euros = (cents) =>
  (cents / 100).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const OPEN = ['awaiting_deposit', 'pending_borrower', 'disbursing', 'active', 'repayment_processing', 'late'];

function frDate(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

/**
 * Logique métier des prêts (machine à états).
 *
 *   awaiting_deposit ──dépôt payé──▶ pending_borrower ──accepte──▶ disbursing ──▶ active
 *        │                               │                                       │ échéance
 *        └─▶ cancelled           cancelled / declined (dépôt restitué)            ▼
 *                                                     late ◀──échec── repayment_processing ──▶ repaid
 *                                                      └──────── nouvel essai le lendemain ──┘
 *
 * Les transitions passent par des UPDATE conditionnels (« claim ») : deux requêtes
 * concurrentes ne peuvent pas déclencher deux fois le même mouvement d'argent.
 */
function createLoanService(db, provider, { today = () => new Date().toISOString().slice(0, 10) } = {}) {
  const q = {
    user: db.prepare('SELECT id, name, email FROM users WHERE id = ?'),
    userByEmail: db.prepare('SELECT id, name, email FROM users WHERE email = ?'),
    loan: db.prepare('SELECT * FROM loans WHERE id = ?'),
    notify: db.prepare('INSERT INTO notifications (user_id, message) VALUES (?, ?)'),
    txn: db.prepare('INSERT INTO transactions (loan_id, type, amount_cents, detail) VALUES (?, ?, ?, ?)'),
  };

  const notify = (userId, message) => { if (userId) q.notify.run(userId, message); };

  function requireLoan(id) {
    const loan = q.loan.get(Number(id));
    if (!loan) throw new AppError(404, 'Prêt introuvable.');
    return loan;
  }

  /** Passe le prêt de `from` à `to` si (et seulement si) il est encore dans l'état `from`. */
  function claim(id, from, to, extra = '', params = []) {
    const froms = [].concat(from);
    const r = db.prepare(`UPDATE loans SET status = ?${extra ? ', ' + extra : ''}
                          WHERE id = ? AND status IN (${froms.map(() => '?').join(',')})`).run(to, ...params, id, ...froms);
    return r.changes === 1;
  }

  async function requireReady(user, who = 'Vous') {
    const acc = await provider.getAccount(user);
    if (!acc.ready) throw new AppError(400, `${who} devez d'abord relier votre compte bancaire.`);
    return acc;
  }

  // ---------------------------------------------------------------- dépôt

  /** Le prêteur crée le prêt et dépose les fonds (séquestre). */
  async function createLoan(lenderId, { borrowerEmail, amountCents, dueDate, note }, ctx = {}) {
    const lender = q.user.get(lenderId);
    const email = String(borrowerEmail || '').trim().toLowerCase();
    amountCents = Math.round(Number(amountCents));

    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AppError(400, "L'e-mail de l'ami est invalide.");
    if (email === lender.email) throw new AppError(400, 'Vous ne pouvez pas vous prêter à vous-même.');
    if (!Number.isInteger(amountCents) || amountCents < 100) throw new AppError(400, 'Montant invalide (1 € minimum).');
    if (amountCents > 10_000_00) throw new AppError(400, 'Montant maximum : 10 000 €.');
    if (!ISO_DATE.test(String(dueDate || ''))) throw new AppError(400, "Date d'échéance invalide.");
    if (dueDate <= today()) throw new AppError(400, "La date d'échéance doit être dans le futur.");
    await requireReady(lender);

    const borrower = q.userByEmail.get(email);
    const { lastInsertRowid } = db.prepare(`
      INSERT INTO loans (lender_id, borrower_email, borrower_id, amount_cents, due_date, note, status)
      VALUES (?, ?, ?, ?, ?, ?, 'awaiting_deposit')`)
      .run(lenderId, email, borrower ? borrower.id : null, amountCents, dueDate, note ? String(note).slice(0, 280) : null);
    const loan = q.loan.get(Number(lastInsertRowid));

    let r;
    try {
      r = await provider.collectDeposit(loan, lender, ctx);
    } catch (e) {
      db.prepare('DELETE FROM loans WHERE id = ?').run(loan.id);
      throw e;
    }
    if (r.status === 'failed') {
      db.prepare('DELETE FROM loans WHERE id = ?').run(loan.id);
      throw new AppError(402, `Dépôt impossible : ${r.reason}.`);
    }
    if (r.status === 'succeeded') markDeposited(loan.id, { ref: r.ref, charge: r.charge });
    if (r.status === 'redirect') db.prepare('UPDATE loans SET deposit_session = ? WHERE id = ?').run(r.session || null, loan.id);
    return { loan: getLoan(loan.id, lenderId), redirectUrl: r.status === 'redirect' ? r.url : null };
  }

  /** Dépôt confirmé par le prestataire (immédiat ou via webhook). Idempotent. */
  function markDeposited(loanId, { ref, charge } = {}) {
    const loan = requireLoan(loanId);
    if (!claim(loan.id, 'awaiting_deposit', 'pending_borrower',
      'escrow_cents = amount_cents, deposit_ref = ?, deposit_charge = ?', [ref || null, charge || null])) {
      return false;
    }
    const lender = q.user.get(loan.lender_id);
    q.txn.run(loan.id, 'deposit', loan.amount_cents, `Dépôt de ${lender.name} sur le compte séquestre`);
    notify(loan.borrower_id,
      `${lender.name} vous prête ${euros(loan.amount_cents)}. Reliez votre compte et acceptez pour recevoir l'argent.`);
    notify(loan.lender_id, `Dépôt de ${euros(loan.amount_cents)} confirmé. Votre ami a été prévenu.`);
    return true;
  }

  function markDepositFailed(loanId, reason) {
    const loan = requireLoan(loanId);
    if (!claim(loan.id, 'awaiting_deposit', 'cancelled')) return false;
    notify(loan.lender_id, `Le dépôt de ${euros(loan.amount_cents)} n'a pas abouti (${reason}). Le prêt est annulé.`);
    return true;
  }

  // ---------------------------------------------------------------- acceptation

  /** L'emprunteur accepte le mandat de remboursement automatique et reçoit les fonds. */
  async function acceptLoan(borrowerId, loanId) {
    const borrower = q.user.get(borrowerId);
    const loan = requireLoan(loanId);
    if (loan.borrower_email !== borrower.email) throw new AppError(403, 'Ce prêt ne vous est pas destiné.');
    if (loan.status !== 'pending_borrower') throw new AppError(409, 'Ce prêt a déjà été traité.');
    await requireReady(borrower);

    if (!claim(loan.id, 'pending_borrower', 'disbursing', 'borrower_id = ?', [borrowerId])) {
      throw new AppError(409, 'Ce prêt est déjà en cours de traitement.');
    }
    try {
      await provider.disburse(loan, borrower);
    } catch (e) {
      claim(loan.id, 'disbursing', 'pending_borrower');
      throw e;
    }
    claim(loan.id, 'disbursing', 'active', "escrow_cents = 0, mandate_accepted_at = datetime('now'), disbursed_at = datetime('now')");
    q.txn.run(loan.id, 'disbursement', loan.amount_cents, `Versé à ${borrower.name}`);
    notify(loan.lender_id,
      `${borrower.name} a accepté votre prêt de ${euros(loan.amount_cents)}. Remboursement automatique le ${frDate(loan.due_date)}.`);
    return getLoan(loan.id, borrowerId);
  }

  async function declineLoan(borrowerId, loanId) {
    const borrower = q.user.get(borrowerId);
    const loan = requireLoan(loanId);
    if (loan.borrower_email !== borrower.email) throw new AppError(403, 'Ce prêt ne vous est pas destiné.');
    await refund(loan, 'declined');
    notify(loan.lender_id, `${borrower.name} a refusé le prêt. Les fonds vous sont restitués.`);
    return getLoan(loan.id, borrowerId);
  }

  async function cancelLoan(lenderId, loanId) {
    const loan = requireLoan(loanId);
    if (loan.lender_id !== lenderId) throw new AppError(403, "Vous n'êtes pas le prêteur.");
    if (loan.status === 'awaiting_deposit') {
      if (!claim(loan.id, 'awaiting_deposit', 'cancelled')) throw new AppError(409, 'Ce prêt a déjà été traité.');
      await provider.abandonDeposit(loan);
      return getLoan(loan.id, lenderId);
    }
    await refund(loan, 'cancelled');
    notify(loan.borrower_id, `Le prêt de ${euros(loan.amount_cents)} a été annulé par le prêteur.`);
    return getLoan(loan.id, lenderId);
  }

  async function refund(loan, status) {
    if (!claim(loan.id, 'pending_borrower', status)) {
      throw new AppError(409, "Ce prêt ne peut plus être annulé : l'argent a déjà été versé.");
    }
    try {
      await provider.refundDeposit(loan);
    } catch (e) {
      claim(loan.id, status, 'pending_borrower');
      throw e;
    }
    db.prepare('UPDATE loans SET escrow_cents = 0 WHERE id = ?').run(loan.id);
    q.txn.run(loan.id, 'refund', loan.amount_cents, 'Dépôt restitué au prêteur');
  }

  // ---------------------------------------------------------------- remboursement

  async function attemptRepayment(loanId, { manual = false } = {}) {
    const day = today();
    if (!claim(loanId, ['active', 'late'], 'repayment_processing', 'attempts = attempts + 1, last_attempt_date = ?', [day])) {
      return { status: 'skipped' };
    }
    const loan = requireLoan(loanId);
    const borrower = q.user.get(loan.borrower_id);
    let r;
    try {
      r = await provider.collectRepayment(loan, borrower, { attempt: loan.attempts });
    } catch (e) {
      r = { status: 'failed', reason: 'Erreur du prestataire de paiement' };
      console.error('[remboursement]', e.message);
    }
    if (r.ref) db.prepare('UPDATE loans SET repayment_ref = ? WHERE id = ?').run(r.ref, loanId);
    if (r.status === 'succeeded') return completeRepayment(loanId, { manual });
    if (r.status === 'failed') return failRepayment(loanId, r.reason, { manual });
    q.txn.run(loanId, 'repayment_pending', loan.amount_cents - loan.repaid_cents, 'Prélèvement SEPA en cours');
    return { status: 'processing' };
  }

  /** Prélèvement confirmé : on reverse au prêteur. Idempotent (webhook rejoué, etc.). */
  async function completeRepayment(loanId, { manual = false } = {}) {
    const loan = requireLoan(loanId);
    if (loan.status !== 'repayment_processing') return { status: loan.status === 'repaid' ? 'succeeded' : 'skipped' };
    const lender = q.user.get(loan.lender_id);
    const borrower = q.user.get(loan.borrower_id);
    const due = loan.amount_cents - loan.repaid_cents;
    await provider.payLender(loan, lender);
    if (!claim(loan.id, 'repayment_processing', 'repaid', "repaid_cents = amount_cents, repaid_at = datetime('now')")) {
      return { status: 'succeeded' };
    }
    q.txn.run(loan.id, 'repayment', due,
      manual ? `Remboursement anticipé de ${borrower.name}` : `Virement automatique du ${frDate(today())}`);
    notify(lender.id, `💸 ${borrower.name} vous a remboursé ${euros(due)}. Prêt soldé !`);
    notify(borrower.id, `✅ Votre remboursement de ${euros(due)} à ${lender.name} a été effectué. Prêt soldé.`);
    return { status: 'succeeded' };
  }

  function failRepayment(loanId, reason, { manual = false } = {}) {
    const loan = requireLoan(loanId);
    if (!claim(loan.id, 'repayment_processing', 'late')) return { status: 'skipped' };
    const lender = q.user.get(loan.lender_id);
    const borrower = q.user.get(loan.borrower_id);
    const due = loan.amount_cents - loan.repaid_cents;
    q.txn.run(loan.id, 'failed_repayment', due, reason);
    if (!manual) {
      notify(borrower.id,
        `Le virement automatique de ${euros(due)} vers ${lender.name} a échoué (${reason}). Nouvel essai demain — pensez à approvisionner votre compte 🙏`);
      notify(lender.id,
        `Le remboursement de ${borrower.name} (${euros(due)}) n'a pas pu être prélevé. Nouvel essai automatique demain.`);
    }
    return { status: 'failed', reason };
  }

  async function repayNow(borrowerId, loanId) {
    const loan = requireLoan(loanId);
    if (loan.borrower_id !== borrowerId) throw new AppError(403, "Vous n'êtes pas l'emprunteur.");
    if (!['active', 'late'].includes(loan.status)) throw new AppError(409, 'Ce prêt ne peut pas être remboursé maintenant.');
    const r = await attemptRepayment(loan.id, { manual: true });
    if (r.status === 'failed') throw new AppError(402, `Remboursement impossible : ${r.reason}.`);
    return getLoan(loan.id, borrowerId);
  }

  /**
   * Planificateur : 1) vérifie les prélèvements asynchrones en cours,
   * 2) prélève les prêts arrivés à échéance (une tentative par jour).
   */
  async function runDueRepayments() {
    const day = today();
    for (const loan of db.prepare(`SELECT * FROM loans WHERE status = 'repayment_processing'`).all()) {
      try {
        const r = await provider.checkRepayment(loan);
        if (r.status === 'succeeded') await completeRepayment(loan.id);
        if (r.status === 'failed') failRepayment(loan.id, r.reason);
      } catch (e) {
        console.error('[planificateur] vérification', loan.id, e.message);
      }
    }
    const due = db.prepare(`
      SELECT id FROM loans
      WHERE status IN ('active', 'late') AND due_date <= ?
        AND (last_attempt_date IS NULL OR last_attempt_date < ?)`).all(day, day);
    const results = [];
    for (const { id } of due) results.push({ loanId: id, ...(await attemptRepayment(id)) });
    return { date: day, processed: results.length, results };
  }

  // ---------------------------------------------------------------- lecture

  function decorate(loan, viewerId) {
    const lender = q.user.get(loan.lender_id);
    const borrower = loan.borrower_id ? q.user.get(loan.borrower_id) : q.userByEmail.get(loan.borrower_email);
    return {
      id: loan.id,
      status: loan.status,
      amount_cents: loan.amount_cents,
      due_date: loan.due_date,
      note: loan.note,
      attempts: loan.attempts,
      created_at: loan.created_at,
      mandate_accepted_at: loan.mandate_accepted_at,
      repaid_at: loan.repaid_at,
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
    // Un prêt pas encore payé n'est visible que par le prêteur
    if (loan.status === 'awaiting_deposit' && loan.lender_id !== viewerId) throw new AppError(404, 'Prêt introuvable.');
    return decorate(loan, viewerId);
  }

  function listLoans(userId) {
    const user = q.user.get(userId);
    const rows = db.prepare(`SELECT * FROM loans
      WHERE lender_id = ? OR (borrower_email = ? AND status NOT IN ('awaiting_deposit'))
      ORDER BY id DESC`).all(userId, user.email);
    return rows.map((l) => decorate(l, userId));
  }

  return {
    createLoan, markDeposited, markDepositFailed,
    acceptLoan, declineLoan, cancelLoan,
    repayNow, completeRepayment, failRepayment, runDueRepayments,
    getLoan, listLoans, OPEN,
  };
}

module.exports = { createLoanService, AppError };
