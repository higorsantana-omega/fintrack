import { Injectable } from '@nestjs/common';
import { UsersService } from '../../users/users.service';
import { Tool } from '../tool';

@Injectable()
export class ProfileTools {
  constructor(private readonly usersService: UsersService) {}

  readonly tools: Tool[] = [
    {
      name: 'get_profile',
      title: 'Ver perfil',
      description:
        'Nome, e-mail e etapa da configuração inicial da pessoa dona deste fintrack. onboarding_step nulo quer dizer que não há configuração em andamento.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      run: async (userId) => {
        const { name, email, onboardingStep } =
          await this.usersService.getUserById(userId);

        return {
          status: 'done',
          name,
          email,
          onboarding_step: onboardingStep,
        };
      },
    },
  ];
}
