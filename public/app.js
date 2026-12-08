'use strict';

const $app = document.getElementById('app');
const $userbar = document.getElementById('userbar');
let state = { token: localStorage.getItem('token'), me: null, loans: [], notifs: [], authTab: 'register', tab: 'lent' };

// ------------------------------------------------------------------ utilitaires
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const eur = (c) => (c / 100).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });
const frDate = (iso) => new Date(iso + 'T12:00:00').toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
const dt = (s) => new Date(s.replace(' ', 'T') + 'Z').toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
const isoToday = () => new Date().toISOString().slice(0, 10);
const tomorrow = () => { const d = new Date(); d.setDate(d.getDate() + 1); return d.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 86400000);

const OPEN = ['awaiting_deposit', 'pending_borrower', 'disbursing', 'active', 'repayment_processing', 'late'];
const STATUS = {
  awaiting_deposit: 'Dépôt à payer',
  pending_borrower: 'En attente de l’ami',
  disbursing: 'Versement en cours',
  active: 'En cours',
  repayment_processing: 'Prélèvement en cours',
  late: 'En retard',
  repaid: 'Remboursé',
  cancelled: 'Annulé',
  declined: 'Refusé',
};
const TX = {
  deposit: 'Dépôt', disbursement: 'Versement', repayment: 'Remboursement', refund: 'Restitution',
  failed_repayment: 'Échec de prélèvement', repayment_pending: 'Prélèvement lancé',
};

function toast(msg, err = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'show' + (err ? ' err' : '');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.className = ''), 4000);
}

async function api(path, body) {
  const res = await fetch('/api' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !['/login', '/register'].includes(path)) logout(true);
  if (!res.ok) throw new Error(data.error || 'Erreur réseau');
  return data;
}

async function act(btn, fn, okMsg) {
  if (btn) btn.disabled = true;
  try {
    const r = await fn();
    if (okMsg) toast(okMsg);
    await refresh();
    return r;
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function logout(silent) {
  if (!silent && state.token) api('/logout', {}).catch(() => {});
  state = { ...state, token: null, me: null, loans: [], notifs: [] };
  localStorage.removeItem('token');
  render();
}

async function load(fresh = false) {
  const [me, loans, notifs] = await Promise.all([api('/me' + (fresh ? '?fresh=1' : '')), api('/loans'), api('/notifications')]);
  return { me, loans, notifs };
}

async function refresh(fresh = false) {
  if (!state.token) return render();
  try { Object.assign(state, await load(fresh)); } catch { /* géré par api() */ }
  render();
}

// ------------------------------------------------------------------ retour de Stripe
async function handleStripeReturn() {
  const p = new URLSearchParams(location.search);
  const kind = p.get('stripe');
  if (!kind) return false;
  history.replaceState(null, '', '/');
  if (!state.token) return false;
  try {
    if (p.get('session_id')) await api('/stripe/return', { session_id: p.get('session_id') });
    if (kind === 'deposit_cancelled' && p.get('loan')) await api(`/loans/${encodeURIComponent(p.get('loan'))}/cancel`, {});
  } catch (e) { toast(e.message, true); }
  const msgs = {
    setup: 'Mandat de prélèvement enregistré ✅',
    onboarding_done: 'Compte de réception configuré ✅',
    onboarding_refresh: 'Le lien a expiré, recommencez.',
    deposit: 'Paiement reçu — votre ami est prévenu 🎉',
    deposit_cancelled: 'Paiement abandonné, prêt annulé.',
    setup_cancelled: 'Mandat non signé.',
  };
  if (msgs[kind]) toast(msgs[kind]);
  return true;
}

// ------------------------------------------------------------------ vues
function render() {
  document.getElementById('providerNote').textContent =
    state.me?.provider === 'stripe' ? 'Paiements sécurisés par Stripe' : 'Mode démo · argent fictif';
  if (!state.token || !state.me) {
    $userbar.innerHTML = '';
    $app.innerHTML = authView();
    return bindAuth();
  }
  const unread = state.notifs.some((n) => !n.read);
  $userbar.innerHTML = `
    <span class="avatar" title="${esc(state.me.user.name)}">${esc(state.me.user.name[0].toUpperCase())}${unread ? '<i class="dot"></i>' : ''}</span>
    <button class="ghost small" id="logout">Sortir</button>`;
  document.getElementById('logout').onclick = () => logout();
  $app.innerHTML = dashboardView();
  bindDashboard();
}

function authView() {
  const reg = state.authTab === 'register';
  return `
  <section class="hero">
    <div>
      <div class="eyebrow">Prêts entre amis</div>
      <h1>Les bons comptes font <em>les bons amis.</em></h1>
      <p class="lead">Vous déposez l’argent, votre ami relie son compte, et le jour prévu le remboursement se fait tout seul. Plus besoin de relancer.</p>
      <ol class="steps">
        <li><div><b>Vous déposez</b><span>L’argent est mis de côté sur un compte séquestre.</span></div></li>
        <li><div><b>Votre ami relie son compte</b><span>Il signe le mandat et reçoit les fonds aussitôt.</span></div></li>
        <li><div><b>Le jour J, c’est automatique</b><span>Le virement retour se fait sans que personne n’ait à y penser.</span></div></li>
      </ol>
      <div class="trust"><span>Paiements Stripe</span><span>Mandat SEPA</span><span>Annulable avant versement</span></div>
    </div>
    <div class="card">
      <div class="tabs" role="tablist">
        <button data-tab="register" class="${reg ? 'on' : ''}" role="tab">Créer un compte</button>
        <button data-tab="login" class="${reg ? '' : 'on'}" role="tab">Connexion</button>
      </div>
      <form id="authForm">
        ${reg ? '<label for="name">Prénom</label><input id="name" name="name" required autocomplete="given-name">' : ''}
        <label for="email">E-mail</label><input id="email" name="email" type="email" required autocomplete="email" inputmode="email">
        <label for="password">Mot de passe</label>
        <input id="password" name="password" type="password" required minlength="${reg ? 8 : 1}" autocomplete="${reg ? 'new-password' : 'current-password'}">
        <button class="full" type="submit">${reg ? 'Commencer' : 'Se connecter'}</button>
      </form>
    </div>
  </section>`;
}

function bindAuth() {
  $app.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => { state.authTab = b.dataset.tab; render(); }));
  document.getElementById('authForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const r = await api(state.authTab === 'register' ? '/register' : '/login', f);
      state.token = r.token;
      localStorage.setItem('token', r.token);
      await refresh();
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
    }
  };
}

