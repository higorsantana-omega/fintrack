import { All, Controller, Logger, Req, Res, UseGuards } from '@nestjs/common';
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
  private readonly logger = new Logger(McpController.name);

  constructor(private readonly mcpService: McpService) {}

  // Every method, so that the SDK answers 405 to GET and DELETE.
  @All()
  async handle(
    @ActiveUserId() userId: string,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    // The SDK quotes an address it cannot read: a key put there would go to the log.
    request.url = request.path;

    let cause: Error;
    const onerror = (error: Error) => (cause ??= error);
    const handler = createMcpHandler(
      () => this.mcpService.createServer(userId),
      { onerror },
    );

    await toNodeHandler(handler, { onerror })(request, response, request.body);

    // The SDK also reports what it refuses, in the words of the caller: only its own failures are logged.
    if (response.statusCode >= 500) {
      this.logger.error('MCP request failed', cause?.stack);
    }
  }
}
