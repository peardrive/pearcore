/**
 * Shared result and status contracts used across the package.
 *
 * Validators, guard stacks, managers and protocol handlers report an outcome
 * together with a human-readable reason. Keeping these base shapes here lets
 * domain-specific results extend them instead of re-declaring near-identical
 * interfaces in every module.
 */

/** Outcome of validating input: whether it passed and why. */
export interface ValidationResult {
  /** True when the input passed every rule. */
  isValid: boolean;
  /** Human-readable outcome: the failure reason, or a success description. */
  reason: string;
}

/** Outcome of an operation that either succeeds or fails. */
export interface OperationResult {
  /** True when the operation succeeded. */
  succeed: boolean;
  /** Human-readable outcome: the failure reason, or a success description. */
  reason: string;
}

/**
 * Outcome of a multi-stage operation or check.
 *
 * Covers every status-tagged result in the package: validation stages,
 * deliveries, file indexing, writer flushes, cooldowns and guard stacks.
 *
 * @typeParam Status - Literal union of statuses the result can report.
 * @typeParam Reason - Reason value, or `never` when no reason is attached.
 */
export interface StatusResult<
  Status extends string = string,
  Reason = never,
> {
  /** Status describing the outcome. */
  status: Status;
  /** Optional reason associated with the outcome. */
  reason?: Reason;
}
