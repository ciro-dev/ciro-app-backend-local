import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export type LedgerAccountKind = 'user_wallet' | 'child_balance' | 'system';

/**
 * The ledger's own accounts. Each has one job, so the ledger alone shows
 * what each service took in (Payment task 4):
 * - gateway_clearing: money EdfaPay reports as paid. Top-ups and sales are
 *   posted from it, and refunds go back to it, so its balance is minus the
 *   net money that arrived.
 * - fuel_settlement: what owners paid for fuel.
 * - translation_revenue: translation minutes sold, posted from the
 *   payment's provider account.
 * - apple_clearing: what Apple's in-app purchases sold, at the package
 *   price. Apple pays out later and keeps its commission, so it is checked
 *   against Apple's monthly report by hand. Sandbox purchases use
 *   simulation_funding instead.
 * - card_settlement: the kids' card spending only.
 * - simulation_funding: test money, from the dev routes and the mock
 *   payment provider. Never mixed with real money.
 * - fuel_migration: from the move of the old fuel wallet to this ledger.
 * - wallet_refund_holding: balances users asked to have refunded, until the
 *   refund is made or cancelled. Its balance is what is still owed to them.
 * - bank_payouts: balances paid back by bank transfer instead of to a card.
 */
export type SystemAccountCode =
  | 'card_settlement'
  | 'simulation_funding'
  | 'fuel_migration'
  | 'gateway_clearing'
  | 'fuel_settlement'
  | 'translation_revenue'
  | 'apple_clearing'
  | 'wallet_refund_holding'
  | 'bank_payouts';

/** Every one is created at startup, if missing (WalletService). */
export const SYSTEM_ACCOUNT_CODES: SystemAccountCode[] = [
  'card_settlement',
  'simulation_funding',
  'fuel_migration',
  'gateway_clearing',
  'fuel_settlement',
  'translation_revenue',
  'apple_clearing',
  'wallet_refund_holding',
  'bank_payouts',
];

/**
 * 026 data-model §1.1. `balanceHalalas` is a cache of Σcredits − Σdebits over
 * `ledger_entries`; it only ever changes inside the same transaction that
 * inserts the entry (research R2), and is checked nightly (R15).
 */
@Schema({ collection: 'ledger_accounts', timestamps: true })
export class LedgerAccount {
  @Prop({
    type: String,
    required: true,
    enum: ['user_wallet', 'child_balance', 'system'],
  })
  kind: LedgerAccountKind;

  @Prop({
    type: Types.ObjectId,
    ref: 'User',
    required(this: LedgerAccount) {
      return this.kind !== 'system';
    },
  })
  ownerUserId?: Types.ObjectId;

  @Prop({
    type: String,
    enum: SYSTEM_ACCOUNT_CODES,
    required(this: LedgerAccount) {
      return this.kind === 'system';
    },
  })
  systemCode?: SystemAccountCode;

  @Prop({ type: String, default: 'SAR', enum: ['SAR'] })
  currency: 'SAR';

  @Prop({
    type: Number,
    default: 0,
    validate: {
      validator: (v: number) => Number.isSafeInteger(v),
      message: 'balanceHalalas must be a safe integer',
    },
  })
  balanceHalalas: number;

  @Prop({ type: Boolean, default: false })
  allowNegative: boolean;

  @Prop({ type: Boolean, default: false })
  frozen: boolean;

  createdAt?: Date;
  updatedAt?: Date;
}

export type LedgerAccountDocument = HydratedDocument<LedgerAccount>;
export const LedgerAccountSchema = SchemaFactory.createForClass(LedgerAccount);

LedgerAccountSchema.index(
  { kind: 1, ownerUserId: 1 },
  { unique: true, partialFilterExpression: { ownerUserId: { $exists: true } } },
);
LedgerAccountSchema.index(
  { systemCode: 1 },
  { unique: true, partialFilterExpression: { systemCode: { $exists: true } } },
);
