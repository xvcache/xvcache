/**
 * Fixes after the Stripe SANDBOX recette of 24/11/2026 (porte 2, phase 2), written test-first with the REAL webhook
 * payloads captured by `stripe listen` (test/fixtures/stripe-sandbox-2026-11-24/events.json, masked, livemode=false).
 * No Stripe call of any kind: events are replayed locally and signed with a fake secret; the line-items fetcher is a mock.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HostedWitness } from "./witness.js";
import { SubscriptionStore, checkoutRef, type PendingKeyDelivery } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { signStripePayload, paymentLinkBilling, STRIPE_WEBHOOK_PATH, type LineItemsFetcher, type BillingActions } from "./stripe-webhook.js";
import type { PriceTable } from "./stripe-price-table.js";
import { FULL_SEATS_POLICY, DUPLICATE_PAYMENT_POLICY, TRIAL_CONVERSION_FULL_POLICY, BILLING_ACTIONS_AUTOMATIC } from "./v1-rules.js";
// Note (24/11 12h12, Julien): the key now only leaves the server through the one-time email link → tests read it there.
import { runOperatorCommand } from "./operator-keys.js";

/**
 * Legacy harness (before the Oracle arbitrages, Julien 24/11 14h02): these tests check webhook / seat / key logic with a
 * Payment Link standing in for a server Checkout Session. Production refuses launch and trials without server sessions
 * (v1-arbitrages-oracle.test.ts); here the store runs with checkoutOrigin "legacy_any".
 */
const legacyLinkBilling = (link: string) => ({ ...paymentLinkBilling(link)!, serverSessions: true });

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = JSON.parse(readFileSync(path.join(ROOT, "test", "fixtures", "stripe-sandbox-2026-11-24", "events.json"), "utf8")).events as Record<string, any>;
// Oracle phase 3 (point 8): the local provenance tag is not part of what Stripe sends.
for (const e of Object.values(FIX)) delete e._provenance;
const SECRET = "whsec_local_fake_not_a_secret";
const LINK = "https://buy.stripe.com/test_localfake";

/** Sandbox price ids observed in the recette (test-mode ids, not secrets). */
const PRICE_ESS = "price_1UfGnFCz8d2UHOH9Z8NL4LxY";
const PRICE_LAUNCH = "price_1UfGnHCz8d2UHOH9ZH4Lo7Kz";
const TABLE: PriceTable = { livemode: false, entries: [
  { plan_id: "essentiel", price_id: PRICE_ESS, lookup_key: "recette-2026-11-24-essentiel-29", amount: 2900, currency: "eur" },
  { plan_id: "launch", price_id: PRICE_LAUNCH, lookup_key: "recette-2026-11-24-lancement-19", amount: 1900, currency: "eur" },
] };

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-v1-recette-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

let seq = 0;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
/**
 * A real event, with a fresh id (so the same fixture can be used as another event) and optional patches.
 * Trial subscriptions get the RECOMMENDED Stripe setting missing_payment_method = "cancel" (recette BH3: the sandbox links
 * still had "create_invoice", which the server now refuses); rawReal() keeps the observed value.
 */
