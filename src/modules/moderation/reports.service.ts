import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type Redis from 'ioredis';
import { Model, Types } from 'mongoose';
import { OpsAlertService } from '../../common/ops-alert/ops-alert.service';
import { countInWindow } from '../../common/utils/count-in-window.util';
import { keepReportFile, removeReportFile } from './report-files';
import { ReportReason } from './report-reason';
import {
  Report,
  ReportDecision,
  ReportDocument,
  ReportTarget,
} from './schemas/report.schema';

/** So that one person cannot bury the real reports under false ones. */
export const REPORTS_PER_DAY = 50;
const DAY_SECONDS = 24 * 60 * 60;

/** How many single reports staff can read for one thing. */
const MAX_ENTRIES = 100;

/** What is reported, as the server knows it. */
export interface ReportedThing {
  type: ReportTarget;
  id: string;
  /** The person who made it. A group has none. */
  authorId?: string;
  text?: string;
  /** The video of a reel. It is too large to copy. */
  link?: string;
  /** Its picture or file on our disk. Staff get a copy. */
  filePath?: string | null;
}

/** Stores reports for staff. ModerationService finds the things and decides. */
@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name);

  constructor(
    @InjectModel(Report.name) private readonly model: Model<ReportDocument>,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
    private readonly alerts: OpsAlertService,
  ) {}

  /**
   * Adds a report to the open one about [thing], or opens one and tells staff.
   * Reporting the same thing again changes nothing. 429 above the daily limit.
   */
  async add(
    reporterId: string,
    thing: ReportedThing,
    reason: ReportReason,
    customReason?: string,
  ): Promise<{ alreadyReported: boolean }> {
    const target = {
      status: 'open' as const,
      targetType: thing.type,
      targetId: new Types.ObjectId(thing.id),
    };
    const reporter = new Types.ObjectId(reporterId);
    const already = await this.model
      .exists({ ...target, 'reports.reporterId': reporter })
      .exec();
    if (already) return { alreadyReported: true };

    const today = await countInWindow(
      this.redis,
      `reports:${reporterId}`,
      DAY_SECONDS,
    );
    if (today > REPORTS_PER_DAY) {
      throw new HttpException(
        'Daily report limit reached',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const { upsertedId } = await this.model
      .updateOne(
        target,
        {
          $setOnInsert: {
            ...(thing.authorId
              ? { authorId: new Types.ObjectId(thing.authorId) }
              : {}),
            ...(thing.text ? { text: thing.text } : {}),
            ...(thing.link ? { link: thing.link } : {}),
          },
          $push: {
            reports: {
              $each: [
                {
                  reporterId: reporter,
                  reason,
                  ...(reason === ReportReason.OTHER ? { customReason } : {}),
                  at: new Date(),
                },
              ],
              $slice: MAX_ENTRIES,
            },
          },
          $inc: { reportsCount: 1 },
        },
        { upsert: true },
      )
      .exec();
    if (upsertedId) await this.opened(upsertedId.toString(), thing, reason);
    return { alreadyReported: false };
  }

  private async opened(
    id: string,
    thing: ReportedThing,
    reason: ReportReason,
  ): Promise<void> {
    if (thing.filePath) {
      try {
        const fileName = await keepReportFile(id, thing.filePath);
        await this.model.updateOne({ _id: id }, { $set: { fileName } }).exec();
      } catch (error) {
        this.logger.error(
          `Report ${id}: could not copy the file: ${(error as Error).message}`,
        );
      }
    }
    // Not awaited: the reporter must not wait for the webhook.
    void this.alerts.alert(
      'CONTENT_REPORTED',
      `Somebody reported a ${thing.type}. Decide within 24 hours: GET /admin/reports`,
      { reportId: id, reason },
    );
  }

  /** Open reports oldest first, closed ones newest first. */
  async list(params: {
    status: 'open' | 'closed';
    cursor?: string;
    limit: number;
  }): Promise<{ items: ReportDocument[]; nextCursor: string | null }> {
    const oldestFirst = params.status === 'open';
    const items = await this.model
      .find({
        status: params.status,
        ...(params.cursor
          ? {
              _id: {
                [oldestFirst ? '$gt' : '$lt']: new Types.ObjectId(
                  params.cursor,
                ),
              },
            }
          : {}),
      })
      .sort({ _id: oldestFirst ? 1 : -1 })
      .limit(params.limit + 1)
      .exec();
    const page = items.slice(0, params.limit);
    return {
      items: page,
      nextCursor:
        items.length > page.length
          ? page[page.length - 1]._id.toString()
          : null,
    };
  }

  findById(id: string): Promise<ReportDocument | null> {
    return this.model.findById(id).exec();
  }

  async close(
    report: ReportDocument,
    decision: ReportDecision,
    note?: string,
  ): Promise<void> {
    if (report.fileName) await removeReportFile(report.fileName);
    await this.model
      .updateOne(
        { _id: report._id },
        {
          $set: {
            status: 'closed',
            decision,
            closedAt: new Date(),
            ...(note ? { note } : {}),
          },
          $unset: { fileName: 1 },
        },
      )
      .exec();
  }
}
