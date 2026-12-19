import { z } from "zod";
import { Id } from "../primitives.js";

const maxMemberIds = 40;

/** Explicit customer IDs and an optional license projection. */
export const MembersInput = z.strictObject({
  cust_ids: z.array(Id).min(1).max(maxMemberIds).meta({
    description: "Customer IDs to look up. Duplicate positions are retained.",
  }),
  include_licenses: z.boolean().optional(),
});

const LicenseFields = {
  category_id: z.int(),
  category_name: z.string(),
  license_level: z.int(),
  safety_rating: z.number(),
  irating: z.int().optional(),
};

const SourceMember = z.object({
  cust_id: Id,
  display_name: z.string().optional(),
  licenses: z.array(z.object(LicenseFields)).optional(),
});

/** Validate and project the linked provider payload. */
export const MemberBatchSchema = z.object({
  success: z.literal(true),
  cust_ids: z.array(Id),
  members: z.array(SourceMember),
});

/** Ordered member outcomes with allowlisted names and optional licenses. */
export const MembersOutput = z.strictObject({
  results: z
    .array(
      z.discriminatedUnion("status", [
        z.strictObject({
          status: z.literal("confirmed"),
          cust_id: Id,
          display_name: z.string().optional(),
          licenses: z.array(z.strictObject(LicenseFields)).optional(),
        }),
        z.strictObject({
          status: z.literal("unconfirmed"),
          cust_id: Id,
        }),
      ]),
    )
    .min(1)
    .max(maxMemberIds)
    .meta({
      description:
        "Results retain input order and duplicate positions. An unconfirmed result means iRacing did not return that customer ID in this lookup. The ID may still be valid.",
    }),
});
