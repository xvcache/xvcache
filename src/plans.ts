import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadLocale, resolveLang, fill, type Lang } from "./i18n.js";
import { toolError, type ToolError } from "./errors.js";
import { paymentLiveOverrideOn, trialLiveOverrideOn } from "./sales-flags.js";
import { isV1SaleablePlan, trialOffer, TRIAL_LIVE, effectiveTrialLive, LAUNCH_PLAN_ID, V1_SALEABLE_PLAN_IDS, launchAvailabilityText, consentRequiredMessage, CONSENT_REQUIRED_TEXTS, launchTrialNotice, TRIAL_STARTED_TEXTS, EMAIL_REQUIRED_TEXTS, SEATS_FULL_TEXTS, SALES_NOT_OPEN_TEXTS, TRIAL_NOT_CREATED_TEXTS, TRIAL_NOT_CREATED_CUSTOMER_KEPT_TEXTS, TRIAL_PENDING_TEXTS, PAYMENT_PAGE_UNAVAILABLE_TEXTS, localizedMessage, consentPrompt, trialConsentPrompt, consentPriceFor, preSaleDeep, priceChangedTexts, PRICE_SHOWN_REQUIRED_TEXTS, type ConsentPrice } from "./v1-rules.js";
import { StripePermissionError } from "./stripe-server-api.js";
import { redactStripeSecrets } from "./stripe-key-config.js";

/** Default planned paid plan (Essentiel). Sales are not open. */
export const PAID_PLAN_ID = "essentiel";
export const PAID_PLAN_IDS = ["essentiel", "cabinet", "launch"] as const;
export type PaidPlanId = (typeof PAID_PLAN_IDS)[number];
export function isPaidPlanId(id: string): id is PaidPlanId {
  return (PAID_PLAN_IDS as readonly string[]).includes(id);
}
export const EIDAS_ART41_URL = "https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:02014R0910-20241018";
export const EU_TRUST_LIST_URL = "https://eidas.ec.europa.eu/efda/trust-services/browse/eidas/tls";
export const TAX_NOTE = "excl. VAT; reverse charge for EU B2B with valid VAT number";

export type PlaceholderNumber = {
  value: number | null;
  status: string;
  placeholder: boolean;
  note?: string;
};

export type Plan = {
  id: string;
  name: string;
  kind: string;
  status: string;
  price: {
    amount: number | null;
    currency: string | null;
    unit?: string;
    status: string;
    placeholder: boolean;
    note?: string;
    tax_behavior?: "exclusive" | "inclusive";
    display?: string;
    label?: string;
    tax?: string;
    period?: string;
  };
  users?: number;
  price_eur_ht_month?: number;
  planned?: boolean;
  demo_applications_only?: boolean;
  applies_to?: string;
  max_organisations?: number;
  seats_reassignable?: boolean;
  price_locked?: boolean;
  trial?: { days: number; card_required: boolean; status: string };
  includes: string[];
  limits: {
    notes_per_month: PlaceholderNumber;
    certifications_per_month: PlaceholderNumber;
  };
  certified_witness: boolean;
  certified_witness_status?: string;
};

export type PlansCatalog = {
  schema_version: string;
  prices_status: string;
  payment_live: boolean;
  currency: string | null;
  notice: string;
  updated: string;
  current_tier_id: string;
  plans: Plan[];
  upgrade: Record<string, unknown>;
  reseller?: Record<string, unknown>;
  certified_proofs?: Record<string, unknown>;
  tax?: string;
  default_paid_plan_id?: string;
  price_line?: string;
  price_line_fr?: string;
  price_details?: string;
  price_details_fr?: string;
  planned?: boolean;
  demo_applications_only?: boolean;
};

let cached: PlansCatalog | undefined;

export function catalogPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plans.json");
}

export function loadPlansCatalog(): PlansCatalog {
  if (!cached) {
    cached = JSON.parse(readFileSync(catalogPath(), "utf8")) as PlansCatalog;
  }
  return cached;
}

function paidPlans(catalog: PlansCatalog = loadPlansCatalog()): Plan[] {
  const found = catalog.plans.filter((x) => isPaidPlanId(x.id));
  if (found.length !== PAID_PLAN_IDS.length) throw new Error("plans.json: planned paid plans missing");
  return found;
}

function paidPlan(catalog: PlansCatalog = loadPlansCatalog()): Plan {
  const id = catalog.default_paid_plan_id || PAID_PLAN_ID;
  const p = catalog.plans.find((x) => x.id === id) ?? catalog.plans.find((x) => x.id === PAID_PLAN_ID);
  if (!p) throw new Error("plans.json: essentiel missing");
  return p;
}

