import * as EVENTS from '@/constants/events.js';
import type { ProtocolMessage } from '@/protocols/base.js';
import type { ValidationResult } from '@/utils/validation.js';
import { validateNegentropyContentCancelPayload } from '@/utils/protocol';
import type { ProtocolContext } from '@/protocols/shared/context.js';
import { NegentropyContentBaseHandler } from '@/protocols/message/negentropyContent.js';

/**
 * Both sides: cancellation of an assignment (requester gave it up, or provider cannot deliver).
 */
export class NegentropyContentCancelHandler extends NegentropyContentBaseHandler {
  protected override validatePayload(
    message: ProtocolMessage<any>,
  ): ValidationResult {
    return validateNegentropyContentCancelPayload(message, this.limits);
  }

  protected override async process(ctx: ProtocolContext): Promise<void> {
    const { role, messageIds } = this.syncManager!.handleContentCancel(
      ctx.message,
    );

    this.emitProtocol(EVENTS.NegentropyContentCancel, ctx, {
      role,
      messageIds,
    });
  }
}
