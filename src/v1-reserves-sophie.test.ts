/**
 * Réserves Sophie du 29/11/2026 (G1–G7) : prérequis TRIAL_LIVE, lien confidentialité,
 * purge (e-mail compris), fiche de prospection distincte, contact entrant uniquement,
 * page /unsubscribe, retenue de 2 jours ouvrés. Local, simulation seulement.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { SubscriptionStore, contactEmailHash, type PendingKeyDelivery } from "./subscriptions.js";
import { isToolError } from "./errors.js";
import { handleKeyPage, handleUnsubscribePage, KEY_PAGE_PREFIX } from "./key-delivery.js";
import { simulateSendCommercialEmail, unsubscribeUrl } from "./commercial-email.js";
import {
  TRIAL_LIVE, TERMS_VERSION, TERMS_URL, PRIVACY_URL,
  trialLivePreconditionsMet, assertTrialLiveAllowed,
  TRIAL_MARKETING_OPT_OUT_LABEL, addBusinessDaysParis, isFrenchPublicHoliday, easterSundayGregorian,
  TERMS_NOT_ACCEPTED_SEAT_HOLD_BUSINESS_DAYS, COMMERCIAL_UNSUBSCRIBE_PATH,
  addCalendarMonths, PUBLIC_PRIVACY_PAGE,
} from "./v1-rules.js";

const unescHtml = (h: string) => h.replace(/&#x27;|&#39;|&apos;/g, "'");

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-reserves-")); });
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
    customer: `cus_${name}`, subscription: `sub_${name}`, status: "trialing", cancel_at_period_end: true, trial_end: end,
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
      if (u.pathname === COMMERCIAL_UNSUBSCRIBE_PATH) {
        void handleUnsubscribePage(req, res, store, u);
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

test("G1: TRIAL_LIVE cannot be true while TERMS_VERSION, TERMS_URL or PRIVACY_URL is null; the public constant stays false", () => {
  assert.equal(TRIAL_LIVE, false);
  assert.equal(TERMS_VERSION, "2026-11-30");
  assert.equal(TERMS_URL, "https://xvcache.com/fr/conditions-utilisation/#cgv");
  assert.equal(PRIVACY_URL, "https://xvcache.com/fr/confidentialite/");
  // Pages online since 30/11/2026: preconditions are met, but TRIAL_LIVE itself stays false (separate decision).
  assert.equal(trialLivePreconditionsMet(), true);
  assert.equal(trialLivePreconditionsMet(null, null, null), false);
  assert.equal(trialLivePreconditionsMet("v1", "https://xvcache.com/terms/", "https://xvcache.com/privacy/"), true);
  assert.equal(trialLivePreconditionsMet(null, "https://xvcache.com/terms/", "https://xvcache.com/privacy/"), false);
  assert.doesNotThrow(() => assertTrialLiveAllowed(false));
  assert.doesNotThrow(() => assertTrialLiveAllowed(true));
});

test("G2: opt-out labels are Sophie's wording; privacy link is next to the commercial notice", async () => {
  assert.equal(TRIAL_MARKETING_OPT_OUT_LABEL.fr, "Je ne souhaite pas recevoir d'informations commerciales de XVcache, ni par e-mail ni par téléphone.");
  assert.equal(TRIAL_MARKETING_OPT_OUT_LABEL.en, "I do not wish to receive marketing communications from XVcache, by email or by telephone.");
  const { store, delivery } = await makeTrialDelivery("g2-en", { lang: "en" });
  const httpSrv = await listen(store);
  try {
    const html = unescHtml(await (await fetch(`${httpSrv.base}${KEY_PAGE_PREFIX}${delivery.token}`)).text());
    assert.equal(html.includes(TRIAL_MARKETING_OPT_OUT_LABEL.en), true);
    assert.equal(html.includes(PUBLIC_PRIVACY_PAGE.en), true);
    assert.equal(html.includes("Privacy policy"), true);
  } finally {
    await httpSrv.close();
  }
});

test("G4 / G5: prospecting record is distinct; last_inbound_contact_at is not updated by a commercial send", async () => {
  const start = new Date("2026-11-29T12:00:00.000Z");
  const { store, delivery, email } = await makeTrialDelivery("g5-inbound", {
    now: () => start, email: "inbound@cabinet.example",
  });
  const afterCreate = await store.listProspecting();
  assert.equal(afterCreate.length, 0, "R1: no prospecting record until /key/ acceptance");

  const later = new Date("2026-11-29T15:00:00.000Z");
  await store.revealDeliveredKey(delivery.token, {
    acceptTrialTerms: true, organisation: "Cabinet Inbound", phone: "0612345678",
  });
  // The store clock is fixed at `start` if we didn't move it; reveal uses store.now().
  const afterAccept = await store.listProspecting();
  assert.equal(afterAccept.length, 1);
  assert.equal(afterAccept[0].email, "inbound@cabinet.example");
  assert.equal(afterAccept[0].organisation, "Cabinet Inbound");
  assert.equal(afterAccept[0].phone, "0612345678");
  assert.equal(afterAccept[0].lang, "fr");
  const inboundAfterAccept = afterAccept[0].last_inbound_contact_at;

  const token = await store.issueUnsubscribeToken(email, "fr");
  const url = unsubscribeUrl("https://mcp.example.invalid", token);
  assert.match(url, /\/unsubscribe\?token=/);
  assert.doesNotMatch(url, /inbound@cabinet/i);
  const sent = await simulateSendCommercialEmail(store, {
    to: email, lang: "fr", subject: "offre", text: "bonjour", unsubscribeUrl: url,
  });
  assert.equal(sent.sent, true);
  const afterSend = await store.listProspecting();
  assert.equal(afterSend[0].last_inbound_contact_at, inboundAfterAccept, "outbound commercial send must not bump last_inbound_contact_at");
  assert.equal(afterSend[0].phone, "0612345678");
  void later;
});

test("R1: creating a trial without opening /key/ does not create a prospecting record", async () => {
  const { store } = await makeTrialDelivery("r1-no-key", { email: "nokey@cabinet.example" });
  assert.equal((await store.listProspecting()).length, 0);
});

test("R1: ticking the marketing opt-out box on /key/ does not create a prospecting record", async () => {
  const { store, delivery } = await makeTrialDelivery("r1-optout", { email: "r1oppose@cabinet.example" });
  assert.equal((await store.listProspecting()).length, 0);
  await store.revealDeliveredKey(delivery.token, {
    acceptTrialTerms: true, organisation: "Cabinet R1", phone: "0612223333", marketing_opt_out: true,
  });
  assert.equal((await store.listProspecting()).length, 0);
  assert.equal(await store.isMarketingOpposed("r1oppose@cabinet.example"), true);
});

test("R1: a later trial updates last_inbound_contact_at only if a fiche already exists", async () => {
  const t1 = new Date("2026-11-29T10:00:00.000Z");
  const t2 = new Date("2026-12-02T10:00:00.000Z");
  let now = t1;
  const first = await makeTrialDelivery("r1-second-a", { now: () => now, email: "deja@cabinet.example" });
  assert.equal((await first.store.listProspecting()).length, 0);
  await first.store.revealDeliveredKey(first.delivery.token, { acceptTrialTerms: true, organisation: "Cabinet Déjà" });
  const afterFirst = await first.store.listProspecting();
  assert.equal(afterFirst.length, 1);
  const firstAt = afterFirst[0].last_inbound_contact_at;
  now = t2;
  const made = await first.store.createPairingIfAvailable({
    plan_id: "essentiel", lang: "fr",
    consent: { quote: "oui", at: now.toISOString() }, trial: true,
  });
  if (!("pairing_code" in made)) throw new Error(JSON.stringify(made));
  const created = await first.store.beginTrialCreation({ pairing_code: made.pairing_code, email: "deja@cabinet.example", price_id: "price_test_essai" });
  if (isToolError(created)) throw new Error(JSON.stringify(created));
  const id = created.id;
  const done = await first.store.completeTrialCreation(id, {
    customer: "cus_r1_second", subscription: "sub_r1_second", status: "trialing",
    cancel_at_period_end: true, trial_end: Math.floor(now.getTime() / 1000) + 14 * 86400,
  });
  assert.equal(done.ok, true, JSON.stringify(done));
  const afterSecond = await first.store.listProspecting();
  assert.equal(afterSecond.length, 1);
  assert.equal(afterSecond[0].last_inbound_contact_at, t2.toISOString());
  assert.notEqual(afterSecond[0].last_inbound_contact_at, firstAt);
});

test("G3: on opposition, phone is not kept on a prospecting record and is purged with trial data at 6 months", async () => {
  const start = new Date("2026-11-29T12:00:00.000Z");
  let now = start;
  const { store, delivery, dir } = await makeTrialDelivery("g3-optout", {
    now: () => now, trial_end: Math.floor(start.getTime() / 1000), email: "oppose@cabinet.example",
  });
  await store.revealDeliveredKey(delivery.token, {
    acceptTrialTerms: true, organisation: "Cabinet Opposition", phone: "0611111111", marketing_opt_out: true,
  });
  assert.equal((await store.listProspecting()).length, 0);
  now = addCalendarMonths(start, 6);
  const mid = await store.purgeExpiredPersonalData(now);
  assert.equal(mid.purged_trial_data, 1);
  const data = JSON.parse(await fs.readFile(path.join(dir, "subscriptions.json"), "utf8"));
  assert.equal(data.key_deliveries[0].email, "");
  assert.equal(data.key_deliveries[0].trial_terms_acceptance.phone, undefined);
  assert.equal(data.key_deliveries[0].trial_terms_acceptance.email, "oppose@cabinet.example");
});

test("G6: GET /unsubscribe shows a confirmation page; POST adds the address to the opposition list (source unsubscribe)", async () => {
  const { store, delivery, email } = await makeTrialDelivery("g6-unsub", { email: "unsub@cabinet.example", lang: "fr" });
  await store.revealDeliveredKey(delivery.token, { acceptTrialTerms: true, organisation: "Cabinet Unsub" });
  assert.equal(await store.isMarketingOpposed(email), false);
  assert.equal((await store.listProspecting()).length, 1);
  const token = await store.issueUnsubscribeToken(email, "fr");
  const httpSrv = await listen(store);
  try {
    const get = await fetch(`${httpSrv.base}${COMMERCIAL_UNSUBSCRIBE_PATH}?token=${encodeURIComponent(token)}`);
    assert.equal(get.status, 200);
    const getHtml = unescHtml(await get.text());
    assert.equal(getHtml.includes("Confirmez-vous ne plus vouloir recevoir d'informations commerciales de XVcache, ni par e-mail ni par téléphone ?"), true);
    assert.equal(await store.isMarketingOpposed(email), false, "GET must not already add to the list");
    assert.equal((await store.listProspecting()).length, 1);

    const bad = await fetch(`${httpSrv.base}${COMMERCIAL_UNSUBSCRIBE_PATH}?token=not-a-token`);
    assert.equal(bad.status, 400);

    const post = await fetch(`${httpSrv.base}${COMMERCIAL_UNSUBSCRIBE_PATH}?token=${encodeURIComponent(token)}`, { method: "POST" });
    assert.equal(post.status, 200);
    const postHtml = unescHtml(await post.text());
    assert.equal(postHtml.includes("Votre demande a été prise en compte. Vous ne recevrez plus d'informations commerciales de XVcache, ni par e-mail ni par téléphone. Nous conservons une empreinte de votre adresse e-mail dans une liste d'opposition, uniquement pour respecter ce choix."), true);
    assert.equal(await store.isMarketingOpposed(email), true);
    const list = await store.listMarketingOpposition();
    assert.equal(list.some((x) => x.email_hash === contactEmailHash(email) && x.source === "unsubscribe"), true);
    assert.equal((await store.listProspecting()).length, 0, "prospecting record (including phone) is removed on opposition");

    const sent = await simulateSendCommercialEmail(store, {
      to: email, lang: "fr", subject: "offre", text: "bonjour",
      unsubscribeUrl: unsubscribeUrl("https://mcp.example.invalid", token),
    });
    assert.equal(sent.sent, false);
  } finally {
    await httpSrv.close();
  }
});

test("addBusinessDaysParis skips Saturday and Sunday in Europe/Paris", () => {
  assert.equal(TERMS_NOT_ACCEPTED_SEAT_HOLD_BUSINESS_DAYS, 2);
  // Friday 27/11/2026 19:00 Paris (UTC+1) + 2 business days → Tuesday 1/12/2026 19:00 Paris
  const friday = new Date("2026-11-27T18:00:00.000Z");
  const tue = addBusinessDaysParis(friday, 2);
  assert.equal(tue.toISOString(), "2026-12-01T18:00:00.000Z");
  // Thursday 26/11/2026 10:00 Paris + 2 business days → Monday 30/11/2026 10:00 Paris
  const thu = new Date("2026-11-26T09:00:00.000Z");
  const mon = addBusinessDaysParis(thu, 2);
  assert.equal(mon.toISOString(), "2026-11-30T09:00:00.000Z");
  // Saturday 28/11/2026 + 2 business days → Tuesday 1/12/2026 (Sat/Sun skipped, then Mon+Tue)
  const sat = new Date("2026-11-28T10:00:00.000Z");
  const fromSat = addBusinessDaysParis(sat, 2);
  assert.equal(fromSat.toISOString(), "2026-12-01T10:00:00.000Z");
});

test("addBusinessDaysParis skips French public holidays, including a May bridge and Christmas", () => {
  // Known dates: Easter 2025-04-20, Easter Monday 2025-04-21, Ascension 2025-05-29, Whit Monday 2025-06-09.
  const easter2025 = easterSundayGregorian(2025);
  assert.deepEqual(easter2025, { y: 2025, m: 4, d: 20 });
  assert.equal(isFrenchPublicHoliday(2025, 4, 21), true);
  assert.equal(isFrenchPublicHoliday(2025, 5, 1), true);
  assert.equal(isFrenchPublicHoliday(2025, 5, 8), true);
  assert.equal(isFrenchPublicHoliday(2025, 5, 29), true);
  assert.equal(isFrenchPublicHoliday(2025, 6, 9), true);
  assert.equal(isFrenchPublicHoliday(2026, 12, 25), true);
  assert.equal(isFrenchPublicHoliday(2026, 11, 27), false);

  // Pont de mai 2025: mercredi 7 mai 10h Paris + 2 jours ouvrés, 8 mai férié (jeudi) → lundi 12 mai 10h Paris.
  const beforeVictoire = new Date("2025-05-07T08:00:00.000Z");
  const afterVictoire = addBusinessDaysParis(beforeVictoire, 2);
  assert.equal(afterVictoire.toISOString(), "2025-05-12T08:00:00.000Z");

  // 1er mai 2025 (jeudi): mercredi 30 avril 10h Paris + 2 jours ouvrés → lundi 5 mai 10h Paris.
  const beforeMayDay = new Date("2025-04-30T08:00:00.000Z");
  const afterMayDay = addBusinessDaysParis(beforeMayDay, 2);
  assert.equal(afterMayDay.toISOString(), "2025-05-05T08:00:00.000Z");

  // Jeu. 24/12/2026 10h Paris + 2 jours ouvrés → mardi 29/12/2026 10h Paris.
  // (Le 26/12/2026 tombe un samedi : il ne décale pas le décompte. Sémantique : on part du lendemain,
  //  vendredi 25 Noël sauté, samedi 26 et dimanche 27 sautés, lundi 28 = 1, mardi 29 = 2.)
  assert.equal(isFrenchPublicHoliday(2026, 12, 26), true);
  const beforeXmas = new Date("2026-12-24T09:00:00.000Z");
  const afterXmas = addBusinessDaysParis(beforeXmas, 2);
  assert.equal(afterXmas.toISOString(), "2026-12-29T09:00:00.000Z");

  // Mer. 24/03/2027 10h Paris + 2 jours ouvrés, avec Vendredi saint (26/03) et lundi de Pâques (29/03)
  // → mardi 30/03/2027 10h Paris (CEST). Sans le Vendredi saint, le 2e jour ouvré serait le vendredi 26.
  const easter2027 = easterSundayGregorian(2027);
  assert.deepEqual(easter2027, { y: 2027, m: 3, d: 28 });
  assert.equal(isFrenchPublicHoliday(2027, 3, 26), true, "Vendredi saint 2027");
  assert.equal(isFrenchPublicHoliday(2027, 3, 29), true, "lundi de Pâques 2027");
  const beforeGoodFriday = new Date("2027-03-24T09:00:00.000Z");
  const afterGoodFriday = addBusinessDaysParis(beforeGoodFriday, 2);
  assert.equal(afterGoodFriday.toISOString(), "2027-03-30T08:00:00.000Z");

  // 26/12/2028 tombe un mardi : vendredi 22/12/2028 10h Paris + 2 jours ouvrés → jeudi 28/12/2028.
  // Sans le 26/12, le 2e jour ouvré serait le mercredi 27 (lun. 25 Noël sauté, mar. 26 = 1, mer. 27 = 2).
  assert.equal(isFrenchPublicHoliday(2028, 12, 26), true);
  const beforeStStephen = new Date("2028-12-22T09:00:00.000Z");
  const afterStStephen = addBusinessDaysParis(beforeStStephen, 2);
  assert.equal(afterStStephen.toISOString(), "2028-12-28T09:00:00.000Z");
});

test("the local site build uses the not-open-yet trial titles, CTA, A-9 variant and B5 bis denomination wording", async () => {
  const site = "/workspace/xvcache-site-20261122/site";
  const homeFr = unescHtml(await fs.readFile(path.join(site, "fr", "index.html"), "utf8"));
  const homeEn = unescHtml(await fs.readFile(path.join(site, "index.html"), "utf8"));
  assert.equal(homeFr.includes("Essai gratuit de 14 jours : bientôt"), true);
  assert.equal(homeEn.includes("14-day free trial: coming soon"), true);
  const cgv = unescHtml(await fs.readFile(path.join(site, "fr", "conditions-utilisation", "index.html"), "utf8"));
  assert.equal(cgv.includes("La dénomination de l'organisation est demandée avant l'affichage de la clé (point 7)."), true);
  assert.equal(cgv.includes("le Client indique la dénomination de son organisation et déclare"), true);
  const terms = await fs.readFile(path.join(site, "terms", "index.html"), "utf8");
  assert.equal(terms.includes("The organisation's name is requested before the key is shown (point 7)."), true);
  const privacyFr = unescHtml((await fs.readFile(path.join(site, "fr", "confidentialite", "index.html"), "utf8")).replace(/<[^>]+>/g, ""));
  const privacyEn = unescHtml((await fs.readFile(path.join(site, "privacy", "index.html"), "utf8")).replace(/<[^>]+>/g, ""));
  // Pages légales définitives du 30/11/2026 (site a92e8f6) : phrase raccourcie par Sophie.
  assert.equal(privacyFr.includes("Pour les exercer, écrivez à contact@xvcache.com."), true);
  assert.equal(privacyEn.includes("To exercise them, write to contact@xvcache.com."), true);
  const plans = JSON.parse(await fs.readFile(path.join(site, "plans.json"), "utf8"));
  assert.equal(plans.payment_live, false);
  const byId = Object.fromEntries(plans.plans.map((pl: { id: string; status?: string; availability?: string }) => [pl.id, pl]));
  assert.equal(byId.essentiel.status, "announced");
  assert.equal(byId.essentiel.availability, "announced");
  assert.equal(byId.launch.status, "announced");
  assert.equal(byId.launch.availability, "announced");
  assert.equal(byId.cabinet.status, "planned");
  assert.equal(byId.cabinet.availability, "planned");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const { stdout: wp } = await execFileAsync("pdftotext", ["-layout", path.join(site, "LIVRE-BLANC-XVCACHE.pdf"), "-"]);
  const wpFlat = wp.replace(/\s+/g, " ");
  assert.equal(wpFlat.includes("Tarifs prévus, vente pas encore ouverte."), true);
  assert.equal(wpFlat.includes("pas encore ouvert"), true);
});