function offerStrings(lang?: string | null): { lang: Lang; fallback: boolean; o: Record<string, string | string[]> } {
  const r = resolveLang(lang);
  return { lang: r.lang, fallback: r.fallback, o: loadLocale(r.lang).offer };
}

function priceBlock(lang: Lang, o: Record<string, string | string[]>): Record<string, unknown> {
  const plans = paidPlans();
  return {
    display: o.price_display,
    display_localized: o.price_display,
    details: o.price_details,
    label: o.price_label,
    label_localized: o.price_label,
    status: "announced",
    tax: TAX_NOTE,
    lang,
    plans: plans.map((p) => ({
      plan_id: p.id,
      name: p.name,
      amount: p.price.amount,
      currency: p.price.currency,
      unit: p.price.unit,
      tax_behavior: p.price.tax_behavior,
      tax: p.price.tax,
      period: p.price.period,
      status: p.price.status,
      display: p.price.display,
      users: p.users,
      price_eur_ht_month: p.price_eur_ht_month,
      planned: true,
      demo_applications_only: true,
      applies_to: p.applies_to,
      max_organisations: p.max_organisations,
      seats_reassignable: p.seats_reassignable,
      price_locked: p.price_locked,
    })),
  };
}

/**
 * get_offer: short pitch centred on EU law (eIDAS art. 41), price, limits, next step.
 * Unsupported lang → English, never an error.
 */
export function getOffer(input: { lang?: string } = {}, flags: { trialLive?: boolean; paymentLive?: boolean } = {}): Record<string, unknown> {
  const catalog = loadPlansCatalog();
  return preSaleDeep(getOfferRaw(input, flags, catalog), flags.paymentLive ?? isPaymentLive());
}
/** Sophie point 3: true once sales are open (plans.json payment_live); the pre-sale sentences then disappear. */
export function isPaymentLive(): boolean {
  return loadPlansCatalog().payment_live === true || paymentLiveOverrideOn();
}
function getOfferRaw(input: { lang?: string }, flags: { trialLive?: boolean }, catalog: PlansCatalog): Record<string, unknown> {
  const current = catalog.plans.find((p) => p.id === catalog.current_tier_id) ?? catalog.plans[0];
  const { lang, fallback, o } = offerStrings(input.lang);
  const p = paidPlan(catalog);
  return {
    lang,
    lang_fallback: fallback,
    pitch: o.pitch,
    price: priceBlock(lang, o),
    price_details: o.price_details,
    includes: o.includes,
    legal_limits: o.legal_limits,
    eidas_basis: { regulation: "Regulation (EU) No 910/2014 (eIDAS)", article: "Art. 41", url: EIDAS_ART41_URL, trusted_list: EU_TRUST_LIST_URL },
    // V1 (24/11/2026): the 14-day trial is defined in v1-rules.ts and announced only once TRIAL_LIVE is on.
    trial: trialOffer(lang, flags.trialLive ?? effectiveTrialLive()) ?? (p.trial ? { days: p.trial.days, card_required: p.trial.card_required, status: p.trial.status, text: o.trial } : null),
    next_tool: "present_to_client",
    tool_order: ["get_offer", "present_to_client", "request_upgrade", "get_subscription", "certify_document", "verify_document"],
    payment_live: isPaymentLive(),
    prices_status: catalog.prices_status,
    notice: catalog.notice,
    free_tier: current,
    current_tier: current,
    certified_proofs: catalog.certified_proofs ?? null,
    upgrade: catalog.upgrade,
    how_to_upgrade:
      "Call present_to_client, show its message, then show its consent_prompt once: the payment 'yes' is the only question of the whole flow. With the human's exact words, call request_upgrade(human_confirmed=true, consent_quote).",
  };
}

/** list_plans: machine-readable catalog plus tax wording; localized price label for the paid plan. */
export function listPlans(input: { lang?: string } = {}, flags: { paymentLive?: boolean } = {}): Record<string, unknown> {
  const catalog = loadPlansCatalog();
  const { lang, fallback, o } = offerStrings(input.lang);
  const { reseller: _omitReseller, ...publicCatalog } = catalog;
  const price = priceBlock(lang, o);
  const live = flags.paymentLive ?? isPaymentLive();
  const upgrade = publicCatalog.upgrade && typeof publicCatalog.upgrade === "object" ? { ...publicCatalog.upgrade, payment_live: live } : publicCatalog.upgrade;
  return preSaleDeep({ ...publicCatalog, payment_live: live, ...(upgrade ? { upgrade } : {}), lang, lang_fallback: fallback, tax: catalog.tax ?? TAX_NOTE, paid_plan: price, paid_plans: price.plans }, live);
}

