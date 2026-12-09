const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createSimulatedProvider } = require('../src/payments/simulated');
const { createLoanService } = require('../src/loans');
const { createClock, createScheduler } = require('../src/scheduler');
const { isValidIban } = require('../src/iban');

const IBAN_A = 'FR7630006000011234567890189';
const IBAN_B = 'DE89370400440532013000';

async function setup() {
  const db = await openDb();
  const provider = createSimulatedProvider(db, { startingBalanceCents: 50000 });
  const clock = createClock();
  clock.set('2026-12-08');
  const svc = createLoanService(db, provider, { today: clock.today });
  const addUser = async (name, email) =>
    (await db.run('INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?) RETURNING id', [name, email, 'x:y'])).row.id;
  const alice = await addUser('Alice', 'alice@ex.fr');
  const bob = await addUser('Bob', 'bob@ex.fr');
  const user = (id) => db.get('SELECT * FROM users WHERE id = ?', [id]);
  const scheduler = createScheduler(svc, { clock, logger: { log() {}, error() {} } });
  const link = async (id, iban) => { const u = await user(id); return provider.linkAccount(u, { holder: u.name, iban }); };
  const balance = async (id) => (await provider.getAccount(await user(id))).balance_cents;
  const lend = async (body) => (await svc.createLoan(alice, { borrowerEmail: 'bob@ex.fr', ...body })).loan;
  return { db, svc, clock, alice, bob, provider, scheduler, link, balance, lend };
}

test('validation IBAN', () => {
  assert.ok(isValidIban(IBAN_A));
  assert.ok(isValidIban('DE89 3704 0044 0532 0130 00'));
  assert.ok(!isValidIban('FR7630006000011234567890188'));
});

test('parcours complet : dépôt, acceptation, virement automatique à l’échéance', async () => {
  const { svc, clock, alice, bob, scheduler, link, balance, lend } = await setup();
  await link(alice, IBAN_A);

  const loan = await lend({ amountCents: 20000, dueDate: '2026-12-20' });
  assert.equal(loan.status, 'pending_borrower');
  assert.equal(await balance(alice), 30000, 'le dépôt est débité du prêteur');

  await assert.rejects(svc.acceptLoan(bob, loan.id), /relier votre compte/);
  await link(bob, IBAN_B);
  const accepted = await svc.acceptLoan(bob, loan.id);
  assert.equal(accepted.status, 'active');
  assert.ok(accepted.mandate_accepted_at);
  assert.equal(await balance(bob), 70000, 'l’emprunteur reçoit les fonds');
  await assert.rejects(svc.acceptLoan(bob, loan.id), /déjà été traité/);

  clock.set('2026-12-19');
  assert.equal((await scheduler.runNow()).processed, 0, 'rien avant l’échéance');

  clock.set('2026-12-20');
  const r = await scheduler.runNow();
  assert.equal(r.processed, 1);
  assert.equal(r.results[0].status, 'succeeded');
  assert.equal(await balance(bob), 50000);
  assert.equal(await balance(alice), 50000);
  assert.equal((await svc.getLoan(loan.id, alice)).status, 'repaid');

  clock.set('2026-12-21');
  assert.equal((await scheduler.runNow()).processed, 0, 'jamais prélevé deux fois');
});

test('provision insuffisante : en retard puis nouvel essai le lendemain', async () => {
  const { svc, clock, alice, bob, provider, scheduler, link, balance, lend } = await setup();
  await link(alice, IBAN_A);
  await link(bob, IBAN_B);
  const loan = await lend({ amountCents: 10000, dueDate: '2026-12-10' });
  await svc.acceptLoan(bob, loan.id);
  await provider.setBalance(bob, 5000);

  clock.set('2026-12-10');
  assert.equal((await scheduler.runNow()).results[0].status, 'failed');
  assert.equal((await svc.getLoan(loan.id, alice)).status, 'late');
  assert.equal((await scheduler.runNow()).processed, 0, 'une seule tentative par jour');

  await provider.setBalance(bob, 15000);
  clock.set('2026-12-11');
  assert.equal((await scheduler.runNow()).results[0].status, 'succeeded');
  assert.equal((await svc.getLoan(loan.id, bob)).status, 'repaid');
  assert.equal(await balance(alice), 50000);
  assert.equal(await balance(bob), 5000);
});

test('annulation / refus restituent le dépôt au prêteur', async () => {
  const { svc, alice, bob, link, balance, lend } = await setup();
  await link(alice, IBAN_A);
  const l1 = await lend({ amountCents: 10000, dueDate: '2027-01-01' });
  const l2 = await lend({ amountCents: 5000, dueDate: '2027-01-01' });
  assert.equal(await balance(alice), 35000);
  await svc.cancelLoan(alice, l1.id);
  await svc.declineLoan(bob, l2.id);
  assert.equal(await balance(alice), 50000);
  await assert.rejects(svc.cancelLoan(alice, l1.id), /ne peut plus/);
});

test('double clic sur « accepter » : un seul versement', async () => {
  const { svc, bob, alice, link, balance, lend } = await setup();
  await link(alice, IBAN_A);
  await link(bob, IBAN_B);
  const loan = await lend({ amountCents: 10000, dueDate: '2027-01-01' });
  const results = await Promise.allSettled([svc.acceptLoan(bob, loan.id), svc.acceptLoan(bob, loan.id)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(await balance(bob), 60000);
});

test('remboursement anticipé et contrôles d’accès', async () => {
  const { svc, alice, bob, link, lend } = await setup();
  await link(alice, IBAN_A);
  await link(bob, IBAN_B);
  const loan = await lend({ amountCents: 10000, dueDate: '2027-01-01' });
  await assert.rejects(svc.acceptLoan(alice, loan.id), /pas destiné/);
  await svc.acceptLoan(bob, loan.id);
  await assert.rejects(svc.repayNow(alice, loan.id), /pas l'emprunteur/);
  assert.equal((await svc.repayNow(bob, loan.id)).status, 'repaid');
});

test('validations à la création', async () => {
  const { alice, link, balance, lend } = await setup();
  await link(alice, IBAN_A);
  const base = { amountCents: 1000, dueDate: '2027-01-01' };
  await assert.rejects(lend({ ...base, dueDate: '2026-12-08' }), /futur/);
  await assert.rejects(lend({ ...base, borrowerEmail: 'alice@ex.fr' }), /vous-même/);
  await assert.rejects(lend({ ...base, amountCents: 60000 }), /Provision insuffisante/);
  await assert.rejects(lend({ ...base, amountCents: -5 }), /Montant/);
  assert.equal(await balance(alice), 50000, 'aucun débit en cas d’erreur');
});
