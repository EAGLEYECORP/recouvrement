const { AppError } = require('../errors');

/**
 * Prestataire Stripe Connect — vrais virements.
 *
 * Flux d'argent (« separate charges and transfers ») :
 *   • Chaque utilisateur a :
 *       – un compte Connect Express (pour RECEVOIR : l'emprunteur reçoit le prêt,
 *         le prêteur reçoit le remboursement ; Stripe vire ensuite vers sa banque) ;
 *       – un Customer avec un mandat SEPA (pour ÊTRE PRÉLEVÉ à l'échéance).
 *   • Dépôt : le prêteur paie via Stripe Checkout (carte ou SEPA). Les fonds restent
 *     sur le solde de la plateforme = séquestre.
 *   • Acceptation : Transfer du dépôt vers le compte Connect de l'emprunteur.
 *   • Échéance : PaymentIntent SEPA off-session sur le mandat de l'emprunteur
 *     (asynchrone, quelques jours ouvrés), puis Transfer vers le compte Connect du prêteur.
 *   • Annulation / refus : Refund du dépôt.
 *
 * Toutes les écritures utilisent des clés d'idempotence : un double clic ou un
 * webhook rejoué ne peut pas déplacer l'argent deux fois.
 */
function createStripeProvider(db, stripe, { country = 'FR', accountCacheMs = 30_000 } = {}) {
  const FIELDS = ['account_id', 'customer_id', 'payment_method_id', 'iban_masked'];
  const profile = async (userId) => (await db.get('SELECT * FROM stripe_profiles WHERE user_id = ?', [userId])) || {};
  const upsert = async (userId, fields) => {
    await db.run('INSERT INTO stripe_profiles (user_id) VALUES (?) ON CONFLICT (user_id) DO NOTHING', [userId]);
    for (const [k, v] of Object.entries(fields)) {
      if (!FIELDS.includes(k)) throw new Error(`champ inconnu ${k}`);
      await db.run(`UPDATE stripe_profiles SET ${k} = ? WHERE user_id = ?`, [v, userId]);
    }
  };

  const accountCache = new Map();
  async function retrieveAccount(accountId, fresh = false) {
    const hit = accountCache.get(accountId);
    if (!fresh && hit && Date.now() - hit.at < accountCacheMs) return hit.account;
    const account = await stripe.accounts.retrieve(accountId);
    accountCache.set(accountId, { account, at: Date.now() });
    return account;
  }

  async function ensureCustomer(user) {
    const p = await profile(user.id);
    if (p.customer_id) return p.customer_id;
    const c = await stripe.customers.create(
      { email: user.email, name: user.name, metadata: { user_id: String(user.id) } },
      { idempotencyKey: `customer-${user.id}` },
    );
    await upsert(user.id, { customer_id: c.id });
    return c.id;
  }

  async function ensureConnectAccount(user) {
    const p = await profile(user.id);
    if (p.account_id) return p.account_id;
    const a = await stripe.accounts.create({
      type: 'express',
      country,
      email: user.email,
      business_type: 'individual',
      capabilities: { transfers: { requested: true } },
      business_profile: { product_description: 'Remboursement de prêts entre amis' },
      metadata: { user_id: String(user.id) },
    }, { idempotencyKey: `account-${user.id}` });
    await upsert(user.id, { account_id: a.id });
    return a.id;
  }

  const mapPaymentIntent = (pi) => {
    if (pi.status === 'succeeded') return { status: 'succeeded', ref: pi.id };
    if (['processing', 'requires_capture'].includes(pi.status)) return { status: 'processing', ref: pi.id };
    const reason = pi.last_payment_error?.message || 'Prélèvement refusé';
    return { status: 'failed', ref: pi.id, reason };
  };

  async function chargeOf(paymentIntentId) {
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
    return typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge?.id;
  }

  return {
    name: 'stripe',
    kind: 'hosted',

    async getAccount(user, { fresh = false } = {}) {
      const p = await profile(user.id);
      let canReceive = false;
      if (p.account_id) {
        const a = await retrieveAccount(p.account_id, fresh);
        canReceive = a.capabilities?.transfers === 'active';
      }
      const canPay = Boolean(p.payment_method_id);
      return { ready: canPay && canReceive, canPay, canReceive, holder: user.name, iban: p.iban_masked || null };
    },

    /** Étape « recevoir » : onboarding Connect hébergé par Stripe (identité + IBAN de versement). */
    async onboardingLink(user, { baseUrl }) {
      const accountId = await ensureConnectAccount(user);
      const link = await stripe.accountLinks.create({
        account: accountId,
        type: 'account_onboarding',
        refresh_url: `${baseUrl}/?stripe=onboarding_refresh`,
        return_url: `${baseUrl}/?stripe=onboarding_done`,
      });
      return { url: link.url };
    },

    /** Étape « payer » : mandat de prélèvement SEPA via Checkout en mode setup. */
    async mandateLink(user, { baseUrl }) {
      const customer = await ensureCustomer(user);
      const session = await stripe.checkout.sessions.create({
        mode: 'setup',
        customer,
        payment_method_types: ['sepa_debit'],
        currency: 'eur',
        metadata: { kind: 'setup', user_id: String(user.id) },
        success_url: `${baseUrl}/?stripe=setup&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/?stripe=setup_cancelled`,
      });
      return { url: session.url };
    },

    /** Enregistre le mandat SEPA une fois la session de setup terminée. */
    async saveSetupSession(session) {
      const userId = Number(session.metadata?.user_id);
      if (!userId || session.status !== 'complete') return;
      const siId = typeof session.setup_intent === 'string' ? session.setup_intent : session.setup_intent?.id;
      const si = await stripe.setupIntents.retrieve(siId, { expand: ['payment_method'] });
      if (si.status !== 'succeeded') return;
      const pm = si.payment_method;
      const sepa = pm.sepa_debit || {};
      await upsert(userId, {
        payment_method_id: pm.id,
        iban_masked: sepa.last4 ? `${sepa.country || ''}•• •••• ${sepa.last4}` : null,
      });
      await stripe.customers.update(session.customer, { invoice_settings: { default_payment_method: pm.id } });
    },

    async collectDeposit(loan, lender, { baseUrl }) {
      const customer = await ensureCustomer(lender);
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        customer,
        line_items: [{
          quantity: 1,
          price_data: {
            currency: 'eur',
            unit_amount: loan.amount_cents,
            product_data: { name: `Prêt à ${loan.borrower_email}`, description: `Remboursement automatique le ${loan.due_date}` },
          },
        }],
        payment_intent_data: {
          transfer_group: `loan_${loan.id}`,
          metadata: { kind: 'deposit', loan_id: String(loan.id) },
        },
        metadata: { kind: 'deposit', loan_id: String(loan.id) },
        success_url: `${baseUrl}/?stripe=deposit&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/?stripe=deposit_cancelled&loan=${loan.id}`,
      }, { idempotencyKey: `deposit-session-${loan.id}` });
      return { status: 'redirect', url: session.url, session: session.id };
    },

    /** Résultat d'une session de dépôt -> { status, ref, charge } */
    async depositOutcome(session) {
      if (session.payment_status === 'paid') {
        const piId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
        return { status: 'succeeded', ref: piId, charge: await chargeOf(piId) };
      }
      if (session.status === 'expired') return { status: 'failed', reason: 'Paiement abandonné' };
      return { status: 'processing' }; // SEPA : en attente de confirmation bancaire
    },

    async abandonDeposit(loan) {
      if (!loan.deposit_session) return;
      try { await stripe.checkout.sessions.expire(loan.deposit_session); } catch { /* déjà payée ou expirée */ }
    },

    async disburse(loan, borrower) {
      const { account_id: destination } = await profile(borrower.id);
      if (!destination) throw new AppError(400, "Le compte de réception n'est pas configuré.");
      await stripe.transfers.create({
        amount: loan.amount_cents,
        currency: 'eur',
        destination,
        transfer_group: `loan_${loan.id}`,
        source_transaction: loan.deposit_charge || undefined,
        metadata: { kind: 'disbursement', loan_id: String(loan.id) },
      }, { idempotencyKey: `disburse-${loan.id}` });
    },

    async refundDeposit(loan) {
      await stripe.refunds.create(
        { payment_intent: loan.deposit_ref, metadata: { loan_id: String(loan.id) } },
        { idempotencyKey: `refund-${loan.id}` },
      );
    },

    async collectRepayment(loan, borrower, { attempt }) {
      const p = await profile(borrower.id);
      if (!p.customer_id || !p.payment_method_id) return { status: 'failed', reason: 'Aucun mandat de prélèvement' };
      try {
        const pi = await stripe.paymentIntents.create({
          amount: loan.amount_cents - loan.repaid_cents,
          currency: 'eur',
          customer: p.customer_id,
          payment_method: p.payment_method_id,
          payment_method_types: ['sepa_debit'],
          off_session: true,
          confirm: true,
          transfer_group: `loan_${loan.id}`,
          description: `Remboursement prêt #${loan.id}`,
          metadata: { kind: 'repayment', loan_id: String(loan.id) },
        }, { idempotencyKey: `repay-${loan.id}-${attempt}` });
        return mapPaymentIntent(pi);
      } catch (e) {
        if (e.type === 'StripeCardError' || e.raw?.payment_intent) {
          return { status: 'failed', ref: e.raw?.payment_intent?.id, reason: e.message };
        }
        throw e;
      }
    },

    async checkRepayment(loan) {
      if (!loan.repayment_ref) return { status: 'processing' };
      return mapPaymentIntent(await stripe.paymentIntents.retrieve(loan.repayment_ref));
    },

    async payLender(loan, lender) {
      const { account_id: destination } = await profile(lender.id);
      if (!destination) throw new AppError(400, "Le prêteur n'a pas de compte de réception.");
      await stripe.transfers.create({
        amount: loan.amount_cents - loan.repaid_cents,
        currency: 'eur',
        destination,
        transfer_group: `loan_${loan.id}`,
        source_transaction: loan.repayment_ref ? await chargeOf(loan.repayment_ref) : undefined,
        metadata: { kind: 'repayment_payout', loan_id: String(loan.id) },
      }, { idempotencyKey: `payout-${loan.id}` });
    },
  };
}

module.exports = { createStripeProvider };
