const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");
const crypto = require("node:crypto");
const express = require("express");
const bcrypt = require("bcrypt");
const Database = require("better-sqlite3");
const jwt = require("jsonwebtoken");
const nodemailer = require("nodemailer");
const { Server } = require("socket.io");
const { Chess } = require("chess.js");
const { MAX_RANK, experienceForRank, rankForExperience, experienceForResult } = require("./ranking");
const { chooseBotMove } = require("./bot");
const {
  isOffensiveUsername,
  normalizeEmail,
  normalizeUsername,
  validEmail,
  validUsername
} = require("./account-validation");

const PORT = process.env.PORT === undefined ? 3000 : Number(process.env.PORT);
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65_535) {
  throw new Error("PORT must be a valid TCP port.");
}
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("Set JWT_SECRET to a random secret of at least 32 characters.");
}
const MAX_PROFILE_PICTURE_BYTES = 1024 * 1024;
const MAX_GAME_CHAT_LENGTH = 280;
const GAME_CHAT_WINDOW_MS = 5000;
const GAME_CHAT_MAX_MESSAGES = 5;
const DEVELOPER_USERNAME = normalizeUsername((process.env.DEVELOPER_USERNAME || "etc").trim());
const ADMIN_ACCESS_KEY = process.env.ADMIN_ACCESS_KEY || "";
const ADMIN_USERNAME = normalizeUsername((process.env.ADMIN_USERNAME || "").trim());
const CONFIGURED_CLIENT_ORIGINS = (process.env.CLIENT_ORIGIN || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
for (const origin of CONFIGURED_CLIENT_ORIGINS) {
  let parsedClientOrigin;
  try {
    parsedClientOrigin = new URL(origin);
  } catch {
    throw new Error("CLIENT_ORIGIN must be an absolute origin without a path.");
  }
  if (parsedClientOrigin.origin !== origin) {
    throw new Error("CLIENT_ORIGIN must be an absolute origin without a path.");
  }
}
if (CONFIGURED_CLIENT_ORIGINS.length === 0 && process.env.NODE_ENV === "production") {
  throw new Error("Set CLIENT_ORIGIN to the deployed frontend origin in production.");
}
const CLIENT_ORIGINS = CONFIGURED_CLIENT_ORIGINS.length
  ? [...new Set([...CONFIGURED_CLIENT_ORIGINS, "https://unpkg.com"])]
  : [];
const SMTP_HOST = (process.env.SMTP_HOST || "").trim();
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_USER = process.env.SMTP_USER || "";
const SMTP_PASS = process.env.SMTP_PASS || "";
const SMTP_FROM = (process.env.SMTP_FROM || "").trim();
const SMTP_SECURE = process.env.SMTP_SECURE === "true" || SMTP_PORT === 465;
const mailTransport = SMTP_HOST && SMTP_FROM && Number.isInteger(SMTP_PORT) && SMTP_PORT > 0 && SMTP_PORT <= 65_535 &&
  !(SMTP_USER && !SMTP_PASS) && !(!SMTP_USER && SMTP_PASS)
  ? nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
    ...(SMTP_USER ? { auth: { user: SMTP_USER, pass: SMTP_PASS } } : {})
  })
  : null;
const configuredFrontendUrl = process.env.FRONTEND_URL || CONFIGURED_CLIENT_ORIGINS[0] || `http://localhost:${PORT}`;
const FRONTEND_URL = new URL(configuredFrontendUrl);
if (!["http:", "https:"].includes(FRONTEND_URL.protocol)) {
  throw new Error("FRONTEND_URL must use HTTP or HTTPS.");
}

