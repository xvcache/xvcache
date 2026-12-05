import type http from "node:http";
import type { PendingKeyDelivery, DeliveryState, SubscriptionStore } from "./subscriptions.js";
import { TRIAL_TERMS_ACCEPTANCE_MESSAGE, TERMS_VERSION, TRIAL_COMMERCIAL_CONTACT_NOTICE, TRIAL_MARKETING_OPT_OUT_LABEL, privacyPageUrl, COMMERCIAL_UNSUBSCRIBE_PATH, XVCACHE_CONTACT_EMAIL } from "./v1-rules.js";
import { unsubscribeUrl } from "./commercial-email.js";

/**
 * 0.3.0 — delivery of the API key after payment, by email, through Cloudflare Email Sending (REST API).
 * The email NEVER contains the key: it contains a one-time link, valid a short time (24 h by default),
 * to a page of this server. GET only shows a button (mail scanners that pre-open links do not consume it);
 * POST reveals the key once, then the encrypted copy is erased.
 * Disabled by default: XVCACHE_KEY_EMAIL=on plus the settings below are required (see remote-server.ts).
 * Nothing here creates anything at Cloudflare; the sending domain must be onboarded by the operator first.
 */

export const KEY_PAGE_PREFIX = "/key/";
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export type MailMessage = { to: string; subject: string; text: string; html: string };
export type Mailer = { send(m: MailMessage): Promise<{ message_id?: string }> };
export type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

