// Fonction planifiée : chaque heure, prélève les remboursements arrivés à échéance.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildRuntime } = require('../../src/runtime.js');

let runtime;

// Sans clé Stripe configurée dans Netlify : mode démo (argent fictif)
if (!process.env.STRIPE_SECRET_KEY && !process.env.DEMO_MODE) process.env.DEMO_MODE = '1';

export default async () => {
  runtime ??= await buildRuntime({ serverless: true });
  const result = await runtime.loans.runDueRepayments();
  console.log('Remboursements planifiés :', JSON.stringify(result));
  return new Response('ok');
};

export const config = { schedule: '@hourly' };
