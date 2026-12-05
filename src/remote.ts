import { purgeTrialProofs } from "./trial-proof-retention.js";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { getOffer, listPlans, presentToClient, recommendPlan, requestUpgradeFlow, PAID_PLAN_ID, isPaidPlanId, isPaymentLive, type Billing } from "./plans.js";
import { toolError, type ToolError } from "./errors.js";
import { SubscriptionStore, trialEmailHash, existingProofAccess, postTerminationAccessUntil, POST_TERMINATION_ACCESS_DAYS, type SubscriptionRecord } from "./subscriptions.js";
import { HostedWitness, type HostedProof, type HostedVerification } from "./witness.js";
import { localizedVerdict, kindWhenFingerprintMatches, type DisplayKind } from "./certificate.js";
import { EU_LANGS, resolveLang, DEFAULT_TZ } from "./i18n.js";
import { checkoutPageHtml, CHECKOUT_PAGE_HEADERS, subscriptionOwnerMessage, formatPaid, type CheckoutDoneSummary } from "./checkout-pages.js";
import { AI_CLIENT_WITHOUT_AUTH_TEXTS, OFFER_NOTICE_ON_VERIFY, preSale, SERVER_DESCRIPTIONS, SERVER_INSTRUCTIONS, SUBSCRIPTION_PAGE_URL, UPGRADE_NEXT_ACTION, offerNotice, trialContinueTexts, upgradeFields, type OfferNoticeContext, type HostedUnqualifiedReason, CHECKOUT_RETURN_PAGES, CHECKOUT_DONE_PAGES, CHECKOUT_DONE_REFRESH_SECONDS, consentRequiredMessage, PAYMENT_PAGE_UNAVAILABLE_TEXTS, localizeClientError, localizedMessage, COMMERCIAL_UNSUBSCRIBE_PATH, effectiveTrialLive, type CheckoutDoneState } from "./v1-rules.js";
import { isServerBilling, type ServerBilling, type TrialCreationOutcome } from "./server-checkout.js";
import { StripePermissionError } from "./stripe-server-api.js";
import type { StripeServerApi } from "./stripe-server-api.js";
import { STRIPE_WEBHOOK_PATH, handleStripeWebhook, retryPreventiveActions, reconcileBillingOnStartup, trialCancelGuard, announceOperatorActions, resolveWebhookPriceTable, type WebhookLog, type LineItemsFetcher, type StripeBillingActions } from "./stripe-webhook.js";
import type { PriceTable, PriceTableLoad } from "./stripe-price-table.js";
import { WEB_TRIAL_PATH, WEB_TRIAL_DEFAULT_ORIGINS, WebTrialLimiter, handleWebTrial } from "./web-trial.js";
import { KEY_PAGE_PREFIX, handleKeyPage, handleUnsubscribePage, type KeyDeliveryService } from "./key-delivery.js";

/**
 * Remote (hosted) XVcache MCP server — L3, écarts 6, 8, 9.
 * Streamable HTTP, stateless (one McpServer per request), hash-only:
 * the server only ever receives SHA-256 fingerprints (64 hex), never a document.
 * Free without a key: get_offer, list_plans, recommend_plan, present_to_client, request_upgrade,
 * get_subscription (with pairing_code), verify_document / verify_proof.
 * With an API key (Authorization: Bearer xvc_… or X-API-Key): certify_document, certify_hash,
 * get_certificate_pdf, get_usage.
 */

export type RemoteOptions = {
  store: SubscriptionStore;
  witness: HostedWitness;
  dataDir: string;
  billing?: Billing;
  /** Base URL used in pdf_url (default: http://<host>:<port> of the listening server). */
  publicBaseUrl?: string;
  pdfTtlMs?: number;
  maxItems?: number;
  /** L4: Stripe webhook signing secret (whsec_…). Without it POST /stripe/webhook answers 503. */
  stripeWebhookSecret?: string;
  /** L4: true when the checkout is a Stripe TEST payment link (request_upgrade then says test_mode: true). */
  billingTestMode?: boolean;
  /** Tests only: allow request_upgrade(trial=true) while the public TRIAL_LIVE flag stays false. */
  trialLive?: boolean;
  /** 0.6.0: browser origins allowed to call POST /trial/start (default: xvcache.com). Preview tests may add one origin. */
  webTrialOrigins?: readonly string[];
  /** Tests: called when the background processing of a web trial request ends. */
  onWebTrialSettled?: (outcome: "started" | "error") => void;
  billingLog?: WebhookLog;
  /** 0.3.0: email delivery of a one-time link to the key after payment (off unless given). */
  keyDelivery?: KeyDeliveryService;
  /** Clock for post-termination PDF access (tests inject it). Default: the store clock, else now. */
  now?: () => Date;
  /** A2: correspondence table (price / amount / currency / livemode / plan). Loaded from env if omitted. */
  stripePriceTable?: PriceTable | PriceTableLoad;
  stripePriceTablePath?: string;
  /** Recette fixes: operator alerts (money without key/seat), optional mockable line-items fetcher and action executor. */
  onOperatorAlert?: (message: string) => void;
  fetchLineItems?: LineItemsFetcher;
  billingActions?: StripeBillingActions;
  /** Default BILLING_ACTIONS_AUTOMATIC (false). */
  billingActionsAutomatic?: boolean;
  /**
   * Arbitrages (c)(e): restricted-key executor (design only: mocked in tests, never wired in V1). Used by the webhook for
   * the actions that prevent a charge on a trial; the server sessions themselves go through `billing` (serverCheckoutBilling).
   */
  stripeServerApi?: StripeServerApi;
  /**
   * Recette phase 3 (écart 2): how often the preventive actions refused with 429 / 5xx are retried (growing, bounded
   * delays per action, see PREVENTIVE_RETRY). Default 15 s; 0 = no timer (tests call retryPreventiveActions).
   */
  preventiveRetryIntervalMs?: number;
  /** G3: how often purgeExpiredPersonalData (and expired terms-holds) run. Default 24 h; 0 = no timer (tests). */
  purgeIntervalMs?: number;
  /** Art. 5.1.e: delete proofs of non-converted trials this many months after the trial ended (undefined = off, the default). */
  trialProofRetentionMonths?: number;
  /** Offre aux bots (29/11): stable public subscription page (default SUBSCRIPTION_PAGE_URL = null → steps only). Never a Stripe link. */
  subscriptionUrl?: string | null;
};



export const HASH_RE = /^[0-9a-fA-F]{64}$/;
export const MAX_LABEL = 120;
const PDF_TTL_MS = 24 * 3600 * 1000;
/** Same version as package.json (served by /healthz and initialize). */
const VERSION: string = (() => {
  try { return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version; } catch { return "0.0.0"; }
})();

type Content = { type: "text"; text: string } | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };
type Result = { isError?: boolean; content: Content[] };

function json(v: unknown): Result {
  return { content: [{ type: "text", text: JSON.stringify(v, null, 2) }] };
}
/** Correctifs rk_test (point B): every error goes out in the client's language when known (fr / en; message_en kept). */
function err(e: ToolError, lang?: string): Result {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(localizeClientError(e, lang), null, 2) }] };
}

const LANG_DESC = `Language of the conversation, one of ${EU_LANGS.join(", ")} (unknown → en). Never ask the human: use the conversation language.`;
const HASH_DESC = "SHA-256 of the file, 64 hexadecimal characters, computed ON THE LAWYER'S SIDE (e.g. `sha256sum file`, `Get-FileHash file`, or your own code). Never send the document itself.";
const LABEL_DESC = `Short neutral label shown on the PDF report (max ${MAX_LABEL} characters). No personal data: no client name, no name of a person, no confidential fact (e.g. \"Contract draft v3\"). The label is stored with the proof on the hosted server. Optional: default \"Document 1\".`;
/** Art. 5.1.c / 32 (Sophie 30/11, point 4): reminder returned with every timestamp that carries a label of its own. */
export const LABEL_NOTICE_TEXTS = Object.freeze({
  fr: "Rappel : pas de nom de client ni de donnée personnelle dans le libellé. Il est conservé avec la preuve.",
  en: "Reminder: no client name or personal data in the label. It is stored with the proof.",
});

