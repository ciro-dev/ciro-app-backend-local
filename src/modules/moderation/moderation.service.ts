import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import { AuthService } from '../auth/auth.service';
import { ChatGateway } from '../chat/chat.gateway';
import { chatFilePath } from '../chat/chat-media';
import { ChatRoomsRepository } from '../chat/chat-rooms.repository';
import { ChatService } from '../chat/chat.service';
import { ChatRoomType } from '../chat/schemas/chat-room.schema';
import { ReelsDbRepository } from '../reels/reels-db.repository';
import { statusFilePath } from '../status/status-media';
import { StatusRepository } from '../status/status.repository';
import { StatusService } from '../status/status.service';
import { avatarFilePath, removeAvatarFile } from '../users/avatar-storage';
import { UsersRepository } from '../users/users.repository';
import { DEFAULT_USER_NAME } from '../users/users.service';
import { CreateReportDto } from './dto/report.dto';
import { ReportedThing, ReportsService } from './reports.service';
import {
  ReportDecision,
  ReportDocument,
  ReportTarget,
} from './schemas/report.schema';

/**
 * Reports from users, and what staff do about them. Apple (guideline 1.2) and
 * Google (user content policy) ask for a way to report content and people, and
 * for an answer within 24 hours. docs/moderation.md is the guide for staff.
 */
@Injectable()
export class ModerationService {
  private readonly logger = new Logger(ModerationService.name);

  constructor(
    private readonly reports: ReportsService,
    private readonly auth: AuthService,
    private readonly users: UsersRepository,
    private readonly chat: ChatService,
    private readonly rooms: ChatRoomsRepository,
    private readonly gateway: ChatGateway,
    private readonly statuses: StatusService,
    private readonly statusRepository: StatusRepository,
    private readonly reels: ReelsDbRepository,
  ) {}

  /** `POST /reports`. 404 for anything the reporter cannot see. */
  async report(
    reporterId: string,
    dto: CreateReportDto,
  ): Promise<{ reported: true; alreadyReported: boolean }> {
    const thing = await this.find(reporterId, dto.targetType, dto.targetId);
    if (!thing) throw new NotFoundException('Nothing to report here');
    if (thing.authorId === reporterId) {
      throw new BadRequestException('You cannot report yourself');
    }
    const result = await this.reports.add(
      reporterId,
      thing,
      dto.reason,
      dto.customReason,
    );
    return { reported: true, ...result };
  }

  private async find(
    reporterId: string,
    type: ReportTarget,
    id: string,
  ): Promise<ReportedThing | null> {
    if (type === ReportTarget.MESSAGE) {
      const message = await this.chat.getMessageByClientId(id);
      if (
        !message ||
        message.isDeleted ||
        !(await this.rooms.isRoomMember(
          reporterId,
          message.chatRoomId.toString(),
        ))
      ) {
        return null;
      }
      return {
        type,
        id: message._id.toString(),
        authorId: message.senderId.toString(),
        text: message.content,
        filePath: chatFilePath(message.fileUrl),
      };
    }

    if (!Types.ObjectId.isValid(id)) return null;
    switch (type) {
      case ReportTarget.USER: {
        const user = await this.users.findById(id);
        return (
          user && {
            type,
            id,
            authorId: id,
            text: [user.name, user.ciroId, user.bio].filter(Boolean).join('\n'),
            filePath: avatarFilePath(user.avatarUrl),
          }
        );
      }
      case ReportTarget.GROUP: {
        const room = await this.rooms.findById(id);
        if (
          room?.type !== ChatRoomType.GROUP ||
          !(await this.rooms.isRoomMember(reporterId, id))
        ) {
          return null;
        }
        return {
          type,
          id,
          text: room.name,
          filePath: chatFilePath(room.avatarUrl),
        };
      }
      case ReportTarget.STATUS: {
        // Throws 404 when the reporter may not see it.
        const status = await this.statuses.getStatusForMediaAccess(
          id,
          reporterId,
        );
        return {
          type,
          id,
          authorId: status.authorId.toString(),
          text: status.textContent ?? status.caption,
          filePath: statusFilePath(status.mediaUrl),
        };
      }
      case ReportTarget.COMMENT: {
        const comment = await this.reels.findComment(id);
        return comment && { type, id, ...comment };
      }
      default:
        return null;
    }
  }