/** Cloudflare Email Sending REST API: POST /accounts/{account_id}/email/sending/send (token permission "Email Sending: Edit"). */
export function cloudflareMailer(o: { accountId: string; apiToken: string; from: string; fromName?: string; replyTo?: string; fetchImpl?: FetchFn; apiBase?: string }): Mailer {
  const f: FetchFn = o.fetchImpl ?? (fetch as unknown as FetchFn);
  const url = `${o.apiBase ?? "https://api.cloudflare.com/client/v4"}/accounts/${encodeURIComponent(o.accountId)}/email/sending/send`;
  return {
    async send(m) {
      const payload: Record<string, unknown> = {
        to: m.to,
        from: o.fromName ? { address: o.from, name: o.fromName } : o.from,
        subject: m.subject,
        text: m.text,
        html: m.html,
      };
      if (o.replyTo) payload.reply_to = o.replyTo;
      const r = await f(url, { method: "POST", headers: { Authorization: `Bearer ${o.apiToken}`, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j?.success !== true) {
        const e = Array.isArray(j?.errors) && j.errors[0] ? `${j.errors[0].code ?? ""} ${j.errors[0].message ?? ""}`.trim() : "";
        throw new Error(`Cloudflare Email Sending HTTP ${r.status}${e ? ` (${e})` : ""}`);
      }
      const res = j.result ?? {};
      if (Array.isArray(res.permanent_bounces) && res.permanent_bounces.length) throw new Error("permanent bounce");
      if (Array.isArray(res.suppressed_recipients) && res.suppressed_recipients.length) throw new Error("recipient suppressed");
      return { message_id: typeof res.message_id === "string" ? res.message_id : undefined };
    },
  };
}

/**
 * Plan B sans DNS mail (30/11/2026) : XVCACHE_KEY_EMAIL=outbox écrit chaque e-mail (lien à usage unique, jamais la clé) dans
 * un fichier JSON 0600 de <data>/outbox/ au lieu de l'envoyer. Un humain le transmet ensuite au destinataire. Aucun envoi réel.
 */
export function outboxMailer(dir: string, o: { now?: () => Date } = {}): Mailer {
  return {
    async send(m) {
      const { promises: fsp } = await import("node:fs");
      const pathMod = await import("node:path");
      const { randomBytes } = await import("node:crypto");
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      const at = (o.now ?? (() => new Date()))().toISOString();
      const name = `${at.replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}.json`;
      const fh = await fsp.open(pathMod.join(dir, name), "wx", 0o600);
      try { await fh.writeFile(JSON.stringify({ at, to: m.to, subject: m.subject, text: m.text, html: m.html }, null, 2), "utf8"); await fh.sync(); } finally { await fh.close(); }
      return { message_id: `outbox:${name}` };
    },
  };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function parisTime(iso: string, lang: string): string {
  return new Intl.DateTimeFormat(lang === "fr" ? "fr-FR" : "en-GB", { timeZone: "Europe/Paris", dateStyle: "long", timeStyle: "short" }).format(new Date(iso)) + (lang === "fr" ? " (heure de Paris)" : " (Paris time)");
}

export const PUBLISHER_LINE = "XVcache est édité par RENO'LINE SARL, 6 rue du Commerce, 68420 Herrlisheim-près-Colmar, RCS Colmar 832 059 513.";
const PUBLISHER_LINE_EN = "XVcache is published by RENO'LINE SARL, 6 rue du Commerce, 68420 Herrlisheim-près-Colmar, France, RCS Colmar 832 059 513.";

/** The email: a link, its expiry, never the key. */
function parisDate(iso: string, lang: string): string {
  return new Intl.DateTimeFormat(lang === "fr" ? "fr-FR" : "en-GB", { timeZone: "Europe/Paris", dateStyle: "long" }).format(new Date(iso));
}

/**
 * The email: a link, its expiry, never the key.
 * G-E3: when trial is true, use the trial wording (Sophie, 29/11/2026-cgv-essai-libre-service.md), not "Thank you for subscribing".
 */
export function keyLinkEmail(o: { link: string; expires_at: string; lang: string; trial?: boolean; trial_end?: string; unsubscribeUrl: string }): { subject: string; text: string; html: string } {
  const fr = o.lang === "fr";
  const until = parisTime(o.expires_at, fr ? "fr" : "en");
  const publisher = fr ? PUBLISHER_LINE : PUBLISHER_LINE_EN;
  let lines: string[];
  let subject: string;
  if (o.trial === true) {
    const end = o.trial_end
      ? (fr ? `Il prendra fin le ${parisDate(o.trial_end, "fr")}` : `It will end on ${parisDate(o.trial_end, "en")}`)
      : (fr ? "Il prendra fin 14 jours après sa création" : "It will end 14 days after it was created");
    subject = fr ? "XVcache : votre lien pour afficher votre clé d'essai (usage unique)" : "XVcache: your link to view your trial key (one-time)";
    lines = fr
      ? [
          "Bonjour,",
          "",
          `Votre essai gratuit de 14 jours de XVcache Coffre horodaté a commencé. ${end}, sans aucun prélèvement : aucun moyen de paiement ne vous a été demandé.`,
          "Ce lien personnel vous permet d'afficher votre clé d'accès une seule fois, après avoir confirmé agir pour votre activité professionnelle et accepté les conditions de l'essai :",
          "",
          o.link,
          "",
          `Le lien fonctionne une seule fois et expire le ${until}. Ne le transférez pas. Pour votre sécurité, la clé n'est jamais envoyée par e-mail.`,
          "Si vous n'êtes pas à l'origine de cette demande, ignorez ce message et répondez-nous.",
          "",
          publisher,
        ]
      : [
          "Hello,",
          "",
          `Your 14-day free trial of XVcache Coffre horodaté has started. ${end}, with no charge at all: no payment method was requested.`,
          "This personal link shows your access key once, after you confirm that you are acting for your business and accept the trial terms:",
          "",
          o.link,
          "",
          `The link works once and expires on ${until}. Do not forward it. For your security, the key is never sent by email.`,
          "If you did not request this trial, ignore this message and reply to let us know.",
          "",
          publisher,
        ];
  } else {
    lines = fr
      ? [
          "Bonjour,",
          "",
          "Merci pour votre abonnement XVcache Coffre horodaté.",
          "Votre clé d'accès n'est jamais affichée dans votre assistant IA. Ce lien personnel vous permet de l'afficher une seule fois :",
          "",
          o.link,
          "",
          `Le lien fonctionne une seule fois et expire le ${until}. Ne le transférez pas. Pour votre sécurité, la clé n'est jamais envoyée par email.`,
          "Si vous n'êtes pas à l'origine de cet abonnement, ignorez ce message et répondez-nous.",
          "",
          "Vos factures, votre moyen de paiement et la résiliation se gèrent depuis l'espace client du prestataire de paiement indiqué dans vos emails de facturation.",
          "",
          PUBLISHER_LINE,
        ]
      : [
          "Hello,",
          "",
          "Thank you for subscribing to XVcache Coffre horodaté.",
          "Your access key is never shown in your AI assistant. This personal link shows it once:",
          "",
          o.link,
          "",
          `The link works once and expires on ${until}. Do not forward it. For your security, the key is never sent by email.`,
          "If you did not subscribe, ignore this message and reply to let us know.",
          "",
          "Invoices, payment method and cancellation are managed in the payment provider's customer portal linked in your billing emails.",
          "",
          PUBLISHER_LINE_EN,
        ];
    subject = fr ? "XVcache : votre lien pour afficher votre clé d'accès (usage unique)" : "XVcache: your link to view your access key (one-time)";
  }
  const unsubLine = fr
    ? `Vous pouvez vous opposer aux e-mails présentant des offres XVcache à tout moment, gratuitement : ${o.unsubscribeUrl} ou en écrivant à ${XVCACHE_CONTACT_EMAIL}.`
    : `You can object to emails about XVcache offers at any time, free of charge: ${o.unsubscribeUrl} or by writing to ${XVCACHE_CONTACT_EMAIL}.`;
  const unsub = fr ? "Se désinscrire" : "Unsubscribe";
  const html = `<!doctype html><html lang="${fr ? "fr" : "en"}"><body style="font-family:Arial,Helvetica,sans-serif;color:#0E1626;line-height:1.5;max-width:560px">`
    + lines.map((l) => (l === o.link
      ? `<p><a href="${esc(o.link)}" style="display:inline-block;background:#0E1626;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">${fr ? (o.trial === true ? "Afficher ma clé d'essai (une seule fois)" : "Afficher ma clé (une seule fois)") : (o.trial === true ? "Show my trial key (once)" : "Show my key (once)")}</a></p>`
      : l === "" ? "" : `<p>${esc(l)}</p>`)).join("")
    + `<p><a href="${esc(o.unsubscribeUrl)}">${esc(unsub)}</a> — ${esc(unsubLine)}</p>`
    + `</body></html>`;
  return { subject, text: lines.join("\n") + "\n\n" + unsubLine, html };
}

export type DeliveryLog = (line: Record<string, unknown>) => void;

/** Sends the link email after the webhook has answered Stripe; retries a few times, never logs the address nor the token. */
export class KeyDeliveryService {
  private inflight = new Set<Promise<void>>();
  private baseOverride: string | undefined;
  constructor(private o: { store: SubscriptionStore; mailer: Mailer; publicBaseUrl: () => string; log?: DeliveryLog; retryDelaysMs?: number[] }) {}

  /** Bound once the listen port is known, so resume-on-start uses a real URL. */
  setPublicBaseUrl(url: string): void {
    this.baseOverride = url.replace(/\/$/, "");
  }

  private log(l: Record<string, unknown>): void {
    (this.o.log ?? ((x) => process.stderr.write(`xvcache-key-delivery ${JSON.stringify(x)}\n`)))(l);
  }

  linkFor(token: string): string {
    const base = (this.baseOverride || this.o.publicBaseUrl()).replace(/\/$/, "");
    return `${base}${KEY_PAGE_PREFIX}${token}`;
  }

  deliver(d: PendingKeyDelivery): void {
    const p = this.run(d).finally(() => this.inflight.delete(p));
    this.inflight.add(p);
  }

  /** After a restart: re-queue unsent deliveries whose token was persisted (wrapped) before the Stripe 200. */
  async resume(): Promise<number> {
    const pending = await this.o.store.listRecoverableDeliveries();
    for (const d of pending) this.deliver(d);
    if (pending.length) this.log({ ok: true, resumed: pending.length });
    return pending.length;
  }

  /** Tests / shutdown: wait for every pending send. */
  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  private async run(d: PendingKeyDelivery): Promise<void> {
    if (await this.o.store.deliveryAlreadySent(d.token_hash)) return;
    const unsub = unsubscribeUrl(this.baseOverride ?? this.o.publicBaseUrl(), await this.o.store.issueUnsubscribeToken(d.email, d.lang));
    const mail = keyLinkEmail({ link: this.linkFor(d.token), expires_at: d.expires_at, lang: d.lang, trial: d.trial === true, trial_end: d.trial_end, unsubscribeUrl: unsub });
    const delays = this.o.retryDelaysMs ?? [0, 60_000, 600_000];
    const id = d.token_hash.slice(0, 12);
    let last = "";
    for (const [i, wait] of delays.entries()) {
      if (wait) await new Promise((r) => setTimeout(r, wait).unref?.());
      try {
        await this.o.mailer.send({ to: d.email, ...mail });
        await this.o.store.markDeliverySent(d.token_hash, { ok: true });
        this.log({ ok: true, delivery: id, attempt: i + 1 });
        return;
      } catch (e) {
        last = e instanceof Error ? e.message : String(e);
        this.log({ ok: false, delivery: id, attempt: i + 1, error: last });
      }
    }
    await this.o.store.markDeliverySent(d.token_hash, { ok: false, error: last });
    this.log({ ok: false, delivery: id, operator_alert: "key link email not delivered; the customer can ask the AI for a new link (resend_key_link), otherwise the operator follows up" });
  }
}

const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

function page(lang: string, title: string, body: string): string {
  return `<!doctype html><html lang="${lang === "fr" ? "fr" : "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title>`
    + `<style>body{font-family:Arial,Helvetica,sans-serif;background:#f5f6f8;color:#0E1626;margin:0;padding:24px}main{max-width:560px;margin:40px auto;background:#fff;border-radius:10px;padding:28px;box-shadow:0 1px 4px rgba(0,0,0,.08)}button{background:#0E1626;color:#fff;border:0;border-radius:6px;padding:12px 18px;font-size:16px;cursor:pointer}code{display:block;word-break:break-all;background:#0E1626;color:#fff;padding:14px;border-radius:6px;font-size:15px;user-select:all}small{color:#555}</style></head>`
    + `<body><main><h1 style="font-size:20px">${esc(title)}</h1>${body}<p><small>${esc(lang === "fr" ? PUBLISHER_LINE : PUBLISHER_LINE_EN)}</small></p></main></body></html>`;
}

function send(res: http.ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store, max-age=0",
    Pragma: "no-cache",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": PAGE_CSP,
  }).end(html);
}

function gone(res: http.ServerResponse, state: string, lang: string): void {
  const fr = lang === "fr";
  const msg = state === "revealed"
    ? (fr ? "Ce lien a déjà été utilisé : la clé ne s'affiche qu'une fois. Si vous ne l'avez pas sauvegardée, répondez à l'email reçu pour obtenir une nouvelle clé." : "This link has already been used: the key is shown only once. If you did not save it, reply to the email to get a new key.")
    : state === "expired"
    ? (fr ? "Ce lien a expiré. Votre clé reste valable ; si vous ne l'avez pas, répondez à l'email reçu pour obtenir une nouvelle clé." : "This link has expired. Your key remains valid; if you do not have it, reply to the email to get a new key.")
    : (fr ? "Lien inconnu." : "Unknown link.");
  send(res, state === "unknown" ? 404 : 410, page(lang, fr ? "Lien indisponible" : "Link unavailable", `<p>${esc(msg)}</p>`));
}

/** Render Sophie's markdown [label](url) as a single HTML link; everything else is escaped. */
function checkboxLabelHtml(text: string): string {
  return esc(text).replace(/\[([^\]]+)\]\((https:[^)]+)\)/g, '<a href="$2">$1</a>');
}

