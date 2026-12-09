/**
 * Traitement des événements Stripe (webhooks + retour de Checkout).
 * Tous les gestionnaires sont idempotents : un événement rejoué ne fait rien de plus.
 */
function createStripeEvents({ stripe, provider, loans }) {
  async function handleCheckoutSession(session) {
    const kind = session.metadata?.kind;
    if (kind === 'setup') return provider.saveSetupSession(session);
    if (kind === 'deposit') {
      const loanId = Number(session.metadata.loan_id);
      const r = await provider.depositOutcome(session);
      if (r.status === 'succeeded') await loans.markDeposited(loanId, { ref: r.ref, charge: r.charge });
      if (r.status === 'failed') await loans.markDepositFailed(loanId, r.reason);
    }
  }

  async function handleEvent(event) {
    const obj = event.data.object;
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
      case 'checkout.session.expired':
        return handleCheckoutSession(obj);
      case 'checkout.session.async_payment_failed':
        if (obj.metadata?.kind === 'deposit') await loans.markDepositFailed(Number(obj.metadata.loan_id), 'Prélèvement refusé');
        return;
      case 'payment_intent.succeeded':
        if (obj.metadata?.kind === 'repayment') await loans.completeRepayment(Number(obj.metadata.loan_id));
        return;
      case 'payment_intent.payment_failed':
        if (obj.metadata?.kind === 'repayment') {
          await loans.failRepayment(Number(obj.metadata.loan_id), obj.last_payment_error?.message || 'Prélèvement refusé');
        }
        return;
      default:
    }
  }

  /** Au retour de Checkout, on relit la session : marche même sans webhook (dev local). */
  async function syncCheckoutSession(sessionId, userId) {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const owner = session.metadata?.kind === 'setup' ? Number(session.metadata.user_id) : null;
    if (owner !== null && owner !== userId) return { ok: false };
    await handleCheckoutSession(session);
    return { ok: true, kind: session.metadata?.kind };
  }

  return { handleEvent, syncCheckoutSession };
}

module.exports = { createStripeEvents };
