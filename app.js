const API_URL = window.CHESS_API_URL || window.location.origin;
const [{ Chess }, { chooseBotMove }, { rankForExperience, experienceForResult }] = await Promise.all([
  import("https://cdn.jsdelivr.net/npm/chess.js@1.4.0/+esm"),
  import("./static-bot.mjs"),
  import("./guest-progress.mjs")
]);
const GUEST_STORAGE_KEY = "chessonline-guest-progress";
const PIECES = {
  w: { k: "♔", q: "♕", r: "♖", b: "♗", n: "♘", p: "♙" },
  b: { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" }
};
const $ = (selector) => document.querySelector(selector);
let guestStorageWarning = null;

function createGuestAccount() {
  try {
    const saved = JSON.parse(localStorage.getItem(GUEST_STORAGE_KEY) || "{}");
    const experience = Number.isSafeInteger(saved.experience) && saved.experience >= 0
      ? saved.experience
      : 0;
    const winStreak = Number.isSafeInteger(saved.winStreak) && saved.winStreak >= 0
      ? saved.winStreak
      : 0;
    return {
      username: "Guest",
      isGuest: true,
      experience,
      rank: rankForExperience(experience),
      winStreak,
      botExperience: 0,
      botRank: rankForExperience(0)
    };
  } catch (error) {
    guestStorageWarning = error;
    console.error("Could not load saved guest progression.", error);
    return {
      username: "Guest",
      isGuest: true,
      experience: 0,
      rank: rankForExperience(0),
      winStreak: 0,
      botExperience: 0,
      botRank: rankForExperience(0)
    };
  }
}

const state = {
  token: localStorage.getItem("chessonline-token"),
  adminKey: null,
  account: createGuestAccount(),
  socket: null,
  peerConnection: null,
  dataChannel: null,
  lanRole: null,
  lanReady: false,
  lanSessionId: null,
  chess: null,
  gameId: null,
  mode: "online",
  progressMode: "online",
  color: "white",
  opponent: null,
  orientation: "white",
  selected: null,
  legal: [],
  lastMove: null,
  moveHistory: [],
  pendingMove: false,
  queuedAt: null,
  queueTimer: null,
  authMode: "register",
  signupStep: 1,
  signupProfilePicture: null,
  signupPicturePreviewUrl: null,
  chatActive: false,
  friends: [],
  incomingFriends: [],
  outgoingFriends: [],
  activeChallenge: null,
  recoveryToken: null,
  adminUsers: [],
  botAfterAuth: false,
  queueAfterAuth: false,
  tournamentAfterAuth: false,
  tournament: null,
  tournamentJoinPending: false,
  progressNotificationTimer: null,
  timeControl: 600_000
};

let lanScannerStream = null;
let lanScannerFrame = null;
let lanScanning = false;
let lanScannerRequest = 0;
let lanHandoffChannel = null;

const boardElement = $("#live-board");
const overlay = $("#board-overlay");
const toastElement = $("#toast");
let toastTimeout;

function toast(message) {
  toastElement.textContent = message;
  toastElement.classList.add("visible");
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => toastElement.classList.remove("visible"), 3200);
}

async function api(path, options = {}) {
  const headers = { "Content-Type": "application/json", ...options.headers };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (state.adminKey) headers["X-Admin-Key"] = state.adminKey;
  const response = await fetch(`${API_URL}${path}`, { ...options, headers });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || "Something went wrong. Please try again.");
  return payload;
}

function setAuthModal(open) {
  $("#modal-backdrop").classList.toggle("hidden", !open);
  if (open) setTimeout(() => $("#username").focus(), 0);
}

function setFriendsDrawer(open) {
  const drawer = $("#friends-drawer");
  drawer.classList.toggle("open", open);
  drawer.setAttribute("aria-hidden", String(!open));
  $("#friends-drawer-backdrop").classList.toggle("hidden", !open);
  $("#friends-toggle").setAttribute("aria-expanded", String(open));
  if (open && state.token) loadFriends();
}

function setRecoveryModal(mode) {
  const backdrop = $("#recovery-modal-backdrop");
  const forms = {
    username: $("#forgot-username-form"),
    password: $("#forgot-password-form"),
    reset: $("#reset-password-form")
  };
  Object.entries(forms).forEach(([name, form]) => form.classList.toggle("hidden", name !== mode));
  $("#recovery-title").innerHTML = mode === "username"
    ? 'Find your<br><span class="headline-accent">username.</span>'
    : mode === "password"
      ? 'Reset your<br><span class="headline-accent">password.</span>'
      : 'Choose a new<br><span class="headline-accent">password.</span>';
  $("#recovery-intro").textContent = mode === "reset"
    ? "Choose a new password for your account."
    : "We’ll send the recovery details to your verified email address.";
  backdrop.classList.remove("hidden");
  const firstInput = forms[mode]?.querySelector("input");
  if (firstInput) setTimeout(() => firstInput.focus(), 0);
}

function setAdminModal(open) {
  if (!open) {
    $("#admin-modal-backdrop").classList.add("hidden");
    $("#admin-key-modal-backdrop").classList.add("hidden");
    $("#admin-access-key").value = "";
    state.adminKey = null;
    return;
  }
  if (message?.type === "chat") {
    if (!state.chatActive || typeof message.message !== "string" ||
      !message.message.trim() || message.message.length > 280) return;
    addGameChatMessage(state.opponent?.username || "LAN Player", message.message, false);
    return;
  }
  if (state.account?.isAdmin !== true) return;
  if (!state.adminKey) {
    $("#admin-key-modal-backdrop").classList.remove("hidden");
    setTimeout(() => $("#admin-access-key").focus(), 0);
    return;
  }
  $("#admin-key-modal-backdrop").classList.add("hidden");
  $("#admin-modal-backdrop").classList.toggle("hidden", !open);
  $("#admin-search").value = "";
  $("#admin-users").textContent = "Loading accounts…";
  loadAdminUsers().catch((error) => toast(error.message));
}

async function loadAdminUsers() {
  const { users } = await api("/api/admin/users");
  state.adminUsers = users;
  renderAdminUsers();
}

function renderAdminUsers() {
  const list = $("#admin-users");
  const query = $("#admin-search").value.trim().toLowerCase();
  const users = state.adminUsers.filter((account) => account.username.toLowerCase().includes(query));
  list.replaceChildren();
  if (!users.length) {
    const empty = document.createElement("div");
    empty.className = "admin-empty";
    empty.textContent = query ? "No players match that search." : "No player accounts found.";
    list.append(empty);
    return;
  }

  users.forEach((account) => {
    const row = document.createElement("div");
    row.className = "admin-user-row";
    row.dataset.id = account.id;

    const identity = document.createElement("div");
    identity.className = "admin-user-identity";
    const username = document.createElement("strong");
    username.textContent = account.username;
    const currentProgress = document.createElement("small");
    currentProgress.textContent = `${account.rank.name} · ${account.experience.toLocaleString()} EXP`;
    identity.append(username, currentProgress);

    const rankField = document.createElement("label");
    rankField.className = "admin-user-field";
    rankField.append(document.createTextNode("Rank"));
    const rankSelect = document.createElement("select");
    rankSelect.className = "admin-rank";
    for (let rank = 1; rank <= 50; rank += 1) {
      const option = document.createElement("option");
      option.value = String(rank);
      option.textContent = `Rank ${rank}`;
      option.selected = rank === account.rank.level;
      rankSelect.append(option);
    }
    rankField.append(rankSelect);

    const rankButton = document.createElement("button");
    rankButton.className = "button button-outline";
    rankButton.type = "button";
    rankButton.dataset.adminAction = "rank";
    rankButton.textContent = "Set rank";

    const experienceField = document.createElement("label");
    experienceField.className = "admin-user-field";
    experienceField.append(document.createTextNode("Experience"));
    const experienceInput = document.createElement("input");
    experienceInput.className = "admin-experience";
    experienceInput.type = "number";
    experienceInput.min = "0";
    experienceInput.max = String(Number.MAX_SAFE_INTEGER);
    experienceInput.step = "1";
    experienceInput.value = String(account.experience);
    experienceField.append(experienceInput);

    const experienceButton = document.createElement("button");
    experienceButton.className = "button button-primary";
    experienceButton.type = "button";
    experienceButton.dataset.adminAction = "experience";
    experienceButton.textContent = "Save EXP";
    row.append(identity, rankField, rankButton, experienceField, experienceButton);
    list.append(row);
  });
}

function animatePieceMove(sourceSnapshot, destinationPiece) {
  if (!sourceSnapshot || !destinationPiece || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return Promise.resolve();
  }
  const { glyph, rect: sourceRect, fontSize } = sourceSnapshot;
  const destinationRect = destinationPiece.getBoundingClientRect();
  const flight = glyph;
  flight.classList.add("piece-flight");
  flight.setAttribute("aria-hidden", "true");
  Object.assign(flight.style, {
    left: `${sourceRect.left}px`,
    top: `${sourceRect.top}px`,
    width: `${sourceRect.width}px`,
    height: `${sourceRect.height}px`,
    fontSize,
    transform: "translate(0, 0)"
  });
  destinationPiece.classList.add("piece-in-flight");
  document.body.append(flight);
  return new Promise((resolve) => {
    let finished = false;
    const cleanup = () => {
      if (finished) return;
      finished = true;
      destinationPiece.classList.remove("piece-in-flight");
      flight.remove();
      resolve();
    };
    flight.addEventListener("transitionend", cleanup, { once: true });
    requestAnimationFrame(() => {
      flight.style.transform = `translate(${destinationRect.left - sourceRect.left}px, ${destinationRect.top - sourceRect.top}px)`;
    });
    setTimeout(cleanup, 250);
  });
}

function renderBoard({ animateMove } = {}) {
  if (!state.chess) return;
  const sourceElement = animateMove
    ? boardElement.querySelector(`[data-square="${animateMove.from}"] .piece`)
    : null;
  const sourceSnapshot = sourceElement ? (() => {
    const glyph = sourceElement.cloneNode(true);
    glyph.classList.remove("piece-in-flight");
    return {
      glyph,
      rect: sourceElement.getBoundingClientRect(),
      fontSize: window.getComputedStyle(sourceElement).fontSize
    };
  })() : null;
  const ranks = state.orientation === "white" ? [8, 7, 6, 5, 4, 3, 2, 1] : [1, 2, 3, 4, 5, 6, 7, 8];
  const files = state.orientation === "white" ? ["a", "b", "c", "d", "e", "f", "g", "h"] : ["h", "g", "f", "e", "d", "c", "b", "a"];
  const board = state.chess.board();
  boardElement.replaceChildren();
  ranks.forEach((rank, rowIndex) => files.forEach((file, columnIndex) => {
    const squareName = `${file}${rank}`;
    const piece = board[8 - rank][file.charCodeAt(0) - 97];
    const square = document.createElement("button");
    square.type = "button";
    square.className = `square ${(rank + file.charCodeAt(0) - 97) % 2 ? "dark" : "light"}`;
    square.dataset.square = squareName;
    square.setAttribute("role", "gridcell");
    square.setAttribute("aria-label", `${squareName}${piece ? ` ${piece.color === "w" ? "white" : "black"} ${piece.type}` : ""}`);
    if (state.lastMove && [state.lastMove.from, state.lastMove.to].includes(squareName)) square.classList.add("last-move");
    if (state.selected === squareName) square.classList.add("selected");
    const targetMove = state.legal.find((move) => move.to === squareName);
    if (targetMove) square.classList.add(piece ? "capture-target" : "move-target");
    if (piece) {
      const glyph = document.createElement("span");
      glyph.className = `piece ${piece.color === "w" ? "white-piece" : "black-piece"}`;
      glyph.textContent = PIECES[piece.color][piece.type];
      glyph.draggable = piece.color === (state.color === "white" ? "w" : "b") && !!state.gameId && !state.pendingMove;
      glyph.addEventListener("dragstart", (event) => {
        event.dataTransfer.setData("text/plain", squareName);
        state.selected = squareName;
        state.legal = state.chess.moves({ square: squareName, verbose: true });
        renderBoard();
      });
      square.append(glyph);
    }
    if (rowIndex === 7) {
      const coordinate = document.createElement("span");
      coordinate.className = `coordinate file-coordinate ${(rank + file.charCodeAt(0) - 97) % 2 ? "on-dark" : ""}`;
      coordinate.textContent = file;
      square.append(coordinate);
    }
    if (columnIndex === 0) {
      const coordinate = document.createElement("span");
      coordinate.className = `coordinate rank-coordinate ${(rank + file.charCodeAt(0) - 97) % 2 ? "on-dark" : ""}`;
      coordinate.textContent = rank;
      square.append(coordinate);
    }
    square.addEventListener("click", () => selectSquare(squareName));
    square.addEventListener("dragover", (event) => event.preventDefault());
    square.addEventListener("drop", (event) => {
      event.preventDefault();
      const from = event.dataTransfer.getData("text/plain");
      if (from) requestMove(from, squareName);
    });
    boardElement.append(square);
  }));
  if (!animateMove) return Promise.resolve();
  const destinationPiece = boardElement.querySelector(`[data-square="${animateMove.to}"] .piece`);
  return animatePieceMove(sourceSnapshot, destinationPiece);
}

