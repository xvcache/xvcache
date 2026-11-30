/**
 * Lot CGV (Julien, 29/11/2026 17h40, message à Sophie) : case CGV obligatoire et collecte du n° de TVA sur la page Stripe
 * Checkout ; aucune clé sans session.consent.terms_of_service === "accepted". Point 10 : « dans la limite de 50 places
 * (une par organisation) ». Aucun appel Stripe : StripeServerApi SIMULÉ, fetch SIMULÉ (aucune clé réelle).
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
import { SubscriptionStore, hashSecret, type PendingKeyDelivery } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { signStripePayload, STRIPE_WEBHOOK_PATH } from "./stripe-webhook.js";
import { serverCheckoutBilling } from "./server-checkout.js";
import { checkoutSessionRequest, type StripeServerApi, type ServerCheckoutParams, type ServerCheckoutSession } from "./stripe-server-api.js";
import { stripeHttpServerApi } from "./stripe-key-config.js";
import type { PriceTable } from "./stripe-price-table.js";
import {
  CHECKOUT_CONSENT, CHECKOUT_TERMS_ACCEPTANCE_MESSAGE, checkoutTermsAcceptanceMessage,
  TERMS_ACCEPTANCE_REQUIRED, TERMS_NOT_ACCEPTED_OPTIONS, TERMS_NOT_ACCEPTED_SEAT_HOLD_BUSINESS_DAYS,
  OPERATOR_ACTION_DEADLINE_HOURS, TRIAL_LIVE, TRIAL_TERMS_ACCEPTANCE_ENABLED, TRIAL_TERMS_ACCEPTANCE_MESSAGE,
  addBusinessDaysParis,
} from "./v1-rules.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const P3 = JSON.parse(readFileSync(path.join(ROOT, "test", "fixtures", "stripe-sandbox-2026-11-24", "events-phase3.json"), "utf8")).events as Record<string, any>;
const SECRET = "whsec_local_fake_not_a_secret";
const RK = `rk_test_${"FAKE0NOTAKEY0".repeat(3)}`;
const PRICE_ESS = "price_1UfGnFCz8d2UHOH9Z8NL4LxY";
const PRICE_LAUNCH = "price_1UfGnHCz8d2UHOH9ZH4Lo7Kz";
const TABLE: PriceTable = { livemode: false, entries: [
  { plan_id: "essentiel", price_id: PRICE_ESS, lookup_key: "recette-2026-11-24-essentiel-29", amount: 2900, currency: "eur", interval: "month" },
  { plan_id: "launch", price_id: PRICE_LAUNCH, lookup_key: "recette-2026-11-24-lancement-19", amount: 1900, currency: "eur", interval: "month" },
] };
const KEY_RE = /xvc_[A-Za-z0-9_-]{20,}/;

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-v1-cgv-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

let seq = 0;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

function mockApi() {
  let n = 0;
  const m = {
    calls: [] as { op: string; args: unknown[] }[],
    sessions: [] as { p: ServerCheckoutParams; s: ServerCheckoutSession }[],
    async createCheckoutSession(p: ServerCheckoutParams) {
      m.calls.push({ op: "createCheckoutSession", args: [p] });
      const s = { id: `cs_test_cgv_${++n}_${seq}`, url: `https://checkout.stripe.com/c/pay/cs_test_cgv_${n}`, expires_at: p.expires_at };
      m.sessions.push({ p, s });
      return s;
    },
    async stopTrialInvoice(invoice: string, subscription: string) { m.calls.push({ op: "stopTrialInvoice", args: [invoice, subscription] }); },
    async createTrialSubscription(): Promise<never> { m.calls.push({ op: "createTrialSubscription", args: [] }); throw new Error("not used"); },
    async stopTrialCharges(subscription: string) { m.calls.push({ op: "stopTrialCharges", args: [subscription] }); },
    async cancelTrialSubscription(subscription: string) { m.calls.push({ op: "cancelTrialSubscription", args: [subscription] }); },
  };
  const api: StripeServerApi = m as unknown as StripeServerApi;
  return Object.assign(m, { api });
}
type Mock = ReturnType<typeof mockApi>;

/**
 * Real phase 3 checkout.session.completed (sandbox, consent null because consent_collection was not asked then), re-pointed
 * at the mock session. `consent` = what Stripe would send now: { terms_of_service: "accepted" } once the box is ticked.
 */
