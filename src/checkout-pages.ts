/**
 * 0.4.1 (Julien 03/12/2026) : pages de retour de paiement (success_url / cancel_url) et message court pour le propriétaire.
 *
 * Règles : rassurer sans stress ; jamais de clé, de jeton, d'identifiant de session / d'abonnement ni d'adresse complète
 * dans la page ; le montant n'est affiché que s'il vient du webhook signé (état local), sinon texte générique ; aucun nom
 * de prestataire de paiement (« notre prestataire de paiement », « portail de gestion ») ; la clé n'est délivrée que par
 * le lien à usage unique de l'e-mail. FR par défaut, EN quand la langue du consentement l'est (convention de la page clé).
 * Textes = BROUILLON à relire par Sophie.
 */
import { CHECKOUT_DONE_PAGES, CHECKOUT_RETURN_PAGES, CHECKOUT_DONE_REFRESH_SECONDS, LAUNCH_CHECKOUT, type CheckoutDoneState } from "./v1-rules.js";

export const CONTACT_EMAIL = "contact@xvcache.com";
export type PageLang = "fr" | "en";
export type CheckoutDoneSummary = { state: CheckoutDoneState; plan_id?: string; lang?: string; amount_total?: number; currency?: string; masked_email?: string;
  key_status?: "sent" | "pending" | "failed" | "revealed" | "expired" | "unavailable" };

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** "22,80 € TTC" / "€22.80 incl. VAT"; undefined when unknown. Only EUR is formatted as a symbol. */
export function formatPaid(amount: number | undefined, currency: string | undefined, lang: PageLang, withTax = true): string | undefined {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || !currency) return undefined;
  const v = (amount / 100).toFixed(2);
  const eur = currency.toLowerCase() === "eur";
  if (lang === "fr") return `${v.replace(".", ",")} ${eur ? "€" : currency.toUpperCase()}${withTax ? " TTC" : ""}`;
  return `${eur ? "€" : currency.toUpperCase() + " "}${v}${withTax ? " incl. VAT" : ""}`;
}

/** English drafts of the done states (the French ones live in v1-rules CHECKOUT_DONE_PAGES). */
const DONE_EN: Record<CheckoutDoneState, { title: string; body: string }> = {
  pending: { title: "Payment being confirmed", body: "We are waiting for confirmation from our payment provider. This page refreshes by itself; you can also close it. If the payment is confirmed, your access key is sent to you by email as a one-time link." },
  paid: { title: "Payment received", body: "Thank you. Your payment is confirmed: everything is in order and there is nothing else to pay." },
  trial: { title: "Free trial registered", body: "Your trial is registered and no payment was taken. Your access key is sent to you by email as a one-time link." },
  failed: { title: "Payment not completed", body: "The payment did not go through or the payment page expired. No key was issued. To try again, ask your assistant again." },
  refused: { title: "Payment not accepted", body: "This payment could not be accepted and no key was issued. If you were charged, the operator refunds it. You can close this page." },
  unknown: { title: "Payment being confirmed", body: "We cannot show the state of this payment yet. If it is confirmed by our payment provider, your access key is sent to you by email as a one-time link." },
};

type Section = { h: string; html: string };
const p = (t: string) => `<p>${esc(t)}</p>`;
const ul = (items: string[]) => `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`;
const mail = `<a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>`;
/** Escaped text with {mail} replaced by the contact link. */
const pm = (t: string) => `<p>${esc(t).replace("{mail}", mail)}</p>`;

function planName(plan: string | undefined, lang: PageLang): string {
  const launch = plan === "launch";
  if (lang === "fr") return `XVcache Coffre horodaté, offre Essentiel${launch ? " (prix de lancement)" : ""}`;
  return `XVcache Coffre horodaté, Essentiel plan${launch ? " (launch price)" : ""}`;
}