function totals() {
  const lent = state.loans.filter((l) => l.role === 'lender' && OPEN.includes(l.status) && l.status !== 'awaiting_deposit');
  const borrowed = state.loans.filter((l) => l.role === 'borrower' && ['active', 'repayment_processing', 'late'].includes(l.status));
  return { owedToMe: lent.reduce((s, l) => s + l.amount_cents, 0), iOwe: borrowed.reduce((s, l) => s + l.amount_cents, 0) };
}

function accountCard() {
  const a = state.me.account;
  const t = totals();
  const totalsHtml = `<div class="totals"><div><small>On me doit</small><b>${eur(t.owedToMe)}</b></div><div><small>Je dois</small><b>${eur(t.iOwe)}</b></div></div>`;

  if (a.ready) {
    return `<div class="card wallet">
      <h2>${state.me.provider === 'stripe' ? 'Compte relié' : 'Solde (démo)'}</h2>
      ${a.balance_cents !== undefined ? `<div class="balance">${eur(a.balance_cents)}</div>` : `<div class="balance" style="font-size:1.5rem">Prêt à prêter ✓</div>`}
      <div class="muted">${esc(a.holder || '')}${a.iban ? ' · ' + esc(a.iban) : ''}</div>
      ${totalsHtml}
    </div>`;
  }

  if (state.me.provider === 'stripe') {
    const step = (done, title, sub, id, cta) => `
      <div class="setup-step ${done ? 'done' : ''}">
        <div><b>${title}</b><span>${sub}</span></div>
        ${done ? '<span class="check" aria-label="Fait">✓</span>' : `<button class="small" id="${id}">${cta}</button>`}
      </div>`;
    return `<div class="card">
      <h2>Relier mon compte bancaire</h2>
      <p class="muted">Deux étapes rapides, hébergées et sécurisées par Stripe. Nécessaire pour prêter comme pour emprunter.</p>
      <div class="setup">
        ${step(a.canReceive, '1. Recevoir de l’argent', 'Identité + IBAN de versement', 'goOnboarding', 'Configurer')}
        ${step(a.canPay, '2. Prélèvement automatique', 'Mandat SEPA pour les remboursements', 'goMandate', 'Signer')}
      </div>
      ${a.canReceive ? '' : '<p class="muted" style="margin-top:10px">Déjà fait ? <button class="link" id="recheck">Actualiser</button></p>'}
      <div class="stripe-note">🔒 Vos coordonnées bancaires restent chez Stripe, jamais chez nous.</div>
    </div>`;
  }

  return `<div class="card">
    <h2>Relier mon compte bancaire</h2>
    <p class="muted">Nécessaire pour prêter (dépôt des fonds) ou emprunter (réception et remboursement automatique).</p>
    <form id="accountForm">
      <label for="holder">Titulaire du compte</label>
      <input id="holder" name="holder" required value="${esc(state.me.user.name)}" autocomplete="name">
      <label for="iban">IBAN</label>
      <input id="iban" name="iban" required placeholder="FR76 3000 6000 0112 3456 7890 189" autocomplete="off" autocapitalize="characters">
      <button class="full" type="submit">Relier le compte</button>
    </form>
  </div>`;
}