function real(name: string, patch: (e: any) => void = () => {}, keepId = false): any {
  return rawReal(name, (e) => {
    const o = e.data.object;
    if (o.object === "subscription" && o.trial_settings?.end_behavior) o.trial_settings.end_behavior.missing_payment_method = "cancel";
    patch(e);
  }, keepId);
}
function rawReal(name: string, patch: (e: any) => void = () => {}, keepId = false): any {
  const e = clone(FIX[name]);
  assert.ok(e, `fixture ${name}`);
  if (!keepId) e.id = `${e.id}_t${++seq}`;
  e.created = Math.floor(Date.now() / 1000);
  if (e.type === "checkout.session.completed" && e.data?.object && e.data.object.consent == null) { e.data.object.consent = { promotions: null, terms_of_service: "accepted" }; e.data.object.consent_collection = { payment_method_reuse_agreement: null, promotions: "none", terms_of_service: "required" }; } // lot CGV 29/11 : les sessions exigent l'acceptation des CGV (consent_collection) ; un test peut la retirer via patch
  patch(e);
  return e;
}
/** Real trial checkout WITHOUT card (payment_method_collection "if_required", the V1 trial shape) re-pointed at a pairing and a subscription. */
function trialCheckout(ref: string, sub: string, patch: (o: any) => void = () => {}, base = "trial_nocard_checkout") {
  return real(base, (e) => { e.data.object.client_reference_id = ref; e.data.object.subscription = sub; e.data.object.id = `cs_test_fixture_${seq}`; patch(e.data.object); });
}
/** Real session shape with card, but paid now at 19 € (non-trial launch link): amount 1900, no line_items, metadata price. */
function paidLaunchCheckout(ref: string, sub: string) {
  return trialCheckout(ref, sub, (o) => { o.amount_subtotal = 1900; o.amount_total = 1900; o.invoice = `in_fixture_${seq}`; }, "trial_card_checkout");
}
const withSub = (name: string, sub: string, patch: (o: any) => void = () => {}) => real(name, (e) => {
  const o = e.data.object;
  if (o.object === "subscription") o.id = sub;
  else if (o.parent?.subscription_details) o.parent.subscription_details.subscription = sub;
  patch(o);
});

async function post(hook: string, e: unknown) {
  const raw = JSON.stringify(e);
  const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": signStripePayload(raw, SECRET) }, body: raw });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> };
}

type SetupOpts = { launchSeatsMax?: number; fetchLineItems?: LineItemsFetcher; billingActions?: BillingActions; billingActionsAutomatic?: boolean };
async function setup(name: string, o: SetupOpts = {}) {
  const dataDir = path.join(tmp, name);
  await fs.mkdir(dataDir, { recursive: true });
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), undefined, { checkoutOrigin: "legacy_any" as const, launchSeatsMax: o.launchSeatsMax, keyDeliveryTtlMs: 24 * 3600e3 });
  const deliveries: PendingKeyDelivery[] = [];
  const keyDelivery = { deliver: (d: PendingKeyDelivery) => { deliveries.push(d); }, setPublicBaseUrl: () => {}, resume: async () => {} } as any;
  const witness = new HostedWitness({ dataDir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const logs: Record<string, any>[] = [];
  const alerts: string[] = [];
  const srv = await startRemoteServer({
    store, witness, dataDir, port: 0, billing: legacyLinkBilling(LINK), stripeWebhookSecret: SECRET, billingTestMode: true,
    billingLog: (l) => logs.push(l), stripePriceTable: TABLE, onOperatorAlert: (m) => alerts.push(m),
    fetchLineItems: o.fetchLineItems, billingActions: o.billingActions, billingActionsAutomatic: o.billingActionsAutomatic, keyDelivery,
  });
  /** Key of the n-th minted subscription, read through its one-time email link (the only delivery channel). */
  const keyOf = async (n = deliveries.length - 1) => { const r = await store.revealDeliveredKey(deliveries[n].token, { acceptTrialTerms: true, organisation: "Test Organisation" }); assert.ok(r.ok, JSON.stringify(r)); return r.api_key; };
  return { store, srv, hook: srv.url.replace(/\/mcp$/, STRIPE_WEBHOOK_PATH), logs, alerts, dataDir, deliveries, keyOf };
}
async function pairing(store: SubscriptionStore, plan_id: string) {
  const { pairing_code } = await store.createPairing({ plan_id, lang: "fr", consent: { quote: "Oui", at: new Date().toISOString() } });
  return { code: pairing_code, ref: checkoutRef(pairing_code) };
}
type ToolOut = { content: { type: string; text?: string }[] };
const body = (r: unknown): Record<string, any> => JSON.parse((r as ToolOut).content.find((c) => c.type === "text")?.text ?? "{}");
async function tool(url: string, name: string, args: Record<string, unknown>, apiKey?: string) {
  const c = new Client({ name: "recette", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} } }));
  try { return body(await c.callTool({ name, arguments: args })); } finally { await c.close(); }
}