function keySection(s: CheckoutDoneSummary, lang: PageLang): Section {
  const fr = lang === "fr";
  const to = s.masked_email ? (fr ? ` à l'adresse ${s.masked_email}` : ` to ${s.masked_email}`) : (fr ? " à l'adresse saisie lors du paiement" : " to the address you entered at checkout");
  const intro = (() => {
    switch (s.key_status) {
      case "sent": return fr ? `Un e-mail vient de vous être envoyé${to}. Il contient un lien personnel à usage unique, valable 24 heures.` : `An email has just been sent${to}. It contains a personal one-time link, valid for 24 hours.`;
      case "revealed": return fr ? "Votre clé a déjà été affichée grâce au lien reçu par e-mail : conservez-la précieusement, elle ne sera plus jamais affichée." : "Your key has already been shown through the link you received by email: keep it safe, it will never be shown again.";
      case "expired": return fr ? "Le lien reçu par e-mail a expiré avant d'être utilisé. Aucun nouveau paiement n'est nécessaire : un nouveau lien peut vous être envoyé (voir ci-dessous)." : "The link sent by email expired before it was used. No new payment is needed: a new link can be sent to you (see below).";
      case "failed": return fr ? `L'envoi automatique de l'e-mail${to} a rencontré un problème. Rien n'est perdu : nous réessayons, et vous pouvez demander un nouveau lien (voir ci-dessous).` : `The automatic email${to} ran into a problem. Nothing is lost: we retry, and you can ask for a new link (see below).`;
      case "unavailable": return fr ? "Le lien de votre clé vous sera envoyé par e-mail par notre équipe. Rien d'autre à payer." : "Our team will email you the link to your key. Nothing else to pay.";
      default: return fr ? `Votre clé d'accès vous est envoyée par e-mail${to}, sous forme d'un lien personnel à usage unique, valable 24 heures. Il arrive en général en quelques instants ; si l'envoi échoue, nous réessayons automatiquement pendant une dizaine de minutes.`
        : `Your access key is sent by email${to}, as a personal one-time link valid for 24 hours. It usually arrives within moments; if sending fails, we retry automatically for about ten minutes.`;
    }
  })();
  const never = fr ? "Par sécurité, la clé elle-même n'est jamais affichée sur cette page ni envoyée par e-mail : seul le lien à usage unique permet de l'afficher, une seule fois."
    : "For your security, the key itself is never shown on this page nor sent by email: only the one-time link shows it, once.";
  const tips = fr ? [
    "Regardez dans le dossier courrier indésirable (spams) et dans les onglets « Promotions » ou « Notifications ».",
    "Vérifiez que l'adresse saisie lors du paiement est la bonne (elle est reprise ci-dessus quand elle est connue, partiellement masquée).",
    "Demandez à votre assistant IA de renvoyer le lien de la clé : un nouveau lien est envoyé sans nouveau paiement (l'ancien cesse de fonctionner).",
    `Toujours rien après 15 minutes ? Écrivez à ${CONTACT_EMAIL} : nous vous répondons personnellement.`,
  ] : [
    "Check your junk / spam folder and the “Promotions” or “Updates” tabs.",
    "Check that the address you entered at checkout is the right one (shown above when known, partly masked).",
    "Ask your AI assistant to resend the key link: a new link is sent with no new payment (the previous one stops working).",
    `Still nothing after 15 minutes? Write to ${CONTACT_EMAIL}: we reply personally.`,
  ];
  return { h: fr ? "Votre clé d'accès arrive par e-mail" : "Your access key arrives by email",
    html: p(intro) + p(never) + `<p><strong>${esc(fr ? "Vous ne le voyez pas ?" : "Can't see it?")}</strong></p>` + ul(tips).replace(CONTACT_EMAIL, mail) };
}