const databasePath = process.env.DATABASE_PATH || path.join(__dirname, "data", "chessonline.sqlite");
fs.mkdirSync(path.dirname(databasePath), { recursive: true });
const db = new Database(databasePath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.exec(`
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    username_key TEXT,
    password_hash TEXT NOT NULL,
    email TEXT COLLATE NOCASE,
    email_verified INTEGER NOT NULL DEFAULT 0,
    token_version INTEGER NOT NULL DEFAULT 0,
    experience INTEGER NOT NULL DEFAULT 0,
    win_streak INTEGER NOT NULL DEFAULT 0,
    bot_experience INTEGER NOT NULL DEFAULT 0,
    bot_win_streak INTEGER NOT NULL DEFAULT 0,
    profile_picture BLOB,
    profile_picture_updated_at INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS friendships (
    user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    friend_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, friend_id),
    CHECK (user_id != friend_id)
  );
  CREATE TABLE IF NOT EXISTS games (
    id TEXT PRIMARY KEY,
    white_id TEXT NOT NULL REFERENCES accounts(id),
    black_id TEXT NOT NULL REFERENCES accounts(id),
    result TEXT NOT NULL,
    pgn TEXT NOT NULL,
    white_xp INTEGER NOT NULL DEFAULT 0,
    black_xp INTEGER NOT NULL DEFAULT 0,
    ranked INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS account_tokens (
    token_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL CHECK (purpose IN ('verify-email', 'reset-password')),
    email TEXT COLLATE NOCASE,
    expires_at INTEGER NOT NULL
  );
`);

function ensureColumn(table, column, definition) {
  const columns = db.pragma(`table_info(${table})`);
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function removeColumn(table, column) {
  const columns = db.pragma(`table_info(${table})`);
  if (columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
}

ensureColumn("accounts", "experience", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("accounts", "win_streak", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("accounts", "bot_experience", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("accounts", "bot_win_streak", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("accounts", "profile_picture", "BLOB");
ensureColumn("accounts", "profile_picture_updated_at", "INTEGER");
ensureColumn("accounts", "username_key", "TEXT");
ensureColumn("accounts", "email", "TEXT COLLATE NOCASE");
ensureColumn("accounts", "email_verified", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("accounts", "token_version", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("games", "white_xp", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("games", "black_xp", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("games", "ranked", "INTEGER NOT NULL DEFAULT 1");
removeColumn("accounts", "rating");
const updateUsernameKey = db.prepare("UPDATE accounts SET username_key = ? WHERE id = ?");
for (const account of db.prepare("SELECT id, username FROM accounts WHERE username_key IS NULL").all()) {
  updateUsernameKey.run(normalizeUsername(account.username), account.id);
}
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS accounts_username_key_unique ON accounts(username_key);
  CREATE UNIQUE INDEX IF NOT EXISTS accounts_email_unique ON accounts(email COLLATE NOCASE) WHERE email IS NOT NULL;
  CREATE INDEX IF NOT EXISTS account_tokens_expiry ON account_tokens(expires_at);
  CREATE UNIQUE INDEX IF NOT EXISTS account_tokens_pending_email_unique
    ON account_tokens(email COLLATE NOCASE) WHERE purpose = 'verify-email';
  CREATE INDEX IF NOT EXISTS friendships_by_friend ON friendships(friend_id, status, created_at);
  CREATE INDEX IF NOT EXISTS games_pair_created ON games(white_id, black_id, created_at);
  CREATE INDEX IF NOT EXISTS games_reverse_pair_created ON games(black_id, white_id, created_at);
`);

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
const requestBuckets = new Map();
function rateLimit(limit, windowMs) {
  return (req, res, next) => {
    const now = Date.now();
    const key = `${req.ip}:${req.path}`;
    const bucket = requestBuckets.get(key);
    const timestamps = (bucket?.timestamps || []).filter((timestamp) => now - timestamp < windowMs);
    if (timestamps.length >= limit) {
      res.setHeader("Retry-After", String(Math.ceil((windowMs - (now - timestamps[0])) / 1000)));
      return res.status(429).json({ error: "Too many attempts. Please wait and try again." });
    }
    timestamps.push(now);
    requestBuckets.set(key, { timestamps, windowMs });
    if (requestBuckets.size > 5000) {
      for (const [bucketKey, entries] of requestBuckets) {
        if (!entries.timestamps.some((timestamp) => now - timestamp < entries.windowMs)) {
          requestBuckets.delete(bucketKey);
        }
      }
    }
    next();
  };
}

function isSameOriginRequest(req, origin) {
  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }
  const forwardedProtocol = req.get("x-forwarded-proto")?.split(",")[0].trim();
  const requestProtocol = forwardedProtocol || req.protocol;
  if (requestProtocol !== "http" && requestProtocol !== "https") return false;
  try {
    return parsedOrigin.origin === new URL(`${requestProtocol}://${req.get("host")}`).origin;
  } catch {
    return false;
  }
}

app.use((req, res, next) => {
  if (CLIENT_ORIGINS.length === 0) return next();
  const origin = req.get("Origin");
  if (!origin) return next();
  if (!CLIENT_ORIGINS.includes(origin) && !isSameOriginRequest(req, origin)) {
    return res.status(403).json({ error: "Origin not allowed." });
  }

  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Admin-Key");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.vary("Origin");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: "1400kb" }));
app.use("/ranks", express.static(path.join(__dirname, "ranks"), { maxAge: "1d" }));
const frontendFiles = new Map([
  ["/", "index.html"],
  ["/index.html", "index.html"],
  ["/app.js", "app.js"],
  ["/config.js", "config.js"],
  ["/styles.css", "styles.css"],
  ["/guest-progress.mjs", "guest-progress.mjs"],
  ["/static-bot.mjs", "static-bot.mjs"],
  ["/vendor/chess.js", "node_modules/chess.js/dist/esm/chess.js"]
]);
app.get([...frontendFiles.keys()], (req, res, next) => {
  res.sendFile(path.join(__dirname, frontendFiles.get(req.path)), (error) => {
    if (error) next(error);
  });
});
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: CLIENT_ORIGINS.length ? CLIENT_ORIGINS : true } });
const games = new Map();
const botGames = new Map();
const challenges = new Map();
const pendingChallenges = new Map();
const queue = [];
const userSockets = new Map();
const tournaments = new Map();
const tournamentMembership = new Map();
const TOURNAMENT_SIZE = 16;
const TOURNAMENT_ROUNDS = [
  "Round of 16",
  "Quarterfinals",
  "Semifinals",
  "Final"
];

function publicAccount(account) {
  const experience = account.experience || 0;
  const botExperience = account.bot_experience || 0;
  return {
    id: account.id,
    username: account.username,
    experience,
    winStreak: account.win_streak || 0,
    rank: rankForExperience(experience),
    botExperience,
    botWinStreak: account.bot_win_streak || 0,
    botRank: rankForExperience(botExperience),
    avatarUrl: account.profile_picture_updated_at ? `/api/accounts/${account.id}/avatar` : null,
    badges: normalizeUsername(account.username) === DEVELOPER_USERNAME ? ["dev"] : []
  };
}

function sessionAccount(account) {
  return {
    ...publicAccount(account),
    isAdmin: Boolean(ADMIN_USERNAME && normalizeUsername(account.username) === ADMIN_USERNAME),
    email: account.email || "",
    emailVerified: Boolean(account.email_verified)
  };
}

function getAccountById(id) {
  return db.prepare(`
    SELECT id, username, username_key, email, email_verified, token_version,
      experience, win_streak, bot_experience, bot_win_streak, profile_picture_updated_at
    FROM accounts WHERE id = ?
  `).get(id);
}

function decodeProfilePicture(value) {
  if (value === undefined || value === null || value === "") return null;
  const match = typeof value === "string" && value.match(/^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) return false;
  const data = Buffer.from(match[1], "base64");
  if (data.length === 0 || data.length > MAX_PROFILE_PICTURE_BYTES ||
    data.toString("base64") !== match[1] ||
    !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return false;
  }
  return data;
}

function hashOpaqueToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function createAccountToken(accountId, purpose, email = null) {
  db.prepare("DELETE FROM account_tokens WHERE expires_at <= ?").run(Date.now());
  db.prepare("DELETE FROM account_tokens WHERE account_id = ? AND purpose = ?").run(accountId, purpose);
  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + (purpose === "verify-email" ? 24 : 1) * 60 * 60 * 1000;
  db.prepare(`
    INSERT INTO account_tokens (token_hash, account_id, purpose, email, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(hashOpaqueToken(token), accountId, purpose, email, expiresAt);
  return token;
}

function emailLink(parameter, token) {
  const url = new URL(FRONTEND_URL);
  url.searchParams.set(parameter, token);
  return url.href;
}

async function sendVerificationEmail(account, email, token = createAccountToken(account.id, "verify-email", email)) {
  await mailTransport.sendMail({
    from: SMTP_FROM,
    to: email,
    subject: "Verify your ChessOnline recovery email",
    text: `Hi ${account.username},\n\nVerify this address for ChessOnline account recovery:\n${emailLink("verifyEmail", token)}\n\nThis link expires in 24 hours. If you did not request this, you can ignore this message.`
  });
}

async function sendPasswordResetEmail(account) {
  const token = createAccountToken(account.id, "reset-password");
  await mailTransport.sendMail({
    from: SMTP_FROM,
    to: account.email,
    subject: "Reset your ChessOnline password",
    text: `Use this link to reset the password for ${account.username}:\n${emailLink("resetPassword", token)}\n\nThis link expires in one hour. If you did not request this, you can ignore this message.`
  });
}

function signToken(account) {
  return jwt.sign({ sub: account.id, ver: account.token_version || 0 }, JWT_SECRET, { expiresIn: "7d" });
}

function auth(req, res, next) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  try {
    const claims = jwt.verify(token, JWT_SECRET);
    const account = getAccountById(claims.sub);
    if (!account) return res.status(401).json({ error: "Account not found." });
    if ((claims.ver || 0) !== account.token_version) return res.status(401).json({ error: "Please sign in again." });
    req.account = account;
    next();
  } catch {
    return res.status(401).json({ error: "Please sign in again." });
  }
}

function requireAdmin(req, res, next) {
  if (!ADMIN_USERNAME || normalizeUsername(req.account.username) !== ADMIN_USERNAME) {
    return res.status(403).json({ error: "Admin access required." });
  }
  next();
}

function validAdminKey(value) {
  if (!ADMIN_ACCESS_KEY || typeof value !== "string") return false;
  const provided = Buffer.from(value);
  const expected = Buffer.from(ADMIN_ACCESS_KEY);
  return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

function requireAdminKey(req, res, next) {
  if (!ADMIN_ACCESS_KEY) {
    return res.status(503).json({ error: "Admin key is not configured on the server." });
  }
  if (!validAdminKey(req.get("X-Admin-Key"))) {
    return res.status(403).json({ error: "A valid admin key is required." });
  }
  next();
}

app.post("/api/auth/register", rateLimit(10, 60 * 60 * 1000), async (req, res) => {
  const { username, password, email: submittedEmail, profilePicture: submittedProfilePicture } = req.body || {};
  if (!validUsername(username)) {
    return res.status(400).json({ error: "Username must be 3–18 letters, numbers, or underscores." });
  }
  if (isOffensiveUsername(username)) {
    return res.status(400).json({ error: "Choose a username that follows the community guidelines." });
  }
  if (typeof password !== "string" || password.length < 8 || Buffer.byteLength(password, "utf8") > 72) {
    return res.status(400).json({ error: "Password must be between 8 and 72 characters." });
  }
  const profilePicture = decodeProfilePicture(submittedProfilePicture);
  if (profilePicture === false) {
    return res.status(400).json({ error: "Profile picture must be a PNG no larger than 1 MB." });
  }
  let email = null;
  if (submittedEmail !== undefined && submittedEmail !== null && submittedEmail !== "") {
    if (typeof submittedEmail !== "string" || !validEmail(submittedEmail.trim())) {
      return res.status(400).json({ error: "Enter a valid recovery email address." });
    }
    if (!mailTransport) {
      return res.status(503).json({ error: "Email delivery is not configured. Leave email blank or try again later." });
    }
    email = normalizeEmail(submittedEmail);
  }
  const usernameKey = normalizeUsername(username);
  if (db.prepare("SELECT 1 FROM accounts WHERE username_key = ?").get(usernameKey)) {
    return res.status(409).json({ error: "That username is already taken." });
  }
  if (email && (
    db.prepare("SELECT 1 FROM accounts WHERE email = ? COLLATE NOCASE").get(email) ||
    db.prepare(`
      SELECT 1 FROM account_tokens
      WHERE email = ? COLLATE NOCASE AND purpose = 'verify-email' AND expires_at > ?
    `).get(email, Date.now())
  )) {
    return res.status(409).json({ error: "That email address is already associated with an account." });
  }

  const id = crypto.randomUUID();
  try {
    const passwordHash = await bcrypt.hash(password, 12);
    let verificationToken;
    db.transaction(() => {
      db.prepare(`
        INSERT INTO accounts (
          id, username, username_key, password_hash, profile_picture, profile_picture_updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, username, usernameKey, passwordHash, profilePicture, profilePicture ? Date.now() : null);
      if (email) verificationToken = createAccountToken(id, "verify-email", email);
    })();
    const account = getAccountById(id);
    if (email) {
      try {
        await sendVerificationEmail(account, email, verificationToken);
      } catch (error) {
        db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
        console.error("Recovery email delivery failed:", error);
        return res.status(503).json({ error: "Could not send the verification email. No account was created; try again later." });
      }
    }
    res.status(201).json({ token: signToken(account), account: sessionAccount(account) });
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE" || error.code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
      return res.status(409).json({ error: "That username or email address is already associated with an account." });
    }
    console.error("Registration failed:", error);
    res.status(500).json({ error: "Could not create your account." });
  }
});

app.post("/api/auth/login", rateLimit(20, 15 * 60 * 1000), async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== "string" || typeof password !== "string") {
    return res.status(400).json({ error: "Enter your username and password." });
  }
  const usernameKey = normalizeUsername(username);
  const account = db.prepare("SELECT * FROM accounts WHERE username_key = ?").get(usernameKey);
  if (!account || !(await bcrypt.compare(password, account.password_hash))) {
    return res.status(401).json({ error: "Incorrect username or password." });
  }
  res.json({ token: signToken(account), account: sessionAccount(account) });
});

app.post("/api/account/email", auth, rateLimit(5, 60 * 60 * 1000), async (req, res) => {
  const submittedEmail = req.body?.email;
  if (typeof submittedEmail !== "string" || !validEmail(submittedEmail.trim())) {
    return res.status(400).json({ error: "Enter a valid recovery email address." });
  }
  if (!mailTransport) return res.status(503).json({ error: "Email delivery is not configured yet." });
  const email = normalizeEmail(submittedEmail);
  if (email === req.account.email && req.account.email_verified) {
    return res.status(409).json({ error: "That recovery email is already verified." });
  }
  const existing = db.prepare(`
    SELECT id FROM accounts WHERE email = ? COLLATE NOCASE AND email_verified = 1 AND id != ?
  `).get(email, req.account.id);
  if (existing) return res.status(409).json({ error: "That email address is already associated with an account." });

  try {
    await sendVerificationEmail(req.account, email);
    res.json({ message: "Check your inbox for the recovery email verification link." });
  } catch (error) {
    db.prepare("DELETE FROM account_tokens WHERE account_id = ? AND purpose = 'verify-email'").run(req.account.id);
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return res.status(409).json({ error: "That email address already has a pending verification." });
    }
    console.error("Recovery email delivery failed:", error);
    res.status(503).json({ error: "Could not send the verification email. Try again later." });
  }
});

app.post("/api/auth/verify-email", rateLimit(10, 60 * 60 * 1000), (req, res) => {
  const token = req.body?.token;
  if (typeof token !== "string" || token.length > 200) {
    return res.status(400).json({ error: "This verification link is invalid or expired." });
  }
  const tokenRow = db.prepare(`
    SELECT token_hash, account_id, email FROM account_tokens
    WHERE token_hash = ? AND purpose = 'verify-email' AND expires_at > ?
  `).get(hashOpaqueToken(token), Date.now());
  if (!tokenRow || !tokenRow.email) {
    return res.status(400).json({ error: "This verification link is invalid or expired." });
  }
  try {
    db.transaction(() => {
      db.prepare("UPDATE accounts SET email = ?, email_verified = 1 WHERE id = ?")
        .run(tokenRow.email, tokenRow.account_id);
      db.prepare("DELETE FROM account_tokens WHERE account_id = ? AND purpose = 'verify-email'")
        .run(tokenRow.account_id);
    })();
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return res.status(409).json({ error: "That email address is already associated with an account." });
    }
    throw error;
  }
  res.json({ verified: true, message: "Your recovery email is verified." });
});

