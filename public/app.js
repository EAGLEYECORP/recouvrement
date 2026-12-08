'use strict';

const $app = document.getElementById('app');
const $userbar = document.getElementById('userbar');
let state = { token: localStorage.getItem('token'), me: null, loans: [], notifs: [], authTab: 'login' };

// ------------------------------------------------------------------ utilitaires
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const eur = (c) => (c / 100).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });
const frDate = (iso) => new Date(iso + 'T12:00:00').toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
const dt = (s) => new Date(s.replace(' ', 'T') + 'Z').toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
const tomorrow = () => { const d = new Date(); d.setDate(d.getDate() + 1); return d.toISOString().slice(0, 10); };
const daysUntil = (iso) => Math.round((new Date(iso + 'T00:00:00') - new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00')) / 86400000);

const STATUS = {
  pending_borrower: 'En attente de l’ami',
  active: 'En cours',
  late: 'En retard',
  repaid: 'Remboursé',
  cancelled: 'Annulé',
  declined: 'Refusé',
};
const TX = { deposit: 'Dépôt', disbursement: 'Versement', repayment: 'Remboursement', refund: 'Restitution', failed_repayment: 'Échec de prélèvement' };

function toast(msg, err = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'show' + (err ? ' err' : '');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.className = ''), 3500);
}