function completed(m: Mock, i: number, sub: string, consent: unknown, eventId?: string) {
  const e = clone(P3.p3_f0_checkout_server_launch);
  delete e._provenance;
  e.id = eventId ?? `${e.id}_cgv${++seq}`;
  e.created = Math.floor(Date.now() / 1000) + seq;
  const { p, s } = m.sessions[i];
  const o = e.data.object;
  o.id = s.id; o.client_reference_id = p.client_reference_id; o.subscription = sub; o.metadata = { ...p.metadata };
  const amt = p.plan_id === "launch" ? 1900 : 2900; o.amount_subtotal = amt; o.amount_total = amt; o.payment_status = "paid";
  o.consent_collection = { payment_method_reuse_agreement: null, promotions: "none", terms_of_service: "required" };
  if (consent === undefined) delete o.consent; else o.consent = consent;
  return e;
}

async function post(hook: string, e: unknown) {
  const raw = JSON.stringify(e);
  const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": signStripePayload(raw, SECRET) }, body: raw });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> };
}

async function setup(name: string) {
  const dataDir = path.join(tmp, name);
  await fs.mkdir(dataDir, { recursive: true });
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), undefined, { launchSeatsMax: 3, keyDeliveryTtlMs: 24 * 3600e3 });
  const witness = new HostedWitness({ dataDir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const alerts: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const deliveries: PendingKeyDelivery[] = [];
  const keyDelivery = { deliver: (d: PendingKeyDelivery) => { deliveries.push(d); }, setPublicBaseUrl: () => {}, resume: async () => {} } as any;
  const m = mockApi();
  const billing = serverCheckoutBilling({ api: m.api, store, priceTable: TABLE, publicBaseUrl: "https://mcp.example.invalid" });
  const srv = await startRemoteServer({
    store, witness, dataDir, port: 0, billing, stripeWebhookSecret: SECRET, billingTestMode: true, billingLog: (l) => logs.push(l),
    stripePriceTable: TABLE, onOperatorAlert: (msg) => alerts.push(msg), keyDelivery, stripeServerApi: m.api,
  });
  return { store, srv, hook: srv.url.replace(/\/mcp$/, STRIPE_WEBHOOK_PATH), alerts, logs, deliveries, m };
}
type ToolOut = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => (r as ToolOut).content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
async function upgrade(url: string, plan_id: string): Promise<Record<string, any>> {
  const c = new Client({ name: "cgv", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(url)));
  try {
    return JSON.parse(text(await c.callTool({ name: "request_upgrade", arguments: { plan_id, human_confirmed: true, consent_quote: "Oui, je souscris", lang: "fr" } })) || "{}");
  } finally { await c.close(); }
}

// ------------------------------------------------------------------------------------------------ paramètres envoyés à Stripe
test("CGV 1 : chaque session Checkout exige la case CGV et collecte le n° de TVA ; customer_update[name]=auto et [address]=auto seulement avec un client existant", () => {
  assert.equal(CHECKOUT_CONSENT.termsOfService, "required");
  assert.equal(CHECKOUT_CONSENT.taxIdCollection, true);
  assert.equal(TERMS_ACCEPTANCE_REQUIRED, true);
  const base: ServerCheckoutParams = { plan_id: "launch", price_id: PRICE_LAUNCH, client_reference_id: "xvc_ref_test", expires_at: 1_900_000_000,
    metadata: { plan_id: "launch", price_id: PRICE_LAUNCH, xvcache_origin: "server" }, success_url: "https://a.invalid/s", cancel_url: "https://a.invalid/c" };
  const cases: [string, ServerCheckoutParams, boolean][] = [
    ["lancement payé", base, false],
    ["Essentiel", { ...base, plan_id: "essentiel", price_id: PRICE_ESS }, false],
    ["conversion d'un essai (client existant)", { ...base, customer: "cus_existing" }, true],
    ["ancienne session d'essai", { ...base, trial: true }, false],
  ];
  for (const [label, p, withCustomer] of cases) {
    const r = checkoutSessionRequest(p);
    assert.equal(r.method, "POST"); assert.equal(r.path, "/v1/checkout/sessions");
    assert.equal(r.form["consent_collection[terms_of_service]"], "required", label);
    assert.equal(r.form["tax_id_collection[enabled]"], "true", label);
    assert.equal(r.form["customer_update[name]"], withCustomer ? "auto" : undefined, label);
    assert.equal(r.form["customer_update[address]"], withCustomer ? "auto" : undefined, label);
    assert.equal(r.form.customer, withCustomer ? "cus_existing" : undefined, label);
    assert.equal(r.form["allowed_payment_method_types[0]"], "card", label);
    assert.equal(r.form["payment_method_types[0]"], undefined, label);
    // Rien d'autre n'est demandé en plus (pas de promotions, pas de tax_id_collection[required]).
    assert.equal(Object.keys(r.form).filter((k) => k.startsWith("consent_collection")).length, 1, label);
    assert.equal(Object.keys(r.form).some((k) => k.startsWith("tax_id_collection[required]")), false, label);
    // C3 : sans locale (ni "auto"), le message d'acceptation est en anglais.
    assert.equal(r.form["custom_text[terms_of_service_acceptance][message]"], CHECKOUT_TERMS_ACCEPTANCE_MESSAGE.en, label);
  }
  assert.equal(checkoutSessionRequest({ ...base, locale: "fr" }).form["custom_text[terms_of_service_acceptance][message]"], CHECKOUT_TERMS_ACCEPTANCE_MESSAGE.fr);
  assert.equal(checkoutSessionRequest({ ...base, locale: "en" }).form["custom_text[terms_of_service_acceptance][message]"], CHECKOUT_TERMS_ACCEPTANCE_MESSAGE.en);
  assert.equal(checkoutSessionRequest({ ...base, locale: "auto" }).form["custom_text[terms_of_service_acceptance][message]"], CHECKOUT_TERMS_ACCEPTANCE_MESSAGE.en);
  assert.equal(CHECKOUT_TERMS_ACCEPTANCE_MESSAGE.fr, "J'agis pour les besoins de mon activité professionnelle et j'accepte les [CGV de XVcache](https://xvcache.com/fr/conditions-utilisation/#cgv).");
  assert.equal(CHECKOUT_TERMS_ACCEPTANCE_MESSAGE.en, "I am acting for my business and I accept the [XVcache Terms](https://xvcache.com/terms/#terms-of-sale).");
  assert.equal(checkoutTermsAcceptanceMessage("fr"), CHECKOUT_TERMS_ACCEPTANCE_MESSAGE.fr);
  assert.equal(checkoutTermsAcceptanceMessage(undefined), CHECKOUT_TERMS_ACCEPTANCE_MESSAGE.en);
});

test("CGV 2 : le corps HTTP réellement envoyé (fetch SIMULÉ, clé rk_test factice) contient consent_collection et tax_id_collection", async () => {
  const sent: { url: string; method?: string; body: string }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    sent.push({ url, method: init.method, body: String(init.body ?? "") });
    return new Response(JSON.stringify({ id: "cs_test_fake", url: "https://checkout.stripe.com/c/pay/cs_test_fake", expires_at: 1_900_000_000, livemode: false }), { status: 200 });
  }) as unknown as typeof fetch;
  const api = stripeHttpServerApi({ key: RK }, { fetch: f, baseUrl: "https://stripe.invalid" });
  await api.createCheckoutSession({ plan_id: "launch", price_id: PRICE_LAUNCH, client_reference_id: "xvc_ref_http", expires_at: 1_900_000_000,
    metadata: { plan_id: "launch" }, success_url: "https://a.invalid/s", cancel_url: "https://a.invalid/c" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://stripe.invalid/v1/checkout/sessions");
  assert.equal(sent[0].method, "POST");
  const body = new URLSearchParams(sent[0].body);
  assert.equal(body.get("consent_collection[terms_of_service]"), "required");
  assert.equal(body.get("tax_id_collection[enabled]"), "true");
  assert.equal(body.get("customer_update[name]"), null);
  assert.equal(body.get("customer_update[address]"), null);
  assert.equal(body.get("allowed_payment_method_types[0]"), "card");
  assert.equal(body.get("payment_method_types[0]"), null);
  assert.equal(body.get("custom_text[terms_of_service_acceptance][message]"), CHECKOUT_TERMS_ACCEPTANCE_MESSAGE.en);
  sent.length = 0;
  await api.createCheckoutSession({ plan_id: "launch", price_id: PRICE_LAUNCH, client_reference_id: "xvc_ref_http_cus", expires_at: 1_900_000_000,
    customer: "cus_existing", metadata: { plan_id: "launch" }, success_url: "https://a.invalid/s", cancel_url: "https://a.invalid/c" });
  const bodyCus = new URLSearchParams(sent[0].body);
  assert.equal(bodyCus.get("customer"), "cus_existing");
  assert.equal(bodyCus.get("customer_update[name]"), "auto");
  assert.equal(bodyCus.get("customer_update[address]"), "auto");
  sent.length = 0;
  await api.createCheckoutSession({ plan_id: "launch", price_id: PRICE_LAUNCH, client_reference_id: "xvc_ref_http_fr", expires_at: 1_900_000_000,
    locale: "fr", metadata: { plan_id: "launch" }, success_url: "https://a.invalid/s", cancel_url: "https://a.invalid/c" });
  assert.equal(new URLSearchParams(sent[0].body).get("custom_text[terms_of_service_acceptance][message]"), CHECKOUT_TERMS_ACCEPTANCE_MESSAGE.fr);
});

// ------------------------------------------------------------------------------------------------ webhook : clé ou pas de clé
test("CGV 3 : CGV acceptées (consent.terms_of_service = \"accepted\") → clé délivrée, place prise, aucune action ni alerte", async () => {
  const x = await setup("accepted");
  try {
    const r = await upgrade(x.srv.url, "launch");
    assert.equal(r.ok, true, JSON.stringify(r));
    const form = checkoutSessionRequest(x.m.sessions[0].p).form;
    assert.equal(form["consent_collection[terms_of_service]"], "required");
    assert.equal(form["tax_id_collection[enabled]"], "true");
    const res = await post(x.hook, completed(x.m, 0, "sub_cgv_ok", { promotions: null, terms_of_service: "accepted" }));
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true, JSON.stringify(res.json));
    assert.equal(x.deliveries.length, 1, "une clé, envoyée par lien");
    assert.equal((await x.store.launchSeats()).held, 1);
    assert.equal((await x.store.operatorActions()).length, 0);
    assert.deepEqual(x.alerts, []);
    assert.doesNotMatch(JSON.stringify(res.json), KEY_RE);
  } finally { await x.srv.close(); }
});

