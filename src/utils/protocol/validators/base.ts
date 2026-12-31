import {
  isDefined,
  validateHexString,
  validateTimestamp,
} from '@/utils/general.js';
import type { ValidationResult } from '@/types/common.js';
import type { ValidationRule } from '@/utils/general.js';
import type { ProtocolMessageLike } from '../types/base.js';

/**
 * Validates a base message object against all required fields and constraints
 * @param message - the message object to validate
 * @returns Validation result with `isValid` and a failure `reason` when invalid.
 */
export function validateBaseMessage(
  message: ProtocolMessageLike,
): ValidationResult {
  const validationRules: ValidationRule[] = [
    ['type is required', () => isDefined(message.type)],
    ['topic is required', () => isDefined(message.topic)],
    ['publicKey is required', () => isDefined(message.publicKey)],
    ['nonce is required', () => isDefined(message.nonce)],
    ['timestamp is required', () => isDefined(message.timestamp)],
    ['signature is required', () => isDefined(message.signature)],

    ['type should be a string', () => typeof message.type === 'string'],
    [
      'type should not be larger than 64 characters',
      () => message.type.length <= 64,
    ],

    ['topic should be a string', () => typeof message.topic === 'string'],
    [
      'topic should not be larger than 158 characters',
      () => message.topic.length <= 158,
    ],

    [
      'publicKey should be a string',
      () => typeof message.publicKey === 'string',
    ],
    [
      'publicKey should be 64 characters long',
      () => message.publicKey.length === 64,
    ],
    [
      'publicKey should be a valid hex string',
      () => validateHexString(message.publicKey),
    ],

    ['nonce should be a string', () => typeof message.nonce === 'string'],
    ['nonce should be 24 characters long', () => message.nonce.length === 24],
    [
      'nonce should be a valid hex string',
      () => validateHexString(message.nonce),
    ],

    [
      'timestamp should be a valid date',
      () => validateTimestamp(message.timestamp),
    ],

    [
      'signature should be a string',
      () => typeof message.signature === 'string',
    ],
    [
      'signature should be 128 characters long',
      () => message.signature.length === 128,
    ],
    [
      'signature should be a valid hex string',
      () => validateHexString(message.signature),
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
    reason: 'message is valid',
  };
}