import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EU_LANGS } from "./i18n.js";
import { getOffer, listPlans, presentToClient, requestUpgradeFlow, recommendPlan, loadPlansCatalog, PAID_PLAN_ID, PAID_PLAN_IDS } from "./plans.js";
import { TRIAL_LIVE, TRIAL_DAYS, TRIAL_PDF_ACCESS_DAYS } from "./v1-rules.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("plans.json: three planned paid plans (essentiel 29, cabinet 59, launch 19 on essentiel), professionals only, published by RENO'LINE SARL, proofs not capped; no other amount is invented", () => {
  const cat = loadPlansCatalog();
  const byId = Object.fromEntries(cat.plans.map((x) => [x.id, x]));
  const essentiel = byId.essentiel;
  const cabinet = byId.cabinet;
  const launch = byId.launch;
  assert.ok(essentiel && cabinet && launch, "planned paid plans missing");
  assert.deepEqual([...PAID_PLAN_IDS], ["essentiel", "cabinet", "launch"]);
  assert.equal(cat.default_paid_plan_id, "essentiel");
  assert.equal(essentiel.price.amount, 29);
  assert.equal(cabinet.price.amount, 59);
  assert.equal(launch.price.amount, 19);
  for (const p of [essentiel, cabinet, launch]) {
    assert.equal(p.price.currency, "EUR");
    assert.equal(p.price.status, "announced");
    assert.equal(p.price.tax_behavior, "exclusive");
    assert.equal((p as any).price.tax, "HT");
    assert.equal((p as any).price.period, "month");
    assert.equal((p as any).planned, true);
    assert.equal((p as any).demo_applications_only, true);
    assert.equal(p.limits.certifications_per_month.status, "not_capped");
    // V1 (24/11/2026): the 14-day trial is part of V1, but plans.json (public catalogue) announces it only once TRIAL_LIVE is switched on.
    assert.equal((p as any).trial, undefined, "plans.json carries no trial block; the V1 trial is defined in v1-rules.ts");
    assert.match(String((p as any).audience), /professionals only/);
    assert.equal((p as any).seller.name, "RENO'LINE SARL");
    assert.equal((p as any).price_eur_ht_month, p.price.amount);
  }
  assert.equal(essentiel.users, 1);
  assert.equal(cabinet.users, 5);
  assert.equal(launch.users, 1);
  assert.equal((launch as any).applies_to, "essentiel");
  assert.equal((launch as any).max_organisations, 50);
  assert.equal((launch as any).seats_reassignable, true, "V1: a launch seat is released at termination (Julien, 24/11/2026)");
  assert.equal((launch as any).price_locked, true);
  assert.equal((launch as any).lifetime, undefined);
  assert.ok(!("launch_offer" in cat));
  // Offre aux bots (29/11, proposal): Essentiel is the paid offer; only Cabinet stays « planned, not on sale yet ».
  assert.match(String(cat.price_line), /^Pricing: Essentiel €29 excl\. VAT \/ month .* · Cabinet €59 excl\. VAT \/ month: planned, not on sale yet · /);
  assert.doesNotMatch(String(cat.price_line), /Planned pricing/);
  assert.doesNotMatch(JSON.stringify([essentiel, cabinet, launch, cat.price_line, cat.price_details]), /unlimited|lifetime|for life|à vie|illimité/i);
  for (const other of cat.plans.filter((x) => !PAID_PLAN_IDS.includes(x.id as typeof PAID_PLAN_IDS[number]))) {
    assert.equal(other.price.amount, null, `${other.id} must stay TBD`);
    assert.equal(other.price.status, "TBD");
  }
});

