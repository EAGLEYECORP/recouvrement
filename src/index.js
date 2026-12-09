// Serveur Node classique (Render, Docker, local). Sur Netlify, voir netlify/functions/.
const { buildRuntime } = require('./runtime');

const PORT = Number(process.env.PORT) || 3000;

buildRuntime()
  .then(({ app, scheduler, provider, demo }) => {
    scheduler.start();
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Entre Potes → http://localhost:${PORT}  [base : ${process.env.DATABASE_URL || process.env.NETLIFY_DB_URL ? 'postgres' : 'pglite'} · paiements : ${provider.name}${demo ? ' · mode démo' : ''}]`);
    });
  })
  .catch((e) => {
    console.error(`Démarrage impossible : ${e.message}`);
    process.exit(1);
  });
