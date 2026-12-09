# Entre Potes — *Les bons comptes font les bons amis*

Application de **recouvrement amical** : quand un ami prête de l'argent à un autre, tout passe par l'application.

1. **Le prêteur dépose l'argent.** Il relie son compte, saisit l'e-mail de son ami, le montant et la date de remboursement. Les fonds sont débités et mis sur un **compte séquestre**.
2. **L'emprunteur relie son compte pour y avoir accès.** Il accepte un **mandat de prélèvement automatique** à la date prévue et reçoit immédiatement l'argent.
3. **Le jour de l'échéance, le virement se fait tout seul.** Un planificateur prélève l'emprunteur et crédite le prêteur. Si le compte n'est pas assez approvisionné, le prêt passe « En retard », les deux amis sont prévenus et un nouvel essai a lieu chaque jour.

Autres fonctions : remboursement anticipé, annulation par le prêteur (tant que l'ami n'a pas accepté) ou refus par l'emprunteur (le dépôt est alors restitué), historique des mouvements, notifications, contrôle des IBAN (mod-97).

## Lancer

Node.js ≥ 22. Base PostgreSQL : Supabase en production, PGlite automatique en local.

```bash
npm install
npm start          # http://localhost:3000
npm test
```

Variables : `PORT`, `DATABASE_URL`, `CRON_SECRET`, `SCHEDULER_MS` (intervalle du planificateur, 60 s), `NODE_ENV=production`, `DEMO_MODE`.

### Mode démo

Hors production, un panneau « Mode démo » permet de **simuler une date** (pour déclencher les virements automatiques sans attendre) et de **fixer son solde** (pour tester un échec de prélèvement). Chaque compte relié démarre avec 1 000 € fictifs.

## Architecture

```
src/
  index.js              démarrage (serveur + planificateur)
  server.js             API REST Express + fichiers statiques
  loans.js              logique métier (dépôt, acceptation, remboursement…)
  scheduler.js          virements automatiques à l'échéance
  payments/stripe.js    Stripe Connect (vrais virements)
  payments/stripe-events.js  webhooks Stripe
  payments/simulated.js prestataire simulé (démo)
  db.js, auth.js, iban.js
public/                 interface web (HTML/CSS/JS sans framework)
test/                   tests (node:test)
```

## Mise en ligne (gratuite) : Render + Supabase

- **Serveur** : Render, offre gratuite (`render.yaml`, déploiement en un clic : https://render.com/deploy?repo=https://github.com/eagleyecorp/recouvrement).
- **Base de données** : Postgres Supabase, offre gratuite. `DATABASE_URL` = chaîne du **pooler en mode session** (port 5432, compatible IPv4). La connexion directe `db.<ref>.supabase.co` est en IPv6 seulement et ne marche pas depuis Render.
- **Réveil** : Render endort les serveurs gratuits au bout de 15 minutes. Un job `pg_cron` de Supabase appelle `POST /api/cron/run` chaque heure, avec l'en-tête `x-cron-secret: $CRON_SECRET`. Ça réveille le serveur et lance les virements du jour. Ça garde aussi le projet Supabase actif.
- **Démo publique** : `DEMO_MODE=1` sans clé Stripe, argent fictif.
- **Vrais virements** : ajouter `STRIPE_SECRET_KEY` (live) et `STRIPE_WEBHOOK_SECRET`, puis retirer `DEMO_MODE`.

En local, sans `DATABASE_URL`, l'application utilise PGlite (vrai Postgres en WebAssembly) dans `data/pglite`. Rien à installer.

Un `Dockerfile` est aussi fourni pour les autres hébergeurs.

## Vrais virements avec Stripe Connect

Définissez `STRIPE_SECRET_KEY` (voir `.env.example`) et l'application passe du simulateur à Stripe.

| Étape | Ce qui se passe chez Stripe |
|---|---|
| Relier son compte (1) | Compte **Connect Express** créé, onboarding hébergé par Stripe (identité + IBAN de versement) |
| Relier son compte (2) | **Checkout en mode setup** : mandat de prélèvement **SEPA** enregistré |
| Le prêteur dépose | **Checkout** (carte ou SEPA). Les fonds restent sur le solde de la plateforme = séquestre |
| L'ami accepte | **Transfer** du dépôt vers son compte Connect (puis versement sur sa banque) |
| Jour de l'échéance | **PaymentIntent SEPA off-session** sur le mandat de l'ami, puis **Transfer** vers le prêteur dès confirmation |
| Échec du prélèvement | Prêt « En retard », nouvel essai chaque jour (nouvelle clé d'idempotence) |
| Annulation / refus | **Refund** du dépôt |

Chaque mouvement d'argent utilise une clé d'idempotence, et chaque changement d'état passe par une mise à jour conditionnelle. Un double clic, un webhook rejoué ou deux passages du planificateur ne déplacent donc jamais l'argent deux fois.

### Mise en route (mode test)

1. Activez **Connect** dans le tableau de bord Stripe (https://dashboard.stripe.com/test/connect), avec la France comme pays de la plateforme.
2. Activez le moyen de paiement **Prélèvement SEPA** (Settings → Payment methods).
3. Créez un webhook vers `https://VOTRE-DOMAINE/api/stripe/webhook` avec les événements :
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `payment_intent.succeeded`, `payment_intent.payment_failed`.
   En local : `stripe listen --forward-to localhost:3000/api/stripe/webhook`.
4. `STRIPE_SECRET_KEY=sk_test_… STRIPE_WEBHOOK_SECRET=whsec_… APP_URL=http://localhost:3000 npm start`

IBAN de test pour le mandat : `FR1420041010050500013M02606` (succès) ou `FR8420041010050500013M02607` (échec). Sans webhook, l'application relit la session au retour de Checkout et le planificateur vérifie les prélèvements en cours : le parcours fonctionne quand même.

### Avant la production

- **Réglementation** : avec Connect, c'est Stripe qui détient les fonds et fait la vérification d'identité (KYC). Faites quand même valider le modèle (prêts entre particuliers, séquestre) par Stripe et par un juriste.
- **Frais** : les frais Stripe (paiement, Connect, virements) sont à la charge de la plateforme. Ajoutez une commission si besoin, par exemple un montant prélevé sur la plateforme avant le Transfer.
- **Délais SEPA** : un prélèvement SEPA met 2 à 5 jours ouvrés à être confirmé. Le prêteur est crédité à la confirmation, pas le jour même.
- `NODE_ENV=production` désactive le mode démo et exige une clé Stripe.
