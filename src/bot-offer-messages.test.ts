/**
 * Offre aux bots (Julien 29/11/2026 15h49; brief audit-messages-offre-bots-2026-11-29) — local tests only, no network to
 * production, no Stripe. 1) initialize (hosted + local) distinguishes free and paid; 2) one offer line on each free response,
 * live launch-seat counter when the store exists, never an invented number without it, FR / EN; 3) PAYMENT_REQUIRED, end of
 * trial and the free limit give the link (or the steps) to move to the paid offer. Cabinet stays planned; no Certigna.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startFakeTsa, type FakeTsa } from "./test-tsa.js";
import { CERTIGNA_QUALIFIED_POLICY_OID, type TsaProvider } from "./tsa.js";
import { HostedWitness } from "./witness.js";
import { SubscriptionStore } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { getOffer, listPlans, presentToClient, recommendPlan, requestUpgradeFlow, loadPlansCatalog } from "./plans.js";
import { loadLocale } from "./i18n.js";
import {
  offerNoticeTexts, offerNotice, upgradeTexts, upgradeFields, trialContinueTexts, howToSubscribeSteps, SERVER_INSTRUCTIONS, SERVER_DESCRIPTIONS,
  CABINET_PLANNED_TEXTS, SUBSCRIPTION_PAGE_URL, OFFER_TEXT_STATUS, type OfferNoticeContext, type OfferServer,
  OFFER_NOTICE_ON_VERIFY, TERMS_URL, PRIVACY_URL, NON_QUALIFIED_HOSTED_TEXTS, priceChangedTexts, consentPrompt, consentPriceFor, preSale, preSaleDeep, PRE_SALE_SENTENCES,
} from "./v1-rules.js";
import { isPaymentLive } from "./plans.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FORBIDDEN_NAME = /certigna|dhimyotis/i;
const URL_T = "https://xvcache.example/souscrire";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
type ToolOut = { isError?: boolean; content: { type: string; text?: string }[] };
const body = (r: unknown): Record<string, any> => JSON.parse((r as ToolOut).content.find((c) => c.type === "text")?.text ?? "{}");

/** Every "Cabinet" mention must say, in the same sentence, that it is planned and not sold. */
const sentencesOf = (text: string) => text.replace(/excl\. VAT/g, "excl VAT").replace(/art\. /g, "art ");
function strings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(strings);
  if (v && typeof v === "object") return Object.values(v).flatMap(strings);
  return [];
}
function assertCabinetPlanned(text: string, where: string): void {
  const sentences = sentencesOf(text).split(/(?<=[.!?])\s+|\n+/);
  for (const s of sentences) {
    if (!/cabinet/i.test(s) || /^[\w-]+$/.test(s.trim())) continue; // plan id / name field
    if (/plan_id|PLAN_UNKNOWN|"cabinet"|cabinet:|cabinet"/.test(s) && !/€|€| €/.test(s)) continue; // technical id only
    assert.match(s, /prévu|planned/i, `${where}: Cabinet not marked planned in « ${s} »`);
    assert.doesNotMatch(s, /souscri(?:vez|re) (?:à|au) (?:l'offre )?Cabinet|subscribe to (?:the )?Cabinet/i, `${where}: Cabinet offered for subscription`);
  }
}
/** "not on sale yet / pas encore en vente" is only allowed about Cabinet. */
function assertNotOnSaleOnlyForCabinet(text: string, where: string): void {
  const sentences = sentencesOf(text).split(/(?<=[.!?])\s+|\n+|·/);
  for (const s of sentences) {
    if (/not on sale yet|pas encore en vente/i.test(s)) assert.match(s, /cabinet/i, `${where}: « not on sale » outside Cabinet: « ${s} »`);
  }
}
function allNoticeVariants(): string[] {
  const out: string[] = [];
  const seatsCases = [undefined, null, { max: 50, available: 12 }, { max: 50, available: 1 }, { max: 50, available: 0 }];
  for (const server of ["hosted", "local"] as OfferServer[]) {
    for (const context of ["unqualified_proof", "offer", "verification"] as OfferNoticeContext[]) {
      for (const seats of seatsCases) for (const url of [null, URL_T]) for (const reason of [undefined, "pending", "ots_only", "not_verified"] as const) {
        const t = offerNoticeTexts({ server, context, seats, url, ...(reason ? { reason } : {}) }); out.push(t.fr, t.en);
      }
    }
    for (const seats of seatsCases) for (const url of [null, URL_T]) {
      const u = upgradeTexts(server, seats, url); out.push(u.fr, u.en);
      const s = howToSubscribeSteps(server, url); out.push(...s.fr, ...s.en);
    }
    out.push(SERVER_INSTRUCTIONS[server], SERVER_DESCRIPTIONS[server]);
  }
  for (const seats of seatsCases) for (const url of [null, URL_T]) { const t = trialContinueTexts(seats, url); out.push(t.fr, t.en); }
  return out;
}

// ─── Point 2: the formatter ─────────────────────────────────────────────────────────────────────────────────────────

test("offer line: live counter X from the store (FR « encore 12 places de lancement », EN « 12 launch places left »), with the subscription link", () => {
  const t = offerNoticeTexts({ server: "hosted", context: "unqualified_proof", seats: { max: 50, available: 12 }, url: URL_T });
  // Sophie 29/11 points 1, 4, 5: « preuve fondée sur un horodatage qualifié eIDAS, une fois par jour », « réservée aux professionnels »,
  // « non qualifiée au sens d'eIDAS » (hosted: no FreeTSA mention, the hosted service never uses FreeTSA).
  assert.equal(t.fr, `Preuve non qualifiée au sens d'eIDAS (qualification du jeton non établie) ; preuve fondée sur un horodatage qualifié eIDAS, une fois par jour : Essentiel, réservée aux professionnels, 19 € HT / mois, encore 12 places de lancement (29 € HT / mois une fois ces places prises). Cabinet 59 € HT / mois : prévu, pas encore en vente. Souscrire : ${URL_T} (ou demandez à votre assistant d'appeler present_to_client).`);
  assert.equal(t.en, `Non-qualified proof under eIDAS (token qualification not established); proof based on a qualified eIDAS timestamp, once a day: Essentiel, professionals only, €19 excl. VAT / month, 12 launch places left (€29 excl. VAT / month once they are taken). Cabinet €59 excl. VAT / month: planned, not on sale yet. Subscribe: ${URL_T} (or ask your assistant to call present_to_client).`);
  const one = offerNoticeTexts({ server: "hosted", context: "offer", seats: { max: 50, available: 1 }, url: null });
  assert.match(one.fr, /encore 1 place de lancement/);
  assert.match(one.en, /1 launch place left/);
});

test("offer line: X = 0 → no €19 shown as available, Essentiel €29 and « the 50 launch places are taken »", () => {
  const t = offerNoticeTexts({ server: "hosted", context: "offer", seats: { max: 50, available: 0 }, url: null });
  assert.doesNotMatch(t.fr, /19 €/);
  assert.doesNotMatch(t.en, /€19/);
  assert.match(t.fr, /Essentiel, réservée aux professionnels, 29 € HT \/ mois \(les 50 places de lancement sont prises\)/);
  assert.match(t.en, /Essentiel, professionals only, €29 excl\. VAT \/ month \(the 50 launch places are taken\)/);
  assert.match(t.fr, /^Version gratuite : preuve non qualifiée au sens d'eIDAS \(horodatage d'un service public gratuit\) ; /);
  assert.match(t.en, /^Free version: non-qualified proof under eIDAS \(timestamp from a free public service\); /);
  const u = upgradeTexts("hosted", { max: 50, available: 0 }, null);
  assert.doesNotMatch(u.fr + u.en, /19 €|€19/);
});

test("offer line without store (local): no invented X — « dans la limite des 50 places de lancement », no « encore N places »", () => {
  for (const seats of [undefined, null, { max: 50, available: -3 }, { max: 50, available: 1.5 }] as const) {
    const t = offerNoticeTexts({ server: "local", context: "unqualified_proof", seats: seats as any });
    assert.match(t.fr, /dans la limite des 50 places de lancement/);
    assert.match(t.en, /within the 50 launch places/);
    assert.doesNotMatch(t.fr, /encore \d+ places?/);
    assert.doesNotMatch(t.en, /\d+ launch places? left/);
    assert.match(t.fr, /^Preuve non qualifiée au sens d'eIDAS \(horodatage d'un service public gratuit\) ; preuve fondée sur un horodatage qualifié eIDAS, une fois par jour \(service hébergé\) : Essentiel, réservée aux professionnels,/);
    assert.match(t.en, /^Non-qualified proof under eIDAS \(timestamp from a free public service\); proof based on a qualified eIDAS timestamp, once a day \(hosted service\): Essentiel, professionals only,/);
    assert.match(t.fr, /https:\/\/mcp\.xvcache\.com\/mcp/);
    const n = offerNotice({ server: "local", context: "unqualified_proof", seats: seats as any, lang: "fr" });
    assert.equal(n.launch_seats_available, null);
  }
});

test("offer_notice fields: FR for fr, English otherwise (like CLIENT_ERROR_TEXTS), text_en kept, link null until Julien picks a page, steps", () => {
  assert.equal(SUBSCRIPTION_PAGE_URL, null, "no stable subscription page chosen yet: never invent one");
  const fr = offerNotice({ server: "hosted", context: "offer", seats: { max: 50, available: 7 }, lang: "fr-FR" });
  assert.equal(fr.text_lang, "fr");
  assert.match(String(fr.text_localized), /encore 7 places de lancement/);
  assert.match(String(fr.text_en), /7 launch places left/);
  assert.equal(fr.launch_seats_available, 7);
  assert.equal(fr.launch_seats_max, 50);
  assert.equal(fr.subscription_url, null);
  assert.equal(fr.next_tool, "present_to_client");
  assert.equal(fr.cabinet, "planned_not_on_sale");
  assert.equal(fr.text_status, OFFER_TEXT_STATUS);
  assert.ok(Array.isArray(fr.how_to_subscribe) && (fr.how_to_subscribe as string[]).length >= 3);
  assert.match((fr.how_to_subscribe as string[]).join(" "), /present_to_client.*request_upgrade/s);
  assert.match(String(fr.instructions_for_ai), /no banner/);
  for (const lang of ["de", "en", undefined, "xx"]) assert.equal(offerNotice({ server: "hosted", context: "offer", lang }).text_lang, "en", String(lang));
  const withUrl = offerNotice({ server: "hosted", context: "offer", lang: "en", url: URL_T });
  assert.equal(withUrl.subscription_url, URL_T);
  assert.match(String(withUrl.text_localized), new RegExp(URL_T.replace(/[.]/g, "\\.")));
});

test("no Certigna (nor Dhimyotis) in any new text; Cabinet always « prévu / planned », never offered for subscription", () => {
  for (const t of allNoticeVariants()) {
    assert.doesNotMatch(t, FORBIDDEN_NAME, t);
    assertCabinetPlanned(t, "new text");
  }
  assert.ok(allNoticeVariants().some((t) => /Cabinet 59 € HT \/ mois : prévu, pas encore en vente/.test(t)));
  assert.equal(CABINET_PLANNED_TEXTS.en, "Cabinet €59 excl. VAT / month: planned, not on sale yet.");
});

// ─── Point 4: copy aligned (no more « not on sale yet » except Cabinet) ──────────────────────────────────────────────

test("offer copy aligned: « pas encore en vente / not on sale yet » only about Cabinet (fr / en locales, plans.json, get_offer, present_to_client); no Certigna", () => {
  for (const lang of ["fr", "en"]) {
    const o = loadLocale(lang).offer;
    const all = Object.values(o).flat().join("\n");
    assertNotOnSaleOnlyForCabinet(all, `locales/${lang}.json`);
    assertCabinetPlanned(all, `locales/${lang}.json`);
    assert.doesNotMatch(all, FORBIDDEN_NAME);
    for (const t of strings([getOffer({ lang }), presentToClient({ lang }), recommendPlan({ needs_qualified_timestamp: true, lang }), listPlans({ lang })])) {
      assertNotOnSaleOnlyForCabinet(t, `tools ${lang}`);
      assertCabinetPlanned(t, `tools ${lang}`);
    }
  }
  const cat = loadPlansCatalog();
  for (const k of ["notice", "price_line", "price_line_fr", "price_details", "price_details_fr"] as const) {
    assertNotOnSaleOnlyForCabinet(String((cat as any)[k]), `plans.json ${k}`);
    assertCabinetPlanned(String((cat as any)[k]), `plans.json ${k}`);
  }
  const server = JSON.parse(readFileSync(path.join(ROOT, "server.json"), "utf8"));
  assert.ok(String(server.description).length <= 100, "registry description stays short");
  assert.match(server.description, /free/i);
  assert.match(server.description, /Essentiel|paid/i);
  assert.doesNotMatch(server.description, FORBIDDEN_NAME);
});

test("present_to_client no longer proposes plan_id=\"cabinet\"; request_upgrade(cabinet) still PLAN_UNKNOWN « not sold in V1 »", async () => {
  for (const lang of ["fr", "en"]) {
    const p = presentToClient({ lang });
    assert.doesNotMatch(p.instructions_for_ai, /cabinet/i);
    assert.match(p.instructions_for_ai, /plan_id="essentiel"\|"launch"/);
  }
  const r = await requestUpgradeFlow({ plan_id: "cabinet", human_confirmed: true, consent_quote: "oui" });
  assert.equal(r.code, "PLAN_UNKNOWN");
  assert.match(String(r.message_localized), /not sold in V1/);
});

// ─── Hosted server (points 1, 2, 3) ─────────────────────────────────────────────────────────────────────────────────

let fake: FakeTsa;
let tmp: string;
before(async () => { fake = await startFakeTsa({ policy: CERTIGNA_QUALIFIED_POLICY_OID }); tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-botoffer-")); });
after(async () => { await fake.close(); await fs.rm(tmp, { recursive: true, force: true }); });

const qualifiedLike = (): TsaProvider => ({ id: "certigna", label: "qualified (simulated in tests)", url: fake.url, qualified: true, qualifiedBasis: "test", caFile: fake.caFile,
  qualifiedTrust: { name: "qualified (simulated)", policyOids: [CERTIGNA_QUALIFIED_POLICY_OID], caFile: fake.caFile } });

async function connect(url: string, apiKey?: string): Promise<Client> {
  const c = new Client({ name: "bot-offer-test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} } }));
  return c;
}
async function setup(name: string, o: { available?: number; subscriptionUrl?: string | null; clock?: { t: number } } = {}) {
  const dataDir = path.join(tmp, name);
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), o.clock ? () => new Date(o.clock!.t) : undefined, { checkoutOrigin: "legacy_any" as const });
  if (o.available !== undefined) {
    const available = o.available;
    store.launchSeats = async () => ({ max: 50, held: 50 - available, reserved: 0, available, overflow: 0 });
  }
  const witness = new HostedWitness({ dataDir, tsa: qualifiedLike(), ots: { enabled: false, calendars: [] }, batchWindowMs: 50, onAlert: () => {} });
  const srv = await startRemoteServer({ store, witness, dataDir, port: 0, ...(o.subscriptionUrl !== undefined ? { subscriptionUrl: o.subscriptionUrl } : {}) });
  return { store, srv };
}

test("hosted initialize: instructions (FR + EN) and server description distinguish free (non-qualified, verification) from paid Essentiel; Cabinet planned; no Certigna, no secret, no stale X", async () => {
  const { srv } = await setup("init", { available: 12 });
  try {
    const c = await connect(srv.url);
    const ins = c.getInstructions() ?? "";
    assert.match(ins, /^FR — Offre gratuite : preuve non qualifiée au sens d'eIDAS \(horodatage d'un service public gratuit\)/);
    assert.match(ins, /EN — Free offer: non-qualified proof under eIDAS \(timestamp from a free public service\)/);
    assert.match(ins, /Essentiel, réservée aux professionnels, preuve fondée sur un horodatage qualifié eIDAS, une fois par jour \(.*jusqu'à preuve contraire.*\), 19 € HT \/ mois tant qu'il reste des places de lancement \(50 au total\), sinon 29 € HT \/ mois/);
    assert.match(ins, /Essentiel, professionals only, proof based on a qualified eIDAS timestamp, once a day \(.*unless proven otherwise.*\), €19 excl\. VAT/);
    assert.match(ins, /verify_document\) are free, no key/);
    assert.match(ins, /Cabinet 59 € HT \/ mois : prévu, pas encore en vente/);
    assert.match(ins, /Cabinet €59 excl\. VAT \/ month: planned, not on sale yet/);
    assert.match(ins, /present_to_client, then request_upgrade after the human's explicit yes/);
    assert.doesNotMatch(ins, FORBIDDEN_NAME);
    assert.doesNotMatch(ins, /xvc_|sk_|rk_|whsec_|checkout\.stripe/i);
    assert.doesNotMatch(ins, /encore 12|12 launch/, "the live counter is not frozen into the instructions");
    assertCabinetPlanned(ins, "hosted instructions");
    const v = c.getServerVersion();
    assert.equal(v?.name, "xvcache-remote");
    assert.match(String(v?.description), /free/i);
    assert.match(String(v?.description), /paid Essentiel plan \(professionals only\): proofs based on a qualified eIDAS timestamp, once a day/);
    const tools = (await c.listTools()).tools;
    for (const t of tools) {
      assert.doesNotMatch(t.description ?? "", FORBIDDEN_NAME, t.name);
      assertNotOnSaleOnlyForCabinet(t.description ?? "", `hosted ${t.name}`);
      assertCabinetPlanned(t.description ?? "", `hosted ${t.name}`);
    }
    await c.close();
  } finally { await srv.close(); }
});

test("hosted free responses carry offer_notice with the live counter X (get_offer, list_plans, recommend_plan, present_to_client, verify_document / verify_proof), FR and EN", async () => {
  const { srv, store } = await setup("free", { available: 12 });
  try {
    const c = await connect(srv.url);
    for (const [name, args] of [["get_offer", {}], ["list_plans", {}], ["recommend_plan", { needs_qualified_timestamp: true }], ["present_to_client", {}]] as const) {
      const fr = body(await c.callTool({ name, arguments: { ...args, lang: "fr" } }));
      assert.equal(fr.offer_notice?.text_lang, "fr", name);
      assert.match(fr.offer_notice.text_localized, /^Version gratuite : preuve non qualifiée au sens d'eIDAS \(horodatage d'un service public gratuit\) ; preuve fondée sur un horodatage qualifié eIDAS, une fois par jour : Essentiel, réservée aux professionnels, 19 € HT \/ mois, encore 12 places de lancement/, name);
      assert.equal(fr.offer_notice.launch_seats_available, 12, name);
      assert.equal(fr.offer_notice.subscription_url, null, name);
      const en = body(await c.callTool({ name, arguments: { ...args, lang: "en" } }));
      assert.match(en.offer_notice.text_localized, /12 launch places left/, name);
      assert.doesNotMatch(JSON.stringify(en) + JSON.stringify(fr), FORBIDDEN_NAME, name);
    }
    // verify: a qualified proof is never called « non qualifiée »
    const { api_key } = await store.createApiKey({ plan_id: "essentiel", quota: 10, status: "active" });
    const paid = await connect(srv.url, api_key);
    const h = sha("doc vérifié");
    const cert = body(await paid.callTool({ name: "certify_document", arguments: { sha256: h, lang: "fr" } }));
    assert.equal(cert.ok, true);
    assert.equal(cert.offer_notice, undefined, "a paid response does not carry the acquisition line");
    // Sophie v2 R5: the pre-sale sentence is no longer inside a parenthesis
    if (/Queued/.test(cert.next_action)) {
      assert.match(cert.next_action, /for the report with the timestamp token\. As of 23 November 2026, the hosted endpoint is a demonstration/);
      assert.doesNotMatch(cert.next_action, /\)\.\)|token \(As of/);
      assert.match(preSale(cert.next_action, true), /for the report with the timestamp token\. The hosted endpoint requests the qualified timestamp/);
    }
    assert.doesNotMatch(JSON.stringify(cert), /encore 12 places|Essentiel, réservée aux professionnels, 19/);
    const pid = cert.results[0].proof_id;
    await new Promise((r) => setTimeout(r, 300));
    for (const name of ["verify_document", "verify_proof"]) {
      const v = body(await c.callTool({ name, arguments: { sha256: h, proof_id: pid, lang: "fr" } }));
      assert.ok(v.offer_notice, name);
      if (v.qualified === true) assert.match(v.offer_notice.text_localized, /^Vérification gratuite ; preuve fondée sur un horodatage qualifié eIDAS, une fois par jour : Essentiel, réservée aux professionnels/, name);
      else assert.match(v.offer_notice.text_localized, /^Preuve non qualifiée au sens d'eIDAS \((en attente du jeton qualifié quotidien|ancrage OpenTimestamps seul|qualification du jeton non établie)\) ; preuve fondée sur un horodatage qualifié eIDAS/, name);
      assert.match(v.offer_notice.text_localized, /encore 12 places de lancement/);
    }
    await c.close(); await paid.close();
  } finally { await srv.close(); }
});

test("hosted PAYMENT_REQUIRED (free limit: no proof without a key): link or steps, live X, next_tool present_to_client; X = 0 → €29; with a stable page → its URL", async () => {
  const a = await setup("limit12", { available: 12 });
  try {
    const c = await connect(a.srv.url);
    for (const [name, args] of [["certify_document", { sha256: sha("x"), lang: "fr" }], ["certify_hash", { items: [{ sha256: sha("x") }], lang: "fr" }], ["get_usage", {}], ["get_report_pdf", { proof_id: "xvh_aaaaaaaaaaaaaaaaaaaaaa", lang: "fr" }]] as const) {
      const r = await c.callTool({ name, arguments: args });
      assert.equal(r.isError, true, name);
      const b = body(r);
      assert.equal(b.code, "PAYMENT_REQUIRED", name);
      assert.equal(b.next_tool, "present_to_client", name);
      assert.ok(Array.isArray(b.how_to_subscribe) && b.how_to_subscribe.length >= 3, name);
      assert.equal(b.subscription_url, null, name);
      assert.equal(b.launch_seats_available, 12, name);
      assert.match(b.next_action, /upgrade_localized/, name);
      assert.match(b.next_action, /BILLING_UNAVAILABLE/, name);
      if ((args as any).lang === "fr") {
        assert.equal(b.upgrade_localized, "Pour obtenir une preuve fondée sur un horodatage qualifié eIDAS (une fois par jour), souscrivez à l'offre Essentiel, réservée aux professionnels (19 € HT / mois, encore 12 places de lancement ; ensuite 29 € HT / mois). Cabinet 59 € HT / mois : prévu, pas encore en vente. Pour souscrire, demandez à votre assistant de lancer present_to_client. La vérification (verify_document) reste gratuite.", name);
        assert.equal(b.message_localized, "Cet outil nécessite un abonnement XVcache (clé d'accès).", name);
      }
      assert.match(b.upgrade_en, /^To obtain a proof based on a qualified eIDAS timestamp \(once a day\), subscribe to the Essentiel plan, professionals only \(€19 excl\. VAT \/ month, 12 launch places left; then €29/, name);
      assert.doesNotMatch(b.upgrade_en + b.upgrade_localized, /preuve qualifiée eIDAS|qualified eIDAS proof/, name);
      assert.doesNotMatch(JSON.stringify(b), FORBIDDEN_NAME);
    }
    await c.close();
  } finally { await a.srv.close(); }
  const z = await setup("limit0", { available: 0, subscriptionUrl: URL_T });
  try {
    const c = await connect(z.srv.url);
    const b = body(await c.callTool({ name: "certify_document", arguments: { sha256: sha("y"), lang: "en" } }));
    assert.equal(b.code, "PAYMENT_REQUIRED");
    assert.doesNotMatch(b.upgrade_localized, /€19/);
    assert.match(b.upgrade_localized, /€29 excl\. VAT \/ month: the 50 launch places are taken/);
    assert.equal(b.subscription_url, URL_T);
    assert.match(b.upgrade_localized, /or open https:\/\/xvcache\.example\/souscrire/);
    assert.match(b.how_to_subscribe[0], /^Open https:\/\/xvcache\.example\/souscrire/);
    const o = body(await c.callTool({ name: "get_offer", arguments: { lang: "en" } }));
    assert.equal(o.offer_notice.subscription_url, URL_T);
    assert.doesNotMatch(o.offer_notice.text_localized, /€19/);
    await c.close();
  } finally { await z.srv.close(); }
});

test("hosted end of trial (TRIAL_EXPIRED): subscription logic instead of « write to contact@xvcache.com », proofs / 90 days sentence kept; inactive subscription → same link and steps", async () => {
  const DAY = 86400e3;
  const clock = { t: Date.parse("2026-11-23T10:00:00Z") };
  const { srv, store } = await setup("trial", { available: 12, clock });
  try {
    const t = await store.createTrialKey({ default_lang: "fr" });
    const c = await connect(srv.url, t.api_key);
    clock.t += 14 * DAY;
    const r = await c.callTool({ name: "certify_document", arguments: { sha256: sha("après"), lang: "fr" } });
    const e = body(r);
    assert.equal(e.code, "TRIAL_EXPIRED");
    assert.equal(e.message_localized, "L'essai gratuit de 14 jours est terminé. Cette clé ne permet plus d'horodater. Les preuves déjà émises restent vérifiables gratuitement (verify_document), et leurs rapports PDF restent téléchargeables pendant 90 jours. Pour continuer, souscrivez à l'offre Essentiel (réservée aux professionnels) : 19 € HT / mois, encore 12 places de lancement (ensuite 29 € HT / mois) ; demandez à votre assistant de lancer present_to_client.");
    // Sophie 29/11 point 7, word for word
    assert.ok(String(e.message_en).endsWith("To continue, subscribe to the Essentiel plan (professionals only): €19 excl. VAT / month, 12 launch places left (then €29 excl. VAT / month); ask your assistant to run present_to_client."), e.message_en);
    assert.doesNotMatch(e.message_localized + e.message_en, /contact@xvcache\.com/);
    assert.equal(e.next_tool, "present_to_client");
    assert.ok(Array.isArray(e.how_to_subscribe) && e.how_to_subscribe.length >= 3);
    assert.equal(e.launch_seats_available, 12);
    assert.match(e.next_action, /Do not retry and do not start a payment on your own/);
    assert.equal(e.text_status, "draft, to be validated by Sophie");
    await c.close();
    const { api_key } = await store.createApiKey({ plan_id: "essentiel", quota: 10, status: "past_due" as any });
    const c2 = await connect(srv.url, api_key);
    const p = body(await c2.callTool({ name: "certify_document", arguments: { sha256: sha("z"), lang: "en" } }));
    assert.equal(p.code, "PAYMENT_REQUIRED", JSON.stringify(p));
    assert.equal(p.next_tool, "present_to_client");
    assert.match(p.upgrade_localized, /12 launch places left/);
    assert.ok(Array.isArray(p.how_to_subscribe));
    await c2.close();
  } finally { await srv.close(); }
});

// ─── Local server (points 1, 2) ────────────────────────────────────────────────────────────────────────────────────

test("local initialize + free responses: instructions FR/EN (free FreeTSA non-qualified vs hosted Essentiel), offer_notice without invented X on get_offer, present_to_client, certify_document; no Certigna", async () => {
  const freeFake = await startFakeTsa();
  const vault = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-botoffer-vault-"));
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-botoffer-local-"));
  await fs.writeFile(path.join(vault, "Memo.md"), "# Mémo\n\nTexte de test.\n");
  const transport = new StdioClientTransport({
    command: "node", args: ["dist/server.js"], cwd: ROOT,
    env: { ...process.env, XVCACHE_VAULT: vault, XVCACHE_LOG: path.join(dataDir, "journal.jsonl"), XVCACHE_DATA: dataDir, XVCACHE_TSA_PROVIDER: "custom", XVCACHE_TSA_URL: freeFake.url, XVCACHE_TSA_CA_FILE: freeFake.caFile, XVCACHE_OTS: "off" } as Record<string, string>,
  });
  const c = new Client({ name: "bot-offer-local", version: "0" });
  try {
    await c.connect(transport);
    const ins = c.getInstructions() ?? "";
    assert.match(ins, /^FR — Serveur local XVcache, gratuit et sans plafond/);
    assert.match(ins, /preuves non qualifiées au sens d'eIDAS \(horodatage d'un service public gratuit\)/);
    // Sophie 29/11 point 6
    assert.match(ins, /et que le jeton le prouve ; XVcache ne fournit pas ce compte\./);
    assert.match(ins, /and the token proves it; XVcache does not provide that account\./);
    assert.match(ins, /EN — Local XVcache server, free and uncapped/);
    assert.match(ins, /Version payante : le service hébergé XVcache \(https:\/\/mcp\.xvcache\.com\/mcp\), offre Essentiel, réservée aux professionnels, preuve fondée sur un horodatage qualifié eIDAS, une fois par jour/);
    assert.match(ins, /Cabinet €59 excl\. VAT \/ month: planned, not on sale yet/);
    assert.doesNotMatch(ins, FORBIDDEN_NAME);
    assertCabinetPlanned(ins, "local instructions");
    const v = c.getServerVersion();
    assert.equal(v?.name, "xvcache-mcp");
    assert.match(String(v?.description), /free journal and non-qualified proofs under eIDAS \(timestamp from a free public service\)/);
    const localGetOffer = (await c.listTools()).tools.find((t) => t.name === "get_offer")?.description ?? "";
    assert.ok(localGetOffer.includes("(presumption, unless proven otherwise, of the token's date and of the integrity of the Merkle root it timestamps, eIDAS art. 41(2); recognised in all Member States, art. 24a(6))"), "Sophie v2 R1 (local get_offer)");
    for (const t of (await c.listTools()).tools) {
      assert.doesNotMatch(t.description ?? "", FORBIDDEN_NAME, t.name);
      assertNotOnSaleOnlyForCabinet(t.description ?? "", `local ${t.name}`);
      assertCabinetPlanned(t.description ?? "", `local ${t.name}`);
    }
    for (const name of ["get_offer", "list_plans", "recommend_plan", "present_to_client"]) {
      const b = body(await c.callTool({ name, arguments: { lang: "fr" } }));
      assert.match(b.offer_notice?.text_localized ?? "", /^Version gratuite : preuve non qualifiée au sens d'eIDAS \(horodatage d'un service public gratuit\) ; preuve fondée sur un horodatage qualifié eIDAS, une fois par jour \(service hébergé\) : Essentiel, réservée aux professionnels, 19 € HT \/ mois dans la limite des 50 places de lancement/, name);
      assert.equal(b.offer_notice.launch_seats_available, null, `${name}: no invented counter`);
      assert.doesNotMatch(b.offer_notice.text_localized, /encore \d+ places?/);
    }
    const cert = body(await c.callTool({ name: "certify_document", arguments: { path: "Memo.md", lang: "en" } }));
    assert.equal(cert.ok, true, JSON.stringify(cert));
    assert.equal(cert.qualified, false);
    assert.match(cert.offer_notice.text_localized, /^Non-qualified proof under eIDAS \(timestamp from a free public service\); proof based on a qualified eIDAS timestamp, once a day \(hosted service\): Essentiel, professionals only, €19 excl\. VAT \/ month within the 50 launch places/);
    assert.equal(cert.offer_notice.launch_seats_available, null);
    const note = body(await c.callTool({ name: "certify_note", arguments: { path: "Memo.md", lang: "fr" } }));
    if (note.ok && note.proof?.tsa?.qualified !== true) assert.match(note.offer_notice?.text_localized ?? "", /^Preuve non qualifiée au sens d'eIDAS \(horodatage d'un service public gratuit\)/);
    const up = await c.callTool({ name: "request_upgrade", arguments: { human_confirmed: true, consent_quote: "oui", lang: "fr" } });
    assert.equal(body(up).code, "BILLING_UNAVAILABLE", "the local server still sells nothing");
  } finally {
    await c.close().catch(() => {});
    await freeFake.close();
    await fs.rm(vault, { recursive: true, force: true });
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("upgradeFields: localized limit sentence + steps, FR / EN, local variant points to the hosted service", () => {
  const f = upgradeFields("local", "fr", null, null);
  assert.match(String(f.upgrade_localized), /ajoutez le service hébergé XVcache \(https:\/\/mcp\.xvcache\.com\/mcp\)/);
  assert.match(String(f.upgrade_localized), /dans la limite des 50 places de lancement/);
  assert.equal(f.launch_seats_available, null);
  assert.equal(upgradeFields("hosted", "it", { max: 50, available: 3 }, null).upgrade_lang, "en");
});

// ─── Relecture Sophie 29/11/2026 (2026-11-29-relecture-textes-offre-bots.md) ────────────────────────────────────────

const PRE_SALE_RE = /démonstration|demonstration|No payment can be made/;
const OVERPROMISE_RE = /preuve qualifiée eIDAS|qualified eIDAS proof|horodatages électroniques qualifiés|timestamps are qualified|horodatages qualifiés eIDAS|Qualified eIDAS timestamps issued|uses qualified eIDAS timestamps|version qualifiée|qualified version/i;

function publicTexts(): string[] {
  const out: string[] = [];
  for (const lang of ["fr", "en"]) {
    out.push(...strings(loadLocale(lang).offer));
    out.push(...strings([getOffer({ lang }), listPlans({ lang }), recommendPlan({ needs_qualified_timestamp: true, lang }), presentToClient({ lang }, { seats: { max: 50, available: 12 } })]));
  }
  const cat = loadPlansCatalog();
  out.push(...strings([cat.notice, (cat as any).price_line, (cat as any).price_line_fr, (cat as any).price_details, (cat as any).price_details_fr,
    cat.plans.filter((p) => ["essentiel", "launch", "cabinet"].includes(p.id)).map((p) => p.includes)]));
  out.push(...allNoticeVariants(), SERVER_INSTRUCTIONS.hosted, SERVER_INSTRUCTIONS.local, SERVER_DESCRIPTIONS.hosted, SERVER_DESCRIPTIONS.local);
  out.push(JSON.parse(readFileSync(path.join(ROOT, "server.json"), "utf8")).description);
  return out;
}

test("Sophie point 1: no text promises a qualified timestamp per document; « preuve fondée sur un horodatage qualifié eIDAS », once a day, « jusqu'à preuve contraire »", () => {
  for (const t of publicTexts()) assert.doesNotMatch(t, OVERPROMISE_RE, t);
  for (const lang of ["fr", "en"] as const) {
    const o = getOffer({ lang }) as Record<string, any>;
    if (lang === "fr") {
      assert.match(o.pitch, /vos empreintes sont rattachées, une fois par jour, à un horodatage électronique qualifié émis par un prestataire de services de confiance qualifié inscrit sur la liste de confiance française\. La date présumée est celle de ce jeton, pas celle de l'envoi ; le rattachement de votre empreinte au jeton \(preuve de Merkle\) est calculé par XVcache, qui n'est pas lui-même prestataire qualifié\./);
      // Sophie v2 R1: the presumption is about the token and the Merkle root it timestamps
      assert.match(o.pitch, /Selon l'art\. 41, § 2 du règlement eIDAS, ce jeton bénéficie, jusqu'à preuve contraire, d'une présomption d'exactitude de sa date et d'intégrité des données qu'il horodate \(la racine de Merkle\) ; il est reconnu comme qualifié dans tous les États membres \(art\. 24 bis, § 6\)\./);
      assert.match(o.includes[0], /une fois par jour.*jusqu'à preuve contraire/);
      assert.match(presentToClient({ lang }).message_markdown, /présume, jusqu'à preuve contraire/);
    } else {
      assert.match(o.pitch, /your fingerprints are bound, once a day, to a qualified electronic timestamp issued by a qualified trust service provider listed on the French trusted list\. The presumed date is that of this token, not of submission; the link from your fingerprint to the token \(Merkle proof\) is computed by XVcache, which is not itself a qualified trust service provider\./);
      assert.match(o.pitch, /Under Art\. 41\(2\) of the eIDAS Regulation, this token enjoys, unless proven otherwise, a presumption of the accuracy of its date and of the integrity of the data it timestamps \(the Merkle root\); it is recognised as qualified in all Member States \(Art\. 24a\(6\)\)\./);
      assert.match(o.includes[0], /once a day.*unless proven otherwise/);
    }
    assert.equal((o.pitch.match(/prestataire qualifié\.|qualified trust service provider\./g) ?? []).length, 1, "« not itself a qualified provider » said once");
  }
  for (const t of allNoticeVariants()) if (/Essentiel/.test(t)) assert.match(t, /preuve fondée sur un horodatage qualifié eIDAS, une fois par jour|proofs? based on a qualified eIDAS timestamp, once a day|horodatage qualifié eIDAS \(une fois par jour\)|qualified eIDAS timestamp \(once a day\)|Pour continuer|To continue/, t);
});

test("Sophie point 2: consent sentence word for word, ONE price = the billed one (19 € with a launch seat, else 29 €), links in the user's language once the pages are online (30/11/2026)", () => {
  assert.equal(TERMS_URL, "https://xvcache.com/fr/conditions-utilisation/#cgv");
  assert.equal(PRIVACY_URL, "https://xvcache.com/fr/confidentialite/");
  assert.equal(consentPrompt("fr", { plan_id: "launch", amount_eur_excl_vat: 19 }),
    "Voulez-vous souscrire à XVcache Coffre horodaté, offre Essentiel, édité par RENO'LINE SARL et réservé aux professionnels, au prix de 19 € HT par mois, prix de lancement garanti tant que l'abonnement Essentiel reste actif sans interruption (TVA selon votre pays ; autoliquidation pour les entreprises de l'UE avec un numéro de TVA valide), sans engagement, résiliable à tout moment depuis le portail client avec effet à la fin du mois payé ? En répondant oui, vous confirmez agir pour les besoins de votre activité professionnelle et accepter les CGV (https://xvcache.com/fr/conditions-utilisation/#cgv) et la politique de confidentialité (https://xvcache.com/fr/confidentialite/). (oui / non)");
  assert.equal(consentPrompt("en", { plan_id: "essentiel", amount_eur_excl_vat: 29 }),
    "Do you want to subscribe to XVcache Coffre horodaté, Essentiel plan, published by RENO'LINE SARL and reserved for professionals, at €29 excl. VAT per month (VAT according to your country; reverse charge for EU businesses with a valid VAT number), no commitment, cancellable at any time from the customer portal, effective at the end of the paid month? By answering yes, you confirm you are acting for your business and accept the Terms (https://xvcache.com/terms/#terms-of-sale) and the privacy policy (https://xvcache.com/privacy/). (yes / no)");
  assert.match(consentPrompt("fr", { plan_id: "essentiel", amount_eur_excl_vat: 29 }, { terms: "https://t.example/cgv", privacy: "https://t.example/conf" }),
    /accepter les CGV \(https:\/\/t\.example\/cgv\) et la politique de confidentialité \(https:\/\/t\.example\/conf\)\./);
  assert.deepEqual(consentPriceFor({ max: 50, available: 1 }), { plan_id: "launch", amount_eur_excl_vat: 19 });
  assert.deepEqual(consentPriceFor({ max: 50, available: 0 }), { plan_id: "essentiel", amount_eur_excl_vat: 29 });
  assert.deepEqual(consentPriceFor(null), { plan_id: "essentiel", amount_eur_excl_vat: 29 }, "unknown counter: the launch price is never promised");
});

test("Sophie point 2: request_upgrade re-reads the launch seats at call time; the consent shows the billed price; a stale accepted price → PRICE_CHANGED, nothing charged", async () => {
  let available = 12; let reads = 0;
  const launchSeats = async () => { reads++; return { max: 50, held: 50 - available, available }; };
  const p = presentToClient({ lang: "fr" }, { seats: await launchSeats() });
  assert.deepEqual(p.consent_price, { plan_id: "launch", amount_eur_excl_vat: 19 });
  reads = 0;
  const ask = await requestUpgradeFlow({ plan_id: "launch", lang: "fr" }, { launchSeats });
  assert.equal(ask.code, "CONSENT_REQUIRED");
  assert.ok(reads >= 1, "seats re-read at request_upgrade time");
  assert.match(String(ask.consent_prompt), /au prix de 19 € HT par mois, prix de lancement/);
  available = 0; // the last seat went between the question and the yes
  const stale = await requestUpgradeFlow({ plan_id: "essentiel", price_shown_eur_excl_vat: 19, human_confirmed: true, consent_quote: "oui", lang: "fr" },
    { launchSeats, billing: { live: true, async createCheckout() { throw new Error("must not be called"); } } });
  assert.equal(stale.code, "PRICE_CHANGED");
  assert.equal(stale.checkout_url, null);
  assert.match(String(stale.consent_prompt), /au prix de 29 € HT par mois \(/);
  assert.doesNotMatch(String(stale.consent_prompt), /19 €/);
  assert.match(String(stale.message_localized), /Rien n'a été prélevé/);
  const ask0 = await requestUpgradeFlow({ plan_id: "essentiel", lang: "en" }, { launchSeats });
  assert.match(String(ask0.consent_prompt), /at €29 excl\. VAT per month \(/);
});

test("Sophie point 2 (hosted): present_to_client consent reads the live counter — 12 seats → €19 only, 0 seats → €29 only", async () => {
  for (const [available, re, plan] of [[12, /at €19 excl\. VAT per month, launch price/, "launch"], [0, /at €29 excl\. VAT per month \(/, "essentiel"]] as const) {
    const { srv } = await setup(`consent${available}`, { available });
    try {
      const c = await connect(srv.url);
      const b = body(await c.callTool({ name: "present_to_client", arguments: { lang: "en" } }));
      assert.match(b.consent_prompt, re);
      assert.equal((b.consent_prompt.match(/€\d+/g) ?? []).length, 1);
      assert.equal(b.consent_price.plan_id, plan);
      await c.close();
    } finally { await srv.close(); }
  }
});

test("Sophie point 3: « démonstration au 23/11 » and « No payment can be made » disappear when payment_live becomes true, and not before", async () => {
  assert.equal(loadPlansCatalog().payment_live, false);
  assert.equal(isPaymentLive(), false);
  for (const lang of ["fr", "en"]) {
    const closed = JSON.stringify([getOffer({ lang }), listPlans({ lang }), recommendPlan({ needs_qualified_timestamp: true, lang })]);
    assert.match(closed, PRE_SALE_RE, `${lang}: while payment_live is false the sentences stay`);
    const open = JSON.stringify([getOffer({ lang }, { paymentLive: true }), listPlans({ lang }, { paymentLive: true }), recommendPlan({ needs_qualified_timestamp: true, lang }, { paymentLive: true })]);
    assert.doesNotMatch(open, PRE_SALE_RE, `${lang}: payment_live true removes them`);
    assert.match(open, /sans repli sur un service non qualifié|with no fallback to a non-qualified service/, "the technical fact stays");
  }
  assert.equal((getOffer({ lang: "en" }, { paymentLive: true }) as any).payment_live, false, "the flag itself is not changed by the text logic");
  // every MCP tool description (hosted + local registry) and every other public text: no pre-sale sentence survives payment_live=true
  const { srv } = await setup("presale", { available: 12 });
  const descs: string[] = [];
  try {
    const c = await connect(srv.url);
    for (const t of (await c.listTools()).tools) descs.push(t.description ?? "");
    await c.close();
  } finally { await srv.close(); }
  assert.ok(descs.some((d) => PRE_SALE_RE.test(d)), "hosted descriptions carry them while closed");
  for (const t of [...descs, ...publicTexts()]) assert.doesNotMatch(preSale(t, true), PRE_SALE_RE, t);
  assert.doesNotMatch(JSON.stringify(preSaleDeep(loadPlansCatalog(), true)), PRE_SALE_RE);
  for (const [before] of PRE_SALE_SENTENCES) assert.equal(preSale(before, false), before);
});

test("Sophie points 4–7, 9, 10: professionals only, FreeTSA precision, own account, TRIAL_EXPIRED EN, honest languages, CGV B4 bis wording, never « à vie »", () => {
  for (const t of allNoticeVariants()) {
    if (/Essentiel/.test(t)) assert.match(t, /réservée aux professionnels|professionals only/, t);
    assert.doesNotMatch(t, /preuve non qualifiée eIDAS|Non-qualified eIDAS proof/i, t);
  }
  assert.match(SERVER_INSTRUCTIONS.local, /XVcache ne fournit pas ce compte/);
  assert.match(SERVER_INSTRUCTIONS.local, /XVcache does not provide that account/);
  assert.equal(trialContinueTexts({ max: 50, available: 12 }, null).en, "To continue, subscribe to the Essentiel plan (professionals only): €19 excl. VAT / month, 12 launch places left (then €29 excl. VAT / month); ask your assistant to run present_to_client.");
  assert.equal(trialContinueTexts({ max: 50, available: 0 }, null).en, "To continue, subscribe to the Essentiel plan (professionals only): €29 excl. VAT / month (the 50 launch places are taken); ask your assistant to run present_to_client.");
  for (const t of publicTexts()) {
    assert.doesNotMatch(t, /24 (EU |official EU )?languages|24 langues/i, `point 9: the PDF is complete only in FR and EN: ${t}`);
    assert.doesNotMatch(t, /à vie|lifetime|for life|illimité|unlimited/i, t);
    if (/garanti|guaranteed/i.test(t) && /actif|active/.test(t)) assert.match(t, /l'abonnement Essentiel reste actif sans interruption|the Essentiel subscription stays active without interruption/, t);
  }
});

test("Sophie point 8: OFFER_NOTICE_ON_VERIFY left unchanged (Julien decides)", () => {
  assert.equal(OFFER_NOTICE_ON_VERIFY, true);
});

// ─── Relecture Sophie v2 (2026-11-29-relecture-v2-et-cgv.md) ───────────────────────────────────────────────────────

const R1_DESC = "(presumption, unless proven otherwise, of the token's date and of the integrity of the Merkle root it timestamps, eIDAS art. 41(2); recognised in all Member States, art. 24a(6))";

test("Sophie v2 R1, R4, (c): hosted tool descriptions (get_offer presumption, certify_document Merkle proof, certify_hash); verdict X carries no offer_notice", async () => {
  const { srv, store } = await setup("v2desc", { available: 12 });
  try {
    const c = await connect(srv.url);
    const d = Object.fromEntries((await c.listTools()).tools.map((t) => [t.name, t.description ?? ""]));
    assert.ok(d.get_offer.includes(R1_DESC), d.get_offer);
    assert.doesNotMatch(d.get_offer, /presumption of date and integrity/);
    assert.ok(d.certify_document.includes("In the Coffre horodaté subscription (Essentiel), fingerprints are grouped into one daily Merkle root shared by all customers, timestamped once a day (around 21:50 UTC) with a qualified electronic timestamp issued by a qualified trust service provider listed on the French trusted list; the Merkle proof linking each fingerprint to that root is computed by XVcache, which is not a qualified trust service provider."), d.certify_document);
    assert.doesNotMatch(d.certify_document + d.certify_hash, /from (version )?0\.3\.0|will be grouped|planned daily shared/);
    assert.match(d.certify_hash, /\(they join the daily shared timestamp\)/);
    const { api_key } = await store.createApiKey({ plan_id: "essentiel", quota: 10, status: "active" });
    const paid = await connect(srv.url, api_key);
    const cert = body(await paid.callTool({ name: "certify_document", arguments: { sha256: sha("v2 doc"), lang: "fr" } }));
    const pid = cert.results[0].proof_id;
    await new Promise((r) => setTimeout(r, 300));
    for (const name of ["verify_document", "verify_proof"]) {
      const x = body(await c.callTool({ name, arguments: { sha256: sha("autre document"), proof_id: pid, lang: "fr" } }));
      assert.equal(x.verdict, "X", JSON.stringify(x).slice(0, 300));
      assert.equal(x.offer_notice, undefined, `${name}: verdict X → no offer_notice`);
    }
    await c.close(); await paid.close();
  } finally { await srv.close(); }
});

test("Sophie v2 (c): hosted non-qualified parenthesis by state (pending / OpenTimestamps only / not verified), never FreeTSA", () => {
  const cases = [["pending", "en attente du jeton qualifié quotidien", "awaiting the daily qualified token"], ["ots_only", "ancrage public Bitcoin seul", "public Bitcoin anchor only"],
    ["not_verified", "qualification du jeton non établie", "token qualification not established"]] as const;
  for (const [reason, fr, en] of cases) {
    assert.equal(NON_QUALIFIED_HOSTED_TEXTS[reason].fr, `preuve non qualifiée au sens d'eIDAS (${fr})`);
    assert.equal(NON_QUALIFIED_HOSTED_TEXTS[reason].en, `non-qualified proof under eIDAS (${en})`);
    const t = offerNoticeTexts({ server: "hosted", context: "unqualified_proof", reason, seats: { max: 50, available: 12 }, url: null });
    assert.ok(t.fr.startsWith(`Preuve non qualifiée au sens d'eIDAS (${fr}) ; `), t.fr);
    assert.ok(t.en.startsWith(`Non-qualified proof under eIDAS (${en}); `), t.en);
    assert.doesNotMatch(t.fr + t.en, /FreeTSA/);
  }
  assert.equal(OFFER_NOTICE_ON_VERIFY, true, "point 8: Julien decides");
});

test("Sophie v2 R2, R3, R6: « Inclus » n° 1, plans.json includes, initialize Merkle sentence, partial translation wording", () => {
  const fr = getOffer({ lang: "fr" }) as Record<string, any>;
  const en = getOffer({ lang: "en" }) as Record<string, any>;
  assert.ok(fr.includes[0].startsWith("Avec l'abonnement Essentiel, vos empreintes sont rattachées, une fois par jour, à un horodatage électronique qualifié émis par un prestataire de services de confiance qualifié inscrit sur la liste de confiance française et posé sur une racine de Merkle commune à tous les abonnés ; la date présumée, jusqu'à preuve contraire, est celle de ce jeton, pas celle de l'envoi ; le rattachement de votre empreinte à cette racine (preuve de Merkle) est calculé par XVcache, qui n'est pas prestataire qualifié ; les preuves ne sont pas plafonnées (une preuve en attente n'est jamais décomptée). Au 23 novembre 2026,"), fr.includes[0]);
  assert.ok(fr.includes[0].endsWith(" Version locale (gratuite) : un service public d'horodatage gratuit par défaut, non qualifié."));
  assert.ok(en.includes[0].startsWith("With the Essentiel subscription, your fingerprints are bound, once a day, to a qualified electronic timestamp issued by a qualified trust service provider listed on the French trusted list and placed on one Merkle root shared by all subscribers; the presumed date, unless proven otherwise, is that of this token, not of submission; the link from your fingerprint to that root (Merkle proof) is computed by XVcache, which is not a qualified trust service provider; proofs are not capped (pending proofs are never counted). As of 23 November 2026,"), en.includes[0]);
  for (const o of [fr, en]) assert.equal((o.includes[0].match(/une fois par jour|once a day/g) ?? []).length, 1, "« une fois par jour » said once");
  const live = getOffer({ lang: "fr" }, { paymentLive: true }) as Record<string, any>;
  assert.match(live.includes[0], /n'est jamais décomptée\)\. Le service hébergé demande l'horodatage qualifié, sans repli sur un service non qualifié\. Version locale/);
  const cat = loadPlansCatalog();
  for (const id of ["essentiel", "cabinet", "launch"]) {
    const inc = cat.plans.find((p) => p.id === id)!.includes!.join("\n");
    assert.match(inc, /ONE Merkle root shared by all subscribers \(pending until the daily token\);/, id);
    assert.doesNotMatch(inc, /dated once a day/, id);
  }
  for (const k of ["hosted", "local"] as const) {
    assert.match(SERVER_INSTRUCTIONS[k], /est celle de ce jeton(, pas celle de l'envoi)? ; le rattachement de vos empreintes à la racine est calculé par XVcache, qui n'est pas prestataire qualifié\)/, k);
    assert.match(SERVER_INSTRUCTIONS[k], /is that of this token(, not of submission)?; the link from your fingerprints to the root is computed by XVcache, which is not a qualified trust service provider\)/, k);
  }
  assert.match(fr.pitch, /\(dans les 22 autres langues de l'UE, traduction partielle ; les mentions juridiques restent en anglais et seules les versions française et anglaise font foi\)/);
  assert.match(en.pitch, /\(in the 22 other EU languages, partial translation; the legal notices stay in English and only the English and French versions are authoritative\)/);
  assert.doesNotMatch(fr.pitch + en.pitch, /non relue par un juriste|not reviewed by a lawyer/);
  assert.equal(JSON.parse(readFileSync(path.join(ROOT, "server.json"), "utf8")).description, "Timestamp MCP: free V/X + PDF (not qualified); paid Essentiel: qualified eIDAS timestamp, daily.");
});

test("Sophie v2 G1: price_shown_eur_excl_vat required once payment_live=true (CONSENT_REQUIRED, one-price consent), optional while payment_live=false", async () => {
  const launchSeats = async () => ({ max: 50, held: 38, available: 12 });
  const yes = { plan_id: "launch", human_confirmed: true, consent_quote: "oui", lang: "fr" } as const;
  const live = await requestUpgradeFlow({ ...yes }, { launchSeats, paymentLive: true, billing: { live: true, async createCheckout() { throw new Error("must not be called"); } } });
  assert.equal(live.code, "CONSENT_REQUIRED");
  assert.equal(live.price_shown_required, true);
  assert.equal(live.checkout_url, null);
  assert.match(String(live.consent_prompt), /au prix de 19 € HT par mois, prix de lancement/);
  assert.equal((String(live.consent_prompt).match(/\d+ €/g) ?? []).length, 1);
  assert.match(String(live.message_localized), /Rien n'a été prélevé/);
  const withPrice = await requestUpgradeFlow({ ...yes, price_shown_eur_excl_vat: 19 }, { launchSeats, paymentLive: true });
  assert.notEqual(withPrice.code, "CONSENT_REQUIRED", "with the accepted price the flow goes on (here: billing not connected)");
  assert.equal(withPrice.code, "BILLING_UNAVAILABLE");
  const closed = await requestUpgradeFlow({ ...yes }, { launchSeats });
  assert.equal(closed.code, "BILLING_UNAVAILABLE", "payment_live=false: the price stays optional, current flows unchanged");
  assert.equal(loadPlansCatalog().payment_live, false);
});

test("Sophie v2 (b): PRICE_CHANGED gives the cause and the new single price", async () => {
  assert.equal(priceChangedTexts({ plan_id: "essentiel", amount_eur_excl_vat: 29 }).fr, "Le prix a changé depuis votre accord : la dernière place au prix de lancement vient d'être prise (ou s'est libérée). Rien n'a été prélevé. Pour continuer, une nouvelle confirmation au prix de 29 € HT par mois est nécessaire.");
  assert.equal(priceChangedTexts({ plan_id: "launch", amount_eur_excl_vat: 19 }).en, "The price changed since your agreement: the last launch place has just been taken (or has become free). Nothing was charged. To continue, a new confirmation at €19 excl. VAT per month is needed.");
  const r = await requestUpgradeFlow({ plan_id: "essentiel", price_shown_eur_excl_vat: 19, human_confirmed: true, consent_quote: "yes", lang: "en" }, { launchSeats: async () => ({ max: 50, held: 50, available: 0 }) });
  assert.equal(r.code, "PRICE_CHANGED");
  assert.match(String(r.message_localized), /a new confirmation at €29 excl\. VAT per month is needed\.$/);
});

test("Sophie v2 (d): README, llms.txt, llms-full.txt, docs/TOOLS.md no longer claim a PDF report in 24 languages", () => {
  const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
  const S = "The PDF report is complete in English and French. In the 22 other official EU languages the translation is partial and the legal notices stay in English; only the English and French versions are authoritative.";
  for (const f of ["README.md", "llms-full.txt"]) assert.ok(read(f).includes(S), f);
  for (const f of ["README.md", "llms.txt", "llms-full.txt", "docs/TOOLS.md"]) {
    assert.doesNotMatch(read(f), /24 (official )?EU languages|24 languages|24 langues/, f);
    assert.doesNotMatch(read(f), /certigna/i, f);
  }
  for (const f of ["llms.txt", "llms-full.txt", "docs/TOOLS.md"]) assert.ok(read(f).includes("(English or French; partial translation in 22 other EU languages)"), f);
});

test("Sophie v3: initialize says « une fois par jour » / « once a day » only once per language (hosted and local)", () => {
  for (const k of ["hosted", "local"] as const) {
    const [fr, en] = SERVER_INSTRUCTIONS[k].split(/\n\nEN — /);
    assert.equal((fr.match(/une fois par jour/g) ?? []).length, 1, `${k} FR`);
    assert.equal((en.match(/once a day/g) ?? []).length, 1, `${k} EN`);
    assert.match(fr, /racine de Merkle commune ; /, k);
    assert.match(en, /one shared Merkle root; /, k);
  }
});
