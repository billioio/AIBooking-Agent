# From zero to a booking link in LINE

Customers tap **your link in LINE** → a full-page AI chat opens → it checks **your Google Calendar** → the customer confirms →
the booking is **in your calendar**, the customer gets **Google Calendar's invitation**, and **you get an e-mail**.

Everything here is free to start: a Google account, a GitHub account, Render's free plan and (optionally) a free Google AI Studio key.
Plan about **45 minutes** the first time. The parts depend on each other in this order:

```
LINE message ──tap──▶ https://<your-app>.onrender.com/s/<shop>        the chat page (this project, on Render)
                                │ service, date, time
                                ▼
                     the app ──https + your secret──▶ your Google Apps Script (runs as you)
                                │                            ├─ reads when you are busy
                                │                            ├─ writes the booking into your calendar
                                ▼                            ├─ Google e-mails the customer the invitation
                      Gemini (optional AI)                   └─ e-mails you a notice
```

You need: the **Google account whose calendar is your appointment book**, a free **GitHub** account (a personal one), a free **Render**
account (sign in with GitHub; no card), and the **LINE** app. Open the project folder in a terminal for the commands below.

---

## Part 1: Your Google Calendar and Gmail become the booking system (10 minutes)

A small script runs **inside your own Google account**. It is the only thing that touches your calendar and your Gmail, and it works over
https, so it also works on free hosts that block e-mail ports. You do not need a Google Cloud project, a service account or an app password.

1. Sign in to Google with the account whose calendar customers should book into. **Use your own personal Gmail account**: a company or school Google Workspace account often does not let a script be opened
   by "Anyone", and a private shop's bookings should not sit in an employer's account. Open <https://script.google.com> → **New project**.
2. Delete the sample code in the editor. Open [`google-apps-script/Code.gs`](google-apps-script/Code.gs) from this project, copy **all** of it and paste it in.
3. **Make a secret**: `npm install && npm run build && npm run secret` prints one (any random text of 20+ characters works). In the pasted code, on the line `const SECRET = "PASTE-A-LONG-RANDOM-STRING-HERE";`
   near the top, replace only the text between the quotes with it. Keep a copy: you will paste the same text into Render.
4. **Turn on the Calendar service**: click ⚙ **Project Settings** → tick **Show "appsscript.json" manifest file in editor** → go back to **Editor**,
   open `appsscript.json` and replace its content with that of [`google-apps-script/appsscript.json`](google-apps-script/appsscript.json).
5. **Give the script permission**: in the toolbar choose the function **authorizeOnce** → **Run** → **Review permissions** → pick your account.
   Google may say *"Google hasn't verified this app"*: that is your own script. Click **Advanced → Go to … (unsafe) → Allow**.
   It asks to see and edit your calendars and to send e-mail as you. The log should end with `authorizeOnce ok`.
6. **Deploy it**: **Deploy → New deployment** → click the ⚙ next to *Select type* → **Web app** → **Execute as: Me**, **Who has access: Anyone** → **Deploy**.
   Copy the **Web app URL** (it ends in `/exec`).
7. **Check**: open that URL in a browser. It must show `{"ok":true,"service":"ai-booking-bridge","version":1}`. A Google sign-in page means *Who has access* is not *Anyone*.

> Changed the script later (even the secret)? **Deploy → Manage deployments → ✏ Edit → Version: New version → Deploy.** Until then the old version keeps running.
> Deployed twice by accident? Every *New deployment* makes a **new address**, and the old address keeps running the old code. Use only the newest one; the others can be archived in *Manage deployments*.

**Another calendar than your main one?** Create it in Google Calendar, then *Settings → that calendar → Integrate calendar → Calendar ID*. Put the ID into
`CALENDAR_IDS` in the script and into `calendarId` in your shop file (Part 3).
**Time zone:** in Google Calendar, *Settings → General → Time zone* should be your shop's own, so that all-day entries such as "closed today" block the right hours.

### Try it on your own computer first (recommended)

Open a terminal in the project folder. Every step says what you should see; if you see something else, look at the table below the steps.

1. **Create your private settings file** and open it: `cp .env.example .env`, then open **`.env`** in the editor.
   Not `.env.example`: that file is the empty template that goes to GitHub with the project, so it must never hold your URL or secret.