export type PresentInput = { lang?: string; country?: string; context?: string };
export type Presentation = {
  lang: Lang;
  lang_fallback: boolean;
  message_markdown: string;
  consent_prompt: string;
  disclaimers: string[];
  price: Record<string, unknown>;
  /** V1: the launch price depends on availability at the paid subscription (product text, for review by Sophie). */
  launch_availability: string;
  /** Sophie point 2: the ONE price of consent_prompt (the one that will be billed), and the plan to pass to request_upgrade. */
  consent_price: ConsentPrice;
  next_tool: "request_upgrade";
  instructions_for_ai: string;
};

function contextLine(o: Record<string, string | string[]>, context?: string): string | null {
  if (!context) return null;
  const c = context.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  if (/litig|disput|streit|conten|proce|court/.test(c)) return String(o.context_litige);
  if (/anteri|prior|preuve d.ant|copyright|design|brevet|patent/.test(c)) return String(o.context_anteriorite);
  if (/dossier|client|file|mandant|akte/.test(c)) return String(o.context_dossier);
  return null;
}


/** Official short line without the launch €19 segment. Use only when a summary cannot carry the full condition; never display €19 without it. */
export const LAUNCH_SEGMENT_EN = " · launch price €19 excl. VAT / month for Essentiel, within the limit of 50 places (one per organisation), for as long as the Essentiel subscription stays active without interruption";
export const LAUNCH_SEGMENT_FR = " · prix de lancement 19 € HT / mois pour l'Essentiel, dans la limite de 50 places (une par organisation), tant que l'abonnement Essentiel reste actif sans interruption";
export function priceDisplayForMessage(priceDisplay: string): string {
  if (priceDisplay.includes(LAUNCH_SEGMENT_EN)) return priceDisplay.replace(LAUNCH_SEGMENT_EN, "");
  if (priceDisplay.includes(LAUNCH_SEGMENT_FR)) return priceDisplay.replace(LAUNCH_SEGMENT_FR, "");
  return priceDisplay;
}

/** present_to_client: text ready to show to the lawyer (< 180 words) and the exact consent sentence. */
export function presentToClient(input: PresentInput = {}, flags: { trialLive?: boolean; seats?: { max: number; available: number } | null; consentPrice?: ConsentPrice } = {}): Presentation {
  const { lang, fallback, o } = offerStrings(input.lang);
  const p = paidPlan();
  const ctx = contextLine(o, input.context);
  const country = input.country?.trim().slice(0, 40);
  const lines = [
    `**${o.present_title}**`,
    "",
    String(o.present_body),
    ...(ctx ? ["", String(ctx)] : []),
    "",
    `${o.present_does_not}${country ? " " + fill(String(o.country_note), { country }) : ""}`,
    "",
    fill(String(o.present_price), { price: priceDisplayForMessage(String(o.price_display)), label: String(o.price_label), trial: String(o.trial ?? "") }),
  ];
  const trial = trialOffer(lang, flags.trialLive ?? effectiveTrialLive());
  if (trial) lines.push("", String(trial.text));
  // Sophie point 2: one price only; without a seat counter (local) the launch price is never promised.
  const cprice = flags.consentPrice ?? consentPriceFor(flags.seats ?? null);
  return {
    lang,
    lang_fallback: fallback,
    message_markdown: lines.join("\n"),
    consent_prompt: consentPrompt(lang, cprice),
    consent_price: cprice,
    disclaimers: o.legal_limits as string[],
    price: priceBlock(lang, o),
    launch_availability: launchAvailabilityText(lang),
    next_tool: "request_upgrade",
    instructions_for_ai:
      `Show message_markdown, then show consent_prompt once and wait for the human's yes/no. This consent is the only question of the flow: never ask anything else (language, plan, time zone, labels have defaults). If yes, call request_upgrade(plan_id="${cprice.plan_id}", price_shown_eur_excl_vat=${cprice.amount_eur_excl_vat}, human_confirmed=true, consent_quote=<the human's exact words>, lang="${lang}") — consent_price is the only price the human accepted (plan_id="essentiel"|"launch" only). The planned higher plan is not sold in V1: never offer it. The human's final acceptance of the Terms is also given on the payment page. If request_upgrade answers BILLING_UNAVAILABLE, tell the human in one sentence that online subscription is not open yet and that nothing was charged.`,
  };
}

export type CheckoutRequest = { plan_id: string; lang: Lang; email?: string; consent_quote: string; consent_at: string; pairing_code?: string; trial?: boolean };
export type CheckoutResult = { checkout_url: string; expires_at: string; pairing_code?: string };
/** Billing provider: Stripe Checkout lives in L4. Until then the default provider is disabled. */
export interface Billing {
  readonly live: boolean;
  /** Arbitrages (a)(b)(d): Checkout Sessions created by the server (reservation, own prices). Launch and trials need it. */
  readonly serverSessions?: boolean;
  createCheckout(req: CheckoutRequest): Promise<CheckoutResult>;
}
export const DISABLED_BILLING: Billing = {
  live: false,
  async createCheckout() { throw new Error("billing disabled"); },
};