async function api(path, body) {
  const res = await fetch('/api' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') { logout(true); }
  if (!res.ok) throw new Error(data.error || 'Erreur réseau');
  return data;
}

/** Exécute une action en désactivant le bouton, puis rafraîchit. */
async function act(btn, fn, okMsg) {
  if (btn) btn.disabled = true;
  try {
    await fn();
    if (okMsg) toast(okMsg);
    await refresh();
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

async function refresh() {
  if (!state.token) return render();
  try {
    const [me, loans, notifs] = await Promise.all([api('/me'), api('/loans'), api('/notifications')]);
    Object.assign(state, { me, loans, notifs });
  } catch { /* géré par api() */ }
  render();
}

// ------------------------------------------------------------------ vues
function render() {
  if (!state.token || !state.me) {
    $userbar.innerHTML = '';
    $app.innerHTML = authView();
    return bindAuth();
  }
  const unread = state.notifs.filter((n) => !n.read).length;
  $userbar.innerHTML = `<span>Salut ${esc(state.me.user.name)} 👋</span>
    ${unread ? `<span class="badge b-pending_borrower">${unread} nouveau${unread > 1 ? 'x' : ''}</span>` : ''}
    <button class="ghost" id="logout">Déconnexion</button>`;
  document.getElementById('logout').onclick = () => logout();
  $app.innerHTML = dashboardView();
  bindDashboard();
}

function authView() {
  const reg = state.authTab === 'register';
  return `
  <section class="auth">
    <h1>Prêter à un ami,<br>sans jamais avoir à relancer.</h1>
    <p class="lead">Vous déposez l’argent, votre ami relie son compte, et le jour J le remboursement se fait tout seul. L’amitié reste intacte.</p>
    <div class="card">
      <div class="tabs">
        <button data-tab="login" class="${reg ? '' : 'on'}">Connexion</button>
        <button data-tab="register" class="${reg ? 'on' : ''}">Créer un compte</button>
      </div>
      <form id="authForm">
        ${reg ? `<label for="name">Prénom</label><input id="name" name="name" required autocomplete="given-name">` : ''}
        <label for="email">E-mail</label><input id="email" name="email" type="email" required autocomplete="email">
        <label for="password">Mot de passe</label>
        <input id="password" name="password" type="password" required minlength="${reg ? 8 : 1}" autocomplete="${reg ? 'new-password' : 'current-password'}">
        <button class="full" type="submit">${reg ? 'Créer mon compte' : 'Se connecter'}</button>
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

function accountCard() {
  const a = state.me.account;
  if (a) {
    return `<div class="card">
      <h2>Mon compte relié</h2>
      <div class="balance">${eur(a.balance_cents)}</div>
      <div class="muted">${esc(a.holder)} · ${esc(a.iban)}</div>
      ${a.provider === 'simulated' ? '<div class="muted" style="margin-top:6px">Solde simulé (mode démo)</div>' : ''}
    </div>`;
  }
  return `<div class="card">
    <h2>Relier mon compte bancaire</h2>
    <p class="muted">Obligatoire pour prêter (dépôt des fonds) ou emprunter (réception de l’argent et remboursement automatique).</p>
    <form id="accountForm">
      <label for="holder">Titulaire du compte</label>
      <input id="holder" name="holder" required value="${esc(state.me.user.name)}">
      <label for="iban">IBAN</label>
      <input id="iban" name="iban" required placeholder="FR76 3000 6000 0112 3456 7890 189" autocomplete="off">
      <button class="full" type="submit">Relier le compte</button>
    </form>
  </div>`;
}

function lendCard() {
  return `<div class="card">
    <h2>Prêter de l’argent</h2>
    <form id="lendForm">
      <label for="borrowerEmail">E-mail de votre ami</label>
      <input id="borrowerEmail" name="borrowerEmail" type="email" required placeholder="ami@exemple.fr">
      <label for="amount">Montant (€)</label>
      <input id="amount" name="amount" type="number" min="1" max="10000" step="0.01" required placeholder="150">
      <label for="dueDate">Date de remboursement</label>
      <input id="dueDate" name="dueDate" type="date" min="${tomorrow()}" required>
      <label for="note">Petit mot (facultatif)</label>
      <textarea id="note" name="note" maxlength="280" placeholder="Pour le loyer, pas de stress 😉"></textarea>
      <button class="full" type="submit" ${state.me.account ? '' : 'disabled title="Reliez d’abord un compte"'}>Déposer l’argent</button>
      ${state.me.account ? '' : '<p class="muted">Reliez d’abord votre compte pour déposer les fonds.</p>'}
    </form>
  </div>`;
}

function notifCard() {
  const unread = state.notifs.some((n) => !n.read);
  return `<div class="card">
    <div class="section-title"><h2 style="margin:0">Notifications</h2>
      ${unread ? '<button class="link" id="readAll">Tout marquer comme lu</button>' : ''}</div>
    ${state.notifs.length ? state.notifs.slice(0, 8).map((n) => `
      <div class="notif ${n.read ? '' : 'unread'}">${esc(n.message)}<time>${dt(n.created_at)}</time></div>`).join('')
      : '<div class="empty">Rien pour l’instant.</div>'}
  </div>`;
}

function demoCard() {
  if (!state.me.demo) return '';
  return `<div class="card demo">
    <h2>Mode démo</h2>
    <p class="muted">Faites comme si on était à une autre date pour voir le virement automatique se déclencher.</p>
    <form id="demoForm" class="row" style="margin-top:0">
      <input name="date" type="date" required style="flex:1;min-width:140px">
      <button class="ghost" type="submit">Lancer les échéances</button>
    </form>
    ${state.me.account ? `<form id="balanceForm" class="row">
      <input name="balance" type="number" min="0" step="0.01" placeholder="Nouveau solde €" required style="flex:1;min-width:140px">
      <button class="ghost" type="submit">Fixer mon solde</button>
    </form>` : ''}
  </div>`;
}

function loanView(l) {
  const lender = l.role === 'lender';
  const other = lender ? (l.borrower.name || l.borrower.email) : l.lender.name;
  const d = daysUntil(l.due_date);
  const when = ['active', 'late'].includes(l.status)
    ? (d > 0 ? `Virement automatique dans ${d} jour${d > 1 ? 's' : ''}` : d === 0 ? 'Virement automatique aujourd’hui' : `Échéance dépassée de ${-d} jour${d < -1 ? 's' : ''} — nouvel essai chaque jour`)
    : '';

  let actions = '';
  if (l.status === 'pending_borrower' && lender) {
    actions = `<div class="row"><button class="danger" data-act="cancel" data-id="${l.id}">Annuler et récupérer l’argent</button></div>`;
  }
  if (l.status === 'pending_borrower' && !lender) {
    actions = state.me.account ? `
      <div class="mandate">
        <b>Mandat de remboursement automatique</b><br>
        En acceptant, vous recevez <b>${eur(l.amount_cents)}</b> maintenant et vous autorisez Entre Potes à prélever
        <b>${eur(l.amount_cents)}</b> sur votre compte ${esc(state.me.account.iban)} le <b>${frDate(l.due_date)}</b>
        pour le reverser à ${esc(l.lender.name)}.
        <label><input type="checkbox" id="mandate-${l.id}"> J’accepte le mandat de prélèvement automatique.</label>
      </div>
      <div class="row">
        <button data-act="accept" data-id="${l.id}">Accepter et recevoir l’argent</button>
        <button class="ghost" data-act="decline" data-id="${l.id}">Refuser</button>
      </div>`
      : `<p class="meta">➡️ Reliez votre compte bancaire (à gauche) pour accepter ce prêt.</p>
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
      <span class="badge b-${l.status}">${STATUS[l.status]}</span>
    </div>
    <div class="meta">Échéance : ${frDate(l.due_date)}${when ? ' · ' + when : ''}</div>
    ${l.note ? `<div class="note">« ${esc(l.note)} »</div>` : ''}
    ${actions}
    <details><summary>Historique (${l.transactions.length})</summary>
      ${l.transactions.map((t) => `<div class="tx"><span>${TX[t.type]} · ${esc(t.detail || '')}</span><span>${eur(t.amount_cents)}</span></div>`).join('')}
    </details>
  </article>`;
}

function dashboardView() {
  const lent = state.loans.filter((l) => l.role === 'lender');
  const borrowed = state.loans.filter((l) => l.role === 'borrower');
  const outstanding = lent.filter((l) => ['pending_borrower', 'active', 'late'].includes(l.status)).reduce((s, l) => s + l.amount_cents, 0);
  const owed = borrowed.filter((l) => ['active', 'late'].includes(l.status)).reduce((s, l) => s + l.amount_cents, 0);

  return `
  ${state.loans.length ? '' : `<div class="steps">
    <div class="step"><b>1. Vous déposez</b><span>L’argent est mis de côté sur un compte séquestre.</span></div>
    <div class="step"><b>2. Votre ami relie son compte</b><span>Il accepte le mandat et reçoit les fonds.</span></div>
    <div class="step"><b>3. Le jour J</b><span>Le virement retour se fait automatiquement.</span></div>
  </div>`}
  <div class="grid">
    <div class="stack">${accountCard()}${lendCard()}${demoCard()}</div>
    <div class="stack">
      <div class="card">
        <div class="section-title"><h2 style="margin:0">On me doit</h2><span class="muted">${eur(outstanding)}</span></div>
        ${lent.length ? lent.map(loanView).join('') : '<div class="empty">Aucun prêt accordé.</div>'}
      </div>
      <div class="card">
        <div class="section-title"><h2 style="margin:0">Je dois</h2><span class="muted">${eur(owed)}</span></div>
        ${borrowed.length ? borrowed.map(loanView).join('') : '<div class="empty">Aucun emprunt.</div>'}
      </div>
      ${notifCard()}
    </div>
  </div>`;
}

function bindDashboard() {
  const accountForm = document.getElementById('accountForm');
  if (accountForm) accountForm.onsubmit = (e) => {
    e.preventDefault();
    act(e.submitter, () => api('/account', Object.fromEntries(new FormData(accountForm))), 'Compte relié ✅');
  };

  const lendForm = document.getElementById('lendForm');
  lendForm.onsubmit = (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(lendForm));
    act(e.submitter, () => api('/loans', {
      borrowerEmail: f.borrowerEmail,
      amountCents: Math.round(parseFloat(f.amount) * 100),
      dueDate: f.dueDate,
      note: f.note,
    }), 'Argent déposé — votre ami a été prévenu 🎉');
  };

  const demoForm = document.getElementById('demoForm');
  if (demoForm) demoForm.onsubmit = (e) => {
    e.preventDefault();
    act(e.submitter, async () => {
      const r = await api('/demo/run-scheduler', { date: new FormData(demoForm).get('date') });
      toast(`${r.processed} prêt(s) traité(s) au ${r.date}`);
    });
  };

  const balanceForm = document.getElementById('balanceForm');
  if (balanceForm) balanceForm.onsubmit = (e) => {
    e.preventDefault();
    const v = parseFloat(new FormData(balanceForm).get('balance'));
    act(e.submitter, () => api('/demo/balance', { balance_cents: Math.round(v * 100) }), 'Solde mis à jour');
  };

  const readAll = document.getElementById('readAll');
  if (readAll) readAll.onclick = () => act(readAll, () => api('/notifications/read', {}));

  $app.querySelectorAll('[data-act]').forEach((btn) => {
    btn.onclick = () => {
      const { act: a, id } = btn.dataset;
      if (a === 'accept' && !document.getElementById('mandate-' + id).checked) {
        return toast('Cochez le mandat de prélèvement pour accepter.', true);
      }
      if (a === 'cancel' && !confirm('Annuler ce prêt et récupérer l’argent ?')) return;
      if (a === 'repay' && !confirm('Rembourser maintenant ?')) return;
      const msgs = { accept: 'Argent reçu 💰', decline: 'Prêt refusé', cancel: 'Prêt annulé, argent restitué', repay: 'Remboursé, merci ! 🙌' };
      act(btn, () => api(`/loans/${id}/${a}`, {}), msgs[a]);
    };
  });
}

// Rafraîchissement périodique pour voir arriver les virements automatiques
// (on ne redessine que si les données ont changé, pour ne pas effacer un formulaire en cours de saisie)
setInterval(async () => {
  if (!state.token || document.visibilityState !== 'visible') return;
  try {
    const [me, loans, notifs] = await Promise.all([api('/me'), api('/loans'), api('/notifications')]);
    if (JSON.stringify([me, loans, notifs]) === JSON.stringify([state.me, state.loans, state.notifs])) return;
    const typing = ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName);
    if (typing) return;
    Object.assign(state, { me, loans, notifs });
    render();
  } catch { /* ignoré */ }
}, 30000);
refresh();
