/**
 * Correctifs après la recette rk_test de 874dfee (Mochi, 24/11 18h06). Écrit en TDD (tests AVANT le code).
 * AUCUN appel Stripe : fetch simulé ; la forme de l'erreur 403 est recopiée de la recette (P5-stripe-appels.jsonl),
 * clé remplacée par une valeur factice construite à l'exécution.
 *  A. Un vrai 403 sur POST /v1/subscriptions (2e étape de la création d'essai) → STRIPE_PERMISSION_DENIED propagé jusqu'au
 *     client, aucune relance, UNE action humaine par endpoint, une alerte ; le client Stripe déjà créé n'est jamais supprimé :
 *     il est mémorisé et RÉUTILISÉ (même client, pas de doublon), sinon signalé à un humain ; le texte au client dit la vérité.
 *  B. TRIAL_PENDING en fr / en ; aucun autre message client ne reste en anglais seul.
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
import { STRIPE_WEBHOOK_PATH } from "./stripe-webhook.js";
import { serverCheckoutBilling } from "./server-checkout.js";
import { StripePermissionError, isTransientStripeError, type StripeServerApi } from "./stripe-server-api.js";
import { stripeHttpServerApi, redactStripeSecrets } from "./stripe-key-config.js";
import { CLIENT_ERROR_TEXTS, localizeClientError, TRIAL_PENDING_TEXTS, TRIAL_NOT_CREATED_CUSTOMER_KEPT_TEXTS } from "./v1-rules.js";
import { toolError } from "./errors.js";
import type { PriceTable } from "./stripe-price-table.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TAIL = "Wq7Z";
const RK = `rk_test_${"FAKE0NOTAKEY0".repeat(3)}${TAIL}`;
const SECRET = "whsec_local_fake_not_a_secret";
const TABLE: PriceTable = { livemode: false, entries: [
  { plan_id: "essentiel", price_id: "price_ess_fake", lookup_key: "k-ess", amount: 2900, currency: "eur", interval: "month" },
  { plan_id: "launch", price_id: "price_launch_fake", lookup_key: "k-launch", amount: 1900, currency: "eur", interval: "month" },
] };
/** The REAL 403 Stripe sent on POST /v1/subscriptions in the recette (P5-stripe-appels.jsonl l. 2), key replaced. */
const REAL_403_SUBSCRIPTIONS = { status: 403, body: { error: { type: "invalid_request_error", code: "more_permissions_required",
  message: `Permission denied. The provided key '${RK.slice(0, 8)}...${TAIL}' does not have the required permissions for this endpoint on account 'acct_1UfGjtCz8d2UHOH9'. Enabling Subscriptions Write ('subscription_write') permissions on this key would allow this request to continue. You can edit permissions at https://dashboard.stripe.com/acct_1UfGjtCz8d2UHOH9/apikeys.` } } };
const noSecret = (s: string) => {
  assert.doesNotMatch(s, /(sk|rk)_(test|live)_[A-Za-z0-9]{6,}/, "no key in the text");
  assert.ok(!s.includes("FAKE0NOTAKEY0"), "no key in the text");
  assert.ok(!s.includes(TAIL), "not even the last 4 characters Stripe echoes in its 403");
};

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-rk-fix-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

type Call = { method: string; path: string; form: Record<string, string>; idem?: string };
type Answer = (method: string, p: string, form: Record<string, string>) => { status: number; body: Record<string, unknown> };
/** Simulated Stripe HTTP: records each request (method, path, form, Idempotency-Key); the answer can be changed later. */
function fakeStripe(first: Answer) {
  const calls: Call[] = [];
  const box = { answer: first };
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const h = new Headers(init?.headers);
    const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
    calls.push({ method: String(init?.method), path: u.pathname, form, ...(h.get("Idempotency-Key") ? { idem: h.get("Idempotency-Key")! } : {}) });
    const a = box.answer(String(init?.method), u.pathname, form);
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { f, calls, box };
}
let cusSeq = 0;
const customerOk = () => ({ status: 200, body: { id: `cus_fix${++cusSeq}`, object: "customer", livemode: false } });
const subOk = (form: Record<string, string>) => ({ status: 200, body: { id: `sub_fix_${form.customer}_${cusSeq}`, object: "subscription", customer: form.customer, status: "trialing",
  cancel_at_period_end: true, trial_end: Math.floor(Date.now() / 1000) + 14 * 86400, created: Math.floor(Date.now() / 1000), livemode: false } });