function stepsSection(lang: PageLang, mcpUrl: string): Section {
  const fr = lang === "fr";
  const html = fr
    ? `<p><strong>Étape 1.</strong> Ouvrez le lien reçu par e-mail, cliquez sur « Afficher ma clé maintenant » et enregistrez la clé aussitôt dans un gestionnaire de mots de passe (elle ne s'affiche qu'une fois).</p>`
      + `<p><strong>Étape 2.</strong> Dans les réglages du connecteur XVcache de votre assistant IA (serveur MCP ${esc(mcpUrl)}), ajoutez l'en-tête « Authorization: Bearer &lt;votre clé&gt; ». Ne la collez jamais dans la conversation, un document ou un e-mail.</p>`
      + p("C'est tout : demandez ensuite à votre assistant de vérifier votre abonnement XVcache.")
    : `<p><strong>Step 1.</strong> Open the link you received by email, click “Show my key now” and save the key at once in a password manager (it is shown only once).</p>`
      + `<p><strong>Step 2.</strong> In the XVcache connector settings of your AI assistant (MCP server ${esc(mcpUrl)}), add the header “Authorization: Bearer &lt;your key&gt;”. Never paste it into the conversation, a document or an email.</p>`
      + p("That's it: then ask your assistant to check your XVcache subscription.");
  return { h: fr ? "Brancher votre clé en 2 étapes" : "Plug in your key in 2 steps", html };
}

function manageSection(lang: PageLang, trial: boolean): Section {
  const fr = lang === "fr";
  if (trial) return { h: fr ? "Votre essai" : "Your trial", html: pm(fr
    ? "L'essai s'arrête tout seul au bout de 14 jours, sans aucun prélèvement. Une question ? Écrivez à {mail}."
    : "The trial ends by itself after 14 days, with no charge at all. Any question? Write to {mail}.") };
  return { h: fr ? "Gérer ou annuler votre abonnement" : "Manage or cancel your subscription", html: pm(fr
    ? "Votre abonnement est mensuel, sans engagement. Vous pouvez le résilier à tout moment, avec effet à la fin du mois payé, consulter vos factures et modifier votre moyen de paiement depuis le portail de gestion de notre prestataire de paiement : le lien figure dans votre e-mail de reçu. Si vous ne le trouvez pas, écrivez à {mail} : nous nous en occupons."
    : "Your subscription is monthly, with no commitment. You can cancel at any time, effective at the end of the paid month, see your invoices and change your payment method from the management portal of our payment provider: the link is in your receipt email. If you can't find it, write to {mail} and we will take care of it.") };
}

function contactSection(lang: PageLang): Section {
  return { h: lang === "fr" ? "Une question ?" : "Any question?", html: pm(lang === "fr" ? "Écrivez-nous à {mail} : une personne vous répond." : "Write to {mail}: a person replies.") };
}

const ENGLISH_NOTE = `<p lang="en"><em>English: if you have just paid, there is nothing else to do. Your access key is sent to the email address entered at checkout as a one-time link (check your spam folder). Contact: ${mail}.</em></p>`;
const ENGLISH_NOTE_CANCEL = `<p lang="en"><em>English: no payment was made and nothing was charged. To try again, ask your AI assistant for a new payment link. Contact: ${mail}.</em></p>`;

