import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  ok,
  page,
  apiError,
  apiSuccessSchema,
  apiErrorBodySchema,
  paginationMetaSchema,
  validateApiSuccess,
  validateApiError,
  ApiContractError,
  API_CONTRACT_VERSION,
} from "../src/responses.js";

/**
 * Schema compatibility tests for public responses (#1265).
 *
 * `responses.ts` documents the public API envelope's compatibility policy:
 * additive changes (new optional fields, new meta keys) are backward compatible;
 * breaking changes (removed/renamed/retyped fields, new required fields, unknown
 * top-level keys) must fail the contract. The existing contract spec covers
 * route pagination/filtering/auth; this suite pins the envelope's compatibility
 * rules themselves, so a future edit that quietly breaks a public consumer fails
 * here instead of in the wild.
 */

const poolSchema = z.object({ id: z.string(), tvl: z.number() }).strict();

describe("Public response schema compatibility (#1265)", () => {
  it("pins the contract version so a breaking change must bump it deliberately", () => {
    expect(API_CONTRACT_VERSION).toBe("1.0.0");
  });

  it("normal path: builders produce envelopes that satisfy the public contract", () => {
    const success = ok({ id: "pool_1", tvl: 100 });
    expect(() => validateApiSuccess(success, poolSchema)).not.toThrow();

    const listed = page([{ id: "pool_1", tvl: 100 }], { nextCursor: "c2", limit: 20 });
    const parsed = validateApiSuccess(listed, z.array(poolSchema));
    expect(parsed.meta?.pagination).toEqual({ next_cursor: "c2", limit: 20, has_more: true });

    const err = apiError("NOT_FOUND", "pool not found");
    expect(() => validateApiError(err)).not.toThrow();
  });

  it("derives has_more from next_cursor (last page is has_more:false)", () => {
    const last = page([{ id: "pool_9", tvl: 1 }], { nextCursor: null, limit: 20 });
    const parsed = validateApiSuccess(last, z.array(poolSchema));
    expect(parsed.meta?.pagination?.has_more).toBe(false);
    expect(parsed.meta?.pagination?.next_cursor).toBeNull();
  });

  it("backward compatible: additive optional data fields and extra meta keys are accepted", () => {
    // A new optional field on the data object — additive, must still validate.
    const widened = z.object({ id: z.string(), tvl: z.number(), apy: z.number().optional() }).strict();
    const withNewField = ok({ id: "pool_1", tvl: 100, apy: 4.2 });
    expect(() => validateApiSuccess(withNewField, widened)).not.toThrow();

    // A new meta key — apiMetaSchema uses catchall, so unknown meta is additive.
    const withMeta = ok({ id: "pool_1", tvl: 100 }, { experiment: "ranking_v2", pagination: undefined });
    expect(() => validateApiSuccess(withMeta, poolSchema)).not.toThrow();

    // deprecations channel is part of the contract for staged removals.
    const deprecated = ok({ id: "pool_1", tvl: 100 }, { deprecations: ["field `legacyTvl` is deprecated"] });
    expect(() => validateApiSuccess(deprecated, poolSchema)).not.toThrow();
  });

  it("breaking change: an unknown top-level key on the envelope is rejected", () => {
    const rogue = { data: { id: "pool_1", tvl: 100 }, extra: "should-not-exist" };
    expect(() => validateApiSuccess(rogue, poolSchema)).toThrow(ApiContractError);
  });

  it("breaking change: pagination meta with a wrong type or missing field is rejected", () => {
    expect(paginationMetaSchema.safeParse({ next_cursor: null, limit: 20, has_more: true }).success).toBe(true);
    // limit must be a positive int
    expect(paginationMetaSchema.safeParse({ next_cursor: null, limit: 0, has_more: true }).success).toBe(false);
    // has_more is required
    expect(paginationMetaSchema.safeParse({ next_cursor: null, limit: 20 }).success).toBe(false);
    // unknown key is rejected (strict)
    expect(paginationMetaSchema.safeParse({ next_cursor: null, limit: 20, has_more: true, cursor: "x" }).success).toBe(false);
  });

  it("error envelope: missing required fields or unknown keys are rejected", () => {
    expect(() => validateApiError({ error: { code: "", message: "x" } })).toThrow(ApiContractError); // code min(1)
    expect(() => validateApiError({ error: { code: "E" } })).toThrow(ApiContractError); // message required
    expect(() => validateApiError({ error: { code: "E", message: "m" }, extra: 1 })).toThrow(ApiContractError); // strict
    expect(() => validateApiError({ error: { code: "E", message: "m", details: { any: true } } })).not.toThrow();
  });

  it("the success schema itself is strict (data is required, no silent extra top-level keys)", () => {
    expect(apiSuccessSchema(poolSchema).safeParse({ meta: {} }).success).toBe(false); // data required
    expect(apiErrorBodySchema.safeParse({ error: { code: "E", message: "m" } }).success).toBe(true);
  });
});
