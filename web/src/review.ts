import type { ReviewedPacksView } from "../../src/api/contract.ts";
import { ApiError, sendJson } from "./api.ts";

/** A pack as it was shown, which is what a review accepts (AC-R8). */
export interface ShownPack {
  readonly id: string;
  readonly revision: string;
}

export const reviewPacks = (packs: readonly ShownPack[]): Promise<ReviewedPacksView> =>
  sendJson("POST", "/packs/reviewed", {
    packs: packs.map(({ id, revision }) => ({ id, revision })),
  });

/**
 * Marks one pack as reviewed. The answer names a pack that changed instead of refusing it, because
 * it can be one of many. For this one alone it is a conflict like any other.
 */
export async function reviewPack(pack: ShownPack): Promise<void> {
  const { outdated } = await reviewPacks([pack]);
  if (outdated.length > 0) {
    throw new ApiError(
      409,
      "conflict",
      "The pack changed meanwhile, so nothing was done. Look at it again.",
    );
  }
}

/** Takes the review back, so that agents are offered the pack again (AC-R4). */
export const sendBackPack = (packId: string): Promise<void> =>
  sendJson("POST", "/packs/imported", { packIds: [packId] });
