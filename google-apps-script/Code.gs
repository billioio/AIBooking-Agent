/**
 * AI booking bridge
 *
 * What this is: a small web app that runs as YOU. The booking website calls it over HTTPS with a secret. It can only
 * tell the website when your calendar is busy (no event titles), add a booking to your calendar (Google then e-mails
 * the customer the invitation), e-mail YOU a notice (with the booking attached as a calendar file), and answer a ping.
 * It cannot change or delete events, read their details, or e-mail anybody but you (and the addresses you list in
 * EXTRA_RECIPIENTS).
 *
 * Setup, about 5 minutes:
 *  1. Go to script.google.com, click "New project", delete the sample code and paste this whole file.
 *  2. Replace PASTE-A-LONG-RANDOM-STRING-HERE below with a long random string (20 characters or more). Keep a copy:
 *     the booking app needs the same text.
 *  3. Click Project Settings (the gear), tick "Show appsscript.json manifest file in editor", open that file and
 *     paste the contents of appsscript.json over it. This turns on the Calendar service.
 *  4. Choose the function authorizeOnce in the toolbar, click Run, and approve the permissions it asks for
 *     (Advanced > Go to project).
 *  5. Click Deploy > New deployment > Web app. Execute as: Me. Who has access: Anyone. Click Deploy and copy the
 *     Web app URL (it ends in /exec).
 *  6. Give the booking app that URL and the secret. Opening the URL in a browser should show a short message like
 *     {"ok":true,"service":"ai-booking-bridge","version":1}
 *
 * After changing anything here (the secret too), use Deploy > Manage deployments > Edit > Version: New version >
 * Deploy. The old version keeps running until you do.
 */

// ---- Settings ----

// A long random string that only you and the booking app know. Whoever has it can use this bridge, within the limits below.
const SECRET = "PASTE-A-LONG-RANDOM-STRING-HERE";
// The calendars the website may use: "primary" is your main calendar; for another one use its Calendar ID (Calendar settings > Integrate calendar).
const CALENDAR_IDS = ["primary"];
// E-mail notices go to you. Addresses listed here may receive them too.
const EXTRA_RECIPIENTS = [];
// Limits per day (UTC) that keep a leaked secret from doing much harm: customers invited by e-mail, and bookings added.
const MAX_INVITES_PER_DAY = 60;
const MAX_EVENTS_PER_DAY = 200;
// Version of the request format. The booking app checks it. Do not change it.
const VERSION = 1;

// ---- Nothing below needs to be edited ----

