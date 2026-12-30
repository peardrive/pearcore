import * as EVENTS from '@/constants/events.js';
import {
  isDefined,
  isNumber,
  isObject,
  isString,
  validateFilePath,
  validateHexString,
  validateTimestamp,
} from '@/utils/general.js';
import { validateSpaceFilePath } from '@/utils/files';
import { validateMerkleTree } from '@/utils/merkletree.js';
import type { ValidationResult } from '@/types/common.js';
import type { ProtocolRecord, ValidationRule } from '@/utils/general.js';
import type { ProtocolMessageLike } from '../types/base.js';

// List of file event actions as an array
const fileEventActions = Object.values(EVENTS.SpaceFileEventOptions);

// validates individual events from spaceFileEvent message
const validateEvent = (event: ProtocolRecord): boolean => {
  if (!fileEventActions.includes(event.action)) return false;
  if (!Array.isArray(event.files)) return false;

  for (const file of event.files) {
    const [filepath, publicKey, timestamp, rootHash, signature] = file;

    if (!isString(filepath) || !validateFilePath(filepath)) return false;
    if (!isString(publicKey) || publicKey.length !== 64) return false;
    if (!validateTimestamp(timestamp)) return false;
    if (!validateHexString(rootHash)) return false;
    if (
      !isString(signature) ||
      signature.length !== 128 ||
      !validateHexString(signature)
    ) {
      return false;
    }
  }

  return true;
};

/**
 * Validates SpaceFileEvent payload.
 * @param message - The SpaceFileEvent message
 * @returns Validation result with `isValid` and a failure `reason` when invalid.
 */
export function validateSpaceFileEventPayload(
  message: ProtocolMessageLike,
): ValidationResult {
  // refering to message payload as "events"
  const { payload: events } = message;

  const rules: ValidationRule[] = [
    ['payload should be an array', () => Array.isArray(events)],
    ['payload should contain only objects', () => events.every(isObject)],
    ['event actions should be valid', () => events.every(validateEvent)],
  ];

  for (const [reason, condition] of rules) {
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

/**
 * Validates SpaceFileTreeRequest payload.
 * @param message - The SpaceFileTreeRequest message
 * @returns Validation result with `isValid` and a failure `reason` when invalid.
 */
export function validateSpaceFileTreeRequestPayload(
  message: ProtocolMessageLike,
): ValidationResult {
  const { spaceFilePath, rootHash } = message.payload;

  const rules: ValidationRule[] = [
    ['rootHash is required', () => isDefined(rootHash)],
    ['spaceFilePath is required', () => isDefined(spaceFilePath)],
    [
      'rootHash should be hex string',
      () => isString(rootHash) && validateHexString(rootHash),
    ],
    ['spaceFilePath should be string', () => isString(spaceFilePath)],
  ];

  for (const [reason, condition] of rules) {
    if (!condition()) {
      return { isValid: false, reason };
    }
  }

  const pathStatus = validateSpaceFilePath(spaceFilePath);
  if (!pathStatus.isValid) return pathStatus;

  return { isValid: true, reason: 'request is valid' };
}

/**
 * Validates createSpaceFileTreeResponseMessage payload.
 * @param message - The SpaceFileTreeResponse message
 * @returns Validation result with `isValid` and a failure `reason` when invalid.
 */
export function validateSpaceFileTreeResponsePayload(
  message: ProtocolMessageLike,
): ValidationResult {
  const { tree, lastRequestableLeaf, replyNonce } = message.payload;

  const rules: ValidationRule[] = [
    ['tree is required', () => isDefined(tree)],
    ['lastRequestableLeaf is required', () => isDefined(lastRequestableLeaf)],
    [
      'lastRequestableLeaf should be a number',
      () => isNumber(lastRequestableLeaf),
    ],
    ['replyNonce is required', () => isDefined(replyNonce)],
    [
      'replNonce should 24 characters string',
      () => isString(replyNonce) && replyNonce.length === 24,
    ],
    [
      'replyNonce should be valid hex string',
      () => validateHexString(replyNonce),
    ],
  ];

  for (const [reason, condition] of rules) {
    if (!condition()) {
      return { isValid: false, reason };
    }
  }

  const treeStatus = validateMerkleTree(tree);
  if (!treeStatus.isValid) return treeStatus;

  return { isValid: true, reason: 'response is valid' };
}

/**
 * Validates createSpaceFileContentRequestMessage payload.
 * @param message - The SpaceFileContentRequest message
 * @returns Validation result with `isValid` and a failure `reason` when invalid.
 */
export function validateSpaceFileContentRequestPayload(
  message: ProtocolMessageLike,
): ValidationResult {
  const { spaceFilePath, slice, key, rootHash } = message.payload;

  const rules: ValidationRule[] = [
    ['spaceFilePath should be a string', () => isString(spaceFilePath)],
    ['slice should be an array', () => Array.isArray(slice)],
    ['start should be an integer', () => Number.isInteger(slice[0])],
    ['stop should be an integer', () => Number.isInteger(slice[1])],
    ['key should be a string', () => isString(key)],
    [
      'rootHash should be hex string',
      () =>
        !isDefined(rootHash) ||
        (isString(rootHash) && validateHexString(rootHash)),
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
 * Validates SpaceFileContentCancel request.
 * @param message - The SpaceFileContentCancel message.
 * @param message.key - the generated download task key.
 * @returns Validation result with `isValid` and a failure `reason` when invalid.
 */
export function validateSpaceFileContentCancelPayload(
  message: ProtocolMessageLike,
): ValidationResult {
  const key = message.payload.key;

  if (!isString(key) || !validateHexString(key)) {
    return { isValid: false, reason: 'key should be string' };
  }

  return { isValid: true, reason: 'mesage is valid' };
}