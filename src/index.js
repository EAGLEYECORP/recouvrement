const path = require('node:path');
const { openDb } = require('./db');
const { createSimulatedProvider } = require('./payments/simulated');
const { createStripeProvider } = require('./payments/stripe');
const { createStripeEvents } = require('./payments/stripe-events');
const { createLoanService } = require('./loans');
const { createScheduler, createClock } = require('./scheduler');
const { createApp } = require('./server');

const env = process.env;
const PORT = Number(env.PORT) || 3000;
const PROD = env.NODE_ENV === 'production';
// DEMO_MODE=1 : déploiement public avec argent fictif (sans clé Stripe)
const DEMO_FORCED = env.DEMO_MODE === '1';

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

(async () => {
  // Base de données : Postgres (ex. Supabase) en production, PGlite local sinon
  if (PROD && !env.DATABASE_URL) fail('DATABASE_URL est obligatoire en production (ex. Supabase).');
  const db = await openDb(env.DATABASE_URL
    ? { url: env.DATABASE_URL }
    : { dir: env.PGLITE_DIR || path.join(__dirname, '..', 'data', 'pglite') });

  const clock = createClock();

  let provider, stripe, stripeEvents;
  if (env.STRIPE_SECRET_KEY) {
    const Stripe = require('stripe');
    stripe = new Stripe(env.STRIPE_SECRET_KEY);
    provider = createStripeProvider(db, stripe, { country: env.STRIPE_CONNECT_COUNTRY || 'FR' });
    if (!env.STRIPE_WEBHOOK_SECRET) console.warn('⚠️  STRIPE_WEBHOOK_SECRET manquant : les webhooks Stripe seront refusés.');
    if (PROD && env.STRIPE_SECRET_KEY.startsWith('sk_test_')) console.warn('⚠️  Clé Stripe de TEST en production.');
  } else {
    if (PROD && !DEMO_FORCED) fail('STRIPE_SECRET_KEY est obligatoire en production (ou DEMO_MODE=1 pour une démo).');
    provider = createSimulatedProvider(db);
  }

  const loans = createLoanService(db, provider, { today: clock.today });
  if (stripe) stripeEvents = createStripeEvents({ stripe, provider, loans });
  const scheduler = createScheduler(loans, { clock, intervalMs: Number(env.SCHEDULER_MS) || 60_000 });

  // Le mode démo (simulation de date) reste possible avec une clé Stripe de test, jamais en live.
  const demo = (!PROD || DEMO_FORCED) && (!env.STRIPE_SECRET_KEY || env.STRIPE_SECRET_KEY.startsWith('sk_test_'));

  const app = createApp({
    db, loans, scheduler, provider, stripe, stripeEvents,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    baseUrl: env.APP_URL || env.RENDER_EXTERNAL_URL,
    cronSecret: env.CRON_SECRET,
    enableDemo: demo,
  });

  scheduler.start();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Entre Potes → http://localhost:${PORT}  [base : ${env.DATABASE_URL ? 'postgres' : 'pglite'} · paiements : ${provider.name}${demo ? ' · mode démo' : ''}]`);
  });
})().catch((e) => fail(`Démarrage impossible : ${e.message}`));
