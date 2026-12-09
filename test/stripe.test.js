/**
 * Tests de l'intégration Stripe Connect avec un faux client Stripe (aucun appel réseau).
 * La vérification de signature des webhooks utilise le vrai SDK Stripe.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Stripe = require('stripe');
const { openDb } = require('../src/db');
const { createStripeProvider } = require('../src/payments/stripe');
const { createStripeEvents } = require('../src/payments/stripe-events');
const { createLoanService } = require('../src/loans');
const { createClock, createScheduler } = require('../src/scheduler');
const { createApp } = require('../src/server');

function fakeStripe() {
  const calls = [];
  const idem = new Map();
  let n = 0;
  const id = (p) => `${p}_${++n}`;
  const store = { sessions: new Map(), pis: new Map(), setupIntents: new Map() };
  const rec = (name, fn) => async (params = {}, opts = {}) => {
    if (opts.idempotencyKey && idem.has(opts.idempotencyKey)) return idem.get(opts.idempotencyKey);
    const out = await fn(params, opts);
    calls.push({ name, params, opts, out });
    if (opts.idempotencyKey) idem.set(opts.idempotencyKey, out);
    return out;
  };
  const real = new Stripe('sk_test_fake');
  const s = {
    calls,
    store,
    nextRepaymentStatus: 'processing',
    webhooks: real.webhooks,
    customers: { create: rec('customers.create', () => ({ id: id('cus') })), update: rec('customers.update', () => ({})) },
    accounts: {
      create: rec('accounts.create', () => ({ id: id('acct') })),
      retrieve: async (a) => ({ id: a, capabilities: { transfers: 'active' } }),
    },
    accountLinks: { create: rec('accountLinks.create', () => ({ url: 'https://connect.stripe.com/setup/x' })) },
    checkout: {
      sessions: {
        create: rec('checkout.sessions.create', (p) => {
          const cs = { id: id('cs'), url: 'https://checkout.stripe.com/c/pay/x', ...p, status: 'open', payment_status: 'unpaid' };
          store.sessions.set(cs.id, cs);
          return cs;
        }),
        retrieve: async (sid) => store.sessions.get(sid),
        expire: rec('checkout.sessions.expire', () => ({})),
      },
    },
    setupIntents: { retrieve: async (sid) => store.setupIntents.get(sid) },
    paymentIntents: {
      create: rec('paymentIntents.create', (p) => {
        const pi = { id: id('pi'), status: s.nextRepaymentStatus, latest_charge: id('ch'), metadata: p.metadata };
        if (pi.status === 'requires_payment_method') pi.last_payment_error = { message: 'Fonds insuffisants' };
        store.pis.set(pi.id, pi);
        return pi;
      }),
      retrieve: async (pid) => store.pis.get(pid),
    },
    transfers: { create: rec('transfers.create', () => ({ id: id('tr') })) },
    refunds: { create: rec('refunds.create', () => ({ id: id('re') })) },
  };
  return s;
}

async function setup() {
  const db = await openDb();
  const stripe = fakeStripe();
  const provider = createStripeProvider(db, stripe);
  const clock = createClock();
  clock.set('2026-12-08');
  const loans = createLoanService(db, provider, { today: clock.today });
  const events = createStripeEvents({ stripe, provider, loans });
  const scheduler = createScheduler(loans, { clock, logger: { log() {}, error() {} } });
  const addUser = async (name, email) =>
    (await db.run('INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?) RETURNING id, name, email', [name, email, 'x:y'])).row;
  const alice = await addUser('Alice', 'alice@ex.fr');
  const bob = await addUser('Bob', 'bob@ex.fr');

  /** Simule un utilisateur qui termine l'onboarding Connect + le mandat SEPA. */
  async function onboard(user) {
    await provider.onboardingLink(user, { baseUrl: 'http://app' });
    await provider.mandateLink(user, { baseUrl: 'http://app' });
    const cs = [...stripe.store.sessions.values()].find((x) => x.mode === 'setup' && x.metadata.user_id === String(user.id));
    const si = { id: `seti_${user.id}`, status: 'succeeded', payment_method: { id: `pm_${user.id}`, sepa_debit: { country: 'FR', last4: '0189' } } };
    stripe.store.setupIntents.set(si.id, si);
    Object.assign(cs, { status: 'complete', setup_intent: si.id });
    await events.syncCheckoutSession(cs.id, user.id);
  }

  async function payDeposit(loanId) {
    const cs = [...stripe.store.sessions.values()].find((x) => x.metadata?.loan_id === String(loanId));
    const pi = { id: `pi_dep_${loanId}`, status: 'succeeded', latest_charge: `ch_dep_${loanId}` };
    stripe.store.pis.set(pi.id, pi);
    Object.assign(cs, { status: 'complete', payment_status: 'paid', payment_intent: pi.id });
    return events.handleEvent({ type: 'checkout.session.completed', data: { object: cs } });
  }

  return { db, stripe, provider, loans, events, scheduler, clock, alice, bob, onboard, payDeposit };
}

