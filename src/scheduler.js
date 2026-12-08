/**
 * Planificateur des virements automatiques.
 * Vérifie périodiquement les prêts arrivés à échéance et déclenche le prélèvement.
 * Chaque prêt n'est tenté qu'une fois par jour ; en cas d'échec, nouvel essai le lendemain.
 */
function createScheduler(loans, { intervalMs = 60_000, clock, logger = console } = {}) {
  let timer = null;
  let running = null; // évite deux passages simultanés

  async function tick() {
    try {
      const r = await loans.runDueRepayments();
      if (r.processed) {
        const ok = r.results.filter((x) => x.status === 'succeeded').length;
        const pending = r.results.filter((x) => x.status === 'processing').length;
        logger.log(`[planificateur] ${r.date} : ${r.processed} prêt(s) à échéance, ${ok} remboursé(s), ${pending} en cours.`);
      }
      return r;
    } catch (e) {
      logger.error('[planificateur] erreur', e);
      return { error: e.message };
    }
  }

  function exclusive(fn) {
    const run = (running || Promise.resolve()).then(fn, fn);
    running = run.finally(() => { if (running === run) running = null; });
    return run;
  }

  return {
    start() {
      if (!timer) {
        exclusive(tick);
        timer = setInterval(() => { if (!running) exclusive(tick); }, intervalMs);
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
        return exclusive(async () => {
          clock.set(date);
          try { return await tick(); } finally { clock.set(null); }
        });
      }
      return exclusive(tick);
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