const NOT_ACCEPTED: [string, unknown][] = [
  ["consent absent", undefined],
  ["consent null", null],
  ["terms_of_service null", { promotions: null, terms_of_service: null }],
  ["terms_of_service absent", { promotions: "opt_in" }],
  ["\"declined\"", { terms_of_service: "declined" }],
  ["\"ACCEPTED\" (casse)", { terms_of_service: "ACCEPTED" }],
  ["\"\"", { terms_of_service: "" }],
  ["true (pas une chaîne)", { terms_of_service: true }],
];
for (const [label, consent] of NOT_ACCEPTED) {
  test(`CGV 4 : ${label} → AUCUNE clé, statut clair, UNE action urgente + UNE alerte, sans doublon ; ni prélèvement ni remboursement automatique`, async () => {
    const x = await setup(`refused-${seq}-${label.replace(/[^a-z]/gi, "")}`);
    try {
      const r = await upgrade(x.srv.url, "launch");
      assert.equal(r.ok, true, JSON.stringify(r));
      const sub = `sub_cgv_no_${seq}`;
      const e = completed(x.m, 0, sub, consent);
      const res = await post(x.hook, e);
      assert.equal(res.status, 200, "200 : Stripe ne relance pas");
      assert.equal(res.json.ok, false);
      assert.equal(res.json.rejected, true);
      assert.equal(res.json.reason, "terms_not_accepted");
      assert.equal(res.json.status, "no_key_terms_not_accepted");
      assert.equal(x.deliveries.length, 0, "aucune clé");
      assert.doesNotMatch(JSON.stringify(res.json), KEY_RE);
      const s = await x.store.getSubscription({ pairing_code: r.pairing_code });
      assert.notEqual((s as { status?: string }).status, "active", JSON.stringify(s));
      const seats = await x.store.launchSeats();
      assert.equal(seats.held, 0, "aucune place prise");
      assert.equal(seats.reserved, 1, "place au prix de lancement gardée (2 jours ouvrés)");
      assert.ok(TERMS_NOT_ACCEPTED_OPTIONS.includes("stop_future_charges"));
      assert.equal(TERMS_NOT_ACCEPTED_SEAT_HOLD_BUSINESS_DAYS, 2);
      const acts = (await x.store.operatorActions()).filter((a) => a.kind === "review_terms_not_accepted");
      assert.equal(acts.length, 1);
      assert.equal(acts[0].reason, "terms_not_accepted");
      assert.equal(acts[0].priority, "urgent");
      assert.equal(acts[0].status, "pending");
      assert.equal(acts[0].subscription, sub);
      assert.deepEqual(acts[0].options, [...TERMS_NOT_ACCEPTED_OPTIONS]);
      assert.ok(OPERATOR_ACTION_DEADLINE_HOURS.review_terms_not_accepted > 0);
      assert.equal(x.alerts.length, 1);
      assert.match(x.alerts[0], /review_terms_not_accepted \(terms_not_accepted\)/);
      assert.match(x.alerts[0], /to do by hand/);
      const log = x.logs.find((l) => l.reason === "terms_not_accepted" && l.operator_alert !== true);
      assert.ok(log, JSON.stringify(x.logs));
      assert.equal(log!.status, "no_key_terms_not_accepted");
      // Même événement rejoué par Stripe → doublon, rien de plus.
      const again = await post(x.hook, e);
      assert.equal(again.status, 200);
      assert.equal(again.json.duplicate, true, JSON.stringify(again.json));
      // Autre événement pour la même session / le même abonnement → toujours pas de clé, ni nouvelle action, ni nouvelle alerte.
      const other = await post(x.hook, completed(x.m, 0, sub, consent));
      assert.equal(other.json.reason, "terms_not_accepted");
      assert.equal((await x.store.operatorActions()).filter((a) => a.kind === "review_terms_not_accepted").length, 1);
      assert.equal(x.alerts.length, 1, "pas d'alerte en double");
      assert.equal(x.deliveries.length, 0);
      // Aucun appel Stripe autre que la création de la session : ni remboursement, ni annulation, ni nouveau prélèvement.
      assert.deepEqual(x.m.calls.map((c) => c.op), ["createCheckoutSession"]);
    } finally { await x.srv.close(); }
  });
}

