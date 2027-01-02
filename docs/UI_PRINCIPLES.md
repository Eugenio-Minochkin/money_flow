# Money Flow UI Principles

Money Flow UI should feel light and direct. Favor quick comprehension over dense configuration.

Category-only uncertainty in the enabled local-first cohort should show the existing review controls immediately. Do not make users wait for a category guess or silently accept an unknown category. A personal category hint reuses the ordinary saved/review presentation.

Independent text captures may finish parsing out of arrival order, but saves and terminal replies must follow admission order. Keep each loader/result tied to its source message; a ready second capture must not show a saved confirmation before the first capture finishes or receives a controlled error.

Telegram capture replies must reflect the saved financial state: a delivery failure after saving retries the saved result and must not invite the user to resend an already saved expense.

In the Telegram HTML Widget for one saved expense, place the saved badge above the name and highlight the amount in a green pill. Fit the name and amount on one line when space allows. Each editable value opens its prompt in chat. Show categories as one wrapping list with the current choice marked. Use the Mini App's category icons in the list and beside the selected category when collapsed. Give day and month separate blocks with spending, limits, remaining amounts, and percentages when a limit is set. Keep the forecast collapsed by default and use the same disclosure icon for it and the category. Keep text legible in both themes. Center the delete button and its confirmation actions. Use the shared deletion notice with the trash icon after confirming. If the widget cannot be sent or Telegram explicitly rejects it, show the classic saved summary with the category, edit, delete, and Mini App buttons.

In the classic text reply, keep Today, Month and Forecast visible whenever budget data is available. If the display currency matches the budget currency, omit only the duplicate monthly estimate.

## Dashboard

- Home keeps the daily balance, calculation disclosure, purchase estimate and a session-only mask for displayed balances in the same card. The mask is for visual discretion. Editors and explicit calculations still show amounts. Omit duplicate amounts in the same currency.
- Show forecast risk to the reserve even when projected spending fits the overall budget. Keep the first-expense example actionable and explain unresolved currency in the collapsed draft queue.
- Keep quick entry scrollable between Telegram controls and the bottom safe area. Show separate counts for drafts and expenses, and subtotal by original currency when a single total would be misleading.
- Previous month and category drilldowns retain the relevant period. Keep filters for currency, category and type together. Recovery failures have a separate retry and cannot hide saved expenses.

- Keep the dashboard compact.
- Align the first card on Dashboard, History, Plan and Settings directly below the shared Telegram-safe top padding. Apply extra spacing only between cards.
- Show budget state clearly before adding secondary analytics.
- Keep the hero state, amount, progress, and decorative ribbon synchronized. Distinguish a daily overrun, a monthly budget overrun, and a shortfall after scheduled payments.
- Keep the three recent-expense rows directly editable, with the section action opening full History.
- Keep History primarily a compact searchable transaction list: quick periods fit without horizontal scrolling, custom dates stay a separate action, and period analytics is collapsed by default and follows the currently displayed results. Expense rows are one tappable surface with the shared category avatar and no permanent edit/delete button row.
- History search has a visible submit action and supports the keyboard search action. Show localized loading and retryable error feedback beside the results; keep previous rows, totals, and analytics hidden until the latest queued request finishes. History read errors must not replace Dashboard content.
- On narrow screens, keep the Budget and plan metrics in the reference 2-by-2 grid with equal card widths and equal heights within each row. The weekly metric keeps its weekly remainder even when the month has no free money, with a separate warning for the monthly constraint.
- Avoid visual noise that makes the user hunt for the current money state.
- Empty, loading, and error states should be consistent across dashboard sections.
- Make the Dashboard usable before fetching History. History loads on first entry to its tab (or for an explicit History deep link) and must not delay the initial budget view.
- Keep unresolved expense recovery in one compact Dashboard disclosure: show the total tail, split it into immediately safe and review-required counts, make the safe batch action primary, and keep ambiguous drafts reachable through the existing History review flow. Hide actions whose count is zero.

## Settings

- Group the monthly budget and currencies in one card. Show the budget unit beside the amount and keep the second-currency switch inside its picker. Explain travel currency with an example using the selected currency. Keep the default visible in Quick Capture and in a dashboard shortcut that opens the picker with an explicit End trip action. Put the full-month estimate with the budget figures.
- Siri setup shows whether the key is active. Installation is confirmed on the iPhone. Discard an invalid preparation, allow a fresh setup, and keep a retry for uncertain network outcomes. Closing the sheet clears the temporary key even if preparation finishes later.
- Settings must not feel like an admin panel.
- Use compact or collapsible sections for secondary settings.
- Keep high-frequency settings easy to scan and low-frequency settings tucked away.
- Save low-risk selects and toggles after an intentional change without a global Settings submit step; serialize writes and restore the last confirmed value after an error.
- Keep a budget currency preview outside the settings autosave queue. Show the local date and timezone, both budgets with ISO codes, the rate, and what happens to plans, limits, top-ups and reserves. Put the editable amount on the confirmation button and keep cancellation visible after a reload.
- On days 1–3, offer this month first when eligible and let the user choose next month. Explain when only next month is available. Preview converted spending and top-ups before an immediate switch. When moving a scheduled switch forward, reuse the confirmed amount and explain that the new confirmation replaces the schedule.
- Require explicit old-to-new confirmation for the regular monthly budget, while keeping the current-month override as a separate flow.
- Keep the custom display currency reversible: following the base currency must not erase a previously selected secondary currency. A blocked regular-budget change must explain the calculated minimum rather than show the generic Settings autosave error.
- Keep account deletion collapsed by default and preserve every existing destructive confirmation step after disclosure.

