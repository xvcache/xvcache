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
- `charge.refunded` — remboursement **total** d'une charge liée à un abonnement connu : la clé passe à `canceled` et la place de lancement est libérée (idempotent si `customer.subscription.deleted` arrive ensuite). Un remboursement partiel ne coupe pas la clé (règle ambiguë, Julien 29/11 20h23 : coupure seulement sur un remboursement total).
- `payment_method.attached` — carte ajoutée sur le CLIENT d'un essai → `stop_trial_charges` tout de suite (Oracle phase 3)
- `customer.updated` — moyen de paiement par défaut du client (même raison)

Ne jamais faire pointer un endpoint de test vers la production.

## 2. Clé Stripe restreinte (conception seulement — aucune clé créée)
- Variable d'environnement : `XVCACHE_STRIPE_RESTRICTED_KEY` (champ masqué de l'hébergeur). Jamais dans le code, les notes, Obsidian ou une conversation. Une clé secrète complète (`sk_…`) est refusée : uniquement `rk_…`.
- V1 : AUCUN exécuteur n'est branché (`StripeServerApi` est mocké dans les tests). Conséquence : lancement et essais restent fermés tant qu'une session serveur ne peut pas être créée.
- Endpoints exacts (rien d'autre) :
  - `POST /v1/checkout/sessions` — Checkout Sessions: Write — session serveur **payante seulement** (lancement après réservation, Essentiel, conversion). Depuis Julien 16h23, un essai ne passe plus par Checkout.
  - `POST /v1/customers` — Customers: Write — créer le client Stripe d'un essai (e-mail, langue, métadonnées XVcache), avec une `Idempotency-Key`. Un abonnement ne peut pas exister sans client. Le serveur ne fait que créer : il ne lit, ne modifie ni ne supprime jamais un client (Stripe donne la lecture avec Write : acceptée, jamais utilisée).
  - `POST /v1/subscriptions` — Subscriptions: Write — créer l'essai **avec `cancel_at_period_end=true` dans la même requête** (Julien 16h23, section 2 decies), avec une `Idempotency-Key`
  - `POST /v1/invoices/:id` — Invoices: Write — `auto_advance=false` sur la facture brouillon d'un essai
  - `POST /v1/invoices/:id/finalize` — Invoices: Write — finaliser SANS encaissement (`auto_advance=false`)
  - `POST /v1/invoices/:id/void` — Invoices: Write — annuler la facture
  - `POST /v1/subscriptions/:id` — Subscriptions: Write — `cancel_at_period_end=true` sur un essai **ancien** (créé par Checkout avant 16h23 ; Julien 16h08), et de nouveau si une carte apparaît sur un essai
  - `DELETE /v1/subscriptions/:id` — Subscriptions: Write — fin d'essai sans prélèvement (remplacé par l'abonnement payé, ou essai hors serveur)
- Permissions minimales (révisées par Julien 16h23) : Checkout Sessions Write, **Customers Write**, Invoices Write, Subscriptions Write ; tout le reste à None (Refunds, Payment Links, Customer portal, Prices, Products, Subscription Schedules, Webhook Endpoints). Aucun remboursement automatique.
  - Checkout Sessions Write : sessions payantes (lancement, Essentiel, conversion).
  - Customers Write : seule permission ajoutée ; nécessaire parce qu'un essai créé par l'API doit avoir un client, et que Checkout ne le crée plus pour nous. Il n'existe pas de permission « création seule » chez Stripe.
  - Subscriptions Write : créer l'essai déjà programmé pour s'annuler ; annulation des essais anciens ; DELETE (essai remplacé par l'abonnement payé, ou réponse de Stripe sans annulation programmée).
  - Invoices Write : chaîne d'arrêt d'une facture brouillon (essais anciens, cas restants de 2 quinquies).
- **Vérification obligatoire avant la production** : avec une vraie `rk_` limitée à ces quatre droits, dans un compte bac à sable isolé, refaire chaque appel (session payante avec `customer` et `line_items[0][price]`, client, abonnement d'essai avec `items[0][price]`, chaîne d'arrêt, DELETE). Stripe peut exiger une lecture implicite Prices/Products : n'ajouter alors que celle que l'erreur nomme, en Read.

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
| Customers | **Write** (ajout Julien 16h23 : création du client d'un essai par l'API ; pas observé en phase 3, qui créait les essais par Checkout) |
| Tout le reste (Prices, Products, Payment Links, Refunds, Charges, PaymentIntents, Subscription Schedules, Webhook Endpoints…) | **None** |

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
- *(Avant la décision de 16h08 ; ne vaut plus que pour un essai dont l'annulation n'est pas programmée, voir 2 octies.)* Il **n'empêche pas** le prélèvement si le serveur (ou le réseau, ou l'endpoint webhook) est indisponible pendant tout le délai d'environ 1 h après `invoice.created` et qu'une carte est présente. Stripe prélève. **La seule protection restante est l'action humaine de remboursement et de résiliation à la reprise.** Le client est débité puis remboursé ; les frais Stripe de la transaction ne sont en général pas rendus, et le client peut contester le paiement entre-temps.
- Il dépend de la relivraison des webhooks par Stripe. En mode live, Stripe réessaie pendant jusqu'à 3 jours ; dans un bac à sable ou en mode test, beaucoup moins longtemps. Au-delà, ou si Stripe désactive l'endpoint après des échecs répétés, les événements sont perdus : le serveur n'interroge jamais Stripe (aucune permission de lecture). Il faut alors renvoyer les événements depuis le Dashboard (Workbench → Événements → Renvoyer) ou relire les factures à la main.
- L'idempotence garde les 5 000 derniers ids d'événements. Un événement relivré plus tard serait retraité ; les actions restent dédupliquées par abonnement.
- Une carte ajoutée sur le client n'est vue tôt que si `payment_method.attached` / `customer.updated` sont bien abonnés et reçus ; sinon, seulement à `invoice.created`.

**Réglages Stripe qui réduisent ce risque**
1. Déjà imposés par le serveur : `payment_method_collection=if_required` et `trial_settings.end_behavior.missing_payment_method=cancel`. Sans carte, rien ne peut être prélevé.
2. Portail client désactivé, ou sans « mettre à jour le moyen de paiement » pendant l'essai (section 5) : c'est le seul chemin normal pour ajouter une carte.
3. **APPLIQUÉ en local (Julien 24/11 16h08, section 2 octies)** : `cancel_at_period_end=true` posé sur chaque abonnement d'essai juste après sa création. Une conversion crée de toute façon un NOUVEL abonnement (arbitrage b) : l'essai n'a jamais à se renouveler. Une fois l'annulation confirmée par Stripe, Stripe annule l'essai à sa fin sans facture, **même serveur éteint et même avec une carte**. Le risque ci-dessus ne reste que pour un essai dont l'annulation n'a pas encore été programmée (voir 2 octies, « ce qui reste »).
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

### 2 octies. Annulation automatique de l'essai à J+14 (Julien 24/11 16h08) et conversion (Julien 16h09)

**Décision de Julien (16h08)** : « Stripe doit terminer l'essai à J+14 même si une carte a été ajoutée et si notre serveur est arrêté, sans prélèvement. La souscription payante reste un nouvel abonnement, après accord du client et contrôle des places. »