function lendCard() {
  const ready = state.me.account.ready;
  return `<div class="card" id="lend">
    <h2>Prêter à un ami</h2>
    <form id="lendForm">
      <label for="amount">Montant</label>
      <div class="money"><input id="amount" name="amount" type="number" inputmode="decimal" min="1" max="10000" step="0.01" required placeholder="150"></div>
      <label for="borrowerEmail">E-mail de votre ami</label>
      <input id="borrowerEmail" name="borrowerEmail" type="email" inputmode="email" required placeholder="ami@exemple.fr">
      <label for="dueDate">Il rembourse le</label>
      <input id="dueDate" name="dueDate" type="date" min="${tomorrow()}" required>
      <label for="note">Petit mot (facultatif)</label>
      <textarea id="note" name="note" maxlength="280" placeholder="Pour le loyer, pas de stress 😉"></textarea>
      <button class="full" type="submit" ${ready ? '' : 'disabled'}>${state.me.provider === 'stripe' ? 'Payer le dépôt' : 'Déposer l’argent'}</button>
      ${ready ? '' : '<p class="muted">Reliez d’abord votre compte (ci-dessus).</p>'}
    </form>
  </div>`;
}

function notifCard() {
  const unread = state.notifs.some((n) => !n.read);
  return `<div class="card">
    <div class="section-title"><h2>Notifications</h2>
      ${unread ? '<button class="link" id="readAll">Tout lire</button>' : ''}</div>
    ${state.notifs.length ? state.notifs.slice(0, 8).map((n) => `
      <div class="notif ${n.read ? '' : 'unread'}">${esc(n.message)}<time>${dt(n.created_at)}</time></div>`).join('')
      : '<div class="empty">Rien pour l’instant.</div>'}
  </div>`;
}

function demoCard() {
  if (!state.me.demo) return '';
  return `<div class="card demo">
    <h2>🧪 Mode démo</h2>
    <p class="muted">Faites comme si on était à une autre date pour voir le virement automatique se déclencher.</p>
    <form id="demoForm" class="row" style="margin-top:0">
      <input name="date" type="date" required style="flex:1 1 150px">
      <button class="ghost" type="submit">Lancer les échéances</button>
    </form>
    ${state.me.account.balance_cents !== undefined ? `<form id="balanceForm" class="row">
      <input name="balance" type="number" inputmode="decimal" min="0" step="0.01" placeholder="Nouveau solde €" required style="flex:1 1 150px">
      <button class="ghost" type="submit">Fixer mon solde</button>
    </form>` : ''}
  </div>`;
}