// ------------------------------------------------------------------------------------------------ point 10 (textes publics)
test("Point 10 : « dans la limite de 50 places (une par organisation) » partout ; plus de « 50 premières » / « first 50 »", () => {
  const files = ["README.md", "llms.txt", "llms-full.txt", "docs/TOOLS.md", "plans.json", "locales/fr.json", "locales/en.json", "src/plans.ts", "src/server.ts", "src/remote.ts"];
  for (const f of files) {
    const s = readFileSync(path.join(ROOT, f), "utf8");
    assert.doesNotMatch(s, /50 premi[eè]res organisations|first 50 (subscribing )?organi[sz]ations/i, f);
  }
  const fr = readFileSync(path.join(ROOT, "locales", "fr.json"), "utf8");
  const en = readFileSync(path.join(ROOT, "locales", "en.json"), "utf8");
  assert.match(fr, /dans la limite de 50 places \(une par organisation\)/);
  assert.match(en, /within the limit of 50 places \(one per organisation\)/);
  for (const f of ["README.md", "llms.txt", "llms-full.txt", "docs/TOOLS.md", "plans.json"]) {
    const s = readFileSync(path.join(ROOT, f), "utf8");
    assert.match(s, /dans la limite de 50 places \(une par organisation\)|within the limit of 50 places \(one per organisation\)/, f);
    assert.doesNotMatch(s, /Certigna/, f);
  }
});