const named = (stripe, name) => stripe.calls.filter((c) => c.name === name);

test('Stripe : parcours complet avec prélèvement SEPA asynchrone', async () => {
  const { stripe, provider, loans, events, scheduler, clock, alice, bob, onboard, payDeposit } = await setup();

  await assert.rejects(loans.createLoan(alice.id, { borrowerEmail: 'bob@ex.fr', amountCents: 20000, dueDate: '2026-12-20' }, { baseUrl: 'http://app' }), /relier/);
  await onboard(alice);
  const acc = await provider.getAccount(alice);
  assert.deepEqual([acc.ready, acc.canPay, acc.canReceive], [true, true, true]);

  // 1. Dépôt via Checkout
  const { loan, redirectUrl } = await loans.createLoan(alice.id, { borrowerEmail: 'bob@ex.fr', amountCents: 20000, dueDate: '2026-12-20' }, { baseUrl: 'http://app' });
  assert.equal(loan.status, 'awaiting_deposit');
  assert.match(redirectUrl, /checkout\.stripe\.com/);
  const depositSession = named(stripe, 'checkout.sessions.create').find((c) => c.params.mode === 'payment');
  assert.equal(depositSession.params.line_items[0].price_data.unit_amount, 20000);
  assert.deepEqual(await loans.listLoans(bob.id), [], 'l’ami ne voit pas un prêt non payé');

  await payDeposit(loan.id);
  await payDeposit(loan.id); // webhook rejoué : sans effet
  assert.equal((await loans.getLoan(loan.id, alice.id)).status, 'pending_borrower');
  assert.equal((await loans.getLoan(loan.id, alice.id)).transactions.filter((t) => t.type === 'deposit').length, 1);

  // 2. Acceptation -> Transfer vers le compte Connect de Bob
  await onboard(bob);
  await loans.acceptLoan(bob.id, loan.id);
  const [disb] = named(stripe, 'transfers.create');
  assert.equal(disb.params.amount, 20000);
  assert.equal(disb.params.source_transaction, `ch_dep_${loan.id}`);
  assert.equal(disb.params.destination, stripe.calls.find((c) => c.name === 'accounts.create' && c.params.email === 'bob@ex.fr').out.id);

  // 3. Échéance -> PaymentIntent SEPA off-session (en cours)
  clock.set('2026-12-20');
  const r = await scheduler.runNow();
  assert.equal(r.results[0].status, 'processing');
  const [pi] = named(stripe, 'paymentIntents.create');
  assert.equal(pi.params.off_session, true);
  assert.deepEqual(pi.params.payment_method_types, ['sepa_debit']);
  assert.equal(pi.params.payment_method, `pm_${bob.id}`);
  assert.equal((await loans.getLoan(loan.id, alice.id)).status, 'repayment_processing');

  // 4. Webhook payment_intent.succeeded -> Transfer vers le prêteur
  const piObj = stripe.store.pis.get(pi.out.id);
  piObj.status = 'succeeded';
  await events.handleEvent({ type: 'payment_intent.succeeded', data: { object: piObj } });
  await events.handleEvent({ type: 'payment_intent.succeeded', data: { object: piObj } });
  const payouts = named(stripe, 'transfers.create').filter((c) => c.params.metadata.kind === 'repayment_payout');
  assert.equal(payouts.length, 1);
  assert.equal(payouts[0].params.amount, 20000);
  assert.equal((await loans.getLoan(loan.id, alice.id)).status, 'repaid');
});