2. **Fill in exactly two lines** of `.env`. The text goes straight after the `=`, with no quotes and no spaces:

   ```
   APPS_SCRIPT_URL=https://script.google.com/macros/s/<long id>/exec
   APPS_SCRIPT_SECRET=<the same secret that is written into Code.gs>
   ```

   The URL is the **Web app URL** from Part 1, step 6. If you deployed more than once, use the **newest** one (*Deploy → Manage deployments*).
   **Leave every other line as it is.** In particular the lines that start with `GOOGLE_OAUTH_` and `GOOGLE_SERVICE_ACCOUNT_` stay **empty**: they belong to a different method.
3. **Build**: `npm install` (once, when there is no `node_modules` folder yet), then `npm run build`. You should see `build ok`. Run `npm run build` again whenever the project's files change.
4. **Check the connection**: `npm run doctor`. You should see these ticks and `All good.`:

   ```
   Google Calendar
     ✓ …: Apps Script bridge v1 as you@gmail.com, calendar primary (…)
   E-mail
     ✓ the shop's notice goes to you@gmail.com through the Apps Script bridge; each customer gets Google Calendar's own invitation
   All good.
   ```
5. **Write a test event**: `npm run doctor -- --create-test-event`. Open Google Calendar: a 15-minute `[測試]` event is there, two days ahead at 03:00. Delete it.
6. **Send a test invitation**: `npm run doctor -- --send-test friend@example.com`, with an address that is **not** your own account's (a second Gmail of yours, or a friend's): you are the organiser of the event, so Google would not invite you to it.
   Open that mailbox on a phone and tap **Yes**: the event appears in the phone's calendar. You also get a test notice in your own Gmail, with a sample **`booking.ics`** attached (once your script is up to date, see *Updating the script* below): open it on your phone and choose *Add to calendar* to see how every booking's file works. Delete the test events afterwards.
7. **Try the chat**: `npm start`, then open <http://127.0.0.1:8790> (in VS Code: ctrl-click the link, or forward port 8790 in the *Ports* tab). Book a time, fill in the card, **確認預約**,
   then look at your calendar, your Gmail and the invitation e-mail. To see your real shop instead of the sample shop, set `SHOPS_FILE=config/shops.deploy.json` in `.env` first.
   A server that is still running from before must be stopped first (Ctrl+C in its terminal): two servers cannot share port 8790.

| `doctor` or the server says | What it means and what to do |
| --- | --- |
| `GOOGLE_OAUTH_CLIENT_ID holds an Apps Script Web app URL`, or `GOOGLE_OAUTH_… must be set together` | One of the three `GOOGLE_OAUTH_…` lines has text. Delete everything after the `=` on all three (you do not need them). The URL belongs on the `APPS_SCRIPT_URL` line. |
| `APPS_SCRIPT_URL and APPS_SCRIPT_SECRET must be set together` | One of the two lines is empty: fill in both. |
| `APPS_SCRIPT_URL must be the Web app URL … (yours ends in /dev …)` | Use the address that ends in `/exec` from *Deploy → Manage deployments*, not the test address. |
| `answered unauthorized: the secret is not set` | This URL is an **older deployment**, made before the secret was in the code. Use the newest deployment's URL, or *Deploy → Manage deployments → ✏ → Version: New version*. |
| `answered unauthorized: the secret does not match` | The secret in `.env` differs from `SECRET` in `Code.gs` (look for a space or a missing character). After changing the script, deploy a **New version**. |
| `cannot reach the Apps Script web app … UND_ERR_CONNECT_TIMEOUT` (or `network error`) | This computer cannot reach Google directly. On an office network that means a proxy: see below. |

**On an office network?** When you reach the internet through a proxy, the app uses it by itself as long as your terminal has `HTTPS_PROXY` set (`echo $HTTPS_PROXY` shows it; curl, npm and git use the same variable).
`doctor` then says *calls to Google and the AI model go through the proxy …*. If your terminal has no such variable, add `HTTPS_PROXY=http://host:port` to `.env`. The proxy must let `script.google.com` and `script.googleusercontent.com` through.

### What every booking does, and how to never miss one

