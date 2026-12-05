const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");
const crypto = require("node:crypto");
const express = require("express");
const bcrypt = require("bcryptjs");
const Database = require("better-sqlite3");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");
const { Chess } = require("chess.js");
const { MAX_RANK, experienceForRank, rankForExperience, experienceForResult } = require("./ranking");

const PORT = process.env.PORT === undefined ? 3000 : Number(process.env.PORT);
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65_535) {
  throw new Error("PORT must be a valid TCP port.");
}
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("Set JWT_SECRET to a random secret of at least 32 characters.");
}
const ADMIN_ACCESS_KEY = process.env.ADMIN_ACCESS_KEY || "";
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || "").trim().toLowerCase();
const CLIENT_ORIGINS = (process.env.CLIENT_ORIGIN || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
for (const origin of CLIENT_ORIGINS) {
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
if (CLIENT_ORIGINS.length === 0 && process.env.NODE_ENV === "production") {
  throw new Error("Set CLIENT_ORIGIN to the deployed frontend origin in production.");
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
    password_hash TEXT NOT NULL,
    experience INTEGER NOT NULL DEFAULT 0,
    win_streak INTEGER NOT NULL DEFAULT 0,
    bot_experience INTEGER NOT NULL DEFAULT 0,
    bot_win_streak INTEGER NOT NULL DEFAULT 0,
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
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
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
ensureColumn("games", "white_xp", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("games", "black_xp", "INTEGER NOT NULL DEFAULT 0");
removeColumn("accounts", "rating");

const app = express();
app.disable("x-powered-by");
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
app.use(express.json({ limit: "16kb" }));
app.use("/ranks", express.static(path.join(__dirname, "ranks"), { maxAge: "1d" }));
const frontendFiles = new Map([
  ["/", "index.html"],
  ["/index.html", "index.html"],
  ["/app.js", "app.js"],
  ["/config.js", "config.js"],
  ["/styles.css", "styles.css"],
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
const queue = [];
const userSockets = new Map();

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
    botRank: rankForExperience(botExperience)
  };
}

function sessionAccount(account) {
  return {
    ...publicAccount(account),
    isAdmin: Boolean(ADMIN_USERNAME && account.username.toLowerCase() === ADMIN_USERNAME)
  };
}

function getAccountById(id) {
  return db.prepare(`
    SELECT id, username, experience, win_streak, bot_experience, bot_win_streak
    FROM accounts WHERE id = ?
  `).get(id);
}

function signToken(account) {
  return jwt.sign({ sub: account.id }, JWT_SECRET, { expiresIn: "7d" });
}

function auth(req, res, next) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  try {
    const claims = jwt.verify(token, JWT_SECRET);
    const account = getAccountById(claims.sub);
    if (!account) return res.status(401).json({ error: "Account not found." });
    req.account = account;
    next();
  } catch {
    return res.status(401).json({ error: "Please sign in again." });
  }
}

function requireAdmin(req, res, next) {
  if (!ADMIN_USERNAME || req.account.username.toLowerCase() !== ADMIN_USERNAME) {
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

function validUsername(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_]{3,18}$/.test(value);
}

app.post("/api/auth/register", async (req, res) => {
  const { username, password } = req.body || {};
  if (!validUsername(username)) {
    return res.status(400).json({ error: "Username must be 3–18 letters, numbers, or underscores." });
  }
  if (typeof password !== "string" || password.length < 8 || password.length > 72) {
    return res.status(400).json({ error: "Password must be between 8 and 72 characters." });
  }
  const id = crypto.randomUUID();
  try {
    const passwordHash = await bcrypt.hash(password, 12);
    db.prepare("INSERT INTO accounts (id, username, password_hash) VALUES (?, ?, ?)")
      .run(id, username, passwordHash);
    const account = getAccountById(id);
    res.status(201).json({ token: signToken(account), account: sessionAccount(account) });
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return res.status(409).json({ error: "That username is already taken." });
    }
    console.error("Registration failed:", error);
    res.status(500).json({ error: "Could not create your account." });
  }
});

app.post("/api/auth/login", async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== "string" || typeof password !== "string") {
    return res.status(400).json({ error: "Enter your username and password." });
  }
  const account = db.prepare("SELECT * FROM accounts WHERE username = ? COLLATE NOCASE").get(username);
  if (!account || !(await bcrypt.compare(password, account.password_hash))) {
    return res.status(401).json({ error: "Incorrect username or password." });
  }
  res.json({ token: signToken(account), account: sessionAccount(account) });
});

app.get("/api/me", auth, (req, res) => res.json({ account: sessionAccount(req.account) }));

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
  db.prepare("UPDATE accounts SET bot_experience = ?, bot_win_streak = ? WHERE id = ?")
    .run(account.bot_experience + reward.experience, reward.winStreak, account.id);
  botGames.delete(game.id);
  return {
    outcome,
    reason,
    experienceGained: reward.experience,
    account: publicAccount(getAccountById(account.id))
  };
}

