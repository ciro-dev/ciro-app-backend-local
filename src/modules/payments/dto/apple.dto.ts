import {
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/** POST /payments/apple/transactions (contract, "Buying minutes"). */
export class AppleTransactionDto {
  /** StoreKit 2's signed transaction: a JWS, not the old app receipt. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(32_768)
  signedTransaction: string;

  /** The payment `POST /translation/purchases` started, when the app has it. */
  @IsOptional()
  @IsUUID()
  paymentId?: string;
}

/** What Apple posts to POST /payments/webhook/apple. */
export class AppleNotificationDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(65_536)
  signedPayload: string;
}