test('Stripe : échec du prélèvement -> en retard, nouvel essai, réconciliation sans webhook', async () => {
  const { stripe, loans, scheduler, clock, alice, bob, onboard, payDeposit } = await setup();
  await onboard(alice);
  await onboard(bob);
  const { loan } = await loans.createLoan(alice.id, { borrowerEmail: 'bob@ex.fr', amountCents: 5000, dueDate: '2026-12-10' }, { baseUrl: 'http://app' });
  await payDeposit(loan.id);
  await loans.acceptLoan(bob.id, loan.id);

  clock.set('2026-12-10');
  stripe.nextRepaymentStatus = 'requires_payment_method';
  assert.equal((await scheduler.runNow()).results[0].status, 'failed');
  assert.equal((await loans.getLoan(loan.id, alice.id)).status, 'late');

  clock.set('2026-12-11');
  stripe.nextRepaymentStatus = 'processing';
  await scheduler.runNow();
  const pis = named(stripe, 'paymentIntents.create');
  assert.equal(pis.length, 2);
  assert.notEqual(pis[0].opts.idempotencyKey, pis[1].opts.idempotencyKey, 'nouvelle clé par tentative');

  // Pas de webhook reçu : le planificateur relit le PaymentIntent
  stripe.store.pis.get(pis[1].out.id).status = 'succeeded';
  clock.set('2026-12-12');
  await scheduler.runNow();
  assert.equal((await loans.getLoan(loan.id, alice.id)).status, 'repaid');
});

test('Stripe : refus de l’ami -> remboursement du dépôt', async () => {
  const { stripe, loans, alice, bob, onboard, payDeposit } = await setup();
  await onboard(alice);
  const { loan } = await loans.createLoan(alice.id, { borrowerEmail: 'bob@ex.fr', amountCents: 5000, dueDate: '2027-01-10' }, { baseUrl: 'http://app' });
  await payDeposit(loan.id);
  await loans.declineLoan(bob.id, loan.id);
  const [refund] = named(stripe, 'refunds.create');
  assert.equal(refund.params.payment_intent, `pi_dep_${loan.id}`);
  assert.equal((await loans.getLoan(loan.id, alice.id)).status, 'declined');
});

test('Stripe : webhook HTTP signé (et signature invalide refusée)', async () => {
  const { db, stripe, provider, loans, events, scheduler, alice, onboard } = await setup();
  await onboard(alice);
  const { loan } = await loans.createLoan(alice.id, { borrowerEmail: 'bob@ex.fr', amountCents: 5000, dueDate: '2027-01-10' }, { baseUrl: 'http://app' });
  const cs = [...stripe.store.sessions.values()].find((x) => x.metadata?.loan_id === String(loan.id));
  stripe.store.pis.set('pi_w', { id: 'pi_w', status: 'succeeded', latest_charge: 'ch_w' });
  Object.assign(cs, { status: 'complete', payment_status: 'paid', payment_intent: 'pi_w' });

  const secret = 'whsec_test';
  const app = createApp({ db, loans, scheduler, provider, stripe, stripeEvents: events, webhookSecret: secret });
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/stripe/webhook`;
  const payload = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed', data: { object: cs } });
  try {
    const bad = await fetch(url, { method: 'POST', body: payload, headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=bad' } });
    assert.equal(bad.status, 400);
    assert.equal((await loans.getLoan(loan.id, alice.id)).status, 'awaiting_deposit');

    const header = stripe.webhooks.generateTestHeaderString({ payload, secret });
    const ok = await fetch(url, { method: 'POST', body: payload, headers: { 'content-type': 'application/json', 'stripe-signature': header } });
    assert.equal(ok.status, 200);
    assert.equal((await loans.getLoan(loan.id, alice.id)).status, 'pending_borrower');
  } finally {
    server.close();
  }
});