app.post("/api/bot/matches", auth, (req, res) => {
  removeExpiredBotGames();
  const existingGame = [...botGames.values()].find((game) => game.userId === req.account.id);
  if (existingGame) return res.json(botMatchPayload(existingGame));
  if (queue.some((entry) => entry.userId === req.account.id) ||
      [...games.values()].some((game) => !game.finished && game.players[req.account.id])) {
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
    const legalMoves = game.chess.moves({ verbose: true });
    const botMove = legalMoves[Math.floor(Math.random() * legalMoves.length)];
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
  const { username } = req.body || {};
  if (typeof username !== "string") return res.status(400).json({ error: "Enter a username." });
  const friend = db.prepare(`
    SELECT id, username, experience, win_streak
    FROM accounts WHERE username = ? COLLATE NOCASE
  `).get(username.trim());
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

function finishGame(game, result, reason) {
  if (game.finished) return;
  const clocks = clockSnapshot(game);
  if (reason === "timeout") clocks[game.chess.turn()] = 0;
  game.finished = true;
  const white = getAccountById(game.whiteId);
  const black = getAccountById(game.blackId);
  const score = result === "1-0" ? 1 : result === "0-1" ? 0 : 0.5;
  const whiteOutcome = score === 1 ? "win" : score === 0.5 ? "draw" : "loss";
  const blackOutcome = score === 0 ? "win" : score === 0.5 ? "draw" : "loss";
  const whiteRank = rankForExperience(white.experience).level;
  const blackRank = rankForExperience(black.experience).level;
  const whiteReward = experienceForResult(whiteOutcome, whiteRank, blackRank, white.win_streak);
  const blackReward = experienceForResult(blackOutcome, blackRank, whiteRank, black.win_streak);
  const whiteExperience = white.experience + whiteReward.experience;
  const blackExperience = black.experience + blackReward.experience;
  const update = db.transaction(() => {
    db.prepare("UPDATE accounts SET experience = ?, win_streak = ? WHERE id = ?")
      .run(whiteExperience, whiteReward.winStreak, white.id);
    db.prepare("UPDATE accounts SET experience = ?, win_streak = ? WHERE id = ?")
      .run(blackExperience, blackReward.winStreak, black.id);
    db.prepare(`
      INSERT INTO games (id, white_id, black_id, result, pgn, white_xp, black_xp)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(game.id, white.id, black.id, result, game.chess.pgn(),
      whiteReward.experience, blackReward.experience);
  });
  update();
  const payload = {
    gameId: game.id, result, reason, pgn: game.chess.pgn(), clocks,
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
}

function matchPlayers(first, second) {
  const id = crypto.randomUUID();
  const chess = new Chess();
  const whiteId = Math.random() < 0.5 ? first.userId : second.userId;
  const blackId = whiteId === first.userId ? second.userId : first.userId;
  const players = { [first.userId]: first, [second.userId]: second };
  const game = {
    id, chess, whiteId, blackId, players,
    socketIds: { [first.userId]: first.socketId, [second.userId]: second.socketId },
    timeControl: first.timeControl,
    clocks: { w: first.timeControl, b: first.timeControl },
    turnStartedAt: Date.now(), finished: false
  };
  games.set(id, game);
  for (const [userId, entry] of Object.entries(players)) {
    entry.socket.emit("match:found", {
      gameId: id,
      color: userId === whiteId ? "white" : "black",
      opponent: publicAccount(getAccountById(userId === whiteId ? blackId : whiteId)),
      fen: chess.fen(), clocks: game.clocks, timeControl: game.timeControl
    });
  }
}

io.use((socket, next) => {
  try {
    const claims = jwt.verify(socket.handshake.auth?.token, JWT_SECRET);
    const account = getAccountById(claims.sub);
    if (!account) return next(new Error("Please sign in again."));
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
      timeControl: game.timeControl, turn: game.chess.turn(), check: game.chess.isCheck(), lastMove
    });
    emitToPlayer(game, opponentId, "game:opponent-reconnected", {});
  }

  socket.on("match:join", (options = {}) => {
    const timeControl = options && typeof options === "object" ? options.timeControl ?? 600_000 : 600_000;
    removeExpiredBotGames();
    if (queue.some((entry) => entry.socketId === socket.id)) return;
    if (![180_000, 600_000].includes(timeControl)) {
      socket.emit("match:error", { error: "Choose a supported time control." });
      return;
    }
    if (queue.some((entry) => entry.userId === account.id) ||
        [...botGames.values()].some((game) => game.userId === account.id) ||
        [...games.values()].some((game) => !game.finished && game.players[account.id])) {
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

  socket.on("game:resign", ({ gameId } = {}) => {
    const game = games.get(gameId);
    if (!game || game.finished || !game.players[account.id] || game.socketIds[account.id] !== socket.id) return;
    finishGame(game, account.id === game.whiteId ? "0-1" : "1-0", "resignation");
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

  socket.on("disconnect", () => {
    const remaining = userSockets.get(account.id);
    remaining?.delete(socket.id);
    if (!remaining?.size) {
      userSockets.delete(account.id);
      io.emit("presence:update", { id: account.id, online: false });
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
