import * as EVENTS from '@/constants/events.js';
import type { ProtocolMessage } from '@/protocols/base.js';
import type { SpaceWithWhitelists } from '@/utils/space.js';
import type { ValidationResult } from '@/utils/validation.js';
import { validateNegentropyContentDeliveryPayload } from '@/utils/protocol';
import type { ProtocolContext } from '@/protocols/shared/context.js';
import { NegentropyContentBaseHandler } from '@/protocols/message/negentropyContent.js';

/**
 * Requester side: messages delivered for one of our assignments.
 */
export class NegentropyContentDeliveryHandler extends NegentropyContentBaseHandler {
  protected override validatePayload(
    message: ProtocolMessage<any>,
  ): ValidationResult {
    return validateNegentropyContentDeliveryPayload(message);
  }

  protected override async process(
    ctx: ProtocolContext,
    spaceId: number,
    space: SpaceWithWhitelists,
  ): Promise<void> {
    const { messageId, status } = await this.syncManager!.acceptContentDelivery(
      ctx.message,
      spaceId,
      space,
    );

    this.emitProtocol(EVENTS.NegentropyContentDelivery, ctx, {
      messageId,
      status,
    });
  }
}
