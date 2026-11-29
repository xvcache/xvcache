/**
 * Julien 29/11 20h23: a full refund (charge.refunded) cancels the key and releases the launch seat.
 * A later customer.subscription.deleted must not release the seat twice. A partial refund does not cut the key.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HostedWitness } from "./witness.js";
import { SubscriptionStore, checkoutRef } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { signStripePayload, paymentLinkBilling, STRIPE_WEBHOOK_PATH } from "./stripe-webhook.js";
import { EXAMPLE_PRICE_TABLE, exampleCheckoutPayment } from "./stripe-price-table.js";
import { LAUNCH_PLAN_ID } from "./v1-rules.js";

const legacyLinkBilling = (link: string) => ({ ...paymentLinkBilling(link)!, serverSessions: true });
const SECRET = "whsec_local_fake_refund_not_a_secret";
const LINK = "https://buy.stripe.com/test_localfake";

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-refund-cut-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

let seq = 0;
const nowS = () => Math.floor(Date.now() / 1000);
function evt(type: string, object: Record<string, unknown>, o: { id?: string; created?: number } = {}) {
  return { id: o.id ?? `evt_rf_${++seq}`, object: "event", type, created: o.created ?? nowS(), livemode: false, data: { object } };
}
async function post(hook: string, e: unknown) {
  const raw = JSON.stringify(e);
  const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": signStripePayload(raw, SECRET) }, body: raw });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> };
}
async function setup(name: string) {
  const dataDir = path.join(tmp, name);
  await fs.mkdir(dataDir, { recursive: true });
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), undefined, { checkoutOrigin: "legacy_any" as const, launchSeatsMax: 3, keyDeliveryTtlMs: 24 * 3600e3 });
  const witness = new HostedWitness({ dataDir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const logs: Record<string, unknown>[] = [];
  const srv = await startRemoteServer({ store, witness, dataDir, port: 0, billing: legacyLinkBilling(LINK), stripeWebhookSecret: SECRET, billingTestMode: true, billingLog: (l) => logs.push(l), stripePriceTable: EXAMPLE_PRICE_TABLE });
  return { store, srv, hook: srv.url.replace(/\/mcp$/, STRIPE_WEBHOOK_PATH), logs, dataDir };
}
async function payLaunch(store: SubscriptionStore, hook: string, sub: string, cus: string) {
  const { pairing_code } = await store.createPairing({ plan_id: LAUNCH_PLAN_ID, lang: "fr", consent: { quote: "Oui", at: new Date().toISOString() } });
  const ref = checkoutRef(pairing_code);
  const pay = exampleCheckoutPayment("launch");
  const done = evt("checkout.session.completed", {
    id: `cs_rf_${++seq}`, client_reference_id: ref, customer: cus, subscription: sub,
    payment_status: "paid", ...pay,
  });
  const r = await post(hook, done);
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  const invoice = `in_rf_${++seq}`;
  const pi = `pi_rf_${++seq}`;
  const inv = await post(hook, evt("invoice.paid", { id: invoice, subscription: sub, customer: cus, amount_paid: 1900, currency: "eur", payment_intent: pi }));
  assert.equal(inv.status, 200);
  return { pairing_code, invoice, pi };
}

test("full charge.refunded cancels the key and releases the launch seat", async () => {
  const x = await setup("full");
  try {
    const sub = "sub_rf_full";
    const cus = "cus_rf_full";
    const paid = await payLaunch(x.store, x.hook, sub, cus);
    assert.equal((await x.store.launchSeats()).held, 1);
    const recs = JSON.parse(await fs.readFile(path.join(x.dataDir, "subscriptions.json"), "utf8")).subscriptions as { stripe_subscription: string; status: string; key_hash: string }[];
    const rec = recs.find((r) => r.stripe_subscription === sub)!;
    assert.equal(rec.status, "active");
    const ev = evt("charge.refunded", { id: "ch_rf_full", customer: cus, invoice: paid.invoice, payment_intent: paid.pi, amount: 1900, amount_refunded: 1900, refunded: true });
    const r = await post(x.hook, ev);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.ok, true);
    const after = JSON.parse(await fs.readFile(path.join(x.dataDir, "subscriptions.json"), "utf8"));
    const rec2 = after.subscriptions.find((s: { stripe_subscription: string }) => s.stripe_subscription === sub);
    assert.equal(rec2.status, "canceled");
    assert.equal((await x.store.launchSeats()).held, 0);
    assert.match(String(x.logs.at(-1)?.applied ?? ""), /charge_refunded:canceled:launch_seat_released/);
    const replay = await post(x.hook, ev);
    assert.equal(replay.json.duplicate, true);
    assert.equal((await x.store.launchSeats()).held, 0);
  } finally { await x.srv.close(); }
});

test("partial refund does not cut the key or release the seat", async () => {
  const x = await setup("partial");
  try {
    const sub = "sub_rf_part";
    const cus = "cus_rf_part";
    const paid = await payLaunch(x.store, x.hook, sub, cus);
    const r = await post(x.hook, evt("charge.refunded", { id: "ch_rf_part", customer: cus, invoice: paid.invoice, amount: 1900, amount_refunded: 500, refunded: false }));
    assert.equal(r.status, 200);
    const rec = JSON.parse(await fs.readFile(path.join(x.dataDir, "subscriptions.json"), "utf8")).subscriptions.find((s: { stripe_subscription: string }) => s.stripe_subscription === sub);
    assert.equal(rec.status, "active");
    assert.equal((await x.store.launchSeats()).held, 1);
    assert.ok(x.logs.some((l) => String(l.applied) === "charge_refunded:partial_ignored"));
  } finally { await x.srv.close(); }
});

test("subscription.deleted after a full refund does not release the seat twice", async () => {
  const x = await setup("then-deleted");
  try {
    const sub = "sub_rf_del";
    const cus = "cus_rf_del";
    const paid = await payLaunch(x.store, x.hook, sub, cus);
    assert.equal((await x.store.launchSeats()).held, 1);
    const rf = await post(x.hook, evt("charge.refunded", { id: "ch_rf_del", customer: cus, invoice: paid.invoice, payment_intent: paid.pi, amount: 1900, amount_refunded: 1900, refunded: true }));
    assert.equal(rf.status, 200);
    assert.equal((await x.store.launchSeats()).held, 0);
    const releasedAfterRefund = (JSON.parse(await fs.readFile(path.join(x.dataDir, "subscriptions.json"), "utf8")).launch_seats.released ?? []).length;
    assert.equal(releasedAfterRefund, 1);
    const del = await post(x.hook, evt("customer.subscription.deleted", { id: sub, customer: cus, status: "canceled" }));
    assert.equal(del.status, 200);
    assert.equal((await x.store.launchSeats()).held, 0);
    const after = JSON.parse(await fs.readFile(path.join(x.dataDir, "subscriptions.json"), "utf8"));
    assert.equal((after.launch_seats.released ?? []).length, 1, "deleted must not append a second release");
    const rec = after.subscriptions.find((s: { stripe_subscription: string }) => s.stripe_subscription === sub);
    assert.equal(rec.status, "canceled");
  } finally { await x.srv.close(); }
});

test("full refund of an Essentiel subscription cancels the key and leaves launch seats unchanged", async () => {
  const x = await setup("essentiel");
  try {
    const { pairing_code } = await x.store.createPairing({ plan_id: "essentiel", lang: "fr", consent: { quote: "Oui", at: new Date().toISOString() } });
    const ref = checkoutRef(pairing_code);
    const sub = "sub_rf_ess";
    const cus = "cus_rf_ess";
    const r0 = await post(x.hook, evt("checkout.session.completed", {
      id: `cs_rf_${++seq}`, client_reference_id: ref, customer: cus, subscription: sub,
      payment_status: "paid", ...exampleCheckoutPayment("essentiel"),
    }));
    assert.equal(r0.json.ok, true, JSON.stringify(r0.json));
    assert.equal((await x.store.launchSeats()).held, 0);
    const r = await post(x.hook, evt("charge.refunded", { id: "ch_rf_ess", customer: cus, amount: 2900, amount_refunded: 2900, refunded: true }));
    assert.equal(r.status, 200);
    const rec = JSON.parse(await fs.readFile(path.join(x.dataDir, "subscriptions.json"), "utf8")).subscriptions.find((s: { stripe_subscription: string }) => s.stripe_subscription === sub);
    assert.equal(rec.status, "canceled");
    assert.equal((await x.store.launchSeats()).held, 0);
  } finally { await x.srv.close(); }
});

test("an unknown charge.refunded does not invent a subscription", async () => {
  const x = await setup("unknown");
  try {
    const r = await post(x.hook, evt("charge.refunded", { id: "ch_rf_unknown", customer: "cus_nobody", amount: 1900, amount_refunded: 1900, refunded: true }));
    assert.equal(r.status, 200);
    assert.ok(x.logs.some((l) => String(l.applied) === "charge_refunded:unlinked"));
    assert.equal((await x.store.launchSeats()).held, 0);
  } finally { await x.srv.close(); }
});
