// Empty filters still scan SQLite rows; short-circuit them, including turnItemTypes: [].
export const matchesNothing = (...filters: ReadonlyArray<ReadonlyArray<unknown> | undefined>) =>
  filters.some((values) => values?.length === 0);