test("fixtures: the real trial checkout has amount 0, payment_status paid, no line_items, price only in metadata; no secret in the fixture file", () => {
  const o = FIX.trial_card_checkout.data.object;
  assert.equal(o.amount_total, 0);
  assert.equal(o.payment_status, "paid");
  assert.equal(o.mode, "subscription");
  assert.equal("line_items" in o, false);
  assert.equal(o.metadata.price_id, PRICE_LAUNCH);
  const raw = readFileSync(path.join(ROOT, "test", "fixtures", "stripe-sandbox-2026-11-24", "events.json"), "utf8");
  assert.doesNotMatch(raw, /sk_(test|live)_[A-Za-z0-9]|whsec_[A-Za-z0-9]|rk_(test|live)_|xvc_[A-Za-z0-9]|@example\.com/);
});

test("1) real trial checkouts: without card (+ end_behavior cancel) accepted on the metadata price, key minted as trialing, no seat; real J+14 invoice.paid 19 € then takes the seat; WITH card refused (BH3 guard)", async () => {
  const { store, srv, hook, deliveries } = await setup("trial-real");
  try {
    const p = await pairing(store, "launch");
    const sub = FIX.trial_card_checkout.data.object.subscription as string;
    // Real order observed: invoice.paid 0 €, customer.subscription.created (trialing), checkout.session.completed.
    await post(hook, real("trial_card_invoice_0"));
    await post(hook, real("trial_card_sub_created"));
    const r = await post(hook, trialCheckout(p.ref, sub));
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    const s = await store.getSubscription({ pairing_code: p.code });
    assert.ok(!("code" in s), JSON.stringify(s));
    assert.equal(s.status, "trialing");
    assert.equal(deliveries.length, 1, "key minted, sent by email link only");
    assert.equal((await store.launchSeats()).held, 0, "a trial takes no seat");
    // End of trial (real events): invoice.paid 1900 arrives BEFORE subscription.updated active.
    await post(hook, real("trial_card_invoice_paid_1900"));
    await post(hook, real("trial_card_sub_active"));
    assert.equal((await store.launchSeats()).held, 1);
    // With card (real T1 session, payment_method_collection "always"): refused since recette phase 2 bis (BH3).
    const p2 = await pairing(store, "launch");
    const r2 = await post(hook, rawReal("trial_card_checkout", (e) => { e.data.object.client_reference_id = p2.ref; }));
    assert.equal(r2.json.rejected, true, JSON.stringify(r2.json));
    assert.equal(r2.json.reason, "trial_guard");
    assert.equal(deliveries.length, 1, "no key for the card trial");
  } finally { await srv.close(); }
});

test("1) trial checkout guards: unknown metadata price refused; 100 % discount is not a trial (amount_mismatch); metadata price differing from the subscription item refused", async () => {
  const { store, srv, hook } = await setup("trial-guards");
  try {
    const a = await pairing(store, "launch");
    const r1 = await post(hook, trialCheckout(a.ref, "sub_guard_1", (o) => { o.metadata = { price_id: "price_unknown_x", plan_id: "launch" }; }));
    assert.equal(r1.json.reason, "unknown_price");
    const b = await pairing(store, "launch");
    const r2 = await post(hook, trialCheckout(b.ref, "sub_guard_2", (o) => { o.amount_subtotal = 1900; o.total_details = { amount_discount: 1900, amount_shipping: 0, amount_tax: 0 }; }));
    assert.equal(r2.json.reason, "amount_mismatch");
    const c = await pairing(store, "launch");
    await post(hook, withSub("trial_card_sub_created", "sub_guard_3", (o) => { o.items.data[0].price.id = PRICE_ESS; o.items.data[0].price.lookup_key = null; o.items.data[0].price.unit_amount = 2900; o.items.data[0].price.unit_amount_decimal = "2900"; }));
    const r3 = await post(hook, trialCheckout(c.ref, "sub_guard_3"));
    assert.equal(r3.json.rejected, true, JSON.stringify(r3.json));
    assert.equal(r3.json.reason, "price_mismatch_subscription");
  } finally { await srv.close(); }
});

