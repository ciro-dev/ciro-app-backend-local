import { Injectable } from '@nestjs/common';
import type { ClientSession, Types } from 'mongoose';
import type { PaymentDocument } from './schemas/payment.schema';

/**
 * What a service that sells something gives the payments module. The
 * service registers it with `PaymentHandlerRegistry` in `onModuleInit`.
 */
export interface PaymentHandler {
  /** Such as 'wallet_top_up'. Also names the PAYMENT_PROVIDER_* setting. */
  readonly purpose: string;
  /** Shown on the provider's payment page, such as 'Ciro wallet top-up'. */
  readonly description: string;
  /** The provider to use when no PAYMENT_PROVIDER_* setting names one. */
  readonly defaultProvider?: string;
  /** Throws to refuse before any money moves, such as for a frozen wallet. */
  canStart(userId: string, referenceId?: string): Promise<void>;
  /**
   * Runs in the same transaction that marks the payment completed. Throw a
   * `PaymentHandlerRefusal` when retrying cannot help.
   *
   * `fundsAccountId` is the ledger account the money arrived in: the
   * provider's, such as gateway_clearing for EdfaPay. Post from it, to the
   * user's wallet or to the service's own account, such as
   * translation_revenue for minutes.
   */
  onPaid(
    payment: PaymentDocument,
    session: ClientSession,
    fundsAccountId: Types.ObjectId,
  ): Promise<void>;
  /**
   * Takes back a refund that was made by hand, in the transaction that
   * records it. `refundKey` is unique per refund. Post the refund back to
   * `fundsAccountId`, the account `onPaid` posted from. Without this
   * method, a completed payment of this purpose cannot record a refund.
   */
  onRefunded?(
    payment: PaymentDocument,
    amountHalalas: number,
    refundKey: string,
    session: ClientSession,
    fundsAccountId: Types.ObjectId,
  ): Promise<void>;
}

/**
 * Thrown by `onPaid` when crediting cannot succeed however often it is
 * retried, such as for a frozen wallet. The payment goes to review at once.
 */
export class PaymentHandlerRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PaymentHandlerRefusal';
  }
}

// The purpose becomes part of an environment variable name.
const PURPOSE_PATTERN = /^[a-z][a-z0-9_]*$/;

/** One handler per purpose. */
@Injectable()
export class PaymentHandlerRegistry {
  private readonly handlers = new Map<string, PaymentHandler>();

  register(handler: PaymentHandler): void {
    if (!PURPOSE_PATTERN.test(handler.purpose)) {
      throw new Error(
        `Invalid payment purpose "${handler.purpose}": use lowercase letters, digits and underscores`,
      );
    }
    if (this.handlers.has(handler.purpose)) {
      throw new Error(
        `A payment handler is already registered for "${handler.purpose}"`,
      );
    }
    this.handlers.set(handler.purpose, handler);
  }

  get(purpose: string): PaymentHandler | undefined {
    return this.handlers.get(purpose);
  }

  purposes(): string[] {
    return [...this.handlers.keys()];
  }
}