const SERVICE = "ai-booking-bridge";
// What this script can do on top of the protocol version. Every answer lists it: the booking app only asks for what is listed, so an
// older script keeps working with a newer app. "ics": a notice can carry the booking as a calendar file (booking.ics).
const FEATURES = ["ics"];
// Written in two pieces on purpose: an editor's "Replace all" of the placeholder above must not change this copy.
const SECRET_PLACEHOLDER = "PASTE-A-LONG-" + "RANDOM-STRING-HERE";
const MIN_SECRET_LENGTH = 20;
const USAGE_KEY = "usage";
const LOCK_WAIT_MS = 20000;
const HOUR_MS = 3600000;
const DAY_MS = 86400000;
const MAX_BODY_LENGTH = 200000;
const MAX_WINDOW_MS = 62 * DAY_MS;
const MAX_EVENT_MS = 12 * HOUR_MS;
const MAX_DAYS_AHEAD = 400;
const MAX_ATTENDEES = 3;
const MAX_RECIPIENTS = 5;
const MAX_EXTRA_KEYS = 10;
const MAX_EXTRA_VALUE = 200;
const MAX_NAME = 100;
const MAX_ICS = 20000;
const ICS_START_RE = /^BEGIN:VCALENDAR\r?\n/;
const ICS_END_RE = /\r?\nEND:VCALENDAR\r?\n?$/;
const UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;
const EVENT_ID_RE = /^[a-v0-9]{5,64}$/;
const ZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;
const EXTRA_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
const EMAIL_RE = /^[^\s@<>"',;()]+@[^\s@<>"',;()]+\.[^\s@<>"',;()]+$/;
const NAME_NOISE_RE = /[\u0000-\u001f\u007f<>"]/g;
const QUOTA_REASONS = ["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "dailyLimitExceeded", "calendarUsageLimitsExceeded"];
const QUOTA_TEXT_RE = /too many times|limit exceeded|usage limits|too much computer time|quota/i;

const ACTIONS = { ping: handlePing, freebusy: handleFreebusy, createEvent: handleCreateEvent, sendMail: handleSendMail };

// ---- Entry points ----

// Opening the web app URL in a browser: shows that the deployment works, and nothing else.
function doGet() {
  Logger.log("doGet ok");
  return reply({ ok: true, service: SERVICE, version: VERSION });
}

// The booking app: a POST of the JSON text { v, secret, action, ...parameters }.
// Answer: { ok: true, owner, version, ... } or { ok: false, error, message } with an error code that says whether anything was written.
function doPost(e) {
  let action = "doPost";
  let outcome;
  try {
    if (!secretIsSet()) {
      throw refusal("unauthorized", "the secret is not set: replace the text after SECRET in Code.gs with a long random string (20 characters or more), save, and deploy a new version");
    }
    const request = readRequest(e);
    if (!safeEqual(typeof request.secret === "string" ? request.secret : "", SECRET)) {
      throw refusal("unauthorized", "the secret does not match the one in Code.gs");
    }
    if (request.v !== VERSION) {
      throw refusal("bad_request", "this script speaks protocol version " + VERSION + ", not the one the booking app uses: paste the Code.gs that comes with the app and deploy a New version");
    }
    if (typeof request.action !== "string" || !Object.prototype.hasOwnProperty.call(ACTIONS, request.action)) {
      throw refusal("bad_request", "unknown action");
    }
    action = request.action;
    const owner = Session.getEffectiveUser().getEmail();
    outcome = Object.assign({ ok: true }, ACTIONS[action](request, owner), { owner: owner, version: VERSION, features: FEATURES });
  } catch (error) {
    outcome = failure(error);
  }
  Logger.log(action + " " + (outcome.ok ? "ok" : outcome.error));
  return reply(outcome);
}

// Run this once from the editor: Google then asks for every permission the bridge needs, instead of on the first booking.
function authorizeOnce() {
  const unreadable = [];
  CALENDAR_IDS.forEach(function (id, index) {
    try {
      Calendar.Events.list(id, { maxResults: 1, timeMin: new Date().toISOString() });
    } catch (error) {
      unreadable.push(index + 1);
    }
  });
  Session.getEffectiveUser().getEmail();
  MailApp.getRemainingDailyQuota();
  if (unreadable.length > 0) {
    Logger.log("authorizeOnce not_found");
    throw new Error("Cannot read calendar number " + unreadable.join(", ") + " of CALENDAR_IDS: check the id, and that your Google account can see that calendar.");
  }
  Logger.log("authorizeOnce ok");
}

// ---- The four actions ----

function handlePing() {
  const timeMin = new Date().toISOString();
  return {
    calendars: CALENDAR_IDS.map(function (id) {
      try {
        const info = Calendar.Events.list(id, { maxResults: 1, timeMin: timeMin });
        return { id: id, name: clip(String(info.summary || id), 200), timeZone: String(info.timeZone || "") };
      } catch (error) {
        return { id: id, error: googleFailure(error, "reading the calendar").bridgeCode };
      }
    }),
  };
}

// Busy blocks only: Google leaves out events that show as free, cancelled ones and invitations you declined.
function handleFreebusy(request) {
  const calendarId = allowedCalendar(request.calendarId);
  const min = parseUtc(request.timeMin, "timeMin");
  const max = parseUtc(request.timeMax, "timeMax");
  if (max <= min) throw refusal("bad_request", "timeMax must be after timeMin");
  if (max - min > MAX_WINDOW_MS) throw refusal("bad_request", "the window may be 62 days long at most");
  let answer;
  try {
    answer = Calendar.Freebusy.query({ timeMin: new Date(min).toISOString(), timeMax: new Date(max).toISOString(), items: [{ id: calendarId }] });
  } catch (error) {
    throw googleFailure(error, "reading free/busy");
  }
  const unreadable = function () {
    return refusal("internal", "Google Calendar answered the free/busy question in a way that cannot be understood");
  };
  const calendars = answer && isObject(answer.calendars) ? answer.calendars : null;
  if (!calendars) throw unreadable();
  // Asked for "primary", Google may answer under the calendar's own address.
  const keys = Object.keys(calendars);
  const entry = Object.prototype.hasOwnProperty.call(calendars, calendarId) ? calendars[calendarId] : keys.length === 1 ? calendars[keys[0]] : null;
  if (!isObject(entry)) throw unreadable();
  if (Array.isArray(entry.errors) && entry.errors.length > 0) {
    const reason = isObject(entry.errors[0]) && typeof entry.errors[0].reason === "string" ? entry.errors[0].reason : "";
    if (reason === "notFound") throw refusal("not_found", "Google Calendar does not know this calendar, or the owner's account cannot see it");
    throw refusal("internal", "Google Calendar could not work out free/busy for this calendar" + (/^[A-Za-z]{1,40}$/.test(reason) ? " (" + reason + ")" : ""));
  }
  if (entry.busy !== undefined && !Array.isArray(entry.busy)) throw unreadable();
  const busy = [];
  (entry.busy || []).forEach(function (block) {
    const start = isObject(block) ? Date.parse(block.start) : NaN;
    const end = isObject(block) ? Date.parse(block.end) : NaN;
    // Never drop a block that cannot be read: that would show busy time as free.
    if (isNaN(start) || isNaN(end) || end < start) throw unreadable();
    if (end > start) busy.push({ start: new Date(start).toISOString(), end: new Date(end).toISOString() });
  });
  return { busy: busy };
}

// Adds one booking. The same id always means the same booking, so asking twice never makes two events.
function handleCreateEvent(request) {
  const calendarId = allowedCalendar(request.calendarId);
  const event = readNewEvent(request);
  return withScriptLock(function () {
    return writeEvent(calendarId, event);
  });
}

function handleSendMail(request, owner) {
  const recipients = readRecipients(request.to, owner);
  const subject = readText(request, "subject", 200, true).replace(/[\r\n]+/g, " ").trim();
  const text = readText(request, "text", 20000, true);
  const html = readText(request, "html", 60000, false);
  const replyTo = request.replyTo === undefined || request.replyTo === null ? "" : request.replyTo;
  if (replyTo !== "" && !isEmail(replyTo)) throw refusal("bad_request", "replyTo must be an e-mail address");
  const name = readName(request.name, "name");
  const ics = readCalendarFile(request.ics);
  if (subject === "") throw refusal("bad_request", "subject is required");
  const message = { to: recipients.join(","), subject: subject, body: text };
  if (html !== "") message.htmlBody = html;
  if (replyTo !== "") message.replyTo = replyTo;
  if (name !== "") message.name = name;
  if (ics !== "") message.attachments = [Utilities.newBlob(ics, "text/calendar", "booking.ics")];
  try {
    MailApp.sendEmail(message);
  } catch (error) {
    throw isQuota(error)
      ? refusal("quota", "the daily e-mail limit of this Google account is reached; try again tomorrow")
      : refusal("internal", "Google could not send the e-mail: " + clip(errorText(error), 160));
  }
  return { quotaRemaining: remainingMailQuota() };
}

// ---- Writing the booking ----

function readNewEvent(request) {
  if (typeof request.id !== "string" || !EVENT_ID_RE.test(request.id)) {
    throw refusal("bad_request", "id must be 5 to 64 characters from a-v and 0-9");
  }
  const summary = readText(request, "summary", 300, true);
  const description = readText(request, "description", 8000, false);
  const location = readText(request, "location", 500, false);
  const start = parseUtc(request.start, "start");
  const end = parseUtc(request.end, "end");
  if (end <= start) throw refusal("bad_request", "end must be after start");
  if (end - start > MAX_EVENT_MS) throw refusal("bad_request", "an event may last 12 hours at most");
  const now = Date.now();
  if (start < now - DAY_MS || start > now + MAX_DAYS_AHEAD * DAY_MS) {
    throw refusal("bad_request", "start must be between yesterday and " + MAX_DAYS_AHEAD + " days from now");
  }
  const timeZone = request.timeZone;
  if (typeof timeZone !== "string" || timeZone.length > 64 || !ZONE_RE.test(timeZone)) {
    throw refusal("bad_request", "timeZone must be a time zone name such as Asia/Taipei");
  }
  return {
    id: request.id,
    summary: summary,
    description: description,
    location: location,
    start: start,
    end: end,
    timeZone: timeZone,
    extra: readExtra(request.extra),
    attendees: readAttendees(request.attendees),
  };
}

function readExtra(value) {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) throw refusal("bad_request", "extra must be an object of short texts");
  const keys = Object.keys(value);
  if (keys.length > MAX_EXTRA_KEYS) throw refusal("bad_request", "extra may have " + MAX_EXTRA_KEYS + " keys at most");
  const extra = {};
  keys.forEach(function (key) {
    const text = value[key];
    if (!EXTRA_KEY_RE.test(key) || typeof text !== "string" || text.length > MAX_EXTRA_VALUE) {
      throw refusal("bad_request", "extra keys must be short names and their values texts of at most " + MAX_EXTRA_VALUE + " characters");
    }
    extra[key] = text;
  });
  return extra;
}

function readAttendees(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw refusal("bad_request", "attendees must be a list");
  if (value.length > MAX_ATTENDEES) throw refusal("bad_request", "at most " + MAX_ATTENDEES + " people can be invited");
  return value.map(function (item) {
    if (!isObject(item) || !isEmail(item.email)) throw refusal("bad_request", "every attendee needs a valid e-mail address");
    const attendee = { email: item.email };
    const name = readName(item.name, "an attendee name");
    if (name !== "") attendee.displayName = name;
    return attendee;
  });
}

// Runs inside the script lock: the daily counters and the insert must not interleave with another booking.
function writeEvent(calendarId, event) {
  const usage = readUsage();
  const invites = event.attendees.length;
  if (usage.events + 1 > MAX_EVENTS_PER_DAY || (invites > 0 && usage.invites + invites > MAX_INVITES_PER_DAY)) {
    // A retry of a booking that already went through is still answered; nothing new gets written.
    const known = findEvent(calendarId, event.id);
    if (known.state === "live") return existingEvent(known.event, event.id);
    throw refusal("quota", "the daily limit of new bookings or invitations is reached; try again tomorrow");
  }
  let created;
  try {
    created = Calendar.Events.insert(buildResource(event), calendarId, { sendUpdates: invites > 0 ? "all" : "none" });
  } catch (insertError) {
    // Whatever went wrong, ask Google whether the booking is there: an earlier attempt, or this one, may have got through.
    const known = findEvent(calendarId, event.id);
    if (known.state === "live") return existingEvent(known.event, event.id);
    if (known.state === "cancelled") {
      throw refusal("bad_request", "this booking id still belongs to a cancelled event in the calendar, so the booking cannot be written");
    }
    if (known.state === "unknown") throw refusal("internal", "Google Calendar failed and the script could not tell whether the booking was written");
    throw googleFailure(insertError, "adding the booking");
  }
  usage.events += 1;
  usage.invites += invites;
  try {
    saveUsage(usage);
  } catch (ignored) {
    // The booking is written: not counting it is better than reporting a failure for it.
    Logger.log("createEvent usage_not_saved");
  }
  return { id: event.id, link: created.htmlLink, existed: false, invited: invites > 0 };
}

function buildResource(event) {
  const resource = {
    id: event.id,
    summary: event.summary,
    description: event.description,
    start: { dateTime: new Date(event.start).toISOString(), timeZone: event.timeZone },
    end: { dateTime: new Date(event.end).toISOString(), timeZone: event.timeZone },
    guestsCanModify: false,
    guestsCanInviteOthers: false,
    guestsCanSeeOtherGuests: false,
    reminders: { useDefault: true },
    transparency: "opaque",
  };
  if (event.location !== "") resource.location = event.location;
  if (Object.keys(event.extra).length > 0) resource.extendedProperties = { private: event.extra };
  if (event.attendees.length > 0) resource.attendees = event.attendees;
  return resource;
}

// live: the event is there; cancelled: deleted but still holding its id; missing: no such event; unknown: Google could not say.
function findEvent(calendarId, id) {
  try {
    const found = Calendar.Events.get(calendarId, id);
    if (isObject(found) && found.status === "cancelled") return { state: "cancelled" };
    return isObject(found) ? { state: "live", event: found } : { state: "unknown" };
  } catch (error) {
    const status = googleStatus(error);
    return { state: status === 404 || status === 410 ? "missing" : "unknown" };
  }
}

function existingEvent(found, id) {
  const guests = Array.isArray(found.attendees) ? found.attendees.filter(function (a) { return isObject(a) && !a.self && !a.organizer; }) : [];
  return { id: id, link: found.htmlLink, existed: true, invited: guests.length > 0 };
}

function withScriptLock(work) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(LOCK_WAIT_MS);
  } catch (error) {
    throw refusal("quota", "the bridge is busy with another booking; try again in a moment");
  }
  try {
    return work();
  } finally {
    lock.releaseLock();
  }
}

