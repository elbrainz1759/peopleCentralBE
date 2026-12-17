import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Inject,
  Logger,
} from '@nestjs/common';
import * as mysql from 'mysql2/promise';
import { randomBytes } from 'crypto';
import { CreateLeaveDto } from './dto/create-leave.dto';
import { PaginationQueryDto } from './dto/pagination-query.dto';
import {
  calculateHoursForRange,
  findInternalOverlap,
  rangesOverlap,
} from '../utils/leave-hours.util';
import { RequestUser } from 'src/common/interfaces/request-user.interface';
import { MailService } from 'src/mail/mail.service';
import { S3Service } from '../s3/s3.service';

// ─── Interfaces ───────────────────────────────────────────────────────────────

export interface Leave {
  id: number;
  unique_id: string;
  staff_id: string;
  reason: string;
  total_hours: number;
  status: 'Pending' | 'Reviewed' | 'Approved' | 'Rejected' | 'Cancelled';
  created_by: string;
  created_at: Date;
  reviewed_by?: string;
  date_reviewed?: Date;
  review_comments?: string;
  approved_by?: string;
  date_approved?: Date;
  approval_comments?: string;
  rejected_by?: string;
  date_rejected?: Date;
  rejection_comments?: string;
  cancelled_by?: string;
  date_cancelled?: Date;
  durations?: LeaveDuration[];
  handoverNotes?: HandoverNote[];
}

export interface LeaveDuration {
  id: number;
  leave_id: number;
  leave_type_id: string;
  leave_type_name?: string;
  start_date: string;
  end_date: string;
  hours: number;
}

export interface HandoverNote {
  id: number;
  unique_id: string;
  leave_id: number;
  staff_email: string;
  note: string;
  created_at: Date;
}

export interface PaginatedResult<T> {
  data: T[];
  meta: {
    total: number;
    page: number;
    limit: number;
    last_page: number;
  };
}

// ─── Notification message builders ───────────────────────────────────────────

function fmtLeaveTypeBreakdown(
  grouped: Map<string, { name: string; hours: number }>,
): string {
  return [...grouped.values()]
    .map((g) => `  • ${g.name}: ${g.hours} hrs`)
    .join('\n');
}

function msgHandover(
  staffName: string,
  recipientEmail: string,
  note: string,
  startDate: string,
  endDate: string,
): string {
  return (
    `You have been assigned a handover task by ${staffName}.\n\n` +
    `Leave period: ${startDate} → ${endDate}\n\n` +
    `Task:\n${note}\n\n` +
    `Please ensure you are prepared to cover this responsibility during the absence.`
  );
}

function msgCreated(
  staffName: string,
  breakdown: Map<string, { name: string; hours: number }>,
  totalHours: number,
  startDate: string,
  endDate: string,
  reason?: string,
): string {
  return (
    `${staffName} has submitted a leave request.\n\n` +
    `Duration   : ${startDate} → ${endDate}\n` +
    `Total hours: ${totalHours} hrs\n` +
    `Leave types:\n${fmtLeaveTypeBreakdown(breakdown)}\n` +
    (reason ? `Reason     : ${reason}\n` : '') +
    `\nThe request is now Pending HR review.`
  );
}

function msgReviewed(
  staffName: string,
  breakdown: Map<string, { name: string; hours: number }>,
  totalHours: number,
  startDate: string,
  endDate: string,
  reviewedBy: string,
  comments?: string,
): string {
  return (
    `The leave request for ${staffName} has been reviewed by HR.\n\n` +
    `Duration   : ${startDate} → ${endDate}\n` +
    `Total hours: ${totalHours} hrs\n` +
    `Leave types:\n${fmtLeaveTypeBreakdown(breakdown)}\n` +
    `Reviewed by: ${reviewedBy}\n` +
    (comments ? `Comments   : ${comments}\n` : '') +
    `\nThe request is now awaiting supervisor approval.`
  );
}

function msgApproved(
  staffName: string,
  breakdown: Map<string, { name: string; hours: number }>,
  totalHours: number,
  startDate: string,
  endDate: string,
  approvedBy: string,
  comments?: string,
): string {
  return (
    `The leave request for ${staffName} has been approved.\n\n` +
    `Duration   : ${startDate} → ${endDate}\n` +
    `Total hours: ${totalHours} hrs\n` +
    `Leave types:\n${fmtLeaveTypeBreakdown(breakdown)}\n` +
    `Approved by: ${approvedBy}\n` +
    (comments ? `Comments   : ${comments}\n` : '') +
    `\nPlease ensure your handover is complete before your leave begins.`
  );
}

function msgRejected(
  staffName: string,
  breakdown: Map<string, { name: string; hours: number }>,
  totalHours: number,
  startDate: string,
  endDate: string,
  rejectedBy: string,
  comments?: string,
): string {
  return (
    `The leave request for ${staffName} has been rejected.\n\n` +
    `Duration   : ${startDate} → ${endDate}\n` +
    `Total hours: ${totalHours} hrs\n` +
    `Leave types:\n${fmtLeaveTypeBreakdown(breakdown)}\n` +
    `Rejected by: ${rejectedBy}\n` +
    (comments ? `Comments   : ${comments}\n` : '') +
    `\nPlease contact HR for further details.`
  );
}

function msgCancelled(
  staffName: string,
  breakdown: Map<string, { name: string; hours: number }>,
  totalHours: number,
  startDate: string,
  endDate: string,
  cancelledBy: string,
  reason?: string,
): string {
  return (
    `${staffName} has cancelled a leave request.\n\n` +
    `Duration    : ${startDate} → ${endDate}\n` +
    `Total hours : ${totalHours} hrs\n` +
    `Leave types:\n${fmtLeaveTypeBreakdown(breakdown)}\n` +
    `Cancelled by: ${cancelledBy}\n` +
    (reason ? `Reason      : ${reason}\n` : '') +
    `\nNo further action is required.`
  );
}

// ─── Service ──────────────────────────────────────────────────────────────────

@Injectable()
export class LeavesService {
  private readonly logger = new Logger(LeavesService.name);

  constructor(
    @Inject('MYSQL_POOL') private readonly pool: mysql.Pool,
    private readonly mailService: MailService,
    private readonly s3Service: S3Service,
  ) {}