test("1) trial checkout without metadata: 503 (Stripe retries) until customer.subscription.created gives the price; or a mockable line-items fetcher (no network)", async () => {
  const { store, srv, hook } = await setup("trial-nometa");
  try {
    const p = await pairing(store, "launch");
    const e = trialCheckout(p.ref, "sub_nometa_1", (o) => { o.metadata = {}; });
    const first = await post(hook, e);
    assert.equal(first.status, 503, JSON.stringify(first.json));
    assert.equal(first.json.reason, "price_pending");
    await post(hook, withSub("trial_card_sub_created", "sub_nometa_1"));
    const retry = await post(hook, e); // same event id, as Stripe would retry it
    assert.equal(retry.status, 200);
    assert.equal(retry.json.ok, true, JSON.stringify(retry.json));
  } finally { await srv.close(); }
  let calls = 0;
  const fetcher: LineItemsFetcher = async (sessionId) => {
    calls++;
    assert.match(sessionId, /^cs_test_fixture_/);
    return [{ amount_subtotal: 0, amount_total: 0, currency: "eur", quantity: 1, price: { id: PRICE_LAUNCH, lookup_key: "recette-2026-11-24-lancement-19", unit_amount: 1900, currency: "eur" } }];
  };
  const x = await setup("trial-fetcher", { fetchLineItems: fetcher });
  try {
    const p = await pairing(x.store, "launch");
    const r = await post(x.hook, trialCheckout(p.ref, "sub_fetch_1", (o) => { o.metadata = {}; }));
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    assert.equal(calls, 1);
  } finally { await x.srv.close(); }
});

test("2) paid while the launch seats are full: no key, get_subscription says LAUNCH_SEATS_FULL (not NOT_PAID_YET), URGENT human review queued (FULL_SEATS_POLICY, Julien 24/11), nothing automatic", async () => {
  assert.equal(FULL_SEATS_POLICY, "human_review");
  assert.equal(BILLING_ACTIONS_AUTOMATIC, false);
  const executed: unknown[] = [];
  const push = async (a: unknown) => { executed.push(a); };
  const actions: BillingActions = { stopFutureCharges: push, refundAndCancel: push, endTrialWithoutCharge: push, switchToEssentielWithConsent: push, async setLaunchPaymentLinkActive(a) { executed.push({ link: true, kind: a.kind }); } };
  const { store, srv, hook, alerts, logs } = await setup("full-paid", { launchSeatsMax: 1, billingActions: actions });
  try {
    const w = await pairing(store, "launch");
    assert.equal((await post(hook, paidLaunchCheckout(w.ref, "sub_full_winner"))).json.ok, true);
    const l = await pairing(store, "launch");
    const r = await post(hook, paidLaunchCheckout(l.ref, "sub_full_loser"));
    assert.equal(r.json.reason, "launch_seats_full");
    const s = await store.getSubscription({ pairing_code: l.code });
    assert.ok("code" in s);
    assert.equal(s.code, "LAUNCH_SEATS_FULL");
    assert.match(String(s.message_en), /payment was received/i); // post-recette f20104a: message_localized is in the client language
    assert.match(String(s.message_localized), /paiement a été reçu|payment was received/i);
    assert.match(String(s.next_action), /do not pay again/i);
    assert.doesNotMatch(String(s.next_action), /finish checkout|wait/i);
    const viaTool = await tool(srv.url, "get_subscription", { pairing_code: l.code });
    assert.equal(viaTool.code, "LAUNCH_SEATS_FULL");
    const pending = (await store.operatorActions()).filter((a) => a.subscription);
    assert.equal(pending.length, 1);
    assert.deepEqual({ kind: pending[0].kind, reason: pending[0].reason, subscription: pending[0].subscription, status: pending[0].status }, { kind: "human_review_paid_without_seat", reason: "launch_seats_full", subscription: "sub_full_loser", status: "pending" });
    assert.equal(executed.length, 0, "default: never automatic");
    assert.ok(alerts.some((a) => /launch_seats_full/.test(a) && /sub_full_loser/.test(a)));
    assert.doesNotMatch(JSON.stringify(logs) + alerts.join(""), /@|xvc_/);
  } finally { await srv.close(); }
  // With automatic actions switched on by the caller (tests only): money / plan actions are STILL never executed
  // (human review). Recette phase 3 (écart 4): the launch Payment Link toggle is no longer queued at all.
  const auto = await setup("full-paid-auto", { launchSeatsMax: 1, billingActions: actions, billingActionsAutomatic: true });
  try {
    const w = await pairing(auto.store, "launch");
    await post(auto.hook, paidLaunchCheckout(w.ref, "sub_auto_w"));
    const l = await pairing(auto.store, "launch");
    const e = paidLaunchCheckout(l.ref, "sub_auto_l");
    await post(auto.hook, e);
    await post(auto.hook, e); // replay: no second action
    assert.deepEqual(executed, []);
    const review = (await auto.store.operatorActions()).find((a) => a.subscription === "sub_auto_l")!;
    assert.equal(review.status, "pending");
  } finally { await auto.srv.close(); }
});

