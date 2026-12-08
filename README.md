# Entre Potes — prêts entre amis, remboursés automatiquement

Application de **recouvrement amical** : quand un ami prête de l'argent à un autre, tout passe par l'application.

1. **Le prêteur dépose l'argent.** Il relie son compte, saisit l'e-mail de son ami, le montant et la date de remboursement. Les fonds sont débités et mis sur un **compte séquestre**.
2. **L'emprunteur relie son compte pour y avoir accès.** Il accepte un **mandat de prélèvement automatique** à la date prévue et reçoit immédiatement l'argent.
3. **Le jour de l'échéance, le virement se fait tout seul.** Un planificateur prélève l'emprunteur et crédite le prêteur. Si le compte n'est pas assez approvisionné, le prêt passe « En retard », les deux amis sont prévenus et un nouvel essai a lieu chaque jour.

Autres fonctions : remboursement anticipé, annulation par le prêteur (tant que l'ami n'a pas accepté) ou refus par l'emprunteur (le dépôt est alors restitué), historique des mouvements, notifications, contrôle des IBAN (mod-97).

## Lancer

Node.js ≥ 22.13 (utilise `node:sqlite`, aucune dépendance native).

```bash
npm install
npm start          # http://localhost:3000
npm test
```

Variables : `PORT`, `DB_FILE` (par défaut `data/recouvrement.db`), `SCHEDULER_MS` (intervalle du planificateur, 60 s), `NODE_ENV=production` (désactive le mode démo).

### Mode démo

Hors production, un panneau « Mode démo » permet de **simuler une date** (pour déclencher les virements automatiques sans attendre) et de **fixer son solde** (pour tester un échec de prélèvement). Chaque compte relié démarre avec 1 000 € fictifs.

## Architecture

```
src/
  index.js              démarrage (serveur + planificateur)
  server.js             API REST Express + fichiers statiques
  loans.js              logique métier (dépôt, acceptation, remboursement…)
  scheduler.js          virements automatiques à l'échéance
  payments/simulated.js prestataire de paiement simulé
  db.js, auth.js, iban.js
public/                 interface web (HTML/CSS/JS sans framework)
test/                   tests (node:test)
```

## ⚠️ Avant de manipuler de vrais euros

Les mouvements d'argent passent par `src/payments/simulated.js`, qui **simule** un prestataire de paiement. Pour de l'argent réel il faut le remplacer par un PSP agréé qui gère le séquestre et le prélèvement SEPA (ex. Stripe Connect, Mangopay, Lemonway, GoCardless), en implémentant la même interface (`linkAccount`, `balance`, `debit`, `credit`). Détenir des fonds pour le compte de tiers est une activité réglementée (agrément d'établissement de paiement / agent de PSP, KYC, mandat SEPA signé). Le prestataire porte ces obligations.
