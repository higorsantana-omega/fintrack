import { Module } from '@nestjs/common';
import { UsersModule } from '../users/users.module';
import { McpController } from './mcp.controller';
import { McpService } from './mcp.service';
import { ProfileTools } from './tools/profile.tools';

@Module({
  imports: [UsersModule],
  controllers: [McpController],
  providers: [McpService, ProfileTools],
})
export class McpModule {}
