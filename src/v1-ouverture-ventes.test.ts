/**
 * 0.5.0 (Julien 03/12/2026 22h08 « ouvre les vannes ») : ouverture des ventes décidée au déploiement par
 * XVCACHE_PAYMENT_LIVE / XVCACHE_TRIAL_LIVE (fermées par défaut), facturation serverCheckoutBilling branchée seulement si
 * toutes les conditions sont réunies. Aucun appel réseau réel : API Stripe simulée par fetch.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SubscriptionStore } from "./subscriptions.js";
import { resolveSalesWiring } from "./sales-wiring.js";
import { setSalesFlags } from "./sales-flags.js";
import { getOffer, listPlans, isPaymentLive } from "./plans.js";
import { TRIAL_LIVE } from "./v1-rules.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const LIVE_KEY = "rk_live_" + "FakeLiveKeyForTests050".padEnd(24, "x");
let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-050-")); });
after(async () => { setSalesFlags({}); await fs.rm(tmp, { recursive: true, force: true }); });

async function table(livemode: boolean): Promise<string> {
  const f = path.join(tmp, `prices-${livemode}.json`);
  await fs.writeFile(f, JSON.stringify({ livemode, entries: [
    { plan_id: "essentiel", price_id: "price_ess050", amount: 2900, currency: "eur", interval: "month" },
    { plan_id: "launch", price_id: "price_launch050", amount: 1900, currency: "eur", interval: "month" },
  ] }));
  return f;
}
async function store(name: string) {
  const dir = path.join(tmp, name);
  await fs.mkdir(dir, { recursive: true });
  return new SubscriptionStore(path.join(dir, "subscriptions.json"), undefined, { launchSeatsMax: 50 });
}

test("0.5.0 branchement : fermé par défaut ; ouvert seulement si XVCACHE_PAYMENT_LIVE=true + clé restreinte live autorisée + table live + webhook + e-mail réel + URL https", async () => {
  const tLive = await table(true);
  const st = await store("wiring");
  const load = (await import("./stripe-price-table.js")).loadStripePriceTableFile(tLive);
  const base = { XVCACHE_STRIPE_RESTRICTED_KEY: LIVE_KEY, XVCACHE_STRIPE_ALLOW_LIVE_KEY: "1" };
  const full = { ...base, XVCACHE_PAYMENT_LIVE: "true" };
  const args = (env: Record<string, string>, o: { keyEmailReal?: boolean; webhook?: string | undefined; pt?: typeof load } = {}) =>
    resolveSalesWiring({ env, store: st, priceTable: o.pt ?? load, webhookSecret: "webhook" in o ? o.webhook : "whsec_fake", keyEmailReal: o.keyEmailReal ?? true, publicBaseUrl: "https://mcp.xvcache.com" });
  // défaut : rien
  let w = args(base);
  assert.equal(w.billing, undefined); assert.equal(w.paymentLive, false); assert.equal(w.trialLive, false);
  assert.match(w.lines.join("\n"), /XVCACHE_PAYMENT_LIVE is not "true"/);
  // pas de clé
  w = args({ XVCACHE_PAYMENT_LIVE: "true" });
  assert.equal(w.billing, undefined); assert.match(w.lines.join("\n"), /no restricted Stripe key/);
  // clé live sans le drapeau : refusée
  w = args({ XVCACHE_PAYMENT_LIVE: "true", XVCACHE_STRIPE_RESTRICTED_KEY: LIVE_KEY });
  assert.equal(w.billing, undefined); assert.match(w.lines.join("\n"), /refused/);
  // e-mail en outbox : pas de vente
  w = args(full, { keyEmailReal: false });
  assert.equal(w.billing, undefined); assert.match(w.lines.join("\n"), /real key email/);
  // webhook absent
  w = args(full, { webhook: undefined });
  assert.equal(w.billing, undefined); assert.match(w.lines.join("\n"), /STRIPE_WEBHOOK_SECRET/);
  // table de test avec clé live
  const tTest = (await import("./stripe-price-table.js")).loadStripePriceTableFile(await table(false));
  w = args(full, { pt: tTest });
  assert.equal(w.billing, undefined); assert.match(w.lines.join("\n"), /livemode/);
  // tout réuni
  w = args(full);
  assert.ok(w.billing, w.lines.join("\n")); assert.equal(w.billing!.serverSessions, true); assert.equal(w.livemode, true);
  assert.equal(w.paymentLive, true); assert.equal(w.trialLive, false, "essai fermé tant que XVCACHE_TRIAL_LIVE n'est pas true");
  assert.equal(isPaymentLive(), true);
  assert.equal((getOffer({ lang: "fr" }) as any).payment_live, true);
  assert.equal((listPlans({ lang: "fr" }) as any).payment_live, true);
  assert.doesNotMatch(JSON.stringify(getOffer({ lang: "en" })), /No payment can be made at this stage/);
  // essai
  w = args({ ...full, XVCACHE_TRIAL_LIVE: "true" });
  assert.equal(w.trialLive, true);
  assert.equal(TRIAL_LIVE, false, "la constante du code reste false");
  // essai demandé mais ventes fermées : rien
  w = args({ ...base, XVCACHE_TRIAL_LIVE: "true" });
  assert.equal(w.trialLive, false);
  for (const l of w.lines) assert.ok(!l.includes(LIVE_KEY), "jamais la clé dans les lignes");
  setSalesFlags({});
  assert.equal(isPaymentLive(), false);
});


const text = (res: unknown): string => ((res as { content: { type: string; text?: string }[] }).content.find((c) => c.type === "text")?.text) ?? "";
async function tool(url: string, name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const c = new Client({ name: "050", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(url)));
  try { return JSON.parse(text(await c.callTool({ name, arguments: args })) || "{}"); } finally { await c.close(); }
}

/** Faux Stripe : enregistre les requêtes, répond avec des objets plausibles (livemode true). */
function fakeStripe() {
  const calls: { method: string; path: string; form: URLSearchParams }[] = [];
  let n = 0;
  const f = (async (input: any, init?: any) => {
    const url = new URL(String(input));
    const form = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
    calls.push({ method: init?.method ?? "GET", path: url.pathname, form });
    n++;
    const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
    if (url.pathname === "/v1/checkout/sessions") return json({ id: `cs_live_fake050_${n}`, object: "checkout.session", url: `https://checkout.stripe.com/c/pay/cs_live_fake050_${n}`, expires_at: Math.floor(Date.now() / 1000) + 1800, livemode: true });
    if (url.pathname === "/v1/customers") return json({ id: `cus_fake050_${n}`, object: "customer", livemode: true });
    if (url.pathname === "/v1/subscriptions") return json({ id: `sub_fake050_${n}`, object: "subscription", status: "trialing", cancel_at_period_end: true, trial_end: Math.floor(Date.now() / 1000) + 14 * 86400, livemode: true });
    return json({ id: "x", livemode: true });
  }) as typeof fetch;
  return { f, calls };
}

