import { describe, it, expect } from "vitest";
import { SearchIndexRepairService, type SearchSourceLoader } from "../src/services/search/searchIndexRepairService.js";
import { normalizeSearchText } from "../src/services/search/searchIndexService.js";
import { vaultToSearchDocument, type VaultInput } from "../src/services/search/searchIndexHooks.js";
import type { SearchIndexDocument } from "../src/services/search/types.js";

/**
 * Stale-index detection and repair workflow (#1262).
 *
 * The #? detection suite covers each anomaly type and a happy-path "repair all".
 * This suite covers the end-to-end *workflow* guarantees an operator relies on:
 *  - convergence: detect -> runRepair -> re-detect yields zero anomalies, for
 *    missing, stale, and orphaned entries;
 *  - failure + retry: a transient index-write failure aborts the run without
 *    corrupting state, and simply re-running the repair converges (idempotent,
 *    resumable). Authorization is enforced at the HTTP route (searchRoutes.spec),
 *    not in this internal worker, so it is not re-tested here.
 */

/** In-memory index double. Normalizes searchableText on write, exactly as the
 *  real index service does, so a freshly repaired doc is not re-flagged stale. */
class FakeSearchIndex {
  readonly docs = new Map<string, SearchIndexDocument>();
  failWritesRemaining = 0;

  async listAllDocuments(): Promise<SearchIndexDocument[]> {
    return [...this.docs.values()];
  }

  async indexDocument(doc: SearchIndexDocument): Promise<void> {
    if (this.failWritesRemaining > 0) {
      this.failWritesRemaining -= 1;
      throw new Error("transient index write failure");
    }
    const searchableText = normalizeSearchText(
      [doc.title, doc.description || "", doc.asset || "", doc.network || "", doc.status || "", doc.ownerWallet || ""].join(" "),
    );
    this.docs.set(doc.id, { ...doc, searchableText });
  }

  async getDocument(recordType: string, recordId: string): Promise<SearchIndexDocument | null> {
    return this.docs.get(`${recordType}:${recordId}`) ?? null;
  }

  async removeDocument(recordType: string, recordId: string): Promise<boolean> {
    return this.docs.delete(`${recordType}:${recordId}`);
  }

  async removeDocumentIfUnchanged(
    recordType: string,
    recordId: string,
    version: number,
    sourceUpdatedAt: Date,
  ): Promise<boolean> {
    const key = `${recordType}:${recordId}`;
    const existing = this.docs.get(key);
    if (existing && existing.version === version && existing.sourceUpdatedAt.getTime() === sourceUpdatedAt.getTime()) {
      this.docs.delete(key);
      return true;
    }
    return false;
  }
}

function vault(overrides: Partial<VaultInput> = {}): VaultInput {
  return {
    id: "v1",
    poolAddress: "GPOOLADDR000000000000000000000000000000000000000000000001",
    asset: "USDC",
    name: "Vault One",
    version: 1,
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

function loaderFor(vaults: VaultInput[]): SearchSourceLoader {
  return {
    async loadVaults() { return vaults; },
    async loadSavedPools() { return []; },
    async loadQuests() { return []; },
    async loadSettlements() { return []; },
  };
}

function makeService(vaults: VaultInput[], index: FakeSearchIndex): SearchIndexRepairService {
  return new SearchIndexRepairService(loaderFor(vaults), index as unknown as never);
}

describe("Search index stale detection & repair workflow (#1262)", () => {
  it("converges a MISSING record: detect -> repair -> re-detect clean", async () => {
    const index = new FakeSearchIndex();
    const svc = makeService([vault()], index);

    const before = await svc.detectAnomalies();
    expect(before.map((a) => a.anomalyType)).toEqual(["missing"]);

    const report = await svc.runRepair();
    expect(report.anomaliesDetected.missing).toBe(1);
    expect(report.repairedCount).toBe(1);
    expect(report.details[0]!.actionTaken).toBe("inserted");

    expect(await svc.detectAnomalies()).toEqual([]);
  });

  it("converges a STALE record: an outdated index version is rebuilt from source", async () => {
    const index = new FakeSearchIndex();
    // Pre-index an older projection.
    await index.indexDocument(vaultToSearchDocument(vault({ version: 1, name: "Old Name" })));
    // Source has advanced.
    const svc = makeService([vault({ version: 2, name: "New Name", updatedAt: new Date("2026-02-01T00:00:00.000Z") })], index);

    expect((await svc.detectAnomalies()).map((a) => a.anomalyType)).toEqual(["stale"]);

    const report = await svc.runRepair();
    expect(report.anomaliesDetected.stale).toBe(1);
    expect(report.details[0]!.actionTaken).toBe("updated");

    expect(await svc.detectAnomalies()).toEqual([]);
  });

  it("converges an ORPHANED entry: an index doc absent from source is purged", async () => {
    const index = new FakeSearchIndex();
    await index.indexDocument(vaultToSearchDocument(vault({ id: "v9", poolAddress: "GPOOLADDR000000000000000000000000000000000000000000000009" })));
    const svc = makeService([], index); // source no longer has v9

    expect((await svc.detectAnomalies()).map((a) => a.anomalyType)).toEqual(["orphaned"]);

    const report = await svc.runRepair();
    expect(report.anomaliesDetected.orphaned).toBe(1);
    expect(report.details[0]!.actionTaken).toBe("deleted");

    expect(await svc.detectAnomalies()).toEqual([]);
    expect(index.docs.size).toBe(0);
  });

  it("failure + retry: a transient write failure aborts the run; re-running converges", async () => {
    const index = new FakeSearchIndex();
    const svc = makeService([vault()], index);
    index.failWritesRemaining = 1;

    await expect(svc.runRepair()).rejects.toThrow(/transient index write failure/);

    // State is consistent: the anomaly is still detectable (nothing half-written).
    expect((await svc.detectAnomalies()).map((a) => a.anomalyType)).toEqual(["missing"]);

    // Retry (idempotent, resumable) converges.
    const report = await svc.runRepair();
    expect(report.repairedCount).toBe(1);
    expect(await svc.detectAnomalies()).toEqual([]);
  });
});
