import { createHmac, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import { PAIRING_TTL_MS, checkoutRef, type BillingEvent, type BillingResult, type OperatorAction, type PendingKeyDelivery, type SubscriptionStatus, type SubscriptionStore } from "./subscriptions.js";
import { isPaidPlanId, type Billing, type CheckoutRequest, type CheckoutResult } from "./plans.js";
import { checkPaidCheckout, loadStripePriceTableFromEnv, priceCheckLogFields, type PriceTable, type PriceTableLoad } from "./stripe-price-table.js";
import { isV1SaleablePlan, BILLING_ACTIONS_AUTOMATIC, PREVENTIVE_ACTIONS_AUTOMATIC, PRICE_INTERVAL_DEFAULT, LAUNCH_PLAN_ID } from "./v1-rules.js";
import { StripeApiError, XvcacheMarkError, isTransientStripeError, stripeSaysAlreadyCanceled, StripePermissionError, type StripeServerApi, type StepDone } from "./stripe-server-api.js";
export { XvcacheMarkError } from "./stripe-server-api.js";

/**
 * L4 — Stripe billing for the hosted server, with no Stripe SDK and no Stripe secret key on the server:
 * - Checkout = the Stripe Payment Link, with `client_reference_id` = public reference of the pairing
 *   (derived from the pairing-code hash; the pairing code itself never goes to Stripe).
 * - Webhook `POST /stripe/webhook`: signature checked with STRIPE_WEBHOOK_SECRET (whsec_…, HMAC-SHA256,
 *   5-minute tolerance, constant-time compare), each event applied exactly once (event id).
 * Env: XVCACHE_STRIPE_PAYMENT_LINK_URL (https://buy.stripe.com/…), STRIPE_WEBHOOK_SECRET,
 *   XVCACHE_STRIPE_PRICE_TABLE (path) or XVCACHE_STRIPE_PRICE_TABLE_JSON (see stripe-price-table.example.json).
 * Billing is "live" (request_upgrade returns a checkout_url) only when both the link and the webhook secret are set.
 * A paid checkout is applied only if it matches the price table (price id or lookup_key, amount, currency, livemode, plan).
 * Non-conforming payments are refused: HTTP 200 with rejected=true (so Stripe does not retry), no key, no subscription,
 * and a log line without personal data or secrets. A missing/empty table refuses every paid checkout.
 */

export const STRIPE_WEBHOOK_PATH = "/stripe/webhook";
export const SIGNATURE_TOLERANCE_S = 300;
export const HANDLED_EVENTS = [
  "checkout.session.completed",
  // Arbitrage (a): terminal states of a server Checkout Session — the ONLY way a launch reservation is released.
  "checkout.session.expired",
  "checkout.session.async_payment_failed",
  "checkout.session.async_payment_succeeded",
  // Recette 2 ter point 1: needed by the J-3 information and by the trial invoice stop (arbitrage e).
  "customer.subscription.trial_will_end",
  "invoice.created",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
  "charge.dispute.created",
  // Julien 29/11 20h23: a full refund cuts the key and releases the launch seat (idempotent with subscription.deleted).
  "charge.refunded",
  // Oracle phase 3 (point 3): a card added on the CUSTOMER of a trial (not on the subscription) → stop_trial_charges at
  // once, days before the draft invoice, instead of relying on the ~1 h window after invoice.created.
  "payment_method.attached",
  "customer.updated",
] as const;

export type SignatureCheck = { ok: true } | { ok: false; reason: string };

/** Verify a `Stripe-Signature` header (t=…,v1=…) against the raw body. */
export function verifyStripeSignature(raw: Buffer | string, header: string | undefined, secret: string, nowS = Math.floor(Date.now() / 1000), toleranceS = SIGNATURE_TOLERANCE_S): SignatureCheck {
  if (!secret) return { ok: false, reason: "no webhook secret configured" };
  if (!header) return { ok: false, reason: "missing Stripe-Signature" };
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t" && /^\d+$/.test(v)) t = Number(v);
    else if (k === "v1" && /^[0-9a-f]{64}$/i.test(v)) v1.push(v.toLowerCase());
  }
  if (t === null || !v1.length) return { ok: false, reason: "malformed Stripe-Signature" };
  if (Math.abs(nowS - t) > toleranceS) return { ok: false, reason: "timestamp outside tolerance" };
  const payload = Buffer.concat([Buffer.from(`${t}.`, "utf8"), Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8")]);
  const expected = createHmac("sha256", secret).update(payload).digest();
  for (const s of v1) {
    const got = Buffer.from(s, "hex");
    if (got.length === expected.length && timingSafeEqual(got, expected)) return { ok: true };
  }
  return { ok: false, reason: "signature mismatch" };
}

/** Test helper: build a valid header for a payload. */
export function signStripePayload(raw: string, secret: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${raw}`, "utf8").digest("hex")}`;
}

type Obj = Record<string, any>;
const intOf = (v: unknown): number | undefined => (Number.isInteger(v) ? (v as number) : undefined);
const currencyOf = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim().toLowerCase() : undefined);
const idOf = (v: unknown): string | undefined => (typeof v === "string" ? v : v && typeof v === "object" && typeof (v as Obj).id === "string" ? (v as Obj).id : undefined);

export function mapStripeStatus(s: string): SubscriptionStatus {
  switch (s) {
    case "active": return "active";
    case "trialing": return "trialing";
    case "canceled":
    case "incomplete_expired": return "canceled";
    default: return "past_due"; // past_due, unpaid, incomplete, paused
  }
}

/** Stripe event (already verified) → normalised billing event. Works with old and new API versions. */
export function normalizeStripeEvent(evt: Obj): BillingEvent {
  const id = String(evt.id ?? "");
  const created = Number(evt.created ?? 0);
  const o: Obj = evt.data?.object ?? {};
  switch (evt.type) {
    case "checkout.session.expired":
    case "checkout.session.async_payment_failed":
      return { id, created, kind: "checkout_terminal", session: String(o.id ?? ""), state: evt.type === "checkout.session.expired" ? "expired" : "async_payment_failed" };
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.completed":
      return {
        id, created, kind: "checkout_completed", session: String(o.id ?? ""),
        ref: typeof o.client_reference_id === "string" ? o.client_reference_id : null,
        customer: idOf(o.customer), subscription: idOf(o.subscription),
        paid: o.payment_status === "paid" || o.payment_status === "no_payment_required",
        email: typeof o.customer_details?.email === "string" ? o.customer_details.email : typeof o.customer_email === "string" ? o.customer_email : undefined,
        locale: typeof o.locale === "string" ? o.locale : undefined,
        // V1: money actually collected now (a trial checkout is "no_payment_required" with amount_total 0).
        first_payment: o.payment_status === "paid" && (intOf(o.amount_total) ?? 0) > 0,
        amount_total: intOf(o.amount_total),
        currency: currencyOf(o.currency),
        // BH3 guard: "always" = a card was required at sign-up (a V1 trial must not collect one).
        payment_method_collection: typeof o.payment_method_collection === "string" ? o.payment_method_collection : undefined,
        // Julien 29/11 17h40: Terms checkbox of the Checkout page (consent_collection[terms_of_service]=required).
        terms_of_service: typeof o.consent?.terms_of_service === "string" ? o.consent.terms_of_service : null,
      };
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return { id, created, kind: "subscription_status", subscription: String(o.id ?? ""), customer: idOf(o.customer), status: evt.type === "customer.subscription.deleted" ? "canceled" : mapStripeStatus(String(o.status ?? "")), cancel_at_period_end: o.cancel_at_period_end === true, price_ids: itemPriceIds(o),
        // BH3 guard: what Stripe does at the end of the trial when no payment method was added ("cancel" required).
        trial_missing_payment_method: typeof o.trial_settings?.end_behavior?.missing_payment_method === "string" ? o.trial_settings.end_behavior.missing_payment_method : undefined,
        has_payment_method: !!(o.default_payment_method || o.default_source),
        // Julien 16h08: Stripe's own cancellation at the end of the trial (cancel_at is filled by Stripe with cancel_at_period_end too).
        cancel_at: typeof o.cancel_at === "number" ? o.cancel_at : null, ...(typeof o.trial_end === "number" ? { trial_end: o.trial_end } : {}) };
    case "invoice.paid":
    case "invoice.payment_failed":
      return {
        id, created, kind: evt.type === "invoice.paid" ? "invoice_paid" : "invoice_failed",
        subscription: idOf(o.subscription) ?? idOf(o.parent?.subscription_details?.subscription),
        customer: idOf(o.customer),
        amount_paid: intOf(o.amount_paid),
        currency: currencyOf(o.currency),
        invoice: typeof o.id === "string" ? o.id : undefined,
        payment_intent: idOf(o.payment_intent) ?? idOf(o.payments?.data?.[0]?.payment?.payment_intent),
      };
    case "customer.subscription.trial_will_end":
      return { id, created, kind: "trial_will_end", subscription: String(o.id ?? ""), customer: idOf(o.customer), trial_end: intOf(o.trial_end) };
    case "invoice.created":
      return {
        id, created, kind: "invoice_created",
        subscription: idOf(o.subscription) ?? idOf(o.parent?.subscription_details?.subscription),
        customer: idOf(o.customer), amount_due: intOf(o.amount_due), billing_reason: typeof o.billing_reason === "string" ? o.billing_reason : undefined,
        invoice: typeof o.id === "string" ? o.id : undefined,
      };
    case "payment_method.attached":
      return idOf(o.customer) ? { id, created, kind: "customer_card", customer: idOf(o.customer) } : { id, created, kind: "ignored", type: String(evt.type) };
    case "customer.updated":
      return (o.invoice_settings?.default_payment_method || o.default_source) && typeof o.id === "string"
        ? { id, created, kind: "customer_card", customer: o.id } : { id, created, kind: "ignored", type: String(evt.type) };
    case "charge.dispute.created":
      return { id, created, kind: "dispute", charge: idOf(o.charge), customer: idOf(o.customer) ?? idOf(o.charge?.customer) };
    case "charge.refunded": {
      // Full refund only (Charge.refunded, or amount_refunded >= amount). A partial refund is ambiguous
      // (goodwill credit while the subscription continues) and does not cut the key (Julien 29/11 20h23).
      const amount = intOf(o.amount) ?? 0;
      const amount_refunded = intOf(o.amount_refunded) ?? 0;
      const inv = o.invoice;
      const invoice = typeof inv === "string" ? inv : idOf(inv);
      const subscription = (inv && typeof inv === "object")
        ? (idOf(inv.subscription) ?? idOf(inv.parent?.subscription_details?.subscription))
        : undefined;
      return {
        id, created, kind: "charge_refunded",
        charge: typeof o.id === "string" ? o.id : undefined,
        customer: idOf(o.customer),
        ...(invoice ? { invoice } : {}),
        ...(idOf(o.payment_intent) ? { payment_intent: idOf(o.payment_intent) } : {}),
        ...(subscription ? { subscription } : {}),
        amount, amount_refunded,
        fully_refunded: o.refunded === true || (amount > 0 && amount_refunded >= amount),
      };
    }
    default:
      return { id, created, kind: "ignored", type: String(evt.type ?? "") };
  }
}

/** Price ids of a subscription object's items (`items.data[].price.id`). */
function itemPriceIds(o: Obj): string[] | undefined {
  const data = Array.isArray(o?.items?.data) ? o.items.data : [];
  const ids = data.map((it: Obj) => (typeof it?.price === "string" ? it.price : it?.price?.id)).filter((x: unknown): x is string => typeof x === "string" && x.length > 0);
  return ids.length ? ids : undefined;
}

export type WebhookLog = (line: Record<string, unknown>) => void;

/**
 * Fetches the line items of a Checkout Session (e.g. GET /v1/checkout/sessions/:id/line_items). Mockable: the hosted
 * server does not wire one (it has no Stripe secret key by design); without it a trial checkout with no price id waits
 * for customer.subscription.* (503, Stripe retries).
 */
export type LineItemsFetcher = (sessionId: string) => Promise<Obj[] | null | undefined>;

/**
 * Stripe-side actions, behind a mockable interface. NOT wired on the hosted server (no Stripe key there, by design).
 * What each would do with a (restricted) key:
 * - stopFutureCharges: POST /v1/subscriptions/:id {pause_collection[behavior]=void} or cancel_at_period_end=true.
 * - refundAndCancel: POST /v1/refunds {payment_intent} + DELETE /v1/subscriptions/:id.
 * - endTrialWithoutCharge: POST /v1/subscriptions/:id {cancel_at_period_end=true} BEFORE trial_end → no invoice at all.
 * - switchToEssentielWithConsent: POST /v1/subscriptions/:id {items[0][id], items[0][price]=<Essentiel>, proration_behavior=none}
 *   ONLY after the customer's recorded explicit consent.
 * - setLaunchPaymentLinkActive: POST /v1/payment_links/:id {active=false|true}.
 * V1 (Julien 24/11): only the Payment Link toggles could ever be automated; money and plan changes stay human.
 */
export type StripeBillingActions = {
  stopFutureCharges(a: OperatorAction): Promise<void>;
  refundAndCancel(a: OperatorAction): Promise<void>;
  endTrialWithoutCharge(a: OperatorAction): Promise<void>;
  switchToEssentielWithConsent(a: OperatorAction): Promise<void>;
  setLaunchPaymentLinkActive(a: OperatorAction, active: boolean): Promise<void>;
};
/** @deprecated name kept for 825c956 callers. */
export type BillingActions = StripeBillingActions;
/** Kinds that need no human choice nor customer consent; everything else is never executed by the server. */
/** Recette phase 3 (écart 4): empty — the launch Payment Link toggles are no longer queued (sales go through server sessions). */
export const AUTOMATABLE_ACTION_KINDS: readonly OperatorAction["kind"][] = Object.freeze([]);
/** Arbitrage (e): prevent a charge (no money moves). Executed through StripeServerApi when wired; else human + alert. */
export const PREVENTIVE_ACTION_KINDS: readonly OperatorAction["kind"][] = Object.freeze(["void_trial_invoice", "stop_trial_charges", "cancel_trial_subscription"]);

/**
 * Arbitrage (d): a Stripe price seen on a subscription must keep the terms of the table (amount, currency, monthly).
 * Only prices present in the table are checked (unknown prices are refused elsewhere, at checkout).
 */
export function subscriptionPriceTerms(o: Obj, table: PriceTable): { ok: true } | { ok: false; price_id: string; field: "amount" | "currency" | "interval" } {
  const items = Array.isArray(o?.items?.data) ? o.items.data : [];
  for (const it of items) {
    const p = it?.price;
    if (!p || typeof p !== "object" || typeof p.id !== "string") continue;
    const e = table.entries.find((x) => x.price_id === p.id);
    if (!e) continue;
    if (typeof p.unit_amount === "number" && p.unit_amount !== e.amount) return { ok: false, price_id: p.id, field: "amount" };
    if (typeof p.currency === "string" && p.currency.toLowerCase() !== e.currency.toLowerCase()) return { ok: false, price_id: p.id, field: "currency" };
    const interval = p.recurring?.interval;
    if (typeof interval === "string" && interval !== (e.interval ?? PRICE_INTERVAL_DEFAULT)) return { ok: false, price_id: p.id, field: "interval" };
  }
  return { ok: true };
}

/**
 * Recette phase 3 (écart 9): does a Stripe object carry an XVcache marker? Metadata xvcache_origin, an XVcache plan_id or a
 * price_id (session, subscription, or the subscription details of an invoice), or a client_reference_id "xvr_…".
 * Objects with none of them AND unknown to the store were created outside XVcache on the same account: ignored + logged.
 */
export function hasXvcacheMarker(evt: Obj): boolean {
  const o: Obj = evt?.data?.object ?? {};
  const mds: Obj[] = [o.metadata, o.subscription_details?.metadata, o.parent?.subscription_details?.metadata, o.subscription_data?.metadata]
    .filter((m) => m && typeof m === "object");
  for (const md of mds) {
    if (typeof md.xvcache_origin === "string" && md.xvcache_origin) return true;
    if (typeof md.plan_id === "string" && (isPaidPlanId(md.plan_id) || md.plan_id === LAUNCH_PLAN_ID)) return true;
    if (typeof md.price_id === "string" && md.price_id.startsWith("price_")) return true;
  }
  return typeof o.client_reference_id === "string" && o.client_reference_id.startsWith("xvr_");
}
const FOREIGN_CHECKED_KINDS: readonly BillingEvent["kind"][] = Object.freeze(["checkout_completed", "checkout_terminal", "subscription_status", "trial_will_end", "invoice_created", "invoice_paid", "invoice_failed"]);

/** HTTP handler for POST /stripe/webhook. Never logs secrets nor personal data (ids and types only). */
export type StripeWebhookOptions = {
  store: SubscriptionStore;
  secret: string | undefined;
  log?: WebhookLog;
  now?: () => number;
  onKeyDelivery?: (d: PendingKeyDelivery) => void;
  /** Already-loaded table, or a load result. If omitted, loaded from the env on each process start via the caller. */
  priceTable?: PriceTable | PriceTableLoad;
  stripePriceTablePath?: string;
  fetchLineItems?: LineItemsFetcher;
  billingActions?: StripeBillingActions;
  /** Default BILLING_ACTIONS_AUTOMATIC (false): actions are only queued + alerted. */
  billingActionsAutomatic?: boolean;
  /** Operator alert (no personal data). Default: stderr. */
  onOperatorAlert?: (message: string) => void;
  /**
   * Arbitrage (c)/(e): restricted-key executor (mocked in tests, NOT wired in V1). When present, the actions that PREVENT a
   * charge on a trial run at once (PREVENTIVE_ACTION_KINDS); refunds never.
   */
  stripeServerApi?: StripeServerApi;
};

export function resolveWebhookPriceTable(o: { priceTable?: PriceTable | PriceTableLoad; stripePriceTablePath?: string }): PriceTableLoad {
  if (o.priceTable && "ok" in (o.priceTable as PriceTableLoad) && typeof (o.priceTable as PriceTableLoad).ok === "boolean") return o.priceTable as PriceTableLoad;
  if (o.priceTable && typeof o.priceTable === "object" && "livemode" in o.priceTable && "entries" in o.priceTable) {
    return { ok: true, table: o.priceTable as PriceTable, source: "option" };
  }
  return loadStripePriceTableFromEnv(o.stripePriceTablePath);
}

export async function handleStripeWebhook(req: http.IncomingMessage, res: http.ServerResponse, o: StripeWebhookOptions): Promise<void> {
  const log = o.log ?? ((l) => process.stderr.write(`xvcache-billing ${JSON.stringify(l)}\n`));
  const reply = (code: number, body: Record<string, unknown>) => { res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(body)); };
  if (req.method !== "POST") { res.writeHead(405, { Allow: "POST" }).end(); return; }
  if (!o.secret) { reply(503, { ok: false, error: "webhook not configured" }); return; }
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > 512 * 1024) { reply(413, { ok: false, error: "body too large" }); return; }
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks);
  const sig = verifyStripeSignature(raw, req.headers["stripe-signature"] as string | undefined, o.secret, Math.floor((o.now?.() ?? Date.now()) / 1000));
  if (!sig.ok) { log({ ok: false, error: "bad_signature", reason: sig.reason }); reply(400, { ok: false, error: "invalid signature" }); return; }
  let evt: Obj;
  try { evt = JSON.parse(raw.toString("utf8")); } catch { reply(400, { ok: false, error: "invalid json" }); return; }
  if (typeof evt.id !== "string" || typeof evt.type !== "string") { reply(400, { ok: false, error: "not an event" }); return; }
  const norm = normalizeStripeEvent(evt);
  // Oracle phase 3 (point 2): remember, per Stripe object, that a SIGNED event carried the XVcache mark.
  if (norm.kind !== "ignored" && hasXvcacheMarker(evt)) norm.xvcache_mark = true;
  // Recette fix 5: livemode must match the price table for EVERY event type (checkout, subscriptions, invoices,
  // disputes…), so a test event can never cancel / activate / pay a live subscription and vice versa. Limitation: without
  // a valid table, non-checkout events are processed as before (paid checkouts are refused anyway).
  const entryTable = resolveWebhookPriceTable(o);
  if (entryTable.ok && (evt.livemode === true) !== entryTable.table.livemode) {
    log({ ok: false, event: evt.id, type: evt.type, livemode: evt.livemode === true, price_check: "rejected", reason: "livemode_mismatch", expected_livemode: entryTable.table.livemode });
    reply(200, { ok: false, received: evt.id, rejected: true, reason: "livemode_mismatch" });
    return;
  }
  // Recette phase 3 (écart 9): objects created outside XVcache on the same Stripe account are ignored (and logged).
  if (FOREIGN_CHECKED_KINDS.includes(norm.kind) && !hasXvcacheMarker(evt)) {
    const n = norm as { ref?: string | null; session?: string; subscription?: string };
    const known = typeof o.store.knowsBillingObject === "function"
      ? await o.store.knowsBillingObject({ ref: n.ref, session: n.session, subscription: n.subscription }) : true;
    if (!known) {
      log({ ok: true, event: evt.id, type: evt.type, livemode: evt.livemode === true, ignored: "not_xvcache", ...(n.subscription ? { subscription: n.subscription } : {}) });
      reply(200, { ok: true, received: evt.id, ignored: "not_xvcache" });
      return;
    }
  }
  /**
   * Recette phase 3 (9d): money collected on something the price check refuses is NEVER left alone: one URGENT human
   * refund_and_cancel (recorded once per event, reused per subscription), alerted; never an automatic refund.
   */
  const rejectMoney = async (reason: string, subscription: string | undefined, extra: Record<string, unknown> = {}): Promise<boolean> => {
    const n = norm as { session?: string; ref?: string | null; customer?: string; amount_total?: number; currency?: string };
    log({ ok: false, event: evt.id, type: evt.type, livemode: evt.livemode === true, price_check: "rejected", reason, money_rejected: true, ...extra });
    let rr: BillingResult;
    try {
      rr = await o.store.applyBillingEvent({ id: evt.id, created: norm.created, kind: "payment_rejected", reason, ...(norm.xvcache_mark ? { xvcache_mark: true } : {}), ...(n.session ? { session: n.session } : {}), ref: n.ref ?? null, ...(subscription ? { subscription } : {}), ...(n.customer ? { customer: n.customer } : {}), ...(typeof n.amount_total === "number" ? { amount: n.amount_total } : {}), ...(n.currency ? { currency: n.currency } : {}) });
    } catch (e) {
      log({ ok: false, event: evt.id, type: evt.type, error: e instanceof Error ? e.message : String(e) });
      reply(500, { ok: false, error: "store error" });
      return false;
    }
    for (const a of rr.operator_action ? [rr.operator_action] : []) await operatorAction(a, evt, o, log);
    log({ ok: false, event: evt.id, type: evt.type, money_rejected_action: rr.operator_action?.id ?? null, applied: rr.applied });
    reply(200, { ok: false, received: evt.id, rejected: true, reason, ...(rr.duplicate ? { duplicate: true } : {}), ...(rr.operator_action ? { operator_action: rr.operator_action.kind } : {}) });
    return true;
  };
  // Paid checkouts must match the configured price table before any key or subscription is created.
  // HTTP 200 + rejected (not 4xx): the event is understood and will never be honoured, so Stripe
  // must not retry it for days; a later retry must also not suddenly mint a key if the table changes.
  // Signature errors stay 400; store failures stay 500 (transient, Stripe may retry).
  if (norm.kind === "checkout_completed" && norm.paid) {
    const table = resolveWebhookPriceTable(o);
    const pairingPlan = typeof o.store.pairingPlanForCheckoutRef === "function" ? await o.store.pairingPlanForCheckoutRef(norm.ref) : undefined;
    const subscriptionPriceIds = norm.subscription && typeof o.store.subscriptionPriceIds === "function" ? await o.store.subscriptionPriceIds(norm.subscription) : undefined;
    let check = checkPaidCheckout(evt, table, { pairingPlan, subscriptionPriceIds });
    if (!check.ok && check.reason === "price_pending" && o.fetchLineItems) {
      let lines: Obj[] | null | undefined;
      try { lines = await o.fetchLineItems(norm.session); } catch (e) {
        log({ ok: false, event: evt.id, type: evt.type, error: "line_items_fetch_failed", detail: (e instanceof Error ? e.message : String(e)).slice(0, 120) });
      }
      if (lines?.length) {
        const withLines = { ...evt, data: { ...evt.data, object: { ...evt.data.object, line_items: { object: "list", data: lines } } } };
        check = checkPaidCheckout(withLines, table, { pairingPlan, subscriptionPriceIds });
      }
    }
    if (!check.ok && check.reason === "price_pending") {
      // Not stored as processed: Stripe retries; customer.subscription.created (with the price) normally arrives meanwhile.
      log({ ok: false, event: evt.id, type: evt.type, livemode: evt.livemode === true, ...priceCheckLogFields(check), retry: "stripe" });
      reply(503, { ok: false, received: evt.id, reason: "price_pending" });
      return;
    }
    if (!check.ok) {
      if (norm.first_payment) { await rejectMoney(check.reason, norm.subscription, priceCheckLogFields(check)); return; }
      log({ ok: false, event: evt.id, type: evt.type, livemode: evt.livemode === true, ...priceCheckLogFields(check) });
      reply(200, { ok: false, received: evt.id, rejected: true, reason: check.reason });
      return;
    }
    // V1: Cabinet (59 €) is planned but not sold. A paid Cabinet checkout is refused like a non-conforming price.
    if (!isV1SaleablePlan(check.plan_id)) {
      if (norm.first_payment) { await rejectMoney("plan_not_on_sale", norm.subscription, { plan_id: check.plan_id }); return; }
      log({ ok: false, event: evt.id, type: evt.type, livemode: evt.livemode === true, price_check: "rejected", reason: "plan_not_on_sale", plan_id: check.plan_id });
      reply(200, { ok: false, received: evt.id, rejected: true, reason: "plan_not_on_sale" });
      return;
    }
    norm.plan_id = check.plan_id;
    if (check.trial) norm.trial = true;
  }
  if ((norm.kind === "subscription_status" || norm.kind === "trial_will_end") && entryTable.ok) {
    const terms = subscriptionPriceTerms(evt.data?.object ?? {}, entryTable.table);
    if (!terms.ok) {
      log({ ok: false, event: evt.id, type: evt.type, livemode: evt.livemode === true, price_check: "rejected", reason: "price_terms_mismatch", price_id: terms.price_id, field: terms.field });
      try { (o.onOperatorAlert ?? ((m: string) => process.stderr.write(m + "\n")))(`xvcache-billing URGENT price_terms_mismatch: Stripe price ${terms.price_id} (${terms.field}) differs from the price table; event ${evt.id} ignored, check the Stripe price`); } catch { /* never break the webhook */ }
      // Recette phase 3: a subscription that collects money (active / past_due) on such a price → human refund_and_cancel.
      if (norm.kind === "subscription_status" && (norm.status === "active" || norm.status === "past_due")) { await rejectMoney("price_terms_mismatch", norm.subscription, { price_id: terms.price_id, field: terms.field }); return; }
      reply(200, { ok: false, received: evt.id, rejected: true, reason: "price_terms_mismatch" });
      return;
    }
  }
  if (norm.kind === "trial_will_end" && entryTable.ok) {
    const ids = itemPriceIds(evt.data?.object ?? {}) ?? [];
    const e = entryTable.table.entries.find((x) => x.price_id && ids.includes(x.price_id));
    if (e) norm.plan_id = e.plan_id;
  }
  let r: BillingResult;
  try {
    r = await o.store.applyBillingEvent(norm);
  } catch (e) {
    log({ ok: false, event: evt.id, type: evt.type, error: e instanceof Error ? e.message : String(e) });
    reply(500, { ok: false, error: "store error" }); // Stripe retries
    return;
  }
  for (const a of [...(r.operator_action ? [r.operator_action] : []), ...(r.operator_actions ?? [])]) await operatorAction(a, evt, o, log, r.last_chance === true);
  if (r.rejected) {
    // V1: no launch seat left (or non-EUR payment): no key, no subscription; listed for the operator. 200 so Stripe does not retry.
    const terms = r.rejected === "terms_not_accepted" && norm.kind === "checkout_completed"
      ? { status: "no_key_terms_not_accepted", terms_of_service: norm.terms_of_service ?? "absent" } : {};
    log({ ok: false, event: evt.id, type: evt.type, livemode: evt.livemode === true, applied: r.applied, reason: r.rejected, ...terms });
    reply(200, { ok: false, received: evt.id, rejected: true, reason: r.rejected, duplicate: false, ...("status" in terms ? { status: terms.status } : {}) });
    return;
  }
  const accepted = norm.kind === "checkout_completed" && norm.paid && r.applied.startsWith("key_minted")
    ? { price_check: "accepted" as const, plan_id: norm.plan_id }
    : {};
  log({ ok: true, event: evt.id, type: evt.type, livemode: evt.livemode === true, applied: r.applied, ...accepted, ...(r.delivery ? { key_link_email: o.onKeyDelivery ? "queued" : "disabled" } : {}) });
  reply(200, { ok: true, received: evt.id, duplicate: r.duplicate, ...(r.duplicate_payment ? { duplicate_payment: true } : {}) });
  // After answering Stripe: email the one-time link (never the key). Failures are logged, retried by the service.
  if (r.delivery && o.onKeyDelivery) o.onKeyDelivery(r.delivery);
}

