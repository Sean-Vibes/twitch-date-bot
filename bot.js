require('dotenv').config();
const tmi = require('tmi.js');
const cron = require('node-cron');
const Database = require('better-sqlite3');

// 1. Setup Local SQLite Database
const db = new Database('dates.db');
db.exec(`
  CREATE TABLE IF NOT EXISTS important_dates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    month_day TEXT NOT NULL,
    label TEXT NOT NULL,
    UNIQUE(username, label)
  )
`);

const insertDate = db.prepare(`
  INSERT INTO important_dates (username, month_day, label)
  VALUES (?, ?, ?)
  ON CONFLICT(username, label) DO UPDATE SET month_day = excluded.month_day
`);
const deleteDate = db.prepare(`DELETE FROM important_dates WHERE username = ? AND label = ?`);
const getTodaysDates = db.prepare(`SELECT username, label FROM important_dates WHERE month_day = ?`);

// 2. Configure Twitch Chat Client
const client = new tmi.Client({
  options: { debug: false },
  identity: {
    username: process.env.BOT_USERNAME,
    password: process.env.OAUTH_TOKEN
  },
  channels: [process.env.CHANNEL_NAME]
});

client.on('connected', (addr, port) => {
  console.log(`Connected to Twitch IRC (${addr}:${port}) as ${process.env.BOT_USERNAME}`);
});

client.connect().catch(console.error);

// 3. Twitch Helix API Live-Status Checker
let appAccessToken = null;
let tokenExpiresAt = 0;

async function getAppAccessToken() {
  if (appAccessToken && Date.now() < tokenExpiresAt - 60000) {
    return appAccessToken;
  }

  const params = new URLSearchParams({
    client_id: process.env.TWITCH_CLIENT_ID,
    client_secret: process.env.TWITCH_CLIENT_SECRET,
    grant_type: 'client_credentials'
  });

  const response = await fetch(`https://id.twitch.tv/oauth2/token?${params}`, {
    method: 'POST'
  });

  if (!response.ok) {
    throw new Error(`Failed to get Twitch token: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  appAccessToken = data.access_token;
  tokenExpiresAt = Date.now() + data.expires_in * 1000;
  return appAccessToken;
}

async function isStreamLive(channelName) {
  try {
    const token = await getAppAccessToken();
    const cleanChannel = channelName.replace(/^#/, '').toLowerCase();

    const response = await fetch(
      `https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(cleanChannel)}`,
      {
        headers: {
          'Client-ID': process.env.TWITCH_CLIENT_ID,
          'Authorization': `Bearer ${token}`
        }
      }
    );

    if (!response.ok) {
      console.error(`Twitch API error: ${response.status}`);
      return { ok: false, live: false, error: `HTTP ${response.status}` };
    }

    const result = await response.json();
    const live = Array.isArray(result.data) && result.data.length > 0 && result.data[0].type === 'live';
    return { ok: true, live };
  } catch (err) {
    console.error('Error checking live status:', err);
    return { ok: false, live: false, error: err.message };
  }
}

// Helpers
function isValidMonthDay(str) {
  return /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(str);
}

function getTodayMMDD() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${month}-${day}`;
}

function isModOrBroadcaster(tags) {
  return Boolean(tags.mod || (tags.badges && tags.badges.broadcaster === '1'));
}

// 4. Chat Commands
client.on('message', async (channel, tags, message, self) => {
  if (self || !message.startsWith('!')) return;

  const args = message.trim().split(/\s+/);
  const command = args[0].toLowerCase();
  const username = tags['display-name'] || tags.username;

  // !addbday MM-DD
  if (command === '!addbday') {
    const dateInput = args[1];
    if (!dateInput || !isValidMonthDay(dateInput)) {
      client.say(channel, `@${username}, please use the format: !addbday MM-DD (e.g., !addbday 04-15)`);
      return;
    }

    insertDate.run(username, dateInput, 'Birthday');
    client.say(channel, `🎉 Got it @${username}! Saved your Birthday as ${dateInput}.`);
  }

  // !adddate MM-DD Event Name
  if (command === '!adddate') {
    const dateInput = args[1];
    const eventLabel = args.slice(2).join(' ');

    if (!dateInput || !isValidMonthDay(dateInput) || !eventLabel) {
      client.say(channel, `@${username}, use: !adddate MM-DD Event Name (e.g., !adddate 08-20 Wedding Anniversary)`);
      return;
    }

    if (eventLabel.length > 40) {
      client.say(channel, `@${username}, keep the event name under 40 characters!`);
      return;
    }

    insertDate.run(username, dateInput, eventLabel);
    client.say(channel, `📅 Saved "${eventLabel}" for @${username} on ${dateInput}!`);
  }

  // !removedate Event Name
  if (command === '!removedate') {
    const eventLabel = args.slice(1).join(' ');
    if (!eventLabel) {
      client.say(channel, `@${username}, specify what to remove (e.g., !removedate Birthday or !removedate Anniversary)`);
      return;
    }

    const result = deleteDate.run(username, eventLabel);
    if (result.changes > 0) {
      client.say(channel, `🗑️ Removed "${eventLabel}" for @${username}.`);
    } else {
      client.say(channel, `@${username}, couldn't find an event named "${eventLabel}" under your name.`);
    }
  }

  // !today — View today's saved celebrations anytime
  if (command === '!today') {
    const today = getTodayMMDD();
    const matches = getTodaysDates.all(today);

    if (matches.length === 0) {
      client.say(channel, `📅 No birthdays or special dates saved for today (${today}).`);
      return;
    }

    const celebrations = matches.map(row => `@${row.username}'s ${row.label}`).join(', ');
    client.say(channel, `🎂 Today (${today}) we are celebrating: ${celebrations}!`);
  }

  // !testbday — Broadcaster/Mod diagnostic command to verify API + hourly shoutout
  if (command === '!testbday') {
    if (!isModOrBroadcaster(tags)) return;

    const today = getTodayMMDD();
    const matches = getTodaysDates.all(today);
    const status = await isStreamLive(process.env.CHANNEL_NAME);

    if (!status.ok) {
      client.say(channel, `⚠️ Twitch API check failed (${status.error}). Check TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET.`);
      return;
    }

    const liveText = status.live ? 'LIVE' : 'OFFLINE';

    if (matches.length === 0) {
      client.say(
        channel,
        `✅ API OK (stream is ${liveText}), but no dates are saved for today (${today}). Run "!addbday ${today}" first, then run "!testbday" again!`
      );
      return;
    }

    const celebrations = matches.map(row => `@${row.username}'s ${row.label}`).join(', ');
    client.say(
      channel,
      `🧪 [TEST — Stream is ${liveText}] 🥳 HYPE IN THE CHAT! Today we are celebrating: ${celebrations}! Wish them a happy day! 🎂✨`
    );
  }
});

// 5. Hourly Announcement Scheduler (Minute 0 of every hour, live-only)
cron.schedule('0 * * * *', async () => {
  const today = getTodayMMDD();
  const matches = getTodaysDates.all(today);

  if (matches.length === 0) return;

  const status = await isStreamLive(process.env.CHANNEL_NAME);
  if (!status.ok || !status.live) {
    console.log(`[${new Date().toLocaleTimeString()}] Matches found for ${today}, but stream is offline. Skipping.`);
    return;
  }

  const celebrations = matches.map(row => `@${row.username}'s ${row.label}`).join(', ');
  client.say(
    process.env.CHANNEL_NAME,
    `🥳 HYPE IN THE CHAT! Today we are celebrating: ${celebrations}! Wish them a happy day! 🎂✨`
  );
});

console.log('Bot starting up...');
