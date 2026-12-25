import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { ReportReason } from '../report-reason';

export enum ReportTarget {
  USER = 'user',
  MESSAGE = 'message',
  STATUS = 'status',
  COMMENT = 'comment',
  GROUP = 'group',
  REEL = 'reel',
}

export enum ReportDecision {
  /** Nothing wrong with it. */
  DISMISS = 'dismiss',
  /** Delete the content; for a user, their name, picture and text. */
  REMOVE = 'remove',
  /** Delete the content and ban the person who made it. */
  BAN = 'ban',
}

/** Closed reports stay for 180 days, in case somebody asks about them. */
const CLOSED_TTL_SECONDS = 180 * 24 * 60 * 60;

/** One person's report. */
@Schema({ _id: false })
export class ReportEntry {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  reporterId: Types.ObjectId;

  @Prop({ type: String, enum: ReportReason, required: true })
  reason: ReportReason;

  /** The reporter's own words, only with the reason `other`. */
  @Prop({ type: String })
  customReason?: string;

  @Prop({ type: Date, required: true })
  at: Date;
}
const ReportEntrySchema = SchemaFactory.createForClass(ReportEntry);

/**
 * One reported thing, with everybody who reported it. It is open until staff
 * decide. A report after that opens a new one.
 */
@Schema({ timestamps: { createdAt: true, updatedAt: false } })
export class Report {
  @Prop({ type: String, enum: ReportTarget, required: true })
  targetType: ReportTarget;

  @Prop({ type: Types.ObjectId, required: true })
  targetId: Types.ObjectId;

  /** The person who made it. A group has none. */
  @Prop({ type: Types.ObjectId, ref: 'User' })
  authorId?: Types.ObjectId;

  /** What it said when it was reported: the author may delete or change it. */
  @Prop({ type: String })
  text?: string;

  /** The address of a reel's video on this server. Everybody can open it. */
  @Prop({ type: String })
  link?: string;

  /** Our own copy of any other picture or file (report-files.ts). */
  @Prop({ type: String })
  fileName?: string;

  /** The first reports; `reportsCount` counts all of them. */
  @Prop({ type: [ReportEntrySchema], default: [] })
  reports: ReportEntry[];

  @Prop({ type: Number, default: 0 })
  reportsCount: number;

  @Prop({ type: String, enum: ['open', 'closed'], default: 'open' })
  status: 'open' | 'closed';

  @Prop({ type: String, enum: ReportDecision })
  decision?: ReportDecision;

  @Prop({ type: String })
  note?: string;

  @Prop({ type: Date })
  closedAt?: Date;

  createdAt?: Date;
}

export type ReportDocument = HydratedDocument<Report>;
export const ReportSchema = SchemaFactory.createForClass(Report);

// One open report per thing, also when two people report it at the same time.
ReportSchema.index(
  { status: 1, targetType: 1, targetId: 1 },
  { unique: true, partialFilterExpression: { status: 'open' } },
);
// The list for staff.
ReportSchema.index({ status: 1, _id: 1 });
// A closed report holds private text, so it does not stay forever.
ReportSchema.index({ closedAt: 1 }, { expireAfterSeconds: CLOSED_TTL_SECONDS });