/**
 * Money received without a key / seat (recette fixes 2, 3, 4): alert the operator (ids only) and, only if automatic
 * actions are explicitly enabled AND an executor is wired, run it before answering Stripe (a failure stays "failed" in
 * the queue; Stripe still gets 200 since the event itself is recorded).
 */
async function operatorAction(a: OperatorAction, evt: Obj, o: StripeWebhookOptions, log: WebhookLog, lastChance = false): Promise<void> {
  const preventive = PREVENTIVE_ACTIONS_AUTOMATIC && !!o.stripeServerApi && PREVENTIVE_ACTION_KINDS.includes(a.kind) && !!a.subscription;
  const auto = preventive || ((o.billingActionsAutomatic ?? BILLING_ACTIONS_AUTOMATIC) && !!o.billingActions && AUTOMATABLE_ACTION_KINDS.includes(a.kind));
  const msg = `xvcache-billing ${a.priority.toUpperCase()} operator action ${a.kind} (${a.reason}) for subscription ${a.subscription ?? "-"} customer ${a.customer ?? "-"} event ${evt.id} (${evt.type})`
    + `${lastChance ? " LAST CHANCE: draft invoice created, automatic charge in about 1 h" : ""}; owner ${a.owner}; due before ${a.due_before}`
    + `${a.options ? `; options ${a.options.join(" | ")}` : ""}${a.default_without_consent ? `; without explicit consent: ${a.default_without_consent}` : ""}`
    + `: ${auto ? "executing" : "to do by hand (xvcache-remote --billing-actions)"}`;
  log({ ok: false, operator_alert: true, event: evt.id, type: evt.type, action: a.id, kind: a.kind, reason: a.reason, priority: a.priority, due_before: a.due_before, subscription: a.subscription, status: a.status, automatic: auto, ...(lastChance ? { last_chance: true } : {}) });
  try { (o.onOperatorAlert ?? ((m: string) => process.stderr.write(m + "\n")))(msg); } catch { /* alerting must not break the webhook */ }
  if (!auto || a.status !== "pending" || a.needs_human) return;
  if (preventive) { await runPreventive(a, { store: o.store, stripeServerApi: o.stripeServerApi!, log, onOperatorAlert: o.onOperatorAlert }); return; }
  try {
    await guardStripeBillingActions(o.billingActions!, o.store).setLaunchPaymentLinkActive(a, a.kind === "reactivate_launch_payment_link");
    await o.store.markOperatorAction(a.id, { ok: true });
    a.status = "executed";
  } catch (e) {
    await o.store.markOperatorAction(a.id, { ok: false, error: e instanceof Error ? e.message : String(e) }).catch(() => {});
    log({ ok: false, operator_action_failed: true, action: a.id, kind: a.kind, subscription: a.subscription });
  }
}