function selectSquare(square) {
  if (!state.gameId || !state.chess || state.pendingMove) return;
  const piece = state.chess.get(square);
  const turn = state.color === "white" ? "w" : "b";
  if (state.selected && state.legal.some((move) => move.to === square)) {
    requestMove(state.selected, square);
    return;
  }
  if (piece?.color === turn && state.chess.turn() === turn) {
    state.selected = square;
    state.legal = state.chess.moves({ square, verbose: true });
  } else {
    state.selected = null;
    state.legal = [];
  }
  renderBoard();
}

function requestMove(from, to) {
  if (!state.gameId || state.pendingMove ||
    (!["bot", "bot-local", "lan"].includes(state.mode) && !state.socket)) return;
  const movingPiece = state.chess.get(from);
  let promotion;
  if (movingPiece?.type === "p" && (to.endsWith("8") || to.endsWith("1"))) {
    const choice = window.prompt("Promote to queen, rook, bishop, or knight? (q/r/b/n)", "q");
    if (choice === null) return;
    promotion = choice.trim().toLowerCase();
    if (!["q", "r", "b", "n"].includes(promotion)) {
      toast("Choose q, r, b, or n for promotion.");
      return;
    }
  }
  state.pendingMove = true;
  state.selected = null;
  state.legal = [];
  renderBoard();
  if (state.mode === "bot-local" || state.mode === "lan") {
    playLocalMove(from, to, promotion);
    return;
  }
  if (state.mode === "bot") {
    playBotMove(from, to, promotion);
    return;
  }
  state.socket.emit("game:move", { gameId: state.gameId, from, to, promotion });
  setTimeout(() => { state.pendingMove = false; }, 1200);
}

function updateLocalPosition(move) {
  state.lastMove = move;
  state.moveHistory = state.chess.history();
  state.selected = null;
  state.legal = [];
  renderBoard({ animateMove: move });
  renderMoves();
}

function localGameOutcome() {
  if (state.chess.isCheckmate()) {
    const losingColor = state.chess.turn() === (state.color === "white" ? "w" : "b");
    return losingColor ? "loss" : "win";
  }
  return "draw";
}

function finishLocalBotGame(outcome, reason) {
  const previousRank = state.account.rank.level;
  const opponentRank = state.opponent?.rank?.level || 1;
  const result = experienceForResult(
    outcome,
    state.account.rank.level,
    opponentRank,
    state.account.winStreak
  );
  state.account = {
    ...state.account,
    experience: state.account.experience + result.experience,
    winStreak: result.winStreak
  };
  state.account.rank = rankForExperience(state.account.experience);
  try {
    localStorage.setItem(GUEST_STORAGE_KEY, JSON.stringify({
      experience: state.account.experience,
      winStreak: state.account.winStreak
    }));
  } catch (error) {
    console.error("Could not save guest progression.", error);
    toast("Your game finished, but guest progression could not be saved in this browser.");
  }
  state.gameId = null;
  state.mode = "online";
  state.progressMode = "online";
  state.pendingMove = false;
  const headline = outcome === "win" ? "You beat the bot!" : outcome === "draw" ? "Draw game." : "Bot game over.";
  $("#match-title").textContent = headline;
  $("#match-description").textContent = `${reason} · +${result.experience} EXP`;
  $("#match-button").disabled = false;
  $("#match-button").innerHTML = 'Find online player <span class="button-arrow">↗</span>';
  $("#bot-button").disabled = false;
  $("#bot-button").textContent = "Play vs bot";
  $("#resign-button").disabled = true;
  $("#board-hint").textContent = headline;
  setGameStatus(`BOT GAME · ${outcome.toUpperCase()}`);
  updatePlayerBars();
  showProgressNotification();
  updateTimeControl();
  const rankUp = state.account.rank.level > previousRank;
  toast(`${headline} +${result.experience} EXP${rankUp ? ` · Rank ${state.account.rank.level}` : ""}`);
}

function finishLanGame(message, peerMessage = null) {
  if (peerMessage) sendLanMessage(peerMessage);
  state.gameId = null;
  state.mode = "online";
  setGameChatActive(false);
  state.pendingMove = false;
  $("#match-title").textContent = message;
  $("#match-description").textContent = "LAN games do not change online account progression.";
  $("#match-button").disabled = false;
  $("#match-button").innerHTML = 'Find online player <span class="button-arrow">↗</span>';
  $("#bot-button").disabled = false;
  $("#bot-button").textContent = "Play vs bot";
  $("#resign-button").disabled = true;
  $("#board-hint").textContent = message;
  setGameStatus("LAN GAME COMPLETE");
  updatePlayerBars();
  closeLanSession();
  updateTimeControl();
}

async function playLocalMove(from, to, promotion) {
  try {
    const move = state.chess.move({ from, to, ...(promotion ? { promotion } : {}) });
    if (!move) throw new Error("That move is not legal.");
    updateLocalPosition(move);
    state.pendingMove = false;

    if (state.mode === "lan") {
      if (!sendLanMessage({ type: "move", from, to, promotion })) return;
      if (state.chess.isGameOver()) {
        finishLanGame(state.chess.isCheckmate() ? "Checkmate." : "The game is a draw.");
      } else {
        $("#board-hint").textContent = "Opponent’s turn.";
      }
      return;
    }

    if (state.chess.isGameOver()) {
      finishLocalBotGame(localGameOutcome(), state.chess.isCheckmate() ? "Checkmate." : "The game is a draw.");
      return;
    }

    $("#board-hint").textContent = "The bot is thinking…";
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (state.mode !== "bot-local" || !state.gameId) return;
    const botMove = chooseBotMove(state.chess);
    if (!botMove) {
      finishLocalBotGame("draw", "The game is a draw.");
      return;
    }
    const playedBotMove = state.chess.move({
      from: botMove.from,
      to: botMove.to,
      ...(botMove.promotion ? { promotion: botMove.promotion } : {})
    });
    updateLocalPosition(playedBotMove);
    if (state.chess.isGameOver()) {
      finishLocalBotGame(localGameOutcome(), state.chess.isCheckmate() ? "Checkmate." : "The game is a draw.");
    } else {
      $("#board-hint").textContent = state.chess.isCheck() ? "You’re in check. Find a safe move." : "Your move.";
    }
  } catch (error) {
    state.pendingMove = false;
    toast(error.message);
    renderBoard();
  }
}

async function playBotMove(from, to, promotion) {
  try {
    const response = await api(`/api/bot/games/${encodeURIComponent(state.gameId)}/move`, {
      method: "POST",
      body: JSON.stringify({ from, to, promotion })
    });
    for (const moveState of response.moves) {
      state.chess.load(moveState.fen);
      state.lastMove = moveState.lastMove;
      state.moveHistory = moveState.history;
      state.selected = null;
      state.legal = [];
      await renderBoard({ animateMove: moveState.move });
      renderMoves();
      const myTurn = moveState.turn === "w";
      $("#board-hint").textContent = moveState.check
        ? (myTurn ? "You’re in check. Find a safe move." : "Check — the bot must respond.")
        : myTurn ? "Your move." : "The bot is thinking…";
    }
    state.pendingMove = false;
    if (response.result) finishBotGame(response.result);
  } catch (error) {
    state.pendingMove = false;
    toast(error.message);
    renderBoard();
  }
}

function finishBotGame(result) {
  const previousRank = state.account.botRank.level;
  state.account = { ...state.account, ...result.account };
  state.gameId = null;
  state.mode = "online";
  setGameChatActive(false);
  state.progressMode = "bot";
  state.pendingMove = false;
  $("#match-title").textContent = result.outcome === "win" ? "You beat the bot!" : result.outcome === "draw" ? "Draw game." : "Bot game over.";
  const experienceLabel = `${result.experienceGained > 0 ? "+" : ""}${result.experienceGained} Bot EXP`;
  $("#match-description").textContent = `${result.reason} · ${experienceLabel}`;
  $("#match-button").disabled = false;
  $("#match-button").innerHTML = 'Find online player <span class="button-arrow">↗</span>';
  $("#bot-button").disabled = false;
  $("#bot-button").textContent = "Play vs bot";
  $("#resign-button").disabled = true;
  $("#board-hint").textContent = result.outcome === "win" ? "You won against the bot." : result.outcome === "draw" ? "The game is a draw." : "The bot won this game.";
  setGameStatus(`BOT GAME · ${result.outcome.toUpperCase()}`);
  updatePlayerBars();
  renderFriends();
  showProgressNotification();
  updateTimeControl();
  const rankUp = state.account.botRank.level > previousRank;
  toast(`${result.outcome === "win" ? "You beat the bot!" : result.outcome === "draw" ? "Draw game." : "Bot game over."} ${experienceLabel}${rankUp ? ` · Bot Rank ${state.account.botRank.level}` : ""}`);
}

async function startBotGame() {
  if (!state.account) {
    state.botAfterAuth = true;
    return setAuthModal(true);
  }
  if (state.account.isGuest) return startLocalBotGame();
  if (state.gameId || state.peerConnection || state.queuedAt || ["searching", "playing"].includes(state.tournament?.status)) {
    return toast("Finish or leave your current game or tournament before starting a bot game.");
  }
  const button = $("#bot-button");
  button.disabled = true;
  try {
    const match = await api("/api/bot/matches", { method: "POST", body: "{}" });
    state.gameId = match.gameId;
    state.mode = "bot";
    clearGameChat();
    setGameChatActive(false);
    state.progressMode = "bot";
    state.color = match.color;
    state.orientation = match.color;
    state.opponent = match.opponent;
    state.chess = new Chess(match.fen);
    state.lastMove = match.lastMove;
    state.moveHistory = match.history;
    state.pendingMove = false;
    state.selected = null;
    state.legal = [];
    boardElement.classList.remove("board-flipped");
    overlay.classList.add("hidden");
    $("#match-title").textContent = "Playing Chess Bot.";
    $("#match-description").textContent = `Bot Rank ${state.account.botRank.level} · Separate bot progression`;
    $("#match-button").disabled = true;
    $("#match-button").textContent = "Bot game in progress";
    button.textContent = "Bot game in progress";
    $("#resign-button").disabled = false;
    $("#your-clock").textContent = "∞";
    $("#opponent-clock").textContent = "∞";
    const meta = document.querySelectorAll(".match-meta span");
    meta[1].textContent = "Separate bot rank & EXP";
    meta[2].textContent = "Tactical chess bot";
    $("#board-hint").textContent = "Your move.";
    updatePlayerBars();
    renderBoard(match.lastMove ? { animateMove: match.lastMove } : {});
    renderMoves();
    renderFriends();
    setGameStatus("BOT GAME IN PROGRESS", true);
    updateTimeControl();
    $("#play-area").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    button.disabled = false;
    toast(error.message);
  }
}

function startLocalBotGame() {
  if (state.gameId || state.peerConnection || state.queuedAt || ["searching", "playing"].includes(state.tournament?.status)) {
    return toast("Finish or leave your current game or tournament before starting a bot game.");
  }
  state.gameId = `guest-bot-${Date.now()}`;
  state.mode = "bot-local";
  clearGameChat();
  setGameChatActive(false);
  state.progressMode = "online";
  state.color = "white";
  state.orientation = "white";
  state.opponent = {
    username: "Chess Bot",
    experience: 0,
    rank: rankForExperience(0)
  };
  state.chess = new Chess();
  state.lastMove = null;
  state.moveHistory = [];
  state.pendingMove = false;
  state.selected = null;
  state.legal = [];
  boardElement.classList.remove("board-flipped");
  overlay.classList.add("hidden");
  $("#match-title").textContent = "Playing Chess Bot.";
  $("#match-description").textContent = "Your rank and EXP are saved on this device.";
  $("#match-button").disabled = true;
  $("#match-button").textContent = "Bot game in progress";
  $("#bot-button").disabled = true;
  $("#bot-button").textContent = "Bot game in progress";
  $("#resign-button").disabled = false;
  $("#your-clock").textContent = "∞";
  $("#opponent-clock").textContent = "∞";
  const meta = document.querySelectorAll(".match-meta span");
  meta[1].textContent = "Guest rank · saved locally";
  meta[2].textContent = "Offline chess bot";
  $("#board-hint").textContent = "Your move.";
  updatePlayerBars();
  renderBoard();
  renderMoves();
  setGameStatus("BOT GAME IN PROGRESS", true);
  updateTimeControl();
  $("#play-area").scrollIntoView({ behavior: "smooth", block: "start" });
}

