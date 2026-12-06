const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { io } = require("socket.io-client");
const jwt = require("jsonwebtoken");
const Database = require("better-sqlite3");

function once(socket, event, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeout);
    socket.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

async function unusedPort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function waitForServer(child, port) {
  return new Promise((resolve, reject) => {
    let output = "";
    const base = `http://127.0.0.1:${port}`;
    const timeout = setTimeout(() => reject(new Error(`Server did not start: ${output}`)), 10_000);
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Server exited with ${code}: ${output}`));
    });
    const probe = async () => {
      if (child.exitCode !== null) return;
      try {
        const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(500) });
        if (response.ok) {
          clearTimeout(timeout);
          resolve(`http://localhost:${port}`);
          return;
        }
      } catch {
        // The server is still starting.
      }
      setTimeout(probe, 100);
    };
    probe();
  });
}

test("16-player tournaments fill brackets, rematch draws, and advance winners", { timeout: 90_000 }, async () => {
  const port = await unusedPort();
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "chessonline-tournament-"));
  const databasePath = path.join(temporaryDirectory, "tournament.sqlite");
  const jwtSecret = crypto.randomBytes(48).toString("hex");
  const child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      NODE_ENV: "test",
      JWT_SECRET: jwtSecret,
      DATABASE_PATH: databasePath,
      CLIENT_ORIGIN: "",
      PORT: String(port)
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const clients = [];

  try {
    const base = await waitForServer(child, port);
    const home = await (await fetch(base)).text();
    assert.match(home, /id="tournament-menu"/);
    assert.doesNotMatch(home, /hero-board|play-button/);

    const suffix = crypto.randomBytes(4).toString("hex");
    const database = new Database(databasePath);
    const insertAccount = database.prepare(`
      INSERT INTO accounts (id, username, username_key, password_hash)
      VALUES (?, ?, ?, ?)
    `);
    const players = [];
    for (let index = 0; index < 16; index += 1) {
      const username = `cup${index}_${suffix}`;
      const account = { id: crypto.randomUUID(), username };
      insertAccount.run(account.id, username, username, "unused-test-password-hash");
      const socket = io(base, {
        auth: { token: jwt.sign({ sub: account.id, ver: 0 }, jwtSecret, { expiresIn: "1h" }) },
        transports: ["websocket", "polling"],
        tryAllTransports: true
      });
      clients.push(socket);
      players.push({ account, socket });
    }
    database.close();
    await Promise.all(players.map((player) => once(player.socket, "connect")));

    const invalidControl = once(players[0].socket, "tournament:error");
    players[0].socket.emit("tournament:join", { timeControl: 90_000 });
    assert.match((await invalidControl).error, /supported time control/);

    const firstSearch = once(players[0].socket, "tournament:state");
    players[0].socket.emit("tournament:join", { timeControl: 180_000 });
    const firstSearchState = await firstSearch;
    assert.equal(firstSearchState.entrants[1], null);
    assert.equal(firstSearchState.entrants[0].rankName, "Rank 1");
    assert.match(firstSearchState.entrants[0].rankImage, /^\/ranks\/MCC_-_Rank_1\.webp$/);
    const leftSearch = once(players[0].socket, "tournament:left");
    players[0].socket.emit("tournament:leave");
    await leftSearch;

    for (let index = 0; index < 15; index += 1) {
      const joined = once(players[index].socket, "tournament:state");
      players[index].socket.emit("tournament:join", { timeControl: 180_000 });
      const state = await joined;
      assert.equal(state.status, "searching");
      assert.equal(state.playerCount, index + 1);
      assert.equal(state.maxPlayers, 16);
      assert.equal(state.entrants.filter(Boolean).length, index + 1);
    }

    const finalJoinState = once(players[15].socket, "tournament:state");
    const initialMatches = players.map((player) => once(player.socket, "match:found"));
    players[15].socket.emit("tournament:join", { timeControl: 180_000 });
    const fullState = await finalJoinState;
    assert.equal(fullState.status, "playing");
    assert.equal(fullState.playerCount, 16);
    assert.deepEqual(fullState.entrants.map((entrant) => entrant.username).sort(),
      players.map((player) => player.account.username).sort());
    const initialGames = await Promise.all(initialMatches);
    assert.equal(new Set(initialGames.map((match) => match.gameId)).size, 8);
    assert.ok(initialGames.every((match) => match.tournamentId === fullState.id));
    assert.ok(initialGames.every((match) => match.tournamentRound === 1));

    const games = new Map();
    initialGames.forEach((match, index) => {
      if (!games.has(match.gameId)) games.set(match.gameId, []);
      games.get(match.gameId).push({ player: players[index], match });
    });
    const firstGame = games.values().next().value;
    const initialWhite = firstGame.find((entry) => entry.match.color === "white");
    const initialBlack = firstGame.find((entry) => entry.match.color === "black");
    const drawResults = Promise.all([
      once(initialWhite.player.socket, "game:over"),
      once(initialBlack.player.socket, "game:over")
    ]);
    const tiebreakMatches = Promise.all([
      once(initialWhite.player.socket, "match:found"),
      once(initialBlack.player.socket, "match:found")
    ]);
    const repetition = [
      ["e2", "e4"], ["e7", "e5"],
      ["g1", "f3"], ["g8", "f6"], ["f3", "g1"], ["f6", "g8"],
      ["g1", "f3"], ["g8", "f6"], ["f3", "g1"], ["f6", "g8"]
    ];
    for (const [index, [from, to]] of repetition.entries()) {
      const states = Promise.all([
        once(initialWhite.player.socket, "game:state"),
        once(initialBlack.player.socket, "game:state")
      ]);
      if (index % 2 === 0) {
        initialWhite.player.socket.emit("game:move", { gameId: initialWhite.match.gameId, from, to });
      } else {
        initialBlack.player.socket.emit("game:move", { gameId: initialBlack.match.gameId, from, to });
      }
      await states;
    }
    const drawnGames = await drawResults;
    assert.ok(drawnGames.every((result) => result.result === "1/2-1/2"));
    const rematches = await tiebreakMatches;
    assert.ok(rematches.every((match) => match.timeControl === 180_000));
    assert.ok(rematches.every((match) => match.tiebreakNumber === 1));
    assert.equal(rematches.find((match) => match.color === "white").opponent.id, initialWhite.player.account.id);
    const tiebreakWhite = rematches.find((match) => match.color === "white");
    const tiebreakBlack = rematches.find((match) => match.color === "black");
    const tiebreakWhiteSocket = tiebreakWhite.opponent.id === initialWhite.player.account.id
      ? initialBlack.player.socket
      : initialWhite.player.socket;
    const tiebreakBlackSocket = tiebreakWhiteSocket === initialWhite.player.socket
      ? initialBlack.player.socket
      : initialWhite.player.socket;

    const advancingPlayers = [];
    for (const gamePlayers of games.values()) {
      if (gamePlayers === firstGame) {
        advancingPlayers.push(tiebreakWhiteSocket);
        continue;
      }
      advancingPlayers.push(gamePlayers.find((entry) => entry.match.color === "white").player.socket);
    }
    const quarterfinals = advancingPlayers.map((socket) => once(socket, "match:found"));
    const tiebreakOver = Promise.all([
      once(tiebreakWhiteSocket, "game:over"),
      once(tiebreakBlackSocket, "game:over")
    ]);
    tiebreakBlackSocket.emit("game:resign", { gameId: tiebreakBlack.gameId });
    await tiebreakOver;

    for (const [gameId, gamePlayers] of games) {
      if (gamePlayers === firstGame) continue;
      const white = gamePlayers.find((entry) => entry.match.color === "white");
      const black = gamePlayers.find((entry) => entry.match.color === "black");
      const gameOver = Promise.all([
        once(white.player.socket, "game:over"),
        once(black.player.socket, "game:over")
      ]);
      black.player.socket.emit("game:resign", { gameId });
      await gameOver;
    }
    const quarterfinalMatches = await Promise.all(quarterfinals);
    assert.equal(new Set(quarterfinalMatches.map((match) => match.gameId)).size, 4);
    assert.ok(quarterfinalMatches.every((match) => match.tournamentRound === 2));
  } finally {
    clients.forEach((client) => client.disconnect());
    if (child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
    }
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});
