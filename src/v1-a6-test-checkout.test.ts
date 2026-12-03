/**
 * Test A6 (Julien 30/11/2026 16h36) : commande opérateur --a6-checkout, clé restreinte live derrière un drapeau explicite,
 * plan B outbox. Aucun appel réseau (API Stripe simulée), aucune clé réelle.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HostedWitness } from "./witness.js";
import { SubscriptionStore, checkoutRef } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { signStripePayload, STRIPE_WEBHOOK_PATH } from "./stripe-webhook.js";
import { EXAMPLE_PRICE_TABLE, exampleCheckoutPayment, checkPaidCheckout } from "./stripe-price-table.js";
import { resolveStripeKey, stripeKeyStartupCheck, stripeHttpServerApi } from "./stripe-key-config.js";
import { checkoutSessionRequest, type StripeServerApi, type ServerCheckoutParams } from "./stripe-server-api.js";
import { createA6TestCheckout, parseA6Args, A6_TEST_EMAIL_ENV } from "./a6-test-checkout.js";
import { outboxMailer } from "./key-delivery.js";
import { requestUpgradeFlow, loadPlansCatalog, isPaymentLive } from "./plans.js";
import { TRIAL_LIVE, SALES_NOT_OPEN_TEXTS, OFFER_NOTICE_ON_VERIFY, CHECKOUT_TAX } from "./v1-rules.js";

const SECRET = "whsec_local_fake_a6_not_a_secret";
const fake = (p: string) => `${p}_${"A6fakeNotAKey".padEnd(24, "x")}`;
const EMAIL = "julien.test@example.com";

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-a6-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

function fakeApi() {
  const calls: ServerCheckoutParams[] = [];
  let n = 0;
  const api = {
    async createCheckoutSession(p: ServerCheckoutParams) { calls.push(p); n++; return { id: `cs_a6_${n}`, url: `https://checkout.example.invalid/c/pay/cs_a6_${n}`, expires_at: Math.floor(Date.now() / 1000) + 1800 }; },
  } as unknown as StripeServerApi;
  return { api, calls };
}
const storeAt = async (name: string) => {
  const dir = path.join(tmp, name);
  await fs.mkdir(dir, { recursive: true });
  return { dir, store: new SubscriptionStore(path.join(dir, "subscriptions.json"), undefined, { launchSeatsMax: 50, keyDeliveryTtlMs: 24 * 3600e3 }) };
};
const base = { publicBaseUrl: "https://mcp.example.invalid", priceTable: EXAMPLE_PRICE_TABLE, keyLivemode: false as boolean | undefined };

test("A6 : clé restreinte live refusée sans XVCACHE_STRIPE_ALLOW_LIVE_KEY=1, acceptée avec (livemode=true), jamais affichée", () => {
  const live = fake("rk_live");
  const refused = resolveStripeKey({ XVCACHE_STRIPE_RESTRICTED_KEY: live });
  assert.equal(refused.ok, false);
  assert.match(JSON.stringify(refused), /live_key_refused/);
  const ok = resolveStripeKey({ XVCACHE_STRIPE_RESTRICTED_KEY: live, XVCACHE_STRIPE_ALLOW_LIVE_KEY: "1" });
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.mode === "restricted" && ok.livemode, true);
  assert.equal(resolveStripeKey({ XVCACHE_STRIPE_RESTRICTED_KEY: live, XVCACHE_STRIPE_ALLOW_LIVE_KEY: "true" }).ok, false, "seule la valeur exacte 1 autorise");
  const lines = stripeKeyStartupCheck({ XVCACHE_STRIPE_RESTRICTED_KEY: live, XVCACHE_STRIPE_ALLOW_LIVE_KEY: "1" }).lines.join("\n");
  assert.match(lines, /rk_live/);
  assert.ok(!lines.includes(live), "la clé n'est jamais affichée");
  assert.equal(resolveStripeKey({ XVCACHE_STRIPE_RESTRICTED_KEY: fake("sk_live"), XVCACHE_STRIPE_ALLOW_LIVE_KEY: "1" }).ok, false, "une clé complète reste refusée");
  assert.throws(() => stripeHttpServerApi({ key: live }), /live/);
  assert.throws(() => stripeHttpServerApi({ key: fake("rk_test"), live: true }), /rk_live_/);
});

test("A6 : l'exécuteur live refuse une réponse de test et l'exécuteur test refuse une réponse live", async () => {
  const resp = (livemode: boolean) => (async () => ({ ok: true, status: 200, json: async () => ({ id: "cs_x", url: "https://x.invalid", expires_at: 1, livemode }) })) as unknown as typeof fetch;
  const p: ServerCheckoutParams = { plan_id: "launch", price_id: "price_x", client_reference_id: "r", expires_at: 1, metadata: {}, success_url: "https://a.invalid/s", cancel_url: "https://a.invalid/c" };
  await stripeHttpServerApi({ key: fake("rk_live"), live: true }, { fetch: resp(true), baseUrl: "https://stripe.invalid" }).createCheckoutSession(p);
  await assert.rejects(stripeHttpServerApi({ key: fake("rk_live"), live: true }, { fetch: resp(false), baseUrl: "https://stripe.invalid" }).createCheckoutSession(p), /livemode response refused/);
  await assert.rejects(stripeHttpServerApi({ key: fake("rk_test") }, { fetch: resp(true), baseUrl: "https://stripe.invalid" }).createCheckoutSession(p), /livemode response refused/);
});

test("A6 : verrous de la commande opérateur (variable absente, e-mail différent, livemode incohérent, plan inconnu)", async () => {
  const { store } = await storeAt("guards");
  const { api, calls } = fakeApi();
  assert.deepEqual(parseA6Args(["--a6-checkout", "--email", EMAIL]), { email: EMAIL, plan_id: "launch", lang: "fr" });
  assert.equal(parseA6Args(["--list-keys"]), null);
  const args = parseA6Args(["--a6-checkout", "--email", EMAIL])!;
  const r1 = await createA6TestCheckout({ ...base, args, env: {}, store, api });
  assert.deepEqual(r1, { ok: false, error: `${A6_TEST_EMAIL_ENV} is not set: the A6 command is disabled` });
  const r2 = await createA6TestCheckout({ ...base, args: { ...args, email: "autre@example.com" }, env: { [A6_TEST_EMAIL_ENV]: EMAIL }, store, api });
  assert.match((r2 as { error: string }).error, /does not match/);
  const r3 = await createA6TestCheckout({ ...base, keyLivemode: true, args, env: { [A6_TEST_EMAIL_ENV]: EMAIL }, store, api });
  assert.match((r3 as { error: string }).error, /livemode/);
  const r4 = await createA6TestCheckout({ ...base, args: { ...args, plan_id: "cabinet" }, env: { [A6_TEST_EMAIL_ENV]: EMAIL }, store, api });
  assert.match((r4 as { error: string }).error, /--plan/);
  const r5 = await createA6TestCheckout({ ...base, args, env: { [A6_TEST_EMAIL_ENV]: EMAIL }, store, api: undefined, keyLivemode: undefined });
  assert.match((r5 as { error: string }).error, /no restricted Stripe key/);
  assert.equal(calls.length, 0, "aucun appel Stripe tant qu'un verrou refuse");
  assert.deepEqual([(await store.launchSeats()).held, (await store.launchSeats()).reserved], [0, 0], "aucune place prise");
});

test("A6 de bout en bout (simulé, 22,80 € TTC) : session SANS essai et e-mail prérempli ; paiement → clé (lien en outbox) ; remboursement total → clé coupée, place libérée ; vente publique toujours fermée", async () => {
  const { dir, store } = await storeAt("e2e");
  const { api, calls } = fakeApi();
  const r = await createA6TestCheckout({ ...base, args: { email: EMAIL.toUpperCase(), plan_id: "launch", lang: "fr" }, env: { [A6_TEST_EMAIL_ENV]: EMAIL }, store, api });
  assert.equal(r.ok, true, JSON.stringify(r));
  if (!r.ok) return;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].trial, undefined, "pas d'essai : débit réel");
  assert.equal(calls[0].customer_email, EMAIL);
  assert.equal(calls[0].metadata.xvcache_test, "a6");
  const form = checkoutSessionRequest(calls[0]).form;
  assert.equal(form.customer_email, EMAIL);
  assert.equal(form.payment_method_collection, "always");
  assert.equal(form["subscription_data[trial_period_days]"], undefined);
  assert.equal(form["consent_collection[terms_of_service]"], "required");
  // Julien 30/11 17h01 : prix HT + TVA automatique ; l'adresse de facturation (lieu de taxation) est toujours demandée.
  assert.equal(form["automatic_tax[enabled]"], "true");
  assert.equal(form.billing_address_collection, "required");
  assert.equal(form["customer_update[address]"], undefined, "pas de client existant : rien à mettre à jour");
  assert.equal((await store.launchSeats()).reserved, 1, "place de lancement réservée (réservation courte)");

  // Le serveur tel qu'en production : AUCUN billing public, webhook + table de prix, e-mail de clé en outbox.
  const witness = new HostedWitness({ dataDir: dir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const { KeyDeliveryService } = await import("./key-delivery.js");
  const outDir = path.join(dir, "outbox");
  const keyDelivery = new KeyDeliveryService({ store, mailer: outboxMailer(outDir), publicBaseUrl: () => "https://mcp.example.invalid" });
  const srv = await startRemoteServer({ store, witness, dataDir: dir, port: 0, billing: undefined, stripeWebhookSecret: SECRET, stripePriceTable: EXAMPLE_PRICE_TABLE, keyDelivery, publicBaseUrl: "https://mcp.example.invalid" });
  const hook = srv.url.replace(/\/mcp$/, STRIPE_WEBHOOK_PATH);
  const post = async (e: unknown) => {
    const raw = JSON.stringify(e);
    const res = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": signStripePayload(raw, SECRET) }, body: raw });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> };
  };
  const nowS = Math.floor(Date.now() / 1000);
  const evt = (id: string, type: string, object: Record<string, unknown>) => ({ id, object: "event", type, created: nowS, livemode: false, data: { object } });
  try {
    // Événement réaliste avec TVA : 19,00 € HT + 3,80 € de TVA = 22,80 € TTC, sans line_items (absents des webhooks).
    const { line_items: _omit, ...pay } = exampleCheckoutPayment("launch");
    Object.assign(pay, { amount_subtotal: 1900, amount_total: 2280, total_details: { amount_discount: 0, amount_shipping: 0, amount_tax: 380 },
      automatic_tax: { enabled: true, status: "complete" }, customer_details: { email: EMAIL, address: { country: "FR" }, tax_exempt: "none" } });
    const done = await post(evt("evt_a6_1", "checkout.session.completed", {
      id: r.session_id, object: "checkout.session", mode: "subscription", client_reference_id: checkoutRef(r.pairing_code),
      customer: "cus_a6", subscription: "sub_a6", payment_status: "paid", status: "complete",
      customer_email: EMAIL, ...pay,
      metadata: { ...(pay.metadata as Record<string, string>), xvcache_origin: "server", xvcache_test: "a6" },
    }));
    assert.equal(done.status, 200);
    assert.equal(done.json.ok, true, JSON.stringify(done.json));
    const inv = await post(evt("evt_a6_2", "invoice.paid", { id: "in_a6", subscription: "sub_a6", customer: "cus_a6", amount_paid: 2280, currency: "eur", payment_intent: "pi_a6" }));
    assert.equal(inv.status, 200);
    assert.deepEqual([(await store.launchSeats()).held, (await store.launchSeats()).reserved], [1, 0], "place tenue après paiement");
    const sub = await store.getSubscription({ pairing_code: r.pairing_code }) as Record<string, any>;
    assert.equal(sub.ok, true, JSON.stringify(sub));
    assert.equal(sub.status, "active");
    // Lien à usage unique déposé dans outbox/ (fichier 0600), jamais la clé.
    let files: string[] = [];
    for (let i = 0; i < 50 && !files.length; i++) { await new Promise((ok) => setTimeout(ok, 20)); files = await fs.readdir(outDir).catch(() => []); }
    assert.equal(files.length, 1, "un e-mail en outbox");
    const st = await fs.stat(path.join(outDir, files[0]));
    assert.equal(st.mode & 0o777, 0o600);
    const mail = JSON.parse(await fs.readFile(path.join(outDir, files[0]), "utf8"));
    assert.equal(mail.to, EMAIL);
    assert.match(mail.text, /https:\/\/mcp\.example\.invalid\/key\//);
    assert.doesNotMatch(mail.text + mail.html, /xvc_[A-Za-z0-9]{10,}/, "la clé n'est pas dans l'e-mail");
    // Remboursement total → clé coupée, place libérée.
    const rf = await post(evt("evt_a6_3", "charge.refunded", { id: "ch_a6", customer: "cus_a6", invoice: "in_a6", payment_intent: "pi_a6", amount: 2280, amount_refunded: 2280, refunded: true }));
    assert.equal(rf.status, 200, JSON.stringify(rf.json));
    const recs = JSON.parse(await fs.readFile(path.join(dir, "subscriptions.json"), "utf8")).subscriptions as { stripe_subscription: string; status: string }[];
    assert.equal(recs.find((x) => x.stripe_subscription === "sub_a6")!.status, "canceled");
    assert.deepEqual([(await store.launchSeats()).held, (await store.launchSeats()).reserved], [0, 0], "place libérée");
    // La vente publique reste fermée : drapeaux par défaut et request_upgrade sans billing.
    assert.equal(TRIAL_LIVE, false);
    assert.equal(loadPlansCatalog().payment_live, false);
    assert.equal(isPaymentLive(), false);
    assert.equal(OFFER_NOTICE_ON_VERIFY, true);
    for (const trial of [false, true]) {
      const up = await requestUpgradeFlow({ plan_id: "launch", human_confirmed: true, consent_quote: "oui", lang: "fr", email: EMAIL, trial }, { launchSeats: () => store.launchSeats() });
      assert.equal(up.code, "BILLING_UNAVAILABLE");
      assert.equal((up as Record<string, unknown>).message_localized, SALES_NOT_OPEN_TEXTS.fr);
      assert.equal((up as Record<string, unknown>).checkout_url, null);
    }
  } finally { await srv.close(); }
});

test("point d'entrée de production (xvcache-remote) : aucun billing public branché, même avec une clé restreinte ; vente fermée par défaut", async () => {
  const src = await fs.readFile(path.join(path.dirname(new URL(import.meta.url).pathname), "remote-server.js"), "utf8");
  // 0.5.0 (Julien 03/12/2026 22h08) : le billing serveur est branché seulement par resolveSalesWiring, fermé par défaut (XVCACHE_PAYMENT_LIVE absent).
  assert.match(src, /const billing = sales\.billing;/, "billing = résultat du branchement conditionnel");
  assert.match(src, /resolveSalesWiring\(/, "branchement conditionnel présent");
  assert.doesNotMatch(src, /serverCheckoutBilling\(/, "pas de branchement direct dans le point d'entrée");
  assert.match(src, /parseA6Args/, "A6 = commande opérateur seulement");
  const pkg = JSON.parse(await fs.readFile(path.join(path.dirname(new URL(import.meta.url).pathname), "..", "package.json"), "utf8"));
  assert.equal(pkg.bin["xvcache-remote"], "dist/remote-server.js");
  assert.ok(pkg.files.includes("dist/a6-test-checkout.js"), "le module A6 part dans le paquet");
});

test("TVA automatique (Julien 30/11 17h01) : sessions avec automatic_tax + adresse ; contrôle de prix sur le montant HT, jamais sur le TTC", () => {
  assert.deepEqual({ ...CHECKOUT_TAX }, { automaticTax: true, billingAddressCollection: "required" });
  const p: ServerCheckoutParams = { plan_id: "launch", price_id: "price_x", client_reference_id: "r", expires_at: 1, metadata: {}, success_url: "https://a.invalid/s", cancel_url: "https://a.invalid/c" };
  const withCus = checkoutSessionRequest({ ...p, customer: "cus_1" }).form;
  assert.equal(withCus["automatic_tax[enabled]"], "true");
  assert.equal(withCus.billing_address_collection, "required");
  assert.equal(withCus["customer_update[address]"], "auto", "client existant : l'adresse saisie sert au calcul de la TVA");
  const evt = (session: Record<string, unknown>) => ({ livemode: false, data: { object: { mode: "subscription", currency: "eur", payment_status: "paid", subscription: "sub_t",
    metadata: { plan_id: "launch", price_id: EXAMPLE_PRICE_TABLE.entries.find((e) => e.plan_id === "launch")!.price_id }, ...session } } });
  const load = { ok: true as const, table: EXAMPLE_PRICE_TABLE, source: "test" };
  const a = checkPaidCheckout(evt({ amount_subtotal: 1900, amount_total: 2280, total_details: { amount_tax: 380 } }), load, {});
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.ok && a.plan_id, "launch");
  const b = checkPaidCheckout(evt({ amount_total: 2280, total_details: { amount_tax: 380 } }), load, {});
  assert.equal(b.ok, true, "sans amount_subtotal : TTC moins TVA");
  const f = checkPaidCheckout(evt({ amount_subtotal: 1900, amount_total: 0, total_details: { amount_discount: 1900, amount_tax: 0 } }), load, {});
  assert.equal(!f.ok && f.reason, "amount_mismatch", "remise de 100 % : toujours refusée");
  const c = checkPaidCheckout(evt({ amount_total: 2280 }), load, {});
  assert.equal(c.ok, false, "un total TTC sans détail de TVA n'est pas pris pour un prix HT");
  assert.equal(!c.ok && c.reason, "amount_mismatch");
  const d = checkPaidCheckout(evt({ amount_subtotal: 2900, amount_total: 3480, total_details: { amount_tax: 580 } }), load, {});
  assert.equal(d.ok, false, "29 € HT présenté comme le prix de lancement : refusé");
  const e = checkPaidCheckout(evt({ amount_subtotal: 1900, amount_total: 1900, total_details: { amount_tax: 0 } }), load, {});
  assert.equal(e.ok, true, "autoliquidation (TVA intracommunautaire) : 19 € sans taxe, accepté");
});

test("version 0.5.0 partout : package.json, server.json, initialize local, /healthz et initialize hébergés", async () => {
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
  const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  const sj = JSON.parse(await fs.readFile(path.join(root, "server.json"), "utf8"));
  assert.equal(pkg.version, "0.5.0");
  assert.equal(sj.version, pkg.version);
  assert.equal(sj.packages[0].version, pkg.version);
  assert.match(await fs.readFile(path.join(root, "dist", "server.js"), "utf8"), /name: "xvcache-mcp", version: "0\.5\.0"/);
  assert.match(await fs.readFile(path.join(root, "CHANGELOG.md"), "utf8"), /^## 0\.5\.0 /m);
  const { dir, store } = await storeAt("version");
  const witness = new HostedWitness({ dataDir: dir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const srv = await startRemoteServer({ store, witness, dataDir: dir, port: 0, billing: undefined });
  try {
    const h = await (await fetch(srv.url.replace(/\/mcp$/, "/healthz"))).json() as { name: string; version: string };
    assert.deepEqual(h, { ok: true, name: "xvcache-remote", version: "0.5.0" });
    const res = await fetch(srv.url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }) });
    const txt = await res.text();
    assert.match(txt, /"serverInfo":\{[^}]*"name":"xvcache-remote"[^}]*"version":"0\.5\.0"/);
  } finally { await srv.close(); }
});