// ---- Daily counters ----

function readUsage() {
  const day = new Date().toISOString().slice(0, 10);
  const raw = PropertiesService.getScriptProperties().getProperty(USAGE_KEY);
  let usage = null;
  if (raw) {
    try {
      usage = JSON.parse(raw);
    } catch (ignored) {
      usage = null;
    }
  }
  if (!isObject(usage) || usage.day !== day || !isCount(usage.events) || !isCount(usage.invites)) return { day: day, events: 0, invites: 0 };
  return usage;
}

function saveUsage(usage) {
  PropertiesService.getScriptProperties().setProperty(USAGE_KEY, JSON.stringify(usage));
}

function isCount(value) {
  return typeof value === "number" && isFinite(value) && value >= 0;
}

// ---- Who may receive e-mail ----

function readRecipients(value, owner) {
  const given = value === undefined || value === null ? [] : value;
  if (!Array.isArray(given)) throw refusal("bad_request", "to must be a list of e-mail addresses");
  if (given.length > MAX_RECIPIENTS) throw refusal("bad_request", "at most " + MAX_RECIPIENTS + " recipients");
  if (given.length === 0 && !owner) throw refusal("internal", "the owner's e-mail address is not available: run authorizeOnce and deploy a new version");
  const wanted = given.length === 0 ? [owner] : given;
  const recipients = [];
  wanted.forEach(function (address) {
    if (!isEmail(address)) throw refusal("bad_request", "every recipient must be a valid e-mail address");
    if (!mayReceive(address, owner)) {
      throw refusal("recipient_not_allowed", "e-mail may only go to the owner's own address or to the addresses in EXTRA_RECIPIENTS");
    }
    const known = recipients.some(function (r) { return r.toLowerCase() === address.toLowerCase(); });
    if (!known) recipients.push(address);
  });
  return recipients;
}

