/**
 * V1 rules decided by Julien on 24/11/2026 (local branch feat/v1-places-essai, not published, not deployed).
 * - Prices: Essentiel 29 € HT/month, launch price 19 € HT/month; Cabinet 59 € planned but NOT sold in V1.
 * - 50 launch seats: a seat is taken at the FIRST SUCCESSFUL PAYMENT and released at termination.
 *   Exact release moment (effective end of the paid period) = Oracle proposal, NOT validated by Julien:
 *   isolated in LAUNCH_SEAT_RELEASE_POLICY / launchSeatReleased().
 * - The 14-day trial is part of V1 and never takes a seat.
 * No Stripe call: every event is built locally and signed with a fake secret.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HostedWitness } from "./witness.js";
import { SubscriptionStore, checkoutRef, type BillingEvent } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { signStripePayload, paymentLinkBilling, normalizeStripeEvent, STRIPE_WEBHOOK_PATH } from "./stripe-webhook.js";
import { EXAMPLE_PRICE_TABLE, exampleCheckoutPayment, validateStripePriceTable } from "./stripe-price-table.js";
import { requestUpgradeFlow } from "./plans.js";
import {
  LAUNCH_PLAN_ID, LAUNCH_SEATS_MAX, LAUNCH_SEAT_RELEASE_POLICY, launchSeatReleased, V1_PLAN_PRICES, V1_SALEABLE_PLAN_IDS,
  EXPECTED_CURRENCY, TRIAL_DAYS, TRIAL_PDF_ACCESS_DAYS, TRIAL_CONSUMES_LAUNCH_SEAT, isV1SaleablePlan,
} from "./v1-rules.js";

/**
 * Legacy harness (before the Oracle arbitrages, Julien 24/11 14h02): these tests check webhook / seat / key logic with a
 * Payment Link standing in for a server Checkout Session. Production refuses launch and trials without server sessions
 * (v1-arbitrages-oracle.test.ts); here the store runs with checkoutOrigin "legacy_any".
 */
const legacyLinkBilling = (link: string) => ({ ...paymentLinkBilling(link)!, serverSessions: true });

const SECRET = "whsec_local_fake_not_a_secret";
const LINK = "https://buy.stripe.com/test_localfake";
const DAY = 24 * 3600 * 1000;

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-v1-places-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

let seq = 0;
const nowS = () => Math.floor(Date.now() / 1000);
function evt(type: string, object: Record<string, unknown>, o: { id?: string; created?: number } = {}) {
  return { id: o.id ?? `evt_v1_${++seq}`, object: "event", type, created: o.created ?? nowS(), livemode: false, data: { object } };
}
function checkout(ref: string | null, plan: "essentiel" | "cabinet" | "launch", o: { sub?: string; payment_status?: string; amount_total?: number; currency?: string; email?: string; trial?: boolean } = {}) {
  const pay = exampleCheckoutPayment(plan);
  if (o.trial) {
    // Realistic Stripe trial checkout (seen in the sandbox recette, 24/11/2026): payment_status "paid", amount 0,
    // mode subscription, NO line_items in the webhook; the price is only in the session metadata.
    const { line_items: _drop, ...rest } = pay as Record<string, unknown>;
    return {
      id: `cs_v1_${++seq}`, client_reference_id: ref, customer: `cus_v1_${seq}`, subscription: o.sub ?? `sub_v1_${seq}`,
      mode: "subscription", payment_status: "paid", ...rest, amount_subtotal: 0, amount_total: 0,
      total_details: { amount_discount: 0, amount_shipping: 0, amount_tax: 0 },
    };
  }
  return {
    id: `cs_v1_${++seq}`, client_reference_id: ref, customer: `cus_v1_${seq}`, subscription: o.sub ?? `sub_v1_${seq}`,
    payment_status: o.payment_status ?? "paid", ...pay,
    ...(o.amount_total !== undefined ? { amount_total: o.amount_total } : {}),
    ...(o.currency !== undefined ? { currency: o.currency } : {}),
    ...(o.email ? { customer_details: { email: o.email } } : {}),
  };
}
function invoice(sub: string, o: { paid: boolean; amount: number; currency?: string }) {
  return evt(o.paid ? "invoice.paid" : "invoice.payment_failed", {
    id: `in_v1_${++seq}`, subscription: sub, customer: "cus_x", amount_paid: o.paid ? o.amount : 0, amount_due: o.amount, currency: o.currency ?? "eur",
  });
}
function subEvent(sub: string, type: "customer.subscription.updated" | "customer.subscription.deleted", o: { status?: string; cancel_at_period_end?: boolean; created?: number } = {}) {
  return evt(type, { id: sub, customer: "cus_x", status: o.status ?? (type === "customer.subscription.deleted" ? "canceled" : "active"), cancel_at_period_end: o.cancel_at_period_end ?? false }, { created: o.created });
}