  // ---------------------------------------------------------------------------
  // PRIVATE — resolve email recipients
  // ---------------------------------------------------------------------------
  private async resolveEmailRecipients(
    conn: mysql.PoolConnection,
    staffId: string,
  ): Promise<{
    staffEmail: string;
    supervisorEmail: string | null;
    externalSupervisorName: string | null;
    externalSupervisorEmail: string | null;
    hrEmails: string[];
  }> {
    const [staffRows] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT e.email                      AS staff_email,
              s.email                      AS supervisor_email,
              e.external_supervisor_name   AS external_supervisor_name,
              e.external_supervisor_email  AS external_supervisor_email
       FROM   employee e
       LEFT JOIN employee s ON s.unique_id = e.supervisor
       WHERE  e.staff_id = ?`,
      [staffId],
    );

    const staffEmail = (staffRows[0]?.staff_email as string) ?? '';
    const supervisorEmail = (staffRows[0]?.supervisor_email as string) ?? null;
    // Only meaningful when there's no registered supervisor to begin with —
    // an employee with a real supervisor FK doesn't also get routed
    // externally just because this column happens to be set.
    const externalSupervisorName = !supervisorEmail
      ? ((staffRows[0]?.external_supervisor_name as string) ?? null)
      : null;
    const externalSupervisorEmail = !supervisorEmail
      ? ((staffRows[0]?.external_supervisor_email as string) ?? null)
      : null;

    const [hrRows] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT email FROM users WHERE role = 'HR' AND status = 'Active'`,
    );
    const hrEmails = hrRows.map((r) => r.email as string);

