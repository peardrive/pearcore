/**
 * Shared internals for protocol message helpers and validators.
 */
import { isObject } from '@/utils/general.js';

/** An untrusted protocol-shaped record. */
export type ProtocolRecord = Record<string, any>;

/** A named validation rule: a failure reason and its predicate. */
export type ValidationRule = [reason: string, condition: () => boolean];

/** True for a non-null, non-array object. */
export function isPlainObject(item: unknown): boolean {
  return isObject(item) && item !== null && !Array.isArray(item);
}