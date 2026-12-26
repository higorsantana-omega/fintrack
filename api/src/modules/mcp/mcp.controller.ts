import { All, Controller, Req, Res, UseGuards } from '@nestjs/common';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { Request, Response } from 'express';
import ActiveUserId from 'src/decorators/activeUserId.decorator';
import isPublic from 'src/decorators/isPublic.decorator';
import { McpKeyGuard } from './mcp-key.guard';
import { McpService } from './mcp.service';

// Public only to the site's login guard: the key guard takes its place.
@Controller('mcp')
@isPublic()
@UseGuards(McpKeyGuard)
export class McpController {
  constructor(private readonly mcpService: McpService) {}

  // Every method, so that the SDK answers 405 to GET and DELETE.
  @All()
  handle(
    @ActiveUserId() userId: string,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const handler = createMcpHandler(() =>
      this.mcpService.createServer(userId),
    );

    return toNodeHandler(handler)(request, response, request.body);
  }
}