## Editing

- In both draft editors, an ambiguous currency starts with “Choose a currency”. Offer only the recognized candidates and require a choice before confirmation.

- Edit saved expenses and active planned payments in the shared modal shell over the screen where editing started. Closing, saving, or deleting must not switch tabs, reset History filters, or discard the user's scroll position.
- Keep expense Save and confirmed Delete actions inside the modal. Use the modal header close control for cancel without saving instead of a redundant footer Close action.
- On narrow screens, keep the page behind the modal inert and fixed. Size the modal to its content and center it within the Telegram-safe usable area; when a form reaches the safe maximum height, let its body scroll while the header and actions remain inside the content-safe-area, fullscreen-control, and device-safe-area bounds.
- In planned-payment edit mode, keep only Save and confirmed Disable inside the modal; Reset and footer Close belong only to create/recreate flows, while the header close control cancels editing.

## Planned Payments

- Place overdue obligations before upcoming payments, show local relative dates, and collapse groups of three or more paid plans. Require category selection on creation. A committed payment stays acknowledged even if refreshing the screen fails.

- Use the same category avatar, amount hierarchy, radius, and compact density as expense rows. The information surface opens the shared editor; Pay remains a separate direct primary action.
- Always show a text status in addition to color. Paid is positive, future unpaid is a softer warning, and overdue unpaid gets the strongest danger treatment; recurring progress remains explicit.
- For fully paid plans show the status once in place of Pay. Expand the menu inside the card so Undo and Disable remain reachable on the last payment.
- Keep the reserve fields and save action together with the reserve summary. Show the budget currency next to the amount. Give long payment fields their own row on narrow screens.

## Planned Payment Archive

- Keep disabled plans collapsed by default and load archive data only after the user expands it. Do not add archive rows to the main dashboard response.
- Archive rows are read-only. Their only action is `Create again`; do not expose edit, Pay, delete, or restore controls.
- Show explicit loading, empty, retryable error, and loaded states without blocking the active plan list.
- Recreate is an explicit form mode with a user-local `Start counting from` date. A successful creation closes the form before refresh; a refresh failure shows a warning without inviting a duplicate submit.
- On narrow screens, long descriptions, large amounts, metadata, and the action button wrap within the card without horizontal scrolling or clipping.

## Telegram Planned Payment Reminder

- Use one card per exact occurrence with explicit `planned payment` wording in RU and EN.
- Pay, snooze, disable, and Mini App actions stay on separate rows. Disable requires a confirmation step.
- After payment, reuse the common saved-expense summary and show only the primary Mini App button; do not expose ordinary expense edit or delete controls.

## Responsive Behavior

- Support both small and large iPhone screens, including iPhone 11 and iPhone 14 Pro.
- Request Telegram fullscreen only on mobile client platforms; desktop and web clients should stay in their native compact Mini App shell.
- Keep `html`, `body`, the scrolling surface, and Telegram WebView background synchronized with the selected theme so iOS rubber-band areas continue the app surface.
- In fullscreen, start below the Telegram controls and let cards fade under the header during scrolling. Keep obscured controls out of the tap area and scroll focused fields into view below the header. Keep the bottom tabs fixed above the device inset even when Telegram reports a zero content inset. Start a different tab at the top and preserve the current position across editing.
- Tab swipes are interactive: the current and adjacent pages follow a confirmed horizontal drag and snap only after release. Preserve vertical scrolling, form/editor/modal guards, edge resistance, and the existing tab loading/state lifecycle.
- Check that cards, buttons, labels, and amounts do not overlap on narrow screens.
- Russian and English interface text should sound natural, simple, and human. Check dashboard changes at 375, 390, and 430 CSS pixels, including long English labels.
- Acknowledge the Telegram shell before the main module graph evaluates; keep the early bootstrap visual-free and let the main app own safe-area, theme, fullscreen, and interaction listeners exactly once.
- Discover CSS and the root module in the document head so their downloads overlap the Telegram SDK wait; preloading must not execute app code before Telegram acknowledgement.
