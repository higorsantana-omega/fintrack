import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import ActiveUserId from 'src/decorators/activeUserId.decorator';
import { AccessKeysService } from './access-keys.service';
import { CreateAccessKeyDto } from './dto/create-access-key.dto';

@Controller('access-keys')
export class AccessKeysController {
  constructor(private readonly accessKeysService: AccessKeysService) {}

  @Post()
  @Header('Cache-Control', 'no-store')
  create(
    @ActiveUserId() userId: string,
    @Body() createAccessKeyDto: CreateAccessKeyDto,
  ) {
    return this.accessKeysService.create(userId, createAccessKeyDto);
  }

  @Get()
  findAll(@ActiveUserId() userId: string) {
    return this.accessKeysService.findAllByUserId(userId);
  }

  @Delete(':accessKeyId')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @ActiveUserId() userId: string,
    @Param('accessKeyId', ParseUUIDPipe) accessKeyId: string,
  ) {
    return this.accessKeysService.remove(userId, accessKeyId);
  }
}