function trialFormError(lang: string, state: Exclude<DeliveryState, "valid"> | "missing" | undefined): string {
  const fr = lang === "fr";
  const msg = state === "organisation_required"
    ? (fr ? "Indiquez la dénomination de la société pour afficher la clé." : "Enter the company name to show the key.")
    : state === "phone_invalid"
    ? (fr ? "Le numéro de téléphone n'est pas dans un format reconnu. Laissez le champ vide ou corrigez-le." : "The phone number format is not recognised. Leave the field empty or correct it.")
    : state === "terms_not_accepted" || state === "missing"
    ? (fr ? "Cochez la case pour afficher la clé. Elle n'est pas pré-cochée." : "Tick the box to show the key. It is not pre-ticked.")
    : "";
  return msg ? `<p style="color:#a40000"><strong>${esc(msg)}</strong></p>` : "";
}

function trialTermsForm(token: string, lang: string, until: string, errState?: Exclude<DeliveryState, "valid"> | "missing", posted?: { organisation?: string; phone?: string }): string {
  const fr = lang === "fr";
  const label = fr ? TRIAL_TERMS_ACCEPTANCE_MESSAGE.fr : TRIAL_TERMS_ACCEPTANCE_MESSAGE.en;
  const notice = fr ? TRIAL_COMMERCIAL_CONTACT_NOTICE.fr : TRIAL_COMMERCIAL_CONTACT_NOTICE.en;
  const optOut = fr ? TRIAL_MARKETING_OPT_OUT_LABEL.fr : TRIAL_MARKETING_OPT_OUT_LABEL.en;
  const orgVal = esc(posted?.organisation ?? "");
  const phoneVal = esc(posted?.phone ?? "");
  return `<p>${esc(fr ? "La clé s'affichera une seule fois, après acceptation des conditions de l'essai. Préparez un endroit sûr pour la sauvegarder (gestionnaire de mots de passe), puis ajoutez-la dans les réglages du connecteur XVcache de votre assistant IA, jamais dans la conversation." : "The key will be shown only once, after you accept the trial terms. Have a safe place ready to save it (password manager), then add it to the XVcache connector settings of your AI assistant, never in the conversation.")}</p>`
    + `<p><small>${esc(fr ? `Lien valable jusqu'au ${until}, une seule fois.` : `Link valid until ${until}, once.`)}</small></p>`
    + trialFormError(lang, errState)
    + `<form method="post" action="${KEY_PAGE_PREFIX}${token}">`
    + `<p><label style="display:block;margin:12px 0">${esc(fr ? "Dénomination de la société (obligatoire)" : "Company name (required)")}<br>`
    + `<input type="text" name="organisation" required maxlength="200" value="${orgVal}" autocomplete="organization"></label></p>`
    + `<p><label style="display:block;margin:12px 0">${esc(fr ? "Téléphone (facultatif)" : "Telephone (optional)")}<br>`
    + `<input type="tel" name="phone" maxlength="32" value="${phoneVal}" autocomplete="tel"></label></p>`
    + `<p><label style="display:block;margin:12px 0"><input type="checkbox" name="accept_trial_terms" value="1"> ${checkboxLabelHtml(label)}</label></p>`
    + `<p style="margin:12px 0"><small>${esc(notice)} <a href="${esc(privacyPageUrl(fr ? "fr" : "en"))}">${esc(fr ? "Politique de confidentialité" : "Privacy policy")}</a></small></p>`
    + `<p><label style="display:block;margin:12px 0"><input type="checkbox" name="marketing_opt_out" value="1"> ${esc(optOut)}</label></p>`
    + `<button type="submit">${esc(fr ? "Afficher ma clé maintenant" : "Show my key now")}</button></form>`;
}

