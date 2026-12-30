import { isString, validateHexString } from '@/utils/general.js';
import { validateSpaceContext } from '@/utils/space.js';
import type { ValidationResult } from '@/types/common.js';
import type { ValidationRule } from '@/utils/general.js';
import type { ProtocolMessageLike } from '../types/base.js';

/**
 * Validates a spaceSync payload.
 * @param message - The message object containing the payload to validate
 * @returns Validation result with `isValid` and a human-readable `reason`.
 */
export function validateSpaceSyncMessagePayload(
  message: ProtocolMessageLike,
): ValidationResult {
  const { payload } = message;

  const spaceValidationResult = validateSpaceContext(payload);
  if (!spaceValidationResult.isValid) {
    return {
      isValid: spaceValidationResult.isValid,
      reason: spaceValidationResult.reason,
    };
  }

  return {
    isValid: true,
    reason: 'Payload is valid',
  };
}

/**
 * Validates a space hash list payload.
 * @param message - The message object containing the payload to validate
 * @returns Validation result with `isValid` and a human-readable `reason`.
 */
export function validateSpaceHashListPayload(
  message: ProtocolMessageLike,
): ValidationResult {
  const { payload } = message;

  const validationRules: ValidationRule[] = [
    ['SpaceHashList payload should be an array', () => Array.isArray(payload)],
    [
      'SpaceHashList payload array should not exceed 64 elements',
      () => payload.length <= 64,
    ],
    [
      'SpaceHashList payload should contain only strings',
      () => payload.every((item: unknown) => typeof item === 'string'),
    ],
    [
      'in SpaceHashList, each hash should be 64 characters long',
      () =>
        payload.every((item: unknown) => isString(item) && item.length === 64),
    ],
    [
      'in SpaceHashList, each hash should be a valid hex string',
      () =>
        payload.every(
          (item: unknown) => isString(item) && validateHexString(item),
        ),
    ],
  ];

  for (const [reason, condition] of validationRules) {
    if (!condition()) {
      return {
        isValid: false,
        reason: reason,
      };
    }
  }

  return {
    isValid: true,
    reason: 'Payload is valid',
  };
}