function loanView(l) {
  const lender = l.role === 'lender';
  const other = lender ? (l.borrower.name || l.borrower.email) : l.lender.name;
  const d = daysBetween(isoToday(), l.due_date);
  let when = '';
  if (['active', 'late'].includes(l.status)) {
    when = d > 0 ? `virement automatique dans ${d} jour${d > 1 ? 's' : ''}`
      : d === 0 ? 'virement automatique aujourd’hui'
        : `échéance dépassée de ${-d} jour${d < -1 ? 's' : ''} · nouvel essai chaque jour`;
  }
  if (l.status === 'repayment_processing') when = 'prélèvement SEPA en cours (2 à 5 jours ouvrés)';

  // Progression dans le temps entre la création et l'échéance
  let progress = '';
  if (['active', 'late', 'repayment_processing'].includes(l.status)) {
    const total = Math.max(1, daysBetween(l.created_at.slice(0, 10), l.due_date));
    const pct = Math.min(100, Math.max(4, Math.round((1 - d / total) * 100)));
    progress = `<div class="progress" aria-hidden="true"><i style="width:${pct}%"></i></div>`;
  }

  let actions = '';
  if (l.status === 'awaiting_deposit' && lender) {
    actions = `<p class="meta">Le paiement du dépôt n’a pas été finalisé.</p>
      <div class="row"><button class="danger" data-act="cancel" data-id="${l.id}">Annuler</button></div>`;
  }
  if (l.status === 'pending_borrower' && lender) {
    actions = `<div class="row"><button class="danger" data-act="cancel" data-id="${l.id}">Annuler et récupérer l’argent</button></div>`;
  }
  if (l.status === 'pending_borrower' && !lender) {
    actions = state.me.account.ready ? `
      <div class="mandate">
        <b>Mandat de remboursement automatique</b><br>
        En acceptant, vous recevez <b>${eur(l.amount_cents)}</b> maintenant et vous autorisez Entre Potes à prélever
        <b>${eur(l.amount_cents)}</b> sur votre compte${state.me.account.iban ? ' ' + esc(state.me.account.iban) : ''} le <b>${frDate(l.due_date)}</b>
        pour le reverser à ${esc(l.lender.name)}.
        <label><input type="checkbox" id="mandate-${l.id}"> J’accepte le prélèvement automatique à cette date.</label>
      </div>
      <div class="row">
        <button data-act="accept" data-id="${l.id}">Accepter et recevoir</button>
        <button class="ghost" data-act="decline" data-id="${l.id}">Refuser</button>
      </div>`
      : `<p class="meta">➡️ Reliez votre compte bancaire pour accepter ce prêt.</p>
         <div class="row"><button class="ghost" data-act="decline" data-id="${l.id}">Refuser</button></div>`;
  }
  if (['active', 'late'].includes(l.status) && !lender) {
    actions = `<div class="row"><button class="ghost" data-act="repay" data-id="${l.id}">Rembourser maintenant</button></div>`;
  }

  return `<article class="loan">
    <div class="loan-head">
      <div>
        <div class="amount">${eur(l.amount_cents)}</div>
        <div>${lender ? 'Prêté à' : 'Emprunté à'} <span class="who">${esc(other)}</span></div>
      </div>
      <span class="badge b-${l.status}">${STATUS[l.status] || l.status}</span>
    </div>
    ${progress}
    <div class="meta">Échéance : ${frDate(l.due_date)}${when ? ' · ' + when : ''}</div>
    ${l.note ? `<div class="note">« ${esc(l.note)} »</div>` : ''}
    ${actions}
    ${l.transactions.length ? `<details><summary>Historique (${l.transactions.length})</summary>
      ${l.transactions.map((t) => `<div class="tx"><span>${TX[t.type] || t.type}${t.detail ? ' · ' + esc(t.detail) : ''}</span><span>${eur(t.amount_cents)}</span></div>`).join('')}
    </details>` : ''}
  </article>`;
}