function mayReceive(address, owner) {
  const lower = address.toLowerCase();
  if (owner && lower === String(owner).toLowerCase()) return true;
  return EXTRA_RECIPIENTS.some(function (extra) { return String(extra).toLowerCase() === lower; });
}

function remainingMailQuota() {
  try {
    return MailApp.getRemainingDailyQuota();
  } catch (ignored) {
    return -1;
  }
}

// ---- Google's answers ----

// A refusal says which error code goes back to the booking app: "quota" always means that nothing was written.
function refusal(code, message) {
  const error = new Error(message);
  error.bridgeCode = code;
  return error;
}

function failure(error) {
  if (error && typeof error.bridgeCode === "string") {
    return { ok: false, error: error.bridgeCode, message: hideSecret(String(error.message)) };
  }
  if (isQuota(error)) return { ok: false, error: "quota", message: "Google is limiting this script right now; try again later" };
  return { ok: false, error: "internal", message: clip(hideSecret("unexpected error: " + errorText(error)), 200) };
}

// What went wrong with a Calendar call, as a refusal. The exception's text is never parsed: only its status code and reasons.
function googleFailure(error, doing) {
  if (isQuota(error)) return refusal("quota", "Google is limiting this account right now (" + doing + "); try again later");
  const status = googleStatus(error);
  const where = doing + (status ? ", HTTP " + status : "");
  if (status === 404) return refusal("not_found", "Google Calendar says the calendar or event was not found (" + where + ")");
  if (status === 401 || status === 403) {
    return refusal("unauthorized", "Google Calendar refused the owner's account access to this calendar (" + where + ")");
  }
  if (status >= 400 && status < 500 && status !== 408) return refusal("bad_request", "Google Calendar rejected the request (" + where + ")" + googleDetail(error));
  return refusal("internal", "Google Calendar failed (" + where + ")");
}

