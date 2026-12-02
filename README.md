# AI booking assistant for shops: LINE link → AI chat → Google Calendar → Gmail

A shop pastes **one link** into LINE. The customer taps it and gets a full-page AI chat (like ChatGPT). They ask for a **service** and a time;
the assistant checks the **shop's Google Calendar**, books a free slot or suggests other free ones, and the booking lands in the shop's calendar,
the customer's phone calendar (Google's own invitation) and the owner's Gmail.

> **Want a public link to put in LINE?** Follow **[DEPLOY.md](DEPLOY.md)**: Google Calendar and Gmail setup, a free host, the AI key and LINE, step by step (about 45 minutes, free).

```
 LINE (greeting, menu, QR or a chat)       this app                                      your Google account
 ───────────────────────────────────     ──────────────────────────────────────      ───────────────────────────────
 1  customer opens LINE
 2  taps the shop's link  ──────────────▶  /s/<shop>   full-page chat (中文 / English)
 3                                         four starter cards, then free text
 4  "最快什麼時候可以染髮？"  ───────────▶  AI model (or built-in guided mode)
                                           service length + opening hours  ─────────▶  Apps Script: when are you busy?
 5  free → confirm card                    free: card ▸ name, phone, e-mail ▸ Confirm
    taken → nearest free slots             taken: suggests free slots ▸ customer picks one ▸ Confirm
 6                                         write the booking  ──────────────────────▶  your Google Calendar
                                                                                        Google e-mails the customer the invitation
                                           notice with the customer's details  ─────▶  your Gmail
```

| You get | How |
| --- | --- |
| **A link per shop** | `https://your-host/s/<shop id>`, with a LINE-friendly preview (shop name, description, picture). `npm run links` prints it with a ready-to-paste LINE message |
| **A ChatGPT-style page** | a greeting (by name for returning customers), four tap-able starter cards (a specific time, the soonest time, the weekend, services and prices), a menu, light/dark, Traditional Chinese and English |
| **Availability from your Google Calendar** | free/busy of the calendar + opening hours + the length of the chosen service. Anything you put in the calendar by hand blocks the time |
| **Suggestions when a time is taken** | the nearest free times that day; if the day is full, the next days that have room; "the soonest", "this weekend afternoon" and "evening" are understood |
| **An AI that books, safely** | any OpenAI-compatible model with tool calling (Google's free Gemini works), or **guided mode** without any AI key. The model only *proposes*: the customer confirms on a card |
| **Contact details never reach the AI** | name, phone and e-mail are typed into the card and go straight to the booking. The model sees "booked, code BK-…" and nothing else |
| **Booking → calendars and e-mail** | the event in your Google Calendar; Google's own invitation to the customer; a notice in your Gmail (reply goes to the customer); *Add to Google Calendar* and *.ics* buttons in the chat |
| **No double booking** | one booking at a time per shop, a fresh calendar read right before writing, a slot hold in a ledger, and an idempotent calendar event: a retry can never book twice |
| **Works without any account** | demo calendar + demo e-mail (`.eml` files): you can try everything in two minutes |

## Quick start (no keys, no accounts)

Prerequisite: **Node.js 22.13+**.

```bash
cd ai-booking-chatbot
npm install
npm start                 # builds, then serves http://127.0.0.1:8790
```

Open <http://127.0.0.1:8790> (over SSH/VS Code: forward port **8790**). You get the built-in sample salon with a **demo calendar** (the page says 示範 / demo:
bookings are not written to Google) and **demo e-mail** (invites are saved in `data/outbox/`). Tap a starter card, or try *"我想預約明天下午三點剪髮"*.
Tomorrow 14:00-17:00 is pre-filled as busy, so you will see a taken time and the suggestions.

```bash
npm run links             # the shop's link and a LINE message to paste
npm run doctor            # checks the shops file, the calendar, the AI model and the mail
npm run secret            # a fresh random secret (for APPS_SCRIPT_SECRET)
```

## The shop file

`config/shops.json` (copy `config/shops.example.json`; `SHOPS_FILE=path` or `SHOPS_JSON='{…}'` override it). The Docker image reads `config/shops.deploy.json`.

