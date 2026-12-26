import { Injectable } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/server';
import { prepareTool } from './tool';
import { ProfileTools } from './tools/profile.tools';

@Injectable()
export class McpService {
  private readonly tools: ReturnType<typeof prepareTool>[];

  constructor(profileTools: ProfileTools) {
    this.tools = [...profileTools.tools].map(prepareTool);
  }

  /** One server per request: sharing one would mix the answers of two people. */
  createServer(userId: string) {
    const server = new McpServer(
      { name: 'fintrack', version: '1.0.0' },
      { capabilities: { tools: { listChanged: false } } },
    );

    for (const { name, config, call } of this.tools) {
      server.registerTool(name, config, (input) => call(userId, input));
    }

    return server;
  }
}
