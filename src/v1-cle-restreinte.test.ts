/**
 * Clé restreinte rk_test (Julien 17h27, Mochi 17h26) — bac à sable uniquement ; c'est Julien qui crée la clé et la saisit
 * dans un champ sécurisé. Ici : AUCUNE clé réelle, AUCUN appel Stripe (fetch simulé). Écrit en TDD (tests AVANT le code).
 *  K1. clé restreinte configurée → jamais de repli sur sk_ / une autre clé complète, ni en secours ni en cas d'erreur ;
 *  K2. au démarrage : configuration ambiguë ou sk_ en mode restreint → refus de démarrer, diagnostic clair, clé jamais affichée ;
 *  K3. 403 / permission refusée → StripePermissionError (STRIPE_PERMISSION_DENIED), aucune relance, une seule action humaine
 *      (dédupliquée), état local cohérent, aucun secret dans les journaux ni les messages.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HostedWitness } from "./witness.js";
import { SubscriptionStore, type PendingKeyDelivery } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { signStripePayload, STRIPE_WEBHOOK_PATH } from "./stripe-webhook.js";
import { serverCheckoutBilling } from "./server-checkout.js";
import { StripeApiError, StripePermissionError, isTransientStripeError, type StripeServerApi } from "./stripe-server-api.js";
import { resolveStripeKey, stripeKeyStartupCheck, stripeHttpServerApi, STRIPE_RESTRICTED_KEY_ENVS, redactStripeSecrets } from "./stripe-key-config.js";
import type { PriceTable } from "./stripe-price-table.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Fake values with the right shape only (never real keys; built at runtime so no key-shaped literal sits in the sources).
const fake = (p: string) => `${p}_${"FAKE0NOTAKEY0".repeat(3)}`;
const RK = fake("rk_test");
const RK2 = fake("rk_test") + "x";
const SK = fake("sk_test");
const SECRET = "whsec_local_fake_not_a_secret";
const TABLE: PriceTable = { livemode: false, entries: [
  { plan_id: "essentiel", price_id: "price_ess_fake", lookup_key: "k-ess", amount: 2900, currency: "eur", interval: "month" },
  { plan_id: "launch", price_id: "price_launch_fake", lookup_key: "k-launch", amount: 1900, currency: "eur", interval: "month" },
] };
const noSecret = (s: string) => { assert.doesNotMatch(s, /(sk|rk)_(test|live)_[A-Za-z0-9]{6,}/, "no key in the text"); assert.ok(!s.includes("FAKE0NOTAKEY0"), "no key in the text"); };

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-rk-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

/** Simulated Stripe HTTP (no network): records the Authorization header used, answers per path. */
function fakeFetch(answer: (method: string, url: string) => { status: number; body: Record<string, unknown> }) {
  const calls: { method: string; path: string; auth: string; idem?: string }[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const h = new Headers(init?.headers);
    calls.push({ method: String(init?.method), path: u.pathname, auth: h.get("Authorization") ?? "", ...(h.get("Idempotency-Key") ? { idem: h.get("Idempotency-Key")! } : {}) });
    const a = answer(String(init?.method), u.pathname);
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { f, calls };
}
const PERM_403 = { status: 403, body: { error: { type: "invalid_request_error", code: "secret_key_required", message: `The provided key '${RK.slice(0, 12)}***${RK.slice(-4)}' does not have the required permissions for this endpoint on account 'acct_x'. Having the 'rak_refund_write' permission would allow this request to continue.` } } };

// ------------------------------------------------------------------------------------------------ K1/K2. configuration
test("K1 : clé restreinte seule → acceptée (source nommée, jamais la valeur) ; aucune clé → mode « none » (pas d'exécuteur)", () => {
  assert.deepEqual([...STRIPE_RESTRICTED_KEY_ENVS], ["XVCACHE_STRIPE_RESTRICTED_KEY", "STRIPE_RESTRICTED_KEY"]);
  const ok = resolveStripeKey({ XVCACHE_STRIPE_RESTRICTED_KEY: RK });
  assert.ok(ok.ok && ok.mode === "restricted");
  assert.deepEqual([ok.source, ok.livemode, ok.key === RK], ["XVCACHE_STRIPE_RESTRICTED_KEY", false, true]);
  const alias = resolveStripeKey({ STRIPE_RESTRICTED_KEY: RK });
  assert.ok(alias.ok && alias.mode === "restricted" && alias.source === "STRIPE_RESTRICTED_KEY");
  const none = resolveStripeKey({ XVCACHE_STRIPE_TEST_SECRET_KEY: SK });
  assert.ok(none.ok && none.mode === "none", "a full key alone is NEVER used by the product (no restricted mode → no executor)");
  const same = resolveStripeKey({ XVCACHE_STRIPE_RESTRICTED_KEY: RK, STRIPE_RESTRICTED_KEY: RK });
  assert.ok(same.ok && same.mode === "restricted", "the same value under both names is not ambiguous");
});

test("K2 : refus — sk_ dans la variable restreinte, deux clés restreintes différentes, une clé complète présente à côté, mode restreint sans clé, clé live ; diagnostic sans la clé", () => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ XVCACHE_STRIPE_RESTRICTED_KEY: SK }, /not_restricted/],
    [{ XVCACHE_STRIPE_RESTRICTED_KEY: RK, STRIPE_RESTRICTED_KEY: RK2 }, /ambiguous/],
    [{ XVCACHE_STRIPE_RESTRICTED_KEY: RK, XVCACHE_STRIPE_TEST_SECRET_KEY: SK }, /full_key_present:XVCACHE_STRIPE_TEST_SECRET_KEY/],
    [{ STRIPE_RESTRICTED_KEY: RK, SOME_OTHER_NAME: SK }, /full_key_present:SOME_OTHER_NAME/],
    [{ XVCACHE_STRIPE_KEY_MODE: "restricted" }, /missing/],
    [{ XVCACHE_STRIPE_KEY_MODE: "restricted", STRIPE_SECRET_KEY: SK }, /missing|full_key_present/],
    [{ XVCACHE_STRIPE_RESTRICTED_KEY: fake("rk_live") }, /live_key_refused/],
    [{ XVCACHE_STRIPE_RESTRICTED_KEY: "n'importe quoi" }, /not_restricted/],
  ];
  for (const [env, why] of cases) {
    const r = resolveStripeKey(env);
    assert.equal(r.ok, false, JSON.stringify(Object.keys(env)));
    if (r.ok) continue;
    assert.equal(r.error, "STRIPE_KEY_CONFIG_REFUSED");
    assert.match(r.reasons.join(" "), why);
    noSecret(r.diagnostic);
    assert.equal("key" in r, false, "a refused config carries no key at all");
    const s = stripeKeyStartupCheck(env);
    assert.equal(s.exit_code, 2);
    for (const l of s.lines) noSecret(l);
    assert.match(s.lines.join("\n"), /REFUSED|refus/i);
  }
  const fine = stripeKeyStartupCheck({ XVCACHE_STRIPE_RESTRICTED_KEY: RK });
  assert.equal(fine.exit_code, null);
  for (const l of fine.lines) noSecret(l);
  assert.equal(stripeKeyStartupCheck({}).exit_code, null);
});

