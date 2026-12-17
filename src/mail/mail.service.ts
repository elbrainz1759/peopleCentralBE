// src/mail/mail.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { MailerService } from '@nestjs-modules/mailer';

export interface SendMailOptions {
  to: string | string[];
  subject?: string;
  message: string;
  subjectFull?: string;
  siteName?: string;
}

export interface ExternalApprovalInviteOptions {
  to: string;
  supervisorName?: string;
  staffName: string;
  breakdownText: string;
  totalHours: number;
  startDate: string;
  endDate: string;
  reason?: string;
  token: string;
}

// Minimal HTML escaping — this template embeds free-text fields (reason)
// that ultimately come from an employee's own leave application, so they
// must never be interpolated into the HTML unescaped.
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);

  constructor(private readonly mailerService: MailerService) {}

  async sendCaseNotification(options: SendMailOptions): Promise<void> {
    const {
      to,
      subject = 'Mercy Corps CARM Tracking Tool',
      message,
      subjectFull = 'New Case Notification',
      siteName = 'Mercy Corps',
    } = options;

    const toList = Array.isArray(to) ? to.join(', ') : to; // ← move here

    try {
      await this.mailerService.sendMail({
        to,
        subject,
        template: 'notification',
        context: {
          message_full: message,
          subject_full: subjectFull,
          site_name: siteName,
        },
      });
      this.logger.log(`Email sent successfully to ${toList}`);
    } catch (error) {
      this.logger.error(
        `Failed to send email to ${toList}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw error;
    }
  }

  // Sent to an external (unregistered) supervisor instead of the normal
  // sendCaseNotification() — that one links nowhere actionable for someone
  // with no People Central login, and (via the shared `notification` hbs
  // template) HTML-escapes its message body, which would turn the
  // Approve/Reject buttons into literal visible markup instead of links.
  // Built as raw HTML here instead, with free-text fields explicitly
  // escaped first.
  async sendExternalApprovalInvite(
    options: ExternalApprovalInviteOptions,
  ): Promise<void> {
    const {
      to,
      supervisorName,
      staffName,
      breakdownText,
      totalHours,
      startDate,
      endDate,
      reason,
      token,
    } = options;

    const baseUrl =
      process.env.FRONTEND_BASE_URL ?? 'https://d37bf8mt7fvne4.cloudfront.net';
    const reviewUrl = `${baseUrl}/leave/external-review/${token}`;
    const greetingName = supervisorName ? escapeHtml(supervisorName) : 'there';

    const html = `
      <div style="font-family: Arial, sans-serif; color: #1d1b1a; max-width: 560px; margin: 0 auto;">
        <h2 style="color: #00A69D;">Leave Request Awaiting Your Review</h2>
        <p>Hi ${greetingName},</p>
        <p><strong>${escapeHtml(staffName)}</strong> has submitted a leave request that needs your review as their supervisor.</p>
        <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
          <tr><td style="padding: 6px 0; color: #6b655f;">Duration</td><td style="padding: 6px 0;"><strong>${escapeHtml(startDate)} &rarr; ${escapeHtml(endDate)}</strong></td></tr>
          <tr><td style="padding: 6px 0; color: #6b655f;">Total hours</td><td style="padding: 6px 0;"><strong>${totalHours} hrs</strong></td></tr>
          <tr><td style="padding: 6px 0; color: #6b655f; vertical-align: top;">Leave types</td><td style="padding: 6px 0;">${escapeHtml(breakdownText).replace(/\n/g, '<br/>')}</td></tr>
          ${reason ? `<tr><td style="padding: 6px 0; color: #6b655f; vertical-align: top;">Reason</td><td style="padding: 6px 0;">${escapeHtml(reason)}</td></tr>` : ''}
        </table>
        <p>
          <a href="${reviewUrl}" style="display: inline-block; background: #00A69D; color: #fff; text-decoration: none; padding: 10px 20px; border-radius: 8px; font-weight: bold;">
            Review This Request
          </a>
        </p>
        <p style="font-size: 12px; color: #6b655f;">
          This link lets you approve or reject this one request without needing a People Central account.
          It expires in 14 days or once you've used it, whichever comes first.
        </p>
      </div>
    `;

    try {
      await this.mailerService.sendMail({
        to,
        subject: 'Prosper Global Leave Management — Review Requested',
        html,
      });
      this.logger.log(`External approval invite sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send external approval invite to ${to}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw error;
    }
  }

  // For bulk sends — mirrors your sendToLocation pattern
  async sendToMany(
    recipients: string[],
    options: Omit<SendMailOptions, 'to'>,
  ): Promise<{ succeeded: string[]; failed: string[] }> {
    const results = await Promise.allSettled(
      recipients.map((email) =>
        this.sendCaseNotification({ ...options, to: email }),
      ),
    );

    const succeeded: string[] = [];
    const failed: string[] = [];

    results.forEach((result, index) => {
      const email = recipients[index];
      if (result.status === 'rejected') {
        this.logger.error(`Failed for recipient ${email}: ${result.reason}`);
        failed.push(email);
      } else {
        succeeded.push(email);
      }
    });

    return { succeeded, failed };
  }
}
