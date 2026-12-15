import { ApplicationFailure } from "../../diagnostics/errors.js";
import { registerApplicationTool } from "../../execution.js";
import { handleGetMembers } from "./operation.js";
import { MembersInput, MembersOutput } from "./schema.js";
import type {
  IracingToolRegistry,
  IracingToolServices,
} from "../../services.js";

/**
 * Register batch lookup with explicit request-local capability selection.
 * @param {IracingToolRegistry} server - Caller-owned tool registry.
 * @param {IracingToolServices} services - Host capability selectors.
 */
export function registerGetMembers(
  server: IracingToolRegistry,
  services: IracingToolServices,
): void {
  registerApplicationTool(server, services, {
    name: "get_members",
    description:
      "Look up 1 to 40 iRacing customer IDs in one batch, with optional licenses. Results retain input order and duplicate positions. An unconfirmed ID had no matching member row in this response.",
    inputSchema: MembersInput,
    outputSchema: MembersOutput,
    annotations: {
      title: "Get members",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async execute(input, context) {
      const queries = await context.services.getMemberQueries?.(context);

      if (!queries || typeof queries.getMembers !== "function") {
        throw new ApplicationFailure("CONFIGURATION_ERROR");
      }

      return handleGetMembers(input, queries, { signal: context.signal });
    },
  });
}
