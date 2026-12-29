/** The tool that does what each route of the site does. */
const ROUTE_TOOLS: Record<string, string> = {
  'GET /users/me': 'get_profile',

  'GET /bank-accounts': 'list_bank_accounts',
  'POST /bank-accounts': 'save_bank_account',
  'PUT /bank-accounts/:bankAccountId': 'save_bank_account',
  'DELETE /bank-accounts/:bankAccountId': 'delete_record',

  'GET /transactions': 'list_transactions',
  'POST /transactions': 'save_transaction',
  'PUT /transactions/:transactionId': 'save_transaction',
  'DELETE /transactions/:transactionId': 'delete_record',

  'GET /categories': 'list_categories',
  'GET /categories/summary/:month': 'get_category_summary',
  'POST /categories': 'save_category',
  'PUT /categories/:categoryId': 'save_category',
  'DELETE /categories/:categoryId': 'delete_record',
  'PUT /categories/:categoryId/budget': 'set_category_budget',
  'DELETE /categories/:categoryId/budget': 'delete_record',
  'PUT /categories/:categoryId/budget/:month': 'set_category_budget',
  'DELETE /categories/:categoryId/budget/:month': 'delete_record',

  'GET /cards': 'get_cards',
  'GET /cards/summary': 'get_cards',
  'GET /cards/reminders': 'get_reminders',
  'GET /cards/:cardId': 'get_cards',
  'POST /cards': 'save_card',
  'PUT /cards/:cardId': 'save_card',
  'DELETE /cards/:cardId': 'delete_record',
  'POST /cards/:cardId/archive': 'archive_card',
  'POST /cards/:cardId/invoices/:month/payments': 'pay_card_invoice',
  'PUT /cards/:cardId/invoices/:month/opening-adjustment':
    'set_invoice_opening_adjustment',
  'POST /cards/:cardId/purchases': 'save_card_purchase',
  'PUT /cards/:cardId/purchases/:purchaseId': 'save_card_purchase',
  'DELETE /cards/:cardId/purchases/:purchaseId': 'delete_record',
  'POST /cards/:cardId/recurring-charges': 'save_recurring_charge',
  'PUT /cards/:cardId/recurring-charges/:recurringChargeId':
    'save_recurring_charge',
  'POST /cards/:cardId/recurring-charges/:recurringChargeId/cancel':
    'cancel_recurring_charge',

  'GET /goals': 'get_goals',
  'GET /goals/summary': 'get_goals',
  'GET /goals/reminders': 'get_reminders',
  'GET /goals/:goalId': 'get_goals',
  'POST /goals': 'save_goal',
  'PUT /goals/:goalId': 'save_goal',
  'DELETE /goals/:goalId': 'delete_record',
  'POST /goals/:goalId/contributions': 'add_goal_contribution',
  'POST /goals/:goalId/reminders/:month': 'resolve_goal_reminder',
  'POST /goals/:goalId/archive': 'archive_goal',

  'GET /debts': 'get_debts',
  'GET /debts/summary': 'get_debts',
  'GET /debts/reminders': 'get_reminders',
  'GET /debts/:debtId': 'get_debts',
  'POST /debts': 'save_debt',
  'PUT /debts/:debtId': 'save_debt',
  'PUT /debts/:debtId/expected-value': 'save_debt',
  'DELETE /debts/:debtId': 'delete_record',
  'POST /debts/:debtId/payments': 'pay_debt',

  'GET /borrowers': 'get_borrowers',
  'GET /borrowers/:borrowerId': 'get_borrowers',
  'POST /borrowers': 'save_borrower',
  'PUT /borrowers/:borrowerId': 'save_borrower',
  'DELETE /borrowers/:borrowerId': 'delete_record',
  'POST /borrowers/:borrowerId/movements': 'add_borrower_movement',

  'GET /wishlist/lists': 'get_wishlist',
  'POST /wishlist/lists': 'save_wishlist',
  'PUT /wishlist/lists/:listId': 'save_wishlist',
  'DELETE /wishlist/lists/:listId': 'delete_record',
  'GET /wishlist/items': 'get_wishlist',
  'POST /wishlist/items': 'save_wishlist_item',
  'PUT /wishlist/items/:itemId': 'save_wishlist_item',
  'DELETE /wishlist/items/:itemId': 'delete_record',
  'GET /wishlist/reminders': 'get_reminders',
  'POST /wishlist/items/:itemId/purchase': 'purchase_wishlist_item',
  'POST /wishlist/items/:itemId/give-up': 'set_wishlist_item_status',
  'POST /wishlist/items/:itemId/reactivate': 'set_wishlist_item_status',
  'POST /wishlist/items/:itemId/keep': 'set_wishlist_item_status',
  'POST /wishlist/items/:itemId/postpone': 'set_wishlist_item_status',
  'POST /wishlist/items/:itemId/links': 'save_wishlist_link',
  'PUT /wishlist/links/:linkId': 'save_wishlist_link',
  'DELETE /wishlist/links/:linkId': 'delete_record',
  'POST /wishlist/links/:linkId/prices': 'save_wishlist_link',
  'DELETE /wishlist/prices/:priceId': 'delete_record',
};

/** The routes that only the site uses, and why. */
const SITE_ONLY_ROUTES: Record<string, string> = {
  'POST /auth/signin': 'A password never goes through a conversation.',
  'POST /auth/signup': 'A password never goes through a conversation.',
  'PATCH /users/me/onboarding': 'It only moves the setup wizard of the site.',
  'DELETE /users/me/onboarding': 'It only moves the setup wizard of the site.',
  'GET /access-keys': 'An access key cannot manage access keys.',
  'POST /access-keys': 'An access key cannot manage access keys.',
  'DELETE /access-keys/:accessKeyId':
    'An access key cannot manage access keys.',
  'ALL /mcp': 'It is where the tools are called.',
};

/** What is wrong between the routes of the application and the tools, or nothing. */
export function findCoverageProblems(routes: string[], tools: string[]) {
  const mapped = Object.keys(ROUTE_TOOLS);
  const siteOnly = Object.keys(SITE_ONLY_ROUTES);

  return [
    ...routes
      .filter((route) => !mapped.includes(route) && !siteOnly.includes(route))
      .map((route) => `${route} has no tool`),
    ...mapped
      .filter((route) => siteOnly.includes(route))
      .map((route) => `${route} is in both lists`),
    ...[...mapped, ...siteOnly]
      .filter((route) => !routes.includes(route))
      .map((route) => `${route} does not exist`),
    ...mapped
      .filter((route) => !tools.includes(ROUTE_TOOLS[route]))
      .map((route) => `${route} points to ${ROUTE_TOOLS[route]}, not a tool`),
  ];
}