app.post("/api/auth/forgot-username", rateLimit(5, 60 * 60 * 1000), async (req, res) => {
  const submittedEmail = req.body?.email;
  if (typeof submittedEmail !== "string" || !validEmail(submittedEmail.trim())) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }
  if (!mailTransport) return res.status(503).json({ error: "Email recovery is not configured yet." });
  const email = normalizeEmail(submittedEmail);
  const account = db.prepare(`
    SELECT username FROM accounts WHERE email = ? COLLATE NOCASE AND email_verified = 1
  `).get(email);
  if (account) {
    try {
      await mailTransport.sendMail({
        from: SMTP_FROM,
        to: email,
        subject: "Your ChessOnline username",
        text: `Your ChessOnline username is: ${account.username}\n\nIf you did not request this, you can ignore this message.`
      });
    } catch (error) {
      console.error("Username recovery email delivery failed:", error);
    }
  }
  res.json({ message: "If that address is verified, your username has been sent to it." });
});

app.post("/api/auth/forgot-password", rateLimit(5, 60 * 60 * 1000), async (req, res) => {
  const { username, email: submittedEmail } = req.body || {};
  if (typeof username !== "string" || typeof submittedEmail !== "string" ||
      !validEmail(submittedEmail.trim())) {
    return res.status(400).json({ error: "Enter your username and a valid email address." });
  }
  if (!mailTransport) return res.status(503).json({ error: "Email recovery is not configured yet." });
  const account = db.prepare(`
    SELECT id, username, email FROM accounts
    WHERE username_key = ? AND email = ? COLLATE NOCASE AND email_verified = 1
  `).get(normalizeUsername(username), normalizeEmail(submittedEmail));
  if (account) {
    try {
      await sendPasswordResetEmail(account);
    } catch (error) {
      db.prepare("DELETE FROM account_tokens WHERE account_id = ? AND purpose = 'reset-password'").run(account.id);
      console.error("Password recovery email delivery failed:", error);
    }
  }
  res.json({ message: "If those details match a verified account, a password reset link has been sent." });
});

app.post("/api/auth/reset-password", rateLimit(10, 60 * 60 * 1000), async (req, res) => {
  const { token, password } = req.body || {};
  if (typeof token !== "string" || token.length > 200 ||
      typeof password !== "string" || password.length < 8 || Buffer.byteLength(password, "utf8") > 72) {
    return res.status(400).json({ error: "Enter a valid reset link and a password between 8 and 72 characters." });
  }
  const tokenRow = db.prepare(`
    SELECT account_id FROM account_tokens
    WHERE token_hash = ? AND purpose = 'reset-password' AND expires_at > ?
  `).get(hashOpaqueToken(token), Date.now());
  if (!tokenRow) return res.status(400).json({ error: "This reset link is invalid or expired." });
  const passwordHash = await bcrypt.hash(password, 12);
  db.transaction(() => {
    db.prepare("UPDATE accounts SET password_hash = ?, token_version = token_version + 1 WHERE id = ?")
      .run(passwordHash, tokenRow.account_id);
    db.prepare("DELETE FROM account_tokens WHERE account_id = ? AND purpose = 'reset-password'")
      .run(tokenRow.account_id);
  })();
  for (const socketId of userSockets.get(tokenRow.account_id) || []) {
    io.sockets.sockets.get(socketId)?.disconnect(true);
  }
  res.json({ message: "Your password has been reset. You can now sign in." });
});

