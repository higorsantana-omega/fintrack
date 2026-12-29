---
title: An edit to a purchase in progress is right on the day it is recorded and erases debt months later
date: 2026-12-26
category: logic-errors
module: MCP card tools
problem_type: logic_error
component: service_layer
symptoms:
  - Correcting the current installment of a purchase in progress three months after recording it leaves the card owing less than it should, or nothing
  - Every unit and end-to-end test passes, because each one edits on the same day it records
root_cause: logic_error
resolution_type: code_fix
severity: high
related_components:
  - testing_framework
tags: [credit-card, installments, invoices, mcp, fake-clock, model-based-test]
---

# An edit to a purchase in progress is right on the day it is recorded and erases debt months later

## Problem
`save_card_purchase` lets a person correct the number of the current installment ("the next one is 8"). The tool wrote that number next to the invoice stored when the purchase was recorded. Months later the two no longer refer to the same invoice, so the card lost installments that were still owed.

## Symptoms
- A purchase of 10 installments of R$ 200, recorded in March as number 4 in the April invoice, was corrected in June to "8 in the open invoice". The card then owed nothing, instead of R$ 200 in July, August and September.
- The whole suite was green. No test moved the clock between recording and editing.

## What Didn't Work
- **Trusting the preview.** The edit showed a preview before it saved, but the preview was calculated with the same wrong month, so it looked consistent.
- **Converting the number and stopping there.** The first fix subtracted the months between the stored invoice and the open one. It passed new tests written three months later and still broke another case. A number given for the last closed invoice, one month before the stored one, was accepted, and one installment disappeared. Before the fix, that input was refused.
- **Adding more examples by hand.** The first fix and its tests were written with the rule already in mind, so the tests covered only the months that rule had considered.

## Solution
`currentInstallment` in `CardPurchase` is only meaningful together with `anchorInvoiceMonth`: it is the number that falls in that invoice. `editPurchase` in `api/src/modules/mcp/tools/card-purchases.tools.ts` now works out which invoice the number sent refers to (`getNumberMonth`), moves it to the stored invoice, and refuses when the result would need an installment before that invoice.

```ts
const monthsLater = isAnchored
  ? getNumberMonth(input, purchase, openMonth) -
    getMonthKey(purchase.anchorInvoiceMonth)
  : 0;
const currentInstallment = hasNumber
  ? input.current_installment - monthsLater
  : purchase.currentInstallment;
```

That refusal returns the fields to record the purchase again, unless recording it again on the same card would drop installments from closed invoices: what was paid there would become credit, and what is overdue would be gone. The message then names those invoices and gives the number that fits the open one. Only the open and the last closed invoices take a purchase in progress, so a number given for an older invoice is moved forward to the last closed one, and the message says which installments stay out. When the installments have already ended there is nothing to return.

## Why This Works
The invoice of a purchase in progress never changes after it is recorded, but "the open invoice" moves every month. A number without its month is ambiguous as soon as one invoice closes. On the day of recording both invoices are usually the same, which is why the defect cannot show up in a test that never moves the clock.

A reviewer found the first defect by moving the clock by hand. A throwaway random check found the second, thanks to two properties the suite did not have:

- It generated seeded random stories: card closing and due days, months elapsed, card days changed in between, and numbers with and without a month.
- It compared each result with a separate model of the invoices and with what the site's own `GET /cards/:id` answered, never with the tool's reply.

## Prevention
- When a tool edits a record that stores a value relative to a date, test the edit after the date has moved. In the end-to-end suites, call `setNow` from `api/test/mcp/harness.ts` between recording and editing, and cross at least one invoice closing.
- Assert what the card owes in each invoice, not only that the reply says `done`.
- Test the months on both sides of the stored one: the last closed invoice, the open one, and one that has not opened.
- After changing invoice or installment rules, run a seeded random comparison against an independent model before trusting the examples. The cases to keep are the ones it finds. The permanent ones are in `api/test/mcp/cards.e2e-spec.ts`, under "corrects the number months later" and "records it again from the last closed invoice".
