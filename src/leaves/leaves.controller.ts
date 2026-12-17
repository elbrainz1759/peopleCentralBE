import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  ParseIntPipe,
  HttpCode,
  HttpStatus,
  Req,
  UploadedFile,
  UseInterceptors,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { LeavesService } from './leaves.service';
import { CreateLeaveDto } from './dto/create-leave.dto';
import { UpdateLeaveDto } from './dto/update-leave.dto';
import { CancelLeaveDto } from './dto/cancel-leave.dto';
import { LeaveActionDto } from './dto/leave-action.dto';
import { PaginationQueryDto } from './dto/pagination-query.dto';
import { RequestUser } from 'src/common/interfaces/request-user.interface';
import { Roles } from '../decorators/roles.decorator';
import { Public } from '../decorators/public.decorator';
import { ExternalReviewDto } from './dto/external-review.dto';
import type { Request } from 'express';
import multer from 'multer';

@Controller('leaves')
export class LeavesController {
  constructor(private readonly leavesService: LeavesService) {}

  // ---------------------------------------------------------------------------
  // POST /leaves
  // Multipart form-data: JSON fields + optional `document` PDF file.
  // ---------------------------------------------------------------------------
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(
    FileInterceptor('document', {
      storage: multer.memoryStorage(),
      limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
      fileFilter: (_req, file, cb) => {
        if (file.mimetype !== 'application/pdf') {
          return cb(
            new BadRequestException('Only PDF files are accepted'),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  create(
    @Body() dto: CreateLeaveDto,
    @Req() req: Request,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    const user = req.user as RequestUser;
    return this.leavesService.create(dto, user, file);
  }

  // ---------------------------------------------------------------------------
  // GET /leaves?page=1&limit=10&status=Pending&staffId=1
  // ---------------------------------------------------------------------------
  @Get()
  findAll(@Query() query: PaginationQueryDto, @Req() req: Request) {
    const user = req.user as RequestUser;
    return this.leavesService.findAll(query, user);
  }

  // ---------------------------------------------------------------------------
  // GET /leaves/balance-summary/:staffId — live available hours per leave
  // type, i.e. what a submission will actually be checked against (see
  // getBalanceSummaryForStaff() for why this differs from the raw ledger
  // returned by GET /leave-balances/staff/:staffId).
  // ---------------------------------------------------------------------------
  @Get('balance-summary/:staffId')
  getBalanceSummary(@Param('staffId', ParseIntPipe) staffId: number) {
    return this.leavesService.getBalanceSummaryForStaff(staffId);
  }

  // ---------------------------------------------------------------------------
  // GET /leaves/external-review/:token — read-only summary for the confirm
  // page an external (unregistered) supervisor lands on from their email
  // link. No auth — the token itself is the credential.
  // ---------------------------------------------------------------------------
  @Public()
  @Get('external-review/:token')
  getExternalReview(@Param('token') token: string) {
    return this.leavesService.getExternalReviewSummary(token);
  }

  // ---------------------------------------------------------------------------
  // POST /leaves/external-review/:token — the external supervisor's actual
  // approve/reject action.
  // ---------------------------------------------------------------------------
  @Public()
  @Post('external-review/:token')
  @HttpCode(HttpStatus.OK)
  async submitExternalReview(
    @Param('token') token: string,
    @Body() dto: ExternalReviewDto,
  ) {
    await this.leavesService.submitExternalReview(
      token,
      dto.action,
      dto.comments,
    );
    return { success: true };
  }

  // ---------------------------------------------------------------------------
  // GET /leaves/:id
  // ---------------------------------------------------------------------------
  @Get(':id')
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.leavesService.findOne(id);
  }

  // ---------------------------------------------------------------------------
  // GET /leaves/:id/cancellation
  // ---------------------------------------------------------------------------
  @Get(':id/cancellation')
  findCancellation(@Param('id', ParseIntPipe) id: number) {
    return this.leavesService.findCancellation(id);
  }

  // ---------------------------------------------------------------------------
  // PATCH /leaves/:id  (HR edit)
  // ---------------------------------------------------------------------------
  @Roles('HR', 'HR Lead', 'Superadmin')
  @Patch(':id')
  update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateLeaveDto) {
    return this.leavesService.update(id, dto.reason);
  }

  // ---------------------------------------------------------------------------
  // PATCH /leaves/:id/review  (Line Manager: Pending -> Reviewed / "Awaiting
  // HR", per the UI's own "Line Manager Approves" workflow step). Ownership
  // check lives in the service, same pattern as approve()/reject() — any
  // role can be this employee's supervisor; HR/HR Lead/Superadmin can act
  // on any supervisor's behalf.
  // ---------------------------------------------------------------------------
  @Patch(':id/review')
  review(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: LeaveActionDto,
    @Req() req: Request,
  ) {
    const user = req.user as RequestUser;
    return this.leavesService.review(id, user.email, user.role, dto.comments);
  }

  // ---------------------------------------------------------------------------
  // PATCH /leaves/:id/approve  (HR final sign-off: Reviewed -> Approved,
  // per the UI's "HR Finalises" workflow step — this is also where leave
  // balance is actually deducted, so it's deliberately HR/HR Lead/Superadmin
  // only, not an ownership check like the other two actions.)
  // ---------------------------------------------------------------------------
  @Roles('HR', 'HR Lead', 'Superadmin')
  @Patch(':id/approve')
  approve(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: LeaveActionDto,
    @Req() req: Request,
  ) {
    const user = req.user as RequestUser;
    return this.leavesService.approve(id, user.email, user.role, dto.comments);
  }

  // ---------------------------------------------------------------------------
  // PATCH /leaves/:id/reject  (HR or Supervisor)
  // ---------------------------------------------------------------------------
  @Patch(':id/reject')
  reject(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: LeaveActionDto,
    @Req() req: Request,
  ) {
    const user = req.user as RequestUser;
    return this.leavesService.reject(id, user.email, user.role, dto.comments);
  }

  // ---------------------------------------------------------------------------
  // PATCH /leaves/:id/cancel  (Staff self-service)
  // ---------------------------------------------------------------------------
  @Patch(':id/cancel')
  cancel(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CancelLeaveDto,
    @Req() req: Request,
  ) {
    const user = req.user as RequestUser;
    return this.leavesService.cancel(id, user.email, user.role, dto.reason);
  }
}