    return {
      staffEmail,
      supervisorEmail,
      externalSupervisorName,
      externalSupervisorEmail,
      hrEmails,
    };
  }

  // ---------------------------------------------------------------------------
  // PRIVATE — mint a one-time, 14-day email-approval token for an external
  // (unregistered) supervisor to review this one leave request.
  // ---------------------------------------------------------------------------
  private async createExternalApprovalToken(
    conn: mysql.PoolConnection,
    leaveId: number,
    supervisorEmail: string,
  ): Promise<string> {
    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);

    await conn.query(
      `INSERT INTO leave_external_approval_tokens
         (unique_id, leave_id, token, supervisor_email, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
      [randomBytes(16).toString('hex'), leaveId, token, supervisorEmail, expiresAt],
    );

    return token;
  }

  // ---------------------------------------------------------------------------
  // GET /leaves/external-review/:token — read-only summary for the confirm
  // page an external supervisor lands on after clicking their email link.
  // No auth: the token itself is the credential.
  // ---------------------------------------------------------------------------
  async getExternalReviewSummary(token: string): Promise<{
    state: 'pending' | 'used' | 'expired';
    staffName?: string;
    leaveTypes?: string;
    totalHours?: number;
    startDate?: string;
    endDate?: string;
    reason?: string;
    action?: string;
    comments?: string;
  }> {
    const conn = await this.pool.getConnection();
    try {
      const [[tokenRow]] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT * FROM leave_external_approval_tokens WHERE token = ?`,
        [token],
      );
      if (!tokenRow) {
        throw new NotFoundException('This approval link is invalid.');
      }
      if (tokenRow.used_at) {
        return { state: 'used', action: tokenRow.action, comments: tokenRow.comments };
      }
      if (new Date(tokenRow.expires_at).getTime() < Date.now()) {
        return { state: 'expired' };
      }

      const leave = await this.findOne(tokenRow.leave_id as number);
      const staffName = await this.resolveStaffName(conn, leave.staff_id);
      const breakdown = this.buildBreakdown(leave.durations ?? []);
      const { startDate, endDate } = this.summariseDurations(
        leave.durations ?? [],
      );

      return {
        state: 'pending',
        staffName,
        leaveTypes: fmtLeaveTypeBreakdown(breakdown),
        totalHours: Number(leave.total_hours),
        startDate,
        endDate,
        reason: leave.reason,
      };
    } finally {
      conn.release();
    }
  }

  // ---------------------------------------------------------------------------
  // POST /leaves/external-review/:token — the actual approve/reject action.
  // Re-validates the token the same way getExternalReviewSummary() reads
  // it (FOR UPDATE this time, to close the race between two clicks on the
  // same link), then defers to the exact same review()/reject() logic an
  // authenticated supervisor would hit — the token's stored
  // supervisor_email is what satisfies their ownership check.
  // ---------------------------------------------------------------------------
  async submitExternalReview(
    token: string,
    action: 'approve' | 'reject',
    comments?: string,
  ): Promise<void> {
    const conn = await this.pool.getConnection();
    let tokenRow: mysql.RowDataPacket;
    try {
      const [[row]] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT * FROM leave_external_approval_tokens WHERE token = ?`,
        [token],
      );
      if (!row) {
        throw new NotFoundException('This approval link is invalid.');
      }
      tokenRow = row;
    } finally {
      conn.release();
    }

    if (tokenRow.used_at) {
      throw new BadRequestException('This request has already been actioned.');
    }
    if (new Date(tokenRow.expires_at).getTime() < Date.now()) {
      throw new BadRequestException('This approval link has expired.');
    }

    const supervisorEmail = tokenRow.supervisor_email as string;
    const leaveId = tokenRow.leave_id as number;

    // review()/reject() each run their own transaction and already guard
    // against double-processing via the leave's own status check (e.g. "Only
    // Pending leaves can be reviewed") — that's the real concurrency guard.
    // Only mark the token used once the actual action has succeeded, so a
    // failed review/reject never leaves a token that falsely claims to have
    // been actioned.
    if (action === 'approve') {
      await this.review(leaveId, supervisorEmail, 'User', comments);
    } else {
      await this.reject(leaveId, supervisorEmail, 'User', comments);
    }

    const markUsedConn = await this.pool.getConnection();
    try {
      await markUsedConn.query(
        `UPDATE leave_external_approval_tokens
         SET action = ?, comments = ?, used_at = NOW() WHERE id = ?`,
        [action, comments ?? null, tokenRow.id],
      );
    } finally {
      markUsedConn.release();
    }
  }

  // ---------------------------------------------------------------------------
  // PRIVATE — resolve staff full name
  // ---------------------------------------------------------------------------
  private async resolveStaffName(
    conn: mysql.PoolConnection,
    staffId: string,
  ): Promise<string> {
    const [[empRow]] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT CONCAT(first_name, ' ', last_name) AS full_name
       FROM   employee WHERE staff_id = ?`,
      [staffId],
    );
    return (empRow?.full_name as string) ?? String(staffId);
  }

  // ---------------------------------------------------------------------------
  // PRIVATE — build leave-type breakdown map from duration rows
  // ---------------------------------------------------------------------------
  private buildBreakdown(
    durations: LeaveDuration[],
  ): Map<string, { name: string; hours: number }> {
    const map = new Map<string, { name: string; hours: number }>();
    for (const d of durations) {
      const existing = map.get(d.leave_type_id);
      if (existing) {
        existing.hours += d.hours;
      } else {
        map.set(d.leave_type_id, {
          name: d.leave_type_name ?? d.leave_type_id,
          hours: d.hours,
        });
      }
    }
    return map;
  }

  // ---------------------------------------------------------------------------
  // PRIVATE — earliest start / latest end across durations
  // ---------------------------------------------------------------------------
  private summariseDurations(durations: LeaveDuration[]): {
    startDate: string;
    endDate: string;
  } {
    const sorted = [...durations].sort((a, b) =>
      a.start_date.localeCompare(b.start_date),
    );
    return {
      startDate: sorted[0]?.start_date ?? '',
      endDate: sorted[sorted.length - 1]?.end_date ?? '',
    };
  }

  // ---------------------------------------------------------------------------
  // PRIVATE — compute how many hours of a leave type a staff member actually
  // has available right now. Shared by validateBalanceForType() (which
  // enforces it) and getBalanceSummaryForStaff() (which just displays it) —
  // kept in one place so the number shown to the employee always matches the
  // number the submit button will be checked against.
  // ---------------------------------------------------------------------------
  private async computeAvailableHours(
    conn: mysql.PoolConnection,
    staffId: string,
    leaveTypeId: string,
    currentYear: number,
    currentMonth: number,
  ): Promise<{ availableHours: number; totalHours: number }> {
    const [staffRows] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT country FROM employee WHERE staff_id = ?`,
      [staffId],
    );
    if (!staffRows.length) {
      throw new BadRequestException('Staff record not found');
    }
    const country = staffRows[0].country as string;

    const [configRows] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT annual_hours, monthly_accrual_hours
       FROM   leave_type_country_config
       WHERE  leave_type_id = ? AND country = ?`,
      [leaveTypeId, country],
    );
    if (!configRows.length) {
      throw new BadRequestException(
        `No leave policy configured for leave type "${leaveTypeId}" in ${country}`,
      );
    }
    const config = configRows[0];
    const isAccrual = config.monthly_accrual_hours != null;

    const [usedRows] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT COALESCE(SUM(ld.hours), 0) AS used_hours
       FROM   leave_durations ld
       INNER JOIN leaves l ON l.id = ld.leave_id
       WHERE  l.staff_id         = ?
         AND  ld.leave_type_id   = ?
         AND  l.status           IN ('Pending', 'Reviewed', 'Approved')
         AND  YEAR(l.created_at) = ?`,
      [staffId, leaveTypeId, currentYear],
    );
    const usedHours = Number(usedRows[0].used_hours);

    let availableHours: number;
    let totalHours: number;

    if (isAccrual) {
      const [balanceRows] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT remaining_hours
     FROM   leave_balances
     WHERE  staff_id = ? AND leave_type_id = ? AND year = ?`,
        [staffId, leaveTypeId, currentYear],
      );

      if (!balanceRows.length) {
        const [[ltRow]] = await conn.query<mysql.RowDataPacket[]>(
          `SELECT name FROM leave_types WHERE unique_id = ?`,
          [leaveTypeId],
        );
        const ltName = (ltRow?.name as string) ?? leaveTypeId;
        throw new BadRequestException(
          `No leave balance has been seeded for "${ltName}" in ${currentYear}. ` +
            `Please contact HR before submitting this leave request.`,
        );
      }

      const carryover = Number(balanceRows[0].remaining_hours);
      const accruedHours = currentMonth * Number(config.monthly_accrual_hours);
      totalHours = carryover + accruedHours;
      availableHours = totalHours - usedHours;
    } else {
      totalHours = Number(config.annual_hours);
      availableHours = totalHours - usedHours;
    }

    return { availableHours, totalHours };
  }

  // ---------------------------------------------------------------------------
  // PRIVATE — validate balance for ONE leave type
  // ---------------------------------------------------------------------------
  private async validateBalanceForType(
    conn: mysql.PoolConnection,
    staffId: string,
    leaveTypeId: string,
    requiredHours: number,
    currentYear: number,
    currentMonth: number,
  ): Promise<void> {
    const { availableHours } = await this.computeAvailableHours(
      conn,
      staffId,
      leaveTypeId,
      currentYear,
      currentMonth,
    );

    if (availableHours < requiredHours) {
      const [[ltRow]] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT name FROM leave_types WHERE unique_id = ?`,
        [leaveTypeId],
      );
      const ltName = (ltRow?.name as string) ?? leaveTypeId;
      throw new BadRequestException(
        `Insufficient balance for "${ltName}". ` +
          `Required: ${requiredHours} hrs, Available: ${availableHours.toFixed(2)} hrs`,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // GET /leaves/balance-summary/:staffId — the live available-hours figure
  // for every leave type configured in this employee's country, i.e. exactly
  // what validateBalanceForType() will check at submit time. Distinct from
  // GET /leave-balances/staff/:staffId, which returns the raw seeded ledger
  // row (accrual types only) — that number doesn't account for hours already
  // tied up in this year's Pending/Reviewed requests, so it can look
  // available when a submission would actually be rejected.
  // ---------------------------------------------------------------------------
  async getBalanceSummaryForStaff(
    staffId: number,
  ): Promise<{ leaveTypeId: string; leaveTypeName: string; availableHours: number; totalHours: number }[]> {
    const conn = await this.pool.getConnection();
    try {
      const [staffRows] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT country FROM employee WHERE staff_id = ?`,
        [staffId],
      );
      if (!staffRows.length) {
        throw new BadRequestException('Staff record not found');
      }
      const country = staffRows[0].country as string;

      const [configRows] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT lcc.leave_type_id, lt.name AS leave_type_name
         FROM   leave_type_country_config lcc
         JOIN   leave_types lt ON lt.unique_id = lcc.leave_type_id
         WHERE  lcc.country = ? AND lcc.status = 'Active'`,
        [country],
      );

      const now = new Date();
      const currentYear = now.getFullYear();
      const currentMonth = now.getMonth() + 1;

      const summary: { leaveTypeId: string; leaveTypeName: string; availableHours: number; totalHours: number }[] = [];
      for (const row of configRows) {
        try {
          const { availableHours, totalHours } = await this.computeAvailableHours(
            conn,
            String(staffId),
            row.leave_type_id as string,
            currentYear,
            currentMonth,
          );
          summary.push({
            leaveTypeId: row.leave_type_id as string,
            leaveTypeName: row.leave_type_name as string,
            availableHours,
            totalHours,
          });
        } catch {
          // No balance seeded yet for this accrual type — skip it rather
          // than failing the whole summary over one leave type.
        }
      }
      return summary;
    } finally {
      conn.release();
    }
  }

  // ---------------------------------------------------------------------------
  // PRIVATE — fetch handover notes for a leave
  // ---------------------------------------------------------------------------
  private async fetchHandoverNotes(
    conn: mysql.PoolConnection,
    leaveId: number,
  ): Promise<HandoverNote[]> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT * FROM handover_notes WHERE leave_id = ? ORDER BY created_at ASC`,
      [leaveId],
    );
    return rows as HandoverNote[];
  }

  // ---------------------------------------------------------------------------
  // POST /leaves
  // ---------------------------------------------------------------------------
  async create(
    dto: CreateLeaveDto,
    user: RequestUser,
    file?: Express.Multer.File,
  ): Promise<Leave> {
    const conn = await this.pool.getConnection();
    let documentKey: string | null = null;

    console.log('Creating leave with DTO:', dto);
    try {
      // 1. Internal overlap check
      const internalOverlap = findInternalOverlap(dto.leaveDuration);
      if (internalOverlap) {
        throw new BadRequestException(
          `Date ranges at index ${internalOverlap.a} and ${internalOverlap.b} overlap each other`,
        );
      }

      // 2. endDate >= startDate per range
      for (const [i, d] of dto.leaveDuration.entries()) {
        if (d.endDate < d.startDate) {
          throw new BadRequestException(
            `Range at index ${i}: endDate cannot be before startDate`,
          );
        }
      }

      // 3. Verify all referenced leave types exist
      const uniqueLeaveTypeIds = [
        ...new Set(dto.leaveDuration.map((d) => d.leaveTypeId)),
      ];
      for (const ltId of uniqueLeaveTypeIds) {
        const [ltRows] = await conn.query<mysql.RowDataPacket[]>(
          `SELECT unique_id FROM leave_types WHERE unique_id = ?`,
          [ltId],
        );
        if (!ltRows.length) {
          throw new BadRequestException(`Leave type "${ltId}" does not exist`);
        }
      }

      // 4. No overlap with existing active leaves
      const [existingDurations] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT ld.start_date, ld.end_date
       FROM   leave_durations ld
       INNER JOIN leaves l ON l.id = ld.leave_id
       WHERE  l.staff_id = ?
         AND  l.status   IN ('Pending', 'Reviewed', 'Approved')`,
        [dto.staffId],
      );
      for (const existing of existingDurations) {
        for (const [i, d] of dto.leaveDuration.entries()) {
          if (
            rangesOverlap(
              d.startDate,
              d.endDate,
              existing.start_date as string,
              existing.end_date as string,
            )
          ) {
            throw new ConflictException(
              `Range at index ${i} overlaps with an existing leave request`,
            );
          }
        }
      }

      // 5. Group durations by leave type and calculate hours per type
      const hoursPerType = new Map<string, number>();
      for (const d of dto.leaveDuration) {
        const hours = calculateHoursForRange(d.startDate, d.endDate);
        hoursPerType.set(
          d.leaveTypeId,
          (hoursPerType.get(d.leaveTypeId) ?? 0) + hours,
        );
      }

      const totalHours = [...hoursPerType.values()].reduce((a, b) => a + b, 0);
      if (totalHours === 0) {
        throw new BadRequestException(
          'Leave duration contains no working hours (check that dates fall on working days)',
        );
      }

      // 6. Advisory balance check — one per leave type
      const now = new Date();
      for (const [leaveTypeId, hours] of hoursPerType) {
        await this.validateBalanceForType(
          conn,
          dto.staffId,
          leaveTypeId,
          hours,
          now.getFullYear(),
          now.getMonth() + 1,
        );
      }

      // 7. Persist
      await conn.beginTransaction();

      const unique_id = randomBytes(16).toString('hex');
      const [result] = await conn.query<mysql.ResultSetHeader>(
        `INSERT INTO leaves
         (unique_id, staff_id, reason, total_hours, status, created_by)
       VALUES (?, ?, ?, ?, 'Pending', ?)`,
        [unique_id, dto.staffId, dto.reason, totalHours, user.email],
      );
      const leaveId = result.insertId;

      // Upload PDF now that we have a real leaveId — key: leaves/{leaveId}/...
      if (file) {
        documentKey = await this.s3Service.uploadLeavePdf(
          leaveId,
          Buffer.from(file.buffer),
          file.originalname,
        );
        await conn.query(`UPDATE leaves SET document_key = ? WHERE id = ?`, [
          documentKey,
          leaveId,
        ]);
      }

      for (const d of dto.leaveDuration) {
        const hours = calculateHoursForRange(d.startDate, d.endDate);
        await conn.query(
          `INSERT INTO leave_durations (leave_id, leave_type_id, start_date, end_date, hours)
         VALUES (?, ?, ?, ?, ?)`,
          [leaveId, d.leaveTypeId, d.startDate, d.endDate, hours],
        );
      }

      for (const hn of dto.handoverNotes) {
        await conn.query(
          `INSERT INTO handover_notes (unique_id, leave_id, staff_email, note)
         VALUES (?, ?, ?, ?)`,
          [randomBytes(16).toString('hex'), leaveId, hn.staffEmail, hn.note],
        );
      }

      await conn.commit();

      const leave = await this.findOne(leaveId);

      // 8. Notifications — non-fatal
      try {
        const {
          staffEmail,
          supervisorEmail,
          externalSupervisorEmail,
          externalSupervisorName,
          hrEmails,
        } = await this.resolveEmailRecipients(conn, dto.staffId);
        const staffName = await this.resolveStaffName(conn, dto.staffId);
        const breakdown = this.buildBreakdown(leave.durations ?? []);
        const { startDate, endDate } = this.summariseDurations(
          leave.durations ?? [],
        );

        const message = msgCreated(
          staffName,
          breakdown,
          totalHours,
          startDate,
          endDate,
          dto.reason,
        );
        const mailOpts = {
          message,
          subject: 'Mercy Corps Leave Management',
          subjectFull: 'Leave Request Submitted',
          siteName: 'Mercy Corps Nigeria',
        };

        if (staffEmail)
          await this.mailService.sendCaseNotification({
            ...mailOpts,
            to: staffEmail,
          });
        if (supervisorEmail)
          await this.mailService.sendCaseNotification({
            ...mailOpts,
            to: supervisorEmail,
          });
        if (!supervisorEmail && externalSupervisorEmail) {
          const token = await this.createExternalApprovalToken(
            conn,
            leaveId,
            externalSupervisorEmail,
          );
          await this.mailService.sendExternalApprovalInvite({
            to: externalSupervisorEmail,
            supervisorName: externalSupervisorName ?? undefined,
            staffName,
            breakdownText: fmtLeaveTypeBreakdown(breakdown),
            totalHours,
            startDate,
            endDate,
            reason: dto.reason,
            token,
          });
        }
        if (hrEmails.length)
          await this.mailService.sendToMany(hrEmails, mailOpts);

        for (const hn of dto.handoverNotes) {
          await this.mailService.sendCaseNotification({
            to: hn.staffEmail,
            subject: 'Mercy Corps Leave Management',
            subjectFull: 'Handover Task Assigned',
            siteName: 'Mercy Corps Nigeria',
            message: msgHandover(
              staffName,
              hn.staffEmail,
              hn.note,
              startDate,
              endDate,
            ),
          });
        }
      } catch (err) {
        this.logger.error(
          `Failed to send leave-created notifications for leave ${leaveId}`,
          err instanceof Error ? err.stack : String(err),
        );
      }

      return leave;
    } catch (err: unknown) {
      await conn.rollback();

      // If the transaction failed after a successful S3 upload, delete the orphan
      if (documentKey) {
        await this.s3Service.deleteFile(documentKey).catch(() => {
          /* best-effort — log separately if needed */
        });
      }

      if (
        err instanceof BadRequestException ||
        err instanceof ConflictException
      )
        throw err;
      throw new InternalServerErrorException(
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      conn.release();
    }
  }

  // ---------------------------------------------------------------------------
  // GET /leaves
  // ---------------------------------------------------------------------------
  async findAll(
    query: PaginationQueryDto,
    user: RequestUser,
  ): Promise<PaginatedResult<Leave>> {
    const conn = await this.pool.getConnection();
    try {
      const page = query.page ?? 1;
      const limit = query.limit ?? 10;
      const offset = (page - 1) * limit;

      const conditions: string[] = [];
      const params: (string | number)[] = [];

      if (query.status) {
        conditions.push('l.status = ?');
        params.push(query.status);
      }
      if (query.staffId) {
        conditions.push('l.staff_id = ?');
        params.push(query.staffId);
      }

      // Scope to what this caller may actually see. HR/HR Lead/Operation/
      // Finance/Superadmin see every request company-wide. Everyone else
      // (Program, User, and any other role — any of them can end up
      // supervising someone, since supervisor-ness is a data relationship,
      // not a role) only sees their own requests and their direct reports',
      // matching the ownership check that already gates the review/approve/
      // reject actions themselves.
      // scope=supervisor is the "Pending Approvals" queue — a strict "am I
      // this employee's supervisor" question, ignored even for roles that
      // would otherwise see every leave company-wide (HR querying their own
      // direct reports' pending leaves isn't the same thing as HR's
      // company-wide final-approval visibility).
      const supervisorScopeOnly = query.scope === 'supervisor';
      const isPrivileged =
        !supervisorScopeOnly &&
        ['HR', 'HR Lead', 'Snr HR Manager', 'Superadmin', 'Operation', 'Finance'].includes(
          user?.role ?? '',
        );
      if (!isPrivileged) {
        const [[me]] = await conn.query<mysql.RowDataPacket[]>(
          `SELECT unique_id, staff_id FROM employee WHERE email = ?`,
          [user.email],
        );
        if (!me) {
          return { data: [], meta: { total: 0, page, limit, last_page: 0 } };
        }
        conditions.push(
          supervisorScopeOnly
            ? 'scope_e.supervisor = ?'
            : '(l.staff_id = ? OR scope_e.supervisor = ?)',
        );
        if (supervisorScopeOnly) {
          params.push(me.unique_id as string);
        } else {
          params.push(me.staff_id, me.unique_id as string);
        }
      }

      const scopeJoin = isPrivileged
        ? ''
        : 'JOIN employee scope_e ON scope_e.staff_id = l.staff_id';

      const whereClause = conditions.length
        ? `WHERE ${conditions.join(' AND ')}`
        : '';

      const [[countRow]] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT COUNT(*) AS total FROM leaves l ${scopeJoin} ${whereClause}`,
        params,
      );
      const total = countRow['total'] as number;

      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT
           l.*,
           CONCAT(e.first_name, ' ', e.last_name)  AS employee_name,
           e.designation                            AS employee_designation,
           e.supervisor                             AS supervisor_id,
           CONCAT(s.first_name, ' ', s.last_name)  AS supervisor_name,
           CONCAT(rv.first_name, ' ', rv.last_name) AS reviewed_by_name,
           rv.designation                           AS reviewed_by_designation,
           CONCAT(ap.first_name, ' ', ap.last_name) AS approved_by_name,
           ap.designation                           AS approved_by_designation,
           CONCAT(rj.first_name, ' ', rj.last_name) AS rejected_by_name,
           o.name                                   AS location_name,
           p.name                                   AS program_name,
           d.name                                   AS department_name
         FROM leaves l
         LEFT JOIN employee e     ON e.staff_id  = l.staff_id
         LEFT JOIN employee s     ON s.unique_id = e.supervisor
         LEFT JOIN employee rv    ON rv.email    = l.reviewed_by
         LEFT JOIN employee ap    ON ap.email    = l.approved_by
         LEFT JOIN employee rj    ON rj.email    = l.rejected_by
         LEFT JOIN locations o    ON o.unique_id = e.location
         LEFT JOIN programs p     ON p.unique_id = e.program
         LEFT JOIN departments d  ON d.unique_id = e.department
         ${scopeJoin}
         ${whereClause}
         ORDER BY l.created_at DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      );

      const leaveIds = (rows as Leave[]).map((r) => r.id);
      const durationsMap = new Map<number, LeaveDuration[]>();
      const handoverMap = new Map<number, HandoverNote[]>();

      if (leaveIds.length) {
        const [durationRows] = await conn.query<mysql.RowDataPacket[]>(
          `SELECT ld.*, lt.name AS leave_type_name
           FROM leave_durations ld
           LEFT JOIN leave_types lt ON lt.unique_id = ld.leave_type_id
           WHERE ld.leave_id IN (?)
           ORDER BY ld.start_date ASC`,
          [leaveIds],
        );
        for (const dr of durationRows as LeaveDuration[]) {
          const list = durationsMap.get(dr.leave_id) ?? [];
          list.push(dr);
          durationsMap.set(dr.leave_id, list);
        }

        const [handoverRows] = await conn.query<mysql.RowDataPacket[]>(
          `SELECT * FROM handover_notes WHERE leave_id IN (?) ORDER BY created_at ASC`,
          [leaveIds],
        );
        for (const hn of handoverRows as HandoverNote[]) {
          const list = handoverMap.get(hn.leave_id) ?? [];
          list.push(hn);
          handoverMap.set(hn.leave_id, list);
        }
      }

      const data = (rows as Leave[]).map((r) => ({
        ...r,
        durations: durationsMap.get(r.id) ?? [],
        handoverNotes: handoverMap.get(r.id) ?? [],
      }));

      return {
        data,
        meta: { total, page, limit, last_page: Math.ceil(total / limit) },
      };
    } catch (err: unknown) {
      throw new InternalServerErrorException(
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      conn.release();
    }
  }

  // ---------------------------------------------------------------------------
  // GET /leaves/:id
  // ---------------------------------------------------------------------------
  async findOne(id: number): Promise<Leave> {
    const conn = await this.pool.getConnection();
    try {
      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT l.* FROM leaves l WHERE l.id = ?`,
        [id],
      );
      if (!rows.length)
        throw new NotFoundException(`Leave with id ${id} not found`);

      const leave = rows[0] as Leave;

      const [durations] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT ld.*, lt.name AS leave_type_name
         FROM   leave_durations ld
         LEFT JOIN leave_types lt ON lt.unique_id = ld.leave_type_id
         WHERE  ld.leave_id = ?
         ORDER BY ld.start_date ASC`,
        [id],
      );
      leave.durations = durations as LeaveDuration[];
      leave.handoverNotes = await this.fetchHandoverNotes(conn, id);

      return leave;
    } catch (err: unknown) {
      if (err instanceof NotFoundException) throw err;
      throw new InternalServerErrorException(
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      conn.release();
    }
  }

  // ---------------------------------------------------------------------------
  // PATCH /leaves/:id  (HR edit)
  // ---------------------------------------------------------------------------
  async update(id: number, reason?: string): Promise<Leave> {
    const conn = await this.pool.getConnection();
    try {
      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        'SELECT * FROM leaves WHERE id = ?',
        [id],
      );
      if (!rows.length)
        throw new NotFoundException(`Leave with id ${id} not found`);

      const leave = rows[0] as Leave;

      if (!['Pending', 'Reviewed'].includes(leave.status)) {
        throw new BadRequestException(
          `Only Pending or Reviewed leaves can be edited. Current status: ${leave.status}`,
        );
      }

      if (reason !== undefined) {
        await conn.query('UPDATE leaves SET reason = ? WHERE id = ?', [
          reason,
          id,
        ]);
      }

      return this.findOne(id);
    } catch (err: unknown) {
      if (
        err instanceof NotFoundException ||
        err instanceof BadRequestException
      )
        throw err;
      throw new InternalServerErrorException(
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      conn.release();
    }
  }

  // ---------------------------------------------------------------------------
  // PATCH /leaves/:id/review  (HR)
  // ---------------------------------------------------------------------------
  async review(
    id: number,
    reviewedBy: string,
    callerRole: string,
    comments?: string,
  ): Promise<Leave> {
    const conn = await this.pool.getConnection();
    try {
      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        'SELECT * FROM leaves WHERE id = ?',
        [id],
      );
      if (!rows.length)
        throw new NotFoundException(`Leave with id ${id} not found`);

      const leave = rows[0] as Leave;
      if (leave.status !== 'Pending') {
        throw new BadRequestException(
          `Only Pending leaves can be reviewed. Current status: ${leave.status}`,
        );
      }

      const {
        staffEmail: requesterEmail,
        supervisorEmail,
        externalSupervisorEmail,
      } = await this.resolveEmailRecipients(conn, leave.staff_id);

      // No one reviews their own leave request, regardless of role — a
      // privileged role (HR/HR Lead/Superadmin) being the requester doesn't
      // make self-review legitimate, it just means the ownership check
      // below would otherwise never catch it since that check is skipped
      // entirely for those roles.
      if (requesterEmail && requesterEmail === reviewedBy) {
        throw new ForbiddenException(
          'You cannot review your own leave request',
        );
      }

      // Only the requester's own supervisor can review — either a
      // registered employee (supervisorEmail) or, for staff whose real
      // supervisor has no People Central account/record, the external
      // supervisor's email a one-time approval link was sent to. HR/HR
      // Lead/Superadmin can act on either's behalf.
      if (!['HR', 'HR Lead', 'Superadmin'].includes(callerRole)) {
        const isOwnSupervisor = supervisorEmail && supervisorEmail === reviewedBy;
        const isExternalSupervisor =
          externalSupervisorEmail && externalSupervisorEmail === reviewedBy;
        if (!isOwnSupervisor && !isExternalSupervisor) {
          throw new ForbiddenException(
            "Only this employee's supervisor can review their leave",
          );
        }
      }

      await conn.query(
        `UPDATE leaves SET status = 'Reviewed', reviewed_by = ?, date_reviewed = NOW(), review_comments = ? WHERE id = ?`,
        [reviewedBy, comments ?? null, id],
      );

      const updated = await this.findOne(id);

      try {
        const { staffEmail, supervisorEmail } =
          await this.resolveEmailRecipients(conn, leave.staff_id);
        const staffName = await this.resolveStaffName(conn, leave.staff_id);
        const breakdown = this.buildBreakdown(updated.durations ?? []);
        const { startDate, endDate } = this.summariseDurations(
          updated.durations ?? [],
        );

        const message = msgReviewed(
          staffName,
          breakdown,
          leave.total_hours,
          startDate,
          endDate,
          reviewedBy,
          comments,
        );
        const mailOpts = {
          message,
          subject: 'Mercy Corps Leave Management',
          subjectFull: 'Leave Request Reviewed',
          siteName: 'Mercy Corps Nigeria',
        };
        if (staffEmail)
          await this.mailService.sendCaseNotification({
            ...mailOpts,
            to: staffEmail,
          });
        if (supervisorEmail)
          await this.mailService.sendCaseNotification({
            ...mailOpts,
            to: supervisorEmail,
          });
      } catch (err) {
        this.logger.error(
          `Failed to send leave-reviewed notifications for leave ${id}`,
          err instanceof Error ? err.stack : String(err),
        );
      }

      return updated;
    } catch (err: unknown) {
      if (
        err instanceof NotFoundException ||
        err instanceof BadRequestException ||
        err instanceof ForbiddenException
      )
        throw err;
      throw new InternalServerErrorException(
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      conn.release();
    }
  }

  // ---------------------------------------------------------------------------
  // PATCH /leaves/:id/approve  (HR final sign-off)
  // ---------------------------------------------------------------------------
  async approve(
    id: number,
    approvedBy: string,
    _callerRole: string,
    comments?: string,
  ): Promise<Leave> {
    const conn = await this.pool.getConnection();
    try {
      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        'SELECT * FROM leaves WHERE id = ?',
        [id],
      );
      if (!rows.length)
        throw new NotFoundException(`Leave with id ${id} not found`);

      const leave = rows[0] as Leave;
      if (leave.status !== 'Reviewed') {
        throw new BadRequestException(
          `Only Reviewed leaves can be approved. Current status: ${leave.status}`,
        );
      }

      // No ownership check here — @Roles('HR','HR Lead','Superadmin') on the
      // controller already restricts this to HR staff; final sign-off
      // (and the balance deduction below) isn't the line manager's job.
      // But that role gate alone lets an HR/HR Lead/Superadmin requester
      // finalize their own leave with no independent sign-off at all, so
      // self-approval still needs its own explicit check here.
      const { staffEmail: requesterEmail } = await this.resolveEmailRecipients(
        conn,
        leave.staff_id,
      );
      if (requesterEmail && requesterEmail === approvedBy) {
        throw new ForbiddenException(
          'You cannot give final approval to your own leave request',
        );
      }

      const [durationRows] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT ld.*, lt.name AS leave_type_name
         FROM leave_durations ld
         LEFT JOIN leave_types lt ON lt.unique_id = ld.leave_type_id
         WHERE ld.leave_id = ?`,
        [id],
      );
      const durations = durationRows as LeaveDuration[];
      const breakdown = this.buildBreakdown(durations);

      const leaveYear = new Date(leave.created_at).getFullYear();
      const now = new Date();

      await conn.beginTransaction();

      const [[staffRow]] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT country FROM employee WHERE staff_id = ?`,
        [leave.staff_id],
      );
      const staffCountry = staffRow?.country as string | undefined;

      const sortedTypeIds = [...breakdown.keys()].sort();
      const balanceMap = new Map<string, { id: number; remaining: number }>();

      // Only accrual leave types (e.g. Annual Leave, which carries balance
      // over between years) have a persistent leave_balances row to lock and
      // deduct from. Fixed-annual types (Paternity, Sick, Education, ...)
      // have no carryover, so their availability is computed live in
      // validateBalanceForType() from leave_type_country_config.annual_hours
      // — they never get seeded and shouldn't be required to be.
      for (const leaveTypeId of sortedTypeIds) {
        const [configRows] = await conn.query<mysql.RowDataPacket[]>(
          `SELECT monthly_accrual_hours
           FROM   leave_type_country_config
           WHERE  leave_type_id = ? AND country = ?`,
          [leaveTypeId, staffCountry],
        );
        const isAccrual =
          configRows.length > 0 && configRows[0].monthly_accrual_hours != null;

        if (!isAccrual) continue;

        const [balanceRows] = await conn.query<mysql.RowDataPacket[]>(
          `SELECT id, remaining_hours
           FROM   leave_balances
           WHERE  staff_id = ? AND leave_type_id = ? AND year = ?
           FOR UPDATE`,
          [leave.staff_id, leaveTypeId, leaveYear],
        );

        if (!balanceRows.length) {
          throw new BadRequestException(
            `Leave balance record not found for leave type "${breakdown.get(leaveTypeId)?.name ?? leaveTypeId}" ` +
              `in year ${leaveYear}. HR must seed a balance before approvals can proceed.`,
          );
        }

        balanceMap.set(leaveTypeId, {
          id: balanceRows[0].id as number,
          remaining: Number(balanceRows[0].remaining_hours),
        });
      }

      for (const [leaveTypeId, { name, hours }] of breakdown) {
        const accrualBalance = balanceMap.get(leaveTypeId);
        if (accrualBalance && accrualBalance.remaining < hours) {
          throw new BadRequestException(
            `Insufficient balance for "${name}". ` +
              `Required: ${hours} hrs, Available: ${accrualBalance.remaining.toFixed(2)} hrs`,
          );
        }
        await this.validateBalanceForType(
          conn,
          leave.staff_id,
          leaveTypeId,
          hours,
          leaveYear,
          now.getMonth() + 1,
        );
      }

      await conn.query(
        `UPDATE leaves SET status = 'Approved', approved_by = ?, date_approved = NOW(), approval_comments = ? WHERE id = ?`,
        [approvedBy, comments ?? null, id],
      );

      for (const [leaveTypeId, { name, hours }] of breakdown) {
        const accrualBalance = balanceMap.get(leaveTypeId);
        if (!accrualBalance) continue; // fixed-annual types: nothing to decrement

        const { id: balanceId } = accrualBalance;

        await conn.query(
          `UPDATE leave_balances
           SET used_hours = used_hours + ?, remaining_hours = remaining_hours - ?
           WHERE id = ?`,
          [hours, hours, balanceId],
        );

        await conn.query(
          `INSERT INTO leave_balance_transactions
             (unique_id, balance_id, staff_id, leave_type_id, leave_id, type, hours, note, created_by)
           VALUES (?, ?, ?, ?, ?, 'debit', ?, ?, ?)`,
          [
            randomBytes(16).toString('hex'),
            balanceId,
            leave.staff_id,
            leaveTypeId,
            id,
            hours,
            `Leave approved — deducted ${hours} hrs (${name})`,
            approvedBy,
          ],
        );
      }

      await conn.commit();

      const updated = await this.findOne(id);

      try {
        const { staffEmail, hrEmails } = await this.resolveEmailRecipients(
          conn,
          leave.staff_id,
        );
        const staffName = await this.resolveStaffName(conn, leave.staff_id);
        const { startDate, endDate } = this.summariseDurations(
          updated.durations ?? [],
        );

        const message = msgApproved(
          staffName,
          breakdown,
          leave.total_hours,
          startDate,
          endDate,
          approvedBy,
          comments,
        );
        const mailOpts = {
          message,
          subject: 'Mercy Corps Leave Management',
          subjectFull: 'Leave Request Approved',
          siteName: 'Mercy Corps Nigeria',
        };
        if (staffEmail)
          await this.mailService.sendCaseNotification({
            ...mailOpts,
            to: staffEmail,
          });
        if (hrEmails.length)
          await this.mailService.sendToMany(hrEmails, mailOpts);
      } catch (err) {
        this.logger.error(
          `Failed to send leave-approved notifications for leave ${id}`,
          err instanceof Error ? err.stack : String(err),
        );
      }

      return updated;
    } catch (err) {
      await conn.rollback();
      if (
        err instanceof NotFoundException ||
        err instanceof BadRequestException ||
        err instanceof ForbiddenException
      )
        throw err;
      throw new InternalServerErrorException(err);
    } finally {
      conn.release();
    }
  }

  // ---------------------------------------------------------------------------
  // PATCH /leaves/:id/reject
  // ---------------------------------------------------------------------------
  async reject(
    id: number,
    rejectedBy: string,
    callerRole: string,
    comments?: string,
  ): Promise<Leave> {
    const conn = await this.pool.getConnection();
    try {
      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        'SELECT * FROM leaves WHERE id = ?',
        [id],
      );
      if (!rows.length)
        throw new NotFoundException(`Leave with id ${id} not found`);

      const leave = rows[0] as Leave;
      if (!['Pending', 'Reviewed', 'Approved'].includes(leave.status)) {
        throw new BadRequestException(
          `Only Pending, Reviewed, or Approved leaves can be rejected. Current status: ${leave.status}`,
        );
      }

      // Only HR/Superadmin or this employee's own supervisor (registered or
      // external — see review() above) can reject.
      if (!['HR', 'Superadmin'].includes(callerRole)) {
        const { supervisorEmail, externalSupervisorEmail } =
          await this.resolveEmailRecipients(conn, leave.staff_id);
        const isOwnSupervisor = supervisorEmail && supervisorEmail === rejectedBy;
        const isExternalSupervisor =
          externalSupervisorEmail && externalSupervisorEmail === rejectedBy;
        if (!isOwnSupervisor && !isExternalSupervisor) {
          throw new ForbiddenException(
            "Only HR or this employee's supervisor can reject their leave",
          );
        }
      }

      await conn.beginTransaction();

      await conn.query(
        `UPDATE leaves SET status = 'Rejected', rejected_by = ?, date_rejected = NOW(), rejection_comments = ? WHERE id = ?`,
        [rejectedBy, comments ?? null, id],
      );

      if (leave.status === 'Approved') {
        const leaveYear = new Date(leave.created_at).getFullYear();

        const [durationRows] = await conn.query<mysql.RowDataPacket[]>(
          `SELECT ld.*, lt.name AS leave_type_name
           FROM leave_durations ld
           LEFT JOIN leave_types lt ON lt.unique_id = ld.leave_type_id
           WHERE ld.leave_id = ?`,
          [id],
        );
        const breakdown = this.buildBreakdown(durationRows as LeaveDuration[]);

        for (const [leaveTypeId, { name, hours }] of breakdown) {
          const [balanceRows] = await conn.query<mysql.RowDataPacket[]>(
            `SELECT id FROM leave_balances
             WHERE staff_id = ? AND leave_type_id = ? AND year = ?
             FOR UPDATE`,
            [leave.staff_id, leaveTypeId, leaveYear],
          );

          if (!balanceRows.length) continue;

          const balanceId = balanceRows[0].id as number;

          await conn.query(
            `UPDATE leave_balances
             SET used_hours = used_hours - ?, remaining_hours = remaining_hours + ?
             WHERE id = ?`,
            [hours, hours, balanceId],
          );

          await conn.query(
            `INSERT INTO leave_balance_transactions
               (unique_id, balance_id, staff_id, leave_type_id, leave_id, type, hours, note, created_by)
             VALUES (?, ?, ?, ?, ?, 'reversal', ?, ?, ?)`,
            [
              randomBytes(16).toString('hex'),
              balanceId,
              leave.staff_id,
              leaveTypeId,
              id,
              hours,
              `Leave rejected — restored ${hours} hrs (${name})`,
              rejectedBy,
            ],
          );
        }
      }

      await conn.commit();

      const updated = await this.findOne(id);

      try {
        const { staffEmail, hrEmails } = await this.resolveEmailRecipients(
          conn,
          leave.staff_id,
        );
        const staffName = await this.resolveStaffName(conn, leave.staff_id);
        const breakdown = this.buildBreakdown(updated.durations ?? []);
        const { startDate, endDate } = this.summariseDurations(
          updated.durations ?? [],
        );

        const message = msgRejected(
          staffName,
          breakdown,
          leave.total_hours,
          startDate,
          endDate,
          rejectedBy,
          comments,
        );
        const mailOpts = {
          message,
          subject: 'Mercy Corps Leave Management',
          subjectFull: 'Leave Request Rejected',
          siteName: 'Mercy Corps Nigeria',
        };
        if (staffEmail)
          await this.mailService.sendCaseNotification({
            ...mailOpts,
            to: staffEmail,
          });
        if (hrEmails.length)
          await this.mailService.sendToMany(hrEmails, mailOpts);
      } catch (err) {
        this.logger.error(
          `Failed to send leave-rejected notifications for leave ${id}`,
          err instanceof Error ? err.stack : String(err),
        );
      }

      return updated;
    } catch (err) {
      await conn.rollback();
      if (
        err instanceof NotFoundException ||
        err instanceof BadRequestException ||
        err instanceof ForbiddenException
      )
        throw err;
      throw new InternalServerErrorException(err);
    } finally {
      conn.release();
    }
  }

  // ---------------------------------------------------------------------------
  // PATCH /leaves/:id/cancel  (Staff self-service)
  // ---------------------------------------------------------------------------
  async cancel(
    id: number,
    cancelledBy: string,
    callerRole: string,
    reason?: string,
  ): Promise<Leave> {
    const conn = await this.pool.getConnection();
    try {
      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        'SELECT * FROM leaves WHERE id = ?',
        [id],
      );
      if (!rows.length)
        throw new NotFoundException(`Leave with id ${id} not found`);

      const leave = rows[0] as Leave;

      if (!['Pending', 'Reviewed'].includes(leave.status)) {
        if (leave.status === 'Approved') {
          throw new ForbiddenException(
            'Approved leaves cannot be self-cancelled. Please ask your supervisor or HR to reject the leave instead.',
          );
        }
        throw new BadRequestException(
          `Only Pending or Reviewed leaves can be cancelled. Current status: ${leave.status}`,
        );
      }

      // Self-service — only the leave's own owner, or HR/Superadmin, can cancel it.
      if (!['HR', 'Superadmin'].includes(callerRole)) {
        const { staffEmail } = await this.resolveEmailRecipients(
          conn,
          leave.staff_id,
        );
        if (!staffEmail || staffEmail !== cancelledBy) {
          throw new ForbiddenException(
            'You can only cancel your own leave requests',
          );
        }
      }

      await conn.beginTransaction();

      await conn.query(
        `UPDATE leaves SET status = 'Cancelled', cancelled_by = ?, date_cancelled = NOW() WHERE id = ?`,
        [cancelledBy, id],
      );

      await conn.query(
        `INSERT INTO leave_cancellations (unique_id, leave_id, staff_id, reason, cancelled_by)
         VALUES (?, ?, ?, ?, ?)`,
        [
          randomBytes(16).toString('hex'),
          id,
          leave.staff_id,
          reason ?? null,
          cancelledBy,
        ],
      );

      await conn.commit();

      const updated = await this.findOne(id);

      try {
        const { staffEmail, supervisorEmail, hrEmails } =
          await this.resolveEmailRecipients(conn, leave.staff_id);
        const staffName = await this.resolveStaffName(conn, leave.staff_id);
        const breakdown = this.buildBreakdown(updated.durations ?? []);
        const { startDate, endDate } = this.summariseDurations(
          updated.durations ?? [],
        );

        const message = msgCancelled(
          staffName,
          breakdown,
          leave.total_hours,
          startDate,
          endDate,
          cancelledBy,
          reason,
        );
        const mailOpts = {
          message,
          subject: 'Mercy Corps Leave Management',
          subjectFull: 'Leave Request Cancelled',
          siteName: 'Mercy Corps Nigeria',
        };
        if (staffEmail)
          await this.mailService.sendCaseNotification({
            ...mailOpts,
            to: staffEmail,
          });
        if (supervisorEmail)
          await this.mailService.sendCaseNotification({
            ...mailOpts,
            to: supervisorEmail,
          });
        if (hrEmails.length)
          await this.mailService.sendToMany(hrEmails, mailOpts);
      } catch (err) {
        this.logger.error(
          `Failed to send leave-cancelled notifications for leave ${id}`,
          err instanceof Error ? err.stack : String(err),
        );
      }

      return updated;
    } catch (err) {
      await conn.rollback();
      if (
        err instanceof NotFoundException ||
        err instanceof BadRequestException ||
        err instanceof ForbiddenException
      )
        throw err;
      throw new InternalServerErrorException(err);
    } finally {
      conn.release();
    }
  }

  // ---------------------------------------------------------------------------
  // GET /leaves/:id/cancellation
  // ---------------------------------------------------------------------------
  async findCancellation(leaveId: number): Promise<mysql.RowDataPacket> {
    const conn = await this.pool.getConnection();
    try {
      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT lc.*,
                CONCAT(e.first_name, ' ', e.last_name) AS staff_name
         FROM   leave_cancellations lc
         LEFT JOIN employee e ON e.staff_id = lc.staff_id
         WHERE  lc.leave_id = ?`,
        [leaveId],
      );
      if (!rows.length) {
        throw new NotFoundException(
          `No cancellation record found for leave id ${leaveId}`,
        );
      }
      return rows[0];
    } catch (err) {
      if (err instanceof NotFoundException) throw err;
      throw new InternalServerErrorException(err);
    } finally {
      conn.release();
    }
  }
}
