import type http from "node:http";
import { createHash } from "node:crypto";

/**
 * 0.6.0 (PRÉPARATION, non déployé) — démarrage de l'essai de 14 jours depuis le site (xvcache.com/try, /fr/tester).
 *
 * POST /trial/start (JSON : { email, lang?, consent: true, website? }) est une porte d'entrée HTTP vers le MÊME flux que
 * l'outil MCP request_upgrade(trial=true) : mêmes gardes (essai ouvert, facturation serveur, limite horaire globale),
 * même clé à usage unique envoyée par e-mail. La clé n'est JAMAIS renvoyée par cette route.
 *
 * Anti-abus :
 *  - CORS fermé : seule l'origine du site (liste blanche) ; Origin obligatoire ; Content-Type application/json obligatoire
 *    (provoque la requête préliminaire, pas de formulaire HTML « à l'aveugle » depuis un autre site) ;
 *  - corps limité à 2 Ko ; e-mail validé strictement ; case de consentement obligatoire (jamais pré-cochée côté site) ;
 *  - pot de miel (champ « website ») : réponse identique, rien n'est créé ;
 *  - limites de débit par adresse IP (heure, jour), par adresse e-mail (empreinte, jamais l'adresse ; dépassement silencieux) et globale (déjà dans le magasin) ;
 *  - AUCUNE fuite sur l'existence d'une adresse : la réponse est la même, et immédiate, que l'essai soit créé, déjà existant
 *    ou refusé ; le traitement se fait ensuite en arrière-plan (pas de différence de durée observable).
 */
export const WEB_TRIAL_PATH = "/trial/start";
export const WEB_TRIAL_DEFAULT_ORIGINS = Object.freeze(["https://xvcache.com", "https://www.xvcache.com"]);
export const WEB_TRIAL_MAX_BODY = 2048;
export const WEB_TRIAL_LIMITS = Object.freeze({ ipPerHour: 5, ipPerDay: 15, ipAnyPerHour: 40, emailPerHour: 3 });

/** The checkbox label the site shows (identical text on xvcache.com/try and /fr/tester): recorded as the consent quote. */
export const WEB_TRIAL_CONSENT_TEXTS = Object.freeze({
  fr: "Je veux démarrer l'essai gratuit de 14 jours de XVcache Coffre horodaté (offre Essentiel), réservé aux professionnels. Aucune carte n'est demandée et l'essai s'arrête seul au bout de 14 jours, sans aucun prélèvement. Un seul essai par organisation. Avant l'affichage de ma clé, je confirmerai agir pour mon activité professionnelle et j'accepterai les conditions (CGV, article B5 bis).",
  en: "I want to start the 14-day free trial of XVcache Coffre horodaté (Essentiel plan), reserved for professionals. No card is required and the trial ends by itself after 14 days, with no charge at all. One trial per organisation. Before my key is shown, I will confirm that I am acting for my business and accept the terms (Terms of Sale, Article B5 bis).",
});

/** Same body whatever happens to the address (no existence leak). */
export const WEB_TRIAL_ACCEPTED_TEXTS = Object.freeze({
  fr: "Demande reçue. Si tout est en ordre, vous recevez dans quelques minutes un e-mail contenant un lien à usage unique pour afficher votre clé. Pensez à vérifier vos courriers indésirables. Rien au bout de 10 minutes : écrivez à contact@xvcache.com.",
  en: "Request received. If everything is in order, you will receive an email within a few minutes with a one-time link to show your key. Please check your spam folder. Nothing after 10 minutes: write to contact@xvcache.com.",
});

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
export function isWebTrialEmail(s: unknown): s is string {
  return typeof s === "string" && s.length <= 254 && !s.includes("..") && !s.startsWith(".") && !/\.@/.test(s) && EMAIL_RE.test(s);
}

type Hit = { t: number };
/** Sliding-window counters in memory (reset at restart; the global hourly cap lives in the store and survives). */
export class WebTrialLimiter {
  private readonly buckets = new Map<string, Hit[]>();
  constructor(private readonly now: () => number = Date.now) {}
  /** Counts the attempt and answers: null = allowed, number = seconds to wait. */
  hit(key: string, max: number, windowMs: number): number | null {
    const t = this.now();
    const arr = (this.buckets.get(key) ?? []).filter((h) => t - h.t < windowMs);
    if (arr.length >= max) { this.buckets.set(key, arr); return Math.max(1, Math.ceil((arr[0]!.t + windowMs - t) / 1000)); }
    arr.push({ t });
    this.buckets.set(key, arr);
    if (this.buckets.size > 20_000) this.prune(windowMs);
    return null;
  }
  private prune(windowMs: number): void {
    const t = this.now();
    for (const [k, v] of this.buckets) if (!v.length || t - v[v.length - 1]!.t >= Math.max(windowMs, 24 * 3600e3)) this.buckets.delete(k);
  }
}

export function clientIp(req: http.IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? "";
  const fromLoopback = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  const cf = req.headers["cf-connecting-ip"];
  // The header is only believed when the hop comes from the local tunnel connector (never when reachable directly).
  if (fromLoopback && typeof cf === "string" && /^[0-9a-fA-F:.]{3,45}$/.test(cf.trim())) return cf.trim();
  return peer || "unknown";
}

