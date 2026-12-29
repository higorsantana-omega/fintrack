# Concepts

Shared domain vocabulary for this project — entities, named processes, and status concepts with project-specific meaning. Seeded with core domain vocabulary, then accretes as ce-compound captures and refreshes learnings; direct edits are fine. Glossary only, not a spec or catch-all.

## Credit cards

### Invoice
One month of a credit card, named after the month it is due, not the month its purchases were made.

The first installment of a purchase falls in the first invoice that closes after its day, except in a **Purchase in progress**, which starts at its **Anchor invoice**. A card may change its closing and due days, and invoices that already closed keep the days they had.

### Open invoice
The **Invoice** of a card that today's purchases fall in.

It moves on every closing, so anything a person says "for this month's invoice" is only true until the next one.

### Last closed invoice
The **Invoice** right before the **Open invoice**. Together they are the only two that still take a **Purchase in progress** or an adjustment of what was owed before the card entered fintrack.

### Purchase in progress
An installment purchase that was already being paid when it was recorded, so only the installments from the current one onward exist in fintrack.

It stores the number of the current installment together with its **Anchor invoice**. The number has no meaning without that invoice.

### Anchor invoice
The **Invoice** that holds the current installment of a **Purchase in progress** on the day it is recorded. It never changes afterwards.

### Recurring charge
A subscription charged to a card every month on the same day, or on the last day of a month too short for it.
*Avoid:* Subscription (in code)

Its charges are not created on the day they fall due, but when something next needs them, such as a read of the card or a cancellation. So whatever counts or totals card purchases has to record the charges that fell due first. Cancelling it keeps the charges already made.
