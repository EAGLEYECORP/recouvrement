const path = require('node:path');
const { openDb } = require('./db');
const { createSimulatedProvider } = require('./payments/simulated');
const { createStripeProvider } = require('./payments/stripe');
const { createStripeEvents } = require('./payments/stripe-events');
const { createLoanService } = require('./loans');
const { createScheduler, createClock } = require('./scheduler');
const { createApp } = require('./server');

/**
 * Assemble l'application (base, prestataire de paiement, prêts, planificateur, API).
 * Utilisé par le serveur classique (src/index.js) et par les fonctions Netlify.
 *   serverless: true -> une seule connexion Postgres, pas de planificateur en mémoire
 */
async function buildRuntime({ serverless = false, env = process.env } = {}) {
  // « Production » dès qu'une base distante est configurée, ou NODE_ENV=production
  // Netlify Database fournit NETLIFY_DB_URL automatiquement (aucun secret à copier)
  const dbUrl = env.DATABASE_URL || env.NETLIFY_DB_URL;
  const PROD = env.NODE_ENV === 'production' || Boolean(env.NETLIFY || dbUrl);
  const DEMO_FORCED = env.DEMO_MODE === '1';

  if (PROD && !dbUrl) throw new Error('DATABASE_URL est obligatoire en production (ex. Supabase).');
  const db = await openDb(dbUrl
    ? { url: dbUrl, max: serverless ? 1 : 5 }
    : { dir: env.PGLITE_DIR || path.join(__dirname, '..', 'data', 'pglite') });

  const clock = createClock();
  let provider, stripe, stripeEvents;
  if (env.STRIPE_SECRET_KEY) {
    const Stripe = require('stripe');
    stripe = new Stripe(env.STRIPE_SECRET_KEY);
    provider = createStripeProvider(db, stripe, { country: env.STRIPE_CONNECT_COUNTRY || 'FR' });
    if (!env.STRIPE_WEBHOOK_SECRET) console.warn('⚠️  STRIPE_WEBHOOK_SECRET manquant : les webhooks Stripe seront refusés.');
  } else {
    if (PROD && !DEMO_FORCED) throw new Error('STRIPE_SECRET_KEY est obligatoire en production (ou DEMO_MODE=1 pour une démo).');
    provider = createSimulatedProvider(db);
  }

  const loans = createLoanService(db, provider, { today: clock.today });
  if (stripe) stripeEvents = createStripeEvents({ stripe, provider, loans });
  const scheduler = createScheduler(loans, { clock, intervalMs: Number(env.SCHEDULER_MS) || 60_000 });

  // Mode démo (simulation de date) : jamais avec une clé Stripe live
  const demo = (!PROD || DEMO_FORCED) && (!env.STRIPE_SECRET_KEY || env.STRIPE_SECRET_KEY.startsWith('sk_test_'));

  const app = createApp({
    db, loans, scheduler, provider, stripe, stripeEvents,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    baseUrl: env.APP_URL || env.URL || env.RENDER_EXTERNAL_URL,
    cronSecret: env.CRON_SECRET,
    enableDemo: demo,
  });

  return { db, provider, loans, scheduler, app, demo };
}

module.exports = { buildRuntime };