const emailKey = (email: string) => createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 32);

export type WebTrialDeps = {
  /** Origins allowed to call the route from a browser (https only). */
  origins: readonly string[];
  /** The trial is open AND the server billing is wired (otherwise a neutral 503, independent of the address). */
  open: () => boolean;
  /** Same flow as request_upgrade(trial=true); never throws to the caller; may be slow. The key is only e-mailed. */
  start: (o: { email: string; lang: "fr" | "en"; consent_quote: string }) => Promise<void>;
  limiter: WebTrialLimiter;
  /** Tests: observe the end of the background processing. */
  onSettled?: (outcome: "started" | "error") => void;
  log?: (line: string) => void;
};

function send(res: http.ServerResponse, status: number, body: unknown, origin: string | null, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow",
    Vary: "Origin",
    ...(origin ? { "Access-Control-Allow-Origin": origin } : {}),
    ...extra,
  }).end(JSON.stringify(body));
}

async function readSmallBody(req: http.IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > WEB_TRIAL_MAX_BODY) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function handleWebTrial(req: http.IncomingMessage, res: http.ServerResponse, d: WebTrialDeps): Promise<void> {
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : "";
  const origin = d.origins.includes(originHeader) ? originHeader : null;

  if (req.method === "OPTIONS") {
    if (!origin) { res.writeHead(403, { "Cache-Control": "no-store", Vary: "Origin" }).end(); return; }
    res.writeHead(204, {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "600",
      "Cache-Control": "no-store",
      Vary: "Origin",
    }).end();
    return;
  }
  if (req.method !== "POST") { send(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" }, origin, { Allow: "POST, OPTIONS" }); return; }
  if (!origin) { send(res, 403, { ok: false, error: "ORIGIN_NOT_ALLOWED" }, null); return; }
  if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] ?? ""))) { send(res, 415, { ok: false, error: "JSON_REQUIRED" }, origin); return; }

  // Cheapest limit first: any request from this address, valid or not.
  const ip = clientIp(req);
  const wait0 = d.limiter.hit(`ipany:${ip}`, WEB_TRIAL_LIMITS.ipAnyPerHour, 3600e3);
  if (wait0 !== null) { send(res, 429, { ok: false, error: "RATE_LIMITED", retry_after_seconds: wait0 }, origin, { "Retry-After": String(wait0) }); return; }

  const raw = await readSmallBody(req).catch(() => null);
  if (raw === null) { send(res, 413, { ok: false, error: "BODY_TOO_LARGE" }, origin); return; }
  let body: Record<string, unknown>;
  try {
    const j = JSON.parse(raw);
    if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("not an object");
    body = j as Record<string, unknown>;
  } catch { send(res, 400, { ok: false, error: "INVALID_REQUEST" }, origin); return; }

  const lang: "fr" | "en" = body.lang === "fr" ? "fr" : "en";
  const email = typeof body.email === "string" ? body.email.trim() : "";
  if (!isWebTrialEmail(email)) { send(res, 400, { ok: false, error: "EMAIL_INVALID" }, origin); return; }
  if (body.consent !== true) { send(res, 400, { ok: false, error: "CONSENT_REQUIRED" }, origin); return; }
  if (!d.open()) { send(res, 503, { ok: false, error: "TRIAL_CLOSED" }, origin); return; }

  const accepted = { ok: true, accepted: true, message: WEB_TRIAL_ACCEPTED_TEXTS[lang], lang };
  // Honeypot: a human never fills it. Same answer, nothing is created, nothing is counted against a real person.
  if (typeof body.website === "string" && body.website.trim() !== "") { send(res, 202, accepted, origin); return; }

  const w1 = d.limiter.hit(`iph:${ip}`, WEB_TRIAL_LIMITS.ipPerHour, 3600e3);
  const w2 = d.limiter.hit(`ipd:${ip}`, WEB_TRIAL_LIMITS.ipPerDay, 24 * 3600e3);
  const wait = [w1, w2].filter((x): x is number => x !== null);
  if (wait.length) { const s = Math.max(...wait); send(res, 429, { ok: false, error: "RATE_LIMITED", retry_after_seconds: s }, origin, { "Retry-After": String(s) }); return; }
  // Per-address limit: silent (same 202), so that nobody can learn that an address was already used by someone else.
  if (d.limiter.hit(`em:${emailKey(email)}`, WEB_TRIAL_LIMITS.emailPerHour, 3600e3) !== null) { send(res, 202, accepted, origin); return; }

  // Immediate, identical answer; the work (store, billing provider, e-mail) happens afterwards.
  send(res, 202, accepted, origin);
  void d.start({ email, lang, consent_quote: `[web form] ${WEB_TRIAL_CONSENT_TEXTS[lang]}` })
    .then(() => d.onSettled?.("started"))
    .catch((e) => { d.log?.(`xvcache web-trial: processing error (${e instanceof Error ? e.name : "error"})`); d.onSettled?.("error"); });
}