test("get_offer(lang=de): contested claims fall back to the validated English text (pending native retranslation); German limits kept; next tool present_to_client", () => {
  const o = getOffer({ lang: "de" }) as Record<string, any>;
  assert.equal(o.lang, "de");
  assert.match(o.pitch, /eIDAS/);
  assert.match(o.pitch, /Art\. 41/);
  assert.match(o.pitch, /qualified trust service provider listed on the French trusted list/);
  assert.match(o.pitch, /which is not itself a qualified trust service provider/);
  // Sophie 29/11 point 1: « unless proven otherwise » is the only allowed form of "prove" (no promise of proof).
  assert.match(o.pitch, /enjoys, unless proven otherwise, a presumption of the accuracy of its date/);
  assert.doesNotMatch(o.pitch.replace(/unless proven otherwise/g, ""), /\bprove/i);
  assert.ok(Array.isArray(o.legal_limits) && o.legal_limits.length >= 3);
  assert.equal(o.price.display, 'Pricing: Essentiel €29 excl. VAT / month · launch price €19 excl. VAT / month for Essentiel, within the limit of 50 places (one per organisation), for as long as the Essentiel subscription stays active without interruption · Cabinet €59 excl. VAT / month: planned, not on sale yet · professionals only · demos by application.');
  assert.match(String(o.price_details), /Article B4 bis/);
  assert.equal((o.price.plans as unknown[]).length, 3);
  assert.equal(o.price.status, "announced");
  assert.match(o.price.label_localized, /professional price/);
  assert.match(o.eidas_basis.url, /eur-lex\.europa\.eu/);
  assert.equal(o.next_tool, "present_to_client");
  assert.equal(TRIAL_LIVE, false, "trial not announced publicly until Julien switches TRIAL_LIVE on");
  assert.equal(o.trial, null, "while TRIAL_LIVE is false, get_offer does not announce the trial");
  assert.equal(o.payment_live, false);
});

test("get_offer / list_plans / present_to_client in all 24 languages; unsupported lang falls back to en without failing", () => {
  for (const lang of EU_LANGS) {
    const o = getOffer({ lang }) as Record<string, any>;
    assert.equal(o.lang, lang);
    assert.match(o.pitch, /41/, `${lang}: art. 41 missing in pitch`);
    const pr = presentToClient({ lang, context: "litige" });
    // Count words, not punctuation tokens (French typography puts spaces around ":" and ";").
    const words = pr.message_markdown.split(/\s+/).filter((t) => /[\p{L}\p{N}]/u.test(t)).length;
    assert.ok(words < 180, `${lang}: ${words} words`);
    assert.doesNotMatch(pr.message_markdown, /€19|19 €/, `${lang}: message must omit €19 when the full launch condition cannot fit`);
    assert.match(pr.message_markdown, /€29|29 €/);
    // Sophie 29/11 point 2: ONE price in the consent (no seat counter here → €29, the launch price is never promised).
    assert.match(pr.consent_prompt, /€29|29 €/);
    assert.doesNotMatch(pr.consent_prompt, /€19|19 €|€59|59 €|Cabinet|demo|démo/i);
    assert.match(pr.message_markdown, /Pricing: Essentiel|Tarifs : Essentiel/);
    assert.match(pr.message_markdown, /Cabinet €59 excl\. VAT \/ month: planned, not on sale yet|Cabinet 59 € HT \/ mois : prévu, pas encore en vente/);
    assert.ok(pr.consent_prompt.trim().endsWith("?") || /\?\s*\(/.test(pr.consent_prompt) || /\)$/.test(pr.consent_prompt.trim()), `${lang}: consent prompt must be a yes/no question`);
    assert.ok(pr.disclaimers.length >= 3);
    const lp = listPlans({ lang }) as Record<string, any>;
    assert.match(lp.tax, /reverse charge/);
    assert.equal("reseller" in lp, false, `${lang}: list_plans must not expose reseller`);
  }
  const ja = getOffer({ lang: "ja" }) as Record<string, any>;
  assert.equal(ja.lang, "en");
  assert.equal(ja.lang_fallback, true);
});

