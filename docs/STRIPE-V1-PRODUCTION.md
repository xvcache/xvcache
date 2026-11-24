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

### 2 bis. Permissions observées en recette (phase 3, Mochi, 24/11/2026 — bac à sable)

Appels réellement faits par le serveur pendant toute la phase 3 (journal `P3-41-appels-serveur-stripe.txt`, 71 réponses, toutes `livemode=false`) :

| Appels | Endpoint | Résultat |
|---|---|---|
| 59 | `POST /v1/checkout/sessions` | 200 (dont `customer` pour les conversions) |
| 3 | `POST /v1/invoices/:id` (`auto_advance`) | 200 |
| 3 | `POST /v1/invoices/:id/finalize` | 200 |
| 3 | `POST /v1/invoices/:id/void` | 1 × 200, 2 × 429 (horloge de test en cours d'avance) |
| 1 | `POST /v1/subscriptions/:id` (`cancel_at_period_end`) | 200 |
| 4 | `DELETE /v1/subscriptions/:id` | 200 |

Aucun GET, aucun appel aux endpoints Customers, Prices, Products, Refunds ni Payment Links.

Permissions à cocher sur la clé restreinte :

| Ressource | Permission |
|---|---|
| Checkout Sessions | **Write** |
| Invoices | **Write** |
| Subscriptions | **Write** |
| Tout le reste (Customers, Prices, Products, Payment Links, Refunds, Charges, PaymentIntents, Webhook Endpoints…) | **None** |

- **Customers et Prices : non nécessaires d'après les appels réels faits avec la sk_test du bac** (le code ne lit jamais un client ni un prix ; il ne fait que les référencer dans le POST de session). **Ce n'est PAS encore prouvé avec une vraie clé `rk_`** : la recette a tourné avec une sk_test, qui a tous les droits. Si Stripe exige une lecture de l'objet référencé, l'erreur nomme la permission manquante : n'ajouter alors que celle-là (en Read).
- Protocole de vérification (Julien, clé restreinte du bac, serveur produit SANS dérogation, `XVCACHE_STRIPE_RESTRICTED_KEY=rk_test_…`) : 1) session de lancement ; 2) session de conversion d'essai (envoie `customer`) ; 3) session d'essai ; 4) chaîne d'arrêt sur une facture brouillon d'horloge (auto_advance, finalize, void) sans avancer l'horloge pendant ce temps ; 5) DELETE d'un abonnement d'essai. Tout doit répondre 200, sans erreur de permission.

### 2 ter. Comportement du serveur (recette phase 3)

- **Nouvelles tentatives des actions préventives** (void / auto_advance / finalize / stop / annulation d'essai) : un refus **429, 5xx ou réseau** n'est pas un échec. L'action reste `pending`, avec `attempts`, `next_attempt_at` et `steps_done` (la chaîne reprend à l'étape qui a échoué : pas de 2e finalize). Délais croissants : 30 s, 1 min, 2 min, 4 min, 8 min (plafond 8 min), **6 tentatives au plus** (`PREVENTIVE_RETRY`, ≈ 15 min au total, sous l'heure qui précède le prélèvement). Ensuite, ou tout de suite pour un refus non transitoire (4xx), l'action passe à un **humain** : `needs_human=true`, priorité URGENTE, alerte « retries exhausted » ou « Stripe refused it … a human must do it now ». Le serveur relance les actions dues toutes les 15 s (`preventiveRetryIntervalMs`).
- **Argent encaissé puis rejeté** (prix inconnu, montant, devise, plan_mismatch, prix d'abonnement différent, table de prix absente, offre non vendue, récurrence/conditions du prix changées sur un abonnement actif…) : aucune clé, mais **toujours** une action humaine URGENTE `refund_and_cancel` (raison `payment_rejected`, champ `rejected_reason`), alertée, jamais exécutée automatiquement. Une seule action par abonnement, même si l'événement est rejoué. Exception : `livemode_mismatch` (le serveur ne peut pas agir sur l'autre compte) — seulement journalisé.
- **Objets créés hors XVcache sur le même compte** (abonnement, session ou facture sans métadonnée XVcache — `xvcache_origin`, `plan_id` XVcache, `price_id` — ni référence `xvr_`, et inconnus du serveur) : ignorés, réponse 200 `ignored: "not_xvcache"`, et journalisés. Limite : de l'argent encaissé sur un tel objet n'est pas suivi par XVcache.
- **Liens de paiement du lancement** : le serveur ne crée plus d'action « désactiver / réactiver le Payment Link » (ventes par sessions serveur uniquement). Le lien historique reste à désactiver à la main (section 5).
- `/checkout/done` et `/checkout/cancel` répondent par une page simple en français (aucune donnée de la session affichée).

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
