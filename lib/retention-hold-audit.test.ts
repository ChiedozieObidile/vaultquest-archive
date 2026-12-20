import { describe, it, expect } from "vitest";
import {
  RetentionAuditLog,
  RETENTION_AUDIT_EVENT_TYPES,
  RETENTION_AUDIT_GENESIS_HASH,
  type RetentionAuditEvent,
} from "./retention-hold-audit";
import { RetentionEnforcementError, RETENTION_REASONS } from "./retention-enforcement";

const T0 = 1_700_000_000_000;

describe("Retention hold audit events (#1264)", () => {
  it("normal path: records the hold lifecycle in order as a verifiable hash chain", () => {
    const log = new RetentionAuditLog();
    log.append({ type: RETENTION_AUDIT_EVENT_TYPES.HOLD_PLACED, actor: "privacy_officer", recordId: "r1", reason: "litigation", at: T0 });
    log.append({ type: RETENTION_AUDIT_EVENT_TYPES.SKIPPED_LEGAL_HOLD, actor: "retention_worker", recordId: "r1", at: T0 + 10 });
    log.append({ type: RETENTION_AUDIT_EVENT_TYPES.HOLD_RELEASED, actor: "privacy_officer", recordId: "r1", at: T0 + 20 });
    log.append({ type: RETENTION_AUDIT_EVENT_TYPES.QUARANTINED, actor: "retention_worker", recordId: "r1", at: T0 + 30 });
    log.append({ type: RETENTION_AUDIT_EVENT_TYPES.PURGED, actor: "retention_worker", recordId: "r1", at: T0 + 40 });

    const events = log.list();
    expect(events.map((e) => e.type)).toEqual([
      "HOLD_PLACED", "SKIPPED_LEGAL_HOLD", "HOLD_RELEASED", "QUARANTINED", "PURGED",
    ]);
    expect(events.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
    expect(events[0]!.prevHash).toBe(RETENTION_AUDIT_GENESIS_HASH);
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!.prevHash).toBe(events[i - 1]!.hash);
    }
    expect(log.verifyIntegrity()).toBe(true);
  });

  it("authorization path: an unauthorized actor cannot write and appends nothing", () => {
    const log = new RetentionAuditLog();
    expect(() =>
      log.append({ type: RETENTION_AUDIT_EVENT_TYPES.HOLD_PLACED, actor: "attacker", recordId: "r1", at: T0 }),
    ).toThrow(RetentionEnforcementError);
    try {
      log.append({ type: RETENTION_AUDIT_EVENT_TYPES.HOLD_PLACED, actor: "attacker", recordId: "r1", at: T0 });
    } catch (err) {
      expect((err as RetentionEnforcementError).reasonCode).toBe(RETENTION_REASONS.UNAUTHORIZED_ACTOR);
    }
    expect(log.list()).toHaveLength(0);
  });

  it("retry path: a replayed transition (same dedupe key) is idempotent", () => {
    const log = new RetentionAuditLog();
    const first = log.append({ type: RETENTION_AUDIT_EVENT_TYPES.PURGED, actor: "system", recordId: "r2", at: T0, dedupeKey: "purge-run-1:r2" });
    const replay = log.append({ type: RETENTION_AUDIT_EVENT_TYPES.PURGED, actor: "system", recordId: "r2", at: T0 + 999, dedupeKey: "purge-run-1:r2" });
    expect(replay).toEqual(first);
    expect(log.list()).toHaveLength(1);
    expect(log.verifyIntegrity()).toBe(true);
  });

  it("failure path: tampering with any recorded event is detected by the chain", () => {
    const log = new RetentionAuditLog();
    log.append({ type: RETENTION_AUDIT_EVENT_TYPES.HOLD_PLACED, actor: "admin", recordId: "r3", reason: "hold", at: T0 });
    log.append({ type: RETENTION_AUDIT_EVENT_TYPES.HOLD_RELEASED, actor: "admin", recordId: "r3", at: T0 + 5 });

    const valid = log.list();
    expect(RetentionAuditLog.verifyChain(valid)).toBe(true);

    // Forge the reason on event 0 without recomputing hashes downstream.
    const tampered: RetentionAuditEvent[] = valid.map((e, i) =>
      i === 0 ? { ...e, reason: "forged" } : e,
    );
    expect(RetentionAuditLog.verifyChain(tampered)).toBe(false);

    // Dropping an event (reorder/truncation) is also caught via seq/prevHash.
    expect(RetentionAuditLog.verifyChain([valid[1]!])).toBe(false);
  });

  it("is deterministic and reason-sensitive, so identical inputs chain identically", () => {
    const a = new RetentionAuditLog();
    const b = new RetentionAuditLog();
    a.append({ type: RETENTION_AUDIT_EVENT_TYPES.QUARANTINED, actor: "system", recordId: "r4", reason: "ttl", at: T0 });
    b.append({ type: RETENTION_AUDIT_EVENT_TYPES.QUARANTINED, actor: "system", recordId: "r4", reason: "ttl", at: T0 });
    expect(a.list()[0]!.hash).toBe(b.list()[0]!.hash);

    const c = new RetentionAuditLog();
    c.append({ type: RETENTION_AUDIT_EVENT_TYPES.QUARANTINED, actor: "system", recordId: "r4", reason: "different", at: T0 });
    expect(c.list()[0]!.hash).not.toBe(a.list()[0]!.hash);
  });
});