function dashboardView() {
  const lent = state.loans.filter((l) => l.role === 'lender');
  const borrowed = state.loans.filter((l) => l.role === 'borrower');
  // Si quelqu'un m'attend, on ouvre directement l'onglet « Je dois »
  if (!state.tabChosen && borrowed.some((l) => l.status === 'pending_borrower')) state.tab = 'borrowed';
  const list = state.tab === 'lent' ? lent : borrowed;

  return `
  <div class="grid">
    <div class="stack">${accountCard()}<div class="o-lend">${lendCard()}</div><div class="o-demo">${demoCard()}</div></div>
    <div class="stack">
      <div class="card o-loans">
        <div class="segment" role="tablist">
          <button data-seg="lent" class="${state.tab === 'lent' ? 'on' : ''}">On me doit · ${lent.length}</button>
          <button data-seg="borrowed" class="${state.tab === 'borrowed' ? 'on' : ''}">Je dois · ${borrowed.length}</button>
        </div>
        ${list.length ? list.map(loanView).join('')
          : `<div class="empty">${state.tab === 'lent' ? 'Aucun prêt pour l’instant.<br>Les bons comptes commencent ici.' : 'Vous ne devez rien à personne 🙌'}</div>`}
      </div>
      <div class="o-notifs">${notifCard()}</div>
    </div>
  </div>`;
}

function bindDashboard() {
  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = () => fn(el); };
  const go = (path) => (btn) => act(btn, async () => { const { url } = await api(path, {}); location.href = url; });

  on('goOnboarding', go('/account/onboarding'));
  on('goMandate', go('/account/mandate'));
  on('recheck', (btn) => act(btn, () => refresh(true)));
  on('readAll', (btn) => act(btn, () => api('/notifications/read', {})));

  $app.querySelectorAll('[data-seg]').forEach((b) => (b.onclick = () => { state.tab = b.dataset.seg; state.tabChosen = true; render(); }));

  const accountForm = document.getElementById('accountForm');
  if (accountForm) accountForm.onsubmit = (e) => {
    e.preventDefault();
    act(e.submitter, () => api('/account', Object.fromEntries(new FormData(accountForm))), 'Compte relié ✅');
  };

  const lendForm = document.getElementById('lendForm');
  lendForm.onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(lendForm));
    const btn = e.submitter;
    btn.disabled = true;
    try {
      const r = await api('/loans', {
        borrowerEmail: f.borrowerEmail,
        amountCents: Math.round(parseFloat(String(f.amount).replace(',', '.')) * 100),
        dueDate: f.dueDate,
        note: f.note,
      });
      if (r.redirectUrl) { location.href = r.redirectUrl; return; } // paiement Stripe Checkout
      toast('Argent déposé — votre ami a été prévenu 🎉');
      state.tab = 'lent';
      await refresh();
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
    }
  };

  const demoForm = document.getElementById('demoForm');
  if (demoForm) demoForm.onsubmit = (e) => {
    e.preventDefault();
    act(e.submitter, async () => {
      const r = await api('/demo/run-scheduler', { date: new FormData(demoForm).get('date') });
      toast(`${r.processed} prêt(s) à échéance traité(s) au ${frDate(r.date)}`);
    });
  };

  const balanceForm = document.getElementById('balanceForm');
  if (balanceForm) balanceForm.onsubmit = (e) => {
    e.preventDefault();
    const v = parseFloat(String(new FormData(balanceForm).get('balance')).replace(',', '.'));
    act(e.submitter, () => api('/demo/balance', { balance_cents: Math.round(v * 100) }), 'Solde mis à jour');
  };

  $app.querySelectorAll('[data-act]').forEach((btn) => {
    btn.onclick = () => {
      const { act: a, id } = btn.dataset;
      if (a === 'accept' && !document.getElementById('mandate-' + id).checked) {
        return toast('Cochez le mandat de prélèvement pour accepter.', true);
      }
      if (a === 'cancel' && !confirm('Annuler ce prêt ?')) return;
      if (a === 'repay' && !confirm('Rembourser maintenant ?')) return;
      const msgs = { accept: 'Argent reçu 💰', decline: 'Prêt refusé', cancel: 'Prêt annulé', repay: 'Remboursement lancé, merci ! 🙌' };
      act(btn, () => api(`/loans/${id}/${a}`, {}), msgs[a]);
    };
  });
}

// Rafraîchissement périodique (sans effacer un formulaire en cours de saisie)
setInterval(async () => {
  if (!state.token || document.visibilityState !== 'visible') return;
  if (['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
  try {
    const next = await load();
    if (JSON.stringify(next) === JSON.stringify({ me: state.me, loans: state.loans, notifs: state.notifs })) return;
    Object.assign(state, next);
    render();
  } catch { /* ignoré */ }
}, 30000);

(async () => {
  const returned = await handleStripeReturn();
  await refresh(returned);
})();
