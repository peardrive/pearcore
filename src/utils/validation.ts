/**
 * Universal validation result shared by every validator in `src/utils`.
 *
 * A validator reports whether the input is acceptable and, when it is not,
 * a human-readable reason. Keeping one shape lets callers compose validators
 * (protocol payloads, spaces, profiles, file paths, Merkle trees) without
 * adapting between near-identical result objects.
 */
export interface ValidationResult {
  /** True when the input passed every rule. */
  isValid: boolean;
  /** Human-readable outcome: the failure reason, or a success description. */
  reason: string;
}