| Field | Meaning |
| --- | --- |
| `id` | the end of the shop's link: `/s/<id>` (lower-case letters, digits, `-`) |
| `name`, `nameEn`, `tagline`, `taglineEn`, `phone`, `address`, `logoUrl` | shown in the chat, the e-mails and LINE's link preview (`logoUrl` must be https) |
| `avatar`, `themeColor` | the emoji in the round picture (`"💇"`), and the page's accent colour (`"#d6336c"`) |
| `starters` | optional, up to 4 cards on the first screen: `{"title", "text", "titleEn", "textEn"}`; without them they are made from the services |
| `language` | `zh-TW` or `en`: the language of the shop's own calendar entries and notices, and the page's default |
| `timezone` | for example `Asia/Taipei`. All times are the shop's local time |
| `countryCode` | `886`: added when a customer types `0912 345 678` |
| `hours` | `{"default": ["10:00-20:00"], "mon": [], "sat": ["10:00-13:00", "14:00-18:00"]}`: keys `default`, `sun` … `sat`; an empty list = closed |
| `closedDates` | `["2026-12-25"]` holidays |
| `services` | `id`, `name`, `nameEn`, `durationMinutes`, `price` (free text; `priceEn` is shown to English-speaking customers, for example `"NT$ 2,400 起"` and `"NT$ 2,400+"`), `aliases` (other words customers use: `["剪頭髮", "haircut"]`) |
| `slotStepMinutes`, `bufferMinutes`, `minNoticeMinutes`, `maxAdvanceDays` | start times every 30 min; gap between appointments; how far ahead of "now" (default 2 h) and how many days ahead (30) customers can book |
| `calendarId` | which Google Calendar holds the appointments: `primary` for the bridge's own account, or a Calendar ID |
| `notifyEmail` | where the shop's notice goes (one address or a list). Empty with the bridge = the owner of the Google account |

The calendar says **when you are busy**; the shop file says **when you are open**. Anything on the calendar blocks the time, except events you mark *Free*.
To close a day from Google Calendar, add an all-day event and set it to **Busy** (Google defaults all-day events to *Free*), or list the date in `closedDates`.

## Connecting Google

### Recommended: the Apps Script bridge

A short script in the owner's own Google account ([`google-apps-script/Code.gs`](google-apps-script/Code.gs)) reads when the calendar is busy, writes the booking, lets Google invite the customer and
e-mails the owner. The app calls it over https with a shared secret: `APPS_SCRIPT_URL` and `APPS_SCRIPT_SECRET`. No Google Cloud project, no app password, no SMTP (free hosts block it).
**Set-up: [DEPLOY.md, part 1](DEPLOY.md).** Prove it: `npm run doctor -- --create-test-event` and `npm run doctor -- --send-test you@gmail.com`.