// ------------------------------------------------------------------------------------------------ C1 : conversion d'essai
test("C1 : conversion d'essai sans CGV acceptées → pas de conversion, clé reste en essai, UNE action, UNE alerte, sans doublon", async () => {
  const x = await setup("c1-conversion-refusee");
  try {
    const trial = await x.store.createTrialKey({ days: 14, default_lang: "fr" });
    const before = await x.store.getSubscription({ api_key: trial.api_key });
    assert.equal((before as { status: string }).status, "trialing");
    const key_hash = hashSecret(trial.api_key);
    const sess = await x.m.api.createCheckoutSession({
      plan_id: "essentiel", price_id: PRICE_ESS, client_reference_id: "xvc_ref_conv_c1", expires_at: 1_900_000_000,
      customer: "cus_trial_c1", locale: "fr",
      metadata: { plan_id: "essentiel", price_id: PRICE_ESS, xvcache_origin: "server" },
      success_url: "https://a.invalid/s", cancel_url: "https://a.invalid/c",
    });
    await x.store.registerServerSession({
      session_id: sess.id, expires_at: new Date(sess.expires_at * 1000).toISOString(),
      plan_id: "essentiel", trial: false, purpose: "trial_conversion", key_hash,
    });
    const sub = "sub_conv_no_cgv";
    const e = completed(x.m, 0, sub, { promotions: null, terms_of_service: null });
    const res = await post(x.hook, e);
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.reason, "terms_not_accepted");
    assert.equal(res.json.status, "no_key_terms_not_accepted");
    const after = await x.store.getSubscription({ api_key: trial.api_key });
    assert.equal((after as { status: string }).status, "trialing", "la clé reste en essai");
    assert.equal((after as { expires_at?: string }).expires_at, (before as { expires_at?: string }).expires_at);
    assert.equal(x.deliveries.length, 0);
    const acts = (await x.store.operatorActions()).filter((a) => a.kind === "review_terms_not_accepted");
    assert.equal(acts.length, 1);
    assert.equal(acts[0].priority, "urgent");
    assert.equal(acts[0].status, "pending");
    assert.deepEqual(acts[0].options, [...TERMS_NOT_ACCEPTED_OPTIONS]);
    assert.ok(acts[0].options?.includes("stop_future_charges"));
    assert.equal(x.alerts.length, 1);
    assert.match(x.alerts[0], /review_terms_not_accepted \(terms_not_accepted\)/);
    const again = await post(x.hook, e);
    assert.equal(again.json.duplicate, true, JSON.stringify(again.json));
    const other = await post(x.hook, completed(x.m, 0, sub, { terms_of_service: "declined" }));
    assert.equal(other.json.reason, "terms_not_accepted");
    assert.equal((await x.store.operatorActions()).filter((a) => a.kind === "review_terms_not_accepted").length, 1);
    assert.equal(x.alerts.length, 1, "pas d'alerte en double");
    assert.equal((await x.store.getSubscription({ api_key: trial.api_key }) as { status: string }).status, "trialing");
    assert.deepEqual(x.m.calls.map((c) => c.op), ["createCheckoutSession"]);
  } finally { await x.srv.close(); }
});

