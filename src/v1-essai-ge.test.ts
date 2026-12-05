/**
 * G-E1–G-E3 (Sophie, essai libre-service) plus Julien 29/11/2026:
 * dénomination obligatoire, téléphone facultatif, opposition commerciale, durées de conservation,
 * formulaire « Je veux tester » retiré du site local. Aucun e-mail réel, aucun appel Stripe.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { SubscriptionStore, contactEmailHash, type PendingKeyDelivery } from "./subscriptions.js";
import { isToolError } from "./errors.js";
import { requestUpgradeFlow } from "./plans.js";
import { handleKeyPage, keyLinkEmail, KEY_PAGE_PREFIX } from "./key-delivery.js";
import { buildCommercialEmail, simulateSendCommercialEmail, unsubscribeUrl } from "./commercial-email.js";
import {
  TRIAL_LIVE,
  TERMS_VERSION,
  TRIAL_CONSENT_PROMPT_TEXTS,
  trialConsentPrompt,
  TRIAL_COMMERCIAL_CONTACT_NOTICE,
  TRIAL_MARKETING_OPT_OUT_LABEL,
  TRIAL_DATA_RETENTION_MONTHS,
  TRIAL_TERMS_ACCEPTANCE_RETENTION_YEARS,
  PROSPECTING_DATA_RETENTION_YEARS,
  isOptionalPhoneValid,
  addCalendarMonths,
  addCalendarYears,
  COMMERCIAL_UNSUBSCRIBE_PATH,
} from "./v1-rules.js";
import { loadPlansCatalog } from "./plans.js";

const unescHtml = (h: string) => h.replace(/&#x27;|&#39;|&apos;/g, "'");

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-essai-ge-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

async function makeTrialDelivery(name: string, o: { lang?: string; email?: string; now?: () => Date; trial_end?: number } = {}) {
  const dir = path.join(tmp, name);
  await fs.mkdir(dir, { recursive: true });
  const store = new SubscriptionStore(path.join(dir, "subscriptions.json"), o.now, { keyDeliveryTtlMs: 24 * 3600e3 });
  const made = await store.createPairingIfAvailable({
    plan_id: "essentiel",
    lang: o.lang ?? "fr",
    consent: { quote: "oui", at: (o.now ?? (() => new Date()))().toISOString() },
    trial: true,
  });
  if (!("pairing_code" in made)) throw new Error(JSON.stringify(made));
  const created = await store.beginTrialCreation({ pairing_code: made.pairing_code, email: o.email ?? "marie@cabinet.example", price_id: "price_test_essai" });
  if (isToolError(created)) throw new Error(JSON.stringify(created));
  const end = o.trial_end ?? Math.floor(((o.now ?? (() => new Date()))().getTime()) / 1000) + 14 * 86400;
  const done = await store.completeTrialCreation(created.id, {
    customer: `cus_${name}`,
    subscription: `sub_${name}`,
    status: "trialing",
    cancel_at_period_end: true,
    trial_end: end,
  });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.ok(done.ok && done.delivery, "expected a trial key delivery");
  return { store, delivery: (done as { delivery: PendingKeyDelivery }).delivery, email: o.email ?? "marie@cabinet.example", dir };
}

function listen(store: SubscriptionStore): Promise<{ base: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname.startsWith(KEY_PAGE_PREFIX)) {
        void handleKeyPage(req, res, u.pathname.slice(KEY_PAGE_PREFIX.length), store);
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") { reject(new Error("no address")); return; }
      resolve({
        base: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r, j) => srv.close((e) => e ? j(e) : r())),
      });
    });
  });
}

test("G-E1: request_upgrade(trial=true) is BILLING_UNAVAILABLE while TRIAL_LIVE is false (production default)", async () => {
  assert.equal(TRIAL_LIVE, false);
  assert.equal(loadPlansCatalog().payment_live, false);
  const r = await requestUpgradeFlow({ trial: true, lang: "fr", human_confirmed: true, consent_quote: "oui", email: "marie@cabinet.example" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "BILLING_UNAVAILABLE");
  assert.equal((r as { trial_live?: boolean }).trial_live, false);
});

test("G-E1 / G-E2: when the trial is live (test override only), the prompt is Sophie's trial question with no price", async () => {
  const r = await requestUpgradeFlow({ trial: true, lang: "fr" }, { trialLive: true });
  assert.equal(r.ok, false);
  assert.equal(r.code, "CONSENT_REQUIRED");
  const prompt = (r as { consent_prompt?: string }).consent_prompt ?? "";
  assert.equal(prompt, trialConsentPrompt("fr"));
  assert.equal(prompt, TRIAL_CONSENT_PROMPT_TEXTS.fr.replace("{terms_link}", " (https://xvcache.com/fr/conditions-utilisation/#cgv)"));
  assert.doesNotMatch(prompt, /\d+\s*€|EUR|price|prix/i);
  const en = await requestUpgradeFlow({ trial: true, lang: "en" }, { trialLive: true });
  assert.equal((en as { consent_prompt?: string }).consent_prompt, TRIAL_CONSENT_PROMPT_TEXTS.en.replace("{terms_link}", " (https://xvcache.com/terms/#terms-of-sale)"));
});

test("G-E1: a trial key is not shown until Terms acceptance is recorded (date, time, version, email, company name)", async () => {
  const { store, delivery } = await makeTrialDelivery("no-accept");
  const denied = await store.revealDeliveredKey(delivery.token);
  assert.equal(denied.ok, false);
  assert.equal((denied as { state: string }).state, "terms_not_accepted");
  const still = await store.revealDeliveredKey(delivery.token, { acceptTrialTerms: true });
  assert.equal(still.ok, false);
  assert.equal((still as { state: string }).state, "organisation_required");
  const clock = new Date("2026-11-29T17:36:00.000Z");
  const { store: store2, delivery: d2, email } = await makeTrialDelivery("accept-ok", { now: () => clock });
  const ok = await store2.revealDeliveredKey(d2.token, { acceptTrialTerms: true, organisation: "Cabinet Dupont", terms_version: TERMS_VERSION });
  assert.equal(ok.ok, true);
  assert.ok(ok.ok && ok.trial_terms_acceptance);
  const acc = ok.ok ? ok.trial_terms_acceptance! : undefined;
  assert.equal(acc!.email, email);
  assert.equal(acc!.organisation, "Cabinet Dupont");
  assert.equal(acc!.terms_version, TERMS_VERSION);
  assert.equal(acc!.at, clock.toISOString());
  assert.equal(acc!.marketing_opt_out, false);
  assert.equal(acc!.phone, undefined);
});

test("G-E3: trial key-link email uses Sophie's wording and the date fallback when the end date is unknown", () => {
  const known = keyLinkEmail({ link: "https://mcp.example.invalid/key/tok", expires_at: "2026-11-30T12:00:00.000Z", lang: "fr", trial: true, trial_end: "2026-12-13T12:00:00.000Z", unsubscribeUrl: "https://mcp.example.invalid/unsubscribe?token=tok-demo"});
  assert.equal(known.subject, "XVcache : votre lien pour afficher votre clé d'essai (usage unique)");
  assert.match(known.text, /Votre essai gratuit de 14 jours de XVcache Coffre horodaté a commencé/);
  assert.doesNotMatch(known.text, /Merci pour votre abonnement/);
  assert.doesNotMatch(known.text, /facture/i);
  const fallbackFr = keyLinkEmail({ link: "https://mcp.example.invalid/key/tok", expires_at: "2026-11-30T12:00:00.000Z", lang: "fr", trial: true, unsubscribeUrl: "https://mcp.example.invalid/unsubscribe?token=tok-demo"});
  assert.match(fallbackFr.text, /Il prendra fin 14 jours après sa création/);
  const fallbackEn = keyLinkEmail({ link: "https://mcp.example.invalid/key/tok", expires_at: "2026-11-30T12:00:00.000Z", lang: "en", trial: true, unsubscribeUrl: "https://mcp.example.invalid/unsubscribe?token=tok-demo"});
  assert.equal(fallbackEn.subject, "XVcache: your link to view your trial key (one-time)");
  assert.match(fallbackEn.text, /It will end 14 days after it was created/);
  assert.match(known.text, /https:\/\/mcp\.example\.invalid\/unsubscribe\?token=tok-demo/);
  assert.match(known.text, /contact@xvcache\.com/);
  assert.match(known.html, /href="https:\/\/mcp\.example\.invalid\/unsubscribe\?token=tok-demo"/);
  assert.match(known.html, /Se désinscrire/);
  assert.match(fallbackEn.html, /Unsubscribe/);
});

test("dénomination: empty company name does not reveal the key; FR and EN errors are clear", async () => {
  for (const lang of ["fr", "en"] as const) {
    const { store, delivery } = await makeTrialDelivery(`org-empty-${lang}`, { lang });
    const httpSrv = await listen(store);
    try {
      const empty = await store.revealDeliveredKey(delivery.token, { acceptTrialTerms: true, organisation: "   " });
      assert.equal(empty.ok, false);
      assert.equal((empty as { state: string }).state, "organisation_required");
      const body = new URLSearchParams({ accept_trial_terms: "1", organisation: "", phone: "" }).toString();
      const r = await fetch(`${httpSrv.base}${KEY_PAGE_PREFIX}${delivery.token}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
      assert.equal(r.status, 200);
      const html = await r.text();
      assert.doesNotMatch(html, /<code>xvc_/);
      if (lang === "fr") assert.match(html, /Indiquez la dénomination de la société pour afficher la clé/);
      else assert.match(html, /Enter the company name to show the key/);
    } finally {
      await httpSrv.close();
    }
  }
});

test("optional phone: empty is accepted; invalid format is refused; valid format is recorded", async () => {
  assert.equal(isOptionalPhoneValid(""), true);
  assert.equal(isOptionalPhoneValid("   "), true);
  assert.equal(isOptionalPhoneValid("06 12 34 56 78"), true);
  assert.equal(isOptionalPhoneValid("+33 6 12 34 56 78"), true);
  assert.equal(isOptionalPhoneValid("abc"), false);
  assert.equal(isOptionalPhoneValid("123"), false);

  const { store, delivery } = await makeTrialDelivery("phone-empty");
  const okEmpty = await store.revealDeliveredKey(delivery.token, { acceptTrialTerms: true, organisation: "SARL Test" });
  assert.equal(okEmpty.ok, true);
  assert.equal(okEmpty.ok && okEmpty.trial_terms_acceptance?.phone, undefined);

  const { store: s2, delivery: d2 } = await makeTrialDelivery("phone-bad");
  const bad = await s2.revealDeliveredKey(d2.token, { acceptTrialTerms: true, organisation: "SARL Test", phone: "12" });
  assert.equal(bad.ok, false);
  assert.equal((bad as { state: string }).state, "phone_invalid");
  const { store: s3, delivery: d3 } = await makeTrialDelivery("phone-ok");
  const good = await s3.revealDeliveredKey(d3.token, { acceptTrialTerms: true, organisation: "SARL Test", phone: "+33 6 12 34 56 78" });
  assert.equal(good.ok, true);
  assert.equal(good.ok && good.trial_terms_acceptance?.phone, "+33 6 12 34 56 78");
});

test("marketing opt-out box is not pre-ticked; checked and unchecked states are recorded with the acceptance", async () => {
  const { store, delivery } = await makeTrialDelivery("optout-html", { lang: "fr" });
  const httpSrv = await listen(store);
  try {
    const r = await fetch(`${httpSrv.base}${KEY_PAGE_PREFIX}${delivery.token}`);
    const html = await r.text();
    assert.match(html, /name="marketing_opt_out"/);
    assert.doesNotMatch(html, /name="marketing_opt_out"[^>]*checked/);
    assert.match(html, /name="accept_trial_terms"/);
    assert.doesNotMatch(html, /name="accept_trial_terms"[^>]*checked/);
    const visible = unescHtml(html);
    assert.equal(visible.includes(TRIAL_MARKETING_OPT_OUT_LABEL.fr), true);
    assert.equal(visible.includes(TRIAL_COMMERCIAL_CONTACT_NOTICE.fr), true);
    assert.match(html, /https:\/\/xvcache\.com\/fr\/confidentialite\//);
    assert.match(html, /Politique de confidentialité/);
  } finally {
    await httpSrv.close();
  }

  const { store: sOff, delivery: dOff } = await makeTrialDelivery("optout-off");
  const off = await sOff.revealDeliveredKey(dOff.token, { acceptTrialTerms: true, organisation: "Cabinet A", marketing_opt_out: false });
  assert.equal(off.ok && off.trial_terms_acceptance?.marketing_opt_out, false);
  assert.equal(await sOff.isMarketingOpposed("marie@cabinet.example"), false);

  const { store: sOn, delivery: dOn, email } = await makeTrialDelivery("optout-on", { email: "optout@cabinet.example" });
  const on = await sOn.revealDeliveredKey(dOn.token, { acceptTrialTerms: true, organisation: "Cabinet B", marketing_opt_out: true });
  assert.equal(on.ok && on.trial_terms_acceptance?.marketing_opt_out, true);
  assert.equal(await sOn.isMarketingOpposed(email), true);
});

test("commercial emails: unsubscribe link required; opposition list and opt-out box block them; service emails still go out; simulation only", async () => {
  const { store, delivery, email } = await makeTrialDelivery("commercial-ok", { email: "prospect@cabinet.example" });
  await store.revealDeliveredKey(delivery.token, { acceptTrialTerms: true, organisation: "Cabinet C" });
  const url = unsubscribeUrl("https://mcp.example.invalid", "tok-demo");
  assert.match(url, new RegExp(COMMERCIAL_UNSUBSCRIBE_PATH));
  const sent = await simulateSendCommercialEmail(store, {
    to: email,
    lang: "fr",
    subject: "XVcache : nos offres",
    text: "Présentation de l'offre Essentiel.",
    unsubscribeUrl: url,
  });
  assert.equal(sent.sent, true);
  assert.equal(sent.simulated, true);
  assert.ok(sent.sent && sent.message.html.includes(url));
  assert.ok(sent.sent && sent.message.text.includes(url));
  assert.match(sent.sent ? sent.message.html : "", /désinscrire|Unsubscribe/i);

  const missing = buildCommercialEmail({ lang: "fr", subject: "x", text: "y", unsubscribeUrl: "" });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.reason, "missing_unsubscribe_link");
  const missingSend = await simulateSendCommercialEmail(store, { to: email, lang: "fr", subject: "x", text: "y", unsubscribeUrl: "" });
  assert.equal(missingSend.sent, false);
  if (!missingSend.sent) assert.equal(missingSend.reason, "missing_unsubscribe_link");

  const { store: listed, email: listedEmail } = await makeTrialDelivery("commercial-list", { email: "listed@cabinet.example" });
  await listed.addMarketingOpposition(listedEmail, "list");
  const blockedList = await simulateSendCommercialEmail(listed, {
    to: listedEmail, lang: "fr", subject: "offre", text: "bonjour", unsubscribeUrl: url,
  });
  assert.equal(blockedList.sent, false);
  if (!blockedList.sent) assert.equal(blockedList.reason, "marketing_opted_out");

  const { store: boxed, delivery: dBox, email: boxEmail } = await makeTrialDelivery("commercial-box", { email: "box@cabinet.example" });
  await boxed.revealDeliveredKey(dBox.token, { acceptTrialTerms: true, organisation: "Cabinet D", marketing_opt_out: true });
  const blockedBox = await simulateSendCommercialEmail(boxed, {
    to: boxEmail, lang: "en", subject: "offer", text: "hello", unsubscribeUrl: url,
  });
  assert.equal(blockedBox.sent, false);
  if (!blockedBox.sent) assert.equal(blockedBox.reason, "marketing_opted_out");

  // Service / key-link email is still produced (and would still be sent) even when the person opted out.
  const service = keyLinkEmail({ link: "https://mcp.example.invalid/key/tok", expires_at: "2026-11-30T12:00:00.000Z", lang: "fr", trial: true, unsubscribeUrl: "https://mcp.example.invalid/unsubscribe?token=tok-demo"});
  assert.equal(service.subject.startsWith("XVcache : votre lien"), true);
  assert.equal(await boxed.isMarketingOpposed(boxEmail), true);
});

test("retention constants: 6 months (trial data), 5 years (acceptance proof), 3 years (prospecting); purge honours them", async () => {
  assert.equal(TRIAL_DATA_RETENTION_MONTHS, 6);
  assert.equal(TRIAL_TERMS_ACCEPTANCE_RETENTION_YEARS, 5);
  assert.equal(PROSPECTING_DATA_RETENTION_YEARS, 3);

  const start = new Date("2026-11-29T12:00:00.000Z");
  let now = start;
  const { store, delivery, email, dir } = await makeTrialDelivery("retention", {
    now: () => now,
    trial_end: Math.floor(start.getTime() / 1000),
    email: "keep@cabinet.example",
  });
  const revealed = await store.revealDeliveredKey(delivery.token, {
    acceptTrialTerms: true,
    organisation: "Cabinet E",
    phone: "0612345678",
  });
  assert.equal(revealed.ok, true);
  await store.recordProspectingContact(email, start);

  const plus5m = addCalendarMonths(start, 5);
  const early = await store.purgeExpiredPersonalData(plus5m);
  assert.equal(early.purged_prospecting, 0);
  assert.equal(early.purged_trial_data, 0);
  assert.equal(early.purged_acceptance, 0);
  const prospects = await store.listProspecting();
  assert.equal(prospects.length, 1);
  assert.equal(prospects[0].email_hash, contactEmailHash(email));

  const afterTrial = addCalendarMonths(new Date(start.toISOString()), 6);
  const mid = await store.purgeExpiredPersonalData(afterTrial);
  assert.equal(mid.purged_trial_data, 1);
  assert.equal(mid.purged_acceptance, 0);
  assert.equal(mid.purged_prospecting, 0);
  const midData = JSON.parse(await fs.readFile(path.join(dir, "subscriptions.json"), "utf8"));
  const midDeliv = midData.key_deliveries[0];
  assert.equal(midDeliv.email, "", "operational delivery email purged at 6 months");
  assert.equal(midDeliv.trial_terms_acceptance.email, "keep@cabinet.example", "acceptance proof keeps the email");
  assert.equal(midDeliv.trial_terms_acceptance.phone, undefined, "phone leaves the trial data at 6 months");
  const midProspects = await store.listProspecting();
  assert.equal(midProspects.length, 1);
  assert.equal(midProspects[0].phone, "0612345678", "phone stays on the prospecting record when there is no opposition");
  assert.ok(midProspects[0].last_inbound_contact_at);

  const after3 = addCalendarYears(start, 3);
  const late = await store.purgeExpiredPersonalData(after3);
  assert.equal(late.purged_prospecting, 1);
  assert.equal(late.purged_acceptance, 0);
  assert.equal((await store.listProspecting()).length, 0);

  const after5 = addCalendarYears(start, 5);
  const last = await store.purgeExpiredPersonalData(after5);
  assert.equal(last.purged_acceptance, 1);
});

test("the local site build no longer contains the « Je veux tester » form", async () => {
  const site = "/workspace/xvcache-site-20261122/site";
  const tryEn = await fs.readFile(path.join(site, "try", "index.html"), "utf8");
  const tryFr = await fs.readFile(path.join(site, "fr", "tester", "index.html"), "utf8");
  for (const html of [tryEn, tryFr]) {
    assert.doesNotMatch(html, /id="tryform"/);
    assert.doesNotMatch(html, /<form\b/i);
    assert.doesNotMatch(html, /tryform\.js/);
  }
  const frText = unescHtml(tryFr);
  const enText = unescHtml(tryEn);
  assert.equal(frText.includes("Essai gratuit de 14 jours (pas encore ouvert)"), true);
  assert.equal(enText.includes("14-day free trial (not open yet)"), true);
  assert.equal(frText.includes("À son ouverture, l'essai se lancera depuis votre assistant IA connecté au serveur hébergé XVcache"), true);
  assert.equal(enText.includes("Once it opens, you will start the trial from your AI assistant connected to the XVcache hosted server"), true);
  await assert.rejects(fs.access(path.join(site, "try", "thanks", "index.html")));
  await assert.rejects(fs.access(path.join(site, "fr", "tester", "merci", "index.html")));
  await assert.rejects(fs.access(path.join(site, "assets", "tryform.js")));
  // Pages légales définitives du 30/11/2026 (site a92e8f6) : texte visible (balises retirées), sans nom de prestataire.
  const visibleText = (h: string) => unescHtml(h.replace(/<[^>]+>/g, "")).replace(/&amp;/g, "&").replace(/\s+/g, " ");
  const privacyFr = visibleText(await fs.readFile(path.join(site, "fr", "confidentialite", "index.html"), "utf8"));
  assert.match(privacyFr, /[Ee]ssai gratuit/);
  assert.doesNotMatch(privacyFr, /Formulaire de demande de démonstration/);
  assert.doesNotMatch(privacyFr, /À VALIDER/);
  assert.match(privacyFr, /3 ans après votre dernier contact avec nous/);
  assert.match(privacyFr, /nous pourrons vous contacter par e-mail ou par téléphone, pendant et après l'essai/);
  assert.match(privacyFr, /liste d'opposition/);
  assert.match(privacyFr, /gestion technique des essais/);
  assert.match(privacyFr, /art\. 14 du RGPD/);
  assert.match(privacyFr, /contact@xvcache\.com/);
  const privacyEn = visibleText(await fs.readFile(path.join(site, "privacy", "index.html"), "utf8"));
  assert.match(privacyEn, /objection list/);
  assert.match(privacyEn, /Art\. 14 GDPR/);
  assert.match(privacyEn, /Data Privacy Framework/);
  for (const t of [privacyFr, privacyEn]) assert.doesNotMatch(t, /Cloudflare|Stripe|OVH|FreeTSA|OpenTimestamps|Certigna/);
});
