const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { io } = require("socket.io-client");
const Database = require("better-sqlite3");

function once(socket, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), 5000);
    socket.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

function expectNoEvent(socket, event, timeout) {
  return new Promise((resolve) => {
    const handler = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      socket.off(event, handler);
      resolve(true);
    }, timeout);
    socket.once(event, handler);
  });
}

async function request(base, route, token, body, method, adminKey) {
  const response = await fetch(`${base}${route}`, {
    method: method || (body === undefined ? "GET" : "POST"),
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(adminKey ? { "X-Admin-Key": adminKey } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" })
    },
    signal: AbortSignal.timeout(10_000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, data: response.status === 204 ? null : await response.json() };
}

function waitForServer(child) {
  return new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error(`Server did not start: ${output}`)), 10000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/running at (http:\/\/localhost:\d+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Server exited with ${code}: ${output}`));
    });
  });
}

async function createSmtpCapture() {
  const messages = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", (error) => console.error("SMTP test socket error:", error.message));
    let buffer = "";
    let message = "";
    let collectingMessage = false;
    socket.setEncoding("utf8");
    socket.write("220 localhost ESMTP ready\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk;
      while (true) {
        if (collectingMessage) {
          const terminator = buffer.indexOf("\r\n.\r\n");
          if (terminator < 0) {
            message += buffer;
            buffer = "";
            return;
          }
          message += buffer.slice(0, terminator);
          buffer = buffer.slice(terminator + 5);
          messages.push(message);
          message = "";
          collectingMessage = false;
          socket.write("250 Message accepted\r\n");
          continue;
        }
        const lineEnd = buffer.indexOf("\r\n");
        if (lineEnd < 0) return;
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        const command = line.split(" ", 1)[0].toUpperCase();
        if (command === "EHLO" || command === "HELO") socket.write("250-localhost\r\n250 SIZE 10485760\r\n");
        else if (command === "MAIL" || command === "RCPT" || command === "RSET") socket.write("250 OK\r\n");
        else if (command === "DATA") {
          collectingMessage = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (command === "QUIT") {
          socket.write("221 Bye\r\n");
          socket.end();
          return;
        } else socket.write("250 OK\r\n");
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    messages,
    port: server.address().port,
    close: async () => {
      const closed = new Promise((resolve) => server.close(resolve));
      sockets.forEach((socket) => socket.destroy());
      await closed;
    }
  };
}

test("accounts, friend requests, and authoritative online game flow work together", { timeout: 30000 }, async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "chessonline-test-"));
  const databasePath = path.join(temporaryDirectory, "accounts.sqlite");
  const smtp = await createSmtpCapture();
  const oldDatabase = new Database(databasePath);
  oldDatabase.exec(`
    CREATE TABLE accounts (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      password_hash TEXT NOT NULL,
      rating INTEGER NOT NULL DEFAULT 1200,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE friendships (
      user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      friend_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, friend_id),
      CHECK (user_id != friend_id)
    );
    CREATE TABLE games (
      id TEXT PRIMARY KEY,
      white_id TEXT NOT NULL REFERENCES accounts(id),
      black_id TEXT NOT NULL REFERENCES accounts(id),
      result TEXT NOT NULL,
      pgn TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  oldDatabase.close();
  const child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      JWT_SECRET: crypto.randomBytes(48).toString("hex"),
      DATABASE_PATH: databasePath,
      CLIENT_ORIGIN: "https://chessonline.example.github.io,https://chessonline-backend.onrender.com",
      ADMIN_ACCESS_KEY: "test-admin-access-key",
      ADMIN_USERNAME: "owner",
      DEVELOPER_USERNAME: "owner",
      FRONTEND_URL: "https://chessonline.example.github.io/chessogithub/",
      SMTP_HOST: "127.0.0.1",
      SMTP_PORT: String(smtp.port),
      SMTP_SECURE: "false",
      SMTP_USER: "",
      SMTP_PASS: "",
      SMTP_FROM: "ChessOnline <noreply@example.com>",
      PORT: "0"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const clients = [];

  try {
    const base = await waitForServer(child);
    const allowedOrigin = "https://chessonline.example.github.io";
    const healthResponse = await fetch(`${base}/api/health`, { headers: { Origin: allowedOrigin } });
    assert.equal(healthResponse.status, 200);
    assert.equal(healthResponse.headers.get("access-control-allow-origin"), allowedOrigin);
    const renderOrigin = "https://chessonline-backend.onrender.com";
    const renderOriginResponse = await fetch(`${base}/api/health`, { headers: { Origin: renderOrigin } });
    assert.equal(renderOriginResponse.status, 200);
    assert.equal(renderOriginResponse.headers.get("access-control-allow-origin"), renderOrigin);
    const staticClientOrigin = "https://unpkg.com";
    const staticClientResponse = await fetch(`${base}/api/health`, {
      headers: { Origin: staticClientOrigin }
    });
    assert.equal(staticClientResponse.status, 200);
    assert.equal(staticClientResponse.headers.get("access-control-allow-origin"), staticClientOrigin);
    const preflightResponse = await fetch(`${base}/api/auth/register`, {
      method: "OPTIONS",
      headers: {
        Origin: allowedOrigin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type,x-admin-key"
      }
    });
    assert.equal(preflightResponse.status, 204);
    assert.equal(preflightResponse.headers.get("access-control-allow-origin"), allowedOrigin);
    assert.match(preflightResponse.headers.get("access-control-allow-methods"), /\bPATCH\b/);
    assert.match(preflightResponse.headers.get("access-control-allow-headers"), /X-Admin-Key/i);
    const homeResponse = await fetch(base);
    assert.equal(homeResponse.status, 200);
    const homeHtml = await homeResponse.text();
    assert.match(homeHtml, /<script type="module" src="\.\/app\.js"><\/script>/);
    assert.match(homeHtml, /id="drawer-friend-form"/);
    assert.match(homeHtml, /id="signup-step-2"/);
    assert.match(homeHtml, /id="player-profile-backdrop"/);
    assert.match(homeHtml, /id="game-chat-form"/);
    assert.match(homeHtml, /created with ❤️ by Elias/);
    assert.doesNotMatch(homeHtml, /friend-modal-backdrop|community-strip/);
    const appSourceResponse = await fetch(`${base}/app.js`);
    assert.equal(appSourceResponse.status, 200);
    const appSource = await appSourceResponse.text();
    assert.match(
      appSource,
      /import\((?:new URL\("\/vendor\/chess\.js", API_URL\)|"https:\/\/cdn\.jsdelivr\.net\/npm\/chess\.js@1\.4\.0\/\+esm")\)/
    );
    assert.match(appSource, /new URL\(imagePath\.replace/);
    assert.match(appSource, /, import\.meta\.url\)/);
    assert.doesNotMatch(appSource, /new URL\((?:rank\.image|entrant\.rankImage|player\.rankImage), API_URL\)/);
    const sameOrigin = new URL(base);
    sameOrigin.protocol = "https:";
    const sameOriginAppResponse = await fetch(`${base}/app.js`, {
      headers: { Origin: sameOrigin.origin, "X-Forwarded-Proto": "https" }
    });
    assert.equal(sameOriginAppResponse.status, 200);
    assert.equal(sameOriginAppResponse.headers.get("access-control-allow-origin"), sameOrigin.origin);
    assert.equal((await fetch(`${base}/config.js`)).status, 200);
    assert.equal((await fetch(`${base}/styles.css`)).status, 200);
    const vendorResponse = await fetch(`${base}/vendor/chess.js`, { headers: { Origin: allowedOrigin } });
    assert.equal(vendorResponse.status, 200);
    assert.equal(vendorResponse.headers.get("access-control-allow-origin"), allowedOrigin);
    assert.equal((await fetch(`${base}/server.js`)).status, 404);
    assert.equal((await fetch(`${base}/package.json`)).status, 404);
    assert.equal((await fetch(`${base}/data/chessonline.sqlite`)).status, 404);
    const blockedOriginResponse = await fetch(`${base}/api/health`, {
      headers: { Origin: "https://other.example" }
    });
    assert.equal(blockedOriginResponse.status, 403);
    const migratedDatabase = new Database(databasePath, { readonly: true });
    assert.equal(migratedDatabase.pragma("table_info(accounts)").some((column) => column.name === "rating"), false);
    migratedDatabase.close();
    const suffix = crypto.randomBytes(4).toString("hex");
    const profilePicture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jgXcAAAAASUVORK5CYII=";
    const alice = await request(base, "/api/auth/register", null, {
      username: `alice_${suffix}`,
      password: "valid-password-1",
      profilePicture
    });
    const bob = await request(base, "/api/auth/register", null, { username: `bob_${suffix}`, password: "valid-password-2" });
    const owner = await request(base, "/api/auth/register", null, { username: "owner", password: "valid-password-3" });
    assert.equal(alice.status, 201);
    assert.equal(bob.status, 201);
    assert.equal(owner.status, 201);
    assert.equal(owner.data.account.isAdmin, true);
    assert.deepEqual(owner.data.account.badges, ["dev"]);
    assert.equal(alice.data.account.isAdmin, false);
    assert.deepEqual(alice.data.account.badges, []);
    assert.equal(typeof alice.data.account.avatarUrl, "string");
    assert.equal(Object.hasOwn(alice.data.account, "rating"), false);
    assert.equal(alice.data.account.experience, 0);
    assert.equal(alice.data.account.rank.level, 1);
    assert.equal(alice.data.account.botExperience, 0);
    assert.equal(alice.data.account.botRank.level, 1);
    const avatarResponse = await fetch(`${base}${alice.data.account.avatarUrl}`);
    assert.equal(avatarResponse.status, 200);
    assert.equal(avatarResponse.headers.get("content-type"), "image/png");
    assert.deepEqual(
      Buffer.from(await avatarResponse.arrayBuffer()),
      Buffer.from(profilePicture.slice("data:image/png;base64,".length), "base64")
    );
    assert.equal((await request(base, "/api/auth/register", null, {
      username: `badimage_${suffix}`,
      password: "valid-password-6",
      profilePicture: "data:image/jpeg;base64,aGVsbG8="
    })).status, 400);
    assert.equal((await fetch(`${base}/ranks/MCC_-_Rank_1.webp`)).status, 200);
    assert.equal((await request(base, "/api/auth/register", null, { username: `alice_${suffix}`, password: "another-password" })).status, 409);
    assert.equal((await request(base, "/api/auth/register", null, {
      username: `ＡＬＩＣＥ_${suffix}`,
      password: "another-password"
    })).status, 409);
    assert.equal((await request(base, "/api/auth/register", null, {
      username: `mierda_${suffix}`,
      password: "valid-password-4"
    })).status, 400);

    const recoveryEmail = `recovery_${suffix}@example.com`;
    const recoveryUser = await request(base, "/api/auth/register", null, {
      username: `recovery_${suffix}`,
      password: "valid-password-5",
      email: recoveryEmail
    });
    assert.equal(recoveryUser.status, 201);
    assert.equal(recoveryUser.data.account.emailVerified, false);
    assert.equal(smtp.messages.length, 1);
    const verificationUrl = smtp.messages[0].match(/https:\/\/chessonline\.example\.github\.io\/chessogithub\/\?verifyEmail=[A-Za-z0-9_-]+/);
    assert.ok(verificationUrl);
    const verificationToken = new URL(verificationUrl[0]).searchParams.get("verifyEmail");
    assert.equal((await request(base, "/api/auth/verify-email", null, { token: verificationToken })).status, 200);
    const verifiedProfile = await request(base, "/api/me", recoveryUser.data.token);
    assert.equal(verifiedProfile.data.account.email, recoveryEmail);
    assert.equal(verifiedProfile.data.account.emailVerified, true);

    const usernameRecovery = await request(base, "/api/auth/forgot-username", null, { email: recoveryEmail });
    assert.equal(usernameRecovery.status, 200);
    assert.match(smtp.messages[1], new RegExp(`recovery_${suffix}`));
    const passwordRecovery = await request(base, "/api/auth/forgot-password", null, {
      username: `recovery_${suffix}`,
      email: recoveryEmail
    });
    assert.equal(passwordRecovery.status, 200);
    const resetUrl = smtp.messages[2].match(/https:\/\/chessonline\.example\.github\.io\/chessogithub\/\?resetPassword=[A-Za-z0-9_-]+/);
    assert.ok(resetUrl);
    const resetToken = new URL(resetUrl[0]).searchParams.get("resetPassword");
    assert.equal((await request(base, "/api/auth/reset-password", null, {
      token: resetToken,
      password: "new-valid-password"
    })).status, 200);
    assert.equal((await request(base, "/api/me", recoveryUser.data.token)).status, 401);
    assert.equal((await request(base, "/api/auth/login", null, {
      username: `recovery_${suffix}`,
      password: "new-valid-password"
    })).status, 200);

    assert.equal((await request(base, "/api/friends", alice.data.token, {
      username: ` ${bob.data.account.username.toUpperCase()} `
    })).status, 201);
    assert.equal((await request(base, "/api/friends", bob.data.token)).data.incoming[0].username, alice.data.account.username);
    assert.equal((await request(base, `/api/friends/${alice.data.account.id}/accept`, bob.data.token, {})).status, 200);
    const aliceFriends = await request(base, "/api/friends", alice.data.token);
    assert.equal(aliceFriends.data.friends[0].username, bob.data.account.username);
    assert.equal(aliceFriends.data.friends[0].rank.level, 1);
    const progressionSeed = new Database(databasePath);
    const seedExperience = progressionSeed.prepare("UPDATE accounts SET experience = 30 WHERE id = ?");
    seedExperience.run(alice.data.account.id);
    seedExperience.run(bob.data.account.id);
    progressionSeed.close();

    const socketOptions = {
      transports: ["polling", "websocket"],
      tryAllTransports: true
    };
    const aliceSocket = io(base, { ...socketOptions, auth: { token: alice.data.token } });
    const bobSocket = io(base, { ...socketOptions, auth: { token: bob.data.token } });
    clients.push(aliceSocket, bobSocket);
    await Promise.all([once(aliceSocket, "connect"), once(bobSocket, "connect")]);
    aliceSocket.emit("match:join", { timeControl: 180_000 });
    await once(aliceSocket, "match:queued");
    const bobQueued = once(bobSocket, "match:queued");
    const aliceUnexpectedMatch = expectNoEvent(aliceSocket, "match:found", 100);
    const bobUnexpectedMatch = expectNoEvent(bobSocket, "match:found", 100);
    bobSocket.emit("match:join", { timeControl: 600_000 });
    await bobQueued;
    assert.equal(await aliceUnexpectedMatch, true);
    assert.equal(await bobUnexpectedMatch, true);
    const bobLeft = once(bobSocket, "match:left");
    bobSocket.emit("match:leave");
    await bobLeft;

    const aliceMatch = once(aliceSocket, "match:found");
    const bobMatch = once(bobSocket, "match:found");
    bobSocket.emit("match:join", { timeControl: 180_000 });
    const [aliceGame, bobGame] = await Promise.all([aliceMatch, bobMatch]);
    assert.equal(aliceGame.gameId, bobGame.gameId);
    assert.notEqual(aliceGame.color, bobGame.color);
    assert.equal(aliceGame.fen, bobGame.fen);
    assert.equal(aliceGame.timeControl, 180_000);
    assert.equal(bobGame.opponent.avatarUrl, alice.data.account.avatarUrl);
    assert.deepEqual(bobGame.opponent.badges, []);
    assert.deepEqual(aliceGame.clocks, { w: 180_000, b: 180_000 });

    const aliceChat = once(aliceSocket, "game:chat");
    const bobChat = once(bobSocket, "game:chat");
    aliceSocket.emit("game:chat", { gameId: aliceGame.gameId, message: "Good game!" });
    const [aliceChatMessage, bobChatMessage] = await Promise.all([aliceChat, bobChat]);
    assert.equal(aliceChatMessage.sender, alice.data.account.username);
    assert.equal(aliceChatMessage.message, "Good game!");
    assert.equal(bobChatMessage.gameId, aliceGame.gameId);
    assert.equal(bobChatMessage.message, "Good game!");
    const longChatError = once(aliceSocket, "game:chat:error");
    aliceSocket.emit("game:chat", { gameId: aliceGame.gameId, message: "x".repeat(281) });
    assert.match((await longChatError).error, /280 characters/);
    const rateLimitError = once(aliceSocket, "game:chat:error");
    for (let index = 0; index < 5; index += 1) {
      aliceSocket.emit("game:chat", { gameId: aliceGame.gameId, message: `Chat ${index}` });
    }
    assert.match((await rateLimitError).error, /too quickly/);

    const whiteSocket = aliceGame.color === "white" ? aliceSocket : bobSocket;
    const blackSocket = aliceGame.color === "black" ? aliceSocket : bobSocket;
    const illegalMove = once(whiteSocket, "game:error");
    whiteSocket.emit("game:move", { gameId: aliceGame.gameId, from: "e2", to: "e5" });
    assert.equal((await illegalMove).error, "Illegal move.");

    const firstMove = Promise.all([once(whiteSocket, "game:state"), once(blackSocket, "game:state")]);
    whiteSocket.emit("game:move", { gameId: aliceGame.gameId, from: "e2", to: "e4" });
    const firstStates = await firstMove;
    assert.equal(firstStates[0].history.join(" "), "e4");
    assert.equal(firstStates[0].fen, firstStates[1].fen);

    const secondMove = Promise.all([once(whiteSocket, "game:state"), once(blackSocket, "game:state")]);
    blackSocket.emit("game:move", { gameId: aliceGame.gameId, from: "e7", to: "e5" });
    const secondStates = await secondMove;
    assert.equal(secondStates[0].history.join(" "), "e4 e5");

    const gameOver = Promise.all([once(whiteSocket, "game:over"), once(blackSocket, "game:over")]);
    whiteSocket.emit("game:resign", { gameId: aliceGame.gameId });
    const results = await gameOver;
    assert.equal(results[0].result, "0-1");
    assert.equal(results[0].reason, "resignation");
    assert.equal(results[0].pgn.includes("1. e4 e5"), true);
    assert.equal(Object.hasOwn(results[0].white, "rating"), false);
    assert.equal(Object.hasOwn(results[0].black, "rating"), false);
    assert.equal(results[0].white.experience, 20);
    assert.equal(results[0].white.experienceGained, -10);
    assert.equal(results[0].black.experience, 30);
    assert.equal(results[0].white.rank.level, 1);
    assert.equal(results[0].black.experienceGained, 0);
    const [aliceProfile, bobProfile] = await Promise.all([
      request(base, "/api/me", alice.data.token),
      request(base, "/api/me", bob.data.token)
    ]);
    assert.equal(aliceProfile.data.account.experience, aliceGame.color === "white" ? 20 : 30);
    assert.equal(bobProfile.data.account.experience, bobGame.color === "white" ? 20 : 30);

    const aliceRematch = once(aliceSocket, "match:found");
    const bobRematch = once(bobSocket, "match:found");
    aliceSocket.emit("match:join", { timeControl: 180_000 });
    bobSocket.emit("match:join", { timeControl: 180_000 });
    const [aliceRematchGame, bobRematchGame] = await Promise.all([aliceRematch, bobRematch]);
    assert.equal(aliceRematchGame.gameId, bobRematchGame.gameId);
    const blackWinnerSocket = aliceGame.color === "black" ? aliceSocket : bobSocket;
    const rematchResults = Promise.all([once(aliceSocket, "game:over"), once(bobSocket, "game:over")]);
    blackWinnerSocket.emit("game:resign", { gameId: aliceRematchGame.gameId });
    const repeatedGameResult = (await rematchResults)[0];
    assert.match(repeatedGameResult.progressionBlocked, /24 hours/);
    const resigningSide = blackWinnerSocket === aliceSocket ? aliceRematchGame.color : bobRematchGame.color;
    const resigningAccount = resigningSide === "black" ? repeatedGameResult.black : repeatedGameResult.white;
    const nonResigningAccount = resigningSide === "black" ? repeatedGameResult.white : repeatedGameResult.black;
    assert.equal(resigningAccount.experienceGained, -10);
    assert.equal(resigningAccount.experience, 20);
    assert.equal(nonResigningAccount.experienceGained, 0);
    assert.equal((await request(base, "/api/me", alice.data.token)).data.account.experience, aliceGame.color === "black" ? 20 : 0);
    assert.equal((await request(base, "/api/me", bob.data.token)).data.account.experience, bobGame.color === "black" ? 20 : 0);
    const botMatch = await request(base, "/api/bot/matches", alice.data.token, {});
    assert.equal(botMatch.status, 201);
    assert.equal(botMatch.data.opponent.username, "Chess Bot");
    const invalidBotMove = await request(
      base,
      `/api/bot/games/${botMatch.data.gameId}/move`,
      alice.data.token,
      { from: "e2", to: "e5" }
    );
    assert.equal(invalidBotMove.status, 400);
    const botMove = await request(
      base,
      `/api/bot/games/${botMatch.data.gameId}/move`,
      alice.data.token,
      { from: "e2", to: "e4" }
    );
    assert.equal(botMove.status, 200);
    assert.equal(botMove.data.moves.length, 2);
    assert.deepEqual(botMove.data.moves[0].history, ["e4"]);
    assert.equal(botMove.data.moves[1].history.length, 2);
    const bobBotMatch = await request(base, "/api/bot/matches", bob.data.token, {});
    assert.equal(bobBotMatch.status, 201);
    assert.equal((await request(
      base,
      `/api/bot/games/${bobBotMatch.data.gameId}/resign`,
      bob.data.token,
      {}
    )).status, 200);
    const botResignation = await request(
      base,
      `/api/bot/games/${botMatch.data.gameId}/resign`,
      alice.data.token,
      {}
    );
    assert.equal(botResignation.data.result.outcome, "loss");
    assert.equal(botResignation.data.result.account.botExperience, 0);
    assert.equal(botResignation.data.result.experienceGained, 0);
    const afterBotMatch = await request(base, "/api/me", alice.data.token);
    assert.equal(afterBotMatch.data.account.experience, aliceProfile.data.account.experience);
    assert.equal(afterBotMatch.data.account.botExperience, 15);

    assert.equal((await request(base, "/api/admin/users", alice.data.token)).status, 403);
    assert.equal((await request(base, "/api/admin/users")).status, 401);
    assert.equal((await request(base, "/api/admin/users", owner.data.token)).status, 403);
    assert.equal((await request(
      base,
      "/api/admin/verify-key",
      owner.data.token,
      { key: "incorrect" }
    )).status, 403);
    assert.equal((await request(
      base,
      "/api/admin/verify-key",
      alice.data.token,
      { key: "test-admin-access-key" }
    )).status, 403);
    assert.equal((await request(
      base,
      "/api/admin/verify-key",
      owner.data.token,
      { key: "test-admin-access-key" }
    )).data.verified, true);
    const unauthorizedChallenge = once(aliceSocket, "challenge:error");
    aliceSocket.emit("challenge:send", { friendId: owner.data.account.id });
    assert.match((await unauthorizedChallenge).error, /accepted/);
    const incomingChallenge = once(bobSocket, "challenge:incoming");
    const sentChallenge = once(aliceSocket, "challenge:sent");
    aliceSocket.emit("challenge:send", {
      friendId: bob.data.account.id,
      timeControl: 180_000
    });
    const [incoming, sent] = await Promise.all([incomingChallenge, sentChallenge]);
    assert.equal(incoming.challengeId, sent.challengeId);
    assert.equal(incoming.challenger.username, alice.data.account.username);
    const aliceChallengedMatch = once(aliceSocket, "match:found");
    const bobChallengedMatch = once(bobSocket, "match:found");
    bobSocket.emit("challenge:respond", { challengeId: incoming.challengeId, accept: true });
    const [aliceChallengedGame, bobChallengedGame] = await Promise.all([aliceChallengedMatch, bobChallengedMatch]);
    assert.equal(aliceChallengedGame.gameId, bobChallengedGame.gameId);
    assert.equal(aliceChallengedGame.timeControl, 180_000);
    const challengeOver = Promise.all([once(aliceSocket, "game:over"), once(bobSocket, "game:over")]);
    aliceSocket.emit("game:resign", { gameId: aliceChallengedGame.gameId });
    await challengeOver;
    const adminKey = "test-admin-access-key";
    const adminUsers = await request(base, "/api/admin/users", owner.data.token, undefined, "GET", adminKey);
    assert.equal(adminUsers.status, 200);
    assert.equal(adminUsers.data.users.length, 4);
    const setRank = await request(
      base,
      `/api/admin/users/${bob.data.account.id}/progression`,
      owner.data.token,
      { rank: 2 },
      "PATCH",
      adminKey
    );
    assert.equal(setRank.data.account.rank.level, 2);
    assert.equal(setRank.data.account.experience, 100);
    const setExperience = await request(
      base,
      `/api/admin/users/${bob.data.account.id}/progression`,
      owner.data.token,
      { experience: 0 },
      "PATCH",
      adminKey
    );
    assert.equal(setExperience.data.account.rank.level, 1);
    assert.equal(setExperience.data.account.experience, 0);
    assert.equal((await request(
      base,
      `/api/admin/users/${bob.data.account.id}/progression`,
      owner.data.token,
      { rank: 51 },
      "PATCH",
      adminKey
    )).status, 400);
  } finally {
    clients.forEach((client) => client.disconnect());
    if (child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
    }
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    await smtp.close();
  }
});
