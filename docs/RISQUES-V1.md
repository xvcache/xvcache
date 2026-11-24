# XVcache V1 — matrice des risques (facturation Stripe, clés, essais)

État au 24/11/2026, branche `feat/v1-places-essai` (relecture de l'Oracle sur la recette phase 3, décisions de Julien 15h54, 16h08 et 16h09). Rien n'est en production : aucune vente ouverte, aucune clé Stripe sur le serveur.
Légende : **corrigé** = couvert par le code et des tests (Stripe simulé) ; **réduit** = atténué, une part reste ; **restant** = non couvert par le code.
Gravité : C critique (argent pris à tort) · É élevée · M moyenne · F faible.

## Risques corrigés

| # | Risque | Gravité | Traitement | Preuve |
|---|---|---|---|---|
| R1 | Argent encaissé puis rejeté (plan_mismatch, montant, devise, prix inconnu, table absente, offre non vendue, prix changé) laissé sans suite (cas 9d) | C | Action humaine URGENTE `refund_and_cancel`, alertée ; jamais de remboursement automatique | `v1-recette-phase3` (1), `stripe-price-check` |
| R2 | Action de remboursement perdue au redémarrage, en double, ou invisible | C | Écrite sur disque avant la réponse 200 ; relue au démarrage ; une seule ouverte par abonnement ; `--billing-actions` ; alerte de reprise à chaque démarrage | `v1-oracle-phase3` O1 |
| R3 | Mutation Stripe sur un objet créé hors XVcache (témoin, autre application du compte) | É | Garde central : aucune mutation sans marque XVcache vue sur un webhook signé ; sinon action humaine | O2 (unitaire et réel) |
| R4 | Void refusé en 429 / 5xx passé à « failed », sans reprise | É | Pending, délais croissants bornés (6 tentatives), reprise à l'étape, puis humain URGENT | `v1-recette-phase3` (2) |
| R5 | Panne au milieu de la chaîne d'arrêt (2e finalize, abonnement laissé actif) | É | Progression écrite étape par étape ; reprise au démarrage à l'étape suivante | O3a, O3e |
| R6 | Panne avant `invoice.created` ; événements relivrés en retard ou dans le désordre | É | Webhook idempotent ; réconciliation au démarrage ; arrêt quel que soit l'ordre | O3b, O3d |
| R7 | Carte ajoutée sur le CLIENT d'un essai, vue seulement à `invoice.created` | É | `payment_method.attached` / `customer.updated` → `stop_trial_charges` immédiat | O3f |
| R8 | Essai prélevé par Stripe sans accord, traité comme un abonnement payé | C | Jamais de conversion côté XVcache : accès d'essai terminé, aucune place, non réactivé ; `refund_and_cancel` URGENT unique | O3c |
| R9 | `/checkout/done` affiche « succès » sur un simple retour | M | État réel connu par les webhooks (en attente / payé / essai / non abouti / non accepté / inconnu), sans donnée sensible | O4 |
| R10 | Entrée d'abonnement écrasée au checkout (essai non arrêté si le checkout arrive avant `subscription.created`) | É | Corrigé (35e8118) | `v1-recette-phase3` (2) |
| R11 | Actions inutiles sur le Payment Link de lancement | F | Supprimées | `v1-choix-julien` D1 révisé |
| R12 | E-mail de clé non configuré sans le savoir | É | Diagnostic au démarrage avec reliquat et procédure ; `--reissue-key` met en file | O6, `v1-recette-phase3` (4) |
| R13 | Essai de lancement bloqué quand c'est complet, ou promesse implicite de 19 € | M | Julien 15h54 : essai autorisé, sans place ; avertissement fr/en dès l'inscription ; 19 € seulement si une place est libre à la souscription, sinon 29 € avec accord | O5 |
| R15 | Essai prélevé par Stripe à J+14 parce qu'une carte a été ajoutée et que le serveur était arrêté | C | Julien 16h08 : `cancel_at_period_end=true` posé sur chaque essai juste après sa création (action durable) ; Stripe annule lui-même l'essai à sa fin, sans facture, même serveur éteint | `v1-essai-annulation-auto` A1 |
| R16 | Essai sans annulation programmée passé inaperçu (pas de clé, appel en échec, annulation retirée dans le Dashboard) | C | Garde : alerte + action humaine URGENTE `trial_guard_violation` / `trial_cancel_not_scheduled` (sans exécuteur, non confirmé après 1 h, ou retiré après confirmation) | A2 |
| R17 | Conversion lancée sans que le client sache que l'essai s'arrête et que la facturation commence | M | Julien 16h09 : texte mot pour mot + prix + « M’abonner maintenant » exigés ; sinon ni session ni réservation | A3 |
| R14 | Preuves synthétiques prises pour de vrais parcours Checkout | M | Étiquette `_provenance` dans les fixtures et section 2 septies de `STRIPE-V1-PRODUCTION.md` | O8 |

## Risques réduits ou restants

| # | Risque | Gravité | État | Ce qui reste / mesure |
|---|---|---|---|---|
| S1 | Serveur, réseau ou endpoint indisponible pendant tout le délai d'environ 1 h après `invoice.created`, avec une carte présente | C | **réduit** (Julien 16h08) | Ne concerne plus qu'un essai dont l'annulation n'a pas été programmée et confirmée (serveur arrêté depuis la création de l'essai, pas de clé `rk_`, ou annulation retirée) : la garde le signale. Pour ces cas restent l'arrêt de la facture brouillon, sinon le remboursement humain. Non vérifié contre le vrai Stripe : recette R1 (horloge de test). |
| S2 | Événements jamais relivrés (au-delà de la fenêtre de relivraison de Stripe, ou endpoint désactivé par Stripe) | É | **restant** | Le serveur ne lit jamais Stripe (aucune permission de lecture). Il faut surveiller l'endpoint et renvoyer les événements depuis le Dashboard ; une réconciliation par lecture demanderait d'ajouter Invoices/Subscriptions : Read. |
| S3 | Minimalité des permissions de la `rk_` non prouvée (la recette a utilisé une sk_test) | M | **restant** | Protocole en 5 étapes (section 2 bis), à faire avec une vraie `rk_test_`. |
| S4 | Nouvelles tentatives jamais vues sur le vrai Stripe (seulement simulées) | M | **réduit** | À rejouer en recette (void pendant l'avance d'horloge). |
| S5 | Argent encaissé sur un objet sans marque et inconnu du serveur | M | **restant (choix)** | Ignoré et journalisé (« not_xvcache ») : ce n'est pas une vente XVcache. Compte Stripe dédié recommandé. |
| S6 | Idempotence limitée aux 5 000 derniers ids d'événements | F | **réduit** | Au-delà, un événement serait retraité ; les actions restent dédupliquées par abonnement. |
| S7 | La page Stripe Checkout d'un essai de lancement affiche « puis 19 €/mois », alors que ce tarif n'est pas garanti | M | **restant** | Le texte de l'assistant le dit dès l'inscription ; un texte personnalisé sur la page Checkout (`custom_text`) serait à décider et à faire relire par Sophie. |
| S8 | Jours d'essai perdus à la conversion | M | **décidé** (Julien 16h09, option A) | L'essai se termine et la facturation commence immédiatement ; le texte est affiché mot pour mot avant tout paiement. Version anglaise à relire par Sophie. |
| S9 | Textes clients non relus (pages de retour, CONSENT_REQUIRED, avertissement d'essai) | M | **restant** | Relecture par Sophie. |
| S10 | Remboursements entièrement manuels (délai humain) | M | **restant (choix)** | Décision de Julien : jamais de remboursement automatique. Les alertes doivent être relayées hors du serveur. |
| S11 | Complétions de checkout des essais sur horloge seulement synthétiques | M | **restant** | Page Checkout d'horloge non pilotable ; à valider sur un vrai essai lors de la recette suivante. |
| S12 | Protection J+14 inactive tant qu'aucune clé `rk_` n'est branchée (V1 hébergée : aucune) | É | **restant** | Sans exécuteur, chaque essai devient une action humaine (garde). Recette : `rk_test_` dans le bac à sable dédié. |
| S13 | Créer l'essai directement par l'API avec `cancel_at_period_end` (atomique) n'est pas retenu | F | **choix** | Il demanderait Customers: Write et la perte de la page Checkout ; la fenêtre entre la création et la programmation est couverte par l'action durable et la garde. |
