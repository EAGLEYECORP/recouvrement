/**
 * Planificateur des virements automatiques.
 * Vérifie périodiquement les prêts arrivés à échéance et déclenche le prélèvement.
 * Chaque prêt n'est tenté qu'une fois par jour ; en cas d'échec, nouvel essai le lendemain.
 */
function createScheduler(loans, { intervalMs = 60_000, clock, logger = console } = {}) {
  let timer = null;

  function tick() {
    try {
      const r = loans.runDueRepayments();
      if (r.processed) {
        const ok = r.results.filter((x) => x.ok).length;
        logger.log(`[planificateur] ${r.date} : ${r.processed} prêt(s) à échéance, ${ok} remboursé(s).`);
      }
      return r;
    } catch (e) {
      logger.error('[planificateur] erreur', e);
      return { error: e.message };
    }
  }

  return {
    start() {
      if (!timer) {
        tick();
        timer = setInterval(tick, intervalMs);
        timer.unref?.();
      }
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
    /** Exécution immédiate, éventuellement à une date simulée (mode démo). */
    runNow(date) {
      if (date && clock) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Object.assign(new Error('Date invalide.'), { status: 400 });
        clock.set(date);
        try { return tick(); } finally { clock.set(null); }
      }
      return tick();
    },
  };
}

/** Horloge remplaçable (permet la simulation de date en mode démo). */
function createClock() {
  let override = null;
  return {
    today: () => override || new Date().toISOString().slice(0, 10),
    set: (d) => { override = d; },
  };
}

module.exports = { createScheduler, createClock };