/** GET /key/<token> → button (and the trial Terms checkbox when needed); POST /key/<token> → the key, once. */
export async function handleKeyPage(req: http.IncomingMessage, res: http.ServerResponse, token: string, store: SubscriptionStore, mcpUrl = "https://mcp.xvcache.com/mcp"): Promise<void> {
  if (!TOKEN_RE.test(token)) { gone(res, "unknown", "en"); return; }
  if (req.method === "GET" || req.method === "HEAD") {
    const st = await store.deliveryState(token);
    if (st.state !== "valid") { gone(res, st.state, st.lang); return; }
    const fr = st.lang === "fr";
    const until = parisTime(st.expires_at!, fr ? "fr" : "en");
    if (st.trial === true && st.terms_accepted !== true) {
      send(res, 200, page(st.lang, fr ? "Votre clé d'essai XVcache" : "Your XVcache trial key", trialTermsForm(token, st.lang, until)));
      return;
    }
    send(res, 200, page(st.lang, fr ? "Votre clé d'accès XVcache" : "Your XVcache access key",
      `<p>${esc(fr ? "La clé s'affichera une seule fois. Préparez un endroit sûr pour la sauvegarder (gestionnaire de mots de passe), puis ajoutez-la dans les réglages du connecteur XVcache de votre assistant IA, jamais dans la conversation." : "The key will be shown only once. Have a safe place ready to save it (password manager), then add it to the XVcache connector settings of your AI assistant, never in the conversation.")}</p>`
      + `<p><small>${esc(fr ? `Lien valable jusqu'au ${until}, une seule fois.` : `Link valid until ${until}, once.`)}</small></p>`
      + `<form method="post" action="${KEY_PAGE_PREFIX}${token}"><button type="submit">${esc(fr ? "Afficher ma clé maintenant" : "Show my key now")}</button></form>`));
    return;
  }
  if (req.method === "POST") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const form = new URLSearchParams(Buffer.concat(chunks).toString());
    const accepted = form.get("accept_trial_terms") === "1";
    const organisation = (form.get("organisation") ?? "").trim();
    const phone = (form.get("phone") ?? "").trim();
    const marketing_opt_out = form.get("marketing_opt_out") === "1";
    const posted = { organisation, phone };
    const r = await store.revealDeliveredKey(token, accepted
      ? { acceptTrialTerms: true, terms_version: TERMS_VERSION, organisation, phone: phone || undefined, marketing_opt_out }
      : {});
    if (!r.ok && (r.state === "terms_not_accepted" || r.state === "organisation_required" || r.state === "phone_invalid")) {
      const until = parisTime((await store.deliveryState(token)).expires_at ?? new Date().toISOString(), r.lang === "fr" ? "fr" : "en");
      send(res, 200, page(r.lang, r.lang === "fr" ? "Votre clé d'essai XVcache" : "Your XVcache trial key", trialTermsForm(token, r.lang, until, r.state, posted)));
      return;
    }
    if (!r.ok) { gone(res, r.state, r.lang); return; }
    const fr = r.lang === "fr";
    send(res, 200, page(r.lang, fr ? "Votre clé d'accès XVcache" : "Your XVcache access key",
      `<p><strong>${esc(fr ? "Sauvegardez-la maintenant : elle ne sera plus jamais affichée." : "Save it now: it will never be shown again.")}</strong></p>`
      + `<code>${esc(r.api_key)}</code>`
      + `<p>${esc(fr ? "Ajoutez-la dans les réglages du connecteur XVcache de votre assistant IA (en-tête « Authorization: Bearer <clé> », serveur MCP ${mcpUrl}). Ne la collez ni dans la conversation, ni dans un document, ni dans un email." : "Add it to the XVcache connector settings of your AI assistant ('Authorization: Bearer <key>' header, MCP server ${mcpUrl}). Do not paste it into the conversation, a document or an email.")}</p>`));
    return;
  }
  res.writeHead(405, { Allow: "GET, POST" }).end();
}

