/**
 * Commercial emails (simulation only). Every commercial message must include an unsubscribe link.
 * People on the opposition list, and those who ticked the trial marketing opt-out box, receive none.
 * Service emails (the key-link message) are not sent through this module and remain allowed.
 * Nothing here calls a real mailer.
 */
import { COMMERCIAL_UNSUBSCRIBE_PATH, XVCACHE_CONTACT_EMAIL } from "./v1-rules.js";

export type MarketingOppositionSource = "checkbox" | "unsubscribe" | "list";

export type MarketingOppositionRecord = {
  email_hash: string;
  at: string;
  source: MarketingOppositionSource;
};

/** Distinct prospecting record (G4): created only if there is no opposition; kept 3 years after last inbound contact. */
export type ProspectingRecord = {
  email_hash: string;
  email?: string;
  organisation?: string;
  phone?: string;
  lang?: string;
  last_inbound_contact_at: string;
  created_at: string;
  /** @deprecated older store files; treated as last_inbound_contact_at when the new field is missing. */
  last_contact_at?: string;
};

export function unsubscribeUrl(publicBaseUrl: string, token: string): string {
  const base = publicBaseUrl.replace(/\/+$/, "");
  return `${base}${COMMERCIAL_UNSUBSCRIBE_PATH}?token=${encodeURIComponent(token)}`;
}

export type CommercialEmailDraft = { subject: string; text: string; html: string; unsubscribe_url: string };

/** Build a commercial email. Refuses to produce one without an unsubscribe link. */
export function buildCommercialEmail(o: {
  lang: string;
  subject: string;
  text: string;
  unsubscribeUrl: string;
}): { ok: true; message: CommercialEmailDraft } | { ok: false; reason: "missing_unsubscribe_link" } {
  const url = (o.unsubscribeUrl ?? "").trim();
  if (!url) return { ok: false, reason: "missing_unsubscribe_link" };
  const fr = o.lang === "fr";
  const line = fr
    ? `Vous pouvez vous opposer à ces e-mails à tout moment, sans frais : ${url} ou en écrivant à ${XVCACHE_CONTACT_EMAIL}.`
    : `You may object to these emails at any time, free of charge: ${url} or by writing to ${XVCACHE_CONTACT_EMAIL}.`;
  const unsub = fr ? "Se désinscrire" : "Unsubscribe";
  const text = `${o.text.trim()}\n\n${line}\n`;
  const html =
    `<p>${esc(o.text.trim()).replace(/\n/g, "<br>")}</p>` +
    `<p><a href="${esc(url)}">${esc(unsub)}</a> — ${esc(line)}</p>`;
  return { ok: true, message: { subject: o.subject, text, html, unsubscribe_url: url } };
}

export type CommercialSendResult =
  | { sent: false; reason: "marketing_opted_out" | "missing_unsubscribe_link"; simulated: true }
  | { sent: true; simulated: true; message: CommercialEmailDraft };

export type CommercialEmailGate = {
  isMarketingOpposed(email: string): Promise<boolean>;
};

/**
 * Simulate sending a commercial email. Never talks to a mailer.
 * People who opted out or are on the opposition list are skipped.
 * A missing unsubscribe link is a hard refusal (the message is not "sent" even in simulation).
 * G5: our own outbound sends must not update last_inbound_contact_at.
 */
export async function simulateSendCommercialEmail(
  gate: CommercialEmailGate,
  o: { to: string; lang: string; subject: string; text: string; unsubscribeUrl: string },
): Promise<CommercialSendResult> {
  if (await gate.isMarketingOpposed(o.to)) {
    return { sent: false, reason: "marketing_opted_out", simulated: true };
  }
  const built = buildCommercialEmail(o);
  if (!built.ok) return { sent: false, reason: built.reason, simulated: true };
  return { sent: true, simulated: true, message: built.message };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