test("C1 : conversion d'essai avec CGV acceptées → clé passée en abonnement actif", async () => {
  const x = await setup("c1-conversion-acceptee");
  try {
    const trial = await x.store.createTrialKey({ days: 14, default_lang: "fr" });
    const key_hash = hashSecret(trial.api_key);
    const sess = await x.m.api.createCheckoutSession({
      plan_id: "essentiel", price_id: PRICE_ESS, client_reference_id: "xvc_ref_conv_ok", expires_at: 1_900_000_000,
      customer: "cus_trial_ok",
      metadata: { plan_id: "essentiel", price_id: PRICE_ESS, xvcache_origin: "server" },
      success_url: "https://a.invalid/s", cancel_url: "https://a.invalid/c",
    });
    await x.store.registerServerSession({
      session_id: sess.id, expires_at: new Date(sess.expires_at * 1000).toISOString(),
      plan_id: "essentiel", trial: false, purpose: "trial_conversion", key_hash,
    });
    const res = await post(x.hook, completed(x.m, 0, "sub_conv_ok", { promotions: null, terms_of_service: "accepted" }));
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true, JSON.stringify(res.json));
    const after = await x.store.getSubscription({ api_key: trial.api_key });
    assert.equal((after as { status: string }).status, "active");
    assert.equal((await x.store.operatorActions()).filter((a) => a.kind === "review_terms_not_accepted").length, 0);
    assert.deepEqual(x.alerts, []);
  } finally { await x.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ C2 / C3 déjà couverts ci-dessus ; C4 : essai
test("C4 : TRIAL_LIVE reste false tant qu'aucune acceptation des CGV n'est enregistrée pour l'essai ; texte de la case préparé, non activé", () => {
  assert.equal(TRIAL_LIVE, false, "pas d'essai public sans acceptation enregistrée");
  assert.equal(TRIAL_TERMS_ACCEPTANCE_ENABLED, false, "la case d'essai n'est pas branchée");
  assert.equal(TRIAL_TERMS_ACCEPTANCE_MESSAGE.fr, "J'agis pour les besoins de mon activité professionnelle, mon organisation n'a pas déjà bénéficié d'un essai XVcache, et j'accepte les [conditions d'utilisation et de vente](https://xvcache.com/fr/conditions-utilisation/#cgv) de XVcache, dont l'article B5 bis (essai gratuit de 14 jours, sans carte, sans passage automatique au payant).");
  assert.equal(TRIAL_TERMS_ACCEPTANCE_MESSAGE.en, "I am acting for my business, my organisation has not already had an XVcache trial, and I accept the XVcache [Terms of Use and Terms of Sale](https://xvcache.com/terms/#terms-of-sale), including Article B5 bis (14-day free trial, no card, no automatic switch to a paid plan).");
  // Le texte n'est envoyé ni dans Checkout ni dans createTrial (non branché).
  const form = checkoutSessionRequest({
    plan_id: "launch", price_id: PRICE_LAUNCH, client_reference_id: "xvc_ref_c4", expires_at: 1_900_000_000,
    trial: true, locale: "fr", metadata: { plan_id: "launch" }, success_url: "https://a.invalid/s", cancel_url: "https://a.invalid/c",
  }).form;
  assert.equal(form["custom_text[terms_of_service_acceptance][message]"], CHECKOUT_TERMS_ACCEPTANCE_MESSAGE.fr);
  assert.notEqual(form["custom_text[terms_of_service_acceptance][message]"], TRIAL_TERMS_ACCEPTANCE_MESSAGE.fr);
  const src = readFileSync(path.join(ROOT, "src", "server-checkout.ts"), "utf8");
  assert.match(src, /async createTrial\(req: \{ pairing_code: string; email: string \}/);
  assert.doesNotMatch(src, /TRIAL_TERMS_ACCEPTANCE_MESSAGE/);
  assert.equal(TERMS_NOT_ACCEPTED_SEAT_HOLD_BUSINESS_DAYS, 2);
  assert.ok(TERMS_NOT_ACCEPTED_OPTIONS.includes("stop_future_charges"));
});


function expiredSession(m: Mock, i: number) {
  const e = clone(P3.p3_f0_checkout_server_launch);
  delete e._provenance;
  e.id = `evt_exp_cgv${++seq}`;
  e.type = "checkout.session.expired";
  e.created = Math.floor(Date.now() / 1000) + seq;
  const { p, s } = m.sessions[i];
  const o = e.data.object;
  o.id = s.id;
  o.client_reference_id = p.client_reference_id;
  o.subscription = null;
  o.payment_status = "unpaid";
  o.status = "expired";
  return e;
}

test("G7 : checkout_terminal ne libère pas la place pendant les 2 jours ouvrés ; ensuite la place peut être libérée", async () => {
  const x = await setup("g7-terms-hold");
  try {
    const r = await upgrade(x.srv.url, "launch");
    assert.equal(r.ok, true, JSON.stringify(r));
    const sub = `sub_cgv_g7_${seq}`;
    const res = await post(x.hook, completed(x.m, 0, sub, { terms_of_service: null }));
    assert.equal(res.json.reason, "terms_not_accepted");
    assert.equal((await x.store.launchSeats()).reserved, 1);

    const terminal = await post(x.hook, expiredSession(x.m, 0));
    assert.equal(terminal.status, 200, JSON.stringify(terminal.json));
    assert.equal((await x.store.launchSeats()).reserved, 1, "la place reste retenue malgré checkout.session.expired");

    const now = x.store.currentTime();
    const stillHeld = await x.store.releaseExpiredTermsHolds(addBusinessDaysParis(now, 1));
    assert.equal(stillHeld.released, 0);
    assert.equal((await x.store.launchSeats()).reserved, 1);

    const after = await x.store.releaseExpiredTermsHolds(addBusinessDaysParis(now, 2));
    assert.equal(after.released, 1);
    assert.equal((await x.store.launchSeats()).reserved, 0);
  } finally { await x.srv.close(); }
});