app.get("/api/me", auth, (req, res) => res.json({ account: sessionAccount(req.account) }));

app.get("/api/accounts/:id/avatar", (req, res) => {
  const account = db.prepare("SELECT profile_picture FROM accounts WHERE id = ?").get(req.params.id);
  if (!account || !account.profile_picture) return res.sendStatus(404);
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", "public, max-age=300");
  res.send(account.profile_picture);
});

app.post("/api/admin/verify-key", auth, requireAdmin, (req, res) => {
  if (!ADMIN_ACCESS_KEY) {
    return res.status(503).json({ error: "Admin key is not configured on the server." });
  }
  if (!validAdminKey(req.body?.key)) {
    return res.status(403).json({ error: "Invalid admin key." });
  }
  res.json({ verified: true });
});

app.get("/api/admin/users", auth, requireAdmin, requireAdminKey, (_req, res) => {
  const users = db.prepare("SELECT id, username, experience, win_streak FROM accounts ORDER BY username COLLATE NOCASE")
    .all()
    .map(publicAccount);
  res.json({ users });
});

app.patch("/api/admin/users/:id/progression", auth, requireAdmin, requireAdminKey, (req, res) => {
  const account = getAccountById(req.params.id);
  if (!account) return res.status(404).json({ error: "Account not found." });

  const body = req.body || {};
  const fields = Object.keys(body);
  if (fields.length !== 1 || !["rank", "experience"].includes(fields[0])) {
    return res.status(400).json({ error: "Set either rank or experience." });
  }

  let experience;
  if (fields[0] === "rank") {
    if (!Number.isInteger(body.rank) || body.rank < 1 || body.rank > MAX_RANK) {
      return res.status(400).json({ error: `Rank must be an integer from 1 to ${MAX_RANK}.` });
    }
    experience = experienceForRank(body.rank);
  } else {
    if (!Number.isSafeInteger(body.experience) || body.experience < 0) {
      return res.status(400).json({ error: "Experience must be a non-negative safe integer." });
    }
    experience = body.experience;
  }

  db.prepare("UPDATE accounts SET experience = ? WHERE id = ?").run(experience, account.id);
  res.json({ account: publicAccount(getAccountById(account.id)) });
});

function removeExpiredBotGames() {
  const expiration = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, game] of botGames) {
    if (game.createdAt < expiration) botGames.delete(id);
  }
}

function botMatchPayload(game) {
  const history = game.chess.history({ verbose: true });
  const previousMove = history[history.length - 1];
  return {
    gameId: game.id,
    color: "white",
    fen: game.chess.fen(),
    history: game.chess.history(),
    lastMove: previousMove ? { from: previousMove.from, to: previousMove.to } : null,
    opponent: { username: "Chess Bot", experience: 0, rank: rankForExperience(0) }
  };
}

function botMoveState(game, move) {
  return {
    fen: game.chess.fen(),
    history: game.chess.history(),
    turn: game.chess.turn(),
    check: game.chess.isCheck(),
    move: { from: move.from, to: move.to, san: move.san, flags: move.flags },
    lastMove: { from: move.from, to: move.to }
  };
}

function finishBotGame(game, outcome, reason) {
  const account = getAccountById(game.userId);
  const botRank = rankForExperience(account.bot_experience).level;
  const reward = experienceForResult(outcome, botRank, 1, account.bot_win_streak);
  const experienceGained = reason === "resignation"
    ? -Math.min(10, account.bot_experience)
    : reward.experience;
  db.prepare("UPDATE accounts SET bot_experience = ?, bot_win_streak = ? WHERE id = ?")
    .run(Math.max(0, account.bot_experience + experienceGained), reward.winStreak, account.id);
  botGames.delete(game.id);
  return {
    outcome,
    reason,
    experienceGained,
    account: publicAccount(getAccountById(account.id))
  };
}

app.post("/api/bot/matches", auth, (req, res) => {
  removeExpiredBotGames();
  const existingGame = [...botGames.values()].find((game) => game.userId === req.account.id);
  if (existingGame) return res.json(botMatchPayload(existingGame));
  if (playerIsBusy(req.account.id)) {
    return res.status(409).json({ error: "Finish your current game before starting a bot game." });
  }

  const game = { id: crypto.randomUUID(), userId: req.account.id, chess: new Chess(), createdAt: Date.now() };
  botGames.set(game.id, game);
  res.status(201).json(botMatchPayload(game));
});

app.post("/api/bot/games/:id/move", auth, (req, res) => {
  removeExpiredBotGames();
  const game = botGames.get(req.params.id);
  if (!game || game.userId !== req.account.id) {
    return res.status(404).json({ error: "Bot game not found. Start a new game." });
  }
  if (game.chess.turn() !== "w") {
    return res.status(409).json({ error: "Wait for the bot to move." });
  }

  let playerMove;
  try {
    const { from, to, promotion } = req.body || {};
    playerMove = game.chess.move({ from, to, promotion: promotion || "q" });
  } catch {
    return res.status(400).json({ error: "Illegal move." });
  }

  const moves = [botMoveState(game, playerMove)];
  let result = null;
  if (game.chess.isCheckmate()) {
    result = finishBotGame(game, "win", "checkmate");
  } else if (game.chess.isDraw()) {
    result = finishBotGame(game, "draw", game.chess.isStalemate() ? "stalemate" : "draw");
  } else {
    const botMove = chooseBotMove(game.chess);
    game.chess.move({ from: botMove.from, to: botMove.to, promotion: botMove.promotion });
    moves.push(botMoveState(game, botMove));
    if (game.chess.isCheckmate()) {
      result = finishBotGame(game, "loss", "checkmate");
    } else if (game.chess.isDraw()) {
      result = finishBotGame(game, "draw", game.chess.isStalemate() ? "stalemate" : "draw");
    }
  }
  res.json({ moves, result });
});

app.post("/api/bot/games/:id/resign", auth, (req, res) => {
  removeExpiredBotGames();
  const game = botGames.get(req.params.id);
  if (!game || game.userId !== req.account.id) {
    return res.status(404).json({ error: "Bot game not found." });
  }
  res.json({ result: finishBotGame(game, "loss", "resignation") });
});

app.get("/api/friends", auth, (req, res) => {
  const rows = db.prepare(`
    SELECT f.user_id, f.friend_id, f.status, a.id, a.username, a.experience, a.win_streak
    FROM friendships f
    JOIN accounts a ON a.id = CASE WHEN f.user_id = ? THEN f.friend_id ELSE f.user_id END
    WHERE f.user_id = ? OR f.friend_id = ?
    ORDER BY f.created_at DESC
  `).all(req.account.id, req.account.id, req.account.id);
  res.json({
    friends: rows.filter((row) => row.status === "accepted").map((row) => ({
      ...publicAccount(row), online: (userSockets.get(row.id)?.size || 0) > 0
    })),
    incoming: rows.filter((row) => row.status === "pending" && row.friend_id === req.account.id)
      .map((row) => publicAccount(row)),
    outgoing: rows.filter((row) => row.status === "pending" && row.user_id === req.account.id)
      .map((row) => publicAccount(row))
  });
});

