import { Type } from 'class-transformer';
import {
  IsString,
  IsEmail,
  IsInt,
  IsNotEmpty,
  IsOptional,
} from 'class-validator';

export class UpdateEmployeeDto {
  @IsOptional()
  @IsNotEmpty()
  @IsString()
  firstName?: string;

  @IsOptional()
  @IsNotEmpty()
  @IsString()
  lastName?: string;

  @IsOptional()
  @IsNotEmpty()
  @IsString()
  designation?: string;

  @IsOptional()
  @IsNotEmpty()
  @IsInt()
  @Type(() => Number)
  staffId?: number;

  @IsOptional()
  @IsNotEmpty()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsNotEmpty()
  @IsString()
  locationId?: string;

  @IsOptional()
  @IsNotEmpty()
  @IsString()
  supervisorId?: string;

  // For staff whose real-world supervisor has no People Central record (or
  // has one but no login account) — lets that person review this
  // employee's leave requests by email alone. Only takes effect when
  // supervisorId is unset (see LeavesService.resolveEmailRecipients).
  @IsOptional()
  @IsNotEmpty()
  @IsString()
  externalSupervisorName?: string;

  @IsOptional()
  @IsNotEmpty()
  @IsEmail()
  externalSupervisorEmail?: string;

  @IsOptional()
  @IsNotEmpty()
  @IsString()
  programId?: string;

  @IsOptional()
  @IsNotEmpty()
  @IsString()
  departmentId?: string;

  @IsOptional()
  @IsNotEmpty()
  @IsString()
  countryId?: string;
}