**Mécanisme choisi : `cancel_at_period_end=true` sur l'abonnement d'essai, posé par le serveur juste après sa création.**
- *Impossible à la création via Checkout* : dans l'API Stripe actuelle (2026-11-18), `subscription_data` d'une Checkout Session accepte `trial_period_days`, `trial_settings`, `metadata`, `billing_mode`, `proration_behavior`… mais **ni `cancel_at` ni `cancel_at_period_end`** (vérifié dans la spécification OpenAPI publique de Stripe). Même chose pour les Payment Links. Il faut donc un appel juste après la création.
- *Pourquoi `cancel_at_period_end` plutôt que `cancel_at`* : pendant un essai, la période en cours se termine à `trial_end`. Avec `cancel_at_period_end=true`, Stripe annule l'abonnement à ce moment-là, sans facture et sans prorata (le prorata n'existe que si `cancel_at` raccourcit ou allonge une période). Un horodatage `cancel_at` différent de la fin d'essai, même d'une seconde, créerait un prorata ou laisserait passer une facture de renouvellement. Les aides `cancel_at=min_period_end` n'apportent rien de plus ici. Les abonnements du bac à sable sont en `billing_mode=flexible` : `cancel_at_period_end` y fonctionne de la même façon.
- *Pourquoi pas un planning (Subscription Schedule)* : il faudrait aussi un appel après la création, plus une permission supplémentaire (Subscription Schedules: Write), pour le même résultat.
- *Pourquoi pas créer l'essai directement par l'API avec `cancel_at_period_end` dès la création* : non retenu à 16h08 ; **retenu par Julien à 16h23** (section 2 decies), parce que l'intervalle de quelques secondes reste un défaut bloquant. Ce qui suit vaut désormais seulement pour les essais anciens, créés par Checkout.
- *Factures* : `cancel_at_period_end` ne crée aucune facture ni ligne de prorata. Un essai XVcache n'a ni élément de facture en attente ni usage mesuré, donc rien n'est facturé à l'annulation. À la fin de l'essai, Stripe envoie `customer.subscription.deleted`, sans `invoice.created`.

**Ce que fait le serveur**
1. `checkout.session.completed` d'un essai (et `customer.subscription.created` en essai, quel que soit l'ordre) : il met en file une action préventive `stop_trial_charges` (raison `trial_cancel_not_scheduled`). Avec l'exécuteur branché (clé `rk_`), elle est exécutée tout de suite (`POST /v1/subscriptions/:id cancel_at_period_end=true`), après le garde de marque XVcache. L'action est durable : écrite sur disque, relancée en cas de 429 / 5xx, reprise au redémarrage. Il y a une seule action par essai (pas de 2e appel sur un rejeu).
2. La programmation n'est tenue pour acquise qu'une fois **confirmée par Stripe** : un événement `customer.subscription.*` avec `cancel_at_period_end=true`, ou un `cancel_at` ≤ `trial_end`. Un `cancel_at` après la fin d'essai ne compte pas.
3. **Garde** (alerte + action humaine URGENTE `trial_guard_violation` / `trial_cancel_not_scheduled`) :
   - sans exécuteur Stripe (pas de `rk_`), chaque essai produit une alerte et une action à faire à la main dès sa création ;
   - essai sans annulation confirmée par Stripe 1 h après la demande (balayage au démarrage et toutes les minutes au moins) ;
   - annulation retirée après confirmation (Dashboard « Ne pas annuler », API…) ;
   - échec définitif de l'appel (règle habituelle : relances, puis humain).
4. Une carte ajoutée sur un essai déjà programmé ne déclenche plus rien : Stripe annulera quand même.
5. La conversion reste un **nouvel** abonnement payant (session serveur sans essai), après accord du client et contrôle des places. Jamais d'annulation programmée sur l'abonnement payé ; l'ancien essai est annulé à part (`cancel_trial_subscription`).
6. Les jours d'essai : voir la décision de 16h09 ci-dessous.

**Ce qui reste (honnête)**
- Entre la création de l'essai et la confirmation de Stripe, la protection dépend du serveur. Cette fenêtre fait quelques secondes en temps normal et 14 jours au pire. Si le serveur est arrêté pendant toute la durée de l'essai, l'essai n'est jamais programmé ; la protection de 2 quinquies (arrêt de la facture brouillon, sinon remboursement humain) s'applique alors.
- **Rien n'est actif sans exécuteur** : en V1, aucune clé `rk_` n'est branchée sur le serveur hébergé. Pour la recette, il faut une `rk_test_` dans le bac à sable dédié. Sans elle, la garde fait de chaque essai une action humaine.
- Rien n'a été vérifié contre le vrai Stripe : c'est l'objet du protocole de recette ci-dessous.

**Conversion pendant l'essai (Julien 24/11 16h09, option A)**
- À la conversion, l'essai se termine et la facturation commence immédiatement : les jours d'essai restants sont perdus. La place de lancement est attribuée au premier paiement réussi, sans réservation pendant l'essai.
- Avant tout paiement, `request_trial_conversion` renvoie `SUBSCRIBE_NOW_CONFIRMATION_REQUIRED` avec le texte mot pour mot (`conversion_notice_localized`) : « En vous abonnant maintenant, votre essai se termine et la facturation commence immédiatement. Vous pouvez aussi attendre la fin de vos 14 jours. » (en : "By subscribing now, your trial ends and billing starts immediately. You can also wait until the end of your 14 days." — à relire par Sophie), le prix (`price_text_localized` : « 19 € HT/mois » ou « 29 € HT/mois ») et le libellé « M’abonner maintenant ».
- Une session de paiement n'est créée que si le client a confirmé explicitement « M’abonner maintenant » (`subscribe_now_confirmed=true`) **au prix affiché** (`price_shown_eur_excl_vat` égal au prix du moment). Sinon, ni session ni réservation. Si la dernière place part entre-temps, la réponse est `LAUNCH_SEATS_FULL`, puis il faut un accord pour 29 € et une nouvelle confirmation à 29 €.

### 2 decies. Essai créé par l'API, annulation programmée dès la création (Julien 24/11 16h23)

**Décision de Julien (16h23)** : « La coupure dans les premières secondes reste un défaut bloquant. L'annulation à J+14 doit être programmée dès la création de l'essai côté Stripe, ou par un mécanisme équivalent sans intervalle non protégé. Une alerte et un remboursement ultérieur ne garantissent pas l'absence de prélèvement. »

**Mécanisme** : Checkout n'est plus utilisé pour un essai. Le serveur fait deux requêtes :
1. `POST /v1/customers` : `email`, `preferred_locales[0]`, métadonnées `xvcache_origin=server`, `plan_id`, `trial_ref` (et `test_clock` en recette seulement). Un client seul n'a aucun moyen de paiement : il ne peut rien payer.
2. `POST /v1/subscriptions` : `customer`, `items[0][price]` (table de prix), `items[0][quantity]=1`, `trial_period_days=14`, **`cancel_at_period_end=true`**, `trial_settings[end_behavior][missing_payment_method]=cancel`, `payment_behavior=error_if_incomplete`, `collection_method=charge_automatically`, métadonnées `xvcache_origin=server`, `plan_id`, `price_id`, `trial_ref`.

Chaque requête porte une `Idempotency-Key` dérivée d'une clé `xvtrial_…` tirée au hasard et **écrite sur disque avant le premier appel** (`…-customer`, `…-subscription`).

