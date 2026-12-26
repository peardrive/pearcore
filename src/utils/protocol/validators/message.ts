import * as EVENTS from '@/constants/events.js';
import {
  isObject,
  isString,
  nonceIsValid,
  validateTimestamp,
} from '@/utils/general.js';
import { compareMessageBounds } from '@/utils/message.js';
import type { MessageBound } from '@/utils/message.js';
import type { ValidationResult } from '@/utils/validation.js';
import {
  isPlainObject,
  type ProtocolRecord,
  type ValidationRule,
} from '../helpers.js';
import type { ProtocolMessageLike } from '../types/base.js';

const HEX_64_PATTERN = /^[0-9a-f]{64}$/;
const HEX_32_PATTERN = /^[0-9a-f]{32}$/;
const HEX_128_PATTERN = /^[0-9a-f]{128}$/;

function isValidRangeBound(bound: ProtocolRecord): boolean {
  return (
    isObject(bound) &&
    bound !== null &&
    Number.isSafeInteger(bound.timestamp) &&
    bound.timestamp >= 0 &&
    isString(bound.messageId) &&
    HEX_64_PATTERN.test(bound.messageId)
  );
}

/**
 * Validates a single Negentropy range.
 * @param range - Range object to validate.
 * @param previousBound - Upper bound of the previous range.
 * @param isLast - True for the last range of the message.
 * @param maxIdListSize - Maximum number of ids allowed in the range.
 * @returns The failure reason, or null if the range is valid.
 */
function validateNegentropyRange(
  range: ProtocolRecord,
  previousBound: ProtocolRecord | null,
  isLast: boolean,
  maxIdListSize: number,
): string | null {
  if (!isObject(range) || range === null) return 'range should be an object';

  const { upperBound, mode } = range;

  if (upperBound === null) {
    if (!isLast) return 'only the last range can be open-ended';
  } else {
    if (!isValidRangeBound(upperBound)) return 'invalid range bound';
    if (
      previousBound &&
      !compareMessageBounds(
        previousBound as MessageBound,
        upperBound as MessageBound,
      )
    ) {
      return 'range bounds should be strictly increasing';
    }
  }

  switch (mode) {
    case EVENTS.NegentropyModeOptions.SKIP:
      return null;

    case EVENTS.NegentropyModeOptions.FINGERPRINT:
      return isString(range.fingerprint) &&
        HEX_32_PATTERN.test(range.fingerprint)
        ? null
        : 'invalid range fingerprint';

    case EVENTS.NegentropyModeOptions.ID_LIST:
    case EVENTS.NegentropyModeOptions.ID_LIST_RESPONSE:
      if (!Array.isArray(range.ids)) return 'range ids should be an array';
      if (range.ids.length > maxIdListSize) return 'range id list is too large';
      if (
        !range.ids.every(
          (id: unknown) => isString(id) && HEX_64_PATTERN.test(id),
        )
      )
        return 'invalid message id';
      return null;

    default:
      return 'unknown range mode';
  }
}

/**
 * Validates NegentropySync message payload.
 *
 * Ranges are contiguous: each range starts where the previous one ended (the first one
 * starts at -infinity) and ends at its exclusive `upperBound` (`null` = +infinity, only
 * allowed on the last range). An empty ranges list ends the session.
 *
 * @param message - The NegentropySync message.
 * @param [limits]
 * @param [limits.maxRanges=1024] - Maximum ranges per message.
 * @param [limits.maxIdListSize=4096] - Maximum message ids per range.
 */
export function validateNegentropySyncPayload(
  message: ProtocolMessageLike,
  limits: { maxRanges?: number; maxIdListSize?: number } = {},
): ValidationResult {
  const { maxRanges = 1024, maxIdListSize = 4096 } = limits;
  const payload = message.payload;

  const rules: ValidationRule[] = [
    [
      'payload should be an object',
      () => isObject(payload) && payload !== null,
    ],
    [
      'sessionId should be 24 character hex string',
      () => nonceIsValid(payload.sessionId),
    ],
    ['ranges should be an array', () => Array.isArray(payload.ranges)],
    ['too many ranges', () => payload.ranges.length <= maxRanges],
  ];

  for (const [reason, condition] of rules) {
    if (!condition()) {
      return { isValid: false, reason };
    }
  }

  let previousBound = null;
  for (let index = 0; index < payload.ranges.length; index++) {
    const range = payload.ranges[index];
    const isLast = index === payload.ranges.length - 1;

    const reason = validateNegentropyRange(
      range,
      previousBound,
      isLast,
      maxIdListSize,
    );
    if (reason) {
      return { isValid: false, reason };
    }

    previousBound = range.upperBound;
  }

  return { isValid: true, reason: 'message is valid' };
}

