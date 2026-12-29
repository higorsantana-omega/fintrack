import { Controller, Get, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from 'src/app.module';
import { AccessKeysRepository } from 'src/database/repositories/access-keys.repositories';
import { PrismaService } from 'src/database/prisma.service';
import { postMcp, readResult } from '../../../test/mcp/harness';
import { findCoverageProblems } from './route-coverage';

jest.mock('src/config/env', () => ({ env: { jwtSecret: 'test-secret' } }));

const READS = [
  'get_profile',
  'list_bank_accounts',
  'list_transactions',
  'list_categories',
  'get_category_summary',
  'get_spending',
  'get_cards',
  'get_goals',
  'get_debts',
  'get_borrowers',
  'get_wishlist',
  'get_reminders',
];

// The ones that always confirm, and the only one that deletes.
const DESTRUCTIVE = [
  'archive_card',
  'set_invoice_opening_adjustment',
  'cancel_recurring_charge',
  'archive_goal',
  'purchase_wishlist_item',
  'delete_record',
];

const CONFIRM_SOMETIMES = [
  'save_transaction',
  'save_card',
  'save_card_purchase',
  'save_debt',
];

const NEVER_CONFIRM = [
  'save_bank_account',
  'save_category',
  'set_category_budget',
  'pay_card_invoice',
  'save_recurring_charge',
  'save_goal',
  'add_goal_contribution',
  'resolve_goal_reminder',
  'pay_debt',
  'save_borrower',
  'add_borrower_movement',
  'save_wishlist',
  'save_wishlist_item',
  'set_wishlist_item_status',
  'save_wishlist_link',
];

@Controller('investments')
class NewController {
  @Get()
  findAll() {
    return [];
  }
}

describe('the published catalog', () => {
  let app: INestApplication;
  let tools: any[];

  const namesOf = (list: any[]) => list.map(({ name }) => name).sort();

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [NewController],
    })
      .overrideProvider(PrismaService)
      .useValue({})
      .overrideProvider(AccessKeysRepository)
      .useValue({ findOwnerByKeyHash: async () => ({ userId: 'user-1' }) })
      .compile();
    app = module.createNestApplication();
    await app.init();

    const response = await postMcp(app, 'tools/list')
      .auth(`fintrack_${'a'.repeat(64)}`, { type: 'bearer' })
      .expect(200);
    tools = readResult(response).tools;
  });

  afterAll(() => app.close());

  it('has the 37 approved tools, and no other', () => {
    expect(tools).toHaveLength(37);
    expect(namesOf(tools)).toEqual(
      [...READS, ...DESTRUCTIVE, ...CONFIRM_SOMETIMES, ...NEVER_CONFIRM].sort(),
    );
  });

  it('tells the reads and the destructive tools apart, and lets no client repeat a write', () => {
    expect(
      namesOf(tools.filter(({ annotations }) => annotations.readOnlyHint)),
    ).toEqual([...READS].sort());
    expect(
      namesOf(tools.filter(({ annotations }) => annotations.destructiveHint)),
    ).toEqual([...DESTRUCTIVE].sort());

    for (const { name, annotations } of tools) {
      expect([name, annotations]).toEqual([
        name,
        {
          readOnlyHint: expect.any(Boolean),
          destructiveHint: expect.any(Boolean),
        },
      ]);
    }
  });

  it('describes each tool and each field within what the clients show', () => {
    for (const { name, title, description, inputSchema } of tools) {
      const texts = Object.entries({
        title,
        description,
        ...Object.fromEntries(
          Object.entries<any>(inputSchema.properties).map(([field, schema]) => [
            `field ${field}`,
            schema.description,
          ]),
        ),
      });

      for (const [field, text] of texts) {
        expect([name, field, text]).toEqual([
          name,
          field,
          expect.stringMatching(/^\S[^]{0,2046}$/),
        ]);
      }
    }
  });

  it('takes one plain object, with no unknown field', () => {
    for (const { name, inputSchema } of tools) {
      expect([name, inputSchema]).toEqual([
        name,
        expect.objectContaining({
          type: 'object',
          additionalProperties: false,
        }),
      ]);
      for (const union of ['oneOf', 'anyOf', 'allOf']) {
        expect([name, inputSchema]).not.toEqual([
          name,
          expect.objectContaining({ [union]: expect.anything() }),
        ]);
      }
    }
  });

  it('takes a confirmation code only in the tools that show a preview', () => {
    expect(
      namesOf(
        tools.filter(
          ({ inputSchema }) => inputSchema.properties.confirmation_code,
        ),
      ),
    ).toEqual([...DESTRUCTIVE, ...CONFIRM_SOMETIMES].sort());
  });

  // Claude on the web reads the descriptions only, never the instructions.
  it('says in save_transaction what the fintrack does not do', () => {
    const { description } = tools.find(
      ({ name }) => name === 'save_transaction',
    );
    expect(description).toContain('não tem transferência');
    expect(description).toContain('conta fixa');
  });

  it('says in delete_record when to ask the person', () => {
    const { description } = tools.find(({ name }) => name === 'delete_record');
    expect(description).toMatch(/"Apaga o último".*pergunte qual/);
    expect(description).toMatch(/volta uma prévia.*espere a pessoa responder/);
  });

  describe('against the routes of the application', () => {
    const NEW_ROUTE = 'GET /investments';
    let routes: string[];
    let names: string[];

    beforeAll(() => {
      const { stack } = app.getHttpAdapter().getInstance()._router;
      routes = stack.flatMap(({ route }) => {
        if (!route) return [];
        const methods = Object.keys(route.methods);

        return methods.length > 1
          ? `ALL ${route.path}`
          : `${methods[0].toUpperCase()} ${route.path}`;
      });
      names = namesOf(tools);
    });

    it('reaches every one of them, and fails for a new one', () => {
      expect(routes).toContain(NEW_ROUTE);
      expect(findCoverageProblems(routes, names)).toEqual([
        `${NEW_ROUTE} has no tool`,
      ]);
    });

    it('fails for a route that is gone and for a tool that does not exist', () => {
      const known = routes.filter((route) => route !== NEW_ROUTE);

      expect(findCoverageProblems(known, names)).toEqual([]);
      expect(
        findCoverageProblems(
          known.filter((route) => route !== 'GET /cards'),
          names,
        ),
      ).toEqual(['GET /cards does not exist']);
      expect(
        findCoverageProblems(
          known,
          names.filter((name) => name !== 'get_profile'),
        ),
      ).toEqual(['GET /users/me points to get_profile, not a tool']);
    });
  });
});
