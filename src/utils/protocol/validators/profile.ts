import { topicIsValid } from '@/utils/general.js';
import { validateProfileContext } from '@/utils/profile.js';
import type { ValidationResult } from '@/types/common.js';
import type { ValidationRule } from '@/utils/general.js';
import type { ProtocolMessageLike } from '../types/base.js';

/**
 * Validates a profileUpdate payload.
 * @param message - The profileUpdate message
 * @returns Validation result; `isValid` is true when the profile payload is valid.
 */
export function validateProfileUpdateMessagePayload(
  message: ProtocolMessageLike,
): ValidationResult {
  const { profile, topics } = message.payload;
  const context = validateProfileContext(profile);
  if (!context.isValid) {
    return {
      isValid: false,
      reason: context.reason,
    };
  }

  const topicsRules: ValidationRule[] = [
    ['topics should be an array', () => Array.isArray(topics)],
    [
      'topics should contain 64 character hex strings',
      () => topics.every((item: unknown) => topicIsValid(item)),
    ],
  ];

  for (const [reason, condition] of topicsRules) {
    if (!condition()) {
      return {
        isValid: false,
        reason: reason,
      };
    }
  }

  return {
    isValid: true,
    reason: 'payload is valid',
  };
}