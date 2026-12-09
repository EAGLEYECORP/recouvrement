// Fonction planifiée : chaque heure, prélève les remboursements arrivés à échéance.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildRuntime } = require('../../src/runtime.js');

let runtime;

export default async () => {
  runtime ??= await buildRuntime({ serverless: true });
  const result = await runtime.loans.runDueRepayments();
  console.log('Remboursements planifiés :', JSON.stringify(result));
  return new Response('ok');
};

export const config = { schedule: '@hourly' };