/**
 * Julien 16h23: actions born outside a webhook (trial creation through the API): same alert and same execution path as the
 * webhook ones (preventive kinds run at once through the guarded executor; everything else stays for a human).
 */
export async function announceOperatorActions(actions: readonly OperatorAction[], d: { store: SubscriptionStore; stripeServerApi?: StripeServerApi; log?: WebhookLog; onOperatorAlert?: (m: string) => void }, origin: string): Promise<void> {
  const log = d.log ?? ((l) => process.stderr.write(`xvcache-billing ${JSON.stringify(l)}\n`));
  for (const a of actions) {
    await operatorAction(a, { id: origin, type: "server" }, { store: d.store, secret: undefined, onOperatorAlert: d.onOperatorAlert, stripeServerApi: d.stripeServerApi }, log);
  }
}

type PreventiveDeps = { store: SubscriptionStore; stripeServerApi: StripeServerApi; log?: WebhookLog; onOperatorAlert?: (m: string) => void };
/** In-flight preventive actions, per store (one process may host several servers in tests). */
const preventiveInFlightByStore = new WeakMap<SubscriptionStore, Set<string>>();
const inFlightOf = (store: SubscriptionStore): Set<string> => {
  let s = preventiveInFlightByStore.get(store);
  if (!s) { s = new Set(); preventiveInFlightByStore.set(store, s); }
  return s;
};