test("K2 : le vrai binaire xvcache-remote refuse de démarrer (code 2) avec une sk_ en mode restreint, sans afficher la clé", async () => {
  const dir = await fs.mkdtemp(path.join(tmp, "bin-"));
  const r = spawnSync(process.execPath, [path.join(ROOT, "dist", "remote-server.js")], {
    cwd: dir, timeout: 20000, encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: dir, XVCACHE_REMOTE_DATA: dir, XVCACHE_OFFLINE: "1", XVCACHE_STRIPE_RESTRICTED_KEY: RK, XVCACHE_STRIPE_TEST_SECRET_KEY: SK },
  });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /full_key_present:XVCACHE_STRIPE_TEST_SECRET_KEY/);
  noSecret(r.stderr + r.stdout);
});

test("K1 : l'exécuteur HTTP n'utilise QUE la clé restreinte, même après une erreur (403, 401, 500, réseau) ; il refuse d'être construit avec une sk_", async () => {
  assert.throws(() => stripeHttpServerApi({ key: SK }), /restricted/);
  assert.throws(() => stripeHttpServerApi({ key: fake("rk_live") }), /live/);
  let n = 0;
  const { f, calls } = fakeFetch(() => {
    n++;
    if (n === 1) return PERM_403;
    if (n === 2) return { status: 401, body: { error: { type: "invalid_request_error", message: "Invalid API Key provided: rk_test_****KEY0" } } };
    if (n === 3) return { status: 500, body: { error: { type: "api_error" } } };
    return { status: 200, body: { id: "sub_ok", object: "subscription", livemode: false } };
  });
  const api = stripeHttpServerApi({ key: RK }, { fetch: f, baseUrl: "https://stripe.invalid" });
  for (let i = 0; i < 3; i++) await assert.rejects(api.stopTrialCharges("sub_k1"));
  await api.stopTrialCharges("sub_k1");
  assert.equal(calls.length, 4);
  for (const c of calls) assert.equal(c.auth, `Bearer ${RK}`, "always the restricted key, never a fallback");
});