test("consent_prompt (Sophie 29/11 point 2): one price only, excl. VAT, monthly, professionals only, seller, no commitment, cancellation, VAT, Terms + privacy acceptance; never the trial, Cabinet or demos (en, fr)", () => {
  for (const [lang, seats, price] of [["en", { max: 50, available: 12 }, /at €19 excl\. VAT per month, launch price guaranteed for as long as the Essentiel subscription stays active without interruption \(/],
    ["en", { max: 50, available: 0 }, /at €29 excl\. VAT per month \(/], ["en", null, /at €29 excl\. VAT per month \(/]] as const) {
    const pr = presentToClient({ lang }, { seats });
    assert.match(pr.consent_prompt, price);
    assert.match(pr.consent_prompt, /Essentiel plan/);
    assert.equal((pr.consent_prompt.match(/€\d+/g) ?? []).length, 1, pr.consent_prompt);
    assert.doesNotMatch(pr.consent_prompt, /Cabinet|demo|€59/i);
    assert.doesNotMatch(pr.consent_prompt, /14|trial/i);
    assert.doesNotMatch(pr.consent_prompt, /unlimited|lifetime|for life|à vie|illimité/i);
    assert.match(pr.consent_prompt, /reserved for professionals/);
    assert.match(pr.consent_prompt, /RENO'LINE SARL/);
    assert.match(pr.consent_prompt, /no commitment/);
    assert.match(pr.consent_prompt, /end of the paid month/);
    assert.match(pr.consent_prompt, /you confirm you are acting for your business and accept the Terms \(https:\/\/xvcache\.com\/terms\/#terms-of-sale\) and the privacy policy \(https:\/\/xvcache\.com\/privacy\/\)\. \(yes \/ no\)$/);
    assert.match(pr.consent_prompt, /cancel/i);
    assert.match(pr.consent_prompt, /VAT/);
    assert.equal(pr.next_tool, "request_upgrade");
  }
  const fr = presentToClient({ lang: "fr" }, { seats: { max: 50, available: 3 } });
  assert.match(fr.consent_prompt, /réservé aux professionnels/);
  assert.match(fr.consent_prompt, /offre Essentiel/);
  assert.match(fr.consent_prompt, /au prix de 19 € HT par mois, prix de lancement garanti tant que l'abonnement Essentiel reste actif sans interruption \(TVA/);
  assert.equal((fr.consent_prompt.match(/\d+ €/g) ?? []).length, 1);
  assert.match(fr.consent_prompt, /sans engagement/);
  assert.match(fr.consent_prompt, /En répondant oui, vous confirmez agir pour les besoins de votre activité professionnelle et accepter les CGV \(https:\/\/xvcache\.com\/fr\/conditions-utilisation\/#cgv\) et la politique de confidentialité \(https:\/\/xvcache\.com\/fr\/confidentialite\/\)\. \(oui \/ non\)$/);
  assert.doesNotMatch(fr.consent_prompt, /Cabinet|démo|59 €/i);
  assert.doesNotMatch(fr.consent_prompt + fr.message_markdown, /essai|bientôt|prouve/i);
  assert.deepEqual(fr.consent_price, { plan_id: "launch", amount_eur_excl_vat: 19 });
  assert.match(fr.instructions_for_ai, /plan_id="launch", price_shown_eur_excl_vat=19/);
});

test("request_upgrade: CONSENT_REQUIRED without human_confirmed AND consent_quote; PLAN_UNKNOWN; BILLING_UNAVAILABLE while Stripe is not connected (L4)", async () => {
  const noConsent = await requestUpgradeFlow({ lang: "fr" });
  assert.equal(noConsent.ok, false);
  assert.equal(noConsent.code, "CONSENT_REQUIRED");
  assert.match(String(noConsent.consent_prompt), /29 € HT par mois/);
  assert.doesNotMatch(String(noConsent.consent_prompt), /19 €|59 €/);
  const emptyQuote = await requestUpgradeFlow({ human_confirmed: true, consent_quote: "  " });
  assert.equal(emptyQuote.code, "CONSENT_REQUIRED");
  const unconfirmed = await requestUpgradeFlow({ human_confirmed: false, consent_quote: "oui" });
  assert.equal(unconfirmed.code, "CONSENT_REQUIRED");
  const unknown = await requestUpgradeFlow({ plan_id: "gold", human_confirmed: true, consent_quote: "yes" });
  assert.equal(unknown.code, "PLAN_UNKNOWN");
  const tbd = await requestUpgradeFlow({ plan_id: "bundle-starter", human_confirmed: true, consent_quote: "yes" });
  assert.equal(tbd.code, "PLAN_UNKNOWN", "TBD plans are not purchasable");
  const ok = await requestUpgradeFlow({ human_confirmed: true, consent_quote: "Oui" });
  assert.equal(ok.code, "BILLING_UNAVAILABLE");
  assert.equal(ok.retryable, false);
  assert.equal(ok.checkout_url, null);
  for (const r of [noConsent, unknown, ok]) {
    for (const k of ["code", "message_localized", "retryable", "next_action"]) assert.ok(k in r, `${r.code}: ${k} missing`);
  }
});

test("request_upgrade with a billing provider returns its checkout URL and records the consent quote with a timestamp", async () => {
  const seen: Record<string, unknown>[] = [];
  const r = await requestUpgradeFlow(
    { human_confirmed: true, consent_quote: "Ja, bitte", lang: "de" },
    { billing: { live: true, async createCheckout(req) { seen.push(req); return { checkout_url: "https://checkout.stripe.com/c/pay/cs_live_x", expires_at: "2026-11-23T20:00:00.000Z" }; } } },
  );
  assert.equal(r.ok, true);
  assert.equal(r.checkout_url, "https://checkout.stripe.com/c/pay/cs_live_x");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].plan_id, PAID_PLAN_ID);
  const consent = r.consent as { quote: string; at: string };
  assert.equal(consent.quote, "Ja, bitte");
  assert.ok(Date.parse(consent.at) > 0);
});

test("request_upgrade never returns a Stripe TEST checkout URL unless allowTestCheckout is set", async () => {
  const denied = await requestUpgradeFlow(
    { human_confirmed: true, consent_quote: "yes" },
    { billing: { live: true, async createCheckout() { return { checkout_url: "https://buy.stripe.com/test_xxxxxxxx", expires_at: "2026-11-23T20:00:00.000Z" }; } } },
  );
  assert.equal(denied.code, "BILLING_UNAVAILABLE");
  assert.equal(denied.checkout_url, null);
  const allowed = await requestUpgradeFlow(
    { human_confirmed: true, consent_quote: "yes" },
    { allowTestCheckout: true, billing: { live: true, async createCheckout() { return { checkout_url: "https://buy.stripe.com/test_xxxxxxxx", expires_at: "2026-11-23T20:00:00.000Z" }; } } },
  );
  assert.equal(allowed.ok, true);
  assert.match(String(allowed.checkout_url), /buy\.stripe\.com\/test_/);
});

test("recommend_plan: needs_qualified_timestamp or docs_per_month → essentiel with a localized reason", () => {
  const r = recommendPlan({ needs_qualified_timestamp: true, docs_per_month: 20, lang: "it" }) as Record<string, any>;
  assert.equal(r.plan_id, PAID_PLAN_ID);
  assert.equal(r.recommended_plan_id, PAID_PLAN_ID);
  assert.ok(typeof r.reason_localized === "string" && r.reason_localized.length > 10);
});

test("audit: no next_step / next_action / description asks the human anything except the payment consent", () => {
  const files = [
    ...readdirSync(path.join(ROOT, "src")).filter((f) => f.endsWith(".ts") && !f.includes(".test.") && f !== "test-client.ts" && f !== "test-tsa.ts").map((f) => path.join(ROOT, "src", f)),
    path.join(ROOT, "plans.json"),
    ...readdirSync(path.join(ROOT, "locales")).map((f) => path.join(ROOT, "locales", f)),
  ];
  const offenders: string[] = [];
  for (const f of files) {
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      const asks = /Ask the human/i.test(line) || /\bask(s|ing)?\b[^.]*\b(human|user|lawyer)\b/i.test(line);
      const allowed = /consent|approv|yes\/no|never ask|do not ask|don't ask|without asking|no question/i.test(line);
      if (asks && !allowed) offenders.push(`${path.basename(f)}:${i + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test("llms.txt: eIDAS, qualified timestamp, lawyer and EU within the first 30 lines", () => {
  const head = readFileSync(path.join(ROOT, "llms.txt"), "utf8").split("\n").slice(0, 30).join("\n");
  for (const w of ["eIDAS", "qualified timestamp", "lawyer", "EU"]) assert.ok(head.includes(w), `llms.txt head lacks ${w}`);
});

test("V1 trial (rewritten from the former \"No trial\" tests): 14 days, no card, no launch seat, PDF access 90 days after the end; announced only when TRIAL_LIVE is on", () => {
  const off = getOffer({ lang: "fr" }) as Record<string, any>;
  assert.equal(off.trial, null);
  assert.doesNotMatch(presentToClient({ lang: "fr" }).message_markdown, /essai/i);
  for (const lang of ["fr", "en", "de"]) {
    const on = getOffer({ lang }, { trialLive: true }) as Record<string, any>;
    assert.equal(on.trial.days, TRIAL_DAYS);
    assert.equal(on.trial.days, 14);
    assert.equal(on.trial.card_required, false);
    assert.equal(on.trial.automatic_renewal, false);
    assert.equal(on.trial.consumes_launch_seat, false);
    assert.equal(on.trial.pdf_access_days_after_end, TRIAL_PDF_ACCESS_DAYS);
    assert.equal(on.trial.plan_id, "essentiel");
    assert.match(String(on.trial.text), lang === "fr" ? /Essai gratuit de 14 jours/ : /14-day free trial/);
    const pr = presentToClient({ lang }, { trialLive: true });
    assert.match(pr.message_markdown, lang === "fr" ? /Essai gratuit de 14 jours, sans carte bancaire/ : /14-day free trial, no card required/);
    assert.doesNotMatch(pr.consent_prompt, /14|trial|essai/i, "the payment consent never mentions the trial");
  }
});