/**
 * Oracle phase 3 (point 2): the ONE place every Stripe mutation of the server goes through. Nothing is sent for an object
 * whose XVcache mark was never seen on a signed webhook event (a subscription created outside XVcache, even on a dedicated
 * account): XvcacheMarkError, never retried, the action is handed to a human. Creating a Checkout Session is not a mutation
 * of an existing object (the session carries the mark itself).
 */
export function guardStripeServerApi(api: StripeServerApi, store: SubscriptionStore): StripeServerApi {
  const need = async (sub: string) => { if (!(await store.xvcacheMarked(sub))) throw new XvcacheMarkError(sub); };
  return {
    createCheckoutSession: (p) => api.createCheckoutSession(p),
    // Creation (not a mutation of an existing object): the request itself carries the XVcache mark (metadata).
    createTrialSubscription: (p) => api.createTrialSubscription(p),
    async stopTrialInvoice(invoice: string, subscription: string, fromStep?: number, onStepDone?: StepDone) {
      await need(subscription);
      return api.stopTrialInvoice(invoice, subscription, fromStep, onStepDone);
    },
    async stopTrialCharges(subscription: string) { await need(subscription); return api.stopTrialCharges(subscription); },
    async cancelTrialSubscription(subscription: string) { await need(subscription); return api.cancelTrialSubscription(subscription); },
  };
}
/** Same guard for the human-decided actions (StripeBillingActions): the action's subscription must carry a verified mark. */
export function guardStripeBillingActions(actions: StripeBillingActions, store: SubscriptionStore): StripeBillingActions {
  const need = async (a: OperatorAction) => { if (!a.subscription || !(await store.xvcacheMarked(a.subscription))) throw new XvcacheMarkError(a.subscription ?? "payment link"); };
  return {
    async stopFutureCharges(a) { await need(a); return actions.stopFutureCharges(a); },
    async refundAndCancel(a) { await need(a); return actions.refundAndCancel(a); },
    async endTrialWithoutCharge(a) { await need(a); return actions.endTrialWithoutCharge(a); },
    async switchToEssentielWithConsent(a) { await need(a); return actions.switchToEssentielWithConsent(a); },
    async setLaunchPaymentLinkActive(a, active) { await need(a); return actions.setLaunchPaymentLinkActive(a, active); },
  };
}