/** Full HTML of /checkout/done (state) or /checkout/cancel ("cancel"). */
export function checkoutPageHtml(which: "cancel" | CheckoutDoneSummary, o: { mcpUrl: string }): string {
  const cancel = which === "cancel";
  const s: CheckoutDoneSummary = cancel ? { state: "unknown" } : which;
  const lang: PageLang = !cancel && s.lang === "en" && s.state !== "unknown" ? "en" : "fr";
  const fr = lang === "fr";
  let title: string, body: string, sections: Section[] = [], refresh = false, english = false;
  if (cancel) {
    title = CHECKOUT_RETURN_PAGES.cancel.fr.title; body = CHECKOUT_RETURN_PAGES.cancel.fr.body; english = true;
    sections = [
      { h: "Pour réessayer", html: p(`Demandez-le simplement à nouveau à votre assistant IA (par exemple « je veux m'abonner à XVcache ») : il vous donnera un nouveau lien de paiement. Un lien de paiement reste valable ${LAUNCH_CHECKOUT.expiresMinutes} minutes ; au-delà, il suffit d'en demander un autre.`) },
      { h: "Rien à craindre", html: p("Fermer la page de paiement n'engage à rien et ne crée aucun abonnement. Si vous avez rencontré un problème, dites-le-nous.") },
      contactSection("fr"),
    ];
  } else {
    const t = (fr ? CHECKOUT_DONE_PAGES[s.state].fr : DONE_EN[s.state]);
    title = t.title; body = t.body;
    switch (s.state) {
      case "paid": {
        const amount = formatPaid(s.amount_total, s.currency, lang);
        const bought = fr
          ? `${planName(s.plan_id, lang)}. Abonnement mensuel, sans engagement. ` + (amount ? `Montant payé : ${amount}.` : "Le montant exact figure sur le reçu de paiement envoyé par notre prestataire de paiement et sur votre relevé bancaire.")
          : `${planName(s.plan_id, lang)}. Monthly subscription, no commitment. ` + (amount ? `Amount paid: ${amount}.` : "The exact amount is on the payment receipt sent by our payment provider and on your bank statement.");
        sections = [{ h: fr ? "Ce que vous avez acheté" : "What you bought", html: p(bought) }, keySection(s, lang), stepsSection(lang, o.mcpUrl), manageSection(lang, false), contactSection(lang)];
        break;
      }
      case "trial":
        sections = [{ h: fr ? "Ce que vous avez choisi" : "What you chose", html: p(`${planName(s.plan_id, lang)}. ${fr ? "Essai gratuit de 14 jours, sans carte et sans paiement." : "Free 14-day trial, no card and no payment."}`) }, keySection(s, lang), stepsSection(lang, o.mcpUrl), manageSection(lang, true), contactSection(lang)];
        break;
      case "pending":
      case "unknown":
        refresh = s.state === "pending";
        english = s.state === "unknown";
        sections = [{ h: fr ? "Que faire ?" : "What to do?", html: p(fr
          ? "Rien à refaire, et surtout ne payez pas une seconde fois. Si le paiement est confirmé, vous recevrez un e-mail contenant votre lien personnel à usage unique. Rien après 15 minutes ? Regardez vos spams, puis écrivez-nous : nous vérifions."
          : "Nothing to redo, and please do not pay a second time. If the payment is confirmed, you will receive an email with your personal one-time link. Nothing after 15 minutes? Check your spam folder, then write to us: we will check.") }, contactSection(lang)];
        break;
      default:
        sections = [{ h: fr ? "Besoin d'aide ?" : "Need help?", html: p(fr ? "Aucune clé n'a été émise pour ce paiement. Nous regardons votre dossier dès que vous nous écrivez." : "No key was issued for this payment. We look at your file as soon as you write to us.") }, contactSection(lang)];
    }
  }
  const css = "body{font-family:system-ui,sans-serif;max-width:40rem;margin:2.5rem auto;padding:0 1rem;line-height:1.55;color:#0E1626}h1{font-size:1.7rem;margin-bottom:.4rem}h2{font-size:1.1rem;margin:1.6rem 0 .3rem}.lead{font-size:1.1rem;background:#eef4ee;border-radius:8px;padding:.8rem 1rem}a{color:#1F3A93}ul{padding-left:1.2rem}";
  return `<!doctype html>\n<html lang="${lang}">\n<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow">`
    + (refresh ? `<meta http-equiv="refresh" content="${CHECKOUT_DONE_REFRESH_SECONDS}">` : "")
    + `<title>XVcache — ${esc(title)}</title><style>${css}</style></head>\n`
    + `<body><h1>${esc(title)}</h1><p class="lead">${esc(body)}</p>\n`
    + sections.map((x) => `<h2>${esc(x.h)}</h2>\n${x.html}`).join("\n")
    + (english ? `\n${cancel ? ENGLISH_NOTE_CANCEL : ENGLISH_NOTE}` : "") + `\n</body>\n</html>\n`;
}

/** Security headers of both pages: never cached, never indexed, no referrer, no script, not framed. */
export const CHECKOUT_PAGE_HEADERS = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
});

/**
 * Short message the AI client can relay to its owner (get_subscription → human_message). No key, no token, no full address.
 * With a pairing view (key_delivery present) it tells the payment story; with the key's own view, just the status.
 */