function googleStatus(error) {
  const code = error && error.details ? error.details.code : undefined;
  return typeof code === "number" ? code : 0;
}

function googleDetail(error) {
  const message = error && error.details ? error.details.message : undefined;
  return typeof message === "string" && message !== "" ? ": " + clip(message, 160) : "";
}

function isQuota(error) {
  if (googleStatus(error) === 429) return true;
  const list = error && error.details && Array.isArray(error.details.errors) ? error.details.errors : [];
  const limited = list.some(function (item) { return isObject(item) && QUOTA_REASONS.indexOf(item.reason) >= 0; });
  return limited || QUOTA_TEXT_RE.test(errorText(error));
}

function errorText(error) {
  return error && typeof error.message === "string" ? error.message : String(error);
}

// ---- Small helpers ----

function reply(body) {
  return ContentService.createTextOutput(JSON.stringify(body)).setMimeType(ContentService.MimeType.JSON);
}

function secretIsSet() {
  return typeof SECRET === "string" && SECRET !== SECRET_PLACEHOLDER && SECRET.length >= MIN_SECRET_LENGTH;
}

// Compares without stopping at the first difference, so the time taken does not tell how much of a guess was right.
function safeEqual(a, b) {
  const x = String(a);
  const y = String(b);
  let diff = x.length ^ y.length;
  const longest = Math.max(x.length, y.length);
  for (let i = 0; i < longest; i++) {
    diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function hideSecret(text) {
  if (!secretIsSet()) return text;
  return text.split(SECRET).join("...").split(JSON.stringify(SECRET).slice(1, -1)).join("...");
}

function readRequest(e) {
  const contents = e && e.postData && typeof e.postData.contents === "string" ? e.postData.contents : "";
  if (contents.length === 0 || contents.length > MAX_BODY_LENGTH) throw refusal("bad_request", "the request body is empty or too large");
  let request;
  try {
    request = JSON.parse(contents);
  } catch (ignored) {
    // The parser's own message quotes the text, and the text holds the secret.
    throw refusal("bad_request", "the request body is not valid JSON");
  }
  if (!isObject(request)) throw refusal("bad_request", "the request body must be a JSON object");
  return request;
}

function allowedCalendar(value) {
  if (typeof value !== "string" || value === "" || value.length > 254) throw refusal("bad_request", "calendarId is required");
  if (CALENDAR_IDS.indexOf(value) < 0) throw refusal("calendar_not_allowed", "this calendar is not listed in CALENDAR_IDS in Code.gs");
  return value;
}

function readText(request, name, max, required) {
  const value = request[name];
  if (value === undefined || value === null) {
    if (required) throw refusal("bad_request", name + " is required");
    return "";
  }
  if (typeof value !== "string") throw refusal("bad_request", name + " must be text");
  if (value.length > max) throw refusal("bad_request", name + " may have " + max + " characters at most");
  if (required && value === "") throw refusal("bad_request", name + " is required");
  return value;
}

// A display name: control characters, quotes and angle brackets are replaced, blanks collapsed.
function readName(value, label) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.length > MAX_NAME) throw refusal("bad_request", label + " must be text of " + MAX_NAME + " characters at most");
  return value.replace(NAME_NOISE_RE, " ").replace(/\s+/g, " ").trim();
}