test("3) same payment link paid twice: second subscription detected, operator alert, refund/cancel action queued (DUPLICATE_PAYMENT_POLICY); one key, one seat", async () => {
  assert.equal(DUPLICATE_PAYMENT_POLICY, "refund_and_cancel");
  const { store, srv, hook, alerts, dataDir } = await setup("double-pay");
  try {
    const p = await pairing(store, "launch");
    assert.equal((await post(hook, paidLaunchCheckout(p.ref, "sub_first"))).json.ok, true);
    const second = paidLaunchCheckout(p.ref, "sub_second");
    const r = await post(hook, second);
    assert.equal(r.status, 200);
    assert.equal(r.json.duplicate_payment, true, JSON.stringify(r.json));
    await post(hook, second);
    const acts = (await store.operatorActions()).filter((a) => a.subscription);
    assert.equal(acts.length, 1);
    assert.deepEqual({ kind: acts[0].kind, reason: acts[0].reason, subscription: acts[0].subscription }, { kind: "refund_and_cancel", reason: "duplicate_payment", subscription: "sub_second" });
    assert.ok(alerts.some((a) => /duplicate_payment/.test(a) && /sub_second/.test(a)));
    assert.equal((await store.launchSeats()).held, 1);
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, "subscriptions.json"), "utf8"));
    assert.equal(raw.subscriptions.length, 1);
    // Its later invoices never take a seat nor revive anything.
    await post(hook, withSub("h4_invoice_paid_1900", "sub_second"));
    assert.equal((await store.launchSeats()).held, 1);
  } finally { await srv.close(); }
});

test("4) trial → paid with seats full (real H4 events, no J-3 event sent): no seat, conversion flagged, URGENT human review (Julien 24/11), get_subscription tells it", async () => {
  assert.equal(TRIAL_CONVERSION_FULL_POLICY, "offer_essentiel_with_consent_else_end_without_charge");
  const { store, srv, hook, alerts, keyOf } = await setup("trial-full-real", { launchSeatsMax: 1 });
  try {
    const sub = FIX.h4_sub_created.data.object.id as string;
    const p = await pairing(store, "launch");
    await post(hook, real("h4_invoice_0"));
    await post(hook, real("h4_sub_created")); // (with the recommended end_behavior; H4 = "a payment still went through")
    assert.equal((await post(hook, trialCheckout(p.ref, sub))).json.ok, true);
    const s0 = await store.getSubscription({ pairing_code: p.code });
    assert.ok(!("code" in s0));
    const trialKey = await keyOf(0);
    const w = await pairing(store, "launch");
    await post(hook, paidLaunchCheckout(w.ref, "sub_takes_last_seat"));
    // Real sequence of H4: active, payment failed, past_due, then invoice paid 19 €, active.
    for (const n of ["h4_sub_active", "h4_invoice_failed", "h4_sub_past_due", "h4_invoice_paid_1900", "h4_sub_active_after_payment"]) await post(hook, real(n));
    const seats = await store.launchSeats();
    assert.equal(seats.held, 1, "never more subscribers at the launch price than seats");
    // Arbitrage (g) Q5 (Julien 24/11 14h02): past_due now also queues a follow-up (seat kept until the effective end).
    const all = (await store.operatorActions()).filter((a) => a.subscription);
    assert.ok(all.some((a) => a.kind === "past_due_follow_up" && a.subscription === sub), JSON.stringify(all));
    const acts = all.filter((a) => a.kind !== "past_due_follow_up" && a.reason !== "trial_cancel_not_scheduled");
    assert.equal(acts.length, 1);
    assert.deepEqual({ kind: acts[0].kind, reason: acts[0].reason, subscription: acts[0].subscription }, { kind: "human_review_paid_without_seat", reason: "launch_seats_full_on_conversion", subscription: sub });
    assert.ok(alerts.some((a) => /launch_seats_full_on_conversion/.test(a)));
    const view = await tool(srv.url, "get_subscription", {}, trialKey);
    assert.equal(view.launch_seat, "not_granted_seats_full");
    assert.match(String(view.next_action), /launch price/i);
  } finally { await srv.close(); }
});

