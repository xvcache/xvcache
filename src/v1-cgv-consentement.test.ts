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
import { SubscriptionStore, type PendingKeyDelivery } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { signStripePayload, STRIPE_WEBHOOK_PATH } from "./stripe-webhook.js";
import { serverCheckoutBilling } from "./server-checkout.js";
import { checkoutSessionRequest, type StripeServerApi, type ServerCheckoutParams, type ServerCheckoutSession } from "./stripe-server-api.js";
import { stripeHttpServerApi } from "./stripe-key-config.js";
import type { PriceTable } from "./stripe-price-table.js";
import { CHECKOUT_CONSENT, TERMS_ACCEPTANCE_REQUIRED, TERMS_NOT_ACCEPTED_OPTIONS, OPERATOR_ACTION_DEADLINE_HOURS } from "./v1-rules.js";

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
test("CGV 1 : chaque session Checkout exige la case CGV et collecte le n° de TVA ; customer_update[name]=auto seulement avec un client existant", () => {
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
    assert.equal(r.form.customer, withCustomer ? "cus_existing" : undefined, label);
    // Rien d'autre n'est demandé en plus (pas de promotions, pas d'adresse imposée).
    assert.equal(Object.keys(r.form).filter((k) => k.startsWith("consent_collection")).length, 1, label);
    assert.equal(Object.keys(r.form).some((k) => k.startsWith("customer_update[address]") || k.startsWith("tax_id_collection[required]")), false, label);
  }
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
      assert.equal((await x.store.launchSeats()).held, 0, "aucune place prise");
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
