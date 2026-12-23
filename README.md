# Cleaning Link

Turns Airbnb bookings into cleaning days, gets Mark or Danielle to approve each one, texts the
shared group thread with the cleaner, publishes a calendar feed for Google Calendar / iCal / Skylight,
and tracks what the cleaner is owed.

No dependencies: Node.js 22.13 or newer only. Data lives in one SQLite file (`data/cleaning.db`).

## How it works

1. Every 30 minutes the app reads the Airbnb calendar export. Each guest checkout becomes a cleaning day.
   Owner blocks ("Not available") are ignored.
2. Mark and Danielle each get a text (and email, if set) with an approve/decline link. Whoever taps first wins.
3. Approving texts the group (Mark, Danielle, cleaner) a "CLEANING CONFIRMED" message and puts the cleaning
   on the shared calendar feed.
4. **Changes never text the group on their own.** If a confirmed cleaning moves or is cancelled (on Airbnb
   or by hand), the app drafts the group message and asks first. From the dashboard you see the draft right
   away and can edit it, send it, or skip it. If the change came from Airbnb, you get a text with a link to decide.
5. You can add cleaning days by hand, move them (drag on the calendar or pick a date), cancel them,
   or send the group a custom note.
6. The day after a cleaning it counts as cleaned. When the cleaner asks to be paid, enter her amount on the
   dashboard; it then shows as owed until you mark it paid (Venmo, Zelle, cash...). If you set a fixed
   `CLEANING_FEE` instead, it's owed automatically and you get a text with the running total.
7. Every cleaning shows its stages: Booked, Approval requested, Approved, Cleaner texted, Cleaned, Payment requested, Paid.
   The calendar shows each stay as a bar (11 AM checkout to 1 PM check-in), the open days to clean
   between stays, and same-day turnovers in red. Airbnb's link has no guest names, so you can type them in.
   Every message sent is listed at the bottom of the dashboard.

## Live screens

Open screens refresh on their own within a few seconds when something changes: a forwarded text confirms a cleaning, a payment comes in, Airbnb adds a stay, or the other person approves something. If you're typing or a dialog is open, a small "Something changed. Refresh" bar appears instead, so nothing you're entering is lost. The Airbnb check finding nothing new doesn't cause a refresh.

## Notes and to-dos

Texts from the group are saved as notes, each with its time and sender, and tied to the cleaning it's about
(a text on cleaning day or the two days after belongs to that cleaning; otherwise to the next one) and to the
stay before that cleaning. Notes about missing supplies ("not enough hand towels") become to-dos. Notes about
damage or mess are flagged under "Raise with Airbnb" on the To-do tab, with a link to that reservation.
Anything can be re-filed by hand, and texts from another thread can be pasted in on the Notes tab.

- With `GROUP_MODE=conversation`, every message in the group thread is captured (set up by `npm run setup-group`).
- With `GROUP_MODE=individual`, set the Twilio number's "A message comes in" webhook to `BASE_URL/twilio/sms`.
  Replies to the app's number are saved and passed on to the rest of the group.

## Lodging tax (South Lake Tahoe TOT)