async function post(hook: string, e: unknown) {
  const raw = JSON.stringify(e);
  const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": signStripePayload(raw, SECRET) }, body: raw });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> };
}

async function setup(name: string, storeOpts: ConstructorParameters<typeof SubscriptionStore>[2] = {}) {
  const dataDir = path.join(tmp, name);
  await fs.mkdir(dataDir, { recursive: true });
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), undefined, { checkoutOrigin: "legacy_any" as const, ...storeOpts });
  const witness = new HostedWitness({ dataDir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const logs: Record<string, unknown>[] = [];
  const srv = await startRemoteServer({ store, witness, dataDir, port: 0, billing: legacyLinkBilling(LINK), stripeWebhookSecret: SECRET, billingTestMode: true, billingLog: (l) => logs.push(l), stripePriceTable: EXAMPLE_PRICE_TABLE });
  return { store, srv, hook: srv.url.replace(/\/mcp$/, STRIPE_WEBHOOK_PATH), logs, dataDir };
}

async function pairing(store: SubscriptionStore, plan_id: string): Promise<{ code: string; ref: string }> {
  const { pairing_code } = await store.createPairing({ plan_id, lang: "fr", consent: { quote: "Oui", at: new Date().toISOString() } });
  return { code: pairing_code, ref: checkoutRef(pairing_code) };
}

/** Fill `n` launch seats through the real webhook (first successful payment). */
async function fillSeats(store: SubscriptionStore, hook: string, n: number): Promise<string[]> {
  const subs: string[] = [];
  for (let i = 0; i < n; i++) {
    const { ref } = await pairing(store, LAUNCH_PLAN_ID);
    const sub = `sub_fill_${i}_${++seq}`;
    const r = await post(hook, evt("checkout.session.completed", checkout(ref, "launch", { sub })));
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    subs.push(sub);
  }
  return subs;
}

async function subscriptionCount(dataDir: string): Promise<number> {
  const raw = JSON.parse(await fs.readFile(path.join(dataDir, "subscriptions.json"), "utf8"));
  return raw.subscriptions.length;
}

test("V1 constants: 29/19 € HT EUR, Cabinet not sold, 50 launch seats, release policy isolated, trial 14 days without seat, 90-day PDF access after trial (to align with Julien)", () => {
  assert.deepEqual(V1_PLAN_PRICES, { essentiel: { amount: 2900, currency: "eur" }, launch: { amount: 1900, currency: "eur" } });
  assert.deepEqual([...V1_SALEABLE_PLAN_IDS], ["essentiel", "launch"]);
  assert.equal(isV1SaleablePlan("cabinet"), false);
  assert.equal(isV1SaleablePlan("essentiel"), true);
  assert.equal(EXPECTED_CURRENCY, "eur");
  assert.equal(LAUNCH_SEATS_MAX, 50);
  assert.equal(LAUNCH_SEAT_RELEASE_POLICY, "period_end");
  assert.equal(TRIAL_DAYS, 14);
  assert.equal(TRIAL_PDF_ACCESS_DAYS, 90);
  assert.equal(TRIAL_CONSUMES_LAUNCH_SEAT, false);
});

test("release policy helper (Julien 24/11: period_end is the ONLY policy): released only on the effective end (deleted/canceled)", () => {
  const upd = { status: "active" as const, cancel_at_period_end: true };
  const end = { status: "canceled" as const, cancel_at_period_end: false };
  const pastDue = { status: "past_due" as const, cancel_at_period_end: false };
  assert.equal(launchSeatReleased(upd), false, "a cancellation request keeps the seat until the end of the paid period");
  assert.equal(launchSeatReleased(end), true);
  assert.equal(launchSeatReleased(pastDue), false, "a failed renewal is not a termination");
});

test("seat counted at the first successful payment of a launch subscription only (Essentiel takes none)", async () => {
  const { store, srv, hook } = await setup("first-payment");
  try {
    assert.deepEqual(await store.launchSeats(), { max: 50, held: 0, reserved: 0, available: 50, overflow: 0 });
    const e = await pairing(store, "essentiel");
    assert.equal((await post(hook, evt("checkout.session.completed", checkout(e.ref, "essentiel")))).json.ok, true);
    assert.equal((await store.launchSeats()).held, 0);
    const l = await pairing(store, "launch");
    const r = await post(hook, evt("checkout.session.completed", checkout(l.ref, "launch")));
    assert.equal(r.json.ok, true);
    assert.equal((await store.launchSeats()).held, 1);
    const sub = await store.getSubscription({ pairing_code: l.code });
    assert.ok(!("code" in sub) && sub.key_hint && sub.api_key === null, "launch key minted, never returned to the AI (email link only)");
  } finally { await srv.close(); }
});

test("concurrency on the LAST seat: 49 taken, 10 simultaneous paid launch checkouts → exactly one wins, 9 refused (no key), counter = 50", async () => {
  const { store, srv, hook, dataDir, logs } = await setup("last-seat");
  try {
    await fillSeats(store, hook, 49);
    assert.equal((await store.launchSeats()).held, 49);
    const pairs = await Promise.all(Array.from({ length: 10 }, () => pairing(store, "launch")));
    const results = await Promise.all(pairs.map((p) => post(hook, evt("checkout.session.completed", checkout(p.ref, "launch")))));
    const won = results.filter((r) => r.json.ok === true);
    const refused = results.filter((r) => r.json.rejected === true);
    assert.equal(won.length, 1, JSON.stringify(results.map((r) => r.json)));
    assert.equal(refused.length, 9);
    for (const r of refused) { assert.equal(r.status, 200); assert.equal(r.json.reason, "launch_seats_full"); }
    const seats = await store.launchSeats();
    assert.equal(seats.held, 50);
    assert.equal(seats.available, 0);
    assert.equal(seats.overflow, 9, "refused payments are listed for the operator (refund decision)");
    assert.equal(await subscriptionCount(dataDir), 50, "no key for refused payments");
    let minted = 0;
    for (const p of pairs) { const s = await store.getSubscription({ pairing_code: p.code }); if (!("code" in s)) minted++; }
    assert.equal(minted, 1);
    assert.ok(logs.some((l) => l.reason === "launch_seats_full"));
    assert.doesNotMatch(JSON.stringify(logs), /xvc_|@/);
  } finally { await srv.close(); }
});

test("store-level atomicity: 60 concurrent first payments on a fresh store never exceed 50 seats", async () => {
  const store = new SubscriptionStore(path.join(tmp, "atomic", "subscriptions.json"), undefined, { checkoutOrigin: "legacy_any" as const });
  const pairs = await Promise.all(Array.from({ length: 60 }, () => pairing(store, "launch")));
  const evs: BillingEvent[] = pairs.map((p, i) => ({ id: `evt_atomic_${i}`, created: nowS(), kind: "checkout_completed", session: `cs_a_${i}`, ref: p.ref, subscription: `sub_a_${i}`, customer: `cus_a_${i}`, paid: true, first_payment: true, amount_total: 1900, currency: "eur", plan_id: "launch" }));
  const out = await Promise.all(evs.map((e) => store.applyBillingEvent(e)));
  assert.equal(out.filter((r) => r.applied.startsWith("key_minted")).length, 50);
  assert.equal(out.filter((r) => r.rejected === "launch_seats_full").length, 10);
  assert.equal((await store.launchSeats()).held, 50);
});

test("webhook received several times (sequential and concurrent replays, checkout + invoice.paid of the same payment) → one seat, one key", async () => {
  const { store, srv, hook, dataDir } = await setup("replay");
  try {
    const p = await pairing(store, "launch");
    const sub = "sub_replay_1";
    const e = evt("checkout.session.completed", checkout(p.ref, "launch", { sub }));
    const first = await post(hook, e);
    assert.equal(first.json.ok, true);
    const again = await Promise.all([post(hook, e), post(hook, e), post(hook, e)]);
    for (const r of again) { assert.equal(r.status, 200); assert.equal(r.json.duplicate, true); }
    assert.equal((await post(hook, e)).json.duplicate, true);
    // The invoice.paid of the same first payment (another event id) must not take a second seat.
    const inv = invoice(sub, { paid: true, amount: 1900 });
    assert.equal((await post(hook, inv)).json.ok, true);
    assert.equal((await post(hook, inv)).json.duplicate, true);
    assert.equal((await store.launchSeats()).held, 1);
    assert.equal(await subscriptionCount(dataDir), 1);
  } finally { await srv.close(); }
});

test("a failed payment consumes nothing: unpaid checkout, invoice.payment_failed, failed renewal keeps the seat until the effective end", async () => {
  const { store, srv, hook, dataDir } = await setup("failed");
  try {
    const p = await pairing(store, "launch");
    const r = await post(hook, evt("checkout.session.completed", checkout(p.ref, "launch", { payment_status: "unpaid", sub: "sub_unpaid" })));
    assert.equal(r.status, 200);
    assert.equal((await store.launchSeats()).held, 0);
    assert.equal(await subscriptionCount(dataDir).catch(() => 0), 0, "no key");
    const s = await store.getSubscription({ pairing_code: p.code });
    assert.equal("code" in s && s.code, "NOT_PAID_YET");
    // invoice.payment_failed on a subscription that never paid: no seat.
    await post(hook, invoice("sub_unpaid", { paid: false, amount: 1900 }));
    assert.equal((await store.launchSeats()).held, 0);
    // A subscriber who paid, then a renewal fails: past_due is not a termination, seat kept; not a second seat either.
    const [sub] = await fillSeats(store, hook, 1);
    await post(hook, invoice(sub, { paid: false, amount: 1900 }));
    assert.equal((await store.launchSeats()).held, 1);
  } finally { await srv.close(); }
});

test("termination at the end of the period (policy period_end): cancel_at_period_end keeps the seat; subscription.deleted releases it; the freed seat can be taken again", async () => {
  const { store, srv, hook } = await setup("end-of-period");
  try {
    const subs = await fillSeats(store, hook, 50);
    assert.equal((await store.launchSeats()).available, 0);
    await post(hook, subEvent(subs[0], "customer.subscription.updated", { status: "active", cancel_at_period_end: true }));
    assert.equal((await store.launchSeats()).held, 50, "cancellation requested: seat kept until the effective end of the paid period");
    const late = await pairing(store, "launch");
    assert.equal((await post(hook, evt("checkout.session.completed", checkout(late.ref, "launch")))).json.reason, "launch_seats_full");
    const del = subEvent(subs[0], "customer.subscription.deleted");
    await post(hook, del);
    await post(hook, del); // replay: released once
    assert.equal((await store.launchSeats()).held, 49);
    const next = await pairing(store, "launch");
    assert.equal((await post(hook, evt("checkout.session.completed", checkout(next.ref, "launch")))).json.ok, true);
    assert.equal((await store.launchSeats()).held, 50);
  } finally { await srv.close(); }
});

test("no other release route: a cancellation request (cancel_at_period_end) keeps the seat; only the effective end frees it", async () => {
  const { store, srv, hook } = await setup("cancel-request");
  try {
    const [sub] = await fillSeats(store, hook, 1);
    await post(hook, subEvent(sub, "customer.subscription.updated", { status: "active", cancel_at_period_end: true }));
    assert.equal((await store.launchSeats()).held, 1);
    await post(hook, subEvent(sub, "customer.subscription.deleted"));
    assert.equal((await store.launchSeats()).held, 0);
  } finally { await srv.close(); }
});

test("trial → paid: an operator trial key takes no seat; the first paid launch checkout takes one", async () => {
  const { store, srv, hook } = await setup("trial-operator");
  try {
    const trial = await store.createTrialKey({ days: TRIAL_DAYS });
    assert.equal((await store.launchSeats()).held, 0, "trial takes no seat");
    const p = await pairing(store, "launch");
    assert.equal((await post(hook, evt("checkout.session.completed", checkout(p.ref, "launch")))).json.ok, true);
    assert.equal((await store.launchSeats()).held, 1);
    const sub = await store.getSubscription({ pairing_code: p.code });
    assert.ok(!("code" in sub) && sub.status === "active" && sub.plan_id === "launch");
    const t = await store.getSubscription({ api_key: trial.api_key });
    assert.ok(!("code" in t) && t.plan_id === "essai");
  } finally { await srv.close(); }
});

test("trial → paid (Stripe-style trial, real webhook shape: 0 €, no line_items): trial checkout and 0 € trial invoice take no seat; the first invoice actually paid does", async () => {
  const { store, srv, hook } = await setup("trial-stripe");
  try {
    const p = await pairing(store, "launch");
    const sub = "sub_trial_1";
    const r = await post(hook, evt("checkout.session.completed", checkout(p.ref, "launch", { sub, trial: true })));
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    await post(hook, subEvent(sub, "customer.subscription.updated", { status: "trialing" }));
    await post(hook, invoice(sub, { paid: true, amount: 0 }));
    assert.equal((await store.launchSeats()).held, 0, "trial: no seat");
    const s = await store.getSubscription({ pairing_code: p.code });
    assert.ok(!("code" in s) && s.key_hint && s.api_key === null);
    await post(hook, subEvent(sub, "customer.subscription.updated", { status: "active" }));
    await post(hook, invoice(sub, { paid: true, amount: 1900 }));
    assert.equal((await store.launchSeats()).held, 1, "seat at the first real payment");
  } finally { await srv.close(); }
});

test("trial → paid when the 50 seats are gone: the counter stays at 50 and the conversion is listed for the operator", async () => {
  const { store, srv, hook } = await setup("trial-full");
  try {
    const p = await pairing(store, "launch");
    const sub = "sub_trial_full";
    await post(hook, evt("checkout.session.completed", checkout(p.ref, "launch", { sub, trial: true })));
    await fillSeats(store, hook, 50);
    const r = await post(hook, invoice(sub, { paid: true, amount: 1900 }));
    assert.equal(r.status, 200);
    const seats = await store.launchSeats();
    assert.equal(seats.held, 50);
    assert.equal(seats.overflow, 1);
  } finally { await srv.close(); }
});

test("currency control: EUR expected — session currency differing from the line (S1.e) is refused; a non-EUR table entry is invalid; a non-EUR invoice takes no seat", async () => {
  const { store, srv, hook, dataDir } = await setup("currency");
  try {
    const p = await pairing(store, "essentiel");
    const r = await post(hook, evt("checkout.session.completed", checkout(p.ref, "essentiel", { currency: "usd" })));
    assert.equal(r.json.rejected, true);
    assert.equal(r.json.reason, "currency_mismatch");
    assert.equal(await subscriptionCount(dataDir).catch(() => 0), 0);
    const bad = validateStripePriceTable({ livemode: false, entries: [{ plan_id: "essentiel", price_id: "price_EXAMPLE_x", amount: 2900, currency: "usd" }] });
    assert.equal(bad.ok, false);
    const [sub] = await fillSeats(store, hook, 1);
    const p2 = await pairing(store, "launch");
    const sub2 = "sub_usd_inv";
    await post(hook, evt("checkout.session.completed", checkout(p2.ref, "launch", { sub: sub2, trial: true })));
    await post(hook, invoice(sub2, { paid: true, amount: 1900, currency: "usd" }));
    assert.equal((await store.launchSeats()).held, 1, `only ${sub} holds a seat`);
    assert.equal(normalizeStripeEvent(invoice(sub2, { paid: true, amount: 1900, currency: "USD" })).kind, "invoice_paid");
  } finally { await srv.close(); }
});

test("V1 grid: a table entry that does not match 29 € / 19 € is invalid; Cabinet is not sold (webhook refuses, request_upgrade refuses)", async () => {
  assert.equal(validateStripePriceTable({ livemode: false, entries: [{ plan_id: "launch", price_id: "price_EXAMPLE_l", amount: 1500, currency: "eur" }] }).ok, false);
  assert.equal(validateStripePriceTable({ livemode: false, entries: [{ plan_id: "essentiel", price_id: "price_EXAMPLE_e", amount: 2900, currency: "eur" }] }).ok, true);
  const { store, srv, hook, dataDir } = await setup("cabinet");
  try {
    const p = await pairing(store, "cabinet");
    const r = await post(hook, evt("checkout.session.completed", checkout(p.ref, "cabinet")));
    assert.equal(r.json.rejected, true);
    assert.equal(r.json.reason, "plan_not_on_sale");
    assert.equal(await subscriptionCount(dataDir).catch(() => 0), 0);
  } finally { await srv.close(); }
  const cab = await requestUpgradeFlow({ plan_id: "cabinet", human_confirmed: true, consent_quote: "oui" });
  assert.equal(cab.ok, false);
  assert.equal(cab.code, "PLAN_UNKNOWN");
});

test("request_upgrade(launch) when the 50 seats are taken → LAUNCH_SEATS_FULL before any payment link; Essentiel still offered", async () => {
  const live = { live: true, serverSessions: true, async createCheckout() { return { checkout_url: "https://buy.stripe.com/test_localfake?x=1", expires_at: new Date().toISOString() }; } };
  const full = await requestUpgradeFlow({ plan_id: "launch", human_confirmed: true, consent_quote: "oui" }, { billing: live, allowTestCheckout: true, launchSeats: async () => ({ max: 50, held: 50, reserved: 0, available: 0, overflow: 0 }) });
  assert.equal(full.ok, false);
  assert.equal(full.code, "LAUNCH_SEATS_FULL");
  assert.equal((full as Record<string, unknown>).checkout_url ?? null, null);
  const ok = await requestUpgradeFlow({ plan_id: "launch", human_confirmed: true, consent_quote: "oui" }, { billing: live, allowTestCheckout: true, launchSeats: async () => ({ max: 50, held: 49, reserved: 0, available: 1, overflow: 0 }) });
  assert.equal(ok.ok, true);
  const ess = await requestUpgradeFlow({ plan_id: "essentiel", human_confirmed: true, consent_quote: "oui" }, { billing: live, allowTestCheckout: true, launchSeats: async () => ({ max: 50, held: 50, reserved: 0, available: 0, overflow: 0 }) });
  assert.equal(ess.ok, true);
});

test("trial PDF access after the end of a trial key: 90 days by default, one parameter to change it", async () => {
  let now = new Date("2026-12-01T10:00:00Z");
  const s90 = new SubscriptionStore(path.join(tmp, "grace90", "subscriptions.json"), () => now);
  const k = await s90.createTrialKey({ days: TRIAL_DAYS });
  const rec = await s90.authenticate(k.api_key);
  now = new Date(Date.parse(k.expires_at) + 89 * DAY);
  assert.equal(s90.trialReadAllowed(rec!), true);
  now = new Date(Date.parse(k.expires_at) + 91 * DAY);
  assert.equal(s90.trialReadAllowed(rec!), false);
  now = new Date("2026-12-01T10:00:00Z");
  const s30 = new SubscriptionStore(path.join(tmp, "grace30", "subscriptions.json"), () => now, { trialPdfAccessDays: 30 });
  const k2 = await s30.createTrialKey({ days: TRIAL_DAYS });
  const rec2 = await s30.authenticate(k2.api_key);
  now = new Date(Date.parse(k2.expires_at) + 31 * DAY);
  assert.equal(s30.trialReadAllowed(rec2!), false);
});