  async list(params: {
    status: 'open' | 'closed';
    cursor?: string;
    limit: number;
  }) {
    const { items, nextCursor } = await this.reports.list(params);
    const authors = new Map(
      (
        await this.users.findForStaff(
          items.flatMap((report) => report.authorId ?? []),
        )
      ).map((user) => [
        user._id.toString(),
        {
          id: user._id.toString(),
          name: user.name,
          ciroId: user.ciroId,
          banned: !!user.bannedAt,
        },
      ]),
    );
    return {
      items: items.map((report) => ({
        id: report._id.toString(),
        targetType: report.targetType,
        targetId: report.targetId.toString(),
        author: authors.get(String(report.authorId)) ?? null,
        text: report.text ?? null,
        link: report.link ?? null,
        file: report.fileName
          ? `/admin/reports/${report._id.toString()}/file`
          : null,
        reportsCount: report.reportsCount,
        reports: report.reports.map((entry) => ({
          reporterId: entry.reporterId.toString(),
          reason: entry.reason,
          customReason: entry.customReason ?? null,
          at: entry.at.toISOString(),
        })),
        openedAt: report.createdAt?.toISOString(),
        decision: report.decision ?? null,
        note: report.note ?? null,
        closedAt: report.closedAt?.toISOString() ?? null,
      })),
      nextCursor,
    };
  }

  /** The name of the copied file of a report. 404 when it has none. */
  async fileNameOf(reportId: string): Promise<string> {
    const report = await this.reports.findById(reportId);
    if (!report?.fileName) throw new NotFoundException('No file');
    return report.fileName;
  }

  /** Carries out the decision first, so that a failure leaves the report open. */
  async decide(
    reportId: string,
    decision: ReportDecision,
    note?: string,
  ): Promise<void> {
    const report = await this.reports.findById(reportId);
    if (!report) throw new NotFoundException('Report not found');
    if (report.status !== 'open') {
      throw new ConflictException('This report is already closed');
    }

    if (decision === ReportDecision.DISMISS) {
      if (report.targetType === ReportTarget.REEL) {
        // Many reports hide a reel. Shows it again; one that is not hidden
        // stays as it is.
        await this.reels.adminModerateReel(
          report.targetId.toString(),
          'restore',
        );
      }
    } else {
      if (decision === ReportDecision.BAN && !report.authorId) {
        throw new BadRequestException(
          'A group has no single author. Ban its members with PUT /admin/users/:id/ban',
        );
      }
      await this.remove(report);
      if (decision === ReportDecision.BAN) {
        await this.ban(
          report.authorId!.toString(),
          note ?? `Report ${reportId}`,
        );
      }
    }
    await this.reports.close(report, decision, note);
    this.logger.log(`Report ${reportId}: ${decision}`);
  }

  /** Deletes the reported content. One that is already gone is fine. */
  private async remove(report: ReportDocument): Promise<void> {
    const id = report.targetId.toString();
    switch (report.targetType) {
      case ReportTarget.USER:
        await removeAvatarFile(
          await this.users.clearProfile(id, DEFAULT_USER_NAME),
        );
        break;
      case ReportTarget.MESSAGE: {
        const message = await this.chat.removeMessage(id);
        if (message) {
          this.gateway.emitMessageDeleted(
            message.chatRoomId,
            message.clientMessageId,
          );
        }
        break;
      }
      case ReportTarget.STATUS:
        await this.statusRepository.deleteById(id);
        break;
      case ReportTarget.COMMENT:
        await this.reels.deleteComment(id);
        break;
      case ReportTarget.REEL:
        // As if the creator deleted it: the video file is public.
        await this.reels.deleteReel(id, String(report.authorId));
        break;
      case ReportTarget.GROUP:
        for (const member of await this.chat.deleteGroup(id)) {
          await this.gateway.removeFromRoom(member, id);
        }
    }
  }

  /**
   * Keeps a person out: ends their logins and sockets, refuses new ones, and
   * hides them from everybody (users/blocks.ts). Safe to repeat.
   */
  async ban(userId: string, reason: string): Promise<void> {
    if (!(await this.users.setBan(userId, reason))) {
      throw new NotFoundException('User not found');
    }
    await this.auth.endAllAccess(userId, 'banned');
    this.logger.warn(`Banned user ${userId}`);
  }

  async unban(userId: string): Promise<void> {
    if (!(await this.users.setBan(userId, null))) {
      throw new NotFoundException('User not found');
    }
    this.logger.log(`Ended the ban of user ${userId}`);
  }
}
