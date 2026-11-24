import { DEFAULT_TRIAL_DAYS, DEFAULT_TRIAL_QUOTA, type SubscriptionStore } from "./subscriptions.js";

/**
 * Operator commands on API keys (local CLI of xvcache-remote, run on the server by the operator; nothing is exposed over HTTP):
 *   xvcache-remote --create-trial-key [--days 14] [--quota 30] [--note "free text"]
 *       prints the key ONCE (stdout), with its id and end date; the key is stored hashed only.
 *   xvcache-remote --revoke-key <id k_… | hash prefix (8+ hex) | full key> [--reason "free text"]
 *       status → canceled, timestamped trace in the store (operator_log); never prints the key.
 *   xvcache-remote --reissue-key <id k_… | hash prefix | full key>
 *       arbitrage (g) Q6: replaces a key WITHOUT freeing its launch seat; the old key stops working at once; the new one is
 *       delivered only by a one-time email link (queued; sent by the running server's delivery service when it resumes).
 *   xvcache-remote --list-keys
 *       id, status, plan, expires_at, quota (no key, no full hash, no email).
 *   xvcache-remote --billing-actions
 *       money received without key / seat (recette fixes 2–4): refunds, cancellations, plan switches to do by hand.
 *   xvcache-remote --mark-billing-action <act_…> [--in-progress | --failed "reason"]
 *       taken in charge (in_progress), then done in the Stripe dashboard (executed) or failed. Each action shows its
 *       owner, deadline (due_before), priority and status; urgent ones first.
 * "One trial per organisation" stays a manual rule: --note is free text, no SIREN / organisation field (decision of Julien, 23/11/2026).
 */
export const OPERATOR_COMMANDS = ["--create-trial-key", "--revoke-key", "--reissue-key", "--list-keys", "--billing-actions", "--mark-billing-action"] as const;

export type OperatorIo = { out: (s: string) => void; err: (s: string) => void };

function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** Returns the process exit code, or null when argv is not an operator command. */
export async function runOperatorCommand(argv: string[], store: SubscriptionStore, io: OperatorIo): Promise<number | null> {
  const cmd = argv[0];
  if (!(OPERATOR_COMMANDS as readonly string[]).includes(cmd)) return null;
  try {
    if (cmd === "--create-trial-key") {
      const daysS = opt(argv, "--days");
      const quotaS = opt(argv, "--quota");
      const days = daysS === undefined ? DEFAULT_TRIAL_DAYS : Number(daysS);
      const quota = quotaS === undefined ? DEFAULT_TRIAL_QUOTA : quotaS === "none" ? null : Number(quotaS);
      const r = await store.createTrialKey({ days, quota, note: opt(argv, "--note") });
      io.err(`Trial key ${r.id} created: ${days} day(s), ends ${r.expires_at}, quota ${r.quota ?? "none"} (informational; proofs are not capped).\n`);
      io.err("The key below is shown ONCE. Give it to the customer through a safe channel; it cannot be shown again.\n");
      io.out(r.api_key + "\n");
      return 0;
    }
    if (cmd === "--revoke-key") {
      const ref = argv[1];
      if (!ref || ref.startsWith("--")) { io.err("usage: xvcache-remote --revoke-key <id k_… | hash prefix | key> [--reason text]\n"); return 2; }
      const r = await store.revokeKey(ref, opt(argv, "--reason"));
      if (!r.ok) { io.err(`revoke: ${r.error}${r.id ? ` (${r.id})` : ""}\n`); return r.error === "already_canceled" ? 0 : 1; }
      io.out(JSON.stringify({ ok: true, id: r.id, previous_status: r.previous_status, status: "canceled", revoked_at: r.revoked_at }) + "\n");
      return 0;
    }
    if (cmd === "--reissue-key") {
      const ref = argv[1];
      if (!ref || ref.startsWith("--")) { io.err("usage: xvcache-remote --reissue-key <id k_… | hash prefix | key>\n"); return 2; }
      const r = await store.reissueKey(ref);
      if (!r.ok) { io.err(`reissue: ${r.error}\n`); return 1; }
      // Never prints the key nor the link token: ids, masked email and expiry only.
      if (!r.email_configured) {
        // Recette phase 3: the CLI usually runs without the key email settings. The new key is valid now (the old one is
        // not); its one-time link is queued and sent by the running server (with XVCACHE_KEY_EMAIL) when it resumes its queue.
        io.err(`Warning: key email is not configured in this process (XVCACHE_KEY_EMAIL / SMTP settings). The new key ${r.id} is active and the old one ${r.previous} no longer works. `
          + `Its one-time link is queued (mis en file) for ${r.masked_email} and will be sent by the server that has key email configured, when it (re)starts or resumes its queue; the link expires at ${r.delivery.expires_at}. `
          + `Check that the server has key email configured, otherwise the customer will not receive it.\n`);
      }
      io.out(JSON.stringify({ ok: true, id: r.id, previous: r.previous, sent_to: r.masked_email, link_expires_at: r.delivery.expires_at, seat: "unchanged", queued: true, email_configured: r.email_configured }) + "\n");
      return 0;
    }
    if (cmd === "--billing-actions") {
      io.out(JSON.stringify(await store.operatorActions(), null, 2) + "\n");
      return 0;
    }
    if (cmd === "--mark-billing-action") {
      const id = argv[1];
      if (!id || !id.startsWith("act_")) { io.err("usage: xvcache-remote --mark-billing-action <act_…> [--in-progress | --failed reason]\n"); return 2; }
      if (!(await store.operatorActions()).some((a) => a.id === id)) { io.err(`mark-billing-action: unknown ${id}\n`); return 1; }
      const failed = opt(argv, "--failed");
      const inProgress = argv.includes("--in-progress");
      await store.markOperatorAction(id, inProgress ? { ok: false, inProgress: true } : failed === undefined ? { ok: true } : { ok: false, error: failed });
      io.out(JSON.stringify({ ok: true, id, status: inProgress ? "in_progress" : failed === undefined ? "executed" : "failed" }) + "\n");
      return 0;
    }
    const keys = await store.listKeys();
    io.out(JSON.stringify(keys.map((k) => ({ id: k.id, status: k.status, plan_id: k.plan_id, expires_at: k.expires_at, quota: k.quota, ...(k.revoked_at ? { revoked_at: k.revoked_at } : {}), ...(k.note ? { note: k.note } : {}) })), null, 2) + "\n");
    return 0;
  } catch (e) {
    io.err(`xvcache-remote: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