| Where | What happens by itself |
| --- | --- |
| **Your Google Calendar** | The event `一對一服務｜王小明` appears, with the customer's phone, e-mail and the booking code in its notes. Nothing to accept. |
| **Your Gmail** | A notice `新預約：一對一服務｜王小明｜12/5（週六） 14:00`. **Reply** goes straight to the customer. It carries the booking as **`booking.ics`**: tap it on your phone to add the booking to the phone's calendar, with a reminder (below). |
| **The customer** | Google Calendar's own invitation e-mail from you (Yes / No), plus *Add to Google Calendar* and *.ics* buttons in the chat. A customer who leaves the e-mail blank gets the buttons only, and the chat says so. |
| **Your phone's Calendar app** | Shows the event by itself when it is signed in to the same Google account as the script. With another account, set `OWNER_CALENDAR_EMAIL` (below): Google then invites that account to every booking, and the event reaches its calendar once you tap **Yes** in the invitation, or at once if you allow invitations (below). |

Three one-time settings make sure you notice it:

1. **Gmail filter**: Gmail → ⚙ **See all settings → Filters and Blocked Addresses → Create a new filter**. In *Subject* write `新預約 OR "New booking"` → **Create filter** →
   tick **Never send it to Spam**, **Always mark it as important** and **Apply the label** (new label *Bookings*).
2. **Phone alerts**: in the Gmail app turn on notifications for your account (*High priority only* is enough: the filter marks booking e-mails important).
3. **Calendar reminders**: in Google Calendar *Settings → your calendar → Event notifications*, add a notification (for example 30 minutes before).
   On an iPhone use the Google Calendar app, or add your Google account under *Settings → Calendar → Accounts*.

**Is the booking on your phone?** Every booking is written into the calendar of the Google account that runs the script, with or without a customer e-mail, so the Calendar app of a phone signed in to **that account** shows it by itself.

**Easiest, whatever Google accounts your phone has: `booking.ics` in the notice.** Google never e-mails an invitation to the account that owns the calendar, so the app sends you the booking as a calendar file instead, in the same e-mail as the notice (one e-mail, from your own Gmail to your own Gmail).
Open the notice in the Gmail app on your phone, tap **`booking.ics`** and choose **Add to calendar**: your phone's calendar app then asks where to put it, and the booking lands in the calendar you pick, with a reminder **60 minutes before** (change it with `REMINDER_MINUTES` in Render's *Environment*; `0` = no reminder in the file).
If the booking is already in your phone's calendar, ignore the file.
This needs the newest `Code.gs` in your script (*Updating the script*, below). Until then the notice comes without the file, and `npm run doctor` says *your Apps Script is older than this app*.
Try it without a customer: `npm run doctor -- --send-test you@gmail.com` also sends a test notice with a sample `booking.ics`.

If you would rather have the event arrive on its own, without tapping a file, there is a second way, for a phone that uses **another** Google account than the script: add the variable `OWNER_CALENDAR_EMAIL` with that Gmail address (Part 3, step 3; on your computer a line in `.env`; up to two addresses, comma separated).
Google Calendar then sends **that address** its own invitation for **every** booking, also when the customer leaves the e-mail blank: tap **Yes** on the phone and the booking is in its calendar. A customer who gives an e-mail is invited as before, and never sees your address.
Do not put the account that runs the script there while `calendarId` is `primary`: Google never invites the owner of a calendar to its own event, and the booking is in that calendar already. `npm run doctor` and Render's *Logs* tell you when that happens.
To see who is invited, run `npm run doctor`; `npm run doctor -- --send-test <that Gmail>` sends a test invitation to it.

**The invitation is in your Gmail, but the booking is not in the calendar or on the phone?** An invitation is only an e-mail until Google adds the event to a calendar. Google does that at once when that account's setting *Add invitations to my calendar* is **From everyone**, or is *Only if the sender is known* and the sender (the Gmail that runs your script) is already known to it.
With *When I respond to the invitation in email*, or an unknown sender, the event stays out of the calendar until you answer, and the phone shows only what is in the calendar. Fix it once:

1. **Answer the invitation.** In the e-mail tap **Yes**, or **I know the sender** if Gmail says *Unknown sender invitation*. This booking then appears (the phone may need a minute: pull down to refresh). After *I know the sender*, all later invitations from that sender are added by themselves.
2. **Or allow invitations for good**, on a computer. This is a **Google Calendar** setting; Gmail's own settings (⚙ → *See all settings*) do not have it. Open [calendar.google.com](https://calendar.google.com) (from Gmail: the nine-dots menu at the top right → **Calendar**), signed in to that Gmail → ⚙ **Settings** → **Settings** → **Event settings** → **Add invitations to my calendar** → **From everyone**.
   There is no Save button, and it applies to **new** invitations only: answer the one you already have with step 1
   ([Google's description](https://support.google.com/calendar/answer/13159188); a work or school account may not allow it). Adding the script's Gmail address to that account's Google Contacts also makes its invitations count as known.
   On an Android phone the same setting is in the Google Calendar app: ☰ **Menu → Settings → General → Adding invitations** ([Google's list of the app's settings](https://support.google.com/calendar/answer/6084644)).
3. **Make sure the phone shows that Google account's calendar.** Easiest: install the **Google Calendar** app and sign in with that Gmail. Otherwise iPhone: *Settings → Calendar → Accounts → Add Account → Google* (iOS 18: *Settings → Apps → Calendar → Calendar Accounts*); Android: *Settings → Accounts → Google → your Gmail → Account sync → Calendar* on, and tick the account in the calendar app.

Quick check: open calendar.google.com on a computer with that Gmail. Booking there but not on the phone: only step 3 is missing. Not there either: steps 1 and 2.

Limits you should know (Google's own, for a free Gmail account): 100 e-mail recipients per day for scripts (the app e-mails only you, once per booking) and 5,000 new events per day.
The script adds its own safety limits (60 invitations and 200 bookings per day: `MAX_INVITES_PER_DAY` and `MAX_EVENTS_PER_DAY` at the top of `Code.gs`), so a leaked secret cannot flood your calendar.
Every invited guest counts as one invitation: a booking uses two when the customer gave an e-mail and `OWNER_CALENDAR_EMAIL` is set, so 60 invitations cover about 30 such bookings a day.

### Updating the script

When `google-apps-script/Code.gs` in the project gains a new ability, `npm run doctor` (and Render's *Logs*) say *your Apps Script is older than this app*. Nothing breaks: the app only asks the script for what it says it can do, so the app and the script can be updated in any order.
Today the new ability is the `booking.ics` in your notice. Update the script once:

1. Open <https://script.google.com> → your project → **Code.gs**. **Copy these lines into a note first**, because the next step replaces them: `const SECRET = "…";` (it must stay the same text as `APPS_SCRIPT_SECRET` in Render) and, if you changed them, `CALENDAR_IDS` and `EXTRA_RECIPIENTS`.
2. Click into the editor, press **Ctrl+A**, and paste the whole of the project's [`google-apps-script/Code.gs`](google-apps-script/Code.gs) over it.
3. **Put your lines back**: the `SECRET`, and `CALENDAR_IDS` / `EXTRA_RECIPIENTS` if you had changed them. Press **Ctrl+S**. `appsscript.json` stays as it is, and the new code needs no new permission: attaching a file uses the permission to send e-mail that the script already has.
4. **Deploy → Manage deployments → ✏ Edit → Version: New version → Deploy.** Editing the deployment keeps its address, so `APPS_SCRIPT_URL` does not change.
5. **Check**: `npm run doctor` shows *every notice carries its booking as booking.ics*. The app notices the new script by itself: the next booking's notice carries the file (Render's *Logs* show the same line after the next restart).

Forgot step 3? `npm run doctor` says *the secret is not set* or *the secret does not match*: put the `SECRET` back and deploy a New version again.

---

## Part 2: The AI (optional, free to try)

Without it the chat still works: the built-in guided mode understands dates and times (and services, when the shop has more than one) in Traditional and Simplified Chinese and in English.
With it, customers can write anything.

1. Open <https://aistudio.google.com/apikey>, accept the terms and **Create API key**. Copy it.
2. In Render (Part 3) add the variable `LLM_API_KEY` with that key. `LLM_BASE_URL` (`https://generativelanguage.googleapis.com/v1beta/openai/`) and
   `LLM_MODEL` (`gemini-3.5-flash-lite`) are already in `render.yaml`. That model answers fast because Google's table gives it near-off thinking by default;
   `gemini-3.8-flash` is smarter but thinks first and needs several seconds per call (with it, also set `LLM_REASONING_EFFORT` to `low`). Model names change and not every model is free: on 2026-12-01 Google's
   [pricing page](https://ai.google.dev/gemini-api/docs/pricing) listed a free tier for `gemini-3.8-flash`, `gemini-3.5-flash-lite` and `gemini-4-hydrogen`,
   and none for `gemini-4-carbon`, `gemini-4-argon` and `gemini-4-neon`. Look there before you change the model.
3. On your computer the same three settings go into `.env`; `npm run doctor` shows whether the model is reachable.

**Already deployed with another model?** The model is set in `render.yaml` (the `LLM_MODEL` line): change it there and commit, and Render redeploys with it.
A value typed into Render's *Environment* tab would not last: Render resets what `render.yaml` defines at the next Blueprint sync. (`APPS_SCRIPT_URL`, `APPS_SCRIPT_SECRET` and `LLM_API_KEY` are not in `render.yaml`, so those stay.)

**When the AI is busy.** An `HTTP 503` from Google means *the service is temporarily overloaded* (Google's own error table). The chat does not make the customer wait for it:
all the AI calls for one message together get 25 seconds (`LLM_TURN_TIMEOUT_MS`), and when the AI fails that message is answered at once in guided mode, with a short note.
The AI then rests for a minute before it is tried again, so nobody waits for a service that is down. The reason of every failure is in Render's *Logs* tab (search for `AI service failed`).

Read this about the free tier: Google may **use the text customers type to improve its products, and people may read it**, so customers must not type personal data
(the chat page says so; the name, phone and e-mail you collect on the confirmation card are **never sent to the AI**). Some free keys first ask for a phone-QR check. For a real shop,
use the paid tier. The free tier has request limits shown in AI Studio; past them, or past `LLM_MAX_TURNS_PER_DAY` (400), the chat carries on in guided mode by itself.

---

## Part 3: Put it on the internet for free (Render), about 15 minutes

Render is the one free host that needs **no card**, deploys straight from GitHub and gives you an https address.

**1. Put the project on GitHub** (a **private** repository is fine; Render can read it).
Create an empty private repository on github.com, then in the project folder:

```bash
git init -b main
git config user.name  "Your Name"
git config user.email "<your-id>+<username>@users.noreply.github.com"   # GitHub > Settings > Emails shows it. Use NOT your company address: it is written into every commit
git add .
git commit -m "AI booking assistant"
git remote add origin https://github.com/<you>/my-booking-assistant.git
git push -u origin main
```

(`.gitignore` keeps your `.env`, `node_modules`, the local database and your pitch deck out of the repository. GitHub asks you to sign in: a personal access token or `gh auth login` works.
Without a terminal: on the repository page choose **Add file → Upload files** and drag the files in, a few folders at a time; one upload takes at most 100 files.)

**2. Create the service**: <https://dashboard.render.com> → sign in with GitHub → **New → Blueprint** → choose your repository → **Apply**.
Render builds the `Dockerfile` (3 to 6 minutes). When it says *Live*, the address is at the top of the service page: `https://ai-booking-….onrender.com`.
**Your booking link is that address plus `/s/guangying`.** It already works (with a demo calendar and the sample shop "光影小舖").

**3. Connect your calendar**: the service → **Environment** → **Add Environment Variable**:

| Name | Value |
| --- | --- |
| `APPS_SCRIPT_URL` | the Web app URL from Part 1 |
| `APPS_SCRIPT_SECRET` | the same secret that is in `Code.gs` |
| `LLM_API_KEY` | the AI Studio key (optional) |
| `OWNER_CALENDAR_EMAIL` | optional: the Gmail of the Calendar app on your phone, if it is not the account that runs the script (Part 1, *Is the booking on your phone?*) |

**Save, rebuild and deploy**. After about 2 minutes the pink *demo* notice on the page is gone: it is talking to your real calendar.

**4. Test like a customer** on your phone: open the link, type a date and a time (for example *明天下午 2 點 30 分*), fill in the card, **確認預約**. Look at your calendar, your Gmail and the invitation e-mail.

**5. Make it your shop**: on GitHub open `config/shops.deploy.json`, click the ✏ pencil, change it and **Commit**. Render redeploys by itself.

| Field | What it does |
| --- | --- |
| `id` | the end of the link: `/s/<id>` (lower-case letters, digits and `-`) |
| `name`, `nameEn`, `tagline`, `taglineEn` | shown on the page, in the e-mails and in LINE's link preview |
| `avatar`, `themeColor` | the emoji in the round picture, and the page's accent colour (`#rrggbb`) |
| `phone`, `address`, `countryCode` | shown on the card and in the menu; `886` is added to numbers typed like `0912 345 678` |
| `hours` | `{"default": ["10:00-20:00"], "mon": []}`: `mon` … `sun`; an empty list means closed |
| `services` | `id`, `name`, `nameEn`, `durationMinutes`, `price`, `priceEn`, `aliases` (other words customers use). **One service only?** See below |
| `starters` | optional: up to four cards on the first screen (`title`, `text`, `titleEn`, `textEn`). Tapping a card sends its `text` as the customer's message. Add `"info": true` for a card that only shows information: tapping it sends nothing |
| `calendarId` | `primary`, or the Calendar ID from Part 1 |
| `notifyEmail` | optional: who gets the notice; empty means the owner of the Google account |

**A shop with one service** (how `config/shops.deploy.json` is set up): list a single service under `services`. The assistant then never asks which service and does not look for one in what the customer writes, so customers only give a date and a time, and the first screen says so.
The card under the greeting is made from that service: `{"title": "服务与价格", "info": true}` shows `一對一服務・60 分鐘・NT$ 800`, taken from the service's `name`, `durationMinutes` and `price`, so it can never disagree with the booking.
To change the title, edit `title` (and `titleEn`); to change the line, edit the service. With more than one service the assistant asks which one again, and a card without `text` is not allowed.

Prefer not to touch GitHub? Put the same JSON into a Render environment variable called `SHOPS_JSON`; it wins over the file.

### What the free plan means (from Render's own documentation)

- It **falls asleep after 15 minutes without visitors**. The next customer waits **about a minute** (Render shows a loading page). A free uptime monitor that opens
  `https://<your address>/healthz` every 5 to 10 minutes keeps it awake: one always-on service fits inside the 750 free hours per month.
- When it sleeps or restarts, memory and the small local database are wiped. That is harmless: **your calendar is the source of truth**, running chats simply start again,
  and the settings you gave Render stay.
- Render says free instances are for trying things out, not for production. For real customers move to a paid plan (no sleeping) when you are ready.
- Render blocks outgoing e-mail ports on the free plan. Not a problem here: all e-mail goes through your Google script.

---

## Part 4: Put the link in LINE

Test first: send the link to yourself in LINE and tap it.

- **LINE Official Account** (LINE Official Account Manager): put the link in the **greeting message** (歡迎訊息), in a **rich menu** button with the action *Link* (網址; the label may have up to 20 characters),
  or in a **keyword auto-reply** (自動回應訊息: when someone writes `預約`, answer with the link).
  `npm run links` prints the address and a ready-to-paste Chinese message.
- **Personal LINE only**: send the link in a chat or a group, or turn it into a QR code with any free QR generator and print it for the shop window.
- LINE shows a preview card from the page. For a picture in it, set `logoUrl` (an https image) in the shop file.
- `?openExternalBrowser=1` at the end of the link makes LINE open the phone's own browser instead of its built-in one. The plain link works in both: the chat is smoother in LINE,
  while the browser is better for the *.ics* download.

---

## Part 5: Doing this for a customer (a shop with its own Gmail)

**The rule that decides everything:** one running app talks to **one Google account**, the one that runs the script behind `APPS_SCRIPT_URL` and `APPS_SCRIPT_SECRET`.
So every customer gets **their own script in their own Google account and their own copy of the app**. Their calendar, bookings and e-mails then stay in their own account
(your server only passes the details through: its small database holds booked time slots and masked addresses, never a name, a phone number or an e-mail),
and Google's daily limits are theirs, not shared with your other customers.

**Which Gmail?** Best a **new Gmail just for the shop's bookings** (for example `shopname.booking@gmail.com`) that is signed in to the owner's phone in the Google Calendar app:
every booking is then on the phone by itself, and `OWNER_CALENDAR_EMAIL` is not needed. The shop's customers see this address on the invitation, with the account's name
(Google Account → Personal info → Name: set it to the shop's name). A Google Workspace (company) account often does not let a script be opened by *Anyone* (Part 1, step 1).

| # | Do this | Where |
| --- | --- | --- |
| 1 | **The customer's script.** The account owner signs in, authorizes and deploys it themselves: do it together on a call, never ask for a password | Part 1, in *their* Google account. In the `Code.gs` you paste into *their* script editor (not the file in the repository: a secret is never committed) change `SECRET` (a new one: `npm run secret`), `CALENDAR_IDS` (`["primary"]`, or the ID of their calendar) and, only if the notice should also reach other people, `EXTRA_RECIPIENTS` (the same address then goes into `notifyEmail` in step 2). You get their Web app URL and their secret |
| 2 | **Their shop**: name, hours, services, cards | `config/shops.deploy.json` in their copy of the project (or `SHOPS_JSON` in Render): the table in Part 3, step 5. Also set `id` (the link name), `timezone`, `countryCode`, `language`, `phone`, `address`, `logoUrl`. **Delete the `demoBusy` block**: it only feeds the demo calendar |
| 3 | **Their app**: a Render service of its own | Part 3 again, with a new private GitHub repository holding a copy of the project (leave out `.env`, `node_modules`, `dist`, `data`). In `render.yaml` change `name:` to something like `ai-booking-shopname`. In Render → *Environment* set `APPS_SCRIPT_URL` and `APPS_SCRIPT_SECRET` (theirs), `LLM_API_KEY` (optional) and `OWNER_CALENDAR_EMAIL` (only if the owner's phone uses another Google account than the script) |
| 4 | **Their link in LINE** | Part 4: `https://<their service>.onrender.com/s/<id>`; `npm run links` prints the message |
| 5 | **Test together**, from a phone, as a customer | the event in their calendar and on their phone, the notice in their Gmail, the invitation (Part 1: *Is the booking on your phone?* and the three one-time settings) |

**Before real customers book**

- **Hosting**: Render's free plan sleeps after 15 minutes and is meant for trying things out (Part 3). Use a paid plan for every customer's service; the 750 free hours a month cover just one always-on service.
- **AI**: the free Gemini key may use what customers type to improve Google's products (Part 2). Use the paid tier, or leave `LLM_API_KEY` empty: the guided mode needs no key and is enough for a shop with one service.
- **Google's limits** are per Google account ([Google's quota table](https://developers.google.com/apps-script/guides/services/quotas), subject to change). A gmail.com account may send to 100 e-mail recipients a day from a script (the notice is one per booking and notice address) and create 5,000 events a day; Google Workspace allows 1,500 recipients and 10,000 events.
  The script's own caps, `MAX_INVITES_PER_DAY` (60) and `MAX_EVENTS_PER_DAY` (200) at the top of `Code.gs`, are enough for a small shop; raise them for a busy one.
- **Privacy**: the card asks for name, phone and e-mail, and the page says what they are used for (menu → *Privacy*; the texts are in `src/web/i18n.ts`). Give the customer a short privacy notice, and check the local rules (for example Taiwan's PIPA or Singapore's PDPA) before you take real bookings.
- **Languages and calendars**: the page speaks Traditional Chinese and English (customers may also type Simplified Chinese). The header label *AI 預約助理* and the other fixed texts are the same for every shop (`src/web/i18n.ts`).
  Availability comes from a **Google** calendar only: a shop on Outlook or iCloud needs a different connector, which is not built.

**Later, with many customers:** keep one repository and give each customer a Render service of its own (*New → Blueprint*, with *Blueprint Path* pointing to a copy of `render.yaml` that has its own `name:`).
Put everything that differs into that service's *Environment*: `SHOPS_JSON`, `APPS_SCRIPT_URL`, `APPS_SCRIPT_SECRET`. One push then updates every customer.
Serving several shops from **one** deployment works only through one Google account: each shop shares its calendar with that account (*Make changes to events*), you list the calendar IDs in `CALENDAR_IDS` and the notice addresses in `EXTRA_RECIPIENTS` (then deploy a New version) and add one entry per shop under `shops`.
All bookings, e-mails and limits then pass through that one account, and `OWNER_CALENDAR_EMAIL` is the same for every shop. That path has not been tested with real accounts; a script address and secret **per shop** inside one app is not built.

---

## Other free hosts (checked 2026-12-01 against their documentation)

| Host | Card needed | Notes |
| --- | --- | --- |
| **Render Free** | no | the one this guide uses; sleeps after 15 minutes |
| alwaysdata Free | no | Node 22 over SSH, 256 MB; "Idle time" can be turned off; European servers |
| Railway Free | no | USD 1 of usage a month: it sleeps and stops when that is spent |
| Koyeb, Fly.io, Northflank, Google Cloud Run | yes | not free without a card |
| Hugging Face Docker Spaces | yes | Docker Spaces need a paid plan now |

The `Dockerfile` runs on any of them; the app finds its own address on Render, Railway, Zeabur and Koyeb. Elsewhere set `PUBLIC_BASE_URL` (the https address), `NODE_ENV=production` and `BIND=0.0.0.0`.

## When something is wrong

| You see | Likely cause |
| --- | --- |
| The page still says *demo* after Part 3 | `APPS_SCRIPT_URL` or `APPS_SCRIPT_SECRET` missing in Render's Environment, or the deploy has not finished |
| The chat says it cannot read the shop's calendar | the script is not deployed as *Anyone*, or you changed it without a **New version**; run `npm run doctor` (table in Part 1: it lists the messages and their causes) |
| `the secret does not match` | the secret in `Code.gs` and in Render differ (look for spaces); deploy a new version after editing |
| No invitation reached the customer | check the spam folder; Google sends it from your address. Test with `npm run doctor -- --send-test you@gmail.com` |
| A booking is not on my phone | add it from the notice: open `booking.ics` in the e-mail on your phone and choose *Add to calendar* (Part 1, *Is the booking on your phone?*; needs the newest script, see *Updating the script*). To have it arrive by itself: the phone's Calendar app uses another Google account than the script, so add `OWNER_CALENDAR_EMAIL`. With the same account, open the app's settings and make sure that account's calendar is switched on. If the invitation e-mail arrived but the event did not: tap **Yes** in it, or allow invitations (Part 1, *The invitation is in your Gmail, but the booking is not in the calendar*) |
| The notice has no `booking.ics` | your script is older than the app: `npm run doctor` says so. Update it (Part 1, *Updating the script*) |
| The first tap after a quiet time takes a minute | Render's free plan waking up (see above) |
| `421` or *Misdirected Request* | the address you opened is not the service's own address; set `PUBLIC_BASE_URL` / `ALLOWED_HOSTS` |
| The AI does not answer, the chat is "guided" | no `LLM_API_KEY`, the free limit was reached, or the model name is wrong; `npm run doctor` shows which |
| The chat says *the AI assistant is busy* | Google's AI answered an error, often 503 (overloaded). Nothing is lost: that message was answered in guided mode, and the AI is tried again after a minute. The reason is in Render's *Logs* (search `AI service failed`). Try `LLM_MODEL=gemini-3.5-flash-lite` |

## What has and has not been tested

Tested here with automated tests, a simulated Google (the real `Code.gs` runs against a strict imitation of Google's services) and a real browser: the whole chat,
availability, taken slots and alternatives, booking, the invitations and notices, the web page in Chinese and English, light and dark. A container laid out like the last stage of the `Dockerfile` also served the page, passed its health check and took a booking.
Once, against a real Apps Script deployment of the owner's (through an office proxy): the status check and the reading of the real calendar's free times. Nothing was booked.

**Not tested** (it needs your accounts or a network that allows it): writing a booking into the real Google Calendar, Google's invitation e-mail, the notice in your Gmail (steps 5 to 7 above test these), how Gmail and your phone's calendar app open the notice's `booking.ics` (`npm run doctor -- --send-test` lets you try it), the real Gemini model,
a real LINE chat, a deployment on Render itself, and the `Dockerfile`'s `npm ci` step (the network used for testing cannot reach the npm registry from a container; Render's build can).
Do the checks in Part 1 and Part 3 step 4 before you give the link to anyone.
