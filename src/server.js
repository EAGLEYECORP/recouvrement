const express = require('express');
const path = require('node:path');
const { hashPassword, verifyPassword, newToken } = require('./auth');
const { AppError } = require('./loans');

function createApp({ db, loans, scheduler, enableDemo = false, provider }) {
  const app = express();
  app.use(express.json({ limit: '20kb' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  const wrap = (fn) => (req, res, next) => {
    try {
      const out = fn(req, res);
      if (out !== undefined) res.json(out);
    } catch (e) {
      next(e);
    }
  };

  function auth(req, _res, next) {
    const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const row = token && db.prepare(`SELECT u.id, u.name, u.email FROM sessions s JOIN users u ON u.id = s.user_id
                                     WHERE s.token = ?`).get(token);
    if (!row) return next(new AppError(401, 'Veuillez vous connecter.'));
    req.user = row;
    next();
  }

  function startSession(userId) {
    const token = newToken();
    db.prepare('INSERT INTO sessions (token, user_id) VALUES (?, ?)').run(token, userId);
    return token;
  }

  // ---------- authentification
  app.post('/api/register', wrap((req) => {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!name) throw new AppError(400, 'Le prénom est requis.');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AppError(400, 'E-mail invalide.');
    if (password.length < 8) throw new AppError(400, 'Mot de passe : 8 caractères minimum.');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new AppError(409, 'Cet e-mail est déjà utilisé.');
    const { lastInsertRowid } = db.prepare('INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)')
      .run(name, email, hashPassword(password));
    const id = Number(lastInsertRowid);
    // Rattacher les prêts reçus avant l'inscription
    db.prepare('UPDATE loans SET borrower_id = ? WHERE borrower_email = ? AND borrower_id IS NULL').run(id, email);
    return { token: startSession(id), user: { id, name, email } };
  }));

  app.post('/api/login', wrap((req) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user || !verifyPassword(String(req.body.password || ''), user.password_hash)) {
      throw new AppError(401, 'E-mail ou mot de passe incorrect.');
    }
    return { token: startSession(user.id), user: { id: user.id, name: user.name, email: user.email } };
  }));

  app.post('/api/logout', auth, wrap((req) => {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(req.get('authorization').replace(/^Bearer\s+/i, ''));
    return { ok: true };
  }));

  app.get('/api/me', auth, wrap((req) => ({
    user: req.user,
    account: loans.getAccount(req.user.id),
    demo: enableDemo,
  })));

  // ---------- compte bancaire
  app.post('/api/account', auth, wrap((req) => loans.linkBankAccount(req.user.id, req.body)));

  // ---------- prêts
  app.get('/api/loans', auth, wrap((req) => loans.listLoans(req.user.id)));
  app.post('/api/loans', auth, wrap((req) => loans.createLoan(req.user.id, req.body)));
  app.get('/api/loans/:id', auth, wrap((req) => loans.getLoan(req.params.id, req.user.id)));
  app.post('/api/loans/:id/accept', auth, wrap((req) => loans.acceptLoan(req.user.id, req.params.id)));
  app.post('/api/loans/:id/decline', auth, wrap((req) => loans.declineLoan(req.user.id, req.params.id)));
  app.post('/api/loans/:id/cancel', auth, wrap((req) => loans.cancelLoan(req.user.id, req.params.id)));
  app.post('/api/loans/:id/repay', auth, wrap((req) => loans.repayNow(req.user.id, req.params.id)));

  // ---------- notifications
  app.get('/api/notifications', auth, wrap((req) =>
    db.prepare('SELECT id, message, read, created_at FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 50')
      .all(req.user.id)));
  app.post('/api/notifications/read', auth, wrap((req) => {
    db.prepare('UPDATE notifications SET read = 1 WHERE user_id = ?').run(req.user.id);
    return { ok: true };
  }));

  // ---------- outils de démonstration (désactivés en production)
  if (enableDemo) {
    // Simule l'arrivée d'une date : lance le planificateur comme si on était ce jour-là.
    app.post('/api/demo/run-scheduler', auth, wrap((req) => scheduler.runNow(req.body.date)));
    app.post('/api/demo/balance', auth, wrap((req) => {
      const acc = db.prepare('SELECT provider_ref FROM bank_accounts WHERE user_id = ?').get(req.user.id);
      if (!acc) throw new AppError(400, 'Aucun compte relié.');
      provider.setBalance(acc.provider_ref, Math.max(0, Math.round(Number(req.body.balance_cents) || 0)));
      return loans.getAccount(req.user.id);
    }));
  }

  app.use('/api', (_req, _res, next) => next(new AppError(404, 'Route inconnue.')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 ? 'Erreur interne.' : err.message });
  });

  return app;
}

module.exports = { createApp };
