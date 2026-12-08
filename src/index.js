const path = require('node:path');
const { openDb } = require('./db');
const { createSimulatedProvider } = require('./payments/simulated');
const { createLoanService } = require('./loans');
const { createScheduler, createClock } = require('./scheduler');
const { createApp } = require('./server');

const PORT = Number(process.env.PORT) || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'recouvrement.db');
const DEMO = process.env.NODE_ENV !== 'production';

const db = openDb(DB_FILE);
const provider = createSimulatedProvider(db);
const clock = createClock();
const loans = createLoanService(db, provider, { today: clock.today });
const scheduler = createScheduler(loans, { clock, intervalMs: Number(process.env.SCHEDULER_MS) || 60_000 });
const app = createApp({ db, loans, scheduler, provider, enableDemo: DEMO });

scheduler.start();
app.listen(PORT, () => {
  console.log(`Recouvrement amical → http://localhost:${PORT}${DEMO ? '  (mode démo)' : ''}`);
});
