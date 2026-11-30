/**
 * Recommandations art. 32 de Sophie (30/11/2026) : purge des preuves d'essai non converti (désactivée par défaut,
 * durée à valider par Julien) et avertissement « pas de données personnelles » sur le libellé ; prix de test opérateur A6.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HostedWitness } from "./witness.js";
import { SubscriptionStore } from "./subscriptions.js";
import { startRemoteServer, LABEL_NOTICE_TEXTS } from "./remote.js";
import { parseTrialProofRetention, purgeTrialProofs, TRIAL_PROOF_RETENTION_ENV, TRIAL_PROOF_RETENTION_PROPOSED_MONTHS } from "./trial-proof-retention.js";
import { EXAMPLE_PRICE_TABLE, checkPaidCheckout, withOperatorTestPrice, A6_TEST_PRICE_ENV, type PriceTableLoad } from "./stripe-price-table.js";
import { createA6TestCheckout, A6_TEST_EMAIL_ENV } from "./a6-test-checkout.js";
import { checkoutSessionRequest, type StripeServerApi, type ServerCheckoutParams } from "./stripe-server-api.js";

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-art32-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });
const H = (c: string) => c.repeat(64);
const DAY = 86400e3;

test("purge des preuves d'essai : désactivée par défaut ; seule une durée entière de 1 à 120 mois l'active (12 proposé, non appliqué)", () => {
  assert.equal(parseTrialProofRetention({}).months, undefined);
  assert.match(parseTrialProofRetention({}).message, /off/);
  for (const v of ["0", "off", "abc", "-3", "121", "12.5"]) assert.equal(parseTrialProofRetention({ [TRIAL_PROOF_RETENTION_ENV]: v }).months, undefined, v);
  assert.equal(parseTrialProofRetention({ [TRIAL_PROOF_RETENTION_ENV]: "12" }).months, 12);
  assert.equal(TRIAL_PROOF_RETENTION_PROPOSED_MONTHS, 12);
});

test("purge : preuves d'un essai non converti supprimées N mois après la fin ; essai récent, clé payée et essai converti intacts", async () => {
  const dir = path.join(tmp, "purge");
  await fs.mkdir(dir, { recursive: true });
  let now = new Date("2026-12-01T10:00:00Z");
  const store = new SubscriptionStore(path.join(dir, "subscriptions.json"), () => now);
  const witness = new HostedWitness({ dataDir: dir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 5, onAlert: () => {} });
  const oldTrial = await store.createTrialKey({ days: 14 });
  const paid = await store.createApiKey({ plan_id: "essentiel", quota: null, status: "active" });
  const owner = async (k: string) => (await store.authenticate(k))!.key_hash;
  const [pOld] = await witness.submit([{ sha256: H("a"), label: "Essai ancien", owner: await owner(oldTrial.api_key) }]);
  const [pPaid] = await witness.submit([{ sha256: H("b"), label: "Payé", owner: await owner(paid.api_key) }]);
  now = new Date(now.getTime() + 300 * DAY);
  const recentTrial = await store.createTrialKey({ days: 14 });
  const [pRecent] = await witness.submit([{ sha256: H("c"), label: "Essai récent", owner: await owner(recentTrial.api_key) }]);

  assert.deepEqual(await purgeTrialProofs({ store, witness, months: undefined }), { owners: 0, proofs: 0 }, "désactivée par défaut");
  // Fin de l'ancien essai : 2026-12-15 ; 12 mois → 2027-12-15. Maintenant : 2027-09-27 → rien.
  assert.deepEqual(await purgeTrialProofs({ store, witness, months: 12 }), { owners: 0, proofs: 0 });
  now = new Date("2027-12-16T00:00:00Z");
  assert.deepEqual(await purgeTrialProofs({ store, witness, months: 12 }), { owners: 1, proofs: 1 });
  assert.equal(await witness.getProof(pOld.proof_id), null, "preuve de l'essai ancien supprimée");
  assert.ok(await witness.getProof(pPaid.proof_id), "clé payée intacte");
  assert.ok(await witness.getProof(pRecent.proof_id), "essai récent intact");
  assert.equal((await witness.verify({ sha256: H("a"), proof_id: pOld.proof_id }) as { verdict?: string }).verdict !== "V", true, "plus vérifiable comme valide");
  assert.deepEqual(await purgeTrialProofs({ store, witness, months: 12 }), { owners: 1, proofs: 0 }, "idempotent");
});

test("libellé : description de l'outil « pas de données personnelles » et rappel FR/EN quand un libellé est fourni", async () => {
  const dir = path.join(tmp, "label");
  await fs.mkdir(dir, { recursive: true });
  const store = new SubscriptionStore(path.join(dir, "subscriptions.json"));
  const witness = new HostedWitness({ dataDir: dir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 5, onAlert: () => {} });
  const k = await store.createApiKey({ plan_id: "essentiel", quota: null, status: "active" });
  const srv = await startRemoteServer({ store, witness, dataDir: dir, port: 0, billing: undefined });
  const rpc = async (id: number, method: string, params: unknown) => {
    const res = await fetch(srv.url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${k.api_key}` }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    const t = await res.text();
    const line = t.split("\n").find((l) => l.startsWith("data:"));
    return JSON.parse(line ? line.slice(5) : t);
  };
  try {
    await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    const tools = (await rpc(2, "tools/list", {})).result.tools as { name: string; inputSchema: { properties: Record<string, { description?: string }> } }[];
    const cd = tools.find((t) => t.name === "certify_document")!;
    assert.match(cd.inputSchema.properties.label.description!, /No personal data/);
    const call = async (args: Record<string, unknown>) => JSON.parse((await rpc(3, "tools/call", { name: "certify_hash", arguments: args })).result.content[0].text);
    const withLabel = await call({ items: [{ sha256: H("d"), label: "Projet v3" }], lang: "fr" });
    assert.equal(withLabel.label_notice_localized, LABEL_NOTICE_TEXTS.fr, JSON.stringify(withLabel).slice(0, 300));
    const noLabel = await call({ items: [{ sha256: H("e") }], lang: "en" });
    assert.equal(noLabel.label_notice_localized, undefined, "pas de rappel sans libellé");
  } finally { await srv.close(); }
});

test("prix de test opérateur A6 (19,00 € TTC, « inclusive ») : configuré hors table, utilisé par A6 seulement, débit 19,00 € tout rond accepté, TVA en plus refusée", async () => {
  const base: PriceTableLoad = { ok: true, table: EXAMPLE_PRICE_TABLE, source: "test" };
  const OP = "price_A6testOperateur";
  assert.equal((withOperatorTestPrice(base, {}) as { table: { operator_test?: unknown } }).table.operator_test, undefined, "absent par défaut");
  assert.equal(withOperatorTestPrice(base, { [A6_TEST_PRICE_ENV]: "pas-un-prix" }).ok, false);
  assert.equal(withOperatorTestPrice(base, { [A6_TEST_PRICE_ENV]: EXAMPLE_PRICE_TABLE.entries[0].price_id! }).ok, false, "jamais un prix de la table publique");
  const load = withOperatorTestPrice(base, { [A6_TEST_PRICE_ENV]: OP });
  assert.equal(load.ok, true);
  if (!load.ok) return;
  assert.equal(load.table.entries.some((e) => e.price_id === OP), false, "le prix de test n'entre pas dans la table");

  // A6 choisit ce prix ; la session demande toujours la TVA automatique (prix TTC : Stripe ne rajoute rien).
  const calls: ServerCheckoutParams[] = [];
  const api = { async createCheckoutSession(p: ServerCheckoutParams) { calls.push(p); return { id: "cs_op", url: "https://checkout.example.invalid/op", expires_at: Math.floor(Date.now() / 1000) + 1800 }; } } as unknown as StripeServerApi;
  const dir = path.join(tmp, "op"); await fs.mkdir(dir, { recursive: true });
  const store = new SubscriptionStore(path.join(dir, "subscriptions.json"), undefined, { launchSeatsMax: 50 });
  const env = { [A6_TEST_EMAIL_ENV]: "julien.test@example.com" };
  const r = await createA6TestCheckout({ args: { email: "julien.test@example.com", plan_id: "launch", lang: "fr" }, env, store, api, keyLivemode: false, priceTable: load.table, publicBaseUrl: "https://mcp.example.invalid" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(calls[0].price_id, OP);
  assert.equal(calls[0].metadata.price_id, OP);
  const form = checkoutSessionRequest(calls[0]).form;
  assert.equal(form["line_items[0][price]"], OP);
  assert.equal(form["automatic_tax[enabled]"], "true");
  assert.equal(form["subscription_data[trial_period_days]"], undefined, "pas d'essai");
  const bad = await createA6TestCheckout({ args: { email: "julien.test@example.com", plan_id: "essentiel", lang: "fr" }, env, store, api, keyLivemode: false, priceTable: load.table, publicBaseUrl: "https://mcp.example.invalid" });
  assert.equal(bad.ok, false);

  // Webhook : TVA incluse (3,17 € dans 19,00 €) → total 1900 accepté, plan launch.
  const evt = (session: Record<string, unknown>, meta: Record<string, string> = { xvcache_test: "a6", xvcache_origin: "server" }) => ({ livemode: false, data: { object: {
    mode: "subscription", currency: "eur", payment_status: "paid", subscription: "sub_op", metadata: { plan_id: "launch", price_id: OP, ...meta }, ...session } } });
  const ok = checkPaidCheckout(evt({ amount_subtotal: 1900, amount_total: 1900, total_details: { amount_tax: 317 } }), load, {});
  assert.deepEqual(ok, { ok: true, plan_id: "launch", price_id: OP, amount: 1900, currency: "eur" });
  const taxOnTop = checkPaidCheckout(evt({ amount_subtotal: 1900, amount_total: 2280, total_details: { amount_tax: 380 } }), load, {});
  assert.equal(!taxOnTop.ok && taxOnTop.reason, "operator_test_price", "TVA ajoutée en plus : refusé (le prix devait être « inclusive »)");
  const outsideA6 = checkPaidCheckout(evt({ amount_subtotal: 1900, amount_total: 1900, total_details: { amount_tax: 317 } }, { xvcache_origin: "server" }), load, {});
  assert.equal(!outsideA6.ok && outsideA6.reason, "operator_test_price", "hors session A6 : refusé");
  const withoutConfig = checkPaidCheckout(evt({ amount_subtotal: 1900, amount_total: 1900, total_details: { amount_tax: 317 } }), base, {});
  assert.equal(!withoutConfig.ok && withoutConfig.reason, "unknown_price", "sans XVCACHE_A6_TEST_PRICE_ID : prix inconnu");
});