/**
 * Recette phase 3 (écart 2): one attempt of a preventive action. 429 / 5xx / network → stays pending with a growing,
 * bounded retry delay (the chain resumes at the failing step); retries exhausted or a non-transient error → URGENT human.
 * Oracle phase 3 (point 3): every finished step is written to the store at once (steps_done), so a restart resumes there.
 */
async function runPreventive(a: OperatorAction, d: PreventiveDeps): Promise<void> {
  const inFlight = inFlightOf(d.store);
  if (inFlight.has(a.id)) return;
  inFlight.add(a.id);
  const log = d.log ?? ((l) => process.stderr.write(`xvcache-billing ${JSON.stringify(l)}\n`));
  const api = guardStripeServerApi(d.stripeServerApi, d.store);
  try {
    try {
      if (a.kind === "void_trial_invoice") {
        if (!a.invoice) throw new StripeApiError("no invoice id on the action", 400, 0);
        await api.stopTrialInvoice(a.invoice, a.subscription!, a.steps_done ?? 0, (n) => d.store.recordPreventiveStep(a.id, n));
      } else if (a.kind === "stop_trial_charges") await api.stopTrialCharges(a.subscription!);
      else await api.cancelTrialSubscription(a.subscription!);
      await d.store.recordPreventiveAttempt(a.id, { ok: true });
      a.status = "executed";
      log({ ok: true, operator_action_executed: true, action: a.id, kind: a.kind, subscription: a.subscription, attempt: (a.attempts ?? 0) + 1 });
    } catch (e) {
      // Post-recette f20104a (point 2): Stripe says the subscription is ALREADY canceled (card events delivered after the end of
      // the trial) → nothing left to do: closed as already resolved, no alert — unless money was taken on it (then a human).
      if (a.kind !== "void_trial_invoice" && stripeSaysAlreadyCanceled(e)) {
        const closed = await d.store.closePreventiveAlreadyCanceled(a.id);
        if (closed) {
          Object.assign(a, closed);
          log({ ok: true, operator_action_already_resolved: true, action: a.id, kind: a.kind, subscription: a.subscription, http_status: 400, stripe_code: "invalid_canceled_subscription_fields" });
          return;
        }
      }
      const transient = isTransientStripeError(e);
      const status = e instanceof StripeApiError ? e.status : undefined;
      const unmarked = e instanceof XvcacheMarkError;
      // Julien 17h27: missing permission of the restricted key → never retried; ONE deduplicated fix_stripe_permission action.
      const denied = e instanceof StripePermissionError ? e : undefined;
      if (denied) await d.store.recordStripePermissionDenied({ method: denied.method, path: denied.path, ...(a.subscription ? { subscription: a.subscription } : {}) }).catch(() => undefined);
      const step = e instanceof StripeApiError && !unmarked ? e.step : undefined;
      const u = await d.store.recordPreventiveAttempt(a.id, { ok: false, transient, error: unmarked ? "xvcache_mark_not_verified" : `${status ?? "network"}: ${e instanceof Error ? e.message : String(e)}`, ...(step !== undefined ? { step } : {}) });
      if (u) Object.assign(a, u);
      log({ ok: false, operator_action_retry: !u?.needs_human, action: a.id, kind: a.kind, subscription: a.subscription, http_status: status ?? null, step: step ?? null, attempts: u?.attempts, next_attempt_at: u?.next_attempt_at ?? null, needs_human: u?.needs_human === true, ...(unmarked ? { xvcache_mark: "not_verified" } : {}) });
      if (u?.needs_human) {
        const why = denied ? `Stripe refused it for lack of permission (STRIPE_PERMISSION_DENIED on ${denied.method} ${denied.path}): the restricted key does not cover this call, not retried`
          : unmarked ? "XVcache mark not verified on this Stripe object: the server made NO Stripe call (created outside XVcache, or data from an older version); check it in the Stripe Dashboard"
          : transient ? `retries exhausted after ${u.attempts} attempts (last: HTTP ${status ?? "network"})` : `Stripe refused it (HTTP ${status ?? "?"}, not retried)`;
        try { (d.onOperatorAlert ?? ((m: string) => process.stderr.write(m + "\n")))(`[XVcache] URGENT operator action ${a.kind} subscription=${a.subscription}${a.invoice ? ` invoice=${a.invoice}` : ""}: ${why}; a human must do it now in the Stripe Dashboard (xvcache-remote --billing-actions)`); } catch { /* never break */ }
      }
    }
  } finally {
    inFlight.delete(a.id);
  }
}

