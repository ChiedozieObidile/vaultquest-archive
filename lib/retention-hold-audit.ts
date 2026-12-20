/**
 * Retention hold lifecycle audit events (#1264).
 *
 * The retention engine (`retention-enforcement.ts`, #1118) owns the hold and
 * purge *lifecycle* but emits no audit trail. This module adds the missing
 * half: a tamper-evident, append-only audit log for every retention-hold
 * lifecycle transition (hold placed/released, quarantine, restore, purge,
 * legal-hold skip, deletion-verification issued).
 *
 * Design:
 *  - **Ordered & hash-chained.** Each event carries its sequence number, the
 *    previous event's hash, and its own SHA-256 hash over the canonical event
 *    body, so any later mutation, reorder, or deletion is detectable
 *    (`verifyChain`). Append is O(1); verification is O(n).
 *  - **Authorized.** Only the same actors the engine authorizes may write
 *    events; an unauthorized write throws and appends nothing.
 *  - **Idempotent.** Each event has a deterministic id (default
 *    `type:recordId:at`, or a caller-supplied `dedupeKey`), so replaying the
 *    same lifecycle transition on a retry does not double-log — the existing
 *    event is returned unchanged.
 *
 * It reuses the engine's authorization and error contracts rather than
 * redefining them, so "who may act" stays single-sourced.
 */

import { createHash } from "crypto";
import {
  RETENTION_REASONS,
  RetentionEnforcementError,
  isAuthorizedRetentionActor,
} from "./retention-enforcement";

export const RETENTION_AUDIT_EVENT_TYPES = {
  HOLD_PLACED: "HOLD_PLACED",
  HOLD_RELEASED: "HOLD_RELEASED",
  QUARANTINED: "QUARANTINED",
  RESTORED: "RESTORED",
  PURGED: "PURGED",
  SKIPPED_LEGAL_HOLD: "SKIPPED_LEGAL_HOLD",
  VERIFICATION_ISSUED: "VERIFICATION_ISSUED",
} as const;

export type RetentionAuditEventType =
  (typeof RETENTION_AUDIT_EVENT_TYPES)[keyof typeof RETENTION_AUDIT_EVENT_TYPES];

export interface RetentionAuditEvent {
  readonly seq: number;
  readonly eventId: string;
  readonly type: RetentionAuditEventType;
  readonly recordId: string | null;
  readonly actor: string;
  readonly reason: string | null;
  readonly at: number;
  readonly prevHash: string;
  readonly hash: string;
}

export interface RetentionAuditAppend {
  readonly type: RetentionAuditEventType;
  readonly actor: string;
  readonly recordId?: string | null;
  readonly reason?: string | null;
  readonly at: number;
  /** Explicit idempotency key; defaults to `type:recordId:at`. */
  readonly dedupeKey?: string;
}

export const RETENTION_AUDIT_GENESIS_HASH = "0".repeat(64);

type HashableEvent = Omit<RetentionAuditEvent, "hash">;

function hashEvent(event: HashableEvent): string {
  const canonical = JSON.stringify({
    seq: event.seq,
    eventId: event.eventId,
    type: event.type,
    recordId: event.recordId,
    actor: event.actor,
    reason: event.reason,
    at: event.at,
    prevHash: event.prevHash,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export class RetentionAuditLog {
  private readonly events: RetentionAuditEvent[] = [];
  private readonly byKey = new Map<string, RetentionAuditEvent>();

  /**
   * Append one audit event. Unauthorized actors throw (and append nothing).
   * A repeated `dedupeKey` returns the existing event (idempotent retry).
   */
  append(entry: RetentionAuditAppend): RetentionAuditEvent {
    if (!isAuthorizedRetentionActor(entry.actor)) {
      throw new RetentionEnforcementError(
        RETENTION_REASONS.UNAUTHORIZED_ACTOR,
        `Actor "${entry.actor}" is not authorized to write retention audit events.`,
      );
    }

    const recordId = entry.recordId ?? null;
    const dedupeKey = entry.dedupeKey ?? `${entry.type}:${recordId ?? ""}:${entry.at}`;
    const existing = this.byKey.get(dedupeKey);
    if (existing) return existing;

    const prevHash = this.events.length
      ? this.events[this.events.length - 1]!.hash
      : RETENTION_AUDIT_GENESIS_HASH;
    const base: HashableEvent = {
      seq: this.events.length,
      eventId: dedupeKey,
      type: entry.type,
      recordId,
      actor: entry.actor,
      reason: entry.reason ?? null,
      at: entry.at,
      prevHash,
    };
    const event: RetentionAuditEvent = Object.freeze({ ...base, hash: hashEvent(base) });
    this.events.push(event);
    this.byKey.set(dedupeKey, event);
    return event;
  }

  list(): readonly RetentionAuditEvent[] {
    return [...this.events];
  }

  verifyIntegrity(): boolean {
    return RetentionAuditLog.verifyChain(this.events);
  }

  /** O(n) tamper check over an arbitrary event sequence. */
  static verifyChain(events: readonly RetentionAuditEvent[]): boolean {
    let prevHash = RETENTION_AUDIT_GENESIS_HASH;
    for (let i = 0; i < events.length; i++) {
      const e = events[i]!;
      if (e.seq !== i || e.prevHash !== prevHash) return false;
      const recomputed = hashEvent({
        seq: e.seq,
        eventId: e.eventId,
        type: e.type,
        recordId: e.recordId,
        actor: e.actor,
        reason: e.reason,
        at: e.at,
        prevHash: e.prevHash,
      });
      if (recomputed !== e.hash) return false;
      prevHash = e.hash;
    }
    return true;
  }
}
