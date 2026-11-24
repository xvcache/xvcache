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
- `payment_method.attached` — carte ajoutée sur le CLIENT d'un essai → `stop_trial_charges` tout de suite (Oracle phase 3)
- `customer.updated` — moyen de paiement par défaut du client (même raison)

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

### 2 quater. Relecture de l'Oracle (phase 3) — ce que le serveur fait en plus

- **Permissions inchangées** : aucune lecture Stripe n'a été ajoutée. `/checkout/done` n'appelle pas Stripe ; il lit l'état que les webhooks ont déjà apporté. La liste « Checkout Sessions / Invoices / Subscriptions : Write, tout le reste : None » reste la même. (Si un jour on lit une Checkout Session, il faudra ajouter Checkout Sessions : Read, ce qui est déjà couvert par Write chez Stripe, à vérifier avec une vraie `rk_`.)
- **Garde de marque (point 2)** : toute mutation Stripe du serveur (auto_advance, finalize, void, DELETE / cancel_at_period_end d'abonnement, et les actions humaines outillées) passe par un garde unique (`guardStripeServerApi`, `guardStripeBillingActions`). Il refuse, SANS appel Stripe, tout objet dont la marque XVcache n'a jamais été vue sur un événement webhook signé (métadonnée `xvcache_origin`, `plan_id` XVcache, `price_id`, ou référence `xvr_…`). L'action passe alors à un humain (URGENTE, alerte « XVcache mark not verified »). Cela vaut même sur un compte dédié.
- **Actions durables (point 1)** : chaque action est écrite dans le fichier du store (écriture atomique : fichier temporaire, fsync, renommage) avant la réponse 200 au webhook. Elle est relue au redémarrage, visible par `xvcache-remote --billing-actions`, et annoncée de nouveau par alerte à chaque démarrage tant qu'elle est ouverte (« startup: open operator action … », « OVERDUE » si l'échéance est passée pendant l'arrêt). Une seule `refund_and_cancel` ouverte par abonnement, quelle que soit la raison qui l'a créée.
- **Arrêt de facture durable (point 3)** : chaque étape réussie de la chaîne auto_advance → finalize → void → DELETE est écrite aussitôt (`steps_done`). Au démarrage, la réconciliation relance toutes les actions préventives en attente (jamais tentées, interrompues au milieu, ou en attente de nouvelle tentative), à partir de l'étape enregistrée.
- **Carte sur le client (point 3)** : `payment_method.attached` et `customer.updated` (moyen de paiement par défaut) déclenchent `stop_trial_charges` (cancel_at_period_end) sur les essais de ce client, sans attendre `invoice.created`.
- **Page `/checkout/done` (point 4)** : `success_url` vaut `…/checkout/done?session_id={CHECKOUT_SESSION_ID}`. La page montre l'état connu du serveur : en attente (rechargement toutes les 10 s), payé, essai enregistré, non abouti, non accepté, ou inconnu. Elle n'affiche jamais « succès » sur un simple retour, ni aucune donnée de la session.

### 2 quinquies. Serveur arrêté au moment critique, ou pendant tout le délai de 60 min (réponse honnête)

Rappel Stripe : pour une facture de renouvellement (fin d'essai), Stripe envoie `invoice.created` (brouillon), attend **environ 1 h**, puis finalise la facture et tente le prélèvement **si un moyen de paiement existe**. Sans moyen de paiement, un essai créé par le serveur (`missing_payment_method=cancel`) est annulé par Stripe à la fin de l'essai, sans facture : **aucun risque**, même serveur éteint. Le risque n'existe que si une carte a été ajoutée pendant l'essai (sur le client ou sur l'abonnement) et que l'arrêt n'a pas eu lieu avant la fin de l'essai.

**Ce que le code garantit (prouvé par tests, Stripe simulé)**
- Si le webhook a répondu 200, l'action est sur disque : un redémarrage ne la perd pas (O1). Si le serveur meurt avant de répondre, Stripe relivre l'événement, et l'id d'événement déjà traité n'est jamais rejoué (idempotence, fenêtre des 5 000 derniers ids).
- Panne entre deux étapes de la chaîne d'arrêt : reprise au démarrage à l'étape suivante, sans 2e finalize (O3a). Action en attente de nouvelle tentative avant l'arrêt : relancée au démarrage, et signalée « OVERDUE » si l'échéance est passée (O3d).
- Panne avant `invoice.created`, avec la facture encore brouillon quand Stripe relivre : arrêt exécuté, carte sur l'abonnement ou sur le client, dans les deux ordres d'arrivée (O3b). Carte sur le client signalée par `payment_method.attached` / `customer.updated` : arrêt dès réception (O3f).
- **Serveur indisponible pendant TOUT le délai** : Stripe finalise et prélève. À la reprise, quel que soit l'ordre des événements relivrés (O3c) :
  - **aucune conversion côté XVcache** : l'accès d'essai est terminé (comme si l'essai avait fini sans prélèvement), aucune place de lancement n'est prise, et les événements suivants (« active ») ne le réactivent pas ;
  - **une seule** action humaine URGENTE `refund_and_cancel` (raison `trial_charged_without_conversion`), alertée et annoncée de nouveau à chaque démarrage ;
  - le void tardif refusé par Stripe passe à un humain (alerte).

**Ce que le code NE garantit PAS**
- Il **n'empêche pas** le prélèvement si le serveur (ou le réseau, ou l'endpoint webhook) est indisponible pendant tout le délai d'environ 1 h après `invoice.created` et qu'une carte est présente. Stripe prélève. **La seule protection restante est l'action humaine de remboursement et de résiliation à la reprise.** Le client est débité puis remboursé ; les frais Stripe de la transaction ne sont en général pas rendus, et le client peut contester le paiement entre-temps.
- Il dépend de la relivraison des webhooks par Stripe. En mode live, Stripe réessaie pendant jusqu'à 3 jours ; dans un bac à sable ou en mode test, beaucoup moins longtemps. Au-delà, ou si Stripe désactive l'endpoint après des échecs répétés, les événements sont perdus : le serveur n'interroge jamais Stripe (aucune permission de lecture). Il faut alors renvoyer les événements depuis le Dashboard (Workbench → Événements → Renvoyer) ou relire les factures à la main.
- L'idempotence garde les 5 000 derniers ids d'événements. Un événement relivré plus tard serait retraité ; les actions restent dédupliquées par abonnement.
- Une carte ajoutée sur le client n'est vue tôt que si `payment_method.attached` / `customer.updated` sont bien abonnés et reçus ; sinon, seulement à `invoice.created`.

**Réglages Stripe qui réduisent ce risque**
1. Déjà imposés par le serveur : `payment_method_collection=if_required` et `trial_settings.end_behavior.missing_payment_method=cancel`. Sans carte, rien ne peut être prélevé.
2. Portail client désactivé, ou sans « mettre à jour le moyen de paiement » pendant l'essai (section 5) : c'est le seul chemin normal pour ajouter une carte.
3. **Proposition, NON appliquée (décision de Julien et de l'Oracle)** : poser `cancel_at_period_end=true` sur chaque abonnement d'essai dès sa création. Une conversion crée de toute façon un NOUVEL abonnement (arbitrage b) : l'essai n'a jamais à se renouveler. Stripe annulerait alors l'essai à sa fin sans facture, **même serveur éteint**. Coût : 1 appel Subscriptions Write de plus par essai, déjà couvert par la clé.
4. Endpoint webhook surveillé (e-mails Stripe sur échecs de livraison) et serveur supervisé, avec redémarrage automatique.
5. Alertes opérateur relayées hors du serveur (e-mail ou SMS), pour que l'action de remboursement soit traitée dans la journée.

### 2 sexies. E-mail de clé non configuré : diagnostic et récupération

Au démarrage, `xvcache-remote` écrit un diagnostic (et une alerte opérateur si le webhook est actif) :
« KEY EMAIL NOT CONFIGURED … No customer can receive an API key … sales must stay closed », puis le reliquat (liens en file non envoyés, liens expirés sans envoi, clés sans lien) et la procédure. Configuré : une seule ligne avec les mêmes compteurs.

Procédure de récupération :
1. Renseigner `XVCACHE_KEY_EMAIL=on`, `XVCACHE_PUBLIC_URL` (https), `XVCACHE_EMAIL_FROM`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_EMAIL_API_TOKEN` (champs masqués de l'hébergeur).
2. Redémarrer : les liens en file et non expirés sont envoyés au démarrage (reprise de la file).
3. Pour chaque lien expiré sans envoi, ou chaque clé sans lien (`--billing-actions`, actions `send_key_link`) : `xvcache-remote --reissue-key <k_…>`. Une nouvelle clé est créée, l'ancienne est révoquée, et le lien est mis en file (avertissement si ce processus n'a pas l'e-mail). Le serveur l'envoie ensuite.
4. Vérifier : `--billing-actions` ne doit plus contenir d'action `send_key_link` ouverte, et le diagnostic de démarrage doit afficher 0 lien en file.

### 2 septies. Preuves : vrais parcours Checkout et complétions synthétiques

Toutes les fixtures (`test/fixtures/stripe-sandbox-2026-11-24/*.json`) sont de **vrais événements** du bac à sable. Mais certains parcours n'ont jamais été complétés par une vraie page Checkout. Chaque événement porte donc un champ local `_provenance` (retiré par les tests avant signature) :

| `parcours` | `completion` | Ce que c'est | Événements |
|---|---|---|---|
| `checkout_reel_lien` | `reelle` | Payment Link réel payé dans Chrome (cartes de test) | T1, T2, L1, 9d, 4a, 4b |
| `checkout_reel_session_serveur` | `reelle` / `sans_objet` | vraie session serveur payée sur la page Checkout (F0, TB) ; F1 expirée sans paiement | F0, TB, F1 |
| `session_serveur_horloge` | **`synthetique`** | vraie session serveur sur horloge, complétion SIMULÉE (copie signée localement), événements suivants réels | TC4, P1, session complétée puis expirée |
| `abonnement_api_horloge` | **`synthetique`** | abonnement créé par l'API sur horloge, complétion SIMULÉE | H4, BH3, CH3 (p2t) |
| `temoin_hors_xvcache` | `sans_objet` | abonnement témoin créé hors XVcache | témoin |

Les fixtures ne contiennent **aucun** `checkout.session.completed` synthétique. En revanche, toutes les complétions construites dans les tests (fonction `completed()`) sont **synthétiques** : elles prouvent la logique du serveur, pas le comportement de la page Checkout. Le comportement réel de la page Checkout n'est prouvé que pour les parcours marqués `reelle`. En particulier, aucun essai sur horloge n'a été complété par une vraie page Checkout, et la fin d'essai réelle avec une carte n'a été observée que sur ces parcours synthétiques.

## 3. Prix (configuration, pas de code)
- Table de prix (`XVCACHE_STRIPE_PRICE_TABLE` ou `_JSON`) : une ligne par offre, `amount`, `currency: "eur"`, `interval: "month"`.
- Bac à sable recette : Essentiel 29 € = `price_1UfGnFCz8d2UHOH9Z8NL4LxY`, lancement 19 € = `price_1UfGnHCz8d2UHOH9ZH4Lo7Kz`. Production : prix live équivalents, créés par un humain.
- Le serveur refuse de créer une session si la ligne ne respecte pas EUR / montant V1 / mensuel, et ignore (alerte) tout événement d'abonnement dont le prix Stripe a dérivé (montant, devise, récurrence).

## 4. Sessions créées par le serveur
- Mode `subscription`, `payment_method_types[0]=card` (carte seule), `expires_at` = +30 min (minimum Stripe 30 min, maximum 24 h).
- Lancement : réservation atomique avant l'appel (abonnements lancement actifs + réservations ouvertes ≤ 50). Libérée seulement par `checkout.session.expired` / `async_payment_failed`, ou si Stripe n'a pas pu créer la session.
- Essai : `payment_method_collection=if_required`, `subscription_data[trial_period_days]=14`, `subscription_data[trial_settings][end_behavior][missing_payment_method]=cancel`.
- Essai de lancement (Julien 24/11 15h54) : autorisé même quand les 50 places sont prises ; il ne réserve aucune place. Dès l'inscription, la réponse porte `launch_price_notice_localized` (fr/en) : le tarif de lancement n'est pas garanti pendant l'essai. À la souscription payante : 19 € HT/mois si une place est libre, sinon 29 € HT/mois avec accord explicite ; sans accord, aucun prélèvement.
- Tout checkout qui n'a pas été créé par le serveur (Payment Link historique, référence inconnue) : aucune clé ; argent encaissé → action humaine `refund_and_cancel` ; essai → `cancel_trial_subscription`.

## 5. Réglages du Dashboard (à faire par un humain)
- Désactiver tous les Payment Links historiques de lancement et d'essai ; aucun lien public réutilisable pour le lancement.
- Portail client : NE PAS permettre l'ajout / la mise à jour du moyen de paiement pendant un essai (ou portail désactivé en V1) ; changement d'offre désactivé. Le serveur neutralise de toute façon une carte ajoutée sur un essai (`stop_trial_charges`, puis arrêt de la facture brouillon).
- Relances des paiements échoués (Smart Retries + e-mails Stripe) activées : `past_due` garde la place jusqu'à la fin effective, avec une action `past_due_follow_up` et une alerte.
