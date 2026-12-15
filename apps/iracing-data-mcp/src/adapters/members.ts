import { MemberApi } from "@iracing-data/api-client-fetch";
import { ApplicationFailure } from "@iracing-data/mcp";
import { mapUpstreamFailure } from "./errors.js";
import { readLinkedData } from "./linked-response.js";
import type {
  Configuration,
  IracingAPIResponse,
} from "@iracing-data/api-client-fetch";
import type { MemberQueries } from "@iracing-data/mcp";

/**
 * Bind one member batch adapter to a host-owned Fetch configuration.
 * @param {Configuration} configuration - Generated client transport and credentials.
 * @returns {MemberQueries} Read-only member batch lookup.
 */
export function createMemberQueries(
  configuration: Configuration,
): MemberQueries {
  const memberApi = new MemberApi(configuration);

  return {
    async getMembers({ custIds, includeLicenses, signal }) {
      signal.throwIfAborted();

      try {
        // The generated JSON decoder passes through null at runtime.
        const envelope = (await memberApi.getMember(
          { cust_ids: custIds.join(","), include_licenses: includeLicenses },
          { signal },
        )) as IracingAPIResponse | null;

        if (envelope === null) {
          throw new ApplicationFailure("DATA_RESOLUTION_FAILED");
        }

        return await readLinkedData(envelope, signal, configuration.fetchApi);
      } catch (error) {
        signal.throwIfAborted();
        throw mapUpstreamFailure(error);
      }
    },
  };
}