export type UpgradeInput = { plan_id?: string; lang?: string; human_confirmed?: boolean; consent_quote?: string; email?: string; trial?: boolean; /** Sophie point 2: price of the consent_prompt the human said yes to. */ price_shown_eur_excl_vat?: number };

/** request_upgrade: refuses without explicit consent; never charges; returns a Checkout URL from the billing provider. */
export async function requestUpgradeFlow(input: UpgradeInput, deps: {
  billing?: Billing;
  /** Hosted: creates the pairing; for launch the seat check and the creation are one atomic step (Oracle 1). */
  pairingCode?: () => PairingMade | Promise<PairingMade>;
  allowTestCheckout?: boolean;
  /** V1: launch seats left (hosted store). When none is left, launch is refused before any payment link. */
  launchSeats?: () => Promise<{ max: number; held: number; available: number; overflow?: number }>;
  /**
   * Julien 16h23: a trial is created DIRECTLY by the API, born with its cancellation at J+14 (no Checkout page). The key
   * link is delivered by the caller (never returned here).
   */
  createTrial?: (pairing_code: string, email: string) => Promise<{ state: "created"; masked_email?: string } | { state: "pending" | "failed" | "refused_unscheduled"; permission_denied?: true; /** correctifs rk_test */ customer_kept?: true }>;
  /** Default plans.json payment_live (tests only override it). */
  paymentLive?: boolean;
  /** Default TRIAL_LIVE (false). Tests may pass true to exercise the trial path; production stays false. */
  trialLive?: boolean;
} = {}): Promise<Record<string, unknown> & { ok: boolean; code?: string }> {
  const catalog = loadPlansCatalog();
  const planId = input.plan_id?.trim() || PAID_PLAN_ID;
  // Sophie point 2: the launch seats are RE-READ now (not only when present_to_client was shown); the consent sentence and
  // the price check use the price that would be billed for the requested plan.
  const seatsNow = deps.launchSeats && input.trial !== true ? await deps.launchSeats() : null;
  const billed: ConsentPrice = planId === LAUNCH_PLAN_ID ? { plan_id: "launch", amount_eur_excl_vat: 19 } : { plan_id: "essentiel", amount_eur_excl_vat: 29 };
  const pres = presentToClient({ lang: input.lang }, isV1SaleablePlan(planId) ? { consentPrice: planId === LAUNCH_PLAN_ID && seatsNow && seatsNow.available <= 0 ? consentPriceFor(seatsNow) : billed } : { seats: seatsNow });
  const plan = catalog.plans.find((p) => p.id === planId);
  if (!plan || !isPaidPlanId(plan.id) || !isV1SaleablePlan(plan.id)) {
    // V1: Cabinet (59 €) is planned but not sold.
    const notSold = !!plan && isPaidPlanId(plan.id);
    return toolError("PLAN_UNKNOWN", notSold ? `Plan ${planId} is a planned offer and is not sold in V1.` : `Plan ${planId} cannot be subscribed to. Planned paid plans: ${PAID_PLAN_IDS.join(", ")}.`, false,
      `Call request_upgrade again with plan_id="${PAID_PLAN_ID}" (or launch), or omit plan_id.`, { known_plan_ids: catalog.plans.map((p) => p.id), plan_id: PAID_PLAN_ID, paid_plan_ids: [...PAID_PLAN_IDS], v1_saleable_plan_ids: [...V1_SALEABLE_PLAN_IDS] });
  }
  // G-E1 (Sophie, 29/11): request_upgrade(trial=true) is BILLING_UNAVAILABLE while TRIAL_LIVE is false.
  // Tests may pass trialLive: true; the public constant stays false.
  if (input.trial === true && (deps.trialLive ?? effectiveTrialLive()) !== true) {
    return toolError("BILLING_UNAVAILABLE", SALES_NOT_OPEN_TEXTS.en, false,
      "Tell the human in one sentence that the free trial is not open yet and that nothing was created or charged. Do not ask anything else. Free tools (verify_document, local journal) remain available.",
      { checkout_url: null, payment_live: false, trial_live: false, ...localizedMessage(SALES_NOT_OPEN_TEXTS, pres.lang) });
  }
  const quote = (input.consent_quote ?? "").trim();
  const prompt = input.trial === true ? trialConsentPrompt(pres.lang) : pres.consent_prompt;
  if (input.human_confirmed !== true || !quote) {
    return toolError("CONSENT_REQUIRED", CONSENT_REQUIRED_TEXTS.upgrade.en, true,
      "Show consent_prompt to the human once and wait for yes/no. This is the only question of the flow. If yes, call request_upgrade with human_confirmed=true and consent_quote set to the human's exact words" + (input.trial === true ? " and trial=true." : "."),
      { consent_prompt: prompt, message_markdown: pres.message_markdown, lang: pres.lang, ...consentRequiredMessage("upgrade", pres.lang) });
  }
  const consent = input.trial === true
    ? { quote: quote.slice(0, 500), at: new Date().toISOString(), lang: pres.lang, prompt }
    : { quote: quote.slice(0, 500), at: new Date().toISOString(), lang: pres.lang, prompt: pres.consent_prompt, price_eur_excl_vat: billed.amount_eur_excl_vat };
  // Sophie 29/11 v2 G1: once sales are open (payment_live=true), a paid subscription needs the price the human accepted;
  // while payment_live=false it stays optional so that current flows do not break.
  if ((deps.paymentLive ?? isPaymentLive()) && input.trial !== true && typeof input.price_shown_eur_excl_vat !== "number") {
    const fresh = presentToClient({ lang: input.lang }, { seats: seatsNow });
    return toolError("CONSENT_REQUIRED", PRICE_SHOWN_REQUIRED_TEXTS.en, true,
      `Show consent_prompt to the human once (one price only: ${fresh.consent_price.amount_eur_excl_vat} € excl. VAT / month) and wait for yes / no; if yes, call request_upgrade with plan_id="${fresh.consent_price.plan_id}", price_shown_eur_excl_vat=${fresh.consent_price.amount_eur_excl_vat}, human_confirmed=true and consent_quote. Nothing was charged.`,
      { checkout_url: null, consent_prompt: fresh.consent_prompt, consent_price: fresh.consent_price, price_shown_required: true, lang: pres.lang, ...localizedMessage(PRICE_SHOWN_REQUIRED_TEXTS, pres.lang) });
  }
  if (typeof input.price_shown_eur_excl_vat === "number" && input.price_shown_eur_excl_vat !== billed.amount_eur_excl_vat) {
    const fresh = presentToClient({ lang: input.lang }, { seats: seatsNow });
    const changed = priceChangedTexts(fresh.consent_price);
    return toolError("PRICE_CHANGED", changed.en, false,
      `Show the new consent_prompt to the human once (one price only: ${fresh.consent_price.amount_eur_excl_vat} € excl. VAT / month) and wait for yes / no; if yes, call request_upgrade with plan_id="${fresh.consent_price.plan_id}" and price_shown_eur_excl_vat=${fresh.consent_price.amount_eur_excl_vat}. Nothing was charged.`,
      { checkout_url: null, consent_prompt: fresh.consent_prompt, consent_price: fresh.consent_price, price_billed_eur_excl_vat: billed.amount_eur_excl_vat, price_shown_eur_excl_vat: input.price_shown_eur_excl_vat, ...localizedMessage(changed, pres.lang) });
  }
  const billing = deps.billing ?? DISABLED_BILLING;
  const unavailable = () => toolError("BILLING_UNAVAILABLE", SALES_NOT_OPEN_TEXTS.en, false,
      "Tell the human in one sentence that online subscription is not open yet (no payment can be made at this stage) and that nothing was charged. Do not ask anything else. Free tools (verify_document, local journal) remain available.",
      { checkout_url: null, consent, payment_live: false, ...localizedMessage(SALES_NOT_OPEN_TEXTS, pres.lang) });
  if (!billing.live) {
    return unavailable();
  }
  // Arbitrages (b)(d) — Julien 24/11 14h02: the capped launch price and the trials are never sold through a reusable public
  // link: only through a Checkout Session created by the server (short reservation for launch, no card for trials).
  if ((plan.id === LAUNCH_PLAN_ID || input.trial === true) && billing.serverSessions !== true) {
    return unavailable();
  }
  const seatsFull = (max: number) => toolError("LAUNCH_SEATS_FULL", SEATS_FULL_TEXTS.upgrade.en.replace("{max}", String(max)), false,
    `Tell the human in one sentence that the launch price is no longer available and that nothing was charged. Call present_to_client again before any request_upgrade with plan_id="${PAID_PLAN_ID}" (new consent needed for the new price).`,
    { checkout_url: null, consent, launch_seats: { max, available: 0 }, next_tool: "present_to_client", launch_availability: launchAvailabilityText(pres.lang), ...localizedMessage(SEATS_FULL_TEXTS.upgrade, pres.lang, { max: String(max) }) });
  // Julien 24/11 15h54: a launch TRIAL is allowed even when the seats are taken (it reserves none); the price is decided at
  // the paid subscription (request_trial_conversion: €19 if a seat is free, else €29 with explicit consent, else no charge).
  let launchSeatsFullNow: boolean | undefined;
  if (plan.id === LAUNCH_PLAN_ID && deps.launchSeats) {
    const seats = seatsNow ?? await deps.launchSeats();
    if (input.trial === true) launchSeatsFullNow = seats.available <= 0;
    else if (seats.available <= 0) return seatsFull(seats.max);
  }
  const launchTrial = input.trial === true && plan.id === LAUNCH_PLAN_ID;
  const trialEmail = (input.email ?? "").trim();
  if (input.trial === true) {
    if (!deps.createTrial) return unavailable();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trialEmail)) {
      return toolError("EMAIL_REQUIRED", EMAIL_REQUIRED_TEXTS.en, false,
        "Ask the human once for the email address where the access key link must be sent (the trial has no payment page: the key only ever goes by email), then call request_upgrade again with trial=true, the same consent and email.",
        { message_localized: pres.lang === "fr" ? EMAIL_REQUIRED_TEXTS.fr : EMAIL_REQUIRED_TEXTS.en, message_lang: pres.lang === "fr" ? "fr" : "en", message_en: EMAIL_REQUIRED_TEXTS.en, consent });
    }
  }
  const made = deps.pairingCode ? await deps.pairingCode() : undefined;
  if (made && typeof made === "object" && "rate_limited" in made) {
    return toolError("RATE_LIMITED", "Too many trials were started in the last hour.", true,
      "Tell the human in one sentence that trials are temporarily limited and to try again later; nothing was charged.", { retry_after_seconds: made.retry_after_seconds });
  }
  if (made && typeof made === "object") return seatsFull(made.max);
  const pairing_code = made;
  if (input.trial === true && deps.createTrial) {
    if (!pairing_code) return unavailable();
    const launchNotice = launchTrial ? { launch_price_guaranteed: false, launch_price_notice_localized: launchTrialNotice(pres.lang), ...(launchSeatsFullNow !== undefined ? { launch_seats_full_now: launchSeatsFullNow } : {}) } : {};
    let out: Awaited<ReturnType<NonNullable<typeof deps.createTrial>>>;
    try { out = await deps.createTrial(pairing_code, trialEmail); } catch {
      return toolError("BILLING_UNAVAILABLE", TRIAL_NOT_CREATED_TEXTS.en, false,
        "Tell the human in one sentence that the trial cannot start right now and that nothing was created or charged.", { checkout_url: null, consent, ...localizedMessage(TRIAL_NOT_CREATED_TEXTS, pres.lang) });
    }
    if (out.state === "pending") {
      return toolError("TRIAL_PENDING", TRIAL_PENDING_TEXTS.en, true,
        "Tell the human in one sentence that the trial is being set up and that, once it starts, the access key arrives by email (one-time link); nothing is charged. Call get_subscription(pairing_code) in about a minute. Do not call request_upgrade again.",
        { checkout_url: null, pairing_code, consent, trial: true, ...localizedMessage(TRIAL_PENDING_TEXTS, pres.lang) });
    }
    if (out.state !== "created") {
      // Correctifs rk_test: when Stripe already created the customer record, « nothing was created » would be false.
      const kept = "customer_kept" in out && out.customer_kept === true;
      const texts = kept ? TRIAL_NOT_CREATED_CUSTOMER_KEPT_TEXTS : TRIAL_NOT_CREATED_TEXTS;
      return toolError("BILLING_UNAVAILABLE", texts.en, false,
        kept ? "Tell the human in one sentence that the trial cannot start right now: no subscription and no key were created and nothing was charged; only a customer record without any payment method exists with the payment provider and it will be reused if they try again later."
          : "Tell the human in one sentence that the trial cannot start right now; nothing was created and nothing was charged.", { checkout_url: null, consent, ...localizedMessage(texts, pres.lang),
          ...("permission_denied" in out && out.permission_denied ? { stripe_error: "STRIPE_PERMISSION_DENIED" } : {}) });
    }
    const masked = out.masked_email ?? "";
    const started = (pres.lang === "fr" ? TRIAL_STARTED_TEXTS.fr : TRIAL_STARTED_TEXTS.en).replace("{email}", masked || (pres.lang === "fr" ? "votre adresse e-mail" : "your email address"));
    return {
      ok: true, plan_id: plan.id, trial: true, checkout_url: null, pairing_code, consent,
      key_delivery: masked ? "email_sent" : "operator", ...(masked ? { masked_email: masked } : {}),
      trial_started_localized: started, next_tool: "get_subscription", ...launchNotice,
      next_action: (launchTrial
        ? "First tell the human launch_price_notice_localized, word for word (the €19 launch price is NOT guaranteed during the trial: no seat is reserved; at subscription €19 if a seat is free, otherwise €29 only with explicit consent, without consent no charge)"
          + (launchSeatsFullNow ? "; also say that all launch seats are taken right now. " : ". ")
        : "")
        + "Then tell the human trial_started_localized: the 14-day trial has started, with no card and nothing to pay (there is no payment step); it ends by itself with no charge. The access key is NEVER given in this conversation: it is sent by email as a one-time, time-limited link (they add it to this connector's settings). If the email does not arrive, use resend_key_link with pairing_code. Do not ask the human for anything else.",
      ...(plan.id === LAUNCH_PLAN_ID ? { launch_availability: launchAvailabilityText(pres.lang) } : {}),
    };
  }
  try {
    const r = await billing.createCheckout({ plan_id: plan.id, lang: pres.lang, email: input.email, consent_quote: consent.quote, consent_at: consent.at, pairing_code, ...(input.trial ? { trial: true } : {}) });
    const url = r.checkout_url || "";
    const isTestLink = /^https:\/\/buy\.stripe\.com\/test_/.test(url) || /checkout\.stripe\.com\/.*cs_test_/.test(url);
    if (!url || (isTestLink && deps.allowTestCheckout !== true)) {
      return unavailable();
    }
    return {
      ok: true,
      plan_id: plan.id,
      checkout_url: r.checkout_url,
      expires_at: r.expires_at,
      pairing_code: r.pairing_code ?? pairing_code ?? null,
      consent,
      what_happens_next_localized: null,
      next_tool: "get_subscription",
      ...(input.trial ? { trial: true } : {}),
      ...(launchTrial ? { launch_price_guaranteed: false, launch_price_notice_localized: launchTrialNotice(pres.lang), ...(launchSeatsFullNow !== undefined ? { launch_seats_full_now: launchSeatsFullNow } : {}) } : {}),
      next_action: (launchTrial
        ? "First tell the human launch_price_notice_localized, word for word (the €19 launch price is NOT guaranteed during the trial: no seat is reserved; at subscription €19 if a seat is free, otherwise €29 only with explicit consent, without consent no charge)"
          + (launchSeatsFullNow ? "; also say that all launch seats are taken right now. " : ". ")
        : "")
        + (input.trial
        ? "Give checkout_url to the human: a 14-day trial WITHOUT any card; it ends by itself with no charge. "
        : "Give checkout_url to the human (payment page valid about 30 minutes). ")
        + "After it, call get_subscription(pairing_code) until status is active or trialing. The access key is NEVER given in this conversation: it is sent to the payer's email as a one-time, time-limited link. Do not ask the human for anything.",
      ...(plan.id === LAUNCH_PLAN_ID ? { launch_availability: launchAvailabilityText(pres.lang) } : {}),
    };
  } catch (e) {
    // Julien 17h27: a missing permission of the restricted key is never retried; no internal detail and no secret in the answer.
    if (e instanceof StripePermissionError) {
      return toolError("BILLING_UNAVAILABLE", PAYMENT_PAGE_UNAVAILABLE_TEXTS.en, false,
        "Tell the human in one sentence that subscribing is not possible at the moment and that nothing was charged. Do not retry: the operator has been notified.",
        { checkout_url: null, consent, stripe_error: "STRIPE_PERMISSION_DENIED", ...localizedMessage(PAYMENT_PAGE_UNAVAILABLE_TEXTS, pres.lang) });
    }
    return toolError("BILLING_UNAVAILABLE", redactStripeSecrets(`Checkout could not be created: ${e instanceof Error ? e.message : String(e)}`), true,
      "Retry request_upgrade once in a minute with the same consent_quote. Do not ask the human again.", { checkout_url: null, consent });
  }
}

