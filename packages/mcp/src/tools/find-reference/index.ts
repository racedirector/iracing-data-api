import { ApplicationFailure } from "../../diagnostics/errors.js";
import { registerApplicationTool } from "../../execution.js";
import { handleFindReference } from "./operation.js";
import { FindReferenceInput, FindReferenceOutput } from "./schema.js";
import type {
  IracingToolRegistry,
  IracingToolServices,
} from "../../services.js";

/**
 * Register the optional name/ID lookup through the shared execution boundary.
 * @param {IracingToolRegistry} server - Caller-owned tool registry.
 * @param {IracingToolServices} services - Explicit host capability selectors.
 */
export function registerFindReference(
  server: IracingToolRegistry,
  services: IracingToolServices,
): void {
  registerApplicationTool(server, services, {
    name: "find_reference",
    description:
      "Find cars, tracks, series or car classes by name, keyword or exact numeric ID. Returns matching IDs and names with links to available metadata and media listings. Read those listings for logo, image and other asset links.",
    inputSchema: FindReferenceInput,
    outputSchema: FindReferenceOutput,
    annotations: {
      title: "Find reference metadata and assets",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async execute(input, context) {
      const queries = await context.services.getReferenceQueries?.(context);

      if (!queries || typeof queries.list !== "function") {
        throw new ApplicationFailure("CONFIGURATION_ERROR");
      }

      return handleFindReference(queries, input, { signal: context.signal });
    },
  });
}