// The booking as an iCalendar file, attached to the owner's notice as booking.ics so a phone calendar can add it. Only its shape is
// checked here: the notice goes to the owner and to EXTRA_RECIPIENTS only, whatever the file says.
function readCalendarFile(value) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") throw refusal("bad_request", "ics must be text");
  if (value.length > MAX_ICS) throw refusal("bad_request", "ics may have " + MAX_ICS + " characters at most");
  if (!ICS_START_RE.test(value) || !ICS_END_RE.test(value)) throw refusal("bad_request", "ics must be an iCalendar file: BEGIN:VCALENDAR ... END:VCALENDAR");
  return value;
}

// "2026-12-01T09:30:00Z" (milliseconds optional) -> epoch milliseconds. Date.UTC would take 30 February or 24:00 for a real time.
function parseUtc(value, name) {
  const m = typeof value === "string" ? UTC_RE.exec(value) : null;
  const ms = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), m[7] ? Number((m[7] + "00").slice(0, 3)) : 0) : NaN;
  if (!m || isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw refusal("bad_request", name + " must be a UTC time such as 2026-12-01T09:30:00Z");
  }
  return ms;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEmail(value) {
  return typeof value === "string" && value.length <= 254 && EMAIL_RE.test(value);
}

function clip(text, max) {
  return text.length > max ? text.slice(0, max) + "..." : text;
}
