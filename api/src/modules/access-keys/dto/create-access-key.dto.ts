import { IsNotEmpty, IsString, Matches } from 'class-validator';

export class CreateAccessKeyDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/\S/)
  name: string;
}
