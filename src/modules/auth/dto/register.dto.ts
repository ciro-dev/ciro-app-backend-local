import {
  IsString,
  IsNotEmpty,
  IsOptional,
  MinLength,
  IsEmail,
  ValidateIf,
} from 'class-validator';

export class RegisterDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @ValidateIf((o: RegisterDto) => !o.email)
  @IsString()
  @IsNotEmpty()
  phoneNumber?: string;

  @ValidateIf((o: RegisterDto) => !o.phoneNumber)
  @IsEmail()
  @IsOptional()
  email?: string;

  @IsString()
  @MinLength(6)
  password: string;
}
