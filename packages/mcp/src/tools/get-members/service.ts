/** A host-selected capability for one batch member lookup. */
export interface MemberQueries {
  /**
   * Read the batch supplied by the provider for the requested customers.
   * @param {{custIds: readonly number[]; includeLicenses?: boolean; signal: AbortSignal}} options - Unique customer IDs, optional licenses, and cancellation.
   * @param {readonly number[]} options.custIds - Unique IDs in first-occurrence order.
   * @param {boolean} options.includeLicenses - Optional upstream license flag.
   * @param {AbortSignal} options.signal - Request cancellation.
   * @returns {Promise<unknown>} Untrusted batch data for the operation to validate.
   */
  getMembers(options: {
    custIds: readonly number[];
    includeLicenses?: boolean;
    signal: AbortSignal;
  }): Promise<unknown>;
}