The Taxes tab (`/taxes`) works out each quarter's City of South Lake Tahoe Transient Occupancy Tax return.
Airbnb doesn't collect this tax inside the city, so the owner files it by the 15th of the month after each quarter
(next business day if that's a weekend or holiday), even with no rentals.

- **Line 1 (gross rent)** is what guests paid: the quarter's rental income before Airbnb's host fee (the listing uses Airbnb's host-only fee, so guests pay no separate service fee) (income entries dated in the quarter,
  typed in or imported from Airbnb). Damage claims and other non-rent income aren't counted. Lines 5 and 6 are 10% and 2%.
- **Line 11 (nights per month)** comes from the stays on the calendar; your own stays aren't counted.
- Any number can be typed in by hand under "Change a number". Penalties and interest are added if it's late.
- **The city's PDF:** upload the form the city emails each quarter. The app reads its period, account number and PIN,
  and writes the numbers onto it (Open filled form). The original form is kept as is; the answers are added on top.
- **Online filing:** the quarter page links to southlaketahoe.hdlgov.com with Copy buttons for the account, PIN and each line.
- **Log it as paid** with the date, amount, confirmation number and receipt. It's added to Payments as a
  property & occupancy tax expense, and the form's "For your records" stub is filled in.
- **Gmail link (optional, set up once on the Taxes tab):** a Google Apps Script in the owner's own Gmail sends Airbnb's
  booking, payout and cancellation emails, and the city's quarterly TOT email, to `POST /airbnb/gmail?key=...` every hour.
  Each payout becomes an income entry (payout plus Airbnb's host fee = what the guest paid), booking emails fill in guest
  names, and the city's PDF is saved as that quarter's form. Monthly Airbnb uploads aren't needed. A monthly report row
  already imported for those dates is reduced so nothing counts twice; a later CSV import replaces the email rows.
- **Reminders** (push and text to the approvers) when a quarter's return is ready, a week before it's due, and on the
  due date, until it's logged as paid. Quarters before Oct–Dec 2026 show as "Not logged" rather than past due.

## Run it locally (test mode, nothing is really sent)

    cp .env.example .env      # fill in at least ADMIN_PASSWORD and AIRBNB_ICAL_URL
    npm run dev               # http://localhost:3000
    npm test

## Going live

1. **Airbnb link:** Airbnb > Listing > Availability > Connect calendars > Export calendar. Paste into `AIRBNB_ICAL_URL`.
2. **Texting:** a Twilio account with a US number (about $1.15/month plus about a cent per text; US numbers
   need A2P 10DLC registration). Put the SID, token and number in `.env` and set `DRY_RUN=0`.
   While testing, set `SMS_ONLY_TO` to your own number: real texts go only there and everyone
   else's are held and listed on the More tab. More > Texting has a "Send me a test text" button
   that reports delivery or explains the Twilio error.
   - `GROUP_MODE=individual` texts each person separately (simplest).
   - For one real group thread, run `npm run setup-group` once and set `GROUP_MODE=conversation`
     with the printed SID.
3. **Hosting:** on Render, choose New > Blueprint and pick this repo; `render.yaml` sets everything up
   (Starter plan, about $7/month, plus a 1 GB disk for the database). Enter the secret values when asked,
   and set `BASE_URL` to the Render address so links in texts work. Any always-on host with a disk also works.
4. **Calendar:** in Google Calendar, Other calendars > From URL, paste `BASE_URL/feed/FEED_TOKEN.ics`.
   Skylight then shows it through Google. Moves happen in this app, not in Google (the feed is read-only).

## Group text through your own phone (GROUP_MODE=phone)

No Twilio needed. Set `GROUP_MODE=phone` in Render and make sure APPROVERS and CLEANER have everyone's numbers.

- **Sending:** approving a cleaning, then tapping "Share to the group", opens the phone's Share menu with the text. Pick your group (named groups are listed there under Messages) and tap Send. It goes into your existing group thread from your own number. A link can't open a named (RCS) group, which is why this uses the Share menu. Every group text already needs your OK, so that tap is the OK.
- **Reading:** an automation app on Mark's phone (MacroDroid, free) forwards each group-text notification to `/phone/inbound?key=...`. The exact address and step-by-step setup are on the More tab. Forwarded texts become notes, supply notes become to-dos, and the cleaner's "yes" confirms the cleaning. If she says she can't make it and offers another day ("can't do the 4th, how about the 5th?"), the cleaning moves there and counts as confirmed, as long as that day is after the previous guests check out and no later than the next guests' check-in. If it doesn't fit, it stays put and you get a notification saying why. Nothing is texted to the group either way.
- Switch back to Twilio any time by setting `GROUP_MODE` to `individual` or `conversation`.

### Payments and photos from the group text

- The cleaner's "done" texts mark that cleaning cleaned, with the amount if she gives one ("All done, $140"). An owner's "paid" text ("Paid, sent on Venmo") marks what's owed as paid. A text that could fit more than one cleaning waits, and the app asks which cleaning it was about the next time someone opens it. Your own texts aren't forwarded by your phone, so mark your own payments in the app.
- Photos: the app is a share target. In Messages, select the cleaner's photos, tap Share and pick **Cleaning**, then confirm the cleaning. Each cleaning's page can share the photos through the phone's share menu (to Airbnb) or copy a private guest link (`/p/...`).