/**
 * Oracle phase 3 (point 6): start-up diagnostic of the key email. Without it no customer receives a key (the key is ONLY
 * delivered by the one-time email link): say so loudly, with the backlog and the recovery procedure. Counts only.
 */
export async function keyEmailStartupDiagnostic(store: SubscriptionStore, o: { configured: boolean; requested: boolean; missing: readonly string[] }): Promise<{ ok: boolean; lines: string[] }> {
  const b = await store.keyDeliveryBacklog();
  if (o.configured) {
    return { ok: true, lines: [`key email: on — ${b.queued} queued link(s) will be sent now, ${b.expired_unsent} expired unsent link(s), ${b.keys_without_link} key(s) without a link (xvcache-remote --billing-actions).`] };
  }
  return {
    ok: false,
    lines: [
      `KEY EMAIL NOT CONFIGURED: ${o.requested ? `XVCACHE_KEY_EMAIL=on but missing or invalid: ${o.missing.join(", ") || "?"}` : "XVCACHE_KEY_EMAIL is not on"}. No customer can receive an API key (keys are only delivered by the one-time email link); sales must stay closed.`,
      `backlog: ${b.queued} link(s) queued (not sent), ${b.expired_unsent} link(s) expired before being sent, ${b.keys_without_link} key(s) without any link.`,
      "recovery: 1) set XVCACHE_KEY_EMAIL=on, XVCACHE_PUBLIC_URL (https), XVCACHE_EMAIL_FROM, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_EMAIL_API_TOKEN; 2) restart: queued unexpired links are sent at start; "
        + "3) for each expired link or key without a link: xvcache-remote --reissue-key <k_…> (new key, old one revoked, link queued), then check --billing-actions. See docs/STRIPE-V1-PRODUCTION.md (key email recovery).",
    ],
  };
}