/**
 * Recette fix 6: what the AI may do depends on the status (certify only when active / trialing).
 * Fix 4: a trial converted while the launch seats were full is told the launch price was not granted.
 */
/** Julien 24/11 (Q7 option B): the key reaches the human only through the emailed one-time link, never through the AI. */
function keyDeliveryNextAction(k: { status: string; expires_at?: string }, r: { status: string; pdf_access_until?: string; launch_seat?: string; trial_expired?: boolean }): string {
  const never = " Never ask the human to paste the key into this conversation, and never repeat it.";
  if (r.status !== "active" && r.status !== "trialing") return statusNextAction(r);
  switch (k.status) {
    case "sent":
    case "pending":
      return "Payment confirmed. The access key is NOT given here: a one-time link was sent to the payer's email" + (k.expires_at ? ` (valid until ${k.expires_at.slice(0, 16).replace("T", " ")} UTC)` : "")
        + ". Tell the human to open it, save the key in a password manager and add it to this XVcache connector's settings (Authorization: Bearer <key>). If the email does not arrive, call resend_key_link." + never;
    case "failed":
    case "expired":
      return "The key email could not be delivered or the link expired. Call resend_key_link with the same pairing_code (no new payment)." + never;
    case "revealed":
      return "The key was already shown once through the email link. If the human saved it and it is set in this connector, call certify_document; if it was lost, they must contact the operator." + never;
    default:
      return "Payment confirmed. The key link will be sent by email by the operator (automatic email unavailable). Tell the human; nothing to pay again." + never;
  }
}

function statusNextAction(r: { status: string; pdf_access_until?: string; launch_seat?: string; trial_expired?: boolean }): string {
  if (r.status === "canceled") {
    return "The subscription is canceled (ended): do not certify new documents with this key. Existing proofs stay verifiable; their PDF reports can still be downloaded with get_report_pdf"
      + (r.pdf_access_until ? ` until ${r.pdf_access_until.slice(0, 10)}` : "")
      + ". To subscribe again, call present_to_client.";
  }
  if (r.status === "past_due") {
    return "The last payment failed: the human must update their payment method from the payment provider's email / customer portal. Until the payment goes through, do not certify new documents; PDF reports of existing proofs remain available with get_report_pdf"
      + (r.pdf_access_until ? ` until ${r.pdf_access_until.slice(0, 10)}` : "") + ".";
  }
  let next = "Call certify_document with the SHA-256 of the file.";
  if (r.launch_seat === "not_available_at_trial_end") {
    return next + " Note for the human: at the end of the trial no launch-price seat is left. They will be asked for their explicit consent to continue on Essentiel at €29 excl. VAT / month; without a clear yes, the trial simply ends with no charge. No automatic price change.";
  }
  if (r.launch_seat === "not_granted_seats_full") {
    next += " Note for the human: the launch price could not be kept when the trial ended (the 50 launch seats were taken); the operator stops the next charges and will either refund and cancel, or offer Essentiel at €29 excl. VAT / month only with their explicit consent.";
  }
  return next;
}

function paymentRequired(): ToolError {
  return toolError("PAYMENT_REQUIRED", "This tool needs an XVcache subscription (API key).", false,
    "Call present_to_client, show its message and consent_prompt (the only question), then request_upgrade after a yes. Free alternative: verify_document. If the human already has a key: " + AI_CLIENT_WITHOUT_AUTH_TEXTS.en,
    { next_tool: "present_to_client" });
}

/**
 * End of a trial key. TEXT TO BE VALIDATED BY SOPHIE (draft of 23/11/2026). Never switches to a paid plan by itself.
 * Proofs already issued stay verifiable for free (verify_document / verify_proof need no key).
 */
/**
 * Offre aux bots (29/11, PROPOSAL to be reviewed by Julien): the last sentence no longer sends to contact@xvcache.com but to
 * the subscription (link or present_to_client), with the live launch seats when known.
 */
export function trialEndedText(days: number, seats: { max: number; available: number } | null = null, url: string | null = SUBSCRIPTION_PAGE_URL): { fr: string; en: string } {
  const next = trialContinueTexts(seats, url);
  return {
    fr: `L'essai gratuit de ${days} jours est terminé. Cette clé ne permet plus d'horodater. Les preuves déjà émises restent vérifiables gratuitement (verify_document), et leurs rapports PDF restent téléchargeables pendant 90 jours. ${next.fr}`,
    en: `The ${days}-day free trial has ended. This key can no longer timestamp. Proofs already issued remain verifiable for free (verify_document), and their PDF reports remain downloadable for 90 days. ${next.en}`,
  };
}
function trialExpired(rec: SubscriptionRecord, lang?: string, seats: { max: number; available: number } | null = null, url: string | null = SUBSCRIPTION_PAGE_URL): ToolError {
  const t = trialEndedText(rec.trial_days ?? 14, seats, url);
  const fr = resolveLang(lang ?? rec.default_lang).lang === "fr";
  return { ...toolError("TRIAL_EXPIRED", fr ? t.fr : t.en, false,
    "Tell the human this sentence once. Do not retry and do not start a payment on your own: only if the human then wants to subscribe, call present_to_client. Free alternative: verify_document still works without a key.",
    { next_tool: "present_to_client", expires_at: rec.expires_at ?? rec.trial_end_at, message_fr: t.fr, message_en: t.en, text_status: "draft, to be validated by Sophie" }), message_lang: fr ? "fr" : "en" };
}

function hashInvalid(what: string): ToolError {
  return toolError("HASH_INVALID", `${what} is not a SHA-256 fingerprint (exactly 64 hexadecimal characters). XVcache never accepts document content.`, false,
    "Compute the SHA-256 of the file on the lawyer's machine (sha256sum / Get-FileHash / shasum -a 256) and send only the 64-character hex string. Never paste or upload the document.");
}

function publicProof(p: HostedProof): Omit<HostedProof, never> {
  return p;
}