test("0.5.0 bout en bout (simulé) : request_upgrade payé → checkout_url Stripe ; success_url /checkout/done, cancel_url /checkout/cancel ; essai → démarré sans page de paiement", async () => {
  const tLive = await table(true);
  const st = await store("e2e");
  const load = (await import("./stripe-price-table.js")).loadStripePriceTableFile(tLive);
  const mock = fakeStripe();
  const w = resolveSalesWiring({ env: { XVCACHE_PAYMENT_LIVE: "true", XVCACHE_TRIAL_LIVE: "true", XVCACHE_STRIPE_RESTRICTED_KEY: LIVE_KEY, XVCACHE_STRIPE_ALLOW_LIVE_KEY: "1" },
    store: st, priceTable: load, webhookSecret: "whsec_fake", keyEmailReal: true, publicBaseUrl: "https://mcp.xvcache.com", fetch: mock.f });
  assert.ok(w.billing && w.trialLive, w.lines.join("\n"));
  const { requestUpgradeFlow } = await import("./plans.js");
  const { HostedWitness } = await import("./witness.js");
  const { startRemoteServer } = await import("./remote.js");
  const dir = path.join(tmp, "e2e");
  const witness = new HostedWitness({ dataDir: dir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const srv = await startRemoteServer({ store: st, witness, dataDir: dir, port: 0, billing: w.billing, trialLive: w.trialLive, publicBaseUrl: "https://mcp.xvcache.com" });
  try {
    const paid = await tool(srv.url, "request_upgrade", { plan_id: "launch", lang: "fr", human_confirmed: true, consent_quote: "Oui, je souscris", price_shown_eur_excl_vat: 19 });
    assert.equal(paid.ok, true, JSON.stringify(paid));
    assert.match(String(paid.checkout_url), /^https:\/\/checkout\.stripe\.com\//);
    const cs = mock.calls.find((c) => c.path === "/v1/checkout/sessions")!;
    assert.ok(cs, "session créée par le serveur");
    assert.equal(cs.form.get("success_url"), "https://mcp.xvcache.com/checkout/done?session_id={CHECKOUT_SESSION_ID}");
    assert.equal(cs.form.get("cancel_url"), "https://mcp.xvcache.com/checkout/cancel");
    assert.equal(cs.form.get("line_items[0][price]"), "price_launch050");
    const offer = await tool(srv.url, "get_offer", { lang: "fr" });
    assert.equal(offer.payment_live, true);
    assert.ok(offer.trial, "essai annoncé quand XVCACHE_TRIAL_LIVE=true");
    const trial = await tool(srv.url, "request_upgrade", { trial: true, lang: "fr", human_confirmed: true, consent_quote: "Oui, je veux l'essai", email: "essai050@example.com" });
    assert.equal(trial.ok, true, JSON.stringify(trial));
    assert.equal(trial.checkout_url, null, "essai sans page de paiement");
    assert.ok(mock.calls.some((c) => c.path === "/v1/subscriptions"), "abonnement d'essai créé par l'API");
  } finally { await srv.close(); setSalesFlags({}); }
});

type Proc = { child: ChildProcess; url: string; log: string[] };
async function startServer(name: string, extra: Record<string, string>): Promise<Proc> {
  const dir = path.join(tmp, name);
  await fs.mkdir(dir, { recursive: true });
  const parent = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => !/STRIPE|sk_(test|live)_|rk_(test|live)_/.test(k) && !/^\s*(sk|rk)_(test|live)_/.test(v ?? ""))) as Record<string, string>;
  const env: Record<string, string> = { ...parent, XVCACHE_REMOTE_HOST: "127.0.0.1", XVCACHE_REMOTE_PORT: "0", XVCACHE_REMOTE_DATA: dir,
    XVCACHE_PUBLIC_URL: "https://mcp.xvcache.com", XVCACHE_OTS: "off", XVCACHE_TSA_PROVIDER: "qualified", XVCACHE_TSA_URL: "http://127.0.0.1:9/tsr",
    XVCACHE_TSA_USER: "fake-user", XVCACHE_TSA_PASSWORD: "fake-pass", XVCACHE_RETRY_MS: "0", XVCACHE_KEY_EMAIL: "off", STRIPE_WEBHOOK_SECRET: "", ...extra };
  const child = spawn(process.execPath, [path.join(ROOT, "dist", "remote-server.js")], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  const log: string[] = [];
  const url = await new Promise<string>((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("no listen: " + log.join("\n"))), 15000);
    const on = (b: Buffer) => {
      log.push(b.toString());
      const m = /listening on (http:\/\/[^\s/]+\/mcp)/.exec(log.join(""));
      if (m) { clearTimeout(to); resolve(m[1]); }
    };
    child.stdout!.on("data", on); child.stderr!.on("data", on);
    child.on("exit", (c) => { clearTimeout(to); reject(new Error(`exit ${c}: ` + log.join(""))); });
  });
  return { child, url, log };
}
async function stop(p: Proc) { p.child.kill("SIGTERM"); await new Promise((r) => p.child.once("exit", r)); }

