const PIECE_VALUES = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
const MATE_SCORE = 100_000;
const SEARCH_DEPTH = 2;

function evaluatePosition(chess) {
  let score = 0;
  const board = chess.board();
  for (let row = 0; row < 8; row += 1) {
    for (let file = 0; file < 8; file += 1) {
      const piece = board[row][file];
      if (!piece) continue;
      const sign = piece.color === "b" ? 1 : -1;
      const rank = 8 - row;
      let value = PIECE_VALUES[piece.type];
      if (piece.type === "p") {
        value += (piece.color === "b" ? 7 - rank : rank - 2) * 7;
      } else if (piece.type === "n" || piece.type === "b") {
        value += (3.5 - Math.abs(3.5 - file) + 3.5 - Math.abs(3.5 - row)) * 4;
      }
      score += sign * value;
    }
  }
  return score;
}

function moveOrderScore(chess, move) {
  let score = 0;
  if (move.captured) {
    score += 10 * PIECE_VALUES[move.captured] - PIECE_VALUES[chess.get(move.from).type];
  }
  if (move.promotion) score += PIECE_VALUES[move.promotion];
  if (move.san.includes("#")) score += MATE_SCORE;
  else if (move.san.includes("+")) score += 30;
  return score;
}

function orderedMoves(chess, moves = chess.moves({ verbose: true })) {
  return moves
    .map((move) => ({ move, score: moveOrderScore(chess, move) }))
    .sort((left, right) => right.score - left.score)
    .map(({ move }) => move);
}

function terminalScore(chess, moves, ply) {
  if (!moves.length) {
    if (!chess.isCheck()) return 0;
    return chess.turn() === "b" ? -MATE_SCORE + ply : MATE_SCORE - ply;
  }
  if (chess.isInsufficientMaterial() || chess.isDrawByFiftyMoves()) return 0;
  return null;
}

function search(chess, depth, alpha, beta, ply) {
  if (depth === 0) {
    if (chess.isCheckmate()) return chess.turn() === "b" ? -MATE_SCORE + ply : MATE_SCORE - ply;
    if (chess.isInsufficientMaterial() || chess.isDrawByFiftyMoves()) return 0;
    return evaluatePosition(chess);
  }

  const moves = chess.moves({ verbose: true });
  const terminal = terminalScore(chess, moves, ply);
  if (terminal !== null) return terminal;

  const maximizing = chess.turn() === "b";
  let bestScore = maximizing ? -Infinity : Infinity;
  for (const move of orderedMoves(chess, moves)) {
    chess.move({ from: move.from, to: move.to, promotion: move.promotion });
    const score = search(chess, depth - 1, alpha, beta, ply + 1);
    chess.undo();
    if (maximizing) {
      bestScore = Math.max(bestScore, score);
      alpha = Math.max(alpha, bestScore);
    } else {
      bestScore = Math.min(bestScore, score);
      beta = Math.min(beta, bestScore);
    }
    if (alpha >= beta) break;
  }
  return bestScore;
}

function chooseBotMove(chess) {
  if (chess.turn() !== "b") throw new Error("The bot can only move as Black.");
  const legalMoves = chess.moves({ verbose: true });
  const moves = orderedMoves(chess, legalMoves);
  if (!moves.length) return null;

  let bestScore = -Infinity;
  let bestMoves = [];
  for (const move of moves) {
    chess.move({ from: move.from, to: move.to, promotion: move.promotion });
    const score = search(chess, SEARCH_DEPTH - 1, -Infinity, Infinity, 1);
    chess.undo();
    if (score > bestScore) {
      bestScore = score;
      bestMoves = [move];
    } else if (score === bestScore) {
      bestMoves.push(move);
    }
  }
  return bestMoves[Math.floor(Math.random() * bestMoves.length)];
}

module.exports = { chooseBotMove };
