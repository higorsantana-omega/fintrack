import { Module } from '@nestjs/common';
import { BankAccountsModule } from '../bank-accounts/bank-accounts.module';
import { CardsModule } from '../cards/cards.module';
import { CategoriesModule } from '../categories/categories.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { UsersModule } from '../users/users.module';
import { McpController } from './mcp.controller';
import { McpService } from './mcp.service';
import { AccountsTools } from './tools/accounts.tools';
import { CardsTools } from './tools/cards.tools';
import { CategoriesTools } from './tools/categories.tools';
import { ProfileTools } from './tools/profile.tools';
import { TransactionsTools } from './tools/transactions.tools';

@Module({
  imports: [
    UsersModule,
    BankAccountsModule,
    TransactionsModule,
    CategoriesModule,
    CardsModule,
  ],
  controllers: [McpController],
  providers: [
    McpService,
    ProfileTools,
    AccountsTools,
    TransactionsTools,
    CategoriesTools,
    CardsTools,
  ],
})
export class McpModule {}