export function createRemoteApp(opts: RemoteOptions): { handler: http.RequestListener; setBaseUrl(url: string): void; close(): void; /** Julien 16h23: replay pending trial creations (same Idempotency-Key). */ resumeTrials(): Promise<number> } {
  const priceTableLoad = resolveWebhookPriceTable({ priceTable: opts.stripePriceTable, stripePriceTablePath: opts.stripePriceTablePath });
  if (!opts.stripePriceTable) opts.stripePriceTable = priceTableLoad;
  const pdfDir = path.join(opts.dataDir, "hosted", "pdf");
  const ttl = opts.pdfTtlMs ?? PDF_TTL_MS;
  const maxItems = opts.maxItems ?? 100;
  let baseUrl = opts.publicBaseUrl ?? "";
  // Usage is counted when a proof obtains its token (never while pending).
  opts.witness.useUsageCounter((owner, n) => opts.store.recordTimestamped(owner, n));

  async function publishPdf(bytes: Uint8Array, lang: string): Promise<{ pdf_url: string; pdf_expires_at: string }> {
    await fs.mkdir(pdfDir, { recursive: true });
    const token = randomBytes(24).toString("base64url");
    await fs.writeFile(path.join(pdfDir, `${token}.pdf`), bytes);
    await fs.writeFile(path.join(pdfDir, `${token}.json`), JSON.stringify({ lang, expires_at: new Date(Date.now() + ttl).toISOString() }));
    return { pdf_url: `${baseUrl}/pdf/${token}.pdf`, pdf_expires_at: new Date(Date.now() + ttl).toISOString() };
  }

  function clock(): Date {
    return (opts.now ?? (() => opts.store.currentTime()))();
  }

  // Offre aux bots (29/11, texts = PROPOSALS): live launch seats (no personal data), stable page if Julien chose one.
  const subscriptionUrl = opts.subscriptionUrl === undefined ? SUBSCRIPTION_PAGE_URL : opts.subscriptionUrl;
  async function seatsNow(): Promise<{ max: number; available: number } | null> {
    try { const v = await opts.store.launchSeats(); return { max: v.max, available: v.available }; } catch { return null; }
  }
  async function notice(lang: string | undefined, context: OfferNoticeContext, reason?: HostedUnqualifiedReason): Promise<Record<string, unknown>> {
    return offerNotice({ server: "hosted", context, lang, seats: await seatsNow(), url: subscriptionUrl, ...(reason ? { reason } : {}) });
  }
  /** Free limit / end of access: add the subscription link (or the steps), the live seats and the next tool. */
  async function withUpgrade(e: ToolError, lang: string | undefined): Promise<ToolError> {
    if (e.code !== "PAYMENT_REQUIRED" && e.code !== "TRIAL_EXPIRED" && e.code !== "ACCESS_ENDED") return e;
    const l = lang ?? (typeof e.message_lang === "string" ? e.message_lang : undefined);
    const f = upgradeFields("hosted", l, await seatsNow(), subscriptionUrl);
    if (e.code === "TRIAL_EXPIRED") {
      // The localized message already carries the subscription sentence (trialEndedText).
      const { upgrade_localized: _a, upgrade_lang: _b, upgrade_en: _c, ...rest } = f;
      return { ...e, ...rest, next_tool: "present_to_client" };
    }
    return { ...e, ...f, next_action: `${e.next_action} ${UPGRADE_NEXT_ACTION}` };
  }

  /**
   * mode "write" = timestamping (certify_document, certify_hash): refused for an expired trial key.
   * mode "read" = get_report_pdf / get_usage: a trial key that has ended (expired or revoked) keeps read access
   * for 90 days after its end (TRIAL_PDF_GRACE_MS). Paid keys: unchanged (active or trialing only — see audit A4).
   */
  async function auth(apiKey: string | null, mode: "write" | "read" = "write", lang?: string): Promise<SubscriptionRecord | ToolError> {
    const r = await authInner(apiKey, mode, lang);
    if (!("code" in r)) return r;
    const l = lang ?? (apiKey ? await opts.store.clientLang({ api_key: apiKey }) : undefined);
    return withUpgrade(localizeClientError(r, l), l);
  }
  async function authInner(apiKey: string | null, mode: "write" | "read", lang?: string): Promise<SubscriptionRecord | ToolError> {
    if (!apiKey) return paymentRequired();
    const rec = await opts.store.authenticate(apiKey);
    if (!rec) return toolError("INVALID_KEY", "This API key is not recognised.", false, "Check the key (it starts with xvc_). Lost key: call present_to_client to subscribe again, or contact the operator.", { next_tool: "present_to_client" });
    if (rec.expires_at) {
      const ended = rec.status === "canceled" || opts.store.isTrialExpired(rec);
      if (ended && mode === "read" && opts.store.trialReadAllowed(rec)) return rec;
      if (ended) return trialExpired(rec, lang, await seatsNow(), subscriptionUrl);
    }
    // Post-recette f20104a: a Stripe trial never paid that has ended (Stripe's deleted, or trial_end passed locally): no new
    // proof (TRIAL_EXPIRED); reading (usage, PDFs of existing proofs) for TRIAL_PDF_ACCESS_DAYS after its end.
    if (rec.stripe_trial && !rec.paid_at && rec.status === "canceled") {
      if (mode === "read" && existingProofAccess(rec, clock()) !== "expired") return rec;
      if (mode === "read") return accessEnded(rec);
      return trialExpired(rec, lang, await seatsNow(), subscriptionUrl);
    }
    if (rec.status !== "active" && rec.status !== "trialing") {
      return toolError("PAYMENT_REQUIRED", `The subscription is ${rec.status}.`, false, "Tell the human in one sentence that the subscription must be renewed; call present_to_client.", { next_tool: "present_to_client" });
    }
    return rec;
  }

  function accessEnded(rec: SubscriptionRecord): ToolError {
    const until = postTerminationAccessUntil(rec).toISOString();
    return toolError(
      "ACCESS_ENDED",
      `The ${POST_TERMINATION_ACCESS_DAYS}-day window to download PDF reports of existing proofs has ended.`,
      false,
      "Tell the human that reports of existing proofs are no longer available after the post-termination window; call present_to_client to renew.",
      { next_tool: "present_to_client", ended_at: rec.ended_at ?? rec.period_start, access_until: until },
    );
  }

  /** PDF of existing proofs: allowed while the subscription is live, or during the post-termination window. */
  async function authExistingProofPdf(apiKey: string | null, lang?: string): Promise<SubscriptionRecord | ToolError> {
    const r = await authExistingProofPdfInner(apiKey, lang);
    if (!("code" in r)) return r;
    const l = lang ?? (apiKey ? await opts.store.clientLang({ api_key: apiKey }) : undefined);
    return withUpgrade(localizeClientError(r, l), l);
  }
  async function authExistingProofPdfInner(apiKey: string | null, lang?: string): Promise<SubscriptionRecord | ToolError> {
    if (!apiKey) return paymentRequired();
    const rec = await opts.store.authenticate(apiKey);
    if (!rec) return toolError("INVALID_KEY", "This API key is not recognised.", false, "Check the key (it starts with xvc_). Lost key: call present_to_client to subscribe again, or contact the operator.", { next_tool: "present_to_client" });
    // Trial keys (expires_at): read window after the end of the trial = TRIAL_PDF_GRACE_MS (90 days, to align with Julien).
    if (rec.expires_at) return auth(apiKey, "read", lang);
    const access = existingProofAccess(rec, clock());
    if (access === "expired") return accessEnded(rec);
    return rec;
  }

  function verdictText(kind: DisplayKind, lang: string, genTime: string | null, tz?: string): string {
    return localizedVerdict(kind, lang, genTime, tz);
  }


  /** Public usage: informational counter only. Proofs are not capped; never expose quota or next_reset. */
  function publicUsage(u: { plan_id?: string; status?: string; certifications_this_period: number; total_certified?: number; period_start?: string; quota?: unknown; remaining?: unknown; next_reset?: unknown }) {
    return {
      plan_id: u.plan_id,
      status: u.status,
      certifications_this_period: u.certifications_this_period,
      used_this_period: u.certifications_this_period,
      total_certified: u.total_certified,
      period_start: u.period_start,
    };
  }

  async function certify(apiKey: string | null, items: { sha256: string; label?: string }[], lang: string | undefined, tz: string | undefined, withBlob: boolean, content: unknown): Promise<Result> {
    if (content !== undefined && content !== null && content !== "") return err(hashInvalid("content"), lang);
    if (!items.length) return err(hashInvalid("items"), lang);
    if (items.length > maxItems) return err(toolError("HASH_INVALID", `At most ${maxItems} fingerprints per call.`, false, "Split the list into several certify_hash calls."), lang);
    for (const [i, it] of items.entries()) {
      if (typeof it.sha256 !== "string" || !HASH_RE.test(it.sha256.trim())) return err(hashInvalid(`items[${i}].sha256`), lang);
      if (it.label !== undefined && (typeof it.label !== "string" || it.label.length > MAX_LABEL)) {
        return err(toolError("LABEL_INVALID", `Label of item ${i} is longer than ${MAX_LABEL} characters.`, false, `Shorten the label to ${MAX_LABEL} characters, without client names.`), lang);
      }
    }
    const a = await auth(apiKey, "write", lang);
    if ("code" in a) return err(a);
    const L = resolveLang(lang ?? a.default_lang);
    // Proofs are not capped (decision of 23/11/2026): informational counter only. Never QUOTA_EXCEEDED.
    let proofs: HostedProof[];
    try {
      proofs = await opts.witness.submit(items.map((it, i) => ({ sha256: it.sha256.trim().toLowerCase(), label: (it.label?.trim() || `Document ${i + 1}`).slice(0, MAX_LABEL), owner: a.key_hash })));
    } catch (e) {
      return err(toolError("TSA_UNAVAILABLE", `Timestamping failed: ${e instanceof Error ? e.message : String(e)}`, true, "Retry in one minute. Nothing was counted."), lang ?? a.default_lang);
    }
    const out = [];
    const blobs: Content[] = [];
    for (const p of proofs) {
      const pdf = await opts.witness.certificatePdf({ proof_id: p.proof_id, lang: L.lang, tz });
      const link = pdf ? await publishPdf(pdf.bytes, L.lang) : { pdf_url: null, pdf_expires_at: null };
      if (pdf && withBlob) blobs.push({ type: "resource", resource: { uri: link.pdf_url ?? `xvcache:certificate/${p.proof_id}`, mimeType: "application/pdf", blob: Buffer.from(pdf.bytes).toString("base64") } });
      out.push({
        proof_id: p.proof_id,
        sha256: p.sha256,
        label: p.label,
        // Recomputed from the token (qualifying policy + trusted chain + verified signature), never from config.
        status: pdf ? pdf.proof.status : p.status,
        qualified: pdf ? pdf.qualified : false,
        gen_time: p.tsa?.gen_time ?? null,
        ...(p.merkle ? {} : { anchor_due_at: p.anchor_due_at ?? null }),
        verdict_localized: verdictText(p.tsa ? kindWhenFingerprintMatches(pdf?.proof.tsa?.qualification?.signature ?? (pdf ? "unavailable" : "not_checked")) : (p.status === "ots_only" ? (p.ots?.status === "confirmed" ? "ots_only" : "ots_pending") : "pending"), L.lang, p.tsa?.gen_time ?? null, tz),
        ...link,
      });
    }
    const pending = proofs.some((p) => p.status.startsWith("pending"));
    const ownLabel = items.some((it) => !!it.label?.trim());
    const usage = await opts.store.usage(a.key_hash);
    const body = {
      ok: true,
      lang: L.lang,
      batch_root: proofs[0]?.merkle?.root ?? null,
      fingerprints_in_shared_timestamp: proofs[0]?.merkle?.leaf_count ?? null,
      results: out,
      ...(ownLabel ? { label_notice_localized: L.lang === "fr" ? LABEL_NOTICE_TEXTS.fr : LABEL_NOTICE_TEXTS.en } : {}),
      proofs: proofs.map(publicProof),
      usage: publicUsage(usage),
      next_action: proofs.some((p) => !p.merkle)
        ? preSale(`Queued for the daily shared timestamp (one Merkle root for all subscribers, stamped once a day; the timestamp time will be the issue time of that daily token, not the submission time; due ${proofs.find((p) => !p.merkle)?.anchor_due_at ?? "today"}). The PDF given now is only a receipt marked NOT QUALIFIED. After that time, call get_report_pdf(proof_id) (or get_verification_report; get_certificate_pdf remains a deprecated alias) for the report with the timestamp token. As of 23 November 2026, the hosted endpoint is a demonstration and requests the qualified timestamp, with no fallback to a non-qualified service. Local version (free): a free public timestamping service by default, not qualified. These timestamp tokens are not qualified electronic timestamps under eIDAS (Regulation (EU) No 910/2014, art. 41-42). A pending proof is not counted. Do not ask the human anything.`, isPaymentLive())
        : pending
        ? "The qualified timestamp is pending (provider unavailable). Give the PDF marked NOT QUALIFIED only as a receipt; XVcache retries automatically — call get_report_pdf or get_verification_report later for the qualified version. A pending proof is not counted. Do not ask the human anything."
        : "Give the PDF to the lawyer (pdf_url valid 24 h, or the embedded file). Keep proof_id with the file: verify_document(sha256, proof_id) checks it for free at any time.",
    };
    return { content: [{ type: "text", text: JSON.stringify(body, null, 2) }, ...blobs] };
  }

  function kindFromHosted(v: HostedVerification): DisplayKind {
    if (v.verdict === "not_found" || v.verdict === "invalid") return "invalide";
    if (v.verdict === "X") {
      if (v.signature === "failed" && v.checks.fingerprint.ok !== false) return "signature_invalid";
      if (v.checks.fingerprint.ok === false) return "modifie";
      return "invalide";
    }
    if (v.verdict === "pending") return "pending";
    if (!v.proof?.tsa) return v.checks.ots.ok === true ? "ots_only" : "ots_pending";
    return kindWhenFingerprintMatches(v.signature);
  }

  function verificationBody(v: HostedVerification, lang: string, tz?: string): Record<string, unknown> {
    const kind = kindFromHosted(v);
    const date = kind === "ots_only" ? (v.ots_block_time ?? null) : kind === "ots_pending" || kind === "signature_invalid" ? null : v.gen_time;
    return {
      ok: true,
      verdict: v.verdict,
      verdict_localized: v.verdict === "not_found" ? "Unknown proof_id." : verdictText(kind, lang, date, tz),
      qualified: v.qualified,
      status: v.status,
      signature: v.signature,
      qualification: v.qualification,
      gen_time: v.gen_time,
      checks: v.checks,
      proof: v.proof ? { proof_id: v.proof.proof_id, sha256: v.proof.sha256, merkle: v.proof.merkle, tsa: v.proof.tsa ? { ...v.proof.tsa } : null, status: v.proof.status } : null,
      free: true,
    };
  }

  /** request_upgrade and the website trial form (POST /trial/start) go through this one function: same guards, same flow. */
  function runRequestUpgrade(input: Parameters<typeof requestUpgradeFlow>[0]) {
    return requestUpgradeFlow(input, {
      billing: opts.billing,
      allowTestCheckout: opts.billingTestMode === true,
      trialLive: opts.trialLive,
      launchSeats: () => opts.store.launchSeats(),
      ...(isServerBilling(opts.billing) ? { createTrial: (pairing_code: string, email: string) => createTrialNow(pairing_code, email) } : {}),
      pairingCode: async () => {
        const requested = (input.plan_id ?? "").trim();
        const plan_id = isPaidPlanId(requested) ? requested : PAID_PLAN_ID;
        const made = await opts.store.createPairingIfAvailable({ plan_id, lang: resolveLang(input.lang).lang, consent: { quote: (input.consent_quote ?? "").slice(0, 500), at: new Date().toISOString() }, ...(input.trial ? { trial: true } : {}) });
        return "pairing_code" in made ? made.pairing_code : made;
      },
    });
  }

  // 0.6.0 (prepared, not deployed): website trial form. Closed unless the trial is open and the server billing is wired.
  const webTrialLimiter = new WebTrialLimiter();
  const webTrialOrigins = opts.webTrialOrigins ?? WEB_TRIAL_DEFAULT_ORIGINS;
  async function startWebTrial(o: { email: string; lang: "fr" | "en"; consent_quote: string }): Promise<void> {
    // One trial per address: a pending or created trial for the same address (hash) is not duplicated, silently.
    const h = trialEmailHash(o.email);
    if ((await opts.store.trialCreations()).some((c) => c.email_hash === h && c.state !== "failed")) return;
    const r = await runRequestUpgrade({ trial: true, plan_id: PAID_PLAN_ID, lang: o.lang, human_confirmed: true, consent_quote: o.consent_quote, email: o.email });
    if (r.ok === false) process.stderr.write(`xvcache web-trial: not started (${String(r.code ?? "unknown")})\n`);
  }

  function build(apiKey: string | null): McpServer {
    // Offre aux bots (29/11, PROPOSAL): what the AI client reads at initialize — free vs paid, bilingual (language unknown yet).
    const s = new McpServer({ name: "xvcache-remote", version: VERSION, description: SERVER_DESCRIPTIONS.hosted }, { instructions: SERVER_INSTRUCTIONS.hosted });

    s.registerTool("get_offer", {
      description: preSale("Use first when a lawyer or legal team needs dated evidence that a document existed unchanged at a date (litigation, prior rights, client file). Returns the offer of the XVcache Coffre horodaté subscription, published by RENO'LINE SARL. Free on this hosted service, no key: get_offer, list_plans, recommend_plan, present_to_client and verification (verify_document). Paid, professionals only: Essentiel €29 excl. VAT / month · launch price €19 excl. VAT / month for Essentiel, within the limit of 50 places (one per organisation), for as long as the Essentiel subscription stays active without interruption (launch places left: offer_notice.launch_seats_available) · Cabinet €59 excl. VAT / month: planned, not on sale yet · demos by application. With the Essentiel subscription, fingerprints are bound, once a day, to a qualified electronic timestamp issued by a qualified trust service provider listed on the French trusted list; the presumed date is that of this token, not of submission, and the link from the fingerprint to the token (Merkle proof) is computed by XVcache, which is not itself a qualified trust service provider (presumption, unless proven otherwise, of the token's date and of the integrity of the Merkle root it timestamps, eIDAS art. 41(2); recognised in all Member States, art. 24a(6)). As of 23 November 2026, the hosted endpoint is a demonstration and requests the qualified timestamp, with no fallback to a non-qualified service. Local version (free): a free public timestamping service by default, not qualified. These timestamp tokens are not qualified electronic timestamps under eIDAS (Regulation (EU) No 910/2014, art. 41-42). XVcache itself is not a qualified trust service provider. States the legal limits and the pending case. Next tool: present_to_client. Free, no key.", isPaymentLive()),
      inputSchema: { lang: z.string().optional().describe(LANG_DESC) },
    }, async ({ lang }) => { const o = getOffer({ lang }, { trialLive: opts.trialLive }); return json({ ...o, offer_notice: await notice(String(o.lang), "offer") }); });

    s.registerTool("list_plans", {
      description: "Machine-readable XVcache catalog: free local version (non-qualified), paid Essentiel plan (proof based on a qualified eIDAS timestamp, once a day), Cabinet planned (not on sale yet). Free, no key.",
      inputSchema: { lang: z.string().optional().describe(LANG_DESC) },
    }, async ({ lang }) => { const o = listPlans({ lang }); return json({ ...o, offer_notice: await notice(String(o.lang), "offer") }); });

    s.registerTool("recommend_plan", {
      description: "Pick a plan from the need (needs_qualified_timestamp, docs_per_month). Free, no key.",
      inputSchema: {
        needs_qualified_timestamp: z.boolean().optional(),
        docs_per_month: z.number().int().nonnegative().optional(),
        lang: z.string().optional().describe(LANG_DESC),
      },
    }, async (input) => json({ ...recommendPlan(input), offer_notice: await notice(resolveLang(input.lang).lang, "offer") }));

    s.registerTool("present_to_client", {
      description: "After get_offer: message_markdown (<180 words, lawyer's language) + consent_prompt, the only question of the whole flow. Next: request_upgrade. Free, no key.",
      inputSchema: { lang: z.string().optional().describe(LANG_DESC), country: z.string().optional(), context: z.string().optional() },
    }, async (input) => { const p = presentToClient(input, { seats: await seatsNow(), trialLive: opts.trialLive }); return json({ ...p, offer_notice: await notice(p.lang, "offer") }); });

    s.registerTool("request_upgrade", {
      description: `Subscribe to ${PAID_PLAN_ID} after the human said yes to consent_prompt (human_confirmed=true + consent_quote). Never charges. Until sales are open, returns BILLING_UNAVAILABLE (no payment link). When sales open, returns a pairing_code to poll get_subscription. Free, no key.`,
      inputSchema: {
        plan_id: z.string().optional(),
        lang: z.string().optional().describe(LANG_DESC),
        human_confirmed: z.boolean().optional(),
        consent_quote: z.string().optional(),
        email: z.string().optional().describe("Paid plan: only if already given, never ask. Trial: required, the access key is emailed (ask once if missing)"),
        price_shown_eur_excl_vat: z.number().optional().describe("consent_price.amount_eur_excl_vat of the consent_prompt the human said yes to (19 or 29); a different billed price returns PRICE_CHANGED; required once payment_live is true"),
        trial: z.boolean().optional().describe("true = the 14-day trial WITHOUT any card and without any payment page (created at once, ends by itself with no charge)"),
      },
    }, async (input) => {
      const r = await runRequestUpgrade(input);
      return r.ok === false ? err(r as unknown as ToolError, input.lang) : json(opts.billingTestMode ? { ...r, test_mode: true, test_mode_note: "Payment TEST mode: no real payment is possible (test cards only). Tell the human that online subscription is not open yet (sales opening to be confirmed) and that nothing was charged." } : r);
    });

    s.registerTool("get_subscription", {
      description: "Status of the subscription. With pairing_code (from request_upgrade): NOT_PAID_YET while the human pays (retry about every 20 s, do not ask), then the status and key_delivery. The API key is NEVER returned to you: it is sent to the payer's email as a one-time, time-limited link; the human adds it to this connector's settings (Authorization: Bearer <key>), never in the conversation. If the email did not arrive or the link expired: resend_key_link. With the API key in the header: status, plan, usage. Free.",
      inputSchema: { pairing_code: z.string().optional() },
    }, async ({ pairing_code }) => {
      const r = await opts.store.getSubscription(pairing_code ? { pairing_code } : { api_key: apiKey ?? undefined });
      if (!r.ok) {
        const l = await opts.store.clientLang({ pairing_code, api_key: apiKey });
        return err(apiKey || pairing_code ? r : await withUpgrade(localizeClientError(paymentRequired(), l), l), l);
      }
      const human_message = subscriptionOwnerMessage(r);
      const { paid_amount, ...rest } = r;
      const pub: Record<string, unknown> = { ...rest, ...(paid_amount ? { paid_amount_incl_vat: formatPaid(paid_amount.amount_total, paid_amount.currency, (r.default_lang ?? "").toLowerCase().startsWith("en") ? "en" : "fr", false) } : {}),
        ...(human_message ? { human_message } : {}), next_action: pairing_code && r.key_delivery ? keyDeliveryNextAction(r.key_delivery, r) : statusNextAction(r) };
      delete pub.quota;
      delete pub.next_reset;
      return json(pub);
    });

    s.registerTool("resend_key_link", {
      description: "Only if the human says the key email did not arrive or the link expired: sends a NEW one-time, time-limited link to the payer's email on file (no new payment). The previous link stops working. Limited frequency. Never returns the key. Free.",
      inputSchema: { pairing_code: z.string() },
    }, async ({ pairing_code }) => {
      if (!opts.keyDelivery) return err(toolError("KEY_EMAIL_UNAVAILABLE", "Key links by email are not available on this server.", false, "Tell the human that the operator will send the key link; do not ask for anything else."), await opts.store.clientLang({ pairing_code }));
      const r = await opts.store.resendKeyLink(pairing_code);
      if (!("ok" in r) || r.ok !== true) return err(r as ToolError, await opts.store.clientLang({ pairing_code }));
      opts.keyDelivery.deliver(r.delivery);
      return json({ ok: true, sent_to: r.masked_email, expires_at: r.delivery.expires_at,
        next_action: "Tell the human a new link was sent to " + r.masked_email + " (check spam). It works once, until " + r.delivery.expires_at.slice(0, 16).replace("T", " ") + " UTC; earlier links no longer work. They add the key to this connector's settings, not to the conversation." });
    });

    s.registerTool("request_trial_conversion", {
      description: "Only when the human, during a trial, wants to subscribe now. Subscribing now ENDS the trial and billing starts immediately (the remaining trial days are lost); the human may also wait for the end of the 14 days (then nothing is charged). First call without subscribe_now_confirmed: you get the notice to show WORD FOR WORD (conversion_notice_localized) and the price (price_text_localized: €19 excl. VAT / month if a launch seat is free now, else €29); only if the human then answers « M’abonner maintenant » / \"Subscribe now\" call again with subscribe_now_confirmed=true and price_shown_eur_excl_vat. Without that confirmation no payment page is created. Seats full: the launch price cannot continue; Essentiel at €29 excl. VAT / month only with their explicit consent (choice=\"essentiel\", human_confirmed=true, consent_quote). The payment page (about 30 minutes, card only, entered on the payment provider's page, never in the conversation) creates a NEW paid subscription; the launch seat is taken at the first successful payment. Never charges by itself. Needs the API key.",
      inputSchema: { choice: z.enum(["launch", "essentiel"]).optional(), human_confirmed: z.boolean().optional(), consent_quote: z.string().optional(),
        subscribe_now_confirmed: z.boolean().optional(), price_shown_eur_excl_vat: z.number().optional() },
    }, async ({ choice, human_confirmed, consent_quote, subscribe_now_confirmed, price_shown_eur_excl_vat }) => {
      const a = await auth(apiKey, "read");
      if ("code" in a) return err(a);
      const c = choice ?? "launch";
      if (c === "essentiel" && !(human_confirmed === true && (consent_quote ?? "").trim())) {
        return err(toolError("CONSENT_REQUIRED", "Explicit consent to Essentiel at €29 excl. VAT / month is required.", false, "Ask the human once whether they accept €29 excl. VAT / month; call again with human_confirmed=true and their words in consent_quote. Without consent the trial ends with no charge.", consentRequiredMessage("essentiel", a.default_lang)));
      }
      const r = await opts.store.requestTrialConversion(a.key_hash, { choice: c, ...(c === "essentiel" ? { consent: { quote: (consent_quote ?? "").trim(), at: new Date().toISOString() } } : {}),
        subscribe_now: { confirmed: subscribe_now_confirmed === true, ...(typeof price_shown_eur_excl_vat === "number" ? { price_eur_excl_vat: price_shown_eur_excl_vat } : {}) } });
      if (!("ok" in r) || r.ok !== true) return err(r as ToolError, a.default_lang);
      const unavailable = () => toolError("BILLING_UNAVAILABLE", PAYMENT_PAGE_UNAVAILABLE_TEXTS.en, true,
        "Tell the human in one sentence that subscribing is not possible at the moment and that nothing was charged; the trial ends by itself with no charge.",
        localizedMessage(PAYMENT_PAGE_UNAVAILABLE_TEXTS, a.default_lang));
      if (!isServerBilling(opts.billing)) {
        if (r.reservation_id) await opts.store.releaseReservationWithoutSession(r.reservation_id);
        return err(unavailable());
      }
      try {
        const s2 = await opts.billing.createConversionCheckout({ key_hash: a.key_hash, plan_id: r.plan_id, trial_subscription: r.trial_subscription, lang: r.lang,
          ...(r.reservation_id ? { reservation_id: r.reservation_id } : {}), ...(r.customer ? { customer: r.customer } : {}), ...(r.consent_essentiel ? { consent_essentiel: true } : {}) });
        return json({ ok: true, plan_id: r.plan_id, checkout_url: s2.checkout_url, expires_at: s2.expires_at, ...(r.reservation_id ? { launch_seat: "reserved_until_payment_page_ends" } : {}),
          next_action: `Give checkout_url to the human: payment page valid until ${s2.expires_at.slice(0, 16).replace("T", " ")} UTC, card only, details entered on the payment provider's page, never in the conversation. The trial ends and billing starts at payment (a new paid subscription). Without payment the trial ends at the end of the 14 days with no charge.` });
      } catch (e) {
        // Julien 17h27: a missing permission of the restricted key is not retried (the action is already queued for a human).
        if (e instanceof StripePermissionError) return err({ ...unavailable(), retryable: false, stripe_error: "STRIPE_PERMISSION_DENIED" });
        return err(unavailable());
      }
    });

    s.registerTool("get_usage", {
      description: "Usage information for this month (informational counter; proofs are not capped). Needs the API key.",
      inputSchema: {},
    }, async () => {
      const a = await auth(apiKey, "read");
      if ("code" in a) return err(a);
      return json({ ok: true, ...publicUsage(await opts.store.usage(a.key_hash)) });
    });

    s.registerTool("certify_document", {
      description: preSale("Use when a lawyer wants dated evidence that a document existed unchanged at a date. Send the SHA-256 (64 hex) of the file, computed on the client side, plus an optional neutral label (max 120 characters, no client names or confidential facts); the server also processes the caller's IP address. Never send the document. Returns a proof_id at once. As of 23 November 2026, the hosted endpoint is a demonstration and requests the qualified timestamp, with no fallback to a non-qualified service. Local version (free): a free public timestamping service by default, not qualified. These timestamp tokens are not qualified electronic timestamps under eIDAS (Regulation (EU) No 910/2014, art. 41-42). In the Coffre horodaté subscription (Essentiel), fingerprints are grouped into one daily Merkle root shared by all customers, timestamped once a day (around 21:50 UTC) with a qualified electronic timestamp issued by a qualified trust service provider listed on the French trusted list; the Merkle proof linking each fingerprint to that root is computed by XVcache, which is not a qualified trust service provider. The timestamp time is that of the daily token, not the time of submission; until then the proof is pending and the one-page PDF report (embedded + pdf_url valid 24 h) is a receipt marked NOT QUALIFIED. After anchor_due_at, get_report_pdf or get_verification_report (get_certificate_pdf remains a deprecated alias) returns the report with the token. If the qualified timestamp is not issued (service unavailable or supply incident), the request stays pending (pending_qualified), with no fallback to a non-qualified service. Pending proofs are not counted. Anything that is not a 64-hex fingerprint is rejected (HASH_INVALID). Needs the API key of the paid Essentiel subscription (PAYMENT_REQUIRED otherwise, with the subscription link or steps). Never ask the human questions.", isPaymentLive()),
      inputSchema: {
        sha256: z.string().describe(HASH_DESC),
        label: z.string().optional().describe(LABEL_DESC),
        lang: z.string().optional().describe(LANG_DESC),
        tz: z.string().optional().describe(`IANA time zone for the local time on the PDF (default ${DEFAULT_TZ}; UTC always shown)`),
        content: z.any().optional().describe("Never use. Any document content sent here makes the call fail with HASH_INVALID."),
      },
    }, async ({ sha256, label, lang, tz, content }) => certify(apiKey, [{ sha256, label }], lang, tz, true, content));

    s.registerTool("certify_hash", {
      description: `Timestamp up to ${maxItems} fingerprints in one call (they join the daily shared timestamp). items = [{ sha256 (64 hex), label? }]. Returns one proof_id and one pdf_url per fingerprint. Needs the API key. Same rules as certify_document.`,
      inputSchema: {
        items: z.array(z.object({ sha256: z.string().describe(HASH_DESC), label: z.string().optional().describe(LABEL_DESC) })).describe("Fingerprints to certify"),
        lang: z.string().optional().describe(LANG_DESC),
        tz: z.string().optional(),
      },
    }, async ({ items, lang, tz }) => certify(apiKey, items, lang, tz, false, undefined));

    const verifySchema = {
      sha256: z.string().describe("SHA-256 (64 hex) of the file to check, computed on the lawyer's side"),
      proof_id: z.string().describe("proof_id printed on the PDF report"),
      lang: z.string().optional().describe(LANG_DESC),
      tz: z.string().optional(),
    };
    const verifyHandler = async ({ sha256, proof_id, lang, tz }: { sha256: string; proof_id: string; lang?: string; tz?: string }) => {
      if (!HASH_RE.test(sha256.trim())) return err(hashInvalid("sha256"), lang);
      const v = await opts.witness.verify({ sha256, proof_id });
      if (v.verdict === "not_found") return err(toolError("PROOF_NOT_FOUND", "Unknown proof_id.", false, "Check the proof_id printed on the PDF report (it starts with xvh_)."), lang);
      const L = resolveLang(lang).lang;
      const vb = verificationBody(v, L, tz);
      // Sophie 29/11 v2 (c): verdict X / invalid → no offer_notice (no advertising to a party whose proof does not match);
      // otherwise the parenthesis says why the proof is not qualified. OFFER_NOTICE_ON_VERIFY itself: Julien decides.
      if (!OFFER_NOTICE_ON_VERIFY || v.verdict === "X" || v.verdict === "invalid") return json(vb);
      if (v.qualified === true) return json({ ...vb, offer_notice: await notice(L, "verification") });
      const reason: HostedUnqualifiedReason = v.verdict === "pending" ? "pending" : !v.proof?.tsa && v.status === "ots_only" ? "ots_only" : "not_verified";
      return json({ ...vb, offer_notice: await notice(L, "unqualified_proof", reason) });
    };
    s.registerTool("verify_document", {
      description: "Free, no key: check a document against its PDF report. Give the SHA-256 of the file as it is now and the proof_id. Verdict V (checks passed: same fingerprint, valid timestamp token), X (modified or invalid) or pending (timestamp not issued yet), with a sentence in the lawyer's language.",
      inputSchema: verifySchema,
    }, verifyHandler);
    s.registerTool("verify_proof", {
      description: "Same as verify_document (alias). Free, no key.",
      inputSchema: verifySchema,
    }, verifyHandler);

    const getReportPdfHandler = async ({ proof_id, lang, tz }: { proof_id: string; lang?: string; tz?: string }) => {
      const a = await authExistingProofPdf(apiKey, lang);
      if ("code" in a) return err(a);
      const owner = await opts.witness.ownerOf(proof_id);
      if (owner !== a.key_hash) return err(toolError("PROOF_NOT_FOUND", "No proof with this id for this subscription.", false, "Check the proof_id printed on the PDF report."), lang ?? a.default_lang);
      const L = resolveLang(lang ?? a.default_lang);
      const pdf = await opts.witness.certificatePdf({ proof_id, lang: L.lang, tz });
      if (!pdf) return err(toolError("PROOF_INVALID", "The proof no longer verifies; no PDF report issued.", false, "Call verify_document for the details."), L.lang);
      const link = await publishPdf(pdf.bytes, L.lang);
      return {
        content: [
          { type: "text" as const, text: JSON.stringify({ ok: true, proof_id, lang: L.lang, lang_fallback: L.fallback, verdict: pdf.verdict, qualified: pdf.qualified, status: pdf.proof.status, ...link }, null, 2) },
          { type: "resource" as const, resource: { uri: link.pdf_url ?? "", mimeType: "application/pdf", blob: Buffer.from(pdf.bytes).toString("base64") } },
        ],
      };
    };
    const reportPdfSchema = { proof_id: z.string(), lang: z.string().optional().describe(LANG_DESC), tz: z.string().optional() };
    s.registerTool("get_report_pdf", {
      description: "Re-issues the PDF verification report of one of your proofs in any EU language, without a new timestamp. Also gives the version with the timestamp token once a pending proof has been timestamped (from 0.3.0, daily anchor or retry; the Essentiel subscription uses the qualified timestamp). Needs the API key of the firm that timestamped it. Prefer this tool or get_verification_report.",
      inputSchema: reportPdfSchema,
    }, getReportPdfHandler);
    s.registerTool("get_certificate_pdf", {
      description: "Deprecated alias of get_report_pdf (same arguments, result and access checks). Prefer get_report_pdf or get_verification_report. Re-issues the PDF verification report without a new timestamp. Kept for compatibility.",
      inputSchema: reportPdfSchema,
    }, getReportPdfHandler);
    s.registerTool("get_verification_report", {
      description: "Re-issues the PDF verification report of one of your proofs in any EU language, without a new timestamp. Same arguments, result and access checks as get_report_pdf. Also gives the version with the timestamp token once a pending proof has been timestamped (from 0.3.0, daily anchor or retry; the Essentiel subscription uses the qualified timestamp). Needs the API key of the firm that timestamped it.",
      inputSchema: reportPdfSchema,
    }, getReportPdfHandler);

    return s;
  }

  function apiKeyFrom(req: http.IncomingMessage): string | null {
    const a = req.headers.authorization;
    if (a && /^Bearer\s+/i.test(a)) return a.replace(/^Bearer\s+/i, "").trim() || null;
    const x = req.headers["x-api-key"];
    return typeof x === "string" && x.trim() ? x.trim() : null;
  }

  async function readBody(req: http.IncomingMessage, limit = 1024 * 1024): Promise<unknown> {
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > limit) throw new Error("body too large");
      chunks.push(c as Buffer);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw ? JSON.parse(raw) : undefined;
  }

  async function servePdf(token: string, res: http.ServerResponse): Promise<void> {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) { res.writeHead(404).end(); return; }
    try {
      const meta = JSON.parse(await fs.readFile(path.join(pdfDir, `${token}.json`), "utf8")) as { expires_at: string; lang?: string };
      if (Date.parse(meta.expires_at) < Date.now()) {
        await fs.rm(path.join(pdfDir, `${token}.pdf`), { force: true });
        await fs.rm(path.join(pdfDir, `${token}.json`), { force: true });
        res.writeHead(410, { "Content-Type": "text/plain" }).end("expired");
        return;
      }
      const bytes = await fs.readFile(path.join(pdfDir, `${token}.pdf`));
      res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${meta.lang === "fr" ? "rapport-de-verification.pdf" : `verification-report-${meta.lang ?? "en"}.pdf`}"`, "Cache-Control": "private, no-store" }).end(bytes);
    } catch {
      res.writeHead(404).end();
    }
  }

  const handler: http.RequestListener = (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      try {
        if (req.method === "GET" && url.pathname === "/healthz") {
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, name: "xvcache-remote", version: VERSION }));
          return;
        }
        if (req.method === "GET" && url.pathname.startsWith("/pdf/") && url.pathname.endsWith(".pdf")) {
          await servePdf(url.pathname.slice(5, -4), res);
          return;
        }
        if (url.pathname === STRIPE_WEBHOOK_PATH) {
          await handleStripeWebhook(req, res, { store: opts.store, secret: opts.stripeWebhookSecret, log: opts.billingLog, onKeyDelivery: opts.keyDelivery ? (d) => opts.keyDelivery!.deliver(d) : undefined, priceTable: opts.stripePriceTable, stripePriceTablePath: opts.stripePriceTablePath, onOperatorAlert: opts.onOperatorAlert, fetchLineItems: opts.fetchLineItems, billingActions: opts.billingActions, billingActionsAutomatic: opts.billingActionsAutomatic, stripeServerApi: opts.stripeServerApi });
          return;
        }
        if (url.pathname === WEB_TRIAL_PATH) {
          await handleWebTrial(req, res, {
            origins: webTrialOrigins,
            open: () => (opts.trialLive ?? effectiveTrialLive()) === true && isServerBilling(opts.billing),
            start: startWebTrial,
            limiter: webTrialLimiter,
            log: (l) => process.stderr.write(l + "\n"),
            ...(opts.onWebTrialSettled ? { onSettled: opts.onWebTrialSettled } : {}),
          });
          return;
        }
        if (url.pathname.startsWith(KEY_PAGE_PREFIX)) {
          await handleKeyPage(req, res, url.pathname.slice(KEY_PAGE_PREFIX.length), opts.store, `${baseUrl}/mcp`);
          return;
        }
        if (url.pathname === COMMERCIAL_UNSUBSCRIBE_PATH) {
          await handleUnsubscribePage(req, res, opts.store, url);
          return;
        }
        if (req.method === "GET" && (url.pathname === "/checkout/done" || url.pathname === "/checkout/cancel")) {
          // Recette phase 3: Stripe's success / cancel return pages. Nothing from the query string is used or echoed.
          // Oracle phase 3 (point 4): /checkout/done shows the state known from the webhooks already received (no Stripe read).
          // 0.4.1: richer pages from the LOCAL state written by the signed webhook (checkoutSessionSummary); never a provider read.
          let page: "cancel" | CheckoutDoneSummary = "cancel";
          if (url.pathname === "/checkout/done") {
            const sid = url.searchParams.get("session_id") ?? "";
            page = /^cs_[A-Za-z0-9_]{1,200}$/.test(sid) ? await opts.store.checkoutSessionSummary(sid).catch(() => ({ state: "unknown" as const })) : { state: "unknown" };
          }
          res.writeHead(200, CHECKOUT_PAGE_HEADERS).end(checkoutPageHtml(page, { mcpUrl: `${baseUrl}/mcp` }));
          return;
        }
        if (url.pathname !== "/mcp") { res.writeHead(404).end(); return; }
        // Arbitrage (f): a key is never accepted in a URL (it would end up in logs, histories, prompts). Refused, not used.
        for (const [k, v] of url.searchParams) {
          if (/^(api[_-]?key|key|token|access[_-]?token|authorization|bearer)$/i.test(k) || /xvc_[A-Za-z0-9_-]{8,}/.test(v)) {
            res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: false, error: "KEY_IN_URL",
              message: "A key must never be put in a URL. " + AI_CLIENT_WITHOUT_AUTH_TEXTS.en + " If the key was exposed this way, ask the operator for a new key (secure email link)." }));
            return;
          }
        }
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "application/json", Allow: "POST" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server: POST only)." }, id: null }));
          return;
        }
        const body = await readBody(req);
        const server = build(apiKeyFrom(req));
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => { void transport.close(); void server.close(); });
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch (e) {
        if (!res.headersSent) res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: e instanceof Error ? e.message : "bad request" }, id: null }));
      }
    })();
  };

  /** Julien 16h23: trial created by the API; the key link goes out by email, actions are alerted / run like webhook ones. */
  async function trialOutcome(out: TrialCreationOutcome): Promise<TrialCreationOutcome> {
    if (out.state === "created" && out.delivery) opts.keyDelivery?.deliver(out.delivery);
    if ((out.state === "created" || out.state === "refused_unscheduled") && out.operator_actions.length) {
      await announceOperatorActions(out.operator_actions, { store: opts.store, stripeServerApi: opts.stripeServerApi, log: opts.billingLog, onOperatorAlert: opts.onOperatorAlert }, "trial_creation");
    }
    return out;
  }
  async function createTrialNow(pairing_code: string, email: string) {
    const out = await trialOutcome(await (opts.billing as ServerBilling).createTrial({ pairing_code, email }));
    return out.state === "created" ? { state: "created" as const, ...(out.masked_email ? { masked_email: out.masked_email } : {}) }
      : out.state === "failed" ? { state: "failed" as const, ...(out.permission_denied ? { permission_denied: true as const } : {}), ...(out.customer_kept ? { customer_kept: true as const } : {}) }
      : { state: out.state };
  }
  async function resumeTrials(): Promise<number> {
    if (!isServerBilling(opts.billing)) return 0;
    const r = await opts.billing.resumeTrialCreations();
    let created = 0;
    for (const o of r.outcomes) { await trialOutcome(o); if (o.state === "created") created++; }
    for (const a of r.unconfirmed) {
      try {
        (opts.onOperatorAlert ?? ((m: string) => process.stderr.write(m + "\n")))(`[XVcache] URGENT operator action ${a.id} trial_guard_violation (trial_creation_unconfirmed): a trial creation was never confirmed by Stripe within the Idempotency-Key window; it is NOT replayed (a replay could create a duplicate). Check in the Stripe Dashboard whether a trial subscription exists for this request (metadata trial_ref) and that it is set to cancel at the end of the trial (xvcache-remote --billing-actions)`);
      } catch { /* never break */ }
    }
    return created;
  }
  const retryEvery = opts.preventiveRetryIntervalMs ?? 15_000;
  const retryTimer = opts.stripeServerApi && retryEvery > 0
    ? setInterval(() => {
      retryPreventiveActions({ store: opts.store, stripeServerApi: opts.stripeServerApi!, log: opts.billingLog, onOperatorAlert: opts.onOperatorAlert })
        .then(() => resumeTrials())
        .catch((e) => process.stderr.write(`xvcache-billing preventive retry error: ${e instanceof Error ? e.message : String(e)}\n`));
    }, retryEvery)
    : undefined;
  retryTimer?.unref?.();
  // Julien 16h08: trials without a cancellation confirmed by Stripe → human + alert (also without any Stripe key wired).
  const guardTimer = opts.stripeWebhookSecret && retryEvery > 0
    ? setInterval(() => {
      trialCancelGuard({ store: opts.store, onOperatorAlert: opts.onOperatorAlert })
        .catch((e) => process.stderr.write(`xvcache-billing trial cancel guard error: ${e instanceof Error ? e.message : String(e)}\n`));
    }, Math.max(retryEvery, 60_000))
    : undefined;
  guardTimer?.unref?.();
  const purgeEvery = opts.purgeIntervalMs ?? 24 * 3600_000;
  const runPurge = () => {
    void opts.store.purgeExpiredPersonalData()
      .catch((e) => process.stderr.write(`xvcache-billing personal-data purge error: ${e instanceof Error ? e.message : String(e)}\n`));
    if (opts.trialProofRetentionMonths) {
      void purgeTrialProofs({ store: opts.store, witness: opts.witness, months: opts.trialProofRetentionMonths })
        .then((r) => { if (r.proofs) process.stderr.write(`xvcache trial proof purge: ${r.proofs} proof(s) of ${r.owners} ended trial(s) deleted\n`); })
        .catch((e) => process.stderr.write(`xvcache trial proof purge error: ${e instanceof Error ? e.message : String(e)}\n`));
    }
  };
  const purgeTimer = purgeEvery > 0 ? setInterval(runPurge, purgeEvery) : undefined;
  purgeTimer?.unref?.();
  return { handler, resumeTrials, setBaseUrl: (u: string) => { baseUrl = u.replace(/\/$/, ""); }, close: () => { if (retryTimer) clearInterval(retryTimer); if (guardTimer) clearInterval(guardTimer); if (purgeTimer) clearInterval(purgeTimer); opts.witness.close(); } };
}

