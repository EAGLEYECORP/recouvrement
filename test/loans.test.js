const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createSimulatedProvider } = require('../src/payments/simulated');
const { createLoanService } = require('../src/loans');
const { createClock, createScheduler } = require('../src/scheduler');
const { isValidIban } = require('../src/iban');

const IBAN_A = 'FR7630006000011234567890189';
const IBAN_B = 'DE89370400440532013000';

function setup() {
  const db = openDb(':memory:');
  const provider = createSimulatedProvider(db, { startingBalanceCents: 50000 });
  const clock = createClock();
  clock.set('2026-12-08');
  const loans = createLoanService(db, provider, { today: clock.today });
  const addUser = (name, email) =>
    Number(db.prepare('INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)').run(name, email, 'x:y').lastInsertRowid);
  const alice = addUser('Alice', 'alice@ex.fr');
  const bob = addUser('Bob', 'bob@ex.fr');
  const scheduler = createScheduler(loans, { clock, logger: { log() {}, error() {} } });
  return { db, loans, clock, alice, bob, provider, scheduler };
}

const balance = (loans, id) => loans.getAccount(id).balance_cents;

test('validation IBAN', () => {
  assert.ok(isValidIban(IBAN_A));
  assert.ok(isValidIban('DE89 3704 0044 0532 0130 00'));
  assert.ok(!isValidIban('FR7630006000011234567890188'));
});

test('parcours complet : dépôt, acceptation, virement automatique à l’échéance', () => {
  const { loans, clock, alice, bob, scheduler } = setup();
  loans.linkBankAccount(alice, { holder: 'Alice', iban: IBAN_A });

  const loan = loans.createLoan(alice, { borrowerEmail: 'bob@ex.fr', amountCents: 20000, dueDate: '2026-12-20' });
  assert.equal(loan.status, 'pending_borrower');
  assert.equal(balance(loans, alice), 30000, 'le dépôt est débité du prêteur');

  assert.throws(() => loans.acceptLoan(bob, loan.id), /relier un compte/);
  loans.linkBankAccount(bob, { holder: 'Bob', iban: IBAN_B });
  const accepted = loans.acceptLoan(bob, loan.id);
  assert.equal(accepted.status, 'active');
  assert.ok(accepted.mandate_accepted_at);
  assert.equal(balance(loans, bob), 70000, 'l’emprunteur reçoit les fonds');

  // Avant l'échéance : rien ne se passe
  clock.set('2026-12-19');
  assert.equal(scheduler.runNow().processed, 0);

  // Jour J : virement automatique
  clock.set('2026-12-20');
  const r = scheduler.runNow();
  assert.equal(r.processed, 1);
  assert.ok(r.results[0].ok);
  assert.equal(balance(loans, bob), 50000);
  assert.equal(balance(loans, alice), 50000);
  assert.equal(loans.getLoan(loan.id, alice).status, 'repaid');

  // Ne pas reprélever
  clock.set('2026-12-21');
  assert.equal(scheduler.runNow().processed, 0);
});

test('provision insuffisante : statut en retard puis nouvel essai le lendemain', () => {
  const { loans, clock, alice, bob, provider, db, scheduler } = setup();
  loans.linkBankAccount(alice, { holder: 'Alice', iban: IBAN_A });
  loans.linkBankAccount(bob, { holder: 'Bob', iban: IBAN_B });
  const loan = loans.createLoan(alice, { borrowerEmail: 'bob@ex.fr', amountCents: 10000, dueDate: '2026-12-10' });
  loans.acceptLoan(bob, loan.id);

  const bobRef = db.prepare('SELECT provider_ref FROM bank_accounts WHERE user_id = ?').get(bob).provider_ref;
  provider.setBalance(bobRef, 5000);

  clock.set('2026-12-10');
  assert.equal(scheduler.runNow().results[0].ok, false);
  assert.equal(loans.getLoan(loan.id, alice).status, 'late');
  // Une seule tentative par jour
  assert.equal(scheduler.runNow().processed, 0);

  provider.setBalance(bobRef, 15000);
  clock.set('2026-12-11');
  assert.equal(scheduler.runNow().results[0].ok, true);
  assert.equal(loans.getLoan(loan.id, bob).status, 'repaid');
  assert.equal(balance(loans, alice), 50000);
  assert.equal(balance(loans, bob), 5000);
});

test('annulation / refus restituent le dépôt au prêteur', () => {
  const { loans, alice, bob } = setup();
  loans.linkBankAccount(alice, { holder: 'Alice', iban: IBAN_A });
  const l1 = loans.createLoan(alice, { borrowerEmail: 'bob@ex.fr', amountCents: 10000, dueDate: '2027-01-01' });
  const l2 = loans.createLoan(alice, { borrowerEmail: 'bob@ex.fr', amountCents: 5000, dueDate: '2027-01-01' });
  assert.equal(balance(loans, alice), 35000);
  loans.cancelLoan(alice, l1.id);
  loans.declineLoan(bob, l2.id);
  assert.equal(balance(loans, alice), 50000);
  assert.throws(() => loans.cancelLoan(alice, l1.id), /ne peut plus/);
});

test('remboursement anticipé et contrôles d’accès', () => {
  const { loans, alice, bob } = setup();
  loans.linkBankAccount(alice, { holder: 'Alice', iban: IBAN_A });
  loans.linkBankAccount(bob, { holder: 'Bob', iban: IBAN_B });
  const loan = loans.createLoan(alice, { borrowerEmail: 'bob@ex.fr', amountCents: 10000, dueDate: '2027-01-01' });
  assert.throws(() => loans.acceptLoan(alice, loan.id), /pas destiné/);
  loans.acceptLoan(bob, loan.id);
  assert.throws(() => loans.repayNow(alice, loan.id), /pas l'emprunteur/);
  assert.equal(loans.repayNow(bob, loan.id).status, 'repaid');
});

test('validations à la création', () => {
  const { loans, alice } = setup();
  loans.linkBankAccount(alice, { holder: 'Alice', iban: IBAN_A });
  const base = { borrowerEmail: 'bob@ex.fr', amountCents: 1000, dueDate: '2027-01-01' };
  assert.throws(() => loans.createLoan(alice, { ...base, dueDate: '2026-12-08' }), /futur/);
  assert.throws(() => loans.createLoan(alice, { ...base, borrowerEmail: 'alice@ex.fr' }), /vous-même/);
  assert.throws(() => loans.createLoan(alice, { ...base, amountCents: 60000 }), /Provision insuffisante/);
  assert.throws(() => loans.createLoan(alice, { ...base, amountCents: -5 }), /Montant/);
  assert.equal(balance(loans, alice), 50000, 'aucun débit en cas d’erreur');
});
