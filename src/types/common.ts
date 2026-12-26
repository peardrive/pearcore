/**
 * Shared result and status contracts used across the package.
 *
 * Validators, guard stacks, managers and protocol handlers report an outcome
 * together with a human-readable reason. Keeping these base shapes here lets
 * domain-specific results extend them instead of re-declaring near-identical
 * interfaces in every module.
 */

/** Base shape for an outcome carrying a human-readable reason. */
export interface ReasonedResult {
  /** Human-readable outcome: the failure reason, or a success description. */
  reason: string;
}

/**
 * Outcome of validating input.
 *
 * A validator reports whether the input passed every rule and, when it did
 * not, a human-readable reason.
 */
export interface ValidationResult extends ReasonedResult {
  /** True when the input passed every rule. */
  isValid: boolean;
}

/** Outcome of an operation that either succeeds or fails. */
export interface OperationResult<Success extends boolean = boolean>
  extends ReasonedResult {
  /** True when the operation succeeded. */
  succeed: Success;
}

/**
 * Outcome carrying a string status and an optional associated reason.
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

/**
 * Outcome of running a stack of protocol guards.
 *
 * A rejection always carries the reason that must be sent to the peer, so a
 * handler can never reject a message without one.
 */
export type EnforcementResult =
  | { result: true; reason?: undefined }
  | { result: false; reason: string };
