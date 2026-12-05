const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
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

test("accounts, friend requests, and authoritative online game flow work together", { timeout: 30000 }, async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "chessonline-test-"));
  const databasePath = path.join(temporaryDirectory, "accounts.sqlite");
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
    assert.match(await homeResponse.text(), /<script type="module" src="\.\/app\.js"><\/script>/);
    const appSourceResponse = await fetch(`${base}/app.js`);
    assert.equal(appSourceResponse.status, 200);
    assert.match(await appSourceResponse.text(), /await import\(new URL\("\/vendor\/chess\.js", API_URL\)\)/);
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
    const alice = await request(base, "/api/auth/register", null, { username: `alice_${suffix}`, password: "valid-password-1" });
    const bob = await request(base, "/api/auth/register", null, { username: `bob_${suffix}`, password: "valid-password-2" });
    const owner = await request(base, "/api/auth/register", null, { username: "owner", password: "valid-password-3" });
    assert.equal(alice.status, 201);
    assert.equal(bob.status, 201);
    assert.equal(owner.status, 201);
    assert.equal(owner.data.account.isAdmin, true);
    assert.equal(alice.data.account.isAdmin, false);
    assert.equal(Object.hasOwn(alice.data.account, "rating"), false);
    assert.equal(alice.data.account.experience, 0);
    assert.equal(alice.data.account.rank.level, 1);
    assert.equal(alice.data.account.botExperience, 0);
    assert.equal(alice.data.account.botRank.level, 1);
    assert.equal((await fetch(`${base}/ranks/MCC_-_Rank_1.webp`)).status, 200);
    assert.equal((await request(base, "/api/auth/register", null, { username: `alice_${suffix}`, password: "another-password" })).status, 409);

    assert.equal((await request(base, "/api/friends", alice.data.token, { username: bob.data.account.username })).status, 201);
    assert.equal((await request(base, "/api/friends", bob.data.token)).data.incoming[0].username, alice.data.account.username);
    assert.equal((await request(base, `/api/friends/${alice.data.account.id}/accept`, bob.data.token, {})).status, 200);
    const aliceFriends = await request(base, "/api/friends", alice.data.token);
    assert.equal(aliceFriends.data.friends[0].username, bob.data.account.username);
    assert.equal(aliceFriends.data.friends[0].rank.level, 1);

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
    assert.deepEqual(aliceGame.clocks, { w: 180_000, b: 180_000 });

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
    assert.equal(results[0].white.experience, 15);
    assert.equal(results[0].black.experience, 30);
    assert.equal(results[0].white.rank.level, 1);
    assert.equal(results[0].black.experienceGained, 30);
    const [aliceProfile, bobProfile] = await Promise.all([
      request(base, "/api/me", alice.data.token),
      request(base, "/api/me", bob.data.token)
    ]);
    assert.equal(aliceProfile.data.account.experience, aliceGame.color === "white" ? 15 : 30);
    assert.equal(bobProfile.data.account.experience, bobGame.color === "white" ? 15 : 30);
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
    assert.equal((await request(base, "/api/bot/matches", bob.data.token, {})).status, 201);
    const botResignation = await request(
      base,
      `/api/bot/games/${botMatch.data.gameId}/resign`,
      alice.data.token,
      {}
    );
    assert.equal(botResignation.data.result.outcome, "loss");
    assert.equal(botResignation.data.result.account.botExperience, 15);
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
    const adminKey = "test-admin-access-key";
    const adminUsers = await request(base, "/api/admin/users", owner.data.token, undefined, "GET", adminKey);
    assert.equal(adminUsers.status, 200);
    assert.equal(adminUsers.data.users.length, 3);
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
  }
});