/**
 * Julien 16h08 — guard: every trial still WITHOUT a cancellation at its end confirmed by Stripe (after TRIAL_CANCEL_CONFIRM_MS)
 * → one urgent human action + an alert (ids only). Runs at startup and with the periodic preventive timer.
 */
export async function trialCancelGuard(d: { store: SubscriptionStore; onOperatorAlert?: (m: string) => void }): Promise<number> {
  const added = await d.store.trialCancelGuardSweep();
  for (const a of added) {
    try {
      (d.onOperatorAlert ?? ((m: string) => process.stderr.write(m + "\n")))(`[XVcache] URGENT operator action ${a.id} trial_guard_violation (trial_cancel_not_scheduled) subscription=${a.subscription}: this trial has no scheduled cancellation confirmed by Stripe — Stripe would invoice it at the end of the trial if a card is on file. A human must set "cancel at period end" on it in the Stripe Dashboard now (xvcache-remote --billing-actions); due_before=${a.due_before}`);
    } catch { /* never break */ }
  }
  return added.length;
}

/** Runs the preventive actions whose retry time has come. Returns the number of attempts made. Idempotent. */
export async function retryPreventiveActions(d: PreventiveDeps & { startup?: boolean }): Promise<number> {
  const due = await d.store.duePreventiveActions(PREVENTIVE_ACTION_KINDS, { startup: d.startup });
  const inFlight = inFlightOf(d.store);
  let n = 0;
  for (const a of due) {
    if (!a.subscription || inFlight.has(a.id)) continue;
    await runPreventive(a, d);
    n++;
  }
  return n;
}