function setClock(element, milliseconds) {
  const safe = Math.max(0, Math.ceil(milliseconds / 1000));
  element.textContent = `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
  element.classList.toggle("clock-low", safe <= 30);
}

function updateClocks(clocks) {
  if (!clocks) return;
  const yourColor = state.color === "white" ? "w" : "b";
  setClock($("#your-clock"), clocks[yourColor]);
  setClock($("#opponent-clock"), clocks[yourColor === "w" ? "b" : "w"]);
}

function updatePlayerBars() {
  $("#your-name").textContent = state.account?.username || "Guest";
  const botProgress = state.progressMode === "bot" && !state.account?.isGuest;
  const experience = botProgress ? state.account?.botExperience : state.account?.experience;
  const rank = botProgress ? state.account?.botRank : state.account?.rank;
  $("#your-exp").textContent = state.account
    ? `${experience.toLocaleString()} ${botProgress ? "BOT " : ""}EXP${state.account.isGuest ? " · local" : ""}`
    : "Ranked play";
  updatePlayerAvatar("your", state.account, "G");
  $("#your-label").textContent = state.gameId
    ? `${state.color === "white" ? "White" : "Black"} · You`
    : state.account?.isGuest ? "Local guest" : "Your account";
  $("#opponent-name").textContent = state.opponent?.username || "Opponent";
  $("#opponent-exp").textContent = state.opponent ? `${state.opponent.experience.toLocaleString()} EXP` : "Player rank";
  updatePlayerAvatar("opponent", state.opponent, "—");
  $("#opponent-label").textContent = state.opponent ? `${state.color === "white" ? "Black" : "White"} · Opponent` : "Waiting for a match";
  updateRankBadge("your", state.account ? { ...state.account, rank } : null);
  updateRankBadge("opponent", state.opponent);
  updateProfileRank();
  updateProgressNotification();
}

function updatePlayerAvatar(prefix, account, fallback) {
  const avatar = $(`#${prefix}-avatar`);
  avatar.replaceChildren();
  avatar.disabled = !account;
  avatar.setAttribute("aria-label", account ? `View ${account.username}'s profile` : "No player profile");
  if (account?.avatarUrl) {
    const image = document.createElement("img");
    image.src = new URL(account.avatarUrl, API_URL).href;
    image.alt = `${account.username}'s profile picture`;
    avatar.append(image);
  } else {
    avatar.textContent = account?.username.slice(0, 1).toUpperCase() || fallback;
  }
}

function renderBadges(container, badges = []) {
  container.replaceChildren();
  if (badges.includes("dev")) {
    const badge = document.createElement("span");
    badge.className = "developer-badge";
    badge.textContent = "DEV";
    badge.title = "Developer";
    container.append(badge);
  }
}

function updateRankBadge(prefix, account) {
  const image = $(`#${prefix}-rank-icon`);
  const label = $(`#${prefix}-rank-label`);
  renderBadges($(`#${prefix}-badges`), account?.badges);
  const rank = account?.rank;
  image.classList.toggle("hidden", !rank);
  label.classList.toggle("hidden", !rank);
  if (!rank) return;
  image.src = rankImageUrl(rank.image);
  image.alt = `${rank.name} emblem`;
  label.textContent = rank.name;
}

function openPlayerProfile(account) {
  if (!account) return;
  const picture = $("#player-profile-picture");
  const pictureUrl = account.avatarUrl ? new URL(account.avatarUrl, API_URL).href : null;
  picture.classList.toggle("hidden", !pictureUrl);
  $("#player-profile-placeholder").classList.toggle("hidden", Boolean(pictureUrl));
  picture.alt = pictureUrl ? `${account.username}'s profile picture` : "";
  if (pictureUrl) picture.src = pictureUrl;
  $("#player-profile-name").textContent = account.username;
  $("#player-profile-rank").textContent = account.rank?.name || "Guest";
  renderBadges($("#player-profile-badges"), account.badges);
  $("#player-profile-exp").textContent = `${(account.experience || 0).toLocaleString()} EXP`;
  $("#player-profile-backdrop").classList.remove("hidden");
}

function rankImageUrl(imagePath) {
  return new URL(imagePath.replace(/^\/+/, ""), import.meta.url).href;
}

function updateProfileRank() {
  const profile = $("#profile-rank");
  if (!state.account) {
    profile.classList.add("hidden");
    return;
  }
  const rank = state.account.rank;
  profile.classList.remove("hidden");
  $("#profile-rank-icon").src = rankImageUrl(rank.image);
  $("#profile-rank-icon").alt = `${rank.name} emblem`;
  $("#profile-username").textContent = state.account.username;
  $("#profile-rank-label").textContent = rank.name;
  renderBadges($("#profile-badges"), state.account.badges);
  $("#profile-xp-label").textContent = rank.maxed
    ? `${state.account.experience.toLocaleString()} EXP · MAX`
    : `${rank.currentXp.toLocaleString()} / ${rank.xpToNext.toLocaleString()} EXP`;
  $("#profile-win-streak").textContent = state.account.winStreak >= 3 ? `W${state.account.winStreak}` : "";
  $("#profile-xp-progress").style.width = `${rank.progress}%`;
  const title = `${state.account.username} · ${rank.name} · ${state.account.experience.toLocaleString()} EXP`;
  $("#account-button").title = title;
  $("#account-button").setAttribute("aria-label", title);
}

function updateProgressNotification() {
  const notification = $("#progress-notification");
  if (!state.account) {
    notification.classList.add("hidden");
    notification.classList.remove("visible");
    clearTimeout(state.progressNotificationTimer);
    return;
  }
  const botProgress = state.progressMode === "bot" && !state.account.isGuest;
  const experience = botProgress ? state.account.botExperience : state.account.experience;
  const rank = botProgress ? state.account.botRank : state.account.rank;
  const icon = $("#progress-rank-icon");
  icon.src = rankImageUrl(rank.image);
  icon.alt = `${rank.name} emblem`;
  $("#progress-rank-label").textContent = rank.name;
  $("#progress-mode-label").textContent = state.account.isGuest ? "GUEST RANK" : botProgress ? "BOT RANK" : "ONLINE RANK";
  $("#progress-xp-label").textContent = rank.maxed
    ? `${experience.toLocaleString()} EXP · MAX RANK`
    : `${rank.currentXp.toLocaleString()} / ${rank.xpToNext.toLocaleString()} EXP to next rank`;
  $("#progress-xp-progress").style.width = `${rank.progress}%`;
}

function showProgressNotification() {
  const notification = $("#progress-notification");
  if (!state.account) return;
  updateProgressNotification();
  clearTimeout(state.progressNotificationTimer);
  notification.classList.remove("hidden", "visible");
  void notification.offsetWidth;
  notification.classList.add("visible");
  state.progressNotificationTimer = setTimeout(() => {
    notification.classList.remove("visible");
    notification.classList.add("hidden");
  }, 5000);
}

function updateTimeControl() {
  document.querySelectorAll(".time-option").forEach((option) => {
    const active = Number(option.dataset.timeControl) === state.timeControl;
    option.classList.toggle("active", active);
    option.setAttribute("aria-pressed", String(active));
    option.disabled = !!state.queuedAt || !!state.gameId || !!state.peerConnection ||
      ["searching", "playing"].includes(state.tournament?.status);
  });
  const minutes = state.timeControl / 60_000;
  $("#selected-time-summary").textContent = state.mode === "lan" && state.gameId
    ? "Untimed LAN"
    : minutes === 3 ? "3-minute blitz" : "10-minute rapid";
  if (!state.gameId) {
    const clock = `${minutes}:00`;
    $("#your-clock").textContent = clock;
    $("#opponent-clock").textContent = clock;
  }
}

function emptyTournamentLobby() {
  const titles = ["Round of 16", "Quarterfinals", "Semifinals", "Final"];
  return {
    id: null,
    status: "searching",
    timeControl: state.timeControl,
    playerCount: 0,
    maxPlayers: 16,
    currentRound: 0,
    championId: null,
    entrants: Array(16).fill(null),
    rounds: titles.map((title, index) => ({
      title,
      matches: Array.from({ length: 16 / (2 ** (index + 1)) }, () => ({
        players: [null, null],
        status: index === 0 ? "searching" : "waiting",
        winnerId: null,
        tiebreaks: 0
      }))
    }))
  };
}