test("5) livemode checked at the entry for EVERY event type: a live subscription/invoice event on a test table is refused and changes nothing", async () => {
  const { store, srv, hook, logs } = await setup("livemode");
  try {
    const p = await pairing(store, "launch");
    const sub = "sub_livemode_1";
    assert.equal((await post(hook, paidLaunchCheckout(p.ref, sub))).json.ok, true);
    for (const n of ["l1_sub_deleted", "trial_card_invoice_paid_1900", "h4_invoice_failed", "trial_card_sub_active"]) {
      const e = withSub(n, sub, () => {});
      e.livemode = true;
      e.data.object.livemode = true;
      const r = await post(hook, e);
      assert.equal(r.status, 200, n);
      assert.equal(r.json.rejected, true, `${n}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.reason, "livemode_mismatch", n);
    }
    const s = await store.getSubscription({ pairing_code: p.code });
    assert.ok(!("code" in s) && s.status === "active");
    assert.equal((await store.launchSeats()).held, 1, "a live 'deleted' event must not free a test seat");
    assert.ok(logs.some((l) => l.reason === "livemode_mismatch" && l.type === "customer.subscription.deleted"));
  } finally { await srv.close(); }
});

test("6) get_subscription on a canceled or past_due subscription never invites to timestamp; it says what is still possible", async () => {
  const { store, srv, hook, keyOf } = await setup("canceled-view");
  try {
    const p = await pairing(store, "launch");
    const sub = "sub_canceled_view";
    await post(hook, paidLaunchCheckout(p.ref, sub));
    const s = { api_key: await keyOf() };
    const live = await tool(srv.url, "get_subscription", {}, s.api_key!);
    assert.match(String(live.next_action), /certify_document/);
    await post(hook, withSub("h4_sub_past_due", sub));
    const pd = await tool(srv.url, "get_subscription", {}, s.api_key!);
    assert.equal(pd.status, "past_due");
    assert.doesNotMatch(String(pd.next_action), /Call certify_document/);
    assert.match(String(pd.next_action), /payment/i);
    await post(hook, withSub("l1_sub_deleted", sub));
    const c = await tool(srv.url, "get_subscription", {}, s.api_key!);
    assert.equal(c.status, "canceled");
    assert.doesNotMatch(String(c.next_action), /Call certify_document/);
    assert.match(String(c.next_action), /canceled|ended/i);
    assert.match(String(c.next_action), /get_report_pdf/);
    assert.ok(c.pdf_access_until, "existing-proof PDF window shown");
  } finally { await srv.close(); }
});

test("operator CLI: --billing-actions lists the queued actions (ids only), --mark-billing-action marks one executed", async () => {
  const { store, srv, hook } = await setup("cli-actions", { launchSeatsMax: 1 });
  try {
    const w = await pairing(store, "launch");
    await post(hook, paidLaunchCheckout(w.ref, "sub_cli_w"));
    const l = await pairing(store, "launch");
    await post(hook, paidLaunchCheckout(l.ref, "sub_cli_l"));
    let out = ""; let errOut = "";
    const io = { out: (s: string) => { out += s; }, err: (s: string) => { errOut += s; } };
    assert.equal(await runOperatorCommand(["--billing-actions"], store, io), 0);
    const list = (JSON.parse(out) as { id: string; status: string; subscription?: string }[]).filter((a) => a.subscription);
    assert.equal(list.length, 1);
    assert.equal(list[0].subscription, "sub_cli_l");
    assert.doesNotMatch(out, /@|xvc_/);
    out = "";
    assert.equal(await runOperatorCommand(["--mark-billing-action", list[0].id], store, io), 0);
    assert.equal((await store.operatorActions()).find((a) => a.id === list[0].id)!.status, "executed");
    assert.equal(await runOperatorCommand(["--mark-billing-action", "act_unknown"], store, io), 1);
  } finally { await srv.close(); }
});
