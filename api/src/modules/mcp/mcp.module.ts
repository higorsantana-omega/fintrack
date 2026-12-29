import { Module } from '@nestjs/common';
import { BankAccountsModule } from '../bank-accounts/bank-accounts.module';
import { CardsModule } from '../cards/cards.module';
import { CategoriesModule } from '../categories/categories.module';
import { DebtsModule } from '../debts/debts.module';
import { GoalsModule } from '../goals/goals.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { UsersModule } from '../users/users.module';
import { WishlistModule } from '../wishlist/wishlist.module';
import { LinkedTransactionService } from './linked-transaction';
import { McpController } from './mcp.controller';
import { McpService } from './mcp.service';
import { AccountsTools } from './tools/accounts.tools';
import { BorrowersTools } from './tools/borrowers.tools';
import { CardPurchasesTools } from './tools/card-purchases.tools';
import { CardsTools } from './tools/cards.tools';
import { CategoriesTools } from './tools/categories.tools';
import { DebtsTools } from './tools/debts.tools';
import { DeleteRecordTools } from './tools/delete-record.tools';
import { GoalsTools } from './tools/goals.tools';
import { ProfileTools } from './tools/profile.tools';
import { RecurringChargesTools } from './tools/recurring-charges.tools';
import { RemindersTools } from './tools/reminders.tools';
import { TransactionsTools } from './tools/transactions.tools';
import { WishlistTools } from './tools/wishlist.tools';
import { WishlistPurchaseService } from './tools/wishlist-purchase';

@Module({
  imports: [
    UsersModule,
    BankAccountsModule,
    TransactionsModule,
    CategoriesModule,
    CardsModule,
    GoalsModule,
    DebtsModule,
    WishlistModule,
  ],
  controllers: [McpController],
  providers: [
    McpService,
    LinkedTransactionService,
    ProfileTools,
    AccountsTools,
    TransactionsTools,
    CategoriesTools,
    CardsTools,
    CardPurchasesTools,
    RecurringChargesTools,
    GoalsTools,
    DebtsTools,
    BorrowersTools,
    WishlistTools,
    WishlistPurchaseService,
    RemindersTools,
    DeleteRecordTools,
  ],
})
export class McpModule {}
