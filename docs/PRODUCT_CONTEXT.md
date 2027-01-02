# Money Flow Product Context

For the enabled local-first cohort, a financially clear expense with an unknown category opens review immediately without waiting for AI. Repeated descriptions can reuse a category backed by three explicit confirmations from that user's current history. This does not expand rollout or weaken financial review rules.

Money Flow is a Telegram-first personal finance tracker with an optional Mini App dashboard.
The product should feel simple, fast, and light: a user records expenses in the place where they already chat, then opens the dashboard only when they need a clearer budget picture.

## Product Promise

- A user can check a purchase on Home or ask the bot by text or voice. The result shows free money, reserve impact and a pace from tomorrow. The estimate creates no expense.
- A confirmed Telegram expense can fulfil a matching planned payment after the user's explicit choice. Repeating a purchase in the Mini App opens an editable draft for today.
- Ending travel mode sends a private Telegram summary for the recorded trip period. The pre-trip comparison requires seven tracked days.
- Home, History and Telegram reports let users move from a category total to the expenses for the same period. The empty-day reminder has a local time setting and advance payment notices are optional.

- Help a person understand where their money is going without turning tracking into a chore.
- Keep Telegram delivery failures separate from financial processing: retry the existing result without parsing or saving again, and never describe an already saved expense as unprocessed.
- Independent text expenses can parse concurrently, but saves and terminal replies follow admission order. A later ready result waits until the earlier result or controlled error has been finalized. Each result stays linked to its own input; commands, editing and other stateful actions preserve their order.
- Make expense capture quick through text, voice, and optional image evidence: a single bank-history screenshot, receipt, completed payment confirmation, or a short multi-image catch-up session that remains review-first.
- Travellers can name Indian or Indonesian rupees in an expense without changing the budget currency. Telegram shows currency codes with available flags when the country needs clarification.
- In Settings, someone moving from THB to USD on January 1–3 can start the dollar budget on January 1, including spending already recorded. They can also keep or schedule a February switch. From January 4 only February is available. December keeps its THB budget and purchases. An active INR trip continues to supply the input currency in January.
- Travel mode lets a user say “coffee 200” in India with INR as the input currency, keep a THB budget and see an estimated USD total for the full month. Ending the trip restores the usual input currency. Each person chooses when to enable or end a trip.
- Use confirmation before saving parsed expenses so the user stays in control.
- Keep the Mini App dashboard focused on budget state, recent movement, and immediate next actions.
- Allow simple one-off budget top-ups when extra money arrives during the month, without turning the product into income accounting.
- Send lightweight weekly and monthly Telegram report snapshots so the user can notice money movement without opening the Mini App.
- For a single saved expense, the Telegram HTML Widget opens the full category list and shows two spending bars and the month-end forecast. Tapping the name or amount starts a correction through the chat and refreshes the widget. Deleting requires confirmation and replies to the original capture when it is available. If the widget is unavailable, the text reply keeps the chat controls and shows the daily limit, monthly spending, planned payments, free balance and forecast in any budget currency.
- Remind users about an exact planned payment in Telegram and let them mark it paid, snooze its notification, or confirm disabling the plan without duplicating Mini App business rules.

## What It Is Not

- Not an accounting system.
- Not a back-office admin panel.
- Not a full financial planning suite.
- Not income accounting, salary planning, transfer tracking, or cashflow analytics.
- Not a place for complex savings-goal management unless explicitly requested.

## Experience Principles

- Reopening Quick Capture after a network error keeps the same submission for the same text. Once saving succeeds, the user can enter an identical expense intentionally.

- The main emotional goal is calm clarity: the user should understand money movement without overload.
- Dashboard screens should show budget state clearly and avoid visual noise.
- Settings groups the monthly budget with its currency, the optional second currency and the travel currency. Quick access, notifications, interface and personal data follow. Export and privacy open independently. Planned payments and reserve stay in Plan.
- New work should usually improve the current MVP flows before adding a new major surface.
- Evening empty-day reminders should feel gentle and easy to dismiss, with a clear opt-out.
- Planned-payment reminders should use explicit payment terminology, avoid competing with the empty-day reminder, and become inactive when Mini App already changed the underlying plan.
- Timezone settings should stay lightweight: show the current UTC offset and city, allow auto-detect, and keep the bundled runtime-valid IANA catalogue searchable without depending on a WebView API.
- Reports should feel calm and readable: meaningful sections, exact sums, no shame, and no double-counting.
- Image import is conservative: each JPEG/PNG image is analyzed independently, while a 15-minute catch-up session can gather several images before an explicit `Done`. It makes drafts for review and never treats extraction, a visible product price, or duplicate matching as an automatic financial fact.
- Shared catch-up text or voice is temporary request context, not a durable note: it disappears after `Done`, `Cancel`, expiry, or a process restart. The retained workflow is limited to safe session/import/candidate metadata and ordinary financial drafts.

## Product Analytics Boundaries

- Product analytics measures acquisition, onboarding, first `expense_saved`, meaningful activity, retention, habit, report engagement, and current reachability.
- New-user cohorts are anchored to `users.created_at`; a legacy user returning after analytics launch is not treated as newly joined.
- First-touch source is write-once. There is no attribution backfill for legacy accounts; a later valid entry may fill a missing source once.
- Deleted users cannot reconstruct acquisition or funnel history because personal event ownership is removed. Only an anonymous deletion count remains.
- Admin product and technical reports are operational tools, not end-user dashboard features.