/** G6: GET shows a confirmation page (mail scanners must not unsubscribe anyone); POST records the objection. */
export async function handleUnsubscribePage(req: http.IncomingMessage, res: http.ServerResponse, store: SubscriptionStore, url: URL): Promise<void> {
  const token = (url.searchParams.get("token") ?? url.searchParams.get("t") ?? "").trim();
  const verified = token ? await store.verifyUnsubscribeToken(token) : { ok: false as const };
  const langParam = url.searchParams.get("lang");
  const lang = langParam === "fr" || langParam === "en" ? langParam : (verified.ok ? verified.lang : "fr");
  const fr = lang === "fr";
  const invalid = () => send(res, 400, page(lang, fr ? "Lien de désinscription invalide" : "Invalid unsubscribe link",
    `<p>${esc(fr ? `Ce lien de désinscription est invalide. Si vous souhaitez ne plus recevoir d'informations commerciales de XVcache, écrivez à ${XVCACHE_CONTACT_EMAIL}.` : `This unsubscribe link is invalid. If you no longer wish to receive marketing communications from XVcache, write to ${XVCACHE_CONTACT_EMAIL}.`)}</p>`));
  if (!verified.ok) { invalid(); return; }
  if (req.method === "GET" || req.method === "HEAD") {
    send(res, 200, page(lang, fr ? "Confirmer la désinscription" : "Confirm unsubscribe",
      `<p>${esc(fr ? "Confirmez-vous ne plus vouloir recevoir d'informations commerciales de XVcache, ni par e-mail ni par téléphone ?" : "Do you confirm that you no longer wish to receive marketing communications from XVcache, by email or by telephone?")}</p>`
      + `<form method="post" action="${COMMERCIAL_UNSUBSCRIBE_PATH}?token=${encodeURIComponent(token)}">`
      + `<button type="submit">${esc(fr ? "Confirmer la désinscription" : "Confirm unsubscribe")}</button></form>`));
    return;
  }
  if (req.method === "POST") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const r = await store.consumeUnsubscribeToken(token);
    if (!r.ok) { invalid(); return; }
    send(res, 200, page(lang, fr ? "Désinscription confirmée" : "Unsubscribe confirmed",
      `<p>${esc(fr ? "Votre demande a été prise en compte. Vous ne recevrez plus d'informations commerciales de XVcache, ni par e-mail ni par téléphone. Nous conservons une empreinte de votre adresse e-mail dans une liste d'opposition, uniquement pour respecter ce choix." : "Your request has been recorded. You will no longer receive marketing communications from XVcache, by email or by telephone. We keep a hash of your email address on an objection list, solely to respect that choice.")}</p>`));
    return;
  }
  res.writeHead(405, { Allow: "GET, POST" }).end();
}
