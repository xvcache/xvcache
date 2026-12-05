/**
 * 0.6.0 (préparation, non déployé) — POST /trial/start : démarrage de l'essai de 14 jours depuis le site.
 * Aucun appel réseau réel : faux fournisseur de facturation (même simulateur que les tests de création d'essai), e-mails simulés.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HostedWitness } from "./witness.js";
import { SubscriptionStore, type PendingKeyDelivery } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { serverCheckoutBilling } from "./server-checkout.js";
import { trialCustomerRequest, trialSubscriptionRequest, type StripeServerApi, type TrialSubscriptionParams, type TrialSubscriptionResult, type ServerCheckoutParams } from "./stripe-server-api.js";
import type { PriceTable } from "./stripe-price-table.js";
import { WEB_TRIAL_CONSENT_TEXTS, WEB_TRIAL_ACCEPTED_TEXTS, WEB_TRIAL_LIMITS, WEB_TRIAL_MAX_BODY, WEB_TRIAL_PATH, isWebTrialEmail, clientIp, WebTrialLimiter } from "./web-trial.js";

const SITE = "https://xvcache.com";
const TABLE: PriceTable = { livemode: false, entries: [
  { plan_id: "essentiel", price_id: "price_test_ess", lookup_key: "t-ess", amount: 2900, currency: "eur", interval: "month" },
  { plan_id: "launch", price_id: "price_test_launch", lookup_key: "t-launch", amount: 1900, currency: "eur", interval: "month" },
] };
const SECRET = "whsec_local_fake_not_a_secret";

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-web-trial-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

function fakeApi() {
  const subs = new Map<string, TrialSubscriptionResult>();
  const m = {
    trialCalls: [] as TrialSubscriptionParams[],
    async createCheckoutSession(p: ServerCheckoutParams) { return { id: "cs_test_x", url: "https://checkout.invalid/x", expires_at: p.expires_at }; },
    async createTrialSubscription(p: TrialSubscriptionParams): Promise<TrialSubscriptionResult> {
      m.trialCalls.push(p);
      const sk = trialSubscriptionRequest(p, "cus_test_1").idempotency_key!;
      void trialCustomerRequest;
      if (!subs.has(sk)) subs.set(sk, { customer: `cus_test_${subs.size + 1}`, subscription: `sub_test_${subs.size + 1}`, status: "trialing", cancel_at_period_end: true, trial_end: Math.floor(Date.now() / 1000) + 14 * 86400 });
      return { ...subs.get(sk)! };
    },
    async stopTrialInvoice() {}, async stopTrialCharges() {}, async cancelTrialSubscription() {},
  };
  return m;
}

async function setup(name: string, o: { open?: boolean; origins?: string[] } = {}) {
  const dataDir = path.join(tmp, name);
  await fs.mkdir(dataDir, { recursive: true });
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), undefined, { keyDeliveryTtlMs: 24 * 3600e3 });
  const witness = new HostedWitness({ dataDir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const deliveries: PendingKeyDelivery[] = [];
  const keyDelivery = { deliver: (d: PendingKeyDelivery) => { deliveries.push(d); }, setPublicBaseUrl: () => {}, resume: async () => 0 } as any;
  const api = fakeApi();
  const settled: string[] = [];
  const open = o.open !== false;
  const billing = open ? serverCheckoutBilling({ api: api as unknown as StripeServerApi, store, priceTable: TABLE, publicBaseUrl: "https://mcp.example.invalid" }) : undefined;
  const srv = await startRemoteServer({
    store, witness, dataDir, port: 0, trialLive: open, keyDelivery, billingTestMode: true, stripeWebhookSecret: SECRET, stripePriceTable: TABLE,
    ...(billing ? { billing, stripeServerApi: api as unknown as StripeServerApi } : {}), preventiveRetryIntervalMs: 0, onOperatorAlert: () => {},
    ...(o.origins ? { webTrialOrigins: o.origins } : {}), onWebTrialSettled: (x) => settled.push(x),
  });
  await srv.startup;
  const base = srv.url.replace(/\/mcp$/, "");
  const settle = async (n: number) => { for (let i = 0; i < 300 && settled.length < n; i++) await new Promise((r) => setTimeout(r, 10)); };
  return { base, store, deliveries, api, settled, settle, dataDir, close: async () => { await srv.close(); } };
}
type X = Awaited<ReturnType<typeof setup>>;
const post = (x: X, body: unknown, h: Record<string, string> = {}) => fetch(x.base + WEB_TRIAL_PATH, {
  method: "POST", headers: { "Content-Type": "application/json", Origin: SITE, ...h }, body: typeof body === "string" ? body : JSON.stringify(body),
});
const ok = { email: "marie@cabinet-dupont.example", lang: "fr", consent: true };

test("W1: e-mail validation is strict (format, length, no injection)", () => {
  for (const good of ["marie@cabinet.fr", "a.b+tag@sub.example.co.uk", "x_y@exemple.eu"]) assert.equal(isWebTrialEmail(good), true, good);
  for (const bad of ["", "marie", "marie@", "@cabinet.fr", "marie@cabinet", "ma rie@cabinet.fr", "marie@cabinet.fr, autre@x.fr", "marie@@cabinet.fr", "a..b@cabinet.fr", ".a@cabinet.fr", "a.@cabinet.fr", "<x>@cabinet.fr", "marie@cabinet.fr\r\nBcc: x@y.fr", `${"a".repeat(65)}@cabinet.fr`, `m@${"a".repeat(250)}.fr`, 12 as unknown as string]) assert.equal(isWebTrialEmail(bad), false, String(bad));
});

test("W2: the consent text is the one recorded; it is short enough for the stored quote and names no provider, no seller", () => {
  for (const l of ["fr", "en"] as const) {
    const t = `[web form] ${WEB_TRIAL_CONSENT_TEXTS[l]}`;
    assert.ok(t.length <= 500, `${l}: ${t.length}`);
    assert.doesNotMatch(WEB_TRIAL_CONSENT_TEXTS[l] + WEB_TRIAL_ACCEPTED_TEXTS[l], /RENO.?LINE|Stripe|Cloudflare|Certigna|Hetzner|OpenAI|Anthropic/i);
    assert.match(WEB_TRIAL_CONSENT_TEXTS[l], /14/);
  }
});

test("W3: CORS is closed — preflight only for the site origin; POST needs the site Origin and application/json", async () => {
  const x = await setup("cors");
  try {
    const pre = await fetch(x.base + WEB_TRIAL_PATH, { method: "OPTIONS", headers: { Origin: SITE, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), SITE);
    assert.equal(pre.headers.get("access-control-allow-methods"), "POST, OPTIONS");
    assert.equal(pre.headers.get("access-control-allow-headers"), "Content-Type");
    const evil = await fetch(x.base + WEB_TRIAL_PATH, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } });
    assert.equal(evil.status, 403);
    assert.equal(evil.headers.get("access-control-allow-origin"), null);
    const noOrigin = await fetch(x.base + WEB_TRIAL_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(ok) });
    assert.equal(noOrigin.status, 403);
    const evilPost = await post(x, ok, { Origin: "https://evil.example" });
    assert.equal(evilPost.status, 403);
    assert.equal(evilPost.headers.get("access-control-allow-origin"), null);
    const form = await post(x, "email=a%40b.fr&consent=true", { "Content-Type": "application/x-www-form-urlencoded" });
    assert.equal(form.status, 415);
    const get = await fetch(x.base + WEB_TRIAL_PATH, { headers: { Origin: SITE } });
    assert.equal(get.status, 405);
    assert.equal(x.api.trialCalls.length, 0);
    assert.equal(x.deliveries.length, 0);
  } finally { await x.close(); }
});

test("W4: malformed input is refused before anything is created (invalid JSON, big body, bad e-mail, no consent)", async () => {
  const x = await setup("input");
  try {
    assert.equal((await post(x, "{not json")).status, 400);
    assert.equal((await post(x, "[]")).status, 400);
    assert.equal((await post(x, JSON.stringify({ ...ok, pad: "x".repeat(WEB_TRIAL_MAX_BODY) }))).status, 413);
    const bad = await post(x, { ...ok, email: "pas-un-email" });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json() as any).error, "EMAIL_INVALID");
    const noConsent = await post(x, { ...ok, consent: false });
    assert.equal(noConsent.status, 400);
    assert.equal((await noConsent.json() as any).error, "CONSENT_REQUIRED");
    assert.equal((await post(x, { ...ok, consent: "true" })).status, 400);
    assert.equal(x.api.trialCalls.length, 0);
    assert.equal(x.deliveries.length, 0);
  } finally { await x.close(); }
});

test("W5: while the trial is closed (or billing is not wired) the answer is a neutral 503, whatever the address", async () => {
  const x = await setup("closed", { open: false });
  try {
    const a = await post(x, ok);
    const b = await post(x, { ...ok, email: "autre@cabinet.example" });
    assert.equal(a.status, 503);
    assert.equal(b.status, 503);
    assert.deepEqual(await a.json(), { ok: false, error: "TRIAL_CLOSED" });
    assert.equal(x.deliveries.length, 0);
  } finally { await x.close(); }
});

test("W6: happy path — 202 at once, trial created with the e-mail and the recorded consent, key link e-mailed, the key never in the response", async () => {
  const x = await setup("happy");
  try {
    const r = await post(x, ok);
    assert.equal(r.status, 202);
    const raw = await r.text();
    const j = JSON.parse(raw);
    assert.deepEqual(j, { ok: true, accepted: true, message: WEB_TRIAL_ACCEPTED_TEXTS.fr, lang: "fr" });
    assert.equal(r.headers.get("access-control-allow-origin"), SITE);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.doesNotMatch(raw, /xvc_|marie@|cabinet-dupont/);
    await x.settle(1);
    assert.deepEqual(x.settled, ["started"]);
    assert.equal(x.api.trialCalls.length, 1);
    assert.equal(x.api.trialCalls[0].email, "marie@cabinet-dupont.example");
    assert.equal(x.api.trialCalls[0].lang, "fr");
    assert.equal(x.deliveries.length, 1);
    assert.equal(x.deliveries[0].email, "marie@cabinet-dupont.example");
    const file = await fs.readFile(path.join(x.dataDir, "subscriptions.json"), "utf8");
    assert.ok(file.includes("[web form] Je veux démarrer l'essai gratuit de 14 jours"), "consent text recorded with the pairing");
    // English page → English consent text, English link e-mail language.
    const en = await post(x, { email: "john@firm.example", lang: "en", consent: true });
    assert.equal(en.status, 202);
    assert.equal((await en.json() as any).message, WEB_TRIAL_ACCEPTED_TEXTS.en);
    await x.settle(2);
    assert.equal(x.api.trialCalls[1].lang, "en");
    assert.ok((await fs.readFile(path.join(x.dataDir, "subscriptions.json"), "utf8")).includes("[web form] I want to start the 14-day free trial"));
  } finally { await x.close(); }
});

test("W7: no existence leak — an address that already has a trial gets the exact same answer and no second trial is created", async () => {
  const x = await setup("noleak");
  try {
    const first = await post(x, ok);
    const firstBody = await first.text();
    await x.settle(1);
    const again = await post(x, { ...ok, email: "MARIE@Cabinet-Dupont.example" });
    const againBody = await again.text();
    assert.equal(again.status, first.status);
    assert.equal(againBody, firstBody);
    await x.settle(2);
    assert.equal(x.api.trialCalls.length, 1, "no duplicate trial for the same address (case-insensitive)");
    assert.equal(x.deliveries.length, 1);
    const other = await post(x, { ...ok, email: "nouveau@cabinet.example" });
    assert.equal(await other.text(), firstBody);
    await x.settle(3);
    assert.equal(x.api.trialCalls.length, 2);
  } finally { await x.close(); }
});

test("W8: honeypot — same answer, nothing created", async () => {
  const x = await setup("honeypot");
  try {
    const r = await post(x, { ...ok, website: "https://spam.example" });
    assert.equal(r.status, 202);
    assert.deepEqual(await r.json(), { ok: true, accepted: true, message: WEB_TRIAL_ACCEPTED_TEXTS.fr, lang: "fr" });
    await new Promise((r2) => setTimeout(r2, 100));
    assert.equal(x.settled.length, 0);
    assert.equal(x.api.trialCalls.length, 0);
    assert.equal(x.deliveries.length, 0);
  } finally { await x.close(); }
});

test("W9: per-address-IP limit answers 429 with Retry-After after the hourly maximum; the per-e-mail limit is silent (same 202)", async () => {
  const x = await setup("limits");
  try {
    for (let i = 0; i < WEB_TRIAL_LIMITS.emailPerHour; i++) assert.equal((await post(x, ok)).status, 202);
    const silent = await post(x, ok);
    assert.equal(silent.status, 202, "per-e-mail limit must not reveal anything");
    for (let i = 0; i < WEB_TRIAL_LIMITS.ipPerHour - WEB_TRIAL_LIMITS.emailPerHour - 1; i++) assert.equal((await post(x, { ...ok, email: `u${i}@cabinet.example` })).status, 202);
    const limited = await post(x, { ...ok, email: "dernier@cabinet.example" });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
    assert.equal((await limited.json() as any).error, "RATE_LIMITED");
    await x.settle(1);
  } finally { await x.close(); }
});

test("W10: the store's own hourly cap still applies behind the route (no key, no trial beyond it)", async () => {
  const dataDir = path.join(tmp, "storecap");
  await fs.mkdir(dataDir, { recursive: true });
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), undefined, { trialSessionsPerHour: 1, keyDeliveryTtlMs: 24 * 3600e3 });
  const witness = new HostedWitness({ dataDir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const deliveries: PendingKeyDelivery[] = [];
  const api = fakeApi();
  const settled: string[] = [];
  const billing = serverCheckoutBilling({ api: api as unknown as StripeServerApi, store, priceTable: TABLE, publicBaseUrl: "https://mcp.example.invalid" });
  const srv = await startRemoteServer({ store, witness, dataDir, port: 0, trialLive: true, billing, billingTestMode: true, stripeWebhookSecret: SECRET, stripePriceTable: TABLE,
    stripeServerApi: api as unknown as StripeServerApi, keyDelivery: { deliver: (d: PendingKeyDelivery) => { deliveries.push(d); }, setPublicBaseUrl: () => {}, resume: async () => 0 } as any,
    preventiveRetryIntervalMs: 0, onOperatorAlert: () => {}, onWebTrialSettled: (o) => settled.push(o) });
  try {
    await srv.startup;
    const base = srv.url.replace(/\/mcp$/, "");
    const go = (email: string) => fetch(base + WEB_TRIAL_PATH, { method: "POST", headers: { "Content-Type": "application/json", Origin: SITE }, body: JSON.stringify({ email, lang: "fr", consent: true }) });
    assert.equal((await go("a@cabinet.example")).status, 202);
    assert.equal((await go("b@cabinet.example")).status, 202);
    for (let i = 0; i < 300 && settled.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(api.trialCalls.length, 1, "the second request is stopped by the store's cap");
    assert.equal(deliveries.length, 1);
  } finally { await srv.close(); }
});

test("W11: the origin list can be extended for a preview test, https only is enforced by the deployment parser", async () => {
  const x = await setup("origins", { origins: ["https://xvcache.com", "https://xvcache-preview.pages.dev"] });
  try {
    const pre = await fetch(x.base + WEB_TRIAL_PATH, { method: "OPTIONS", headers: { Origin: "https://xvcache-preview.pages.dev", "Access-Control-Request-Method": "POST" } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), "https://xvcache-preview.pages.dev");
  } finally { await x.close(); }
});

test("W12: client IP — the tunnel header is believed only when the hop is the local connector", () => {
  const mk = (remote: string, cf?: string) => ({ socket: { remoteAddress: remote }, headers: cf ? { "cf-connecting-ip": cf } : {} }) as any;
  assert.equal(clientIp(mk("127.0.0.1", "203.0.113.7")), "203.0.113.7");
  assert.equal(clientIp(mk("::ffff:127.0.0.1", "2001:db8::1")), "2001:db8::1");
  assert.equal(clientIp(mk("198.51.100.9", "203.0.113.7")), "198.51.100.9");
  assert.equal(clientIp(mk("127.0.0.1", "not an ip")), "127.0.0.1");
});

test("W13: limiter is a sliding window", () => {
  let t = 0;
  const l = new WebTrialLimiter(() => t);
  assert.equal(l.hit("k", 2, 1000), null);
  assert.equal(l.hit("k", 2, 1000), null);
  assert.equal(l.hit("k", 2, 1000), 1);
  t = 1001;
  assert.equal(l.hit("k", 2, 1000), null);
});

test("W14: existing routes and the MCP trial tool are unchanged (healthz, key page 404, checkout cancel)", async () => {
  const x = await setup("regress");
  try {
    assert.equal((await fetch(x.base + "/healthz")).status, 200);
    assert.equal((await fetch(x.base + "/key/jeton-invalide-test")).status, 404);
    assert.equal((await fetch(x.base + "/checkout/cancel")).status, 200);
    assert.equal((await fetch(x.base + "/trial/autre")).status, 404);
  } finally { await x.close(); }
});
