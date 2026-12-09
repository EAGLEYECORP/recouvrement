// API Express servie par une fonction Netlify (une connexion Postgres par conteneur, réutilisée).
const serverless = require('serverless-http');

// Sans clé Stripe configurée dans Netlify : mode démo (argent fictif)
if (!process.env.STRIPE_SECRET_KEY && !process.env.DEMO_MODE) process.env.DEMO_MODE = '1';
const { buildRuntime } = require('../../src/runtime');

let handlerPromise;

function getHandler() {
  if (!handlerPromise) {
    handlerPromise = buildRuntime({ serverless: true }).then(({ app }) => {
      // Netlify peut transmettre le chemin interne de la fonction : on restaure /api/... ou /healthz
      const wrapper = (req, res) => {
        const prefix = '/.netlify/functions/api';
        if (req.url.startsWith(prefix)) {
          const rest = req.url.slice(prefix.length) || '/';
          req.url = rest.startsWith('/healthz') ? rest : `/api${rest}`;
        }
        return app(req, res);
      };
      return serverless(wrapper, { binary: ['application/octet-stream', 'image/*'] });
    }).catch((e) => { handlerPromise = undefined; throw e; });
  }
  return handlerPromise;
}

exports.handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;
  const handler = await getHandler();
  return handler(event, context);
};