export function subscriptionOwnerMessage(r: { status: string; default_lang?: string; key_delivery?: { status: string }; masked_email?: string; paid_amount?: { amount_total: number; currency: string } }, langIn?: string): string | undefined {
  const lang: PageLang = (langIn ?? r.default_lang ?? "").toLowerCase().startsWith("en") ? "en" : "fr";
  const fr = lang === "fr";
  const c = CONTACT_EMAIL;
  if (r.status !== "active" && r.status !== "trialing") {
    if (r.status === "past_due") return fr ? `Le dernier paiement a échoué : mettez à jour votre moyen de paiement depuis le lien du portail de gestion présent dans vos e-mails de facturation. En cas de difficulté : ${c}.` : `The last payment failed: update your payment method from the management portal link in your billing emails. If in doubt: ${c}.`;
    if (r.status === "canceled") return fr ? `L'abonnement est résilié (terminé). Les preuves déjà créées restent vérifiables. Pour vous réabonner, demandez-le à votre assistant ou écrivez à ${c}.` : `The subscription is canceled (ended). Proofs already created stay verifiable. To subscribe again, ask your assistant or write to ${c}.`;
    return undefined;
  }
  const trial = r.status === "trialing";
  if (!r.key_delivery) return trial ? (fr ? "Votre essai XVcache est actif : la clé fonctionne." : "Your XVcache trial is active: the key works.") : (fr ? "Votre abonnement XVcache est actif : la clé fonctionne." : "Your XVcache subscription is active: the key works.");
  const amount = formatPaid(r.paid_amount?.amount_total, r.paid_amount?.currency, lang);
  const head = trial ? (fr ? "Essai gratuit enregistré (aucun paiement)." : "Free trial registered (no payment).") : (fr ? `Paiement reçu${amount ? ` (${amount})` : ""}.` : `Payment received${amount ? ` (${amount})` : ""}.`);
  const to = r.masked_email ?? (fr ? "l'adresse saisie au paiement" : "the address entered at checkout");
  const nothing = trial ? "" : (fr ? " Rien d'autre à payer." : " Nothing else to pay.");
  switch (r.key_delivery.status) {
    case "sent":
    case "pending":
      return fr ? `${head} Votre clé d'accès ${r.key_delivery.status === "sent" ? "vient d'être envoyée" : "est en cours d'envoi"} par e-mail à ${to}, sous forme d'un lien à usage unique valable 24 h (jamais la clé elle-même). Ouvrez-le, enregistrez la clé, puis ajoutez-la dans les réglages du connecteur XVcache (en-tête Authorization: Bearer).${nothing} Pas d'e-mail ? Regardez les spams ; je peux renvoyer le lien. Contact : ${c}.`
        : `${head} Your access key ${r.key_delivery.status === "sent" ? "has just been sent" : "is being sent"} by email to ${to} as a one-time link valid for 24 h (never the key itself). Open it, save the key, then add it to the XVcache connector settings (Authorization: Bearer header).${nothing} No email? Check spam; I can resend the link. Contact: ${c}.`;
    case "failed":
    case "expired":
      return fr ? `${head} Le lien de la clé n'a pas pu être livré ou a expiré : je peux en envoyer un nouveau à ${to}, sans nouveau paiement. Contact : ${c}.`
        : `${head} The key link could not be delivered or expired: I can send a new one to ${to}, with no new payment. Contact: ${c}.`;
    case "revealed":
      return fr ? `${head} La clé a déjà été affichée une fois grâce au lien : si elle est enregistrée et ajoutée dans les réglages du connecteur XVcache, tout est prêt. Si elle est perdue, écrivez à ${c}.`
        : `${head} The key has already been shown once through the link: if it is saved and added to the XVcache connector settings, you are all set. If it is lost, write to ${c}.`;
    default:
      return fr ? `${head} Le lien de la clé sera envoyé par e-mail par l'équipe XVcache.${nothing} Contact : ${c}.` : `${head} The XVcache team will email the key link.${nothing} Contact: ${c}.`;
  }
}
