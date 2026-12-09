const express = require('express');
const path = require('node:path');
const { hashPassword, verifyPassword, newToken } = require('./auth');
const { AppError } = require('./errors');

function createApp({ db, loans, scheduler, provider, stripe, stripeEvents, webhookSecret, baseUrl, cronSecret, enableDemo = false }) {
  const app = express();

  // Webhook Stripe : corps brut obligatoire pour vérifier la signature (avant express.json)
  if (stripe && stripeEvents) {
    app.post('/api/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
      let event;
      try {
        event = stripe.webhooks.constructEvent(req.body, req.get('stripe-signature'), webhookSecret);
      } catch (e) {
        return res.status(400).send(`Signature invalide : ${e.message}`);
      }
      try {
        await stripeEvents.handleEvent(event);
        res.json({ received: true });
      } catch (e) {
        console.error('[webhook]', event.type, e);
        res.status(500).json({ error: 'traitement impossible' }); // Stripe réessaiera
      }
    });
  }

  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  app.set('trust proxy', 1); // derrière le proxy HTTPS de l'hébergeur
  app.use(express.json({ limit: '20kb' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  const wrap = (fn) => async (req, res, next) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined) res.json(out);
    } catch (e) {
      next(e);
    }
  };

  const ctx = (req) => ({ baseUrl: baseUrl || `${req.protocol}://${req.get('host')}` });

  async function auth(req, _res, next) {
    try {
      const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
      const row = token && await db.get(`SELECT u.id, u.name, u.email FROM sessions s JOIN users u ON u.id = s.user_id
                                         WHERE s.token = ?`, [token]);
      if (!row) return next(new AppError(401, 'Veuillez vous connecter.'));
      req.user = row;
      req.token = token;
      next();
    } catch (e) {
      next(e);
    }
  }

  async function startSession(userId) {
    const token = newToken();
    await db.run('INSERT INTO sessions (token, user_id) VALUES (?, ?)', [token, userId]);
    return token;
  }

  // ---------- authentification
  app.post('/api/register', wrap(async (req) => {
    const name = String(req.body.name || '').trim().slice(0, 60);
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!name) throw new AppError(400, 'Le prénom est requis.');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AppError(400, 'E-mail invalide.');
    if (password.length < 8) throw new AppError(400, 'Mot de passe : 8 caractères minimum.');
    const { row } = await db.run(`INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)
                                  ON CONFLICT (email) DO NOTHING RETURNING id`, [name, email, hashPassword(password)]);
    if (!row) throw new AppError(409, 'Cet e-mail est déjà utilisé.');
    const id = row.id;
    await db.run('UPDATE loans SET borrower_id = ? WHERE borrower_email = ? AND borrower_id IS NULL', [id, email]);
    return { token: await startSession(id), user: { id, name, email } };
  }));

  app.post('/api/login', wrap(async (req) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const user = await db.get('SELECT * FROM users WHERE email = ?', [email]);
    if (!user || !verifyPassword(String(req.body.password || ''), user.password_hash)) {
      throw new AppError(401, 'E-mail ou mot de passe incorrect.');
    }
    return { token: await startSession(user.id), user: { id: user.id, name: user.name, email: user.email } };
  }));

  app.post('/api/logout', auth, wrap(async (req) => {
    await db.run('DELETE FROM sessions WHERE token = ?', [req.token]);
    return { ok: true };
  }));

  app.get('/api/me', auth, wrap(async (req) => ({
    user: req.user,
    account: await provider.getAccount(req.user, { fresh: req.query.fresh === '1' }),
    provider: provider.name,
    demo: enableDemo,
  })));

  // ---------- compte bancaire
  app.post('/api/account', auth, wrap(async (req) => {
    if (provider.kind !== 'form') throw new AppError(400, 'Utilisez la configuration Stripe.');
    await provider.linkAccount(req.user, req.body);
    return provider.getAccount(req.user);
  }));
  app.post('/api/account/onboarding', auth, wrap((req) => {
    if (provider.kind !== 'hosted') throw new AppError(400, 'Non disponible.');
    return provider.onboardingLink(req.user, ctx(req));
  }));
  app.post('/api/account/mandate', auth, wrap((req) => {
    if (provider.kind !== 'hosted') throw new AppError(400, 'Non disponible.');
    return provider.mandateLink(req.user, ctx(req));
  }));
  app.post('/api/stripe/return', auth, wrap(async (req) => {
    if (!stripeEvents) throw new AppError(400, 'Non disponible.');
    const id = String(req.body.session_id || '');
    if (!/^cs_[A-Za-z0-9_]+$/.test(id)) throw new AppError(400, 'Session invalide.');
    return stripeEvents.syncCheckoutSession(id, req.user.id);
  }));

  // ---------- prêts
  app.get('/api/loans', auth, wrap((req) => loans.listLoans(req.user.id)));
  app.post('/api/loans', auth, wrap((req) => loans.createLoan(req.user.id, req.body, ctx(req))));
  app.get('/api/loans/:id', auth, wrap((req) => loans.getLoan(req.params.id, req.user.id)));
  app.post('/api/loans/:id/accept', auth, wrap((req) => loans.acceptLoan(req.user.id, req.params.id)));
  app.post('/api/loans/:id/decline', auth, wrap((req) => loans.declineLoan(req.user.id, req.params.id)));
  app.post('/api/loans/:id/cancel', auth, wrap((req) => loans.cancelLoan(req.user.id, req.params.id)));
  app.post('/api/loans/:id/repay', auth, wrap((req) => loans.repayNow(req.user.id, req.params.id)));

  // ---------- notifications
  app.get('/api/notifications', auth, wrap((req) =>
    db.all('SELECT id, message, read, created_at FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 50', [req.user.id])));
  app.post('/api/notifications/read', auth, wrap(async (req) => {
    await db.run('UPDATE notifications SET read = 1 WHERE user_id = ?', [req.user.id]);
    return { ok: true };
  }));

  // ---------- outils de démonstration (désactivés en production)
  if (enableDemo) {
    app.post('/api/demo/run-scheduler', auth, wrap((req) => scheduler.runNow(req.body.date)));
    if (provider.setBalance) {
      app.post('/api/demo/balance', auth, wrap(async (req) => {
        await provider.setBalance(req.user.id, Math.max(0, Math.round(Number(req.body.balance_cents) || 0)));
        return provider.getAccount(req.user);
      }));
    }
  }

  // ---------- déclenchement externe du planificateur (hébergeurs qui endorment le serveur)
  // GitHub Actions appelle cette route chaque heure avec le secret CRON_SECRET.
  if (cronSecret) {
    const crypto = require('node:crypto');
    app.post('/api/cron/run', wrap(async (req) => {
      const given = Buffer.from(String(req.get('x-cron-secret') || ''));
      const expected = Buffer.from(cronSecret);
      if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) throw new AppError(401, 'Non autorisé.');
      const r = await scheduler.runNow();
      return { date: r.date, processed: r.processed };
    }));
  }

  app.use('/api', (_req, _res, next) => next(new AppError(404, 'Route inconnue.')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    let status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
    let message = err.message;
    if (err.type?.startsWith?.('Stripe')) { // erreur renvoyée par Stripe
      status = err.statusCode && err.statusCode < 500 ? 402 : 502;
      message = `Stripe : ${err.message}`;
    }
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status === 500 ? 'Erreur interne.' : message });
  });

  return app;
}

module.exports = { createApp };