/** Billing through a Stripe Payment Link (no API key needed on the server). */
export function paymentLinkBilling(url: string | undefined, now: () => Date = () => new Date()): Billing | undefined {
  if (!url) return undefined;
  let base: URL;
  try { base = new URL(url); } catch { return undefined; }
  if (base.protocol !== "https:" || base.hostname !== "buy.stripe.com") return undefined;
  return {
    live: true,
    async createCheckout(req: CheckoutRequest): Promise<CheckoutResult> {
      if (!req.pairing_code) throw new Error("no pairing code");
      const u = new URL(base.toString());
      u.searchParams.set("client_reference_id", checkoutRef(req.pairing_code));
      if (req.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(req.email)) u.searchParams.set("prefilled_email", req.email);
      return { checkout_url: u.toString(), expires_at: new Date(now().getTime() + PAIRING_TTL_MS).toISOString(), pairing_code: req.pairing_code };
    },
  };
}

/** True for a Stripe TEST payment link (buy.stripe.com/test_…). */
export function isTestPaymentLink(url: string | undefined): boolean {
  return !!url && /^https:\/\/buy\.stripe\.com\/test_/.test(url);
}

/**
 * Oracle phase 3 (points 1 and 3): reconciliation when the server starts.
 * 1. Every open action a human must see (urgent, handed to a human, or a refund) is announced again from the store file
 *    (an alert is not durable, the file is), with "OVERDUE" when its deadline passed while the server was down.
 * 2. With the executor wired: every pending preventive action is (re)tried now — never attempted, interrupted in the middle
 *    of a chain (resumes at steps_done), or waiting for a retry.
 * Late Stripe events (redelivered for up to 3 days) then go through the normal, idempotent webhook path.
 */