// ------------------------------------------------------------------------------------------------ K3. 403
test("K3 : 403 → StripePermissionError typée STRIPE_PERMISSION_DENIED, non relancée, message sans secret", async () => {
  const { f } = fakeFetch(() => PERM_403);
  const api = stripeHttpServerApi({ key: RK }, { fetch: f, baseUrl: "https://stripe.invalid" });
  const e = await api.cancelTrialSubscription("sub_k3").then(() => null, (x: unknown) => x);
  assert.ok(e instanceof StripePermissionError, String(e));
  assert.ok(e instanceof StripeApiError);
  assert.deepEqual([e.code, e.status, e.method, e.path], ["STRIPE_PERMISSION_DENIED", 403, "DELETE", "/v1/subscriptions/:id"]);
  assert.equal(isTransientStripeError(e), false, "never retried");
  noSecret(e.message);
  noSecret(redactStripeSecrets(`x ${RK} y ${SK}`));
});

async function post(hook: string, e: unknown) {
  const raw = JSON.stringify(e);
  const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": signStripePayload(raw, SECRET) }, body: raw });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> };
}
async function tool(url: string, name: string, args: Record<string, unknown>, apiKey?: string): Promise<Record<string, any>> {
  const c = new Client({ name: "rk", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} } }));
  try {
    const r = await c.callTool({ name, arguments: args }) as { content: { type: string; text?: string }[] };
    return JSON.parse(r.content.filter((x) => x.type === "text").map((x) => x.text ?? "").join("\n") || "{}");
  } finally { await c.close(); }
}
async function setup(name: string, answer: (method: string, path: string) => { status: number; body: Record<string, unknown> }, o: { launchSeatsMax?: number } = {}) {
  const dataDir = path.join(tmp, name);
  await fs.mkdir(dataDir, { recursive: true });
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), undefined, { launchSeatsMax: o.launchSeatsMax, keyDeliveryTtlMs: 24 * 3600e3 });
  const witness = new HostedWitness({ dataDir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const alerts: string[] = [];
  const logs: Record<string, any>[] = [];
  const deliveries: PendingKeyDelivery[] = [];
  const keyDelivery = { deliver: (d: PendingKeyDelivery) => { deliveries.push(d); }, setPublicBaseUrl: () => {}, resume: async () => 0 } as any;
  const http = fakeFetch(answer);
  const api: StripeServerApi = stripeHttpServerApi({ key: RK }, { fetch: http.f, baseUrl: "https://stripe.invalid" });
  const billing = serverCheckoutBilling({ api, store, priceTable: TABLE, publicBaseUrl: "https://mcp.example.invalid", onOperatorAlert: (m) => alerts.push(m) });
  const srv = await startRemoteServer({
    store, witness, dataDir, port: 0, billing, stripeWebhookSecret: SECRET, billingTestMode: true, trialLive: true, billingLog: (l) => logs.push(l),
    stripePriceTable: TABLE, onOperatorAlert: (m) => alerts.push(m), keyDelivery, stripeServerApi: api, preventiveRetryIntervalMs: 0,
  });
  await srv.startup;
  return { store, srv, hook: srv.url.replace(/\/mcp$/, STRIPE_WEBHOOK_PATH), alerts, logs, deliveries, http };
}
const upgrade = (url: string, plan_id: string, extra: Record<string, unknown> = {}) =>
  tool(url, "request_upgrade", { plan_id, human_confirmed: true, consent_quote: "Oui, je souscris", lang: "fr", ...extra });
const permActions = async (store: SubscriptionStore) => (await store.operatorActions()).filter((a) => a.kind === "fix_stripe_permission");

test("K3 : essai refusé par Stripe (403 sur POST /v1/customers) → rien de créé, essai « échoué » (jamais en attente ni rejoué), UNE action humaine non urgente dédupliquée, une alerte, aucun secret", async () => {
  const x = await setup("k3-trial", () => PERM_403);
  try {
    const r1 = await upgrade(x.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" });
    assert.deepEqual([r1.code, r1.retryable, r1.stripe_error], ["BILLING_UNAVAILABLE", false, "STRIPE_PERMISSION_DENIED"], JSON.stringify(r1));
    assert.equal(r1.message_lang, "fr");
    const r2 = await upgrade(x.srv.url, "essentiel", { trial: true, email: "essai2@example.invalid" });
    assert.equal(r2.stripe_error, "STRIPE_PERMISSION_DENIED");
    assert.equal(x.http.calls.length, 2, "one call per request, no retry");
    const created = await x.store.trialCreations();
    assert.deepEqual(created.map((c) => c.state), ["failed", "failed"], "never pending: nothing to replay");
    const acts = await permActions(x.store);
    assert.equal(acts.length, 1, "ONE human action for the missing permission (deduplicated)");
    assert.deepEqual([acts[0].priority, acts[0].needs_human, acts[0].reason, acts[0].endpoint], ["high", true, "stripe_permission_denied", "POST /v1/customers"]);
    assert.equal(x.alerts.filter((m) => /STRIPE_PERMISSION_DENIED/.test(m)).length, 1, "one alert, not one per call");
    assert.ok(!x.alerts.some((m) => /URGENT/.test(m) && /fix_stripe_permission/.test(m)));
    assert.equal(x.deliveries.length, 0);
    for (const t of [...x.alerts, JSON.stringify(x.logs), JSON.stringify(r1), JSON.stringify(await x.store.operatorActions()), JSON.stringify(created)]) noSecret(t);
    assert.equal((await tool(x.srv.url, "get_subscription", { pairing_code: r1.pairing_code })).api_key ?? null, null);
  } finally { await x.srv.close(); }
});

test("K3 : session payante refusée (403 sur POST /v1/checkout/sessions) → réservation de lancement libérée, aucune session, erreur non relançable, aucune fuite", async () => {
  const x = await setup("k3-checkout", () => PERM_403, { launchSeatsMax: 2 });
  try {
    const r = await upgrade(x.srv.url, "launch");
    assert.deepEqual([r.code, r.retryable, r.stripe_error], ["BILLING_UNAVAILABLE", false, "STRIPE_PERMISSION_DENIED"], JSON.stringify(r));
    noSecret(JSON.stringify(r));
    assert.doesNotMatch(String(r.message_localized), /permission|rak_/i, "the client is never told internal details");
    const seats = await x.store.launchSeats();
    assert.equal(seats.held, 0, "the short reservation is released at once");
    assert.equal((await permActions(x.store)).length, 1);
    assert.equal((await permActions(x.store))[0].endpoint, "POST /v1/checkout/sessions");
  } finally { await x.srv.close(); }
});

test("K3 : action préventive refusée (403 sur POST /v1/subscriptions/:id) → pas de relance, l'action passe à un humain, l'action de permission n'est pas dupliquée, aucune clé dans l'alerte", async () => {
  const x = await setup("k3-preventive", (method, p) => {
    if (method === "POST" && p === "/v1/customers") return { status: 200, body: { id: "cus_k3", object: "customer", livemode: false } };
    if (method === "POST" && p === "/v1/subscriptions") return { status: 200, body: { id: "sub_k3", object: "subscription", status: "trialing", cancel_at_period_end: true, trial_end: Math.floor(Date.now() / 1000) + 14 * 86400, livemode: false } };
    return PERM_403;
  });
  try {
    const r = await upgrade(x.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" });
    assert.equal(r.ok, true, JSON.stringify(r));
    const pm = { id: "evt_k3_pm", object: "event", type: "payment_method.attached", livemode: false, created: Math.floor(Date.now() / 1000), data: { object: { id: "pm_k3", object: "payment_method", customer: "cus_k3", type: "card" } } };
    // The trial is scheduled from its creation: a card changes nothing (no call). Remove the scheduling (« Ne pas annuler »), then a card.
    const upd = { id: "evt_k3_upd", object: "event", type: "customer.subscription.updated", livemode: false, created: Math.floor(Date.now() / 1000) + 5,
      data: { object: { id: "sub_k3", object: "subscription", customer: "cus_k3", status: "trialing", cancel_at_period_end: false, cancel_at: null, trial_end: Math.floor(Date.now() / 1000) + 14 * 86400,
        metadata: { xvcache_origin: "server", plan_id: "essentiel" }, items: { data: [{ price: { id: "price_ess_fake" } }] } } } };
    await post(x.hook, upd);
    await post(x.hook, pm);
    await post(x.hook, { ...pm, id: "evt_k3_pm2" });
    const until = async (c: () => Promise<boolean>) => { for (let i = 0; i < 300; i++) { if (await c()) return; await new Promise((z) => setTimeout(z, 10)); } assert.fail("timeout"); };
    await until(async () => (await x.store.operatorActions()).some((a) => a.kind === "stop_trial_charges" && a.needs_human === true));
    const subCalls = x.http.calls.filter((c) => c.path === "/v1/subscriptions/sub_k3");
    assert.equal(subCalls.length, 1, "no retry after a 403");
    assert.equal((await permActions(x.store)).length, 1);
    assert.equal((await permActions(x.store))[0].endpoint, "POST /v1/subscriptions/:id");
    const st = (await x.store.operatorActions()).find((a) => a.kind === "stop_trial_charges")!;
    assert.match(String(st.error), /STRIPE_PERMISSION_DENIED/);
    assert.ok(x.alerts.some((m) => /STRIPE_PERMISSION_DENIED/.test(m) && m.includes("sub_k3")));
    for (const t of [...x.alerts, JSON.stringify(x.logs), JSON.stringify(await x.store.operatorActions())]) noSecret(t);
  } finally { await x.srv.close(); }
});

test("K4 : documentation — configuration de la clé (variable d'environnement seulement) et cas à rejouer par Mochi", async () => {
  const doc = await fs.readFile(path.join(ROOT, "docs", "STRIPE-V1-PRODUCTION.md"), "utf8");
  const s = doc.slice(doc.indexOf("### 2 duodecies"));
  assert.ok(s.length > 200, "section 2 duodecies");
  for (const w of ["XVCACHE_STRIPE_RESTRICTED_KEY", "STRIPE_PERMISSION_DENIED", "jamais", "Obsidian", "git", "rk_test", "refus de permission"]) assert.ok(s.includes(w), w);
});
