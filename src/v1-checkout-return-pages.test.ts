/**
 * 0.4.1 (Julien 03/12/2026) : pages de retour de paiement /checkout/done et /checkout/cancel (le A6 a montré une page trop
 * maigre) et message court côté outil MCP (get_subscription). Aucune clé, aucun secret, aucun nom de prestataire.
 * Aucun appel réseau (API simulée).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HostedWitness } from "./witness.js";
import { SubscriptionStore, checkoutRef } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { signStripePayload, STRIPE_WEBHOOK_PATH } from "./stripe-webhook.js";
import { EXAMPLE_PRICE_TABLE, exampleCheckoutPayment } from "./stripe-price-table.js";
import type { StripeServerApi, ServerCheckoutParams } from "./stripe-server-api.js";
import { createA6TestCheckout, A6_TEST_EMAIL_ENV } from "./a6-test-checkout.js";
import { KeyDeliveryService, outboxMailer } from "./key-delivery.js";

const SECRET = "whsec_local_fake_return_pages";
const EMAIL = "julien.test@example.com";
let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-ret-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

function fakeApi(prefix: string) {
  let n = 0;
  return { async createCheckoutSession(p: ServerCheckoutParams) { n++; return { id: `cs_test_${prefix}_${n}`, url: `https://checkout.example.invalid/${prefix}${n}`, expires_at: Math.floor(Date.now() / 1000) + 1800 }; } } as unknown as StripeServerApi;
}

async function setup(name: string, lang: "fr" | "en" = "fr") {
  const dir = path.join(tmp, name);
  await fs.mkdir(dir, { recursive: true });
  const store = new SubscriptionStore(path.join(dir, "subscriptions.json"), undefined, { launchSeatsMax: 50, keyDeliveryTtlMs: 24 * 3600e3 });
  const r = await createA6TestCheckout({ args: { email: EMAIL, plan_id: "launch", lang }, env: { [A6_TEST_EMAIL_ENV]: EMAIL }, store, api: fakeApi(name),
    keyLivemode: false, priceTable: EXAMPLE_PRICE_TABLE, publicBaseUrl: "https://mcp.example.invalid" });
  assert.equal(r.ok, true, JSON.stringify(r));
  if (!r.ok) throw new Error("a6");
  const witness = new HostedWitness({ dataDir: dir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const outDir = path.join(dir, "outbox");
  const keyDelivery = new KeyDeliveryService({ store, mailer: outboxMailer(outDir), publicBaseUrl: () => "https://mcp.example.invalid" });
  const srv = await startRemoteServer({ store, witness, dataDir: dir, port: 0, billing: undefined, stripeWebhookSecret: SECRET, stripePriceTable: EXAMPLE_PRICE_TABLE, keyDelivery, publicBaseUrl: "https://mcp.example.invalid" });
  const base = srv.url.replace(/\/mcp$/, "");
  const post = async (e: unknown) => {
    const raw = JSON.stringify(e);
    const res = await fetch(base + STRIPE_WEBHOOK_PATH, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": signStripePayload(raw, SECRET) }, body: raw });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> };
  };
  const pay = async () => {
    const { line_items: _omit, ...p } = exampleCheckoutPayment("launch");
    Object.assign(p, { amount_subtotal: 1900, amount_total: 2280, total_details: { amount_discount: 0, amount_shipping: 0, amount_tax: 380 },
      automatic_tax: { enabled: true, status: "complete" }, customer_details: { email: EMAIL, address: { country: "FR" }, tax_exempt: "none" } });
    const nowS = Math.floor(Date.now() / 1000);
    const done = await post({ id: `evt_${name}_1`, object: "event", type: "checkout.session.completed", created: nowS, livemode: false, data: { object: {
      id: r.session_id, object: "checkout.session", mode: "subscription", client_reference_id: checkoutRef(r.pairing_code), customer: `cus_${name}`, subscription: `sub_${name}`,
      payment_status: "paid", status: "complete", customer_email: EMAIL, ...p,
      metadata: { ...(p.metadata as Record<string, string>), xvcache_origin: "server", xvcache_test: "a6" } } } });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    await keyDelivery.idle();
  };
  return { dir, store, srv, base, r, pay, outDir, keyDelivery };
}
const text = (res: unknown): string => ((res as { content: { type: string; text?: string }[] }).content.find((c) => c.type === "text")?.text) ?? "";
async function tool(url: string, name: string, args: Record<string, unknown>, apiKey?: string): Promise<Record<string, any>> {
  const c = new Client({ name: "ret", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} } }));
  try { return JSON.parse(text(await c.callTool({ name, arguments: args })) || "{}"); } finally { await c.close(); }
}
const plain = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
async function leakCheck(x: { dir: string; outDir: string }, html: string) {
  assert.doesNotMatch(html, /xvc_[A-Za-z0-9]/, "pas de clé");
  assert.doesNotMatch(html, /stripe/i, "pas de nom de prestataire");
  assert.doesNotMatch(html, /RENO'?LINE/i, "RENO'LINE reste discret");
  assert.ok(!html.includes(EMAIL), "pas d'e-mail complet");
  assert.doesNotMatch(html, /cs_(test|live)_|sub_|cus_/, "pas d'identifiant de session ni d'abonnement");
  const files = await fs.readdir(x.outDir).catch(() => [] as string[]);
  for (const f of files) {
    const mail = JSON.parse(await fs.readFile(path.join(x.outDir, f), "utf8")) as { text: string };
    const token = /\/key\/([A-Za-z0-9_-]+)/.exec(mail.text)?.[1];
    if (token) assert.ok(!html.includes(token), "pas de jeton du lien à usage unique");
  }
}
const checkHeaders = (r: Response) => {
  assert.equal(r.status, 200);
  assert.match(String(r.headers.get("content-type")), /text\/html; charset=utf-8/);
  assert.match(String(r.headers.get("cache-control")), /no-store/);
  assert.match(String(r.headers.get("x-robots-tag")), /noindex/);
  assert.equal(r.headers.get("referrer-policy"), "no-referrer");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
};

test("/checkout/done après paiement : page rassurante complète (montant TTC réel, offre, clé par e-mail masqué, 2 étapes, gestion, contact), en-têtes no-store + noindex, aucun secret", async () => {
  const x = await setup("paid");
  try {
    await x.pay();
    const r = await fetch(`${x.base}/checkout/done?session_id=${x.r.session_id}`);
    checkHeaders(r);
    const html = await r.text();
    assert.match(html, /<html lang="fr">/);
    assert.match(html, /<meta name="robots" content="noindex/);
    const t = plain(html);
    assert.match(t, /Paiement bien reçu/);
    assert.match(t, /22,80 € TTC/, "montant réellement payé (webhook), TVA comprise");
    assert.match(t, /Essentiel/);
    assert.ok(t.includes("j***@example.com"), "adresse masquée");
    assert.match(t, /indésirables|spams?/i);
    assert.match(t, /lien à usage unique/);
    assert.match(t, /renvoyer le lien/i);
    assert.match(t, /Étape 1/); assert.match(t, /Étape 2/);
    assert.match(t, /Authorization: Bearer/);
    assert.ok(t.includes("https://mcp.example.invalid/mcp"), "URL du serveur MCP");
    assert.match(t, /résili|annul/i);
    assert.match(t, /portail de gestion/);
    assert.ok(t.includes("contact@xvcache.com"));
    assert.doesNotMatch(html, /http-equiv="refresh"/);
    await leakCheck(x, html);
  } finally { await x.srv.close(); }
});

test("/checkout/done en anglais quand la langue de la session est en ; montant formaté à l'anglaise", async () => {
  const x = await setup("paiden", "en");
  try {
    await x.pay();
    const html = await (await fetch(`${x.base}/checkout/done?session_id=${x.r.session_id}`)).text();
    assert.match(html, /<html lang="en">/);
    const t = plain(html);
    assert.match(t, /Payment received/);
    assert.match(t, /€22\.80 incl\. VAT/);
    assert.match(t, /spam/i);
    assert.match(t, /Step 1/); assert.match(t, /Step 2/);
    assert.ok(t.includes("contact@xvcache.com"));
    await leakCheck(x, html);
  } finally { await x.srv.close(); }
});

test("/checkout/done : montant inconnu (session payée avant 0.4.1) → texte générique, aucun montant inventé", async () => {
  const x = await setup("noamount");
  try {
    await x.pay();
    const f = path.join(x.dir, "subscriptions.json");
    const data = JSON.parse(await fs.readFile(f, "utf8"));
    delete data.server_sessions[x.r.session_id].amount_total;
    delete data.server_sessions[x.r.session_id].currency;
    await fs.writeFile(f, JSON.stringify(data), { mode: 0o600 });
    const t = plain(await (await fetch(`${x.base}/checkout/done?session_id=${x.r.session_id}`)).text());
    assert.match(t, /Paiement bien reçu/);
    assert.doesNotMatch(t, /\d+,\d\d\s*€/, "aucun montant inventé");
    assert.match(t, /reçu de paiement|facture/i, "renvoie au reçu pour le montant");
  } finally { await x.srv.close(); }
});

test("/checkout/done : session en attente → page « en cours de confirmation » qui se recharge ; inconnue ou invalide → page neutre 200 (jamais 500), aucun écho de l'entrée, échappement HTML", async () => {
  const x = await setup("pending");
  try {
    let r = await fetch(`${x.base}/checkout/done?session_id=${x.r.session_id}`);
    checkHeaders(r);
    let html = await r.text();
    assert.match(plain(html), /Paiement en cours de confirmation/);
    assert.match(html, /http-equiv="refresh"/);
    assert.ok(plain(html).includes("contact@xvcache.com"));
    const hostile = ["cs_live_inconnue123", "<script>alert(1)</script>", "cs_" + "a".repeat(500), "' OR 1=1 --", "", "cs_test_é<b>"];
    for (const sid of hostile) {
      r = await fetch(`${x.base}/checkout/done?session_id=${encodeURIComponent(sid)}`);
      checkHeaders(r);
      html = await r.text();
      assert.match(plain(html), /Paiement en cours de confirmation/, sid);
      assert.ok(!html.includes("<script>alert"), "pas d'injection");
      assert.ok(!html.includes(sid) || sid === "", "l'entrée n'est pas renvoyée");
      assert.doesNotMatch(html, /Paiement bien reçu/, "jamais un succès sans état connu");
    }
    r = await fetch(`${x.base}/checkout/done`);
    checkHeaders(r);
    assert.match(plain(await r.text()), /Paiement en cours de confirmation/);
    const post = await fetch(`${x.base}/checkout/done?session_id=${x.r.session_id}`, { method: "POST" });
    assert.notEqual(post.status, 500);
  } finally { await x.srv.close(); }
});

test("/checkout/cancel : rien n'a été prélevé, comment réessayer, contact ; en-têtes no-store + noindex", async () => {
  const x = await setup("cancel");
  try {
    const r = await fetch(`${x.base}/checkout/cancel`);
    checkHeaders(r);
    const html = await r.text();
    const t = plain(html);
    assert.match(t, /Aucun paiement n'a été effectué/);
    assert.match(t, /Rien n'a été prélevé/);
    assert.match(t, /assistant/i);
    assert.match(t, /30 minutes/);
    assert.match(t, /English: no payment was made and nothing was charged/);
    assert.ok(t.includes("contact@xvcache.com"));
    await leakCheck(x, html);
  } finally { await x.srv.close(); }
});

test("outil MCP get_subscription(pairing_code) : message court pour le propriétaire (paiement reçu, montant, e-mail masqué, clé jamais ici), puis « déjà affichée » ; avec la clé : statut lisible", async () => {
  const x = await setup("mcp");
  try {
    const before = await tool(x.srv.url, "get_subscription", { pairing_code: x.r.pairing_code });
    assert.equal(before.code, "NOT_PAID_YET");
    await x.pay();
    const r = await tool(x.srv.url, "get_subscription", { pairing_code: x.r.pairing_code });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.status, "active");
    assert.equal(r.api_key, null);
    assert.equal(r.masked_email, "j***@example.com");
    assert.equal(r.paid_amount_incl_vat, "22,80 €");
    assert.equal(typeof r.human_message, "string");
    const m = r.human_message as string;
    assert.ok(m.length < 600, `message court (${m.length})`);
    assert.match(m, /Paiement reçu/);
    assert.match(m, /22,80 € TTC/);
    assert.ok(m.includes("j***@example.com"));
    assert.match(m, /spams?|indésirables/i);
    assert.ok(m.includes("contact@xvcache.com"));
    assert.doesNotMatch(m, /xvc_|stripe/i);
    assert.ok(!m.includes(EMAIL));
    assert.match(r.next_action as string, /NOT given here|never/i, "consigne existante conservée");
    // Lien ouvert : la clé a été affichée une fois.
    const mail = JSON.parse(await fs.readFile(path.join(x.outDir, (await fs.readdir(x.outDir))[0]), "utf8")) as { text: string };
    const token = /\/key\/([A-Za-z0-9_-]+)/.exec(mail.text)![1];
    const rev = await x.store.revealDeliveredKey(token, {});
    assert.ok(rev.ok, JSON.stringify(rev));
    const after = await tool(x.srv.url, "get_subscription", { pairing_code: x.r.pairing_code });
    assert.match(after.human_message as string, /déjà été affichée/);
    assert.doesNotMatch(JSON.stringify(after), /xvc_[A-Za-z0-9]/);
    const withKey = await tool(x.srv.url, "get_subscription", {}, rev.ok ? rev.api_key : "");
    assert.equal(withKey.status, "active");
    assert.match(withKey.human_message as string, /actif/);
    assert.doesNotMatch(JSON.stringify(withKey), /xvc_[A-Za-z0-9]/);
  } finally { await x.srv.close(); }
});

test("outil MCP en anglais quand la langue de la session est en", async () => {
  const x = await setup("mcp-en", "en");
  try {
    await x.pay();
    const r = await tool(x.srv.url, "get_subscription", { pairing_code: x.r.pairing_code });
    assert.match(r.human_message as string, /Payment received/);
    assert.match(r.human_message as string, /€22\.80 incl\. VAT/);
    assert.equal(r.paid_amount_incl_vat, "€22.80");
  } finally { await x.srv.close(); }
});
