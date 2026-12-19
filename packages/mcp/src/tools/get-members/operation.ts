import { MemberBatchSchema } from "./schema.js";
import type { FailureFor } from "../../diagnostics/errors.js";
import type { OperationContext, Result } from "../types.js";
import type { MembersInput, MembersOutput } from "./schema.js";
import type { MemberQueries } from "./service.js";
import type { z } from "zod";

/**
 * Resolve one result per input position from a single batch.
 * @param {z.output<typeof MembersInput>} input - Validated IDs and optional licenses flag.
 * @param {MemberQueries} queries - Host-selected member lookup.
 * @param {OperationContext} context - Request cancellation.
 * @returns {Promise<Result<z.input<typeof MembersOutput>, FailureFor<"DATA_RESOLUTION_FAILED">>>} Ordered results or a typed batch failure.
 */
export async function handleGetMembers(
  input: z.output<typeof MembersInput>,
  queries: MemberQueries,
  { signal }: OperationContext,
): Promise<
  Result<z.input<typeof MembersOutput>, FailureFor<"DATA_RESOLUTION_FAILED">>
> {
  const requested = new Set(input.cust_ids);

  signal.throwIfAborted();

  const raw = await queries.getMembers({
    custIds: [...requested],
    includeLicenses: input.include_licenses,
    signal,
  });

  signal.throwIfAborted();

  const batch = MemberBatchSchema.safeParse(raw);

  if (!batch.success || batch.data.cust_ids.some((id) => !requested.has(id))) {
    return { ok: false, error: { code: "DATA_RESOLUTION_FAILED" } };
  }

  const members = batch.data.members.reduce<
    Map<number, (typeof batch.data.members)[number]> | undefined
  >((acc, member) => {
    if (!acc || !requested.has(member.cust_id) || acc.has(member.cust_id)) {
      return undefined;
    }

    return acc.set(member.cust_id, member);
  }, new Map());

  if (!members) {
    return { ok: false, error: { code: "DATA_RESOLUTION_FAILED" } };
  }

  return {
    ok: true,
    data: {
      results: input.cust_ids.map((cust_id) => {
        const member = members.get(cust_id);

        if (!member) {
          return { cust_id, status: "unconfirmed" };
        }

        return {
          cust_id,
          status: "confirmed",
          ...(member.display_name !== undefined
            ? { display_name: member.display_name }
            : {}),
          ...(input.include_licenses && member.licenses !== undefined
            ? { licenses: member.licenses }
            : {}),
        };
      }),
    },
  };
}