async function tool(url: string, name: string, args: Record<string, unknown>, apiKey?: string): Promise<Record<string, any>> {
  const c = new Client({ name: "rkfix", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} } }));
  try {
    const r = await c.callTool({ name, arguments: args }) as { content: { type: string; text?: string }[] };
    return JSON.parse(r.content.filter((x) => x.type === "text").map((x) => x.text ?? "").join("\n") || "{}");
  } finally { await c.close(); }
}
async function setup(name: string, stripe: ReturnType<typeof fakeStripe>, o: { dataDir?: string } = {}) {
  const dataDir = o.dataDir ?? path.join(tmp, name);
  await fs.mkdir(dataDir, { recursive: true });
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), undefined, { keyDeliveryTtlMs: 24 * 3600e3 });
  const witness = new HostedWitness({ dataDir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const alerts: string[] = [];
  const logs: Record<string, any>[] = [];
  const deliveries: PendingKeyDelivery[] = [];
  const keyDelivery = { deliver: (d: PendingKeyDelivery) => { deliveries.push(d); }, setPublicBaseUrl: () => {}, resume: async () => 0 } as any;
  const api: StripeServerApi = stripeHttpServerApi({ key: RK }, { fetch: stripe.f, baseUrl: "https://stripe.invalid" });
  const billing = serverCheckoutBilling({ api, store, priceTable: TABLE, publicBaseUrl: "https://mcp.example.invalid", onOperatorAlert: (m) => alerts.push(m) });
  const srv = await startRemoteServer({
    store, witness, dataDir, port: 0, billing, stripeWebhookSecret: SECRET, billingTestMode: true, trialLive: true, billingLog: (l) => logs.push(l),
    stripePriceTable: TABLE, onOperatorAlert: (m) => alerts.push(m), keyDelivery, stripeServerApi: api, preventiveRetryIntervalMs: 0,
  });
  const startup = await srv.startup;
  return { store, srv, hook: srv.url.replace(/\/mcp$/, STRIPE_WEBHOOK_PATH), alerts, logs, deliveries, startup, dataDir };
}
const trial = (url: string, email: string, lang = "fr") =>
  tool(url, "request_upgrade", { plan_id: "essentiel", human_confirmed: true, consent_quote: lang === "fr" ? "Oui, je veux l'essai" : "Yes, start the trial", lang, trial: true, email });
const count = (calls: Call[], method: string, p: string) => calls.filter((c) => c.method === method && c.path === p).length;
const perm = async (store: SubscriptionStore) => (await store.operatorActions()).filter((a) => a.kind === "fix_stripe_permission");

// ----------------------------------------------------------------------------------------------------------- A. executor
test("A1 : exécuteur — le VRAI 403 de Stripe sur POST /v1/subscriptions reste StripePermissionError (étape 1, client créé joint), non relançable, sans secret", async () => {
  const s = fakeStripe((m, p) => (p === "/v1/customers" ? customerOk() : REAL_403_SUBSCRIPTIONS));
  const api = stripeHttpServerApi({ key: RK }, { fetch: s.f, baseUrl: "https://stripe.invalid" });
  const e = await api.createTrialSubscription({ plan_id: "essentiel", price_id: "price_ess_fake", email: "a@example.invalid", idempotency_key: "xvtrial_a1", trial_ref: "xvr_a1", lang: "fr" })
    .then(() => null, (x: unknown) => x) as any;
  assert.ok(e instanceof StripePermissionError, `the type is kept through the 2nd step: ${e}`);
  assert.deepEqual([e.code, e.status, e.method, e.path, e.stripeCode, e.step], ["STRIPE_PERMISSION_DENIED", 403, "POST", "/v1/subscriptions", "more_permissions_required", 1]);
  assert.match(String(e.customer), /^cus_fix\d+$/, "the customer Stripe already created is reported to the caller (never lost, never deleted)");
  assert.equal(isTransientStripeError(e), false);
  assert.equal(s.calls.length, 2, "one request per step, no retry");
  noSecret(e.message); noSecret(JSON.stringify(e));
});

test("A1 : exécuteur — un client connu est RÉUTILISÉ (aucun POST /v1/customers) ; l'expurgation couvre la forme « rk_test_...xxxx » de Stripe", async () => {
  const s = fakeStripe((m, p, form) => (p === "/v1/customers" ? customerOk() : subOk(form)));
  const api = stripeHttpServerApi({ key: RK }, { fetch: s.f, baseUrl: "https://stripe.invalid" });
  const r = await api.createTrialSubscription({ plan_id: "essentiel", price_id: "price_ess_fake", email: "a@example.invalid", idempotency_key: "xvtrial_a1b", trial_ref: "xvr_a1b", lang: "fr", customer: "cus_known" });
  assert.equal(r.customer, "cus_known");
  assert.equal(count(s.calls, "POST", "/v1/customers"), 0, "no second customer");
  assert.equal(s.calls[0].form.customer, "cus_known");
  noSecret(redactStripeSecrets(REAL_403_SUBSCRIPTIONS.body.error.message));
  noSecret(redactStripeSecrets(`key 'rk_test_***${TAIL}' and rk_live_...${TAIL}`));
});

// ------------------------------------------------------------------------------------------------- A. end to end (remote)
test("A2 : vrai 403 sur POST /v1/subscriptions → STRIPE_PERMISSION_DENIED au client, texte VRAI (fiche client conservée), UNE action + UNE alerte nommant le client orphelin, aucune suppression ; rejeu après correction de la clé → MÊME client, aucun doublon", async () => {
  const s = fakeStripe((m, p) => (p === "/v1/customers" ? customerOk() : REAL_403_SUBSCRIPTIONS));
  const x = await setup("a2", s);
  try {
    const r1 = await trial(x.srv.url, "Avocate@Example.invalid");
    assert.deepEqual([r1.code, r1.retryable, r1.stripe_error, r1.message_lang], ["BILLING_UNAVAILABLE", false, "STRIPE_PERMISSION_DENIED", "fr"], JSON.stringify(r1));
    assert.doesNotMatch(String(r1.message_localized), /rien n'a été créé/, "a Stripe customer exists: never say nothing was created");
    assert.equal(r1.message_localized, TRIAL_NOT_CREATED_CUSTOMER_KEPT_TEXTS.fr);
    assert.equal(r1.message_en, TRIAL_NOT_CREATED_CUSTOMER_KEPT_TEXTS.en);
    assert.doesNotMatch(String(r1.next_action), /nothing was created/i);
    assert.doesNotMatch(JSON.stringify(r1), /cus_/, "the Stripe customer id is for the operator, not the conversation");
    const orphan = (await x.store.trialCreations())[0].customer!;
    assert.match(orphan, /^cus_fix\d+$/, "the orphan customer is remembered on the intent");
    assert.equal((await x.store.trialCreations())[0].state, "failed", "never pending: a 403 is not replayed");

    // Same person, new attempt, key still wrong: the SAME customer is reused (no POST /v1/customers), still one action.
    const r2 = await trial(x.srv.url, "avocate@example.invalid");
    assert.equal(r2.stripe_error, "STRIPE_PERMISSION_DENIED");
    assert.equal(count(s.calls, "POST", "/v1/customers"), 1, "one Stripe customer only");
    assert.equal(count(s.calls, "POST", "/v1/subscriptions"), 2, "one call per request, never retried");
    assert.equal(s.calls.filter((c) => c.path === "/v1/subscriptions").every((c) => c.form.customer === orphan), true);
    assert.equal(s.calls.filter((c) => c.method === "DELETE").length, 0, "never deleted automatically");
    const acts = await perm(x.store);
    assert.equal(acts.length, 1, "ONE human action for this endpoint");
    assert.deepEqual([acts[0].endpoint, acts[0].priority, acts[0].needs_human, acts[0].occurrences], ["POST /v1/subscriptions", "high", true, 2]);
    assert.deepEqual(acts[0].orphan_customers, [orphan], "the human sees the orphan customer (kept, reused, never deleted)");
    const permAlerts = x.alerts.filter((m) => /STRIPE_PERMISSION_DENIED/.test(m));
    assert.equal(permAlerts.length, 1, "one alert, not one per call");
    assert.ok(permAlerts[0].includes(orphan) && /orphan/i.test(permAlerts[0]) && /never deleted/i.test(permAlerts[0]), permAlerts[0]);
    assert.doesNotMatch(permAlerts[0], /nothing was created/, "the alert tells the truth too");
    assert.ok(!x.alerts.some((m) => /URGENT/.test(m)));
    assert.equal(x.deliveries.length, 0);

    // Julien fixes the key (Subscriptions Write): a new attempt reuses the same customer, the trial starts, one key sent.
    s.box.answer = (m, p, form) => (p === "/v1/customers" ? customerOk() : subOk(form));
    const r3 = await trial(x.srv.url, "avocate@example.invalid");
    assert.equal(r3.ok, true, JSON.stringify(r3));
    assert.equal(count(s.calls, "POST", "/v1/customers"), 1, "still ONE Stripe customer");
    const last = s.calls[s.calls.length - 1];
    assert.deepEqual([last.path, last.form.customer], ["/v1/subscriptions", orphan]);
    const tcs = await x.store.trialCreations();
    assert.deepEqual(tcs.map((c) => c.state), ["failed", "failed", "created"]);
    assert.equal(tcs[2].customer, orphan);
    assert.equal(x.deliveries.length, 1);
    const after = (await perm(x.store))[0];
    assert.deepEqual(after.orphan_customers ?? [], [], "reused → no longer an orphan");
    // Another person never gets that customer.
    const r4 = await trial(x.srv.url, "autre@example.invalid");
    assert.equal(r4.ok, true);
    assert.equal(count(s.calls, "POST", "/v1/customers"), 2);
    assert.notEqual(s.calls[s.calls.length - 1].form.customer, orphan);
    for (const t of [...x.alerts, JSON.stringify(x.logs), JSON.stringify(r1), JSON.stringify(r2), JSON.stringify(await x.store.operatorActions()), JSON.stringify(tcs)]) noSecret(t);
  } finally { await x.srv.close(); }
});

test("A3 : 403 sur POST /v1/subscriptions au REJEU (après un 429) → même traitement : pas de relance, une action, client réutilisé au rejeu sans second POST /v1/customers", async () => {
  let n = 0;
  const s = fakeStripe((m, p) => (p === "/v1/customers" ? customerOk() : (n++ === 0 ? { status: 429, body: { error: { type: "invalid_request_error", code: "rate_limit", message: "Too many requests" } } } : REAL_403_SUBSCRIPTIONS)));
  const x = await setup("a3", s);
  const r = await trial(x.srv.url, "a3@example.invalid");
  assert.equal(r.code, "TRIAL_PENDING");
  const tc = (await x.store.trialCreations())[0];
  assert.match(String(tc.customer), /^cus_fix\d+$/, "the customer is remembered from the first attempt");
  await x.srv.close();
  const y = await setup("a3", s, { dataDir: x.dataDir });
  try {
    assert.equal(count(s.calls, "POST", "/v1/customers"), 1, "the replay reuses the known customer");
    assert.equal(count(s.calls, "POST", "/v1/subscriptions"), 2);
    assert.equal((await y.store.trialCreations())[0].state, "failed");
    const acts = await perm(y.store);
    assert.equal(acts.length, 1);
    assert.deepEqual(acts[0].orphan_customers, [tc.customer]);
    assert.equal(y.alerts.filter((m) => /STRIPE_PERMISSION_DENIED/.test(m)).length, 1);
    const sub = await tool(y.srv.url, "get_subscription", { pairing_code: r.pairing_code });
    assert.equal(sub.ok, false);
    noSecret(JSON.stringify(sub));
  } finally { await y.srv.close(); }
});

test("A4 : autre refus définitif sur POST /v1/subscriptions (400) → client orphelin signalé à un humain (action claire, jamais de suppression), texte vrai ; un nouvel essai de la même personne le réutilise et clôt l'action", async () => {
  const s = fakeStripe((m, p) => (p === "/v1/customers" ? customerOk() : { status: 400, body: { error: { type: "invalid_request_error", code: "resource_missing", message: "No such price: 'price_ess_fake'" } } }));
  const x = await setup("a4", s);
  try {
    const r = await trial(x.srv.url, "a4@example.invalid", "en");
    assert.deepEqual([r.code, r.message_lang, r.message_localized], ["BILLING_UNAVAILABLE", "en", TRIAL_NOT_CREATED_CUSTOMER_KEPT_TEXTS.en]);
    assert.equal(r.stripe_error, undefined);
    const orphan = (await x.store.trialCreations())[0].customer!;
    const oa = (await x.store.operatorActions()).filter((a) => a.kind === "stripe_orphan_customer");
    assert.equal(oa.length, 1);
    assert.deepEqual([oa[0].customer, oa[0].priority, oa[0].needs_human, oa[0].status], [orphan, "normal", true, "pending"]);
    assert.ok(!(oa[0].options ?? []).join(" ").match(/^delete/i), "no automatic deletion");
    assert.ok(x.alerts.some((m) => m.includes(orphan) && /orphan/i.test(m)), "the human is told");
    assert.equal(s.calls.filter((c) => c.method === "DELETE").length, 0);
    s.box.answer = (m, p, form) => (p === "/v1/customers" ? customerOk() : subOk(form));
    const r2 = await trial(x.srv.url, "a4@example.invalid", "en");
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(count(s.calls, "POST", "/v1/customers"), 1, "same customer reused");
    const closed = (await x.store.operatorActions()).find((a) => a.kind === "stripe_orphan_customer")!;
    assert.deepEqual([closed.status, closed.closed_by], ["executed", "customer_reused"]);
  } finally { await x.srv.close(); }
});

test("A5 : 403 sur POST /v1/customers (1re étape) → texte « rien n'a été créé » toujours exact, aucune fiche orpheline", async () => {
  const s = fakeStripe(() => ({ status: 403, body: { error: { type: "invalid_request_error", code: "more_permissions_required", message: `Permission denied. The provided key '${RK.slice(0, 8)}...${TAIL}' does not have the required permissions.` } } }));
  const x = await setup("a5", s);
  try {
    const r = await trial(x.srv.url, "a5@example.invalid");
    assert.deepEqual([r.stripe_error, r.message_lang], ["STRIPE_PERMISSION_DENIED", "fr"]);
    assert.match(String(r.message_localized), /rien n'a été créé/);
    assert.equal((await x.store.trialCreations())[0].customer, undefined);
    assert.deepEqual((await perm(x.store))[0].orphan_customers ?? [], []);
    for (const t of [...x.alerts, JSON.stringify(r)]) noSecret(t);
  } finally { await x.srv.close(); }
});

// ----------------------------------------------------------------------------------------------------------- B. language
test("B1 : TRIAL_PENDING répond dans la langue du client (fr / en), message_en conservé", async () => {
  const s = fakeStripe((m, p) => (p === "/v1/customers" ? customerOk() : { status: 503, body: { error: { type: "api_error", message: "unavailable" } } }));
  const x = await setup("b1", s);
  try {
    const fr = await trial(x.srv.url, "b1fr@example.invalid", "fr");
    assert.deepEqual([fr.code, fr.message_lang, fr.message_localized, fr.message_en], ["TRIAL_PENDING", "fr", TRIAL_PENDING_TEXTS.fr, TRIAL_PENDING_TEXTS.en]);
    const en = await trial(x.srv.url, "b1en@example.invalid", "en");
    assert.deepEqual([en.code, en.message_lang, en.message_localized], ["TRIAL_PENDING", "en", TRIAL_PENDING_TEXTS.en]);
  } finally { await x.srv.close(); }
});

test("B2 : aucun message client en anglais seul — chaque toolError des fichiers côté client est localisé ou a sa traduction fr", async () => {
  const norm = (t: string) => t.replace(/\$\{[^}]*\}/g, "{}").replace(/\{\d+\}/g, "{}");
  const known = new Set(CLIENT_ERROR_TEXTS.map((t) => norm(t.en)));
  const missing: string[] = [];
  for (const f of ["src/plans.ts", "src/remote.ts", "src/subscriptions.ts"]) {
    const src = readFileSync(path.join(ROOT, f), "utf8");
    const re = /toolError\(\s*"([A-Z_]+)",/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      // The whole call (balanced parentheses).
      let i = m.index + "toolError".length, depth = 0, end = i;
      for (; end < src.length; end++) { const ch = src[end]; if (ch === "(") depth++; else if (ch === ")") { depth--; if (depth === 0) break; } }
      const call = src.slice(m.index, end + 1);
      const msg = /^toolError\(\s*"[A-Z_]+",([\s\S]*?),\s*(true|false)\s*,/.exec(call)?.[1] ?? "";
      // Already localized at the call (its own fr / en texts): nothing to translate.
      if (/localizedMessage\(|consentRequiredMessage\(|message_localized|\bfr \?/.test(call)) continue;
      assert.doesNotMatch(msg, /_TEXTS/, `${f}: ${m[1]} uses a fr/en text table but returns only its English version`);
      const lits = [...msg.matchAll(/"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)].map((x) => x[1] ?? x[2]);
      assert.ok(lits.length, `${f}: ${m[1]} — message not understood: ${msg}`);
      for (const l of lits) if (!known.has(norm(l))) missing.push(`${f} ${m[1]}: ${l}`);
    }
  }
  assert.deepEqual(missing, [], "every client message has a French version");
  for (const t of CLIENT_ERROR_TEXTS) {
    assert.ok(t.fr && t.fr !== t.en, `fr text for: ${t.en}`);
    assert.deepEqual([...t.en.matchAll(/\{\d+\}/g)].map((x) => x[0]).sort(), [...t.fr.matchAll(/\{\d+\}/g)].map((x) => x[0]).sort(), `same placeholders: ${t.en}`);
  }
});

test("B3 : localizeClientError — fr pour un client français (valeurs reprises), en inchangé, déjà localisé jamais retouché", () => {
  const e = toolError("PAYMENT_REQUIRED", "The subscription is past_due.", false, "x");
  const fr = localizeClientError(e, "fr");
  assert.deepEqual([fr.message_lang, fr.message_en], ["fr", "The subscription is past_due."]);
  assert.match(String(fr.message_localized), /past_due/);
  assert.notEqual(fr.message_localized, e.message_localized);
  const en = localizeClientError(e, "en");
  assert.deepEqual([en.message_lang, en.message_localized], ["en", "The subscription is past_due."]);
  const already = { ...toolError("BILLING_UNAVAILABLE", "x", false, "y"), message_localized: "déjà", message_lang: "fr", message_en: "x" };
  assert.equal(localizeClientError(already as any, "en").message_localized, "déjà");
});

test("B3 : bout en bout — clé inconnue (lang=fr), lien de clé indisponible, appairage inconnu : réponses en français", async () => {
  const s = fakeStripe((m, p, form) => (p === "/v1/customers" ? customerOk() : subOk(form)));
  const x = await setup("b3", s);
  try {
    const bad = await tool(x.srv.url, "certify_hash", { items: [{ sha256: "a".repeat(64) }], lang: "fr" }, "xvc_" + "0".repeat(40));
    assert.deepEqual([bad.code, bad.message_lang], ["INVALID_KEY", "fr"], JSON.stringify(bad));
    const hash = await tool(x.srv.url, "certify_hash", { items: [{ sha256: "zz" }], lang: "fr" }, "xvc_" + "0".repeat(40));
    assert.deepEqual([hash.code, hash.message_lang], ["HASH_INVALID", "fr"]);
    const r = await trial(x.srv.url, "b3@example.invalid", "fr");
    assert.equal(r.ok, true);
    const again = await tool(x.srv.url, "resend_key_link", { pairing_code: r.pairing_code });
    assert.equal(again.message_lang ?? "fr", "fr", JSON.stringify(again));
  } finally { await x.srv.close(); }
});

test("B4 : documentation — la liste de Sophie contient TRIAL_PENDING et le texte « fiche client conservée »", async () => {
  const doc = await fs.readFile(path.join(ROOT, "docs", "STRIPE-V1-PRODUCTION.md"), "utf8");
  const sec = doc.slice(doc.indexOf("### 2 terdecies"));
  assert.ok(doc.includes("### 2 terdecies"), "section 2 terdecies");
  for (const s of ["TRIAL_PENDING_TEXTS", "TRIAL_NOT_CREATED_CUSTOMER_KEPT_TEXTS", "CLIENT_ERROR_TEXTS", "orphan", "cus_", "more_permissions_required"]) assert.ok(sec.includes(s), s);
});
