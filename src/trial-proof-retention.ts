/**
 * Art. 5.1.e RGPD (Sophie, recommandations art. 32 du 30/11/2026, point 3): automatic deletion of the proofs of a
 * trial that ended WITHOUT conversion, N months after the end of the trial. Sophie proposes 12 months; the duration
 * is still to be validated by Julien, so the purge is OFF by default and only runs when
 * XVCACHE_TRIAL_PROOF_RETENTION_MONTHS is an integer between 1 and 120.
 */
import type { SubscriptionStore } from "./subscriptions.js";
import type { HostedWitness } from "./witness.js";

export const TRIAL_PROOF_RETENTION_ENV = "XVCACHE_TRIAL_PROOF_RETENTION_MONTHS";
/** Proposed by Sophie (30/11), NOT applied by default: Julien decides. */
export const TRIAL_PROOF_RETENTION_PROPOSED_MONTHS = 12;

export function parseTrialProofRetention(env: Record<string, string | undefined>): { months: number | undefined; message: string } {
  const raw = (env[TRIAL_PROOF_RETENTION_ENV] ?? "").trim();
  if (!raw || raw === "0" || raw.toLowerCase() === "off") return { months: undefined, message: "trial proof purge: off" };
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 120) {
    return { months: undefined, message: `trial proof purge: off (${TRIAL_PROOF_RETENTION_ENV} must be an integer from 1 to 120)` };
  }
  const months = Number(raw);
  return { months, message: `trial proof purge: proofs of non-converted trials deleted ${months} month(s) after the end of the trial` };
}

export async function purgeTrialProofs(o: { store: SubscriptionStore; witness: HostedWitness; months: number | undefined; now?: Date }): Promise<{ owners: number; proofs: number }> {
  if (!o.months) return { owners: 0, proofs: 0 };
  const owners = await o.store.trialOwnersPastRetention(o.months, o.now);
  if (!owners.length) return { owners: 0, proofs: 0 };
  return { owners: owners.length, proofs: await o.witness.purgeProofsOfOwners(new Set(owners)) };
}
