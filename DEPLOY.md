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

**Another calendar than your main one?** Create it in Google Calendar, then *Settings → that calendar → Integrate calendar → Calendar ID*. Put the ID into
`CALENDAR_IDS` in the script and into `calendarId` in your shop file (Part 3).

### Try it on your own computer first (recommended)

```bash
cp .env.example .env        # then fill in two lines:  APPS_SCRIPT_URL=…/exec   and   APPS_SCRIPT_SECRET=<your secret>
npm run build
npm run doctor -- --create-test-event          # a 15-minute "[測試]" event appears in your calendar
npm run doctor -- --send-test you@gmail.com    # Google e-mails an invitation to that address
npm start                                      # then open http://127.0.0.1:8790
```

If `doctor` cannot reach `script.google.com` from a company network, do this check from another network, or skip to Part 3 and read the Render logs.

### What every booking does, and how to never miss one

| Where | What happens by itself |
| --- | --- |
| **Your Google Calendar** | The event `剪髮｜王小明` appears, with the customer's phone, e-mail and the booking code in its notes. Nothing to accept. |
| **Your Gmail** | A notice `新預約：剪髮｜王小明｜12/5（週六） 14:00`. **Reply** goes straight to the customer. |
| **The customer** | Google Calendar's own invitation e-mail from you (Yes / No), plus *Add to Google Calendar* and *.ics* buttons in the chat. |

Three one-time settings make sure you notice it:

1. **Gmail filter**: Gmail → ⚙ **See all settings → Filters and Blocked Addresses → Create a new filter**. In *Subject* write `新預約 OR "New booking"` → **Create filter** →
   tick **Never send it to Spam**, **Always mark it as important** and **Apply the label** (new label *Bookings*).
2. **Phone alerts**: in the Gmail app turn on notifications for your account (*High priority only* is enough: the filter marks booking e-mails important).
3. **Calendar reminders**: in Google Calendar *Settings → your calendar → Event notifications*, add a notification (for example 30 minutes before).
   On an iPhone use the Google Calendar app, or add your Google account under *Settings → Calendar → Accounts*.

Limits you should know (Google's own, for a free Gmail account): 100 e-mail recipients per day for scripts (the app e-mails only you, once per booking) and 5,000 new events per day.
The script adds its own safety limits (60 invitations and 200 bookings per day: `MAX_INVITES_PER_DAY` and `MAX_EVENTS_PER_DAY` at the top of `Code.gs`), so a leaked secret cannot flood your calendar.

---

## Part 2: The AI (optional, free to try)

Without it the chat still works: the built-in guided mode understands the four starter questions, dates, times and services in Chinese and English.
With it, customers can write anything.

1. Open <https://aistudio.google.com/apikey>, accept the terms and **Create API key**. Copy it.
2. In Render (Part 3) add the variable `LLM_API_KEY` with that key. `LLM_BASE_URL` (`https://generativelanguage.googleapis.com/v1beta/openai/`) and
   `LLM_MODEL` (`gemini-3.8-flash`) are already in `render.yaml`. Model names change and not every model is free: on 2026-12-01 Google's
   [pricing page](https://ai.google.dev/gemini-api/docs/pricing) listed a free tier for `gemini-3.8-flash`, `gemini-3.5-flash-lite` and `gemini-4-hydrogen`,
   and none for `gemini-4-carbon`, `gemini-4-argon` and `gemini-4-neon`. Look there before you change the model.
3. On your computer the same three settings go into `.env`; `npm run doctor` shows whether the model is reachable.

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
**Your booking link is that address plus `/s/guangying`.** It already works (with a demo calendar and the sample shop "光影美髮").

**3. Connect your calendar**: the service → **Environment** → **Add Environment Variable**:

| Name | Value |
| --- | --- |
| `APPS_SCRIPT_URL` | the Web app URL from Part 1 |
| `APPS_SCRIPT_SECRET` | the same secret that is in `Code.gs` |
| `LLM_API_KEY` | the AI Studio key (optional) |

**Save, rebuild and deploy**. After about 2 minutes the pink *demo* notice on the page is gone: it is talking to your real calendar.

**4. Test like a customer** on your phone: open the link, tap **最快時段**, pick a time, fill in the card, **確認預約**. Look at your calendar, your Gmail and the invitation e-mail.

**5. Make it your shop**: on GitHub open `config/shops.deploy.json`, click the ✏ pencil, change it and **Commit**. Render redeploys by itself.

| Field | What it does |
| --- | --- |
| `id` | the end of the link: `/s/<id>` (lower-case letters, digits and `-`) |
| `name`, `nameEn`, `tagline`, `taglineEn` | shown on the page, in the e-mails and in LINE's link preview |
| `avatar`, `themeColor` | the emoji in the round picture, and the page's accent colour (`#rrggbb`) |
| `phone`, `address`, `countryCode` | shown on the card and in the menu; `886` is added to numbers typed like `0912 345 678` |
| `hours` | `{"default": ["10:00-20:00"], "mon": []}`: `mon` … `sun`; an empty list means closed |
| `services` | `id`, `name`, `nameEn`, `durationMinutes`, `price`, `priceEn`, `aliases` (other words customers use) |
| `starters` | optional: your own four cards on the first screen (`title`, `text`, `titleEn`, `textEn`) |
| `calendarId` | `primary`, or the Calendar ID from Part 1 |
| `notifyEmail` | optional: who gets the notice; empty means the owner of the Google account |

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
| The chat says it cannot read the shop's calendar | the script is not deployed as *Anyone*, or you changed it without a **New version**; run `npm run doctor` |
| `the secret does not match` | the secret in `Code.gs` and in Render differ (look for spaces); deploy a new version after editing |
| No invitation reached the customer | check the spam folder; Google sends it from your address. Test with `npm run doctor -- --send-test you@gmail.com` |
| The first tap after a quiet time takes a minute | Render's free plan waking up (see above) |
| `421` or *Misdirected Request* | the address you opened is not the service's own address; set `PUBLIC_BASE_URL` / `ALLOWED_HOSTS` |
| The AI does not answer, the chat is "guided" | no `LLM_API_KEY`, the free limit was reached, or the model name is wrong; `npm run doctor` shows which |

## What has and has not been tested

Tested here with automated tests, a simulated Google (the real `Code.gs` runs against a strict imitation of Google's services) and a real browser: the whole chat,
availability, taken slots and alternatives, booking, the invitations and notices, the web page in Chinese and English, light and dark. A container laid out like the last stage of the `Dockerfile` also served the page, passed its health check and took a booking.

**Not tested** (it needs your accounts or a network that allows it): the real Google Calendar and Gmail, the real Gemini model, a real LINE chat, a deployment on Render itself,
and the `Dockerfile`'s `npm ci` step (the network used for testing cannot reach the npm registry from a container; Render's build can).
Do the checks in Part 1 and Part 3 step 4 before you give the link to anyone.