/**
 * Validates NegentropyContentRequest payload.
 *
 * @param message - The NegentropyContentRequest message.
 * @param [limits] - Optional validation limits.
 * @param [limits.maxIds=4096] - Maximum message ids per request.
 */
export function validateNegentropyContentRequestPayload(
  message: ProtocolMessageLike,
  limits: { maxIds?: number } = {},
): ValidationResult {
  const { maxIds = 4096 } = limits;
  const payload = message.payload;

  const rules: ValidationRule[] = [
    ['payload should be an object', () => isPlainObject(payload)],
    [
      'assignmentKey should be 24 character hex string',
      () => nonceIsValid(payload.assignmentKey),
    ],
    ['messageIds should be an array', () => Array.isArray(payload.messageIds)],
    ['messageIds should not be empty', () => payload.messageIds.length > 0],
    ['too many message ids', () => payload.messageIds.length <= maxIds],
    [
      'invalid message id',
      () =>
        payload.messageIds.every(
          (id: unknown) => isString(id) && HEX_64_PATTERN.test(id),
        ),
    ],
  ];

  for (const [reason, condition] of rules) {
    if (!condition()) {
      return { isValid: false, reason };
    }
  }

  return { isValid: true, reason: 'message is valid' };
}

/**
 * Validates NegentropyContentCancel payload.
 *
 * @param message - The NegentropyContentCancel message.
 * @param [limits] - Optional validation limits.
 * @param [limits.maxIds=4096] - Maximum message ids per cancellation.
 */
export function validateNegentropyContentCancelPayload(
  message: ProtocolMessageLike,
  limits: { maxIds?: number } = {},
): ValidationResult {
  const { maxIds = 4096 } = limits;
  const payload = message.payload;
  const isPartial = () => payload.messageIds !== undefined;

  const rules: ValidationRule[] = [
    ['payload should be an object', () => isPlainObject(payload)],
    [
      'assignmentKey should be 24 character hex string',
      () => nonceIsValid(payload.assignmentKey),
    ],
    [
      'messageIds should be an array',
      () => !isPartial() || Array.isArray(payload.messageIds),
    ],
    [
      'messageIds should not be empty',
      () => !isPartial() || payload.messageIds.length > 0,
    ],
    [
      'too many message ids',
      () => !isPartial() || payload.messageIds.length <= maxIds,
    ],
    [
      'invalid message id',
      () =>
        !isPartial() ||
        payload.messageIds.every(
          (id: unknown) => isString(id) && HEX_64_PATTERN.test(id),
        ),
    ],
  ];

  for (const [reason, condition] of rules) {
    if (!condition()) {
      return { isValid: false, reason };
    }
  }

  return { isValid: true, reason: 'message is valid' };
}

/**
 * Validates NegentropyContentDelivery payload (structure only, the author's signature
 * of the content is checked separately, see `verifyDeliveredMessage`).
 *
 * @param message - The NegentropyContentDelivery message.
 */
export function validateNegentropyContentDeliveryPayload(
  message: ProtocolMessageLike,
): ValidationResult {
  const payload = message.payload;
  const content = () => payload.content;

  const rules: ValidationRule[] = [
    ['payload should be an object', () => isPlainObject(payload)],
    [
      'assignmentKey should be 24 character hex string',
      () => nonceIsValid(payload.assignmentKey),
    ],
    ['content should be an object', () => isPlainObject(content())],
    [
      'invalid content type',
      () =>
        isString(content().type) &&
        content().type.length > 0 &&
        content().type.length <= 64,
    ],
    [
      'invalid content publicKey',
      () =>
        isString(content().publicKey) &&
        HEX_64_PATTERN.test(content().publicKey),
    ],
    ['invalid content nonce', () => nonceIsValid(content().nonce)],
    ['invalid content timestamp', () => validateTimestamp(content().timestamp)],
    [
      'invalid content signature',
      () =>
        isString(content().signature) &&
        HEX_128_PATTERN.test(content().signature),
    ],
    [
      'invalid content payload',
      () =>
        isString(content().canonicalPayload) &&
        content().canonicalPayload.length > 0,
    ],
  ];

  for (const [reason, condition] of rules) {
    if (!condition()) {
      return { isValid: false, reason };
    }
  }

  return { isValid: true, reason: 'message is valid' };
}