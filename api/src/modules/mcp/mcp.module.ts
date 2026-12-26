import { Module } from '@nestjs/common';
import { BankAccountsModule } from '../bank-accounts/bank-accounts.module';
import { CardsModule } from '../cards/cards.module';
import { CategoriesModule } from '../categories/categories.module';
import { DebtsModule } from '../debts/debts.module';
import { GoalsModule } from '../goals/goals.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { UsersModule } from '../users/users.module';
import { McpController } from './mcp.controller';
import { McpService } from './mcp.service';
import { AccountsTools } from './tools/accounts.tools';
import { BorrowersTools } from './tools/borrowers.tools';
import { CardsTools } from './tools/cards.tools';
import { CategoriesTools } from './tools/categories.tools';
import { DebtsTools } from './tools/debts.tools';
import { GoalsTools } from './tools/goals.tools';
import { ProfileTools } from './tools/profile.tools';
import { TransactionsTools } from './tools/transactions.tools';

@Module({
  imports: [
    UsersModule,
    BankAccountsModule,
    TransactionsModule,
    CategoriesModule,
    CardsModule,
    GoalsModule,
    DebtsModule,
  ],
  controllers: [McpController],
  providers: [
    McpService,
    ProfileTools,
    AccountsTools,
    TransactionsTools,
    CategoriesTools,
    CardsTools,
    GoalsTools,
    DebtsTools,
    BorrowersTools,
  ],
})
export class McpModule {}