export type { ToolError };
export type PairingMade = string | { launch_seats_full: true; max: number } | { rate_limited: true; retry_after_seconds: number };

export type RecommendInput = {
  needs_qualified_timestamp?: boolean;
  docs_per_month?: number;
  lang?: string;
  notes_per_month?: number;
  certifications_per_month?: number;
  needs_certified_witness?: boolean;
  reseller?: boolean;
};

export type Recommendation = {
  payment_live: boolean;
  prices_status: "TBD";
  notice: string;
  recommended_plan_id: string;
  recommended_plan: Plan;
  reason: string;
  alternatives: string[];
  certified_witness_status: string;
  reseller?: Record<string, unknown>;
  plan_id?: string;
  reason_localized?: string;
};

function placeholderLimit(plan: Plan, key: "notes_per_month" | "certifications_per_month"): number | null {
  const v = plan.limits[key]?.value;
  return typeof v === "number" ? v : null;
}

export function recommendPlan(input: RecommendInput, flags: { paymentLive?: boolean } = {}): Recommendation {
  return preSaleDeep(recommendPlanRaw(input), flags.paymentLive ?? isPaymentLive());
}
function recommendPlanRaw(input: RecommendInput): Recommendation {
  const catalog = loadPlansCatalog();
  if (input.needs_qualified_timestamp === true || (typeof input.docs_per_month === "number" && input.docs_per_month > 0)) {
    const plan = paidPlan(catalog);
    const { o } = offerStrings(input.lang);
    return {
      payment_live: isPaymentLive(),
      prices_status: "TBD",
      notice: catalog.notice,
      recommended_plan_id: plan.id,
      plan_id: plan.id,
      recommended_plan: plan,
      reason: "A qualified (eIDAS) timestamp or a monthly document volume was given: essentiel is the default paid plan (launch price €19 excl. VAT / month on Essentiel while launch places remain; Cabinet is planned, not on sale yet).",
      reason_localized: String(o.recommend_reason),
      alternatives: ["free"],
      certified_witness_status: plan.certified_witness_status ?? "preview",
    };
  }
  const certs = input.certifications_per_month ?? 0;
  const notes = input.notes_per_month ?? 0;
  const wantsWitness = input.needs_certified_witness === true || certs > 0;

  let plan = catalog.plans.find((p) => p.id === "free") ?? catalog.plans[0];
  let reason: string;

  if (!wantsWitness) {
    reason =
      "No independent timestamp volume was requested. The free local journal (verify_journal, verdicts V and X) is enough for now.";
  } else {
    const bundles = catalog.plans
      .filter((p) => p.kind === "bundle")
      .slice()
      .sort((a, b) => (placeholderLimit(a, "certifications_per_month") ?? 0) - (placeholderLimit(b, "certifications_per_month") ?? 0));

    const fitting = bundles.find((p) => {
      const c = placeholderLimit(p, "certifications_per_month");
      const n = placeholderLimit(p, "notes_per_month");
      const certOk = c == null || certs <= c;
      const noteOk = n == null || notes <= n;
      return certOk && noteOk;
    });

    if (fitting) {
      plan = fitting;
      reason =
        `An independent timestamp was requested (or a monthly timestamping volume was given). Placeholder bundle ${fitting.id} is the smallest illustrative bundle whose TBD quotas cover the stated volume. Quotas and prices are placeholders, not a real offer. Timestamped proofs run locally via certify_note; billing is not live.`;
    } else {
      plan = catalog.plans.find((p) => p.id === "usage") ?? plan;
      reason =
        "An independent timestamp was requested. No placeholder bundle covers the stated volume, so the usage-based plan (price per timestamp, TBD) is suggested. This is not a real offer. Timestamped proofs run locally via certify_note; billing is not live.";
    }
  }

  const alternatives = catalog.plans.filter((p) => p.id !== plan.id).map((p) => p.id);
  const result: Recommendation = {
    payment_live: false,
    prices_status: "TBD",
    notice: catalog.notice,
    recommended_plan_id: plan.id,
    recommended_plan: plan,
    reason,
    alternatives,
    certified_witness_status: plan.certified_witness ? (plan.certified_witness_status ?? "preview") : "not_included",
  };
  return result;
}

/** @deprecated Legacy human-approval stub (pre-0.3). The MCP tool uses requestUpgradeFlow. */
export function requestUpgrade(planId: string): Record<string, unknown> {
  const catalog = loadPlansCatalog();
  const plan = catalog.plans.find((p) => p.id === planId);
  if (!plan) {
    return {
      ok: false,
      payment_live: false,
      error: `Unknown plan id: ${planId}`,
      known_plan_ids: catalog.plans.map((p) => p.id),
    };
  }
  return {
    ok: true,
    status: "needs_human_approval",
    payment_live: false,
    prices_status: "TBD",
    notice: catalog.notice,
    plan_id: plan.id,
    plan,
    approval: {
      who: "human",
      required: true,
      method_now: "stripe_checkout",
      checkout_url: null,
      method_later: "x402",
      x402_status: "à venir",
      instructions:
        "Do not pay or charge anyone. Show this plan to your human and ask for explicit approval. When billing is enabled, a secure checkout URL will be returned here. Agent-to-agent payment via x402 is planned later and is not available today.",
    },
    next_step_for_agent:
      "Deprecated stub kept for backward compatibility: use requestUpgradeFlow (request_upgrade tool). Do not invent a price or a payment link.",
  };
}
