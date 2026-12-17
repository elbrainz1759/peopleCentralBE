import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { MailService } from '../mail/mail.service';
import * as bcrypt from 'bcrypt';
import * as jwt from 'jsonwebtoken';

jest.mock('bcrypt');
jest.mock('jsonwebtoken');

describe('AuthService', () => {
  let service: AuthService;

  const mockPool: any = {
    query: jest.fn(),
    getConnection: jest.fn(),
  };

  const mockConnection: any = {
    query: jest.fn(),
    beginTransaction: jest.fn(),
    commit: jest.fn(),
    rollback: jest.fn(),
    release: jest.fn(),
  };

  const mockMailService = {
    sendCaseNotification: jest.fn(),
  };

  const mockUser = {
    id: 1,
    email: 'user@prosperglobal.org',
    role: 'User',
    unique_id: 'user-uid-1',
    first_name: 'John',
    last_name: 'Doe',
    staff_id: 1001,
  };

  beforeEach(() => {
    jest.resetAllMocks();

    process.env.JWT_SECRET = 'access-secret';
    process.env.JWT_REFRESH_SECRET = 'refresh-secret';

    mockPool.getConnection.mockResolvedValue(mockConnection);

    service = new AuthService(
      mockPool as any,
      mockMailService as unknown as MailService,
    );
  });

  // ─── approveUser ─────────────────────────────────────────────────────────────

  describe('approveUser', () => {
    it('throws BadRequestException when required fields are missing', async () => {
      await expect(service.approveUser('', 'User', '')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws BadRequestException when role is invalid', async () => {
      mockPool.query.mockResolvedValueOnce([[]]); // role not found

      await expect(
        service.approveUser('user@prosperglobal.org', 'User', 'boss@prosperglobal.org'),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when supervisor is invalid', async () => {
      mockPool.query
        .mockResolvedValueOnce([[{ name: 'User' }]]) // role found
        .mockResolvedValueOnce([[]]); // supervisor not found

      await expect(
        service.approveUser('user@prosperglobal.org', 'User', 'boss@prosperglobal.org'),
      ).rejects.toThrow(BadRequestException);
    });

    it('approves user successfully', async () => {
      mockPool.query
        .mockResolvedValueOnce([[{ name: 'User' }]])           // role found
        .mockResolvedValueOnce([[{ unique_id: 'sup-uid-1' }]]); // supervisor found

      mockConnection.query
        .mockResolvedValueOnce([[{ id: 1 }]])           // employee found
        .mockResolvedValueOnce([[]])                    // user not exists
        .mockResolvedValueOnce([{ insertId: 1 }])       // INSERT user
        .mockResolvedValueOnce([{ affectedRows: 1 }]);  // UPDATE employee

      (bcrypt.hash as jest.Mock).mockResolvedValue('hashed-password');
      mockMailService.sendCaseNotification.mockResolvedValue(undefined);

      const result = await service.approveUser(
        'user@prosperglobal.org',
        'User',
        'boss@prosperglobal.org',
      );

      expect(result.message).toBe('User approved successfully');
      expect(result.unique_id).toBeDefined();
      expect(result.password).toBeDefined();
      expect(mockConnection.beginTransaction).toHaveBeenCalled();
      expect(mockConnection.commit).toHaveBeenCalled();
      expect(mockMailService.sendCaseNotification).toHaveBeenCalled();
    });

    it('accepts a Pending supervisor — new system, most staff are still Pending until approved themselves', async () => {
      mockPool.query
        .mockResolvedValueOnce([[{ name: 'User' }]]) // role found
        .mockResolvedValueOnce([[{ unique_id: 'sup-uid-1' }]]); // supervisor found, regardless of status

      mockConnection.query
        .mockResolvedValueOnce([[{ id: 1 }]])
        .mockResolvedValueOnce([[]])
        .mockResolvedValueOnce([{ insertId: 1 }])
        .mockResolvedValueOnce([{ affectedRows: 1 }]);

      (bcrypt.hash as jest.Mock).mockResolvedValue('hashed-password');
      mockMailService.sendCaseNotification.mockResolvedValue(undefined);

      const result = await service.approveUser(
        'user@prosperglobal.org',
        'User',
        'pending-boss@prosperglobal.org',
      );

      expect(result.message).toBe('User approved successfully');
      // The supervisor lookup must not filter by status — confirm no
      // "Active" condition made it into the query.
      const supervisorQuery = mockPool.query.mock.calls[1][0] as string;
      expect(supervisorQuery).not.toContain('Active');
    });

    it('throws BadRequestException when an Active user already exists for this email', async () => {
      mockPool.query
        .mockResolvedValueOnce([[{ name: 'User' }]])
        .mockResolvedValueOnce([[{ unique_id: 'sup-uid-1' }]]);

      mockConnection.query
        .mockResolvedValueOnce([[{ id: 1 }]]) // employee found
        .mockResolvedValueOnce([
          [{ id: 5, unique_id: 'old-uid', status: 'Active' }],
        ]); // existing Active user

      await expect(
        service.approveUser('user@prosperglobal.org', 'User', 'boss@prosperglobal.org'),
      ).rejects.toThrow(BadRequestException);

      expect(mockConnection.rollback).toHaveBeenCalled();
    });

    it('reactivates an Inactive user row instead of inserting a new one, keeping the same unique_id', async () => {
      mockPool.query
        .mockResolvedValueOnce([[{ name: 'HR' }]])
        .mockResolvedValueOnce([[{ unique_id: 'sup-uid-1' }]]);

      mockConnection.query
        .mockResolvedValueOnce([[{ id: 1 }]]) // employee found
        .mockResolvedValueOnce([
          [{ id: 5, unique_id: 'old-uid-123', status: 'Inactive' }],
        ]) // existing Inactive user — reactivation path
        .mockResolvedValueOnce([{ affectedRows: 1 }]) // UPDATE users (reactivate)
        .mockResolvedValueOnce([{ affectedRows: 1 }]); // UPDATE employee

      (bcrypt.hash as jest.Mock).mockResolvedValue('hashed-password');
      mockMailService.sendCaseNotification.mockResolvedValue(undefined);

      const result = await service.approveUser(
        'user@prosperglobal.org',
        'HR',
        'boss@prosperglobal.org',
      );

      expect(result.message).toBe('User approved successfully');
      expect(result.unique_id).toBe('old-uid-123');

      const reactivateCall = mockConnection.query.mock.calls[2];
      expect(reactivateCall[0] as string).toContain('UPDATE users');
      expect(reactivateCall[0] as string).toContain('status = "Active"');
      expect(mockConnection.commit).toHaveBeenCalled();
    });

    it("doesn't roll back or report failure when the welcome email fails to send", async () => {
      mockPool.query
        .mockResolvedValueOnce([[{ name: 'User' }]])
        .mockResolvedValueOnce([[{ unique_id: 'sup-uid-1' }]]);

      mockConnection.query
        .mockResolvedValueOnce([[{ id: 1 }]])
        .mockResolvedValueOnce([[]])
        .mockResolvedValueOnce([{ insertId: 1 }])
        .mockResolvedValueOnce([{ affectedRows: 1 }]);

      (bcrypt.hash as jest.Mock).mockResolvedValue('hashed-password');
      mockMailService.sendCaseNotification.mockRejectedValue(
        new Error('SMTP down'),
      );

      const result = await service.approveUser(
        'user@prosperglobal.org',
        'User',
        'boss@prosperglobal.org',
      );

      expect(result.message).toBe('User approved successfully');
      expect(mockConnection.commit).toHaveBeenCalled();
      expect(mockConnection.rollback).not.toHaveBeenCalled();
    });
  });

  // ─── resetUserPassword ──────────────────────────────────────────────────────

  describe('resetUserPassword', () => {
    it('throws BadRequestException for a non-prosperglobal.org email', async () => {
      await expect(
        service.resetUserPassword('user@gmail.com'),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when no account exists for the email', async () => {
      mockPool.query.mockResolvedValueOnce([[]]);

      await expect(
        service.resetUserPassword('user@prosperglobal.org'),
      ).rejects.toThrow(BadRequestException);
    });

    it('emails the new password and updates it, in that order', async () => {
      mockPool.query
        .mockResolvedValueOnce([[{ id: 1 }]]) // user found
        .mockResolvedValueOnce([{ affectedRows: 1 }]); // UPDATE password

      (bcrypt.hash as jest.Mock).mockResolvedValue('hashed-new-password');
      mockMailService.sendCaseNotification.mockResolvedValue(undefined);

      const result = await service.resetUserPassword('user@prosperglobal.org');

      expect(result.message).toBe('New password sent to user@prosperglobal.org');
      expect(mockMailService.sendCaseNotification).toHaveBeenCalled();

      const sendOrder =
        mockMailService.sendCaseNotification.mock.invocationCallOrder[0];
      const updateCall = mockPool.query.mock.calls[1];
      const updateOrder = mockPool.query.mock.invocationCallOrder[1];
      expect(updateCall[0] as string).toContain('UPDATE users');
      expect(sendOrder).toBeLessThan(updateOrder);
    });

    it('does not change the password when the email fails to send', async () => {
      mockPool.query.mockResolvedValueOnce([[{ id: 1 }]]); // user found

      (bcrypt.hash as jest.Mock).mockResolvedValue('hashed-new-password');
      mockMailService.sendCaseNotification.mockRejectedValue(
        new Error('SMTP down'),
      );

      await expect(
        service.resetUserPassword('user@prosperglobal.org'),
      ).rejects.toThrow(BadRequestException);

      // Only the lookup query ran — no UPDATE was ever issued.
      expect(mockPool.query).toHaveBeenCalledTimes(1);
    });
  });

  // ─── login ───────────────────────────────────────────────────────────────────

  describe('login', () => {
    it('throws UnauthorizedException when user is not found', async () => {
      mockPool.query.mockResolvedValueOnce([[]]);

      await expect(
        service.login('user@prosperglobal.org', 'password', { userAgent: 'jest', ip: '127.0.0.1' }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('throws UnauthorizedException when password does not match', async () => {
      mockPool.query.mockResolvedValueOnce([[{ ...mockUser, password: 'hash' }]]);
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(
        service.login('user@prosperglobal.org', 'wrong', { userAgent: 'jest', ip: '127.0.0.1' }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('logs in successfully', async () => {
      mockPool.query
        .mockResolvedValueOnce([[{ ...mockUser, password: 'hash' }]]) // user found
        .mockResolvedValueOnce([{ affectedRows: 1 }])                  // DELETE old session
        .mockResolvedValueOnce([{ insertId: 1 }]);                     // INSERT new session

      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      (bcrypt.hash as jest.Mock).mockResolvedValue('refresh-token-hash');
      (jwt.sign as jest.Mock)
        .mockReturnValueOnce('access-token')
        .mockReturnValueOnce('refresh-token');

      const result = await service.login('user@prosperglobal.org', 'password', {
        userAgent: 'jest',
        ip: '127.0.0.1',
      });

      expect(result).toEqual({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
      });
    });

    it('throws UnauthorizedException when the account has been deactivated, even with correct credentials', async () => {
      mockPool.query.mockResolvedValueOnce([
        [{ ...mockUser, password: 'hash', status: 'Inactive' }],
      ]);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await expect(
        service.login('user@prosperglobal.org', 'password', {
          userAgent: 'jest',
          ip: '127.0.0.1',
        }),
      ).rejects.toThrow(UnauthorizedException);
    });
  });

  // ─── refresh ─────────────────────────────────────────────────────────────────

  describe('refresh', () => {
    it('throws UnauthorizedException when refresh token is missing', async () => {
      await expect(service.refresh('')).rejects.toThrow(UnauthorizedException);
    });

    it('refreshes token successfully', async () => {
      (jwt.verify as jest.Mock).mockReturnValue(mockUser);

      mockPool.query
        .mockResolvedValueOnce([
          [{
            id: 1,
            user_id: mockUser.unique_id,
            refresh_token_hash: 'old-hash',
            user_agent: 'jest',
            ip_address: '127.0.0.1',
            is_revoked: 'No',
          }],
        ])                                             // sessions
        .mockResolvedValueOnce([[{ ...mockUser, status: 'Active' }]]) // fresh user re-fetch
        .mockResolvedValueOnce([{ affectedRows: 1 }]) // DELETE old session
        .mockResolvedValueOnce([{ insertId: 1 }]);    // INSERT new session

      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      (bcrypt.hash as jest.Mock).mockResolvedValue('new-refresh-hash');
      (jwt.sign as jest.Mock)
        .mockReturnValueOnce('new-refresh-token')
        .mockReturnValueOnce('new-access-token');

      const result = await service.refresh('old-refresh-token');

      expect(result).toEqual({
        accessToken: 'new-access-token',
        refreshToken: 'new-refresh-token',
      });
    });

    it('picks up a role change made mid-session instead of re-issuing the stale role', async () => {
      (jwt.verify as jest.Mock).mockReturnValue({ ...mockUser, role: 'Finance' });

      mockPool.query
        .mockResolvedValueOnce([
          [{ id: 1, refresh_token_hash: 'old-hash', user_agent: 'jest', ip_address: '127.0.0.1', is_revoked: 'No' }],
        ])
        .mockResolvedValueOnce([[{ ...mockUser, role: 'HR', status: 'Active' }]]) // role now HR in the DB
        .mockResolvedValueOnce([{ affectedRows: 1 }])
        .mockResolvedValueOnce([{ insertId: 1 }]);

      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      (bcrypt.hash as jest.Mock).mockResolvedValue('new-refresh-hash');
      (jwt.sign as jest.Mock).mockImplementation((payload) => JSON.stringify(payload));

      await service.refresh('old-refresh-token');

      const signedPayloads = (jwt.sign as jest.Mock).mock.calls.map((c) => c[0]);
      expect(signedPayloads.every((p) => p.role === 'HR')).toBe(true);
    });

    it('throws UnauthorizedException when the account was deactivated mid-session', async () => {
      (jwt.verify as jest.Mock).mockReturnValue(mockUser);

      mockPool.query
        .mockResolvedValueOnce([
          [{ id: 1, refresh_token_hash: 'old-hash', user_agent: 'jest', ip_address: '127.0.0.1', is_revoked: 'No' }],
        ])
        .mockResolvedValueOnce([[{ ...mockUser, status: 'Inactive' }]]);

      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await expect(service.refresh('old-refresh-token')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('throws UnauthorizedException when token reuse is detected', async () => {
      (jwt.verify as jest.Mock).mockReturnValue(mockUser);

      mockPool.query
        .mockResolvedValueOnce([[{ id: 1, refresh_token_hash: 'old-hash', is_revoked: 'No' }]]) // sessions
        .mockResolvedValueOnce([{ affectedRows: 1 }]); // DELETE on reuse detection

      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(service.refresh('bad-token')).rejects.toThrow(UnauthorizedException);
    });
  });

  // ─── logout ──────────────────────────────────────────────────────────────────

  describe('logout', () => {
    it('throws UnauthorizedException when refresh token is missing', async () => {
      await expect(service.logout('')).rejects.toThrow(UnauthorizedException);
    });

    it('logs out successfully', async () => {
      (jwt.verify as jest.Mock).mockReturnValue(mockUser);

      mockPool.query
        .mockResolvedValueOnce([[{ id: 1, refresh_token_hash: 'hash', is_revoked: 'No' }]]) // sessions
        .mockResolvedValueOnce([{ affectedRows: 1 }]); // UPDATE is_revoked

      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      const result = await service.logout('refresh-token');

      expect(result).toEqual({ message: 'Logged out from this device successfully' });
    });

    it('throws UnauthorizedException when session does not match', async () => {
      (jwt.verify as jest.Mock).mockReturnValue(mockUser);

      mockPool.query.mockResolvedValueOnce([[{ id: 1, refresh_token_hash: 'hash', is_revoked: 'No' }]]);
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(service.logout('refresh-token')).rejects.toThrow(UnauthorizedException);
    });
  });

  // ─── requestReset ────────────────────────────────────────────────────────────

  describe('requestReset', () => {
    it('generates reset token', async () => {
      mockPool.query.mockResolvedValueOnce([{ affectedRows: 1 }]);

      const result = await service.requestReset('user@prosperglobal.org');

      expect(result.message).toBe('Reset token generated');
      expect(result.token).toBeDefined();
    });
  });

  // ─── resetPassword ───────────────────────────────────────────────────────────

  describe('resetPassword', () => {
    it('throws BadRequestException when user is not found', async () => {
      mockPool.query.mockResolvedValueOnce([[]]);

      await expect(
        service.resetPassword(mockUser as any, 'new-password'),
      ).rejects.toThrow(BadRequestException);
    });

    it('resets password successfully', async () => {
      mockPool.query
        .mockResolvedValueOnce([[{ id: 1 }]])          // user found with passChanged=0
        .mockResolvedValueOnce([{ affectedRows: 1 }]); // UPDATE

      (bcrypt.hash as jest.Mock).mockResolvedValue('new-hash');

      const result = await service.resetPassword(mockUser as any, 'new-password');

      expect(result).toEqual({ message: 'Password reset successful' });
    });
  });
});