**Justification d'après la spécification OpenAPI publique de Stripe (version 2026-11-18)** :
- `subscription_data` d'une Checkout Session et d'un Payment Link n'a **ni `cancel_at` ni `cancel_at_period_end`** : avec Checkout, l'annulation ne peut être posée qu'après coup (l'intervalle de 16h08).
- `POST /v1/subscriptions` accepte `cancel_at_period_end` (« Defaults to false »), `cancel_at`, `trial_period_days`, `trial_end`, `trial_settings.end_behavior.missing_payment_method` (`cancel` / `create_invoice` / `pause`) et `payment_behavior` (`allow_incomplete` / `default_incomplete` / `error_if_incomplete` / `pending_if_incomplete`). L'abonnement naît donc avec son annulation : la requête de création est atomique côté Stripe. Si elle échoue, aucun abonnement n'existe. Il n'y a pas d'état intermédiaire « essai sans annulation programmée ».
- `cancel_at_period_end` plutôt que `cancel_at` : la période d'essai se termine à `trial_end`, donc l'annulation tombe exactement à J+14, sans prorata ni facture (raisons de 2 octies).
- `payment_behavior=error_if_incomplete` : si Stripe devait encaisser quelque chose à la création (ce qui n'arrive pas pour un essai), la requête échoue au lieu de laisser un abonnement incomplet.
- `trial_settings.end_behavior.missing_payment_method=cancel` : sans carte, l'essai s'arrête aussi de lui-même.
- Subscription Schedule : rejeté (deux appels et une permission de plus pour le même résultat).

**Contrôles du serveur**
- La réponse de Stripe est vérifiée. Si `cancel_at_period_end` n'est pas `true` ou si le statut n'est pas `trialing`, aucune clé n'est donnée, une action URGENTE `cancel_trial_subscription` (`trial_cancel_not_scheduled`) est mise en file et exécutée tout de suite (DELETE), et une alerte part.
- Sinon, l'essai est noté « annulation programmée et confirmée » dès la création. La clé part **par e-mail** (lien à usage unique), sans page de paiement, et la réponse dit `trial_started_localized`.
- Sans e-mail valide : `EMAIL_REQUIRED`, et rien n'est créé.
- **Reprise durable** : l'intention (`trial_creations`, état `pending`) est écrite avant l'appel. Si le serveur tombe ou si la réponse se perd, la réponse au client est `TRIAL_PENDING`. La même intention est rejouée au démarrage et par la minuterie, **avec la même Idempotency-Key** : Stripe renvoie le même client et le même abonnement, sans doublon. Stripe garde une clé d'idempotence au moins 24 h ; le serveur ne rejoue donc que pendant 23 h (`TRIAL_CREATION_REPLAY_MAX_MS`). Au-delà, l'intention passe `unconfirmed` avec une action humaine URGENTE `trial_guard_violation` / `trial_creation_unconfirmed` : chercher dans le Dashboard un abonnement avec `metadata[trial_ref]`. Un tel abonnement, s'il existe, porte déjà l'annulation programmée.
- Erreur définitive de Stripe (400, 402…) : `BILLING_UNAVAILABLE`, rien de créé ni de prélevé, le pairing est refusé. Un client sans abonnement peut rester (aucun moyen de paiement, rien à prélever).
- Les gardes de 16h08 restent en place : « Ne pas annuler » dans le Dashboard → alerte et action URGENTE ; essais anciens créés par Checkout → `stop_trial_charges` et garde à 1 h.

**Ce qui reste (honnête)**
- L'intervalle non protégé des premières secondes n'existe plus pour un essai créé par le serveur. Il reste les risques suivants :
  - un rejeu après plus de 24 h pourrait créer un doublon ; il n'est donc pas fait automatiquement (humain) ;
  - rien n'a été vérifié contre le vrai Stripe : c'est l'objet du protocole 2 nonies ;
  - aucun exécuteur HTTP n'est branché en V1 : sans lui, `request_upgrade(trial)` répond « indisponible » et rien n'est créé ;
  - les permissions minimales doivent être vérifiées avec une vraie `rk_` avant la production.

### 2 undecies. Matrice de la clé restreinte (post-recette f20104a, Oracle / Julien 17h18) — conception, aucune clé créée

Source unique dans le code : `RESTRICTED_KEY_ENDPOINTS` (`src/stripe-server-api.ts`, champ `used_by`, vérifié par le test P5 de `v1-post-recette-f20104a`). Chaque ligne nomme le fichier et le symbole qui envoie la requête.

| Endpoint | Droit | Code qui l'utilise | Encore actif pour… |
|---|---|---|---|
| `POST /v1/checkout/sessions` | Checkout Sessions: Write | `src/server-checkout.ts#createCheckoutSession`, `src/server-checkout.ts#createConversionCheckout`, `src/stripe-server-api.ts#checkoutSessionRequest` | Sessions payantes : lancement (après réservation), Essentiel, conversion d'un essai. Plus aucun essai. |
| `POST /v1/customers` | Customers: Write | `src/server-checkout.ts#createTrialSubscription`, `src/stripe-server-api.ts#trialCustomerRequest` | Création du client d'un essai (Julien 16h23). |
| `POST /v1/subscriptions` | Subscriptions: Write | `src/server-checkout.ts#createTrialSubscription`, `src/stripe-server-api.ts#trialSubscriptionRequest` | Création de l'essai avec `cancel_at_period_end=true`. |
| `POST /v1/subscriptions/:id` | Subscriptions: Write | `src/subscriptions.ts#stop_trial_charges`, `src/stripe-webhook.ts#stopTrialCharges`, `src/stripe-server-api.ts#stopTrialChargesRequest` | Remettre `cancel_at_period_end=true` : essai ancien (Checkout) pas encore programmé, ou carte ajoutée sur un essai dont l'annulation a été retirée (« Ne pas annuler »). |
| `DELETE /v1/subscriptions/:id` | Subscriptions: Write | `src/subscriptions.ts#cancel_trial_subscription`, `src/stripe-webhook.ts#cancelTrialSubscription`, `src/stripe-server-api.ts#cancelTrialSubscriptionRequest`, `src/stripe-server-api.ts#stopTrialInvoiceRequests` | Essai remplacé par l'abonnement payé (conversion) ; réponse de Stripe sans annulation programmée ; dernière étape de la chaîne d'arrêt d'une facture. |
| `POST /v1/invoices/:id` | Invoices: Write | `src/subscriptions.ts#void_trial_invoice`, `src/stripe-webhook.ts#stopTrialInvoice`, `src/stripe-server-api.ts#stopTrialInvoiceRequests` | Voir ci-dessous (chaîne d'arrêt d'une facture d'essai). |
| `POST /v1/invoices/:id/finalize` | Invoices: Write | idem | idem |
| `POST /v1/invoices/:id/void` | Invoices: Write | idem | idem |

**Lectures : aucune lecture n'est nécessaire.** Le serveur n'envoie aucun GET. L'état vient des webhooks signés, et `/checkout/done` lit l'état local. Aucun droit Read n'est donc demandé. Les écritures ci-dessus incluent de toute façon la lecture des mêmes objets chez Stripe : elle est acceptée, mais jamais utilisée. À noter : les appels `POST /v1/checkout/sessions/:id/expire` du journal de recette ont été faits par le banc de Mochi pour accélérer l'expiration, **pas par le serveur**. Aucun code du serveur n'appelle cet endpoint.

**Invoices: Write (le droit sensible) : sert-il encore ?** Un seul chemin du serveur l'utilise : l'action `void_trial_invoice`. Elle est créée par `invoice.created` (montant > 0) sur un abonnement d'**essai** jamais payé, environ 1 h avant que Stripe finalise la facture et prélève. Elle déroule `auto_advance=false` → `finalize` (sans encaissement) → `void` → `DELETE` de l'abonnement.
- **Essai créé par l'API avec `cancel_at_period_end=true` (cas normal depuis 16h23)** : Stripe annule l'essai à sa fin **sans facture** (recette C1, C1bis, C1b, C2 et C3client : une seule facture à 0 €, aucune facture finale). `invoice.created` avec un montant n'arrive jamais : **Invoices: Write ne sert pas**. Une carte ajoutée ne change rien : TC2 et TC7 ne déclenchent plus de facture.
- **Chemins encore actifs** (exceptionnels) :
  1. Quelqu'un clique « Ne pas annuler » (Dashboard ou API), personne ne traite la garde URGENTE avant la fin de l'essai, et aucune carte n'arrive pour ré-armer l'annulation. Stripe crée alors la facture de renouvellement, et `void_trial_invoice` est la dernière protection automatique.
  2. Un essai ancien créé par Checkout (avant 16h23) dont l'annulation n'a jamais été confirmée. Aucun n'existe en production : la vente n'a jamais été ouverte. Il n'en existe que dans le bac à sable.
  3. Stripe répond sans annulation programmée et le `DELETE` immédiat échoue jusqu'à la fin de l'essai.
- **Proposition (non appliquée)** : **retirer Invoices: Write** de la clé de production. Il n'y a pas de demi-mesure : Stripe ne permet pas de limiter ce droit à certaines factures ou à `void`. Sans ce droit, `void_trial_invoice` échoue en 403, ce qui donne une action humaine URGENTE avec une alerte, due dans l'heure. Conditions préalables :
  - (a) aucun essai ancien ouvert, ce qui est déjà le cas en production ;
  - (b) une recette qui montre qu'un `DELETE /v1/subscriptions/:id` (`invoice_now=false`, `prorate=false`) seul, envoyé pendant l'heure où la facture de fin d'essai est encore brouillon, empêche le prélèvement. La spécification Stripe dit seulement que l'annulation « stops automatic collection of all finalized invoices ». Elle ne dit rien d'une facture encore brouillon. Ce n'est donc **pas prouvé**. Si c'est prouvé, la chaîne devient `DELETE` seul, sous Subscriptions: Write.
- **Ce qu'on perdrait** : dans les cas 1 à 3, l'arrêt automatique de la facture brouillon. Le seul filet resterait alors un humain dans l'heure. Sinon, et si (b) n'est pas prouvé, Stripe prélève et il faut un remboursement manuel. On perdrait aussi la reprise void/429 éprouvée en recette (phases a2c2716 et 08be631). On gagnerait une clé qui ne peut ni finaliser, ni annuler, ni modifier aucune facture du compte.
- **Recommandation** : garder Invoices: Write pour l'ouverture, avec une revue à J+30. Le retirer dès que (b) est prouvé en recette, sinon après une période sans aucune action `void_trial_invoice`.

### 2 duodecies. Configurer la clé restreinte rk_test (Julien 24/11 17h27) — bac à sable uniquement

**Décision de Julien (17h27)** : une clé restreinte `rk_test` est autorisée **dans le bac à sable uniquement**, avec Checkout Sessions, Customers, Subscriptions et Invoices en écriture. Rien sur les remboursements, les virements ni les réglages. **C'est Julien qui crée la clé et la saisit dans un champ sécurisé.** Le code ne crée aucune clé et n'appelle pas Stripe pour la créer.

**Configuration**
- La clé va **uniquement** dans une variable d'environnement : `XVCACHE_STRIPE_RESTRICTED_KEY=rk_test_…`. `STRIPE_RESTRICTED_KEY` est accepté comme alias. On la saisit dans le champ masqué de l'hébergeur, ou dans le gestionnaire de secrets de la préproduction.
- La clé ne doit **jamais** apparaître dans le chat, Obsidian, git (y compris `.env` commité), les notes, les journaux ni les captures. Le code ne l'affiche jamais : les messages la remplacent par `rk_test_***`.
- `XVCACHE_STRIPE_KEY_MODE=restricted` (facultatif) impose le mode restreint : sans clé restreinte, le serveur refuse alors de démarrer.
- **Aucun repli** : dès qu'une clé restreinte est configurée, le produit n'utilise jamais une clé complète (`sk_…`), ni en secours ni après une erreur. L'exécuteur (`stripeHttpServerApi`, `src/stripe-key-config.ts`) est construit avec cette seule clé et refuse une `sk_`.
- **Refus au démarrage** (`xvcache-remote` sort avec le code 2, diagnostic sans la clé, `STRIPE_KEY_CONFIG_REFUSED`) dans ces cas :
  - une `sk_` dans la variable restreinte (`not_restricted`) ;
  - deux clés restreintes différentes (`ambiguous`) ;
  - une clé complète présente ailleurs dans l'environnement (`full_key_present:<NOM>`, par exemple `XVCACHE_STRIPE_TEST_SECRET_KEY` ou la dérogation `sk_test` de la recette précédente) ;
  - le mode restreint sans clé (`missing`) ;
  - une `rk_live_` (`live_key_refused` : V1, bac à sable seulement).

  → Pour la recette rk_test, il faut **retirer la sk_test et la dérogation `PREPROD_ACCEPTER_SK_TEST`** de l'environnement de la préproduction.
- Le serveur hébergé V1 ne branche toujours aucun exécuteur. Le banc de Mochi utilise `stripeHttpServerApi` du produit avec la clé rk_test, au lieu de son propre exécuteur.

**Permission refusée (403)**
- Stripe répond 403 : l'erreur est typée `StripePermissionError`, code **`STRIPE_PERMISSION_DENIED`**, et le chemin est normalisé (`POST /v1/subscriptions/:id`). Elle n'est **jamais relancée**, ni avec une autre clé.
- Une **seule** action humaine `fix_stripe_permission` est ouverte par endpoint : priorité haute, non urgente, `needs_human`. Les refus suivants ne font qu'incrémenter `occurrences`. Une seule alerte part, sans la clé.
- Essai : rien n'est créé, l'intention passe « failed » (jamais « pending » ni rejouée), le pairing est refusé. Le client reçoit `BILLING_UNAVAILABLE` dans sa langue, non relançable, avec `stripe_error: "STRIPE_PERMISSION_DENIED"`.
- Session payante : la réservation de lancement est libérée tout de suite, aucune session n'est créée, la réponse est non relançable.
- Action préventive (arrêt d'un essai, annulation, chaîne de facture) : pas de relance. L'action elle-même passe à un humain et reste URGENTE, parce qu'un essai pourrait être prélevé. L'action de permission n'est pas dupliquée.
- Aucun état local incohérent : rien n'est marqué « fait » sur un refus.

**Cas à rejouer par Mochi (post-recette f20104a + clé rk_test)**. Bac à sable uniquement, préproduction isolée. Aucune clé live, aucune clé dans les notes.

Clé rk_test créée et saisie par Julien. `XVCACHE_STRIPE_RESTRICTED_KEY` est seule dans l'environnement : ni sk_test ni dérogation.

1. **Démarrage**
   - avec la rk_test seule : la ligne « restricted key accepted » s'affiche, sans la clé ;
   - avec rk_test + sk_test (ou une sk_ dans la variable restreinte) : refus de démarrer, code 2, diagnostic sans la clé.
2. **Recette complète avec la rk_test** : rejouer tous les cas avec la vraie rk_test, au lieu de la sk_test. Tout doit répondre 200, sans aucune erreur de permission.
   - C1, C1bis, C1b, C2, C3client, R2, O4, O1 (9d), O5/R4, EMAIL_REQUIRED ;
   - session de lancement, session Essentiel, conversion ;
   - chaîne d'arrêt d'une facture (cas « Ne pas annuler » laissé jusqu'à la fin d'essai, carte présente), qui exerce Invoices: Write ;
   - DELETE d'un essai.
3. **Test de refus de permission** : faire un appel hors périmètre avec la rk_test (par exemple une requête `POST /v1/refunds` du banc, ou l'endpoint d'un droit non coché).
   - Attendu : 403 → `STRIPE_PERMISSION_DENIED`, aucune relance, une seule action `fix_stripe_permission`, une alerte, aucune clé dans les journaux.
   - Variante produit : retirer temporairement Customers: Write de la rk_test et lancer un essai. Attendu : `BILLING_UNAVAILABLE`, `stripe_error: "STRIPE_PERMISSION_DENIED"`, rien de créé, intention « failed », une seule action même après deux essais. Remettre ensuite le droit.
4. **C1bis (convergence)** : réponse perdue, horloge avancée au-delà de la fin d'essai pendant la coupure, puis redémarrage.
   - Attendu : `customer.subscription.deleted` appliqué (`status:canceled`, plus `stale_ignored`), base locale `canceled`, `certify_hash` → `TRIAL_EXPIRED`.
5. **Échéance sans `deleted`** : relais coupé, horloge à fin d'essai + 1 jour.
   - Attendu : `certify_hash` → `TRIAL_EXPIRED` ; `get_subscription` → `canceled` et `pdf_access_until` = fin d'essai + 90 jours ; PDF d'une preuve antérieure → ok.
   - Relais relancé : rien ne change.
6. **Carte ajoutée après l'annulation** (comme C1/C2 : relais relancé après l'avance d'horloge).
   - Attendu : 400 `invalid_canceled_subscription_fields` → action close `stripe_already_canceled`, **aucune alerte « a human must »**.
   - À relever aussi : la réponse exacte de Stripe à un `DELETE` sur un abonnement déjà annulé (non observée à ce jour).
7. **Reprise sur le nouveau chemin de création** (TC7 bis) : le proxy renvoie 429 (puis 503) sur `POST /v1/subscriptions` après la création du client, puis il laisse passer.
   - Attendu : `TRIAL_PENDING`, rejeu avec la même Idempotency-Key (`idempotent-replayed=true` sur le client), 1 client / 1 abonnement, clé envoyée.
8. **Langue** : LAUNCH_SEATS_FULL (lancement complet, et conversion de lancement complète) et vente fermée (R3 sans clé), en fr puis en en. Attendu : `message_localized` dans la langue du client, `message_en` conservé.
9. **Invoices: Write** (section 2 undecies, condition b) : essai, « Ne pas annuler », carte, avance jusqu'à la facture brouillon de fin d'essai, puis **DELETE seul** de l'abonnement pendant l'heure du brouillon. Relever si la facture est encore finalisée ou prélevée. Ce résultat décide si Invoices: Write peut être retiré.

### 2 terdecies. Correctifs après la recette rk_test de 874dfee (Mochi 24/11 18h06)

**A. Un vrai 403 sur la 2e étape de création d'un essai (POST /v1/subscriptions)**

Forme relevée en recette : `403`, `type: invalid_request_error`, `code: more_permissions_required`, message « Permission denied. The provided key 'rk_test_...xxxx' does not have the required permissions… Enabling Subscriptions Write ('subscription_write')… ».

Le défaut : l'exécuteur ré-emballait l'erreur de l'étape 1 en `StripeApiError` simple. Le type `StripePermissionError` se perdait, si bien qu'il n'y avait ni action, ni alerte, ni `stripe_error`.

Correctif :
- **Type conservé.** L'étape 1 relance une `StripePermissionError` (étape 1, `stripeCode` = `more_permissions_required`), sans aucune relance. Le client renvoyé reçoit `stripe_error: "STRIPE_PERMISSION_DENIED"`, non relançable.
- **Une seule action `fix_stripe_permission` par endpoint** (`POST /v1/subscriptions`), comme pour les autres 403 : les occurrences s'incrémentent, une seule alerte part. Le message de Stripe contient les 4 derniers caractères de la clé : il n'est jamais recopié, et l'expurgation couvre désormais `rk_test_...xxxx` et `rk_test_***xxxx`.
- **Client orphelin** (un `cus_…` créé à l'étape 0, sans abonnement, sans moyen de paiement, rien de prélevable) :
  - il est **mémorisé** sur l'intention d'essai et **réutilisé** au rejeu et au nouvel essai de la même personne (même e-mail, comparé par empreinte) : aucun nouveau `POST /v1/customers`, donc jamais de doublon ;
  - il est listé dans `orphan_customers` de l'action de permission et nommé dans l'alerte ;
  - il sort de la liste dès qu'un essai est créé avec lui ;
  - il n'est **jamais supprimé automatiquement**.
- **Autre refus définitif à l'étape 1** (par exemple un 400) : une action `stripe_orphan_customer` claire est ouverte (priorité normale, « client Stripe orphelin cus_… », aucune suppression automatique). Elle se ferme d'elle-même (`customer_reused`) quand la même personne réessaie avec succès.
- **Texte au client vrai.** Si une fiche client existe, la réponse utilise `TRIAL_NOT_CREATED_CUSTOMER_KEPT_TEXTS` : aucun abonnement ni clé, rien de prélevé, une fiche client sans moyen de paiement conservée et réutilisée. « Rien n'a été créé » ne reste que lorsque Stripe n'a vraiment rien créé (403 dès `POST /v1/customers`).
- **Exemple réel de la recette** : `cus_VgkZyyIxT1bkcF` et `cus_Vgke8Zn3A5Zp4n` (bac à sable) sont des clients orphelins de ce type, créés avant ce correctif. Le serveur de recette ne les connaît pas ; un humain peut les laisser (aucun argent en jeu) ou les supprimer dans le Dashboard.

**B. Langue** (textes À VALIDER PAR SOPHIE)
- `TRIAL_PENDING_TEXTS` : fr / en, `message_en` conservé.
- `TRIAL_NOT_CREATED_CUSTOMER_KEPT_TEXTS` : voir A.
- `CLIENT_ERROR_TEXTS` : version française de **tous** les autres messages d'erreur client restés en anglais seul. Elle est appliquée à la réponse par `localizeClientError`, selon la langue de la conversation, du code de suivi ou de la clé :
  - PAYMENT_REQUIRED, INVALID_KEY, ACCESS_ENDED ;
  - HASH_INVALID, LABEL_INVALID, TSA_UNAVAILABLE ;
  - KEY_EMAIL_UNAVAILABLE, KEY_ALREADY_REVEALED ;
  - RATE_LIMITED (essais, liens) ;
  - PAIRING_EXPIRED, NOT_IN_TRIAL, NOT_PAID_YET ;
  - TRIAL_REFUSED, CHECKOUT_REFUSED ;
  - PROOF_NOT_FOUND, PROOF_INVALID ;
  - PLAN_UNKNOWN, et BILLING_UNAVAILABLE de Checkout.

  Un test statique vérifie que chaque `toolError` client a sa version française.

**Refus de permission fiable pour Mochi (cas 3 de 2 duodecies)**

`POST /v1/refunds` n'est pas un bon test. Il a répondu 400 et non 403 : la clé de la recette semble porter un droit sur les remboursements, ce qui est à corriger dans le Dashboard. Et un 400 ou un 404 « métier » ne prouve rien sur la permission.

Pour prouver le refus de permission, utiliser un endpoint **hors du périmètre de la clé**, en lecture seule, sans effet et sans argent : **`GET /v1/webhook_endpoints?limit=1`**. Avec cette clé, il a déjà répondu 403 en P5-04, et le droit Webhooks n'est jamais à cocher pour XVcache. Alternatives : `GET /v1/events?limit=1` (403 aussi en P5-04) ou `GET /v1/balance`. Attendu : `403 more_permissions_required` sur un appel unique. Ensuite, à faire par Julien : retirer tout droit de remboursement puis vérifier que `POST /v1/refunds` répond lui aussi 403.

Variante côté produit (celle qui compte) : décocher temporairement **Subscriptions Write**, lancer un essai, puis vérifier :
- 403 réel sur `POST /v1/subscriptions` ;
- `STRIPE_PERMISSION_DENIED` au client, avec le texte « fiche client conservée » ;
- une seule action, avec `orphan_customers` ;
- une seule alerte ;
- un 2e essai de la même personne ne crée pas de 2e client.

Recocher ensuite le droit, et un 3e essai démarre avec **le même client**.

### 2 nonies. Protocole de recette pour Mochi (bac à sable dédié + horloge de test Stripe)

**Révisé pour Julien 16h23** : avec la `sk_test` existante du bac à sable, **dans une préproduction isolée uniquement** (serveur local de la branche, jamais `mcp.xvcache.com` ni le VPS). La vérification des permissions minimales avec une `rk_` reste **obligatoire avant la production** (section 2). Les cas R1 à R4 ci-dessous valent pour les essais anciens ; les cas C1 et C2 couvrent les essais créés par l'API.

Préalables communs : horloge de test créée (Billing → Test clocks), serveur démarré avec l'option `testClock` (le client d'essai est rattaché à l'horloge par `test_clock`), endpoint webhook relayé (`stripe listen`). Aucune clé dans les notes ni dans le chat.

Cas C1 — **coupure juste après la création de l'essai** :
1. `request_upgrade(trial=true, email=…)`. Couper le serveur (kill -9) **dès que** le journal montre l'envoi de `POST /v1/subscriptions`, avant ou juste après la réponse.
2. Dans le Dashboard : l'abonnement (s'il existe) montre déjà « Annulation prévue le <fin d'essai> » ; il n'y a qu'un seul abonnement par `metadata[trial_ref]`.
3. Ajouter une carte de test (4242…) sur le client et comme moyen de paiement par défaut de l'abonnement.
4. Serveur toujours coupé : avancer l'horloge à fin d'essai + 2 jours.
5. Relever : abonnement `canceled` (motif fin de période), aucune facture après la facture initiale à 0 €, aucun paiement.
6. Redémarrer le serveur : `trial_creations_resumed` rejoue avec la même Idempotency-Key, **aucun doublon** (toujours un seul abonnement pour ce `trial_ref`), la clé part par e-mail.

Cas C2 — **coupure après la confirmation de l'annulation programmée** :
1. `request_upgrade(trial=true, email=…)` jusqu'à la réponse `ok` (`trial_started_localized`), puis vérifier dans `--billing-actions` qu'aucune action n'est ouverte.
2. Ajouter une carte de test sur le client et l'abonnement, couper le serveur et le relais webhook.
3. Avancer l'horloge à fin d'essai + 2 jours ; relever comme en C1.
4. Redémarrer, relivrer les événements : `customer.subscription.deleted`, accès d'essai terminé, aucune action `refund_and_cancel`.

**Critères C1/C2** : carte enregistrée, échéance dépassée, **aucun prélèvement**, aucune facture payée, aucun abonnement payant, aucun doublon. Relever `cus_…`, `sub_…`, `in_…`, `evt_…`, sans aucune clé.

Cas anciens (essais créés par Checkout avant 16h23) :

Préalables : un compte bac à sable **dédié**, une `rk_test_` avec exactement Checkout Sessions / Customers / Invoices / Subscriptions : Write (rien d'autre), le serveur local de la branche `feat/v1-places-essai` avec l'exécuteur branché sur cette clé, et l'endpoint webhook abonné aux événements de la section 1 (Stripe CLI `stripe listen` ou tunnel). Aucune clé dans les notes ni dans le chat.

Cas R1 — carte ajoutée pendant l'essai, serveur coupé, échéance dépassée :
1. Créer une horloge de test (Billing → Test clocks), puis un essai par le parcours serveur (`request_upgrade` avec `trial=true`). L'essai doit être créé sur un client rattaché à l'horloge : si la page Checkout ne peut pas être pilotée sur l'horloge, créer l'abonnement d'essai par l'API avec les mêmes paramètres et métadonnées, et l'**étiqueter « synthétique »** dans le compte rendu.
2. Vérifier dans le journal du serveur `operator_action_executed` (`stop_trial_charges`) puis, dans le Dashboard, « Annulation prévue le <fin d'essai> » sur l'abonnement. Vérifier aussi dans `--billing-actions` l'action exécutée, sans `trial_guard_violation`.
3. Ajouter une carte de test (4242…) sur le client ET comme moyen de paiement par défaut de l'abonnement.
4. **Couper le serveur** (et le relais webhook).
5. Avancer l'horloge à fin d'essai + 2 jours (au-delà du délai d'environ 1 h de finalisation des factures).
6. Relever dans le Dashboard : statut de l'abonnement (attendu `canceled`, motif « annulation à la fin de la période »), factures de l'abonnement (attendu : aucune facture après la facture initiale à 0 €), paiements du client (attendu : aucun).
7. Redémarrer le serveur, relivrer les événements (Dashboard ou `stripe events resend`) : attendu `customer.subscription.deleted`, l'accès d'essai terminé, aucune action `refund_and_cancel`.

Cas R2 — protection retirée : même début ; dans le Dashboard, cliquer « Ne pas annuler » sur l'essai programmé. Attendu : alerte et action humaine URGENTE `trial_guard_violation` (`trial_cancel_not_scheduled`) dès l'événement. Remettre l'annulation à la main, puis vérifier que l'action se ferme d'elle-même.

Cas R3 — essai sans exécuteur : serveur démarré sans `rk_`. Attendu : alerte « to do by hand » à la création de l'essai, puis une action URGENTE au démarrage suivant si l'essai n'est toujours pas programmé après 1 h.

Cas R4 — conversion (Julien 16h09) : pendant un essai, `request_trial_conversion` sans confirmation renvoie le texte exact et le prix, sans aucune session créée dans le Dashboard. Avec confirmation au bon prix : une session est créée, puis le paiement crée un NOUVEL abonnement payant, sans annulation programmée, et l'essai est annulé.

**Critères d'acceptation** (R1 à R4) : **aucun débit**, **aucune facture payée** sur un abonnement d'essai, **aucun abonnement payant involontaire** (le seul abonnement payant est celui de R4, après confirmation). Relever pour chaque cas les identifiants (`sub_…`, `in_…`, `evt_…`, `act_…`), sans aucune clé.

## 3. Prix (configuration, pas de code)
- Table de prix (`XVCACHE_STRIPE_PRICE_TABLE` ou `_JSON`) : une ligne par offre, `amount`, `currency: "eur"`, `interval: "month"`.
- Bac à sable recette : Essentiel 29 € = `price_1UfGnFCz8d2UHOH9Z8NL4LxY`, lancement 19 € = `price_1UfGnHCz8d2UHOH9ZH4Lo7Kz`. Production : prix live équivalents, créés par un humain.
- Prix **HT** avec TVA automatique (Julien 30/11 17h01) : la table liste les montants HT (2900, 1900). Le contrôle du webhook compare `amount_total − total_details.amount_tax` (montant HT réellement facturé) ; 19 € HT + TVA FR 20 % = 22,80 € TTC est accepté.
- Le serveur refuse de créer une session si la ligne ne respecte pas EUR / montant V1 / mensuel, et ignore (alerte) tout événement d'abonnement dont le prix Stripe a dérivé (montant, devise, récurrence).

## 4. Sessions créées par le serveur
- TVA (Julien 30/11 17h01) : `automatic_tax[enabled]=true`, `billing_address_collection=required` (adresse = lieu de taxation) ; avec un client existant, `customer_update[address]=auto`.
- Mode `subscription`, `allowed_payment_method_types[0]=card` (carte seule ; `payment_method_types` n'est plus accepté par Stripe), `expires_at` = +30 min (minimum Stripe 30 min, maximum 24 h).
- Lancement : réservation atomique avant l'appel (abonnements lancement actifs + réservations ouvertes ≤ 50). Libérée seulement par `checkout.session.expired` / `async_payment_failed`, ou si Stripe n'a pas pu créer la session.
- Essai (Julien 16h23) : **plus de session Checkout**. Client puis abonnement créés par l'API, l'abonnement naît avec `cancel_at_period_end=true` (section 2 decies) ; la clé part par e-mail. Les anciennes sessions d'essai (`payment_method_collection=if_required`, `subscription_data[trial_period_days]=14`…) restent reconnues par le webhook, avec l'annulation posée après coup (2 octies).
- Essai de lancement (Julien 24/11 15h54) : autorisé même quand les 50 places sont prises ; il ne réserve aucune place. Dès l'inscription, la réponse porte `launch_price_notice_localized` (fr/en) : le tarif de lancement n'est pas garanti pendant l'essai. À la souscription payante : 19 € HT/mois si une place est libre, sinon 29 € HT/mois avec accord explicite ; sans accord, aucun prélèvement.
- Tout checkout qui n'a pas été créé par le serveur (Payment Link historique, référence inconnue) : aucune clé ; argent encaissé → action humaine `refund_and_cancel` ; essai → `cancel_trial_subscription`.

## 5. Réglages du Dashboard (à faire par un humain)
- Désactiver tous les Payment Links historiques de lancement et d'essai ; aucun lien public réutilisable pour le lancement.
- Portail client : NE PAS permettre l'ajout / la mise à jour du moyen de paiement pendant un essai (ou portail désactivé en V1) ; changement d'offre désactivé. Le serveur neutralise de toute façon une carte ajoutée sur un essai (`stop_trial_charges`, puis arrêt de la facture brouillon).
- Relances des paiements échoués (Smart Retries + e-mails Stripe) activées : `past_due` garde la place jusqu'à la fin effective, avec une action `past_due_follow_up` et une alerte.

## 6. Prérequis juridiques avant la première vente (relecture Sophie du 29/11/2026, hors lot de code)
Rien de ceci n'est fait dans le lot 8b980fa+1, sauf (e) la case CGV et la collecte du n° de TVA, codées dans le lot CGV du 29/11 (local, non déployé) ; ce sont des conditions bloquantes avant de passer `payment_live` à true.
- **G2. CGV et politique de confidentialité en ligne.** Constat de Sophie le 29/11 vers 16h40 (heure de Paris) : https://xvcache.com/terms/ et https://xvcache.com/fr/conditions-utilisation/ renvoient 404, donc les liens `#b4-bis` (plans.json, price_details, llms.txt) pointent vers des pages absentes. Publier les pages, puis renseigner `TERMS_URL` et `PRIVACY_URL` (src/v1-rules.ts, `null` aujourd'hui : la phrase de consentement dit alors « accepter les CGV » sans lien).
- **(e) Case CGV sur la page Stripe : FAIT dans le code (lot CGV, Julien 29/11 17h40, compléments C1–C4 de la relecture Sophie du 29/11), local, non déployé.** `checkoutSessionRequest` (src/stripe-server-api.ts) envoie `consent_collection[terms_of_service]=required` et `custom_text[terms_of_service_acceptance][message]` (C3, déclaration professionnelle de B5.1 ; FR si `locale` de la session est `fr`, sinon EN) sur chaque session Checkout (lancement, Essentiel, conversion d'essai), ainsi que `tax_id_collection[enabled]=true`. Webhook `checkout.session.completed` (src/stripe-webhook.ts → `SubscriptionStore.applyBillingEvent`) : sans `consent.terms_of_service === "accepted"` (absent, null ou toute autre valeur), **aucune clé** et aucune place prise ; pour une **conversion d'essai** (C1), la clé reste en essai jusqu'à sa fin normale, sans conversion. Réponse 200 `reason: terms_not_accepted`, `status: no_key_terms_not_accepted`, journal ; **une** action opérateur urgente `review_terms_not_accepted` (options : `stop_future_charges`, contacter le client pour qu'il accepte puis lui remettre la clé à la main, ou rembourser et résilier à la main s'il refuse) et **une** alerte, sans doublon (même événement rejoué ou autre événement de la même session). Aucun nouveau prélèvement, aucun remboursement automatique.
- **Paiement sans CGV acceptées (`review_terms_not_accepted`).** Procédure validée le 29/11/2026. Alerte immédiate. Contacter le client le jour même pour qu'il accepte les CGV (acceptation horodatée), puis lui remettre la clé à la main. Sans acceptation sous 2 jours ouvrés, ou à sa demande : remboursement intégral et résiliation immédiate, à la main, toujours avant la prochaine échéance. La place au prix de lancement reste réservée pendant ce délai.
- **Essai de 14 jours :** créé par `POST /v1/subscriptions`, sans page Checkout, donc sans case Stripe. L'essai reste en libre-service (CGV, article B5 bis.1, texte validé le 29/11/2026). Tant que `TRIAL_LIVE` est à `false`, `request_upgrade(trial=true)` renvoie `BILLING_UNAVAILABLE` (G-E1). La clé d'essai ne s'affiche qu'après acceptation sur la page du lien (case non pré-cochée, dénomination obligatoire, téléphone facultatif, case d'opposition commerciale non pré-cochée), avec conservation de la date, de l'heure, de la version des CGV, de l'e-mail et de la dénomination. `TRIAL_TERMS_ACCEPTANCE_ENABLED` reste à `false` (l'acceptation n'est pas collectée à `createTrial`). Les e-mails commerciaux (simulation uniquement) portent un lien de désinscription ; une liste d'opposition et la case d'opt-out empêchent tout envoi commercial, pas les e-mails de service (lien de clé).
- **TVA : collecte du n° de TVA FAITE dans le code (lot CGV, Julien 29/11 17h40).** `tax_id_collection[enabled]=true` sur chaque session Checkout ; avec un client Stripe existant (conversion d'essai), `customer_update[name]=auto` et `customer_update[address]=auto`, exigés par Stripe pour enregistrer le n° collecté sur le client (docs.stripe.com/tax/checkout/tax-ids ; recette 29/11/2026, D2). Le n° reste facultatif pour le client sur la page Stripe (pas de `tax_id_collection[required]`). La clé restreinte a déjà `Customers: Write` (2 undecies) ; à vérifier en recette rk_test que `customer_update` passe sans permission supplémentaire. L'autoliquidation elle-même (mentions de facture, contrôle VIES) reste à voir avec l'avocat et le comptable.
- **Une place par organisation (CGV B4 bis.2 et B4 bis.4).** Le code compte les places par abonnement Stripe, pas par organisation : rien n'empêche une organisation qui a résilié de reprendre une place au prix de lancement, ni une organisation d'en prendre deux. Avant la vente : collecter au paiement le SIREN (ou le numéro de TVA) et le contrôler, ou faire vérifier chaque nouvelle place par un humain sur le registre des places (B4 bis.8), avant de délivrer la clé.
- **Impayés.** Vérifier que le réglage Stripe d'annulation automatique après échec des relances ne met pas fin à l'abonnement avant « 15 jours après une mise en demeure par e-mail » (CGV B6.3). Sinon, la place serait libérée et le prix de lancement perdu plus tôt que ce que prévoient les CGV.

- **Conservation et purge (G3, lot réserves Sophie du 29/11/2026, local, non déployé).** Une fois par jour, le serveur hébergé appelle `purgeExpiredPersonalData` : 6 mois après la fin de l'essai, les données opérationnelles de l'essai (y compris l'e-mail de livraison) sont effacées, hors preuve d'acceptation et fiche de prospection ; 5 ans après l'acceptation, la preuve est effacée ; 3 ans après le dernier contact *entrant* du prospect, la fiche de prospection est effacée. La liste d'opposition est conservée. `last_inbound_contact_at` n'est mis à jour que par un contact venant du prospect (création d'essai, acceptation, réponse ou demande, nouvel essai), jamais par nos envois sortants.
- **Désinscription et oppositions reçues à contact@xvcache.com (G6).** Le lien de désinscription des e-mails commerciaux pointe vers `GET /unsubscribe?token=…` (jeton signé, sans e-mail en clair dans l'URL). Une page de confirmation précède l'ajout à la liste d'opposition (source `unsubscribe`) : un simple préchargement du lien par un scanner de messagerie ne doit pas inscrire la personne. Procédure pour une opposition reçue à contact@xvcache.com : (1) ajouter l'adresse à la liste d'opposition (source `list`) avec `addMarketingOpposition(email, "list")` — la fiche de prospection correspondante, y compris le téléphone, est alors retirée du magasin ; (2) retirer aussi le numéro de toute liste d'appel externe encore utilisée ; (3) ne plus envoyer d'e-mail commercial ni appeler pour de la prospection ; (4) l'empreinte de l'e-mail reste dans la liste d'opposition, uniquement pour respecter ce choix. À 6 mois après la fin de l'essai, le téléphone encore présent dans les données d'essai est effacé avec le reste. Aucun appel commercial ne doit partir d'une autre source que la fiche de prospection ; le téléphone de la preuve d'acceptation ne sert jamais à la prospection.
- **Place au prix de lancement après un paiement sans CGV acceptées (G7).** La constante `TERMS_NOT_ACCEPTED_SEAT_HOLD_BUSINESS_DAYS = 2` est appliquée : à `review_terms_not_accepted`, la réservation reste ouverte avec `terms_hold_until` (2 jours ouvrés, lundi–vendredi, fuseau Europe/Paris, hors jours fériés français, plus le Vendredi saint et le 26 décembre (droit local d'Alsace-Moselle, siège de RENO'LINE)). Un événement Stripe terminal (`checkout.session.expired` / `async_payment_failed`) ne libère pas la place tant que ce délai n'est pas écoulé ; ensuite la place peut être libérée. L'échéance opérateur `due_before` (suivi sous 4 heures) reste distincte de cette retenue de place.
- **Reste à faire, hors lot de code (lot CGV du 29/11) :**
  - **URL des CGV dans le Dashboard Stripe : Julien, à la main.** Paramètres → Informations publiques de l'entreprise → URL des conditions d'utilisation (et de confidentialité). Stripe refuse `consent_collection[terms_of_service]=required` tant que cette URL n'est pas renseignée : sans elle, la création de session échoue, donc **aucune vente possible** avec ce code tant que ce réglage n'est pas fait.
  - **Mise en ligne des pages CGV** (FR et EN, voir G2) : les CGV ne sont pas versionnées dans ce dépôt ; le texte validé par Julien (B4 bis.1, .2, .4, B4 ter, B2.1, B2 bis/ter, B4.1) est à appliquer dans le dépôt du site, puis renseigner `TERMS_URL` / `PRIVACY_URL`.
  - **Contrôle du SIREN / « une place par organisation »** (B4 bis.2) : le n° de TVA est désormais collecté par Stripe, mais rien ne le contrôle ni ne le rapproche du registre des places ; voir le paragraphe ci-dessus.
  - **Acceptation des CGV pour l'essai de 14 jours** : l'essai ne passe pas par Checkout, donc la case Stripe ne s'y applique pas (voir « Essai de 14 jours » ci-dessus).
  - **À l'ouverture de l'essai :** retirer de `ALLOW_EXACT` dans `build.py` les quatre exceptions « bientôt » / "coming soon" (« Essai gratuit de 14 jours : bientôt », "14-day free trial: coming soon", « Bientôt disponible avec l'essai gratuit de 14 jours », "Coming soon with the 14-day free trial"), pour que le build bloque tout reste du bouton « bientôt ».
  - Ce lot n'est ni poussé ni déployé ; `payment_live` et `TRIAL_LIVE` restent à `false`.
- Ce lot ne part pas en production avant l'avis de l'avocat et l'accord de Julien.

## Routes publiques du tunnel (0.4.1)

Le serveur écoute sur 127.0.0.1:8787 ; seules les routes déclarées dans le tunnel (Cloudflare Zero Trust → Networks → Tunnels → xvcache-mcp → nom d'hôte public mcp.xvcache.com) sont joignables de l'extérieur. Pour la vente il faut, en plus de `/mcp`, `/healthz`, `/pdf/*.pdf` et `/stripe/webhook` :

- `/checkout/*` : pages de retour du paiement (`success_url` = `/checkout/done?session_id=…`, `cancel_url` = `/checkout/cancel`) ;
- `/key/*` : lien à usage unique de la clé (e-mail) ;
- `/unsubscribe` : désinscription des e-mails commerciaux.

Contrôle : `curl -s -o /dev/null -w '%{http_code}' https://mcp.xvcache.com/checkout/cancel` doit répondre 200 (et pas 404). Test local équivalent sur le serveur : `curl http://127.0.0.1:8787/checkout/cancel`.
