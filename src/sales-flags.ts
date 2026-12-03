/**
 * 0.5.0 (Julien 03/12/2026 22h08 « ouvre les vannes ») : ouverture des ventes décidée AU DÉPLOIEMENT, par variables
 * d'environnement du service, fermées par défaut. Les constantes du code (plans.json payment_live, TRIAL_LIVE) restent false.
 *  - XVCACHE_PAYMENT_LIVE=true : le serveur se comporte comme si plans.json disait payment_live=true (textes d'avant-vente
 *    retirés, prix accepté exigé) ET branche la facturation (serverCheckoutBilling) si toutes les conditions sont réunies.
 *  - XVCACHE_TRIAL_LIVE=true   : l'essai de 14 jours est proposé (get_offer, present_to_client, request_upgrade trial=true),
 *    seulement si la facturation est branchée et si les prérequis CGV (TERMS_VERSION / TERMS_URL / PRIVACY_URL) sont remplis.
 * Seule la valeur exacte « true » ouvre ; toute autre valeur laisse fermé.
 */
export const PAYMENT_LIVE_ENV = "XVCACHE_PAYMENT_LIVE";
export const TRIAL_LIVE_ENV = "XVCACHE_TRIAL_LIVE";

let paymentLiveOverride = false;
let trialLiveOverride = false;

export const envFlagTrue = (v: string | undefined): boolean => (v ?? "").trim() === "true";

export function setSalesFlags(f: { paymentLive?: boolean; trialLive?: boolean }): void {
  paymentLiveOverride = f.paymentLive === true;
  trialLiveOverride = f.trialLive === true;
}
export function paymentLiveOverrideOn(): boolean { return paymentLiveOverride; }
export function trialLiveOverrideOn(): boolean { return trialLiveOverride; }
