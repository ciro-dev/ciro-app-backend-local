import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sign as cryptoSign } from 'crypto';
import * as http2 from 'http2';
import { DeviceTokensRepository } from './device-tokens.repository';

/** APNs provider tokens may be reused for up to an hour; refresh well before that. */
export const APNS_JWT_MAX_AGE_MS = 50 * 60 * 1000;
/** Without an answer in this time, a push is sent once more on a new connection. */
const REQUEST_TIMEOUT_MS = 4_000;
/**
 * How long Apple may hold a call for an iPhone that it cannot reach. Apple
 * asks for a few seconds at most, so that no phone rings for an old call.
 */
const CALL_EXPIRY_SECONDS = 10;

export type ApnsResult = 'sent' | 'unregistered' | 'disabled' | 'failed';

/**
 * Sends the pushes that must not go through Firebase straight to Apple (Node
 * `http2`, an ES256 provider token signed here, no npm dependency):
 *
 * - calls, which wake a closed iPhone app (PushKit);
 * - background refreshes of the watch app (026, research R9). Visible alerts
 *   are not sent there: watchOS mirrors the iPhone's notification.
 *
 * Each part is off, with a warning at start, when its settings are missing.
 */
@Injectable()
export class ApnsClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ApnsClient.name);
  private session?: http2.ClientHttp2Session;
  private cachedJwt?: { token: string; issuedAt: number };

  constructor(
    private readonly config: ConfigService,
    private readonly deviceTokens: DeviceTokensRepository,
  ) {}

  onModuleInit(): void {
    if (!this.canRingPhones()) {
      this.logger.warn(
        'APNS_* or APPLE_BUNDLE_ID not set — iPhones do not ring while the app is closed',
      );
    }
    if (!this.canReachWatch()) {
      this.logger.warn('APNS_* not set — watch background pushes disabled');
    }
  }

  onModuleDestroy(): void {
    this.session?.close();
    this.session = undefined;
  }

  canRingPhones(): boolean {
    return this.hasKey() && Boolean(this.config.get('APPLE_BUNDLE_ID'));
  }

  canReachWatch(): boolean {
    return this.hasKey() && Boolean(this.config.get('APNS_WATCH_TOPIC'));
  }

  private hasKey(): boolean {
    return Boolean(
      this.config.get('APNS_KEY_ID') &&
      this.config.get('APNS_TEAM_ID') &&
      this.config.get('APNS_PRIVATE_KEY'),
    );
  }

  /** ES256 provider token, cached for at most 50 minutes. */
  providerToken(now = Date.now()): string {
    if (this.cachedJwt && now - this.cachedJwt.issuedAt < APNS_JWT_MAX_AGE_MS) {
      return this.cachedJwt.token;
    }
    // Signed with Node's crypto (JWS ES256 = ECDSA P-256 + SHA-256, raw r||s),
    // so no extra JWT module or dependency is needed for this one token.
    const b64 = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    const input = `${b64({ alg: 'ES256', kid: this.config.get<string>('APNS_KEY_ID') })}.${b64(
      {
        iss: this.config.get<string>('APNS_TEAM_ID'),
        iat: Math.floor(now / 1000),
      },
    )}`;
    const key = (this.config.get<string>('APNS_PRIVATE_KEY') ?? '').replace(
      /\\n/g,
      '\n',
    );
    const signature = cryptoSign('sha256', Buffer.from(input), {
      key,
      dsaEncoding: 'ieee-p1363',
    });
    const token = `${input}.${signature.toString('base64url')}`;
    this.cachedJwt = { token, issuedAt: now };
    return token;
  }

  private authority(): string {
    return this.config.get('APNS_ENV') === 'production'
      ? 'https://api.push.apple.com'
      : 'https://api.sandbox.push.apple.com';
  }

  private connection(): http2.ClientHttp2Session {
    if (this.session && !this.session.closed && !this.session.destroyed)
      return this.session;
    const session = http2.connect(this.authority());
    session.on('error', (err: Error) =>
      this.logger.warn(`APNs connection error: ${err.message}`),
    );
    session.on('close', () => {
      if (this.session === session) this.session = undefined;
    });
    this.session = session;
    return session;
  }

  private dropConnection(): void {
    this.session?.destroy();
    this.session = undefined;
  }

  /** Makes the watch app refresh its data. Shows nothing. Never throws. */
  async sendBackground(
    deviceToken: string,
    payload: Record<string, unknown>,
  ): Promise<ApnsResult> {
    if (!this.canReachWatch()) return 'disabled';
    return this.send(deviceToken, payload, {
      'apns-topic': this.config.get<string>('APNS_WATCH_TOPIC'),
      'apns-push-type': 'background',
      'apns-priority': '5',
    });
  }

  /**
   * Starts the iPhone app, also when it is closed, to show an incoming call.
   * [deviceToken] is the phone's PushKit token. Never throws.
   *
   * Only for a call that starts now. iOS closes the app, and in the end stops
   * these pushes, when one arrives and the app shows no new call.
   */
  async sendCall(
    deviceToken: string,
    payload: Record<string, unknown>,
  ): Promise<ApnsResult> {
    if (!this.canRingPhones()) return 'disabled';
    const expiresAt = Math.floor(Date.now() / 1000) + CALL_EXPIRY_SECONDS;
    return this.send(deviceToken, payload, {
      'apns-topic': `${this.config.get<string>('APPLE_BUNDLE_ID')}.voip`,
      'apns-push-type': 'voip',
      'apns-priority': '10',
      'apns-expiration': String(expiresAt),
    });
  }

  /** `410` or `400 BadDeviceToken` deletes the token row. */
  private async send(
    deviceToken: string,
    payload: Record<string, unknown>,
    headers: http2.OutgoingHttpHeaders,
  ): Promise<ApnsResult> {
    let answer: { status: number; body: string };
    try {
      answer = await this.request(deviceToken, payload, headers).catch(() => {
        // The connection may have died while nobody used it.
        this.dropConnection();
        return this.request(deviceToken, payload, headers);
      });
    } catch (err) {
      this.logger.warn(`APNs request failed: ${(err as Error).message}`);
      this.dropConnection();
      return 'failed';
    }
    const { status, body } = answer;
    if (status === 200) return 'sent';
    let reason = '';
    try {
      reason = (JSON.parse(body) as { reason?: string }).reason ?? '';
    } catch {
      /* ignore */
    }
    if (status === 410 || (status === 400 && reason === 'BadDeviceToken')) {
      await this.deviceTokens.deleteToken(deviceToken);
      return 'unregistered';
    }
    this.logger.warn(`APNs answered ${status} ${reason}`);
    return 'failed';
  }

  private request(
    deviceToken: string,
    payload: Record<string, unknown>,
    headers: http2.OutgoingHttpHeaders,
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = this.connection().request({
        ':method': 'POST',
        // The app chose the token, so it must not become another path.
        ':path': `/3/device/${encodeURIComponent(deviceToken)}`,
        authorization: `bearer ${this.providerToken()}`,
        'content-type': 'application/json',
        ...headers,
      });
      let status = 0;
      let body = '';
      req.setEncoding('utf8');
      req.setTimeout(REQUEST_TIMEOUT_MS, () =>
        req.close(http2.constants.NGHTTP2_CANCEL),
      );
      req.on('response', (answer) => {
        status = Number(answer[':status']);
      });
      req.on('data', (chunk: string) => (body += chunk));
      req.on('end', () => {
        if (status) resolve({ status, body });
      });
      req.on('error', reject);
      // After a timeout there is a `close`, but no `error`.
      req.on('close', () => reject(new Error('no answer')));
      req.end(JSON.stringify(payload));
    });
  }
}
