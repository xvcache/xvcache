# XVcache V1 — Stripe : checklist de mise en production (NE RIEN APPLIQUER sans Julien)

Source : arbitrages A–G de Julien (24/11/2026 14h02, relayés par Mochi) sur la réponse de l'Oracle (message 4ae28c4d), recette Mochi phase 2 ter. Ce document décrit des réglages ; il n'en applique aucun. Aucune clé n'est créée.

## 1. Événements à abonner sur l'endpoint webhook (`POST /stripe/webhook`)
Tous obligatoires (`HANDLED_EVENTS` dans `src/stripe-webhook.ts`) :
- `checkout.session.completed`
- `checkout.session.expired` — seule façon de libérer une réservation de place (jamais à l'aveugle)
- `checkout.session.async_payment_failed`
- `checkout.session.async_payment_succeeded`
- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `customer.subscription.trial_will_end` — J-3, information seulement
- `invoice.created` — arrêt de la facture brouillon d'un essai (environ 1 h avant le prélèvement)
- `invoice.paid`
- `invoice.payment_failed`
- `charge.dispute.created`

Ne jamais faire pointer un endpoint de test vers la production.

## 2. Clé Stripe restreinte (conception seulement — aucune clé créée)
- Variable d'environnement : `XVCACHE_STRIPE_RESTRICTED_KEY` (champ masqué de l'hébergeur). Jamais dans le code, les notes, Obsidian ou une conversation. Une clé secrète complète (`sk_…`) est refusée : uniquement `rk_…`.
- V1 : AUCUN exécuteur n'est branché (`StripeServerApi` est mocké dans les tests). Conséquence : lancement et essais restent fermés tant qu'une session serveur ne peut pas être créée.
- Endpoints exacts (rien d'autre) :
  - `POST /v1/checkout/sessions` — Checkout Sessions: Write — session serveur (lancement après réservation, Essentiel, essai, conversion)
  - `POST /v1/invoices/:id` — Invoices: Write — `auto_advance=false` sur la facture brouillon d'un essai
  - `POST /v1/invoices/:id/finalize` — Invoices: Write — finaliser SANS encaissement (`auto_advance=false`)
  - `POST /v1/invoices/:id/void` — Invoices: Write — annuler la facture
  - `POST /v1/subscriptions/:id` — Subscriptions: Write — `cancel_at_period_end=true` si une carte apparaît sur un essai
  - `DELETE /v1/subscriptions/:id` — Subscriptions: Write — fin d'essai sans prélèvement (remplacé par l'abonnement payé, ou essai hors serveur)
- Permissions minimales : Checkout Sessions Write, Invoices Write, Subscriptions Write ; tout le reste à None (Refunds, Payment Links, Customer portal, Customers, Prices, Webhook Endpoints). Aucun remboursement automatique.
- À vérifier par un humain dans un compte bac à sable isolé avant usage : qu'une session avec `customer` et `line_items[0][price]` passe bien avec ces seules permissions (Stripe peut exiger une lecture Customers/Prices implicite).

## 3. Prix (configuration, pas de code)
- Table de prix (`XVCACHE_STRIPE_PRICE_TABLE` ou `_JSON`) : une ligne par offre, `amount`, `currency: "eur"`, `interval: "month"`.
- Bac à sable recette : Essentiel 29 € = `price_1UfGnFCz8d2UHOH9Z8NL4LxY`, lancement 19 € = `price_1UfGnHCz8d2UHOH9ZH4Lo7Kz`. Production : prix live équivalents, créés par un humain.
- Le serveur refuse de créer une session si la ligne ne respecte pas EUR / montant V1 / mensuel, et ignore (alerte) tout événement d'abonnement dont le prix Stripe a dérivé (montant, devise, récurrence).

## 4. Sessions créées par le serveur
- Mode `subscription`, `payment_method_types[0]=card` (carte seule), `expires_at` = +30 min (minimum Stripe 30 min, maximum 24 h).
- Lancement : réservation atomique avant l'appel (abonnements lancement actifs + réservations ouvertes ≤ 50). Libérée seulement par `checkout.session.expired` / `async_payment_failed`, ou si Stripe n'a pas pu créer la session.
- Essai : `payment_method_collection=if_required`, `subscription_data[trial_period_days]=14`, `subscription_data[trial_settings][end_behavior][missing_payment_method]=cancel`.
- Tout checkout qui n'a pas été créé par le serveur (Payment Link historique, référence inconnue) : aucune clé ; argent encaissé → action humaine `refund_and_cancel` ; essai → `cancel_trial_subscription`.

## 5. Réglages du Dashboard (à faire par un humain)
- Désactiver tous les Payment Links historiques de lancement et d'essai ; aucun lien public réutilisable pour le lancement.
- Portail client : NE PAS permettre l'ajout / la mise à jour du moyen de paiement pendant un essai (ou portail désactivé en V1) ; changement d'offre désactivé. Le serveur neutralise de toute façon une carte ajoutée sur un essai (`stop_trial_charges`, puis arrêt de la facture brouillon).
- Relances des paiements échoués (Smart Retries + e-mails Stripe) activées : `past_due` garde la place jusqu'à la fin effective, avec une action `past_due_follow_up` et une alerte.
