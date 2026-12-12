import * as EVENTS from '@/constants/events.js';
import type { ProtocolMessage } from '@/protocols/base.js';
import type { ValidationResult } from '@/utils/validation.js';
import { validateNegentropyContentRequestPayload } from '@/utils/protocol';
import type { ProtocolContext } from '@/protocols/shared/context.js';
import { NegentropyContentBaseHandler } from '@/protocols/message/negentropyContent.js';

/**
 * Provider side: a peer requests the contents of messages it is missing.
 * The delivery runs in the background; it is not awaited.
 */
export class NegentropyContentRequestHandler extends NegentropyContentBaseHandler {
  protected override validatePayload(
    message: ProtocolMessage<any>,
  ): ValidationResult {
    return validateNegentropyContentRequestPayload(message, this.limits);
  }

  protected override async process(
    ctx: ProtocolContext,
    spaceId: number,
  ): Promise<void> {
    this.emitProtocol(EVENTS.NegentropyContentRequest, ctx);
    this.syncManager!.serveContentRequest(ctx.socket, ctx.message, spaceId);
  }
}