The script can only tell the app when you are busy (no titles), add a booking, e-mail you (and addresses you list) and answer a ping. It checks the secret in constant time, validates everything,
and limits itself to 60 invitations and 200 bookings a day, so a leaked secret cannot do much.
Customers are invited by **Google Calendar itself**: how the event reaches *their* calendar is decided by their Google setting *Add invitations to my calendar* ([Google's description](https://support.google.com/calendar/answer/13159188)); the chat's buttons work regardless.

### Advanced: your own service account (no Apps Script)

1. [Google Cloud Console](https://console.cloud.google.com/) → create a project → enable the **Google Calendar API** → *IAM & Admin → Service Accounts* → create one → *Keys → Add key → JSON* (keep it private, e.g. `secrets/service-account.json`).
2. Share the shop's calendar with the service account's e-mail address (permission **Make changes to events**) and set `calendarId` to that calendar's address (the Gmail address, or the *Calendar ID*). **Not `primary`**: that is the service account's own empty calendar (the server warns).
3. `.env`: `GOOGLE_SERVICE_ACCOUNT_FILE=./secrets/service-account.json`. With a service account Google cannot invite the customer (that needs domain-wide delegation), so the app e-mails the invitation itself, which needs SMTP:
   `SMTP_USER=you@gmail.com`, `SMTP_PASS=<a Gmail app password>` (Google Account → Security → 2-Step Verification → App passwords), optionally `MAIL_FROM=晨光美髮 <you@gmail.com>`. Prove it with `npm run doctor -- --send-test you@gmail.com`.
   Corporate networks and most free hosts block outgoing SMTP: try `SMTP_PORT=587`, or use the bridge.

Alternative: the owner's own OAuth credentials (`GOOGLE_OAUTH_CLIENT_ID`, `_CLIENT_SECRET`, `_REFRESH_TOKEN`; scopes `calendar.events` and `calendar.freebusy`). Refresh tokens of apps in Google's *Testing* state expire after 7 days.

## The AI model (optional)

`.env`: `LLM_API_KEY=…`, `LLM_MODEL=<a model id that supports tool calling>`, and `LLM_BASE_URL` for providers other than OpenAI (Google Gemini, Azure OpenAI, GitHub Models, Ollama: see `.env.example`).
Google's free AI Studio key works (`LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/`), with the caveat in [DEPLOY.md, part 2](DEPLOY.md): its free tier may use the chat text to improve Google's products.
There is deliberately **no default model**: names change, and a stale default would fail on day one. If the AI service errors, or `LLM_MAX_TURNS_PER_DAY` (400) is used up, the chat carries on in guided mode.
The model is sent the customer's messages, the shop's services and hours, the free times, and "booked, code …" notes: **never** a name, phone number or e-mail.

## Putting it online

**[DEPLOY.md](DEPLOY.md)** walks through GitHub + Render's free plan (no card) and LINE. The repository contains a `Dockerfile` and a `render.yaml` blueprint; the image starts without any setting (demo calendar, sample shop).
On Render, Railway, Zeabur and Koyeb the app finds its own public address, switches to production mode and trusts one proxy; elsewhere set `PUBLIC_BASE_URL` (https), `NODE_ENV=production`, `BIND=0.0.0.0` and `TRUST_PROXY_HOPS`.
`/healthz` is the health check. With the SQLite file on a temporary disk nothing is lost that matters: the calendar is the source of truth (set `SIGNING_SECRET` so download links survive a restart).

## What protects a public link

- Per-address limits on new chats, messages, confirmations and bookings per day; a cap per e-mail address (so the shop's Gmail cannot be used to spam someone); long chats are cut off; a daily cap on AI answers. All adjustable (`RATE_LIMIT_*`, `LLM_MAX_TURNS_PER_DAY`).
- An optional `ACCESS_CODE` makes a link private while you are still testing. Strict content-security policy, no inline scripts, only known host names are answered, everything the server says is inserted as text.
- Logs never contain names, phone numbers, e-mail addresses, messages or keys. The ledger (`data/bookings.db`) holds booking codes, time slots and *masked* addresses (`m***@gmail.com`). Customers' details live only in the calendar entry, the e-mails and the customer's own device.

## What has been verified

| Check | Command | Covers |
| --- | --- | --- |
| 289 automated tests | `npm test` | configuration, shop files, time zones, the availability engine, the ledger, iCalendar output, e-mail against a local SMTP server, the Google Calendar client against a strict fake of Google's OAuth and Calendar API, **the Apps Script bridge: the real `Code.gs` running against a strict imitation of Google's script services and web-app redirects**, Chinese and English parsing (including the starter questions), the guided dialogue, the AI tool loop (scripted model), the confirmation flow, the HTTP API and its limits |
| Whole server, over HTTP | `npm run integration` | the built server + fake Google + local mail: free/busy, taken times, two customers racing for one slot, the event's content, both e-mails, the signed download, the owner's own appointments, a Google outage, a lost answer, English, an OpenAI-compatible model, and the same booking through the Apps Script bridge (15 steps) |
| Real browser | `npm run e2e` | headless Chrome on a phone-sized screen with LINE's in-app browser identity: the first screen, the four cards, the whole customer journey in Chinese, the menu, the language switch, a returning customer, dark mode, desktop, no console errors (16 steps; `E2E_CALENDAR=script npm run e2e` runs them through the Apps Script bridge). Screenshots in `docs/screenshots` |
| Container | a folder laid out like the last stage of the `Dockerfile` | production-only `npm ci`, the build stage's own commands in a clean folder; it starts with only Render's settings, serves the page over its public name, refuses other host names and passes its health check. The same layout ran as a real container (normal user, writable `data/`, Docker health check) with a booking |

The bridge script was also attacked on purpose: 24 one-line faults in `Code.gs` (secret check off, recipient list off, daily limits off, retries not recognised, no invitation sent, ...) were each caught by the tests.

**Not verified here** (it needs your accounts and devices): the real **Google Calendar** and **Gmail** (`npm run doctor -- --create-test-event` and `--send-test` are the quickest proof), how a phone's calendar treats the invitation,
a real **AI provider**, a real **LINE** chat (the in-app browser is imitated by its user-agent only), a deployment on **Render** itself and `docker build .` as such (its `npm ci` step cannot run on the network used for testing).

## Limits and what is not built yet

- A customer cannot cancel or change a booking in the chat: it gives the shop's number and the booking code. Deleting the event in your Google Calendar frees the time.
- One calendar per shop (no separate staff calendars); the customer's own calendar is not read.
- Chats live in memory (12 hours idle) and the confirmation cards expire after 15 minutes; one server process.
- No customer accounts or booking history; no LINE Official Account API integration (push messages) and no LIFF login (so a first-time customer is greeted without a name; returning customers by the name they gave).
  The production plan in the pitch deck names PostgreSQL; this prototype keeps its small ledger in SQLite.
- Traditional Chinese and English only. Phone numbers: `countryCode` per shop, or customers type the country code.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Chat says it cannot read the shop's calendar | with the bridge: not deployed as *Anyone*, or changed without a **New version**; with a service account: wrong `calendarId`, calendar not shared, API not enabled. Run `npm run doctor` |
| The page still says *demo* | no `APPS_SCRIPT_URL` / `APPS_SCRIPT_SECRET` (or Google credentials) in the environment |
| `the secret does not match` | the text in `Code.gs` and in `APPS_SCRIPT_SECRET` differ; deploy a new version after editing the script |
| Every time is free, nothing appears in the calendar | service account with `calendarId: "primary"` (its own calendar) |
| "Gmail refused the login" | SMTP only: use an **app password** with 2-Step Verification, not the normal password |
| The invitation did not reach the phone's calendar | check the spam folder and the customer's *Add invitations to my calendar* setting; the chat's **Add to Google Calendar** button works on any phone |
| The page asks for an access code | `ACCESS_CODE` is set: remove it for a public link |
| LINE shows no preview picture | set `logoUrl` (https) in the shop's config; LINE caches previews, so a link already shared may keep the old one |
| `421 host not allowed` | the address is not `PUBLIC_BASE_URL`'s host: add it to `ALLOWED_HOSTS` |

## Project layout

```
config/               shops.example.json (format, sample salon), shops.deploy.json (what the Docker image serves)
google-apps-script/   Code.gs and appsscript.json: the bridge that runs in the owner's Google account
src/core/             shops, availability engine, time zones, ledger, configuration
src/calendar/         Apps Script bridge client, Google Calendar client, demo calendar, iCalendar, signed download links
src/booking/          availability + booking against the calendar (the only place that writes to it)
src/chat/             sessions, AI tool loop, guided mode (zh/en parsing), starter cards, confirmation cards, messages
src/mail/             customer invite and shop notice; SMTP, bridge and .eml file mailers
src/server/           HTTP server (shop pages, API), limits, startup
src/web/              the chat page (plain DOM), i18n, styles
src/tests/            unit and API tests, fake Google Calendar, fake Apps Script web app, SMTP sink
scripts/              build, integration and browser tests
Dockerfile, render.yaml, DEPLOY.md   hosting
docs/                 screenshots (the pitch deck stays local)
```

The earlier restaurant-table version of this project is kept as `../ai-booking-chatbot-v1-restaurant.tgz`.