app.post("/api/friends", auth, (req, res) => {
  const submittedUsername = req.body?.username;
  const username = typeof submittedUsername === "string" ? submittedUsername.trim().normalize("NFKC") : "";
  if (!validUsername(username)) return res.status(400).json({ error: "Enter a valid username." });
  const friend = db.prepare(`
    SELECT id, username, experience, win_streak
    FROM accounts
    WHERE username_key = ? OR username = ? COLLATE NOCASE
  `).get(normalizeUsername(username), username);
  if (!friend) return res.status(404).json({ error: "No account found with that username." });
  if (friend.id === req.account.id) return res.status(400).json({ error: "You cannot add yourself." });
  const existing = db.prepare(`
    SELECT status FROM friendships
    WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)
  `).get(req.account.id, friend.id, friend.id, req.account.id);
  if (existing?.status === "accepted") return res.status(409).json({ error: "You are already friends." });
  if (existing?.status === "pending") {
    if (db.prepare("SELECT 1 FROM friendships WHERE user_id = ? AND friend_id = ? AND status = 'pending'")
      .get(friend.id, req.account.id)) {
      db.prepare("UPDATE friendships SET status = 'accepted' WHERE user_id = ? AND friend_id = ?")
        .run(friend.id, req.account.id);
      return res.json({ message: `You and ${friend.username} are now friends.` });
    }
    return res.status(409).json({ error: "A friend request is already pending." });
  }
  db.prepare("INSERT INTO friendships (user_id, friend_id, status) VALUES (?, ?, 'pending')")
    .run(req.account.id, friend.id);
  res.status(201).json({ message: `Friend request sent to ${friend.username}.` });
});

app.post("/api/friends/:id/accept", auth, (req, res) => {
  const result = db.prepare(`
    UPDATE friendships SET status = 'accepted'
    WHERE user_id = ? AND friend_id = ? AND status = 'pending'
  `).run(req.params.id, req.account.id);
  if (!result.changes) return res.status(404).json({ error: "No incoming request from that account." });
  res.json({ message: "Friend request accepted." });
});

app.delete("/api/friends/:id", auth, (req, res) => {
  const result = db.prepare(`
    DELETE FROM friendships
    WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)
  `).run(req.account.id, req.params.id, req.params.id, req.account.id);
  if (!result.changes) return res.status(404).json({ error: "Friend or request not found." });
  res.status(204).end();
});

app.get("/api/health", (_req, res) => res.json({ status: "ok" }));

function emitToPlayer(game, accountId, event, payload) {
  const socketId = game.socketIds[accountId];
  if (socketId) io.to(socketId).emit(event, payload);
}

function clockSnapshot(game) {
  const clocks = { ...game.clocks };
  if (!game.finished) clocks[game.chess.turn()] -= Math.max(0, Date.now() - game.turnStartedAt);
  return clocks;
}

function hasRecentRankedPairing(firstId, secondId) {
  return Boolean(db.prepare(`
    SELECT 1 FROM games
    WHERE ranked = 1
      AND created_at >= datetime('now', '-24 hours')
      AND ((white_id = ? AND black_id = ?) OR (white_id = ? AND black_id = ?))
    LIMIT 1
  `).get(firstId, secondId, secondId, firstId));
}

