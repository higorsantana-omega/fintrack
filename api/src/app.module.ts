import { Module } from '@nestjs/common';
import { UsersModule } from './modules/users/users.module';
import { DatabaseModule } from './database/database.module';
import { AuthModule } from './modules/auth/auth.module';
import { APP_GUARD } from '@nestjs/core';
import { AuthGuard } from './modules/auth/auth.guard';
import { CategoriesModule } from './modules/categories/categories.module';
import { BankAccountsModule } from './modules/bank-accounts/bank-accounts.module';
import { TransactionsModule } from './modules/transactions/transactions.module';
import { GoalsModule } from './modules/goals/goals.module';
import { CardsModule } from './modules/cards/cards.module';
import { DebtsModule } from './modules/debts/debts.module';
import { WishlistModule } from './modules/wishlist/wishlist.module';
import { AccessKeysModule } from './modules/access-keys/access-keys.module';
import { McpModule } from './modules/mcp/mcp.module';

@Module({
  imports: [
    UsersModule,
    DatabaseModule,
    AuthModule,
    CategoriesModule,
    BankAccountsModule,
    TransactionsModule,
    GoalsModule,
    CardsModule,
    DebtsModule,
    WishlistModule,
    AccessKeysModule,
    McpModule,
  ],
  controllers: [],
  providers: [
    {
      provide: APP_GUARD,
      useClass: AuthGuard,
    },
  ],
})
export class AppModule {}
