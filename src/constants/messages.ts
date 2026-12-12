// Predefined rejection messages
export const MESSAGE_RATE_LIMIT_EXCEEDED =
  'node is throttled due to excessive message reception';

export const MESSAGE_IS_DUPLICATED =
  'the message has already been processed and is considered duplicated';

export const INTERNAL_ERROR_MESSAGE = 'internal error';
export const EXCEED_SIZE_MESSAGE = 'message exceeds the size limit';
export const BAD_JSON_MESSAGE = 'failed to parse json';
export const BAD_SIGNATURE_MESSAGE = 'message has invalid signature';
export const BAD_SPACE_SIGNATURE = 'message has invalid space signature';
export const BAD_PROFILE_SIGNATURE = 'message has invalid profile signature';

export const NO_TYPE_MESSAGE =
  'message has no type property (essential for event routing)';

export const NO_HANDLER_MESSAGE = 'found no handler for the message type';
export const NO_RELAY_MESSAGE = 'relay is not allowed for the message type';
export const NOT_SUBSCRIBED_MESSAGE = 'peer is not subscribed for the space';
export const SPACE_NOT_FOUND_MESSAGE = 'space is not found';

export const READ_PERMISSION_NOT_ALLOWED_MESSAGE =
  'peer is not allowed to read this space';

export const BROADCAST_PERMISSION_NOT_ALLOWED_MESSAGE =
  'peer is not allowed to broadcast in this space';

export const INVALID_FILE_EVENT_ACTION_MESSAGE =
  'the file event action is invalid';

export const SPACE_FILE_NOT_FOUND = 'space file path does not exists';

export const SLICE_NOT_AVAILABLE_MESSAGE =
  'the request slice range is not available';

export const FILE_NOT_ACCESSIBLE_MESSAGE =
  'the requested file is not accessible locally';

export const FILE_INDEXING_IN_PROGRESS_MESSAGE =
  'the requested file is being indexed locally';
  
export const NEGENTROPY_SYNC_FAILED_MESSAGE = 'message reconciliation failed';
export const NEGENTROPY_SESSION_CONFLICT_MESSAGE =
  'a reconciliation session for this space is already initiated';