function finishGame(game, result, reason, resignedById = null) {
  if (game.finished) return;
  const clocks = clockSnapshot(game);
  if (reason === "timeout") clocks[game.chess.turn()] = 0;
  const white = getAccountById(game.whiteId);
  const black = getAccountById(game.blackId);
  if (resignedById && resignedById !== white.id && resignedById !== black.id) {
    throw new Error("Resigning player is not part of this game.");
  }
  const isResignation = reason === "resignation" || resignedById !== null;
  game.finished = true;
  const score = result === "1-0" ? 1 : result === "0-1" ? 0 : 0.5;
  const whiteOutcome = score === 1 ? "win" : score === 0.5 ? "draw" : "loss";
  const blackOutcome = score === 0 ? "win" : score === 0.5 ? "draw" : "loss";
  const whiteRank = rankForExperience(white.experience).level;
  const blackRank = rankForExperience(black.experience).level;
  const repeatPairing = game.ranked && hasRecentRankedPairing(white.id, black.id);
  const progressionAllowed = game.ranked && !repeatPairing;
  const whiteReward = progressionAllowed
    ? experienceForResult(whiteOutcome, whiteRank, blackRank, white.win_streak)
    : { experience: 0, winStreak: white.win_streak };
  const blackReward = progressionAllowed
    ? experienceForResult(blackOutcome, blackRank, whiteRank, black.win_streak)
    : { experience: 0, winStreak: black.win_streak };
  if (isResignation) {
    const whiteResigned = resignedById ? resignedById === white.id : whiteOutcome === "loss";
    const resigningReward = whiteResigned ? whiteReward : blackReward;
    const winnerReward = whiteResigned ? blackReward : whiteReward;
    const resigningAccount = whiteResigned ? white : black;
    resigningReward.experience = -Math.min(10, resigningAccount.experience);
    resigningReward.winStreak = 0;
    winnerReward.experience = 0;
    winnerReward.winStreak = whiteResigned ? black.win_streak : white.win_streak;
  }
  const whiteExperience = Math.max(0, white.experience + whiteReward.experience);
  const blackExperience = Math.max(0, black.experience + blackReward.experience);
  const update = db.transaction(() => {
    db.prepare("UPDATE accounts SET experience = ?, win_streak = ? WHERE id = ?")
      .run(whiteExperience, whiteReward.winStreak, white.id);
    db.prepare("UPDATE accounts SET experience = ?, win_streak = ? WHERE id = ?")
      .run(blackExperience, blackReward.winStreak, black.id);
    db.prepare(`
      INSERT INTO games (id, white_id, black_id, result, pgn, white_xp, black_xp, ranked)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(game.id, white.id, black.id, result, game.chess.pgn(),
      whiteReward.experience, blackReward.experience, game.ranked ? 1 : 0);
  });
  update();
  const payload = {
    gameId: game.id, result, reason, pgn: game.chess.pgn(), clocks,
    tournamentId: game.tournament?.id || null,
    progressionBlocked: game.ranked && repeatPairing
      ? "Repeat matches against the same opponent do not earn EXP for 24 hours."
      : !game.ranked
        ? "Friend challenge games do not affect rank EXP."
        : isResignation
          ? "Resignation gives no EXP to the opponent."
          : null,
    white: {
      ...publicAccount({ ...white, experience: whiteExperience, win_streak: whiteReward.winStreak }),
      experienceGained: whiteReward.experience
    },
    black: {
      ...publicAccount({ ...black, experience: blackExperience, win_streak: blackReward.winStreak }),
      experienceGained: blackReward.experience
    }
  };
  emitToPlayer(game, white.id, "game:over", payload);
  emitToPlayer(game, black.id, "game:over", payload);
  if (game.tournament) resolveTournamentGame(game, result);
}

function matchPlayers(first, second, tournamentContext = null) {
  const id = crypto.randomUUID();
  const chess = new Chess();
  const whiteId = tournamentContext?.whiteId ||
    (Math.random() < 0.5 ? first.userId : second.userId);
  const blackId = whiteId === first.userId ? second.userId : first.userId;
  const players = { [first.userId]: first, [second.userId]: second };
  const game = {
    id, chess, whiteId, blackId, players,
    ranked: first.rated !== false && second.rated !== false,
    socketIds: { [first.userId]: first.socketId, [second.userId]: second.socketId },
    timeControl: first.timeControl,
    clocks: { w: first.timeControl, b: first.timeControl },
    turnStartedAt: Date.now(), finished: false,
    tournament: tournamentContext ? {
      id: tournamentContext.id,
      roundIndex: tournamentContext.roundIndex,
      matchIndex: tournamentContext.matchIndex,
      tiebreakNumber: tournamentContext.tiebreakNumber
    } : null
  };
  games.set(id, game);
  for (const [userId, entry] of Object.entries(players)) {
    entry.socket.emit("match:found", {
      gameId: id,
      color: userId === whiteId ? "white" : "black",
      opponent: publicAccount(getAccountById(userId === whiteId ? blackId : whiteId)),
      fen: chess.fen(), clocks: game.clocks, timeControl: game.timeControl,
      tournamentId: game.tournament?.id || null,
      tournamentRound: game.tournament ? game.tournament.roundIndex + 1 : null,
      tiebreakNumber: game.tournament?.tiebreakNumber || 0
    });
  }
  return game;
}

function playerIsBusy(userId, ignoreChallengeId = null) {
  return queue.some((entry) => entry.userId === userId) ||
    tournamentMembership.has(userId) ||
    [...botGames.values()].some((game) => game.userId === userId) ||
    [...games.values()].some((game) => !game.finished && game.players[userId]) ||
    (pendingChallenges.has(userId) && pendingChallenges.get(userId) !== ignoreChallengeId);
}

function areMutualFriends(firstId, secondId) {
  return Boolean(db.prepare(`
    SELECT 1 FROM friendships
    WHERE status = 'accepted'
      AND ((user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?))
  `).get(firstId, secondId, secondId, firstId));
}

function activeSocketFor(userId) {
  for (const socketId of userSockets.get(userId) || []) {
    const socket = io.sockets.sockets.get(socketId);
    if (socket) return { socketId, socket };
  }
  return null;
}

function tournamentPlayerView(userId) {
  const account = getAccountById(userId);
  if (!account) return null;
  const rank = rankForExperience(account.experience);
  return {
    id: account.id,
    username: account.username,
    rank: rank.level,
    rankName: rank.name,
    rankImage: rank.image
  };
}

function publicTournamentState(tournament) {
  const entrants = Array.from({ length: TOURNAMENT_SIZE }, (_unused, index) => {
    const entrant = tournament.players[index];
    if (!entrant) return null;
    return {
      ...tournamentPlayerView(entrant.userId),
      status: entrant.userId === tournament.championId
        ? "champion"
        : tournament.eliminated.has(entrant.userId)
          ? "eliminated"
          : "active"
    };
  });
  const rounds = TOURNAMENT_ROUNDS.map((title, roundIndex) => {
    const matchCount = TOURNAMENT_SIZE / (2 ** (roundIndex + 1));
    const roundMatches = tournament.rounds[roundIndex] || [];
    return {
      title,
      matches: Array.from({ length: matchCount }, (_unused, matchIndex) => {
        const match = roundMatches[matchIndex];
        const playerIds = match?.playerIds || (roundIndex === 0
          ? [tournament.players[matchIndex * 2]?.userId || null, tournament.players[matchIndex * 2 + 1]?.userId || null]
          : [null, null]);
        return {
          players: playerIds.map((id) => id ? tournamentPlayerView(id) : null),
          status: match?.status || (roundIndex === 0 ? "searching" : "waiting"),
          winnerId: match?.winnerId || null,
          tiebreaks: match?.tiebreaks || 0
        };
      })
    };
  });
  return {
    id: tournament.id,
    status: tournament.status,
    timeControl: tournament.timeControl,
    playerCount: tournament.players.length,
    maxPlayers: TOURNAMENT_SIZE,
    currentRound: tournament.currentRound,
    championId: tournament.championId,
    entrants,
    rounds
  };
}

function broadcastTournamentState(tournament) {
  const payload = publicTournamentState(tournament);
  for (const entrant of tournament.players) {
    for (const socketId of userSockets.get(entrant.userId) || []) {
      io.to(socketId).emit("tournament:state", payload);
    }
  }
}

function tournamentMatchEntry(userId, timeControl) {
  const active = activeSocketFor(userId);
  if (!active) return null;
  return {
    userId,
    socketId: active.socketId,
    socket: active.socket,
    timeControl,
    rank: rankForExperience(getAccountById(userId).experience).level,
    queuedAt: Date.now()
  };
}

function startTournamentMatch(tournament, match, forcedWhiteId = null) {
  if (tournament.status !== "playing" || match.status === "completed" || match.gameId) return;
  const [firstId, secondId] = match.playerIds;
  const firstActive = activeSocketFor(firstId);
  const secondActive = activeSocketFor(secondId);
  if (!firstActive || !secondActive) {
    match.status = "waiting";
    broadcastTournamentState(tournament);
    if (!match.presenceTimer) {
      match.presenceTimer = setTimeout(() => {
        match.presenceTimer = null;
        if (tournament.status !== "playing" || match.status !== "waiting") return;
        const firstNow = activeSocketFor(firstId);
        const secondNow = activeSocketFor(secondId);
        if (!firstNow && !secondNow) {
          broadcastTournamentState(tournament);
          return;
        }
        if (!firstNow || !secondNow) {
          const winnerId = firstNow ? firstId : secondId;
          const loserId = firstNow ? secondId : firstId;
          match.status = "completed";
          match.winnerId = winnerId;
          tournament.eliminated.add(loserId);
          settleTournamentRound(tournament);
          return;
        }
        startTournamentMatch(tournament, match, forcedWhiteId);
      }, 30_000);
      match.presenceTimer.unref();
    }
    return;
  }
  clearTimeout(match.presenceTimer);
  match.presenceTimer = null;
  const first = tournamentMatchEntry(firstId, match.tiebreaks ? 180_000 : tournament.timeControl);
  const second = tournamentMatchEntry(secondId, match.tiebreaks ? 180_000 : tournament.timeControl);
  if (!first || !second) return;
  match.status = match.tiebreaks ? "tiebreak" : "playing";
  const game = matchPlayers(first, second, {
    id: tournament.id,
    roundIndex: tournament.currentRound,
    matchIndex: match.index,
    tiebreakNumber: match.tiebreaks,
    ...(forcedWhiteId ? { whiteId: forcedWhiteId } : {})
  });
  match.gameId = game.id;
  broadcastTournamentState(tournament);
}

function startTournament(tournament) {
  tournament.status = "playing";
  tournament.currentRound = 0;
  tournament.rounds[0] = Array.from({ length: TOURNAMENT_SIZE / 2 }, (_unused, index) => ({
    index,
    playerIds: [
      tournament.players[index * 2].userId,
      tournament.players[index * 2 + 1].userId
    ],
    gameId: null,
    winnerId: null,
    status: "waiting",
    tiebreaks: 0,
    presenceTimer: null
  }));
  broadcastTournamentState(tournament);
  for (const match of tournament.rounds[0]) startTournamentMatch(tournament, match);
}

function settleTournamentRound(tournament) {
  const completedRound = tournament.rounds[tournament.currentRound] || [];
  if (!completedRound.length || !completedRound.every((match) => match.status === "completed")) {
    broadcastTournamentState(tournament);
    return;
  }
  const winners = completedRound.map((match) => match.winnerId).filter(Boolean);
  if (tournament.currentRound === TOURNAMENT_ROUNDS.length - 1) {
    tournament.status = "completed";
    tournament.championId = winners[0] || null;
    broadcastTournamentState(tournament);
    for (const entrant of tournament.players) {
      if (tournamentMembership.get(entrant.userId) === tournament.id) {
        tournamentMembership.delete(entrant.userId);
      }
    }
    setTimeout(() => tournaments.delete(tournament.id), 10 * 60_000).unref();
    return;
  }
  if (!winners.length) {
    tournament.status = "completed";
    broadcastTournamentState(tournament);
    for (const entrant of tournament.players) tournamentMembership.delete(entrant.userId);
    setTimeout(() => tournaments.delete(tournament.id), 10 * 60_000).unref();
    return;
  }
  tournament.currentRound += 1;
  const nextMatches = [];
  for (let index = 0; index < winners.length; index += 2) {
    nextMatches.push({
      index: nextMatches.length,
      playerIds: [winners[index], winners[index + 1]],
      gameId: null,
      winnerId: null,
      status: "waiting",
      tiebreaks: 0,
      presenceTimer: null
    });
  }
  tournament.rounds[tournament.currentRound] = nextMatches;
  broadcastTournamentState(tournament);
  for (const match of nextMatches) startTournamentMatch(tournament, match);
}

function resolveTournamentGame(game, result) {
  const tournament = tournaments.get(game.tournament.id);
  const match = tournament?.rounds[game.tournament.roundIndex]?.[game.tournament.matchIndex];
  if (!tournament || !match || match.gameId !== game.id) return;
  match.gameId = null;
  if (result === "1/2-1/2") {
    match.tiebreaks += 1;
    match.status = "tiebreak";
    broadcastTournamentState(tournament);
    startTournamentMatch(tournament, match, game.blackId);
    return;
  }
  const winnerId = result === "1-0" ? game.whiteId : game.blackId;
  const loserId = winnerId === game.whiteId ? game.blackId : game.whiteId;
  match.status = "completed";
  match.winnerId = winnerId;
  tournament.eliminated.add(loserId);
  settleTournamentRound(tournament);
}

function leaveTournament(userId, socket) {
  const tournamentId = tournamentMembership.get(userId);
  const tournament = tournaments.get(tournamentId);
  if (!tournament) {
    tournamentMembership.delete(userId);
    socket?.emit("tournament:left");
    return;
  }
  if (tournament.status !== "searching") {
    socket?.emit("tournament:error", { error: "This tournament has started and cannot be left." });
    return;
  }
  tournament.players = tournament.players.filter((entrant) => entrant.userId !== userId);
  tournamentMembership.delete(userId);
  if (tournament.players.length) broadcastTournamentState(tournament);
  else tournaments.delete(tournament.id);
  socket?.emit("tournament:left");
}

function clearChallenge(challenge) {
  clearTimeout(challenge.timer);
  challenges.delete(challenge.id);
  if (pendingChallenges.get(challenge.challengerId) === challenge.id) {
    pendingChallenges.delete(challenge.challengerId);
  }
  if (pendingChallenges.get(challenge.challengedId) === challenge.id) {
    pendingChallenges.delete(challenge.challengedId);
  }
}

io.use((socket, next) => {
  try {
    const claims = jwt.verify(socket.handshake.auth?.token, JWT_SECRET);
    const account = getAccountById(claims.sub);
    if (!account) return next(new Error("Please sign in again."));
    if ((claims.ver || 0) !== account.token_version) return next(new Error("Please sign in again."));
    socket.account = account;
    next();
  } catch {
    next(new Error("Please sign in to play."));
  }
});

io.on("connection", (socket) => {
  const account = socket.account;
  if (!userSockets.has(account.id)) userSockets.set(account.id, new Set());
  userSockets.get(account.id).add(socket.id);
  io.emit("presence:update", { id: account.id, online: true });
  io.emit("presence:count", { count: userSockets.size });

  for (const game of games.values()) {
    if (game.finished || game.socketIds[account.id] !== null || !game.players[account.id]) continue;
    game.socketIds[account.id] = socket.id;
    const opponentId = account.id === game.whiteId ? game.blackId : game.whiteId;
    const history = game.chess.history({ verbose: true });
    const lastMove = history.length ? { from: history[history.length - 1].from, to: history[history.length - 1].to } : null;
    socket.emit("game:resume", {
      gameId: game.id, color: account.id === game.whiteId ? "white" : "black",
      opponent: publicAccount(getAccountById(opponentId)),
      fen: game.chess.fen(), history: game.chess.history(), clocks: clockSnapshot(game),
      timeControl: game.timeControl, turn: game.chess.turn(), check: game.chess.isCheck(), lastMove,
      tournamentId: game.tournament?.id || null
    });
    emitToPlayer(game, opponentId, "game:opponent-reconnected", {});
  }

  const tournamentId = tournamentMembership.get(account.id);
  const tournament = tournaments.get(tournamentId);
  if (tournament) {
    socket.emit("tournament:state", publicTournamentState(tournament));
    if (tournament.status === "playing") {
      for (const match of tournament.rounds[tournament.currentRound] || []) {
        if (match.status === "waiting" && match.playerIds.includes(account.id)) {
          startTournamentMatch(tournament, match);
        }
      }
    }
  } else socket.emit("tournament:left");

  socket.on("match:join", (options = {}) => {
    const timeControl = options && typeof options === "object" ? options.timeControl ?? 600_000 : 600_000;
    removeExpiredBotGames();
    if (queue.some((entry) => entry.socketId === socket.id)) return;
    if (![180_000, 600_000].includes(timeControl)) {
      socket.emit("match:error", { error: "Choose a supported time control." });
      return;
    }
    if (playerIsBusy(account.id)) {
      socket.emit("match:error", { error: "You already have a match or game in progress." });
      return;
    }
    const seeking = {
      userId: account.id, socketId: socket.id, socket,
      rank: rankForExperience(account.experience).level,
      timeControl, queuedAt: Date.now()
    };
    const now = Date.now();
    const opponentIndex = queue.findIndex((entry) => {
      const tolerance = 1 + Math.floor((now - Math.min(entry.queuedAt, seeking.queuedAt)) / 10_000);
      return entry.userId !== account.id && entry.timeControl === seeking.timeControl &&
        Math.abs(entry.rank - seeking.rank) <= tolerance;
    });
    if (opponentIndex >= 0) {
      const [opponent] = queue.splice(opponentIndex, 1);
      matchPlayers(opponent, seeking);
    } else {
      queue.push(seeking);
      socket.emit("match:queued", { position: queue.length });
    }
  });

  socket.on("match:leave", () => {
    const index = queue.findIndex((entry) => entry.socketId === socket.id);
    if (index >= 0) queue.splice(index, 1);
    socket.emit("match:left");
  });

  socket.on("tournament:join", (options = {}) => {
    const timeControl = options && typeof options === "object" ? options.timeControl ?? 600_000 : 600_000;
    if (![180_000, 600_000].includes(timeControl)) {
      socket.emit("tournament:error", { error: "Choose a supported time control." });
      return;
    }
    const existingId = tournamentMembership.get(account.id);
    const existing = tournaments.get(existingId);
    if (existing) {
      socket.emit("tournament:state", publicTournamentState(existing));
      return;
    }
    if (existingId) tournamentMembership.delete(account.id);
    if (playerIsBusy(account.id)) {
      socket.emit("tournament:error", { error: "Finish your current game or leave other matchmaking before joining a tournament." });
      return;
    }
    let target = [...tournaments.values()].find((entry) =>
      entry.status === "searching" && entry.timeControl === timeControl && entry.players.length < TOURNAMENT_SIZE
    );
    if (!target) {
      target = {
        id: crypto.randomUUID(),
        timeControl,
        status: "searching",
        players: [],
        rounds: [],
        currentRound: 0,
        championId: null,
        eliminated: new Set(),
        createdAt: Date.now()
      };
      tournaments.set(target.id, target);
    }
    target.players.push({ userId: account.id });
    tournamentMembership.set(account.id, target.id);
    if (target.players.length === TOURNAMENT_SIZE) startTournament(target);
    else broadcastTournamentState(target);
  });

  socket.on("tournament:leave", () => leaveTournament(account.id, socket));

  socket.on("challenge:send", ({ friendId, timeControl = 600_000 } = {}) => {
    if (typeof friendId !== "string" || friendId === account.id ||
        ![180_000, 600_000].includes(timeControl)) {
      socket.emit("challenge:error", { error: "Choose an online friend and a supported time control." });
      return;
    }
    if (!areMutualFriends(account.id, friendId)) {
      socket.emit("challenge:error", { error: "You can only challenge a friend who has accepted your request." });
      return;
    }
    if (playerIsBusy(account.id) || playerIsBusy(friendId)) {
      socket.emit("challenge:error", { error: "You or your friend already has a game, queue, or challenge in progress." });
      return;
    }
    if (!activeSocketFor(friendId)) {
      socket.emit("challenge:error", { error: "That friend is currently offline." });
      return;
    }

    const challenge = {
      id: crypto.randomUUID(),
      challengerId: account.id,
      challengedId: friendId,
      timeControl,
      createdAt: Date.now()
    };
    challenges.set(challenge.id, challenge);
    pendingChallenges.set(challenge.challengerId, challenge.id);
    pendingChallenges.set(challenge.challengedId, challenge.id);
    for (const socketId of userSockets.get(friendId) || []) {
      io.to(socketId).emit("challenge:incoming", {
        challengeId: challenge.id,
        challenger: publicAccount(getAccountById(account.id)),
        timeControl
      });
    }
    socket.emit("challenge:sent", {
      challengeId: challenge.id,
      username: getAccountById(friendId).username
    });
    challenge.timer = setTimeout(() => {
      clearChallenge(challenge);
      for (const socketId of userSockets.get(challenge.challengerId) || []) {
        io.to(socketId).emit("challenge:expired", { challengeId: challenge.id });
      }
      for (const socketId of userSockets.get(challenge.challengedId) || []) {
        io.to(socketId).emit("challenge:expired", { challengeId: challenge.id });
      }
    }, 60_000).unref();
  });

  socket.on("challenge:respond", ({ challengeId, accept } = {}) => {
    const challenge = challenges.get(challengeId);
    if (!challenge || challenge.challengedId !== account.id || typeof accept !== "boolean") {
      socket.emit("challenge:error", { error: "That challenge is no longer available." });
      return;
    }
    if (Date.now() - challenge.createdAt >= 60_000) {
      clearChallenge(challenge);
      socket.emit("challenge:expired", { challengeId });
      return;
    }
    if (!areMutualFriends(challenge.challengerId, challenge.challengedId)) {
      clearChallenge(challenge);
      socket.emit("challenge:error", { error: "You must still be accepted friends to start this game." });
      return;
    }
    if (!accept) {
      clearChallenge(challenge);
      for (const socketId of userSockets.get(challenge.challengerId) || []) {
        io.to(socketId).emit("challenge:declined", { username: account.username, challengeId });
      }
      return;
    }

    const challenger = activeSocketFor(challenge.challengerId);
    if (!challenger || playerIsBusy(challenge.challengerId, challenge.id) ||
        playerIsBusy(account.id, challenge.id)) {
      clearChallenge(challenge);
      socket.emit("challenge:error", { error: "The challenge can no longer be started." });
      return;
    }
    clearChallenge(challenge);
    matchPlayers({
      userId: challenge.challengerId,
      socketId: challenger.socketId,
      socket: challenger.socket,
      rated: false,
      timeControl: challenge.timeControl,
      rank: rankForExperience(getAccountById(challenge.challengerId).experience).level,
      queuedAt: Date.now()
    }, {
      userId: account.id,
      socketId: socket.id,
      socket,
      rated: false,
      timeControl: challenge.timeControl,
      rank: rankForExperience(account.experience).level,
      queuedAt: Date.now()
    });
  });

  socket.on("game:resign", ({ gameId } = {}) => {
    const game = games.get(gameId);
    if (!game || game.finished || !game.players[account.id] || game.socketIds[account.id] !== socket.id) return;
    finishGame(game, account.id === game.whiteId ? "0-1" : "1-0", "resignation", account.id);
  });

  socket.on("game:move", ({ gameId, from, to, promotion } = {}) => {
    const game = games.get(gameId);
    if (!game || game.finished || !game.players[account.id]) return;
    if (game.socketIds[account.id] !== socket.id) return socket.emit("game:error", { error: "This game is active in another session." });
    const color = account.id === game.whiteId ? "w" : "b";
    if (game.chess.turn() !== color) return socket.emit("game:error", { error: "It is not your turn." });
    const clocks = clockSnapshot(game);
    if (clocks[color] <= 0) {
      finishGame(game, game.chess.isInsufficientMaterial() ? "1/2-1/2" : color === "w" ? "0-1" : "1-0", "timeout");
      return;
    }
    let move;
    try {
      move = game.chess.move({ from, to, promotion: promotion || "q" });
    } catch {
      return socket.emit("game:error", { error: "Illegal move." });
    }
    const elapsed = Date.now() - game.turnStartedAt;
    game.clocks[color] = Math.max(0, game.clocks[color] - elapsed);
    game.turnStartedAt = Date.now();
    const state = {
      gameId, fen: game.chess.fen(), move: { from: move.from, to: move.to, san: move.san, flags: move.flags },
      pgn: game.chess.pgn(), history: game.chess.history(), clocks: { ...game.clocks }, turn: game.chess.turn(),
      check: game.chess.isCheck(), lastMove: { from: move.from, to: move.to }
    };
    io.to(game.socketIds[game.whiteId]).emit("game:state", state);
    io.to(game.socketIds[game.blackId]).emit("game:state", state);
    if (game.chess.isCheckmate()) finishGame(game, color === "w" ? "1-0" : "0-1", "checkmate");
    else if (game.chess.isDraw()) finishGame(game, "1/2-1/2", game.chess.isStalemate() ? "stalemate" : "draw");
  });

  socket.on("game:chat", (payload) => {
    const gameId = payload && typeof payload === "object" ? payload.gameId : null;
    const submittedMessage = payload && typeof payload === "object" ? payload.message : null;
    const game = games.get(gameId);
    if (!game || game.finished || !game.players[account.id] || game.socketIds[account.id] !== socket.id) {
      return socket.emit("game:chat:error", { error: "Chat is only available in your active game." });
    }
    if (typeof submittedMessage !== "string" || !submittedMessage.trim()) {
      return socket.emit("game:chat:error", { error: "Enter a chat message." });
    }
    const message = submittedMessage.trim();
    if (message.length > MAX_GAME_CHAT_LENGTH) {
      return socket.emit("game:chat:error", { error: `Messages can be up to ${MAX_GAME_CHAT_LENGTH} characters.` });
    }
    const now = Date.now();
    const sentAt = (socket.data.gameChatSentAt || [])
      .filter((timestamp) => now - timestamp < GAME_CHAT_WINDOW_MS);
    if (sentAt.length >= GAME_CHAT_MAX_MESSAGES) {
      socket.data.gameChatSentAt = sentAt;
      return socket.emit("game:chat:error", { error: "You’re sending messages too quickly. Try again in a moment." });
    }
    sentAt.push(now);
    socket.data.gameChatSentAt = sentAt;
    const chatMessage = { gameId, sender: account.username, message, sentAt: now };
    for (const playerId of [game.whiteId, game.blackId]) {
      emitToPlayer(game, playerId, "game:chat", chatMessage);
    }
  });

  socket.on("disconnect", () => {
    const remaining = userSockets.get(account.id);
    remaining?.delete(socket.id);
    if (!remaining?.size) {
      userSockets.delete(account.id);
      io.emit("presence:update", { id: account.id, online: false });
      const tournamentId = tournamentMembership.get(account.id);
      const tournament = tournaments.get(tournamentId);
      if (tournament?.status === "searching") leaveTournament(account.id);
    }
    io.emit("presence:count", { count: userSockets.size });
    const index = queue.findIndex((entry) => entry.socketId === socket.id);
    if (index >= 0) queue.splice(index, 1);
    for (const game of games.values()) {
      if (!game.finished && game.socketIds[account.id] === socket.id) {
        const otherId = account.id === game.whiteId ? game.blackId : game.whiteId;
        game.socketIds[account.id] = null;
        emitToPlayer(game, otherId, "game:opponent-disconnected", { graceSeconds: 30 });
        setTimeout(() => {
          if (!game.finished && game.socketIds[account.id] === null) {
            finishGame(game, account.id === game.whiteId ? "0-1" : "1-0", "disconnect");
          }
        }, 30_000).unref();
      }
    }
  });
});

setInterval(() => {
  for (const game of games.values()) {
    if (game.finished) continue;
    if (clockSnapshot(game)[game.chess.turn()] <= 0) {
      const expiredColor = game.chess.turn();
      finishGame(game, game.chess.isInsufficientMaterial() ? "1/2-1/2" : expiredColor === "w" ? "0-1" : "1-0", "timeout");
    } else {
      const payload = { clocks: clockSnapshot(game) };
      emitToPlayer(game, game.whiteId, "game:clock", payload);
      emitToPlayer(game, game.blackId, "game:clock", payload);
    }
  }
}, 500).unref();

server.listen(PORT, () => console.log(`ChessOnline running at http://localhost:${server.address().port}`));