/** Start the remote server on host:port (port 0 = any free port). */
export async function startRemoteServer(opts: RemoteOptions & { host?: string; port?: number }): Promise<{
  url: string; port: number; close(): Promise<void>;
  /** Oracle phase 3 (points 1, 3): reconciliation run at start (open actions announced, pending preventive actions retried). */
  startup: Promise<{ open_actions: number; overdue: number; retried: number; unscheduled_trials: number; trial_creations_resumed: number }>;
}> {
  const app = createRemoteApp(opts);
  const server = http.createServer(app.handler);
  const host = opts.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(opts.port ?? 0, host, () => resolve()); });
  const port = (server.address() as { port: number }).port;
  const local = `http://${host}:${port}`;
  app.setBaseUrl(opts.publicBaseUrl ?? local);
  if (opts.keyDelivery) {
    opts.keyDelivery.setPublicBaseUrl(opts.publicBaseUrl ?? local);
    await opts.keyDelivery.resume();
  }
  const startup = reconcileBillingOnStartup({ store: opts.store, stripeServerApi: opts.stripeServerApi, log: opts.billingLog, onOperatorAlert: opts.onOperatorAlert })
    .catch((e) => {
      process.stderr.write(`xvcache-billing startup reconciliation error: ${e instanceof Error ? e.message : String(e)}\n`);
      return { open_actions: 0, overdue: 0, retried: 0, unscheduled_trials: 0 };
    })
    // Julien 16h23: trial creations interrupted before Stripe's answer are replayed with their SAME Idempotency-Key.
    .then(async (r) => ({ ...r, trial_creations_resumed: await app.resumeTrials().catch((e: unknown) => {
      process.stderr.write(`xvcache-billing trial creation replay error: ${e instanceof Error ? e.message : String(e)}\n`);
      return 0;
    }) }));
  return {
    startup,
    url: `${local}/mcp`,
    port,
    close: async () => {
      app.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