export async function reconcileBillingOnStartup(d: { store: SubscriptionStore; stripeServerApi?: StripeServerApi; log?: WebhookLog; onOperatorAlert?: (m: string) => void; now?: () => number }): Promise<{ open_actions: number; overdue: number; retried: number; unscheduled_trials: number }> {
  const alert = d.onOperatorAlert ?? ((m: string) => process.stderr.write(m + "\n"));
  const now = d.now?.() ?? d.store.clock().getTime();
  const open = await d.store.openActionsToAnnounce();
  let overdue = 0;
  for (const a of open) {
    const late = Date.parse(a.due_before) <= now;
    if (late) overdue++;
    try {
      alert(`[XVcache] startup: open operator action ${a.id} ${a.kind} (${a.reason}${a.rejected_reason ? `: ${a.rejected_reason}` : ""}) subscription=${a.subscription ?? "-"}${a.invoice ? ` invoice=${a.invoice}` : ""} priority=${a.priority}${a.needs_human ? " needs_human" : ""} due_before=${a.due_before}${late ? " OVERDUE (deadline passed while the server was down: check Stripe now, a charge may have happened)" : ""} — still to do (xvcache-remote --billing-actions)`);
    } catch { /* never break the start */ }
  }
  const retried = d.stripeServerApi ? await retryPreventiveActions({ store: d.store, stripeServerApi: d.stripeServerApi, log: d.log, onOperatorAlert: d.onOperatorAlert, startup: true }) : 0;
  const unscheduled = await trialCancelGuard({ store: d.store, onOperatorAlert: d.onOperatorAlert });
  return { open_actions: open.length, overdue, retried, unscheduled_trials: unscheduled };
}