test("0.5.0 processus xvcache-remote : sans clé, démarre avec facturation éteinte (comme avant) ; clé live + tous les réglages → « billing ON » ; jamais la clé dans le journal", async () => {
  const a = await startServer("proc-nokey", { XVCACHE_PAYMENT_LIVE: "true" });
  try {
    const log = a.log.join("");
    assert.match(log, /sales: billing off — no restricted Stripe key/);
    assert.match(log, /billing: off; sales: closed; trial: closed/);
    const r = await tool(a.url, "request_upgrade", { plan_id: "launch", lang: "fr", human_confirmed: true, consent_quote: "oui" });
    assert.equal(r.code, "BILLING_UNAVAILABLE");
    const offer = await tool(a.url, "get_offer", { lang: "fr" });
    assert.equal(offer.payment_live, false, "ventes demandées mais non branchées : le serveur ne dit pas « ouvert »");
  } finally { await stop(a); }
  const b = await startServer("proc-default", {});
  try { assert.match(b.log.join(""), /sales: billing off — XVCACHE_PAYMENT_LIVE is not "true"/); } finally { await stop(b); }
  const tLive = await table(true);
  const c = await startServer("proc-on", { XVCACHE_PAYMENT_LIVE: "true", XVCACHE_TRIAL_LIVE: "true", XVCACHE_STRIPE_RESTRICTED_KEY: LIVE_KEY, XVCACHE_STRIPE_ALLOW_LIVE_KEY: "1",
    XVCACHE_STRIPE_PRICE_TABLE: tLive, STRIPE_WEBHOOK_SECRET: "whsec_fake", XVCACHE_KEY_EMAIL: "on", XVCACHE_EMAIL_FROM: "cle@example.com", CLOUDFLARE_ACCOUNT_ID: "acc", CLOUDFLARE_EMAIL_API_TOKEN: "fake-token" });
  try {
    const log = c.log.join("");
    assert.match(log, /sales: billing ON — server Checkout Sessions \(Stripe LIVE\)/);
    assert.match(log, /billing: Stripe LIVE \(server Checkout\); sales: open; trial: open/);
    assert.ok(!log.includes(LIVE_KEY));
    const offer = await tool(c.url, "get_offer", { lang: "fr" });
    assert.equal(offer.payment_live, true);
    assert.ok(offer.trial);
  } finally { await stop(c); }
});