function showTournamentPage(open) {
  $("#tournament-page").classList.toggle("hidden", !open);
  $("#play-area").classList.toggle("hidden", open);
  $("#tournament-return").textContent = state.gameId ? "Return to game" : "Back to play";
  if (open) $("#tournament-page").scrollIntoView({ behavior: "smooth", block: "start" });
  else $("#play-area").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderTournament(tournament, preview = null) {
  const menu = $("#tournament-menu");
  if (!tournament) {
    state.tournament = null;
    state.tournamentJoinPending = false;
    menu.classList.add("hidden");
    showTournamentPage(false);
    $("#tournament-button").textContent = "Chess tournament · 16 players";
    $("#tournament-button").disabled = !!state.gameId || !!state.queuedAt;
    $("#match-button").disabled = !!state.gameId;
    $("#match-button").innerHTML = state.queuedAt
      ? '<span>×</span> Cancel search'
      : state.gameId
        ? state.mode === "bot" ? "Bot game in progress" : "Game in progress"
        : 'Find online player <span class="button-arrow">↗</span>';
    $("#bot-button").disabled = !!state.gameId || !!state.queuedAt;
    $("#bot-button").textContent = state.gameId ? "Bot game in progress" : "Play vs bot";
    $("#tournament-leave").textContent = "Leave search";
    $("#tournament-leave").disabled = false;
    $("#tournament-leave").classList.remove("hidden");
    updateTimeControl();
    return;
  }
  const firstView = !state.tournament;
  state.tournament = preview ? null : tournament;
  if (!preview) state.tournamentJoinPending = false;
  menu.classList.remove("hidden");
  if (firstView && !state.gameId) showTournamentPage(true);
  const controlLabel = tournament.timeControl === 180_000 ? "3+0 Blitz" : "10+0 Rapid";
  const round = tournament.rounds[tournament.currentRound];
  const roundLabel = round?.title || "Round of 16";
  $("#tournament-status").textContent = preview?.statusLabel || (tournament.status === "searching"
    ? "SEARCHING"
    : tournament.status === "playing" ? "IN PROGRESS" : "COMPLETE");
  $("#tournament-player-count").textContent = `${tournament.playerCount} / ${tournament.maxPlayers}`;
  $("#tournament-round-label").textContent = tournament.status === "searching" ? "ROUND OF 16" : roundLabel.toUpperCase();
  $("#tournament-summary").textContent = preview?.message || (tournament.status === "searching"
    ? `Filling a 16-player bracket · ${controlLabel}.`
    : tournament.status === "playing"
      ? `${roundLabel} · ${controlLabel}${tournament.rounds[tournament.currentRound]?.some((match) => match.status === "tiebreak") ? " · 3+0 draw rematch" : ""}.`
      : tournament.championId
        ? `${tournament.entrants.find((entrant) => entrant?.id === tournament.championId)?.username || "Winner"} won the tournament.`
        : "This tournament has ended.");
  $("#tournament-leave").classList.toggle("hidden", preview || tournament.status !== "searching");
  $("#tournament-leave").disabled = false;
  $("#tournament-button").disabled = Boolean(preview?.buttonDisabled);
  $("#tournament-button").textContent = preview?.buttonLabel || (tournament.status === "searching"
    ? "Open tournament bracket"
    : tournament.status === "playing"
      ? "View tournament bracket"
      : "Join another tournament");
  const tournamentActive = !preview && (tournament.status === "searching" || tournament.status === "playing");
  $("#match-button").disabled = tournamentActive || !!state.gameId || !!state.queuedAt;
  $("#bot-button").disabled = tournamentActive || !!state.gameId || !!state.queuedAt;
  if (tournamentActive) {
    $("#match-button").textContent = "Tournament in progress";
    $("#bot-button").textContent = "Tournament in progress";
  } else {
    $("#match-button").innerHTML = 'Find online player <span class="button-arrow">↗</span>';
    $("#bot-button").textContent = "Play vs bot";
  }

  const entrants = $("#tournament-entrants");
  entrants.replaceChildren();
  tournament.entrants.forEach((entrant, index) => {
    const row = document.createElement("div");
    row.className = `tournament-entrant${entrant ? "" : " searching"}`;
    const seed = document.createElement("span");
    seed.className = "tournament-entrant-index";
    seed.textContent = String(index + 1).padStart(2, "0");
    const username = document.createElement("span");
    username.className = "tournament-entrant-name";
    username.textContent = entrant?.username || "Searching for player";
    if (entrant) {
      row.classList.add(entrant.status);
      const icon = document.createElement("img");
      icon.className = "tournament-rank-icon";
      icon.src = rankImageUrl(entrant.rankImage);
      icon.alt = `${entrant.rankName} emblem`;
      row.append(seed, icon, username);
      const rank = document.createElement("span");
      rank.className = "tournament-entrant-rank";
      rank.textContent = entrant.rankName;
      row.append(rank);
    } else {
      row.append(seed, username);
    }
    entrants.append(row);
  });

  const rounds = $("#tournament-rounds");
  rounds.replaceChildren();
  tournament.rounds.forEach((roundData, roundIndex) => {
    const column = document.createElement("section");
    column.className = "tournament-round";
    const title = document.createElement("h4");
    title.className = "tournament-round-title";
    title.textContent = roundData.title.toUpperCase();
    column.append(title);
    roundData.matches.forEach((match, matchIndex) => {
      const card = document.createElement("div");
      card.className = `tournament-match${match.status === "playing" ? " live" : ""}${match.status === "tiebreak" ? " tiebreak" : ""}`;
      match.players.forEach((player) => {
        const row = document.createElement("div");
        const isSearching = !player && roundIndex === 0;
        row.className = `tournament-match-player${isSearching ? " searching" : ""}${player && player.id === match.winnerId ? " winner" : ""}`;
        if (player) {
          const icon = document.createElement("img");
          icon.className = "tournament-match-rank-icon";
          icon.src = rankImageUrl(player.rankImage);
          icon.alt = `${player.rankName} emblem`;
          row.append(icon);
        } else {
          const placeholder = document.createElement("span");
          placeholder.className = "tournament-match-emblem-placeholder";
          row.append(placeholder);
        }
        const name = document.createElement("span");
        name.textContent = player?.username || (isSearching ? "Searching for player" : "Awaiting winner");
        row.append(name);
        if (player) {
          const rank = document.createElement("small");
          rank.textContent = player.rankName;
          row.append(rank);
        }
        card.append(row);
      });
      const status = document.createElement("span");
      status.className = "tournament-match-status";
      status.textContent = match.status === "playing"
        ? "IN PROGRESS"
        : match.status === "tiebreak"
          ? `3+0 TIEBREAK ${match.tiebreaks}`
          : match.status === "completed"
            ? "COMPLETE"
            : tournament.status === "searching" && roundIndex === 0
              ? "SEARCHING"
              : `MATCH ${matchIndex + 1} · WAITING`;
      card.append(status);
      column.append(card);
    });
    rounds.append(column);
  });
  updateTimeControl();
  $("#tournament-return").textContent = state.gameId ? "Return to game" : "Back to play";
}

function setGameStatus(message, active = false) {
  $("#game-status").innerHTML = `<span class="status-dot ${active ? "active" : ""}"></span>${message}`;
}

function clearGameChat() {
  const messages = $("#game-chat-messages");
  messages.replaceChildren();
  const empty = document.createElement("p");
  empty.className = "chat-empty";
  empty.textContent = "Chat with your opponent during a game.";
  messages.append(empty);
}

function setGameChatActive(active) {
  state.chatActive = active;
  $("#game-chat-input").disabled = !active;
  $("#game-chat-send").disabled = !active;
  $("#game-chat-status").textContent = active
    ? "Visible only to the players in this game"
    : "Available during online and LAN games";
}

function addGameChatMessage(sender, message, isSelf) {
  if (typeof message !== "string" || !message.trim() || message.length > 280) return;
  const list = $("#game-chat-messages");
  list.querySelector(".chat-empty")?.remove();
  const row = document.createElement("div");
  row.className = `chat-message${isSelf ? " self" : ""}`;
  const author = document.createElement("span");
  author.className = "chat-message-author";
  author.textContent = sender;
  const text = document.createElement("span");
  text.className = "chat-message-text";
  text.textContent = message;
  row.append(author, text);
  list.append(row);
  if (list.children.length > 100) list.firstElementChild.remove();
  list.scrollTop = list.scrollHeight;
}

function sendGameChat(event) {
  event.preventDefault();
  if (!state.chatActive) return;
  const input = $("#game-chat-input");
  const message = input.value.trim();
  if (!message) return;
  if (message.length > 280) return toast("Messages can be up to 280 characters.");
  if (state.mode === "lan") {
    if (!sendLanMessage({ type: "chat", message })) return;
    addGameChatMessage(state.account?.username || "Guest", message, true);
  } else {
    if (!state.socket?.connected) return toast("Chat is unavailable while reconnecting.");
    state.socket.emit("game:chat", { gameId: state.gameId, message });
  }
  input.value = "";
}

function renderMoves() {
  const history = state.moveHistory;
  const moveCount = Math.ceil(history.length / 2);
  $("#move-count").textContent = `${moveCount} ${moveCount === 1 ? "MOVE" : "MOVES"}`;
  const list = $("#moves-list");
  list.replaceChildren();
  if (!history.length) {
    const empty = document.createElement("div");
    empty.className = "empty-moves";
    empty.innerHTML = "<span>♜</span><p>Moves will appear here.</p>";
    list.append(empty);
    return;
  }
  for (let index = 0; index < history.length; index += 2) {
    const row = document.createElement("div");
    row.className = "move-row";
    const number = document.createElement("span");
    number.className = "move-number";
    number.textContent = `${Math.floor(index / 2) + 1}.`;
    const white = document.createElement("span");
    white.textContent = history[index];
    const black = document.createElement("span");
    black.textContent = history[index + 1] || "…";
    row.append(number, white, black);
    list.append(row);
  }
  list.scrollTop = list.scrollHeight;
}

function setMatchmaking(queued) {
  const button = $("#match-button");
  const botButton = $("#bot-button");
  const tournamentActive = ["searching", "playing"].includes(state.tournament?.status);
  button.disabled = !!state.gameId || tournamentActive;
  button.innerHTML = queued
    ? '<span>×</span> Cancel search'
    : tournamentActive
      ? "Tournament in progress"
      : state.gameId
      ? state.mode === "bot" ? "Bot game in progress" : "Game in progress"
      : 'Find online player <span class="button-arrow">↗</span>';
  botButton.disabled = queued || !!state.gameId || tournamentActive;
  if (!queued && !state.gameId && !tournamentActive) {
    $("#match-title").textContent = "Choose your opponent.";
    $("#match-description").textContent = "Find ranked players, practice against the bot, or play directly with someone on your network.";
    const meta = document.querySelectorAll(".match-meta span");
    meta[1].textContent = "Rank-based matchmaking";
    meta[2].textContent = "Worldwide player pool";
  } else {
    $("#match-title").textContent = queued
      ? "Searching for a player."
      : tournamentActive
        ? state.tournament?.status === "searching" ? "Filling a tournament." : "Tournament in progress."
        : state.mode === "bot" ? "Playing Chess Bot." : "Game in progress.";
    $("#match-description").textContent = queued
      ? "Looking for a player in your rank…"
      : tournamentActive
        ? "Your bracket and match updates are shown above."
        : state.mode === "bot" ? `Bot Rank ${state.account?.botRank.level || 1} · Separate bot progression` : "Finish your current game before matchmaking.";
  }
  if (queued) {
    state.queuedAt = Date.now();
    state.queueTimer = setInterval(() => {
      const seconds = Math.floor((Date.now() - state.queuedAt) / 1000);
      $("#match-description").textContent = `Searching for a player · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    }, 1000);
  } else {
    clearInterval(state.queueTimer);
    state.queueTimer = null;
    state.queuedAt = null;
  }
  updateTimeControl();
  renderFriends();
}

function resetGame() {
  state.gameId = null;
  state.mode = "online";
  setGameChatActive(false);
  clearGameChat();
  state.chess = new Chess();
  state.opponent = null;
  state.pendingMove = false;
  state.lastMove = null;
  state.moveHistory = [];
  state.selected = null;
  state.legal = [];
  overlay.classList.remove("hidden");
  $("#resign-button").disabled = true;
  $("#board-hint").textContent = "Select a square to move.";
  $("#your-clock").textContent = "10:00";
  $("#opponent-clock").textContent = "10:00";
  $("#moves-list").innerHTML = '<div class="empty-moves"><span>♜</span><p>Moves will appear here.</p></div>';
  $("#move-count").textContent = "0 MOVES";
  updatePlayerBars();
  updateTimeControl();
  renderBoard();
  setGameStatus("WAITING FOR GAME");
}

function setLanModal(open) {
  if (!open) stopLanScanner();
  $("#lan-modal-backdrop").classList.toggle("hidden", !open);
}

function showLanStep(step) {
  stopLanScanner();
  document.querySelectorAll(".lan-step").forEach((section) => {
    section.classList.toggle("hidden", section.dataset.lanStep !== step);
  });
}

function stopLanScanner() {
  lanScannerRequest += 1;
  lanScanning = false;
  if (lanScannerFrame !== null) cancelAnimationFrame(lanScannerFrame);
  lanScannerFrame = null;
  if (lanScannerStream) {
    lanScannerStream.getTracks().forEach((track) => track.stop());
    lanScannerStream = null;
  }
  const video = $("#lan-scanner-video");
  if (video) video.srcObject = null;
  $("#lan-scanner")?.classList.add("hidden");
}

async function scanLanCode(expectedType) {
  if (!("BarcodeDetector" in window)) {
    toast("QR scanning is not supported in this browser. Paste the session code instead.");
    return;
  }
  stopLanScanner();
  const request = lanScannerRequest;
  try {
    const detector = new BarcodeDetector({ formats: ["qr_code"] });
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: "environment" }
    });
    if (request !== lanScannerRequest) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    lanScannerStream = stream;
    const video = $("#lan-scanner-video");
    video.srcObject = lanScannerStream;
    await video.play();
    if (request !== lanScannerRequest) return;
    $("#lan-scanner").classList.remove("hidden");
    $("#lan-scanner-status").textContent = "Point the camera at the other player’s QR code.";
    lanScanning = true;
    const scanFrame = async () => {
      if (!lanScanning) return;
      try {
        const codes = await detector.detect(video);
        if (!lanScanning) return;
        if (codes.length) {
          let description;
          try {
            description = parseLanQrPayload(codes[0].rawValue, expectedType);
          } catch {
            $("#lan-scanner-status").textContent = `That QR code is not a ${expectedType}. Keep scanning or paste the code instead.`;
          }
          if (description) {
            stopLanScanner();
            if (expectedType === "offer") {
              $("#lan-remote-offer").value = serializeLanDescription(description.description, description.sessionId);
              await createLanAnswer();
            } else {
              $("#lan-remote-answer").value = serializeLanDescription(description.description, description.sessionId);
              await connectLanHost();
            }
            return;
          }
        }
        lanScannerFrame = requestAnimationFrame(scanFrame);
      } catch (error) {
        stopLanScanner();
        console.error("Could not scan the LAN QR code.", error);
        toast("Could not scan the QR code. Paste the session code instead.");
      }
    };
    lanScannerFrame = requestAnimationFrame(scanFrame);
  } catch (error) {
    stopLanScanner();
    console.error("Could not start the LAN QR scanner.", error);
    toast("Could not access the camera. Check camera permission or paste the session code instead.");
  }
}

function parseLanDescription(value, expectedType) {
  let code;
  try {
    code = JSON.parse(value);
  } catch {
    throw new Error("Paste the complete session code from the other player.");
  }
  let sessionId = null;
  let description = code;
  if (code?.format === "chessonline-lan") {
    if (code.version !== 1 || typeof code.sessionId !== "string" ||
      !/^[a-f0-9]{32}$/.test(code.sessionId)) {
      throw new Error("That LAN invite link is invalid or expired.");
    }
    sessionId = code.sessionId;
    description = { type: code.type, sdp: code.sdp };
  }
  if (description?.type !== expectedType || typeof description.sdp !== "string" || description.sdp.length > 150_000) {
    throw new Error(`That session code is not a valid ${expectedType}.`);
  }
  return { description, sessionId };
}

function serializeLanDescription(description, sessionId = state.lanSessionId) {
  if (!sessionId) return JSON.stringify(description);
  return JSON.stringify({
    format: "chessonline-lan",
    version: 1,
    sessionId,
    type: description.type,
    sdp: description.sdp
  });
}

function encodeLanPayload(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeLanPayload(value) {
  if (typeof value !== "string" || value.length > 250_000 || !/^[a-zA-Z0-9_-]+$/.test(value)) {
    throw new Error("That LAN invite link is invalid or incomplete.");
  }
  let base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  base64 += "=".repeat((4 - base64.length % 4) % 4);
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function createLanInviteLink(code) {
  const invite = new URL(window.location.href);
  invite.hash = `lan=${encodeLanPayload(code)}`;
  return invite.href;
}

function parseLanQrPayload(value, expectedType) {
  let code = value;
  try {
    const url = new URL(value);
    const encoded = new URLSearchParams(url.hash.slice(1)).get("lan");
    if (encoded) code = decodeLanPayload(encoded);
  } catch {
    // A pasted JSON session code is also a valid QR payload.
  }
  return parseLanDescription(code, expectedType);
}

function createLanSessionId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

function renderLanQr(selector, value) {
  const container = $(selector);
  const code = qrcode(0, "L");
  code.addData(value);
  code.make();
  const image = document.createElement("img");
  image.src = code.createDataURL(5, 4);
  image.alt = "Scan this QR code to exchange the LAN session code";
  container.replaceChildren(image);
}

function waitForIceGathering(peer) {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      peer.removeEventListener("icegatheringstatechange", onStateChange);
      reject(new Error("Could not prepare a LAN session code. Try again on a secure connection."));
    }, 20_000);
    function onStateChange() {
      if (peer.iceGatheringState !== "complete") return;
      clearTimeout(timeout);
      peer.removeEventListener("icegatheringstatechange", onStateChange);
      resolve();
    }
    peer.addEventListener("icegatheringstatechange", onStateChange);
  });
}

function sendLanMessage(message) {
  if (state.dataChannel?.readyState !== "open") {
    toast("The LAN connection is not open.");
    return false;
  }
  state.dataChannel.send(JSON.stringify(message));
  return true;
}

function startLanGame() {
  if (!state.lanReady || state.gameId) return;
  state.gameId = `lan-${Date.now()}`;
  state.mode = "lan";
  clearGameChat();
  setGameChatActive(true);
  state.progressMode = "online";
  state.color = state.lanRole === "host" ? "white" : "black";
  state.orientation = state.color;
  state.opponent = { username: "LAN Player", experience: 0, rank: rankForExperience(0) };
  state.chess = new Chess();
  state.lastMove = null;
  state.moveHistory = [];
  state.pendingMove = false;
  state.selected = null;
  state.legal = [];
  boardElement.classList.toggle("board-flipped", state.color === "black");
  overlay.classList.add("hidden");
  $("#match-title").textContent = "LAN game connected.";
  $("#match-description").textContent = "Peer-to-peer game · untimed · no backend connection.";
  $("#match-button").disabled = true;
  $("#match-button").textContent = "LAN game in progress";
  $("#bot-button").disabled = true;
  $("#bot-button").textContent = "LAN game in progress";
  $("#resign-button").disabled = false;
  $("#your-clock").textContent = "∞";
  $("#opponent-clock").textContent = "∞";
  const meta = document.querySelectorAll(".match-meta span");
  meta[1].textContent = "Direct peer-to-peer";
  meta[2].textContent = "Same-network · untimed";
  $("#board-hint").textContent = state.color === "white" ? "Your move." : "Opponent’s turn.";
  updatePlayerBars();
  renderBoard();
  renderMoves();
  setGameStatus("LAN GAME IN PROGRESS", true);
  updateTimeControl();
  $("#play-area").scrollIntoView({ behavior: "smooth", block: "start" });
  sendLanMessage({
    type: "hello",
    username: state.account?.username || "Guest",
    experience: state.account?.experience || 0
  });
}

function handleLanMessage(event) {
  let message;
  try {
    message = JSON.parse(event.data);
  } catch {
    toast("Received an invalid message from the LAN player.");
    return;
  }
  if (message?.type === "hello") {
    const experience = Number.isSafeInteger(message.experience) && message.experience >= 0
      ? message.experience
      : 0;
    state.opponent = {
      username: typeof message.username === "string" ? message.username.slice(0, 18) : "LAN Player",
      experience,
      rank: rankForExperience(experience)
    };
    updatePlayerBars();
    return;
  }
  if (message?.type === "resign") {
    finishLanGame("Your opponent resigned.");
    return;
  }
  if (message?.type === "game-over") {
    finishLanGame(message.reason === "checkmate" ? "Your opponent won by checkmate." : "The game is a draw.");
    return;
  }
  if (message?.type === "chat") {
    if (state.mode !== "lan" || !state.gameId) return;
    if (typeof message.message !== "string" || !message.message.trim() || message.message.length > 280) {
      toast("Received an invalid chat message from the LAN player.");
      return;
    }
    addGameChatMessage(state.opponent?.username || "LAN Player", message.message, false);
    return;
  }
  if (message?.type !== "move" || state.mode !== "lan" || !state.gameId) return;
  if (typeof message.from !== "string" || typeof message.to !== "string" ||
    state.chess.turn() === (state.color === "white" ? "w" : "b")) {
    toast("Received an out-of-turn or invalid LAN move.");
    return;
  }
  try {
    const move = state.chess.move({
      from: message.from,
      to: message.to,
      ...(typeof message.promotion === "string" ? { promotion: message.promotion } : {})
    });
    if (!move) throw new Error("Received an illegal move from the LAN player.");
    updateLocalPosition(move);
    if (state.chess.isGameOver()) {
      finishLanGame(state.chess.isCheckmate() ? "Checkmate." : "The game is a draw.");
    } else {
      $("#board-hint").textContent = state.chess.isCheck() ? "You’re in check. Find a safe move." : "Your move.";
    }
  } catch (error) {
    toast(error.message);
  }
}

function attachLanDataChannel(channel) {
  state.dataChannel = channel;
  channel.addEventListener("open", () => {
    state.lanReady = true;
    startLanGame();
    setLanModal(false);
    toast("LAN game connected directly.");
  });
  channel.addEventListener("message", handleLanMessage);
  channel.addEventListener("close", () => {
    if (state.mode === "lan" && state.gameId) finishLanGame("LAN connection closed.");
  });
  channel.addEventListener("error", () => toast("The LAN connection encountered an error."));
}

function createLanPeer(role) {
  if (!window.isSecureContext || !window.RTCPeerConnection) {
    throw new Error("LAN play requires an HTTPS page or localhost with WebRTC support.");
  }
  state.lanRole = role;
  state.lanReady = false;
  const peer = new RTCPeerConnection({ iceServers: [] });
  state.peerConnection = peer;
  peer.addEventListener("connectionstatechange", () => {
    if (peer.connectionState === "failed") {
      toast("Could not connect on this network. Confirm both players are on the same LAN and retry.");
      closeLanSession();
    }
  });
  if (role === "host") {
    attachLanDataChannel(peer.createDataChannel("chess", { ordered: true }));
  } else {
    peer.addEventListener("datachannel", (event) => attachLanDataChannel(event.channel), { once: true });
  }
  return peer;
}

function closeLanHandoffChannel() {
  lanHandoffChannel?.close();
  lanHandoffChannel = null;
}

function openLanHandoffChannel(sessionId) {
  closeLanHandoffChannel();
  if (!("BroadcastChannel" in window)) return;
  const channel = new BroadcastChannel("chessonline-lan-handoff");
  lanHandoffChannel = channel;
  channel.addEventListener("message", (event) => {
    const message = event.data;
    if (message?.type !== "answer" || message.sessionId !== sessionId ||
      typeof message.sdp !== "string") return;
    const answer = serializeLanDescription({ type: "answer", sdp: message.sdp }, sessionId);
    $("#lan-remote-answer").value = answer;
    connectLanHost(answer).then((connected) => {
      channel.postMessage({ type: "answer-result", sessionId, connected });
    });
  });
}

function closeLanSession() {
  stopLanScanner();
  closeLanHandoffChannel();
  const channel = state.dataChannel;
  const peer = state.peerConnection;
  state.dataChannel = null;
  state.peerConnection = null;
  state.lanReady = false;
  state.lanRole = null;
  state.lanSessionId = null;
  if (channel && channel.readyState !== "closed") channel.close();
  if (peer && peer.signalingState !== "closed") peer.close();
}

async function createLanOffer() {
  if (state.gameId || state.queuedAt || state.peerConnection) return toast("Finish your current game or LAN session first.");
  try {
    closeLanSession();
    setLanModal(true);
    showLanStep("host");
    $("#lan-offer").value = "";
    $("#lan-invite-link").value = "";
    $("#lan-offer-qr").replaceChildren();
    $("#lan-host-status").textContent = "Preparing a direct connection…";
    state.lanSessionId = createLanSessionId();
    const peer = createLanPeer("host");
    await peer.setLocalDescription(await peer.createOffer());
    await waitForIceGathering(peer);
    const offer = serializeLanDescription(peer.localDescription);
    const inviteLink = createLanInviteLink(offer);
    $("#lan-offer").value = offer;
    $("#lan-invite-link").value = inviteLink;
    openLanHandoffChannel(state.lanSessionId);
    $("#lan-host-status").textContent = "Share this code with the other player.";
    try {
      renderLanQr("#lan-offer-qr", inviteLink);
    } catch (error) {
      console.error("Could not generate the LAN offer QR code.", error);
      $("#lan-host-status").textContent = "QR generation failed. Copy or paste the session code below.";
      toast("Could not generate the QR code. You can still copy or paste the session code.");
    }
  } catch (error) {
    closeLanSession();
    $("#lan-host-status").textContent = error.message;
    toast(error.message);
  }
}

async function createLanAnswer() {
  const offer = $("#lan-remote-offer").value.trim();
  try {
    const parsedOffer = parseLanDescription(offer, "offer");
    closeLanSession();
    showLanStep("answer");
    $("#lan-answer").value = "";
    $("#lan-answer-link").value = "";
    $("#lan-answer-qr").replaceChildren();
    $("#lan-answer-status").textContent = "Preparing a direct connection…";
    state.lanSessionId = parsedOffer.sessionId;
    const peer = createLanPeer("join");
    await peer.setRemoteDescription(parsedOffer.description);
    await peer.setLocalDescription(await peer.createAnswer());
    await waitForIceGathering(peer);
    const answer = serializeLanDescription(peer.localDescription);
    const answerLink = createLanInviteLink(answer);
    $("#lan-answer").value = answer;
    $("#lan-answer-link").value = answerLink;
    $("#lan-answer-status").textContent = "Send this answer code back to the host.";
    try {
      renderLanQr("#lan-answer-qr", answerLink);
    } catch (error) {
      console.error("Could not generate the LAN answer QR code.", error);
      $("#lan-answer-status").textContent = "QR generation failed. Copy or paste the session code below.";
      toast("Could not generate the QR code. You can still copy or paste the session code.");
    }
  } catch (error) {
    closeLanSession();
    showLanStep("join");
    toast(error.message);
  }
}

async function connectLanHost(code = $("#lan-remote-answer").value.trim()) {
  try {
    if (!state.peerConnection || state.lanRole !== "host") throw new Error("Create a LAN session first.");
    const parsedAnswer = parseLanDescription(code, "answer");
    if (parsedAnswer.sessionId && parsedAnswer.sessionId !== state.lanSessionId) {
      throw new Error("That answer belongs to a different LAN invite.");
    }
    await state.peerConnection.setRemoteDescription(parsedAnswer.description);
    $("#lan-host-status").textContent = "Answer received. Connecting directly…";
    return true;
  } catch (error) {
    toast(error.message);
    return false;
  }
}

async function copyLanCode(selector) {
  try {
    await navigator.clipboard.writeText($(selector).value);
    toast(selector.includes("link") ? "LAN invite link copied." : "Session code copied.");
  } catch (error) {
    console.error("Could not copy the LAN session code.", error);
    toast("Could not copy it. Select and copy the text manually.");
  }
}

async function relayLanAnswerToHost(sessionId, sdp) {
  if (!("BroadcastChannel" in window)) return false;
  const channel = new BroadcastChannel("chessonline-lan-handoff");
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      channel.close();
      resolve(false);
    }, 3_000);
    channel.addEventListener("message", (event) => {
      if (event.data?.type !== "answer-result" || event.data.sessionId !== sessionId) return;
      clearTimeout(timeout);
      channel.close();
      resolve(event.data.connected === true);
    });
    channel.postMessage({ type: "answer", sessionId, sdp });
  });
}

async function processLanInviteFromUrl() {
  const encoded = new URLSearchParams(window.location.hash.slice(1)).get("lan");
  if (!encoded) return;
  try {
    const code = decodeLanPayload(encoded);
    const raw = JSON.parse(code);
    if (raw?.type !== "offer" && raw?.type !== "answer") {
      throw new Error("That LAN invite link is invalid.");
    }
    const parsed = parseLanDescription(code, raw.type);
    history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    const sessionCode = serializeLanDescription(parsed.description, parsed.sessionId);
    if (raw.type === "offer") {
      setLanModal(true);
      showLanStep("join");
      $("#lan-remote-offer").value = sessionCode;
      await createLanAnswer();
      return;
    }
    if (state.peerConnection && state.lanRole === "host" && parsed.sessionId === state.lanSessionId) {
      $("#lan-remote-answer").value = sessionCode;
      await connectLanHost(sessionCode);
      return;
    }
    setLanModal(true);
    showLanStep("answer");
    $("#lan-answer").value = sessionCode;
    $("#lan-answer-link").value = createLanInviteLink(sessionCode);
    const delivered = parsed.sessionId
      ? await relayLanAnswerToHost(parsed.sessionId, parsed.description.sdp)
      : false;
    $("#lan-answer-status").textContent = delivered
      ? "Answer delivered to the open host tab. Switch back to the game."
      : "Could not reach the waiting host tab. Copy the answer code into the host’s open game.";
    toast(delivered ? "LAN answer delivered to the host." : "Copy this answer code into the host’s open game.");
  } catch (error) {
    history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    toast(error.message);
  }
}

function setUpSocket() {
  if (state.socket) state.socket.disconnect();
  state.socket = window.io(API_URL, {
    auth: { token: state.token },
    transports: ["polling", "websocket"],
    tryAllTransports: true
  });
  state.socket.on("connect_error", (error) => {
    setMatchmaking(false);
    if (state.tournamentJoinPending) {
      state.tournamentJoinPending = false;
      renderTournament(emptyTournamentLobby(), {
        statusLabel: "OFFLINE",
        message: "Could not connect. Select Try again when the game server is available.",
        buttonLabel: "Try again"
      });
    }
    toast(error.message || "Could not connect to the game server.");
  });
  state.socket.on("connect", () => {
    if (!state.tournamentJoinPending) return;
    state.socket.emit("tournament:join", { timeControl: state.timeControl });
  });
  state.socket.on("presence:count", ({ count }) => {
    $("#online-count").textContent = Number(count).toLocaleString();
  });
  state.socket.on("tournament:state", (tournament) => renderTournament(tournament));
  state.socket.on("tournament:left", () => {
    state.tournamentJoinPending = false;
    renderTournament(null);
  });
  state.socket.on("tournament:error", ({ error }) => {
    state.tournamentJoinPending = false;
    renderTournament(emptyTournamentLobby(), {
      statusLabel: "ERROR",
      message: error,
      buttonLabel: "Try again"
    });
    toast(error);
  });
  state.socket.on("challenge:incoming", ({ challengeId, challenger, timeControl }) => {
    state.activeChallenge = { id: challengeId, incoming: true };
    renderFriends();
    $("#challenge-message").textContent = `${challenger.username} challenged you to a ${timeControl === 180_000 ? "3-minute blitz" : "10-minute rapid"} game.`;
    $("#challenge-modal-backdrop").classList.remove("hidden");
  });
  state.socket.on("challenge:sent", ({ challengeId, username }) => {
    state.activeChallenge = { id: challengeId, incoming: false };
    renderFriends();
    toast(`Challenge sent to ${username}. Waiting for a response.`);
  });
  state.socket.on("challenge:declined", ({ username }) => {
    state.activeChallenge = null;
    renderFriends();
    toast(`${username} declined your challenge.`);
  });
  state.socket.on("challenge:expired", ({ challengeId }) => {
    if (state.activeChallenge?.id === challengeId) {
      state.activeChallenge = null;
      renderFriends();
      $("#challenge-modal-backdrop").classList.add("hidden");
      toast("The friend challenge expired.");
    }
  });
  state.socket.on("challenge:error", ({ error }) => {
    state.activeChallenge = null;
    renderFriends();
    $("#challenge-modal-backdrop").classList.add("hidden");
    toast(error);
  });
  state.socket.on("match:queued", () => { if (!state.queuedAt) setMatchmaking(true); });
  state.socket.on("match:error", ({ error }) => { setMatchmaking(false); toast(error); });
  state.socket.on("match:left", () => setMatchmaking(false));
  state.socket.on("match:found", (match) => {
    clearInterval(state.queueTimer);
    state.queueTimer = null;
    state.queuedAt = null;
    state.gameId = match.gameId;
    state.mode = match.tournamentId ? "tournament" : "online";
    clearGameChat();
    setGameChatActive(true);
    if (match.tournamentId) showTournamentPage(false);
    state.progressMode = "online";
    $("#bot-button").disabled = true;
    $("#bot-button").textContent = "Play vs bot";
    const meta = document.querySelectorAll(".match-meta span");
    meta[1].textContent = "Rank-based matchmaking";
    meta[2].textContent = "Worldwide player pool";
    state.color = match.color;
    state.orientation = match.color;
    state.opponent = match.opponent;
    renderFriends();
    state.chess = new Chess(match.fen);
    state.pendingMove = false;
    state.lastMove = null;
    state.moveHistory = [];
    overlay.classList.add("hidden");
    $("#match-title").textContent = "Game started";
    $("#match-description").textContent = `Playing ${match.opponent.username}.`;
    $("#match-button").disabled = true;
    $("#match-button").textContent = "Game in progress";
    state.timeControl = match.timeControl;
    updateTimeControl();
    $("#resign-button").disabled = false;
    $("#board-hint").textContent = match.color === "white" ? "You’re playing White. Make the first move." : "You’re playing Black. White to move.";
    boardElement.classList.toggle("board-flipped", match.color === "black");
    updatePlayerBars();
    updateClocks(match.clocks);
    renderBoard();
    renderMoves();
    setGameStatus("GAME IN PROGRESS", true);
    toast(`Matched with ${match.opponent.username}.`);
    $("#play-area").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  state.socket.on("game:resume", (gameState) => {
    state.gameId = gameState.gameId;
    state.mode = gameState.tournamentId ? "tournament" : "online";
    clearGameChat();
    setGameChatActive(true);
    if (gameState.tournamentId) showTournamentPage(false);
    state.progressMode = "online";
    state.color = gameState.color;
    state.timeControl = gameState.timeControl;
    state.orientation = gameState.color;
    state.opponent = gameState.opponent;
    state.chess = new Chess(gameState.fen);
    state.lastMove = gameState.lastMove;
    state.moveHistory = gameState.history;
    state.pendingMove = false;
    overlay.classList.add("hidden");
    boardElement.classList.toggle("board-flipped", gameState.color === "black");
    $("#match-title").textContent = "Game resumed";
    $("#match-description").textContent = `Reconnected with ${gameState.opponent.username}.`;
    $("#match-button").disabled = true;
    $("#match-button").textContent = "Game in progress";
    updateTimeControl();
    $("#resign-button").disabled = false;
    $("#board-hint").textContent = gameState.turn === (gameState.color === "white" ? "w" : "b") ? "Your move." : "Opponent’s turn.";
    updatePlayerBars();
    updateClocks(gameState.clocks);
    renderBoard();
    renderMoves();
    setGameStatus("GAME IN PROGRESS", true);
    $("#play-area").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  state.socket.on("game:state", (gameState) => {
    if (gameState.gameId !== state.gameId) return;
    state.chess.load(gameState.fen);
    state.lastMove = gameState.lastMove;
    state.moveHistory = gameState.history;
    state.pendingMove = false;
    state.selected = null;
    state.legal = [];
    renderBoard({ animateMove: gameState.move || gameState.lastMove });
    renderMoves();
    updateClocks(gameState.clocks);
    const myTurn = gameState.turn === (state.color === "white" ? "w" : "b");
    $("#board-hint").textContent = gameState.check ? (myTurn ? "You’re in check. Find a safe move." : "Check — your opponent must respond.") : myTurn ? "Your move." : "Opponent’s turn.";
  });
  state.socket.on("game:chat", (message) => {
    if (!state.chatActive || message.gameId !== state.gameId) return;
    addGameChatMessage(message.sender, message.message, message.sender === state.account?.username);
  });
  state.socket.on("game:chat:error", ({ error }) => toast(error));
  state.socket.on("game:clock", ({ clocks }) => updateClocks(clocks));
  state.socket.on("game:error", ({ error }) => {
    state.pendingMove = false;
    toast(error);
    renderBoard();
  });
  state.socket.on("game:opponent-disconnected", ({ graceSeconds }) => {
    $("#board-hint").textContent = `Opponent disconnected — they have ${graceSeconds}s to return.`;
    toast("Your opponent disconnected. Waiting for them to reconnect.");
  });
  state.socket.on("game:opponent-reconnected", () => {
    $("#board-hint").textContent = "Your opponent is back. Play on.";
    toast("Your opponent reconnected.");
  });
  state.socket.on("game:over", (result) => {
    if (result.gameId !== state.gameId) return;
    state.pendingMove = false;
    setGameChatActive(false);
    updateClocks(result.clocks);
    const updatedAccount = state.color === "white" ? result.white : result.black;
    const previousRank = state.account?.rank?.level;
    if (state.account) {
      state.account = { ...state.account, ...updatedAccount };
      updatePlayerBars();
    }
    const won = (result.result === "1-0" && state.color === "white") || (result.result === "0-1" && state.color === "black");
    const drawn = result.result === "1/2-1/2";
    const headline = won ? "You won!" : drawn ? "Draw game." : "Game over.";
    const experienceLabel = `${updatedAccount.experienceGained > 0 ? "+" : ""}${updatedAccount.experienceGained} EXP`;
    $("#match-title").textContent = headline;
    $("#match-description").textContent = result.progressionBlocked
      ? `${result.reason} · ${experienceLabel} · ${result.progressionBlocked}`
      : `${result.reason} · ${experienceLabel}`;
    $("#resign-button").disabled = true;
    $("#board-hint").textContent = headline;
    setGameStatus(`${result.result} · ${result.reason.toUpperCase()}`);
    const rankUp = previousRank !== undefined && updatedAccount.rank.level > previousRank;
    toast(`${headline} ${experienceLabel}${rankUp ? ` · Rank ${updatedAccount.rank.level}` : ""}`);
    state.gameId = null;
    if (result.tournamentId) showTournamentPage(true);
    const tournamentActive = ["searching", "playing"].includes(state.tournament?.status);
    $("#match-button").disabled = tournamentActive;
    $("#match-button").innerHTML = tournamentActive
      ? "Tournament in progress"
      : '<span class="play-icon">↻</span> Find another match <span class="button-arrow">↗</span>';
    $("#bot-button").disabled = tournamentActive;
    $("#bot-button").textContent = tournamentActive ? "Tournament in progress" : "Play vs bot";
    renderFriends();
    const meta = document.querySelectorAll(".match-meta span");
    meta[1].textContent = "Rank-based matchmaking";
    meta[2].textContent = "Worldwide player pool";
    updateTimeControl();
    showProgressNotification();
  });
  state.socket.on("presence:update", ({ id, online }) => {
    const friend = state.friends.find((entry) => entry.id === id);
    if (friend) {
      friend.online = online;
      renderFriends();
    }
  });
}

async function loadFriends() {
  if (!state.token) return;
  try {
    const data = await api("/api/friends");
    state.friends = data.friends;
    state.incomingFriends = data.incoming;
    state.outgoingFriends = data.outgoing;
    renderFriends();
  } catch (error) { toast(error.message); }
}

function renderFriends() {
  const renderAccepted = (list, friends, limit = Infinity) => {
    list.replaceChildren();
    if (!friends.length) {
      const empty = document.createElement("div");
      empty.className = "friends-empty";
      empty.innerHTML = state.account
        ? "<span>♙</span><b>No friends yet.</b><small>Add a friend by username to play together.</small>"
        : "<span>♙</span><b>Sign in to see friends.</b><small>Challenge accepted friends to a game.</small>";
      list.append(empty);
      return;
    }
    friends.slice(0, limit).forEach((friend, index) => {
    const row = document.createElement("div");
    row.className = "friend-row";
    const avatar = document.createElement("div");
    avatar.className = `friend-avatar avatar-${index % 4}`;
    avatar.textContent = friend.username.slice(0, 1).toUpperCase();
    const identity = document.createElement("div");
    identity.className = "friend-identity";
    const nameRow = document.createElement("div");
    nameRow.className = "friend-name-row";
    const name = document.createElement("b");
    name.textContent = friend.username;
    const rankIcon = document.createElement("img");
    rankIcon.className = "friend-rank-icon";
    rankIcon.src = rankImageUrl(friend.rank.image);
    rankIcon.alt = `${friend.rank.name} emblem`;
    const rankName = document.createElement("span");
    rankName.className = "friend-rank-label";
    rankName.textContent = friend.rank.name;
    const experience = document.createElement("span");
    experience.className = "friend-experience";
    experience.textContent = `${friend.experience.toLocaleString()} EXP`;
    nameRow.append(name, rankIcon, rankName);
    identity.append(nameRow, experience);
    const presence = document.createElement("span");
    presence.className = `friend-presence ${friend.online ? "online" : ""}`;
    presence.innerHTML = `<i></i>${friend.online ? "Online" : "Offline"}`;
    row.append(avatar, identity, presence);
    if (list.id === "drawer-friends-list") {
      const actions = document.createElement("div");
      actions.className = "friend-actions";
      const challenge = document.createElement("button");
      challenge.type = "button";
      challenge.className = "text-button friend-challenge";
      challenge.textContent = "Challenge";
      challenge.disabled = !friend.online || !!state.gameId || !!state.queuedAt || !!state.activeChallenge;
      challenge.addEventListener("click", () => {
        if (!state.socket?.connected) return toast("Connect to the game server before challenging a friend.");
        state.activeChallenge = { incoming: false, pending: true };
        renderFriends();
        state.socket.emit("challenge:send", { friendId: friend.id, timeControl: state.timeControl });
      });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "text-button friend-remove";
      remove.textContent = "Remove";
      remove.addEventListener("click", async () => {
        try {
          await api(`/api/friends/${encodeURIComponent(friend.id)}`, { method: "DELETE" });
          toast(`${friend.username} removed from your friends.`);
          await loadFriends();
        } catch (error) { toast(error.message); }
      });
      actions.append(challenge, remove);
      row.append(actions);
    }
    list.append(row);
    });
  };
  renderAccepted($("#drawer-friends-list"), state.friends);
  $("#friend-count").textContent = String(state.friends.length);

  const incomingList = $("#drawer-incoming-requests");
  incomingList.replaceChildren();
  $("#incoming-count").textContent = String(state.incomingFriends.length);
  if (!state.incomingFriends.length) {
    const empty = document.createElement("p");
    empty.className = "drawer-empty";
    empty.textContent = "No incoming requests.";
    incomingList.append(empty);
  }
  state.incomingFriends.forEach((friend) => {
    const row = document.createElement("div");
    row.className = "request-row";
    const name = document.createElement("strong");
    name.textContent = friend.username;
    const actions = document.createElement("div");
    actions.className = "request-actions";
    const accept = document.createElement("button");
    accept.type = "button";
    accept.className = "text-button accept-button";
    accept.textContent = "Accept";
    accept.addEventListener("click", async () => {
      try {
        await api(`/api/friends/${encodeURIComponent(friend.id)}/accept`, { method: "POST" });
        toast(`You and ${friend.username} are now friends.`);
        await loadFriends();
      } catch (error) { toast(error.message); }
    });
    const decline = document.createElement("button");
    decline.type = "button";
    decline.className = "text-button friend-remove";
    decline.textContent = "Decline";
    decline.addEventListener("click", async () => {
      try {
        await api(`/api/friends/${encodeURIComponent(friend.id)}`, { method: "DELETE" });
        await loadFriends();
      } catch (error) { toast(error.message); }
    });
    actions.append(accept, decline);
    row.append(name, actions);
    incomingList.append(row);
  });

  const outgoingList = $("#drawer-outgoing-requests");
  outgoingList.replaceChildren();
  $("#outgoing-count").textContent = String(state.outgoingFriends.length);
  if (!state.outgoingFriends.length) {
    const empty = document.createElement("p");
    empty.className = "drawer-empty";
    empty.textContent = "No sent requests.";
    outgoingList.append(empty);
  }
  state.outgoingFriends.forEach((friend) => {
    const row = document.createElement("div");
    row.className = "request-row";
    const name = document.createElement("strong");
    name.textContent = friend.username;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "text-button friend-remove";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", async () => {
      try {
        await api(`/api/friends/${encodeURIComponent(friend.id)}`, { method: "DELETE" });
        await loadFriends();
      } catch (error) { toast(error.message); }
    });
    row.append(name, cancel);
    outgoingList.append(row);
  });
}

function updateAccountEmailStatus() {
  const account = state.account;
  $("#account-email-status").textContent = account?.emailVerified
    ? `Verified recovery email: ${account.email}`
    : account?.email
      ? "Your recovery email is awaiting verification. Check your inbox for the verification link."
      : "Add a verified email address to recover your username or reset your password.";
  $("#account-email").value = account?.email || "";
}

function openAccountSettings() {
  if (!state.account) return setAuthModal(true);
  updateAccountEmailStatus();
  $("#account-modal-backdrop").classList.remove("hidden");
}

function signOut() {
  state.socket?.disconnect();
  state.socket = null;
  state.token = null;
  state.account = createGuestAccount();
  state.friends = [];
  state.incomingFriends = [];
  state.outgoingFriends = [];
  state.adminUsers = [];
  state.activeChallenge = null;
  state.botAfterAuth = false;
  state.queueAfterAuth = false;
  state.tournamentAfterAuth = false;
  state.gameId = null;
  closeLanSession();
  renderTournament(null);
  localStorage.removeItem("chessonline-token");
  $("#account-modal-backdrop").classList.add("hidden");
  $("#challenge-modal-backdrop").classList.add("hidden");
  $("#account-button").classList.add("hidden");
  $("#admin-open").classList.add("hidden");
  $("#admin-footer-open").classList.add("hidden");
  $("#open-auth").classList.remove("hidden");
  state.adminKey = null;
  state.progressMode = "online";
  setMatchmaking(false);
  setFriendsDrawer(false);
  resetGame();
  renderFriends();
}

async function processEmailLink() {
  const params = new URLSearchParams(location.search);
  const verificationToken = params.get("verifyEmail");
  if (verificationToken) {
    params.delete("verifyEmail");
    const remainingParams = params.toString();
    history.replaceState(null, "", `${location.pathname}${remainingParams ? `?${remainingParams}` : ""}${location.hash}`);
    try {
      const result = await api("/api/auth/verify-email", {
        method: "POST",
        body: JSON.stringify({ token: verificationToken })
      });
      if (state.token) {
        const { account } = await api("/api/me");
        state.account = account;
        updatePlayerBars();
      }
      toast(result.message);
    } catch (error) { toast(error.message); }
    return;
  }
  const resetToken = params.get("resetPassword");
  if (resetToken) {
    state.recoveryToken = resetToken;
    setRecoveryModal("reset");
  }
}

async function authenticate(event) {
  event.preventDefault();
  const button = event.submitter || $("#auth-submit");
  if (state.authMode === "register") {
    ["#username", "#password", "#signup-email"].forEach((selector) => { $(selector).disabled = false; });
  }
  const form = new FormData(event.currentTarget);
  const submittedEmail = String(form.get("email") || "").trim();
  button.disabled = true;
  try {
    const payload = await api(`/api/auth/${state.authMode}`, {
      method: "POST",
      body: JSON.stringify({
        username: form.get("username"),
        password: form.get("password"),
        ...(state.authMode === "register" && submittedEmail ? { email: submittedEmail } : {}),
        ...(state.authMode === "register" && state.signupProfilePicture
          ? { profilePicture: state.signupProfilePicture }
          : {})
      })
    });
    state.token = payload.token;
    state.account = payload.account;
    if (state.authMode === "register") {
      state.signupProfilePicture = null;
      $("#signup-profile-picture").value = "";
      $("#signup-picture-preview").classList.add("hidden");
      if (state.signupPicturePreviewUrl) URL.revokeObjectURL(state.signupPicturePreviewUrl);
      state.signupPicturePreviewUrl = null;
    }
    localStorage.setItem("chessonline-token", state.token);
    setAuthModal(false);
    $("#open-auth").classList.add("hidden");
    $("#admin-open").classList.toggle("hidden", !state.account.isAdmin);
    $("#admin-footer-open").classList.toggle("hidden", !state.account.isAdmin);
    $("#account-button").textContent = state.account.username.slice(0, 1).toUpperCase();
    $("#account-button").classList.remove("hidden");
    updatePlayerBars();
    setUpSocket();
    await loadFriends();
    toast(submittedEmail && state.authMode === "register"
      ? `Welcome, ${state.account.username}. Check your email to verify account recovery.`
      : `Welcome${state.authMode === "register" ? " to ChessOnline" : " back"}, ${state.account.username}.`);
    if (state.tournamentAfterAuth) {
      state.tournamentAfterAuth = false;
      startTournamentQueue();
    } else if (state.botAfterAuth) {
      state.botAfterAuth = false;
      startBotGame();
    } else if (state.queueAfterAuth) {
      state.queueAfterAuth = false;
      startQueue();
    }
  } catch (error) {
    toast(error.message);
  } finally { button.disabled = false; }
}

async function verifyAdminKey(event) {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  const key = String(form.get("key") || "");
  const button = $("#admin-key-submit");
  button.disabled = true;
  try {
    await api("/api/admin/verify-key", {
      method: "POST",
      body: JSON.stringify({ key })
    });
    state.adminKey = key;
    formElement.reset();
    setAdminModal(true);
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

function startQueue() {
  if (!state.account || state.account.isGuest) {
    state.queueAfterAuth = true;
    return setAuthModal(true);
  }
  if (state.gameId || state.peerConnection || ["searching", "playing"].includes(state.tournament?.status)) {
    return toast("Finish or leave your current game or tournament before matchmaking again.");
  }
  state.mode = "online";
  state.progressMode = "online";
  updatePlayerBars();
  if (state.socket?.connected) {
    state.socket.emit("match:join", { timeControl: state.timeControl });
    setMatchmaking(true);
  } else if (state.socket) {
    toast("Connecting to matchmaking…");
    setMatchmaking(true);
    state.socket.once("connect", () => {
      if (state.queuedAt) state.socket.emit("match:join", { timeControl: state.timeControl });
    });
  } else setUpSocket();
}

function startTournamentQueue() {
  if (!state.account || state.account.isGuest) {
    state.tournamentAfterAuth = true;
    renderTournament(emptyTournamentLobby(), {
      statusLabel: "SIGN IN",
      message: "Sign in to search for a place in this 16-player bracket.",
      buttonLabel: "Sign in to join"
    });
    return setAuthModal(true);
  }
  if (state.gameId || state.peerConnection || state.queuedAt) {
    return toast("Finish or leave your current game before joining a tournament.");
  }
  if (state.tournamentJoinPending) return toast("Connecting to tournament matchmaking…");
  if (["searching", "playing"].includes(state.tournament?.status)) {
    showTournamentPage(true);
    return;
  }
  state.tournamentJoinPending = true;
  const connected = Boolean(state.socket?.connected);
  renderTournament(emptyTournamentLobby(), {
    statusLabel: connected ? "SEARCHING" : "CONNECTING",
    message: connected ? "Connecting to an open tournament bracket…" : "Connecting to tournament matchmaking…",
    buttonLabel: connected ? "Searching…" : "Connecting…"
  });
  if (!state.socket) setUpSocket();
  if (state.socket.connected) state.socket.emit("tournament:join", { timeControl: state.timeControl });
}

function showAuthMode(mode) {
  state.authMode = mode;
  state.signupStep = 1;
  document.querySelectorAll(".auth-tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.mode === mode));
  $("#signup-email-field").classList.toggle("hidden", mode !== "register");
  $(".auth-links").classList.toggle("hidden", mode === "register");
  $("#auth-submit").innerHTML = `Sign in <span class="button-arrow">↗</span>`;
  $("#signup-submit").innerHTML = `Create account <span class="button-arrow">↗</span>`;
  $("#password").setAttribute("autocomplete", mode === "register" ? "new-password" : "current-password");
  $("#modal-title").innerHTML = mode === "register" ? 'Create an<br><span class="headline-accent">account.</span>' : 'Welcome<br><span class="headline-accent">back.</span>';
  $("#auth-intro").textContent = mode === "register" ? "Save your rank, find matches, and manage your friends." : "Sign in to access your rank, matches, and friends.";
  updateSignupStep();
}

function updateSignupStep() {
  const registering = state.authMode === "register";
  const secondStep = registering && state.signupStep === 2;
  $("#signup-step-1").classList.toggle("hidden", secondStep);
  $("#signup-step-2").classList.toggle("hidden", !secondStep);
  $("#signup-next").classList.toggle("hidden", !registering);
  $("#auth-submit").classList.toggle("hidden", registering);
  $("#signup-submit").classList.toggle("hidden", !registering);
  ["#username", "#password", "#signup-email"].forEach((selector) => {
    $(selector).disabled = secondStep;
  });
  $(".auth-links").classList.toggle("hidden", registering || secondStep);
}

$("#auth-form").addEventListener("submit", authenticate);
$("#game-chat-form").addEventListener("submit", sendGameChat);
$("#signup-next").addEventListener("click", () => {
  if (!$("#auth-form").reportValidity()) return;
  state.signupStep = 2;
  updateSignupStep();
  $("#signup-profile-picture").focus();
});
$("#signup-back").addEventListener("click", () => {
  state.signupStep = 1;
  updateSignupStep();
});
$("#signup-profile-picture").addEventListener("change", async (event) => {
  const file = event.currentTarget.files[0];
  state.signupProfilePicture = null;
  $("#signup-picture-preview").classList.add("hidden");
  if (state.signupPicturePreviewUrl) URL.revokeObjectURL(state.signupPicturePreviewUrl);
  state.signupPicturePreviewUrl = null;
  if (!file) return;
  if (file.type !== "image/png" || file.size > 1024 * 1024) {
    event.currentTarget.value = "";
    toast("Choose a PNG no larger than 1 MB.");
    return;
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    state.signupProfilePicture = `data:image/png;base64,${btoa(binary)}`;
    state.signupPicturePreviewUrl = URL.createObjectURL(file);
    const preview = $("#signup-picture-preview");
    preview.src = state.signupPicturePreviewUrl;
    preview.classList.remove("hidden");
  } catch (error) {
    console.error("Could not read the selected profile picture.", error);
    event.currentTarget.value = "";
    toast("Could not read that profile picture. Try another PNG.");
  }
});
document.querySelectorAll(".auth-tab").forEach((tab) => tab.addEventListener("click", () => showAuthMode(tab.dataset.mode)));
$("#your-avatar").addEventListener("click", () => openPlayerProfile(state.account));
$("#opponent-avatar").addEventListener("click", () => openPlayerProfile(state.opponent));
$("#player-profile-close").addEventListener("click", () => $("#player-profile-backdrop").classList.add("hidden"));
$("#player-profile-backdrop").addEventListener("click", (event) => {
  if (event.target === $("#player-profile-backdrop")) $("#player-profile-backdrop").classList.add("hidden");
});
$("#open-auth").addEventListener("click", () => setAuthModal(true));
$("#modal-close").addEventListener("click", () => setAuthModal(false));
$("#modal-backdrop").addEventListener("click", (event) => { if (event.target === $("#modal-backdrop")) setAuthModal(false); });
$("#friends-toggle").addEventListener("click", () => setFriendsDrawer(!$("#friends-drawer").classList.contains("open")));
$("#friends-drawer-close").addEventListener("click", () => setFriendsDrawer(false));
$("#friends-drawer-backdrop").addEventListener("click", () => setFriendsDrawer(false));
$("#forgot-username-open").addEventListener("click", () => {
  setAuthModal(false);
  setRecoveryModal("username");
});
$("#forgot-password-open").addEventListener("click", () => {
  setAuthModal(false);
  setRecoveryModal("password");
});
$("#recovery-close").addEventListener("click", () => $("#recovery-modal-backdrop").classList.add("hidden"));
$("#recovery-modal-backdrop").addEventListener("click", (event) => {
  if (event.target === $("#recovery-modal-backdrop")) $("#recovery-modal-backdrop").classList.add("hidden");
});
$("#account-button").addEventListener("click", openAccountSettings);
$("#account-modal-close").addEventListener("click", () => $("#account-modal-backdrop").classList.add("hidden"));
$("#account-modal-backdrop").addEventListener("click", (event) => {
  if (event.target === $("#account-modal-backdrop")) $("#account-modal-backdrop").classList.add("hidden");
});
$("#signout-button").addEventListener("click", signOut);
$("#challenge-decline").addEventListener("click", () => {
  if (!state.activeChallenge?.incoming) return;
  state.socket?.emit("challenge:respond", { challengeId: state.activeChallenge.id, accept: false });
  state.activeChallenge = null;
  renderFriends();
  $("#challenge-modal-backdrop").classList.add("hidden");
});
$("#challenge-accept").addEventListener("click", () => {
  if (!state.activeChallenge?.incoming) return;
  state.socket?.emit("challenge:respond", { challengeId: state.activeChallenge.id, accept: true });
  state.activeChallenge = null;
  renderFriends();
  $("#challenge-modal-backdrop").classList.add("hidden");
  toast("Starting your friend match…");
});
$("#match-button").addEventListener("click", () => {
  if (state.queuedAt) { state.socket?.emit("match:leave"); setMatchmaking(false); }
  else startQueue();
});
$("#lan-host-button").addEventListener("click", createLanOffer);
$("#lan-join-button").addEventListener("click", () => {
  $("#lan-remote-offer").value = "";
  $("#lan-answer").value = "";
  $("#lan-answer-link").value = "";
  setLanModal(true);
  showLanStep("join");
});
$("#lan-modal-close").addEventListener("click", () => setLanModal(false));
$("#lan-modal-backdrop").addEventListener("click", (event) => {
  if (event.target === $("#lan-modal-backdrop")) setLanModal(false);
});
$("#lan-create-answer").addEventListener("click", createLanAnswer);
$("#lan-connect-host").addEventListener("click", connectLanHost);
$("#lan-copy-offer").addEventListener("click", () => copyLanCode("#lan-offer"));
$("#lan-copy-answer").addEventListener("click", () => copyLanCode("#lan-answer"));
$("#lan-copy-invite-link").addEventListener("click", () => copyLanCode("#lan-invite-link"));
$("#lan-copy-answer-link").addEventListener("click", () => copyLanCode("#lan-answer-link"));
$("#lan-scan-offer").addEventListener("click", () => scanLanCode("offer"));
$("#lan-scan-answer").addEventListener("click", () => scanLanCode("answer"));
$("#lan-stop-scanner").addEventListener("click", stopLanScanner);
$("#lan-end-session").addEventListener("click", () => {
  closeLanSession();
  setLanModal(false);
  if (state.mode === "lan") finishLanGame("LAN session ended.");
});
$("#tournament-button").addEventListener("click", startTournamentQueue);
$("#tournament-return").addEventListener("click", () => showTournamentPage(false));
$("#tournament-leave").addEventListener("click", () => {
  $("#tournament-leave").disabled = true;
  $("#tournament-leave").textContent = "Leaving…";
  state.socket?.emit("tournament:leave");
});
document.querySelectorAll(".time-option").forEach((option) => option.addEventListener("click", () => {
  state.timeControl = Number(option.dataset.timeControl);
  updateTimeControl();
}));
$("#admin-open").addEventListener("click", () => setAdminModal(true));
$("#admin-footer-open").addEventListener("click", () => setAdminModal(true));
$("#admin-modal-close").addEventListener("click", () => setAdminModal(false));
$("#admin-modal-backdrop").addEventListener("click", (event) => {
  if (event.target === $("#admin-modal-backdrop")) setAdminModal(false);
});
$("#admin-search").addEventListener("input", renderAdminUsers);
$("#admin-key-form").addEventListener("submit", verifyAdminKey);
$("#admin-key-close").addEventListener("click", () => {
  $("#admin-key-modal-backdrop").classList.add("hidden");
  $("#admin-access-key").value = "";
});
$("#admin-key-modal-backdrop").addEventListener("click", (event) => {
  if (event.target === $("#admin-key-modal-backdrop")) {
    $("#admin-key-modal-backdrop").classList.add("hidden");
    $("#admin-access-key").value = "";
  }
});
$("#admin-users").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-admin-action]");
  if (!button) return;
  const row = button.closest(".admin-user-row");
  const account = state.adminUsers.find((user) => user.id === row.dataset.id);
  if (!account) return;

  let value;
  if (button.dataset.adminAction === "rank") {
    value = { rank: Number(row.querySelector(".admin-rank").value) };
  } else {
    const experienceText = row.querySelector(".admin-experience").value;
    const experience = Number(experienceText);
    if (!/^\d+$/.test(experienceText) || !Number.isSafeInteger(experience)) {
      toast("Enter a non-negative whole-number EXP value.");
      return;
    }
    value = { experience };
  }

  button.disabled = true;
  try {
    const { account: updatedAccount } = await api(
      `/api/admin/users/${encodeURIComponent(account.id)}/progression`,
      { method: "PATCH", body: JSON.stringify(value) }
    );
    state.adminUsers = state.adminUsers.map((user) => user.id === updatedAccount.id ? updatedAccount : user);
    if (state.account?.id === updatedAccount.id) {
      state.account = { ...state.account, ...updatedAccount };
      updatePlayerBars();
    }
    renderAdminUsers();
    toast(`${updatedAccount.username}: ${updatedAccount.rank.name}, ${updatedAccount.experience.toLocaleString()} EXP`);
  } catch (error) {
    toast(error.message);
  } finally {
    if (button.isConnected) button.disabled = false;
  }
});
$("#drawer-friend-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.account) {
    setFriendsDrawer(false);
    setAuthModal(true);
    return;
  }
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  const username = String(form.get("username") || "").trim();
  const submitButton = formElement.querySelector("button[type=submit]");
  submitButton.disabled = true;
  try {
    const result = await api("/api/friends", { method: "POST", body: JSON.stringify({ username }) });
    toast(result.message);
    formElement.reset();
    await loadFriends();
  } catch (error) {
    toast(error.message);
  } finally {
    submitButton.disabled = false;
  }
});
$("#forgot-username-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  try {
    const result = await api("/api/auth/forgot-username", {
      method: "POST",
      body: JSON.stringify({ email: form.get("email") })
    });
    $("#recovery-modal-backdrop").classList.add("hidden");
    toast(result.message);
  } catch (error) { toast(error.message); }
});
$("#forgot-password-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  try {
    const result = await api("/api/auth/forgot-password", {
      method: "POST",
      body: JSON.stringify({ username: form.get("username"), email: form.get("email") })
    });
    $("#recovery-modal-backdrop").classList.add("hidden");
    toast(result.message);
  } catch (error) { toast(error.message); }
});
$("#reset-password-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.recoveryToken) return toast("This password reset link is invalid or expired.");
  const form = new FormData(event.currentTarget);
  const button = event.currentTarget.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const result = await api("/api/auth/reset-password", {
      method: "POST",
      body: JSON.stringify({ token: state.recoveryToken, password: form.get("password") })
    });
    state.recoveryToken = null;
    $("#recovery-modal-backdrop").classList.add("hidden");
    history.replaceState(null, "", `${location.pathname}${location.hash}`);
    showAuthMode("login");
    setAuthModal(true);
    toast(result.message);
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
});
$("#account-email-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const button = event.currentTarget.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const result = await api("/api/account/email", {
      method: "POST",
      body: JSON.stringify({ email: form.get("email") })
    });
    toast(result.message);
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
});
$("#flip-board").addEventListener("click", () => {
  state.orientation = state.orientation === "white" ? "black" : "white";
  boardElement.classList.toggle("board-flipped", state.orientation === "black");
  renderBoard();
});
$("#resign-button").addEventListener("click", () => {
  if (!state.gameId || !confirm("Resign this game?")) return;
  if (state.mode === "bot-local") {
    $("#resign-button").disabled = true;
    finishLocalBotGame("loss", "You resigned.");
    return;
  }
  if (state.mode === "lan") {
    finishLanGame("You resigned.", { type: "resign" });
    return;
  }
  if (state.mode === "bot") {
    $("#resign-button").disabled = true;
    api(`/api/bot/games/${encodeURIComponent(state.gameId)}/resign`, { method: "POST" })
      .then(({ result }) => finishBotGame(result))
      .catch((error) => {
        $("#resign-button").disabled = false;
        toast(error.message);
      });
    return;
  }
  state.socket?.emit("game:resign", { gameId: state.gameId });
});
$("#bot-button").addEventListener("click", startBotGame);
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    setAuthModal(false);
    setAdminModal(false);
    setFriendsDrawer(false);
    $("#recovery-modal-backdrop").classList.add("hidden");
    $("#player-profile-backdrop").classList.add("hidden");
    $("#account-modal-backdrop").classList.add("hidden");
    $("#challenge-modal-backdrop").classList.add("hidden");
  }
});

showAuthMode("register");
renderFriends();
updatePlayerBars();
resetGame();
updateTimeControl();
processEmailLink();
processLanInviteFromUrl();

if (state.token) {
  api("/api/me").then(({ account }) => {
    state.account = account;
    $("#open-auth").classList.add("hidden");
    $("#admin-open").classList.toggle("hidden", !account.isAdmin);
    $("#admin-footer-open").classList.toggle("hidden", !account.isAdmin);
    $("#account-button").textContent = account.username.slice(0, 1).toUpperCase();
    $("#account-button").classList.remove("hidden");
    updatePlayerBars();
    setUpSocket();
    loadFriends();
  }).catch(() => {
    localStorage.removeItem("chessonline-token");
    state.token = null;
  });
}

if (guestStorageWarning) toast("Saved guest progression could not be read. New progress can still be saved.");
