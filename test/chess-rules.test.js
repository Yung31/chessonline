const test = require("node:test");
const assert = require("node:assert/strict");
const { Chess } = require("chess.js");

test("legal moves enforce check and checkmate", () => {
  const chess = new Chess();
  chess.move("f3");
  chess.move("e5");
  chess.move("g4");
  chess.move("Qh4#");
  assert.equal(chess.isCheckmate(), true);
  assert.throws(() => chess.move("a3"));
});

test("castling is recorded as a legal king-side castle", () => {
  const chess = new Chess("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1");
  assert.equal(chess.move("O-O").flags.includes("k"), true);
  assert.equal(chess.get("g1").type, "k");
  assert.equal(chess.get("f1").type, "r");
});

test("en passant removes the captured pawn and is recorded in history", () => {
  const chess = new Chess();
  chess.move("e4");
  chess.move("a6");
  chess.move("e5");
  chess.move("d5");
  const move = chess.move("exd6");
  assert.equal(move.flags.includes("e"), true);
  assert.equal(chess.get("d5"), undefined);
});

test("promotion supports underpromotion", () => {
  const chess = new Chess("7k/P7/8/8/8/8/8/7K w - - 0 1");
  chess.move({ from: "a7", to: "a8", promotion: "n" });
  assert.equal(chess.get("a8").type, "n");
});

test("stalemate is recognized as a drawn position", () => {
  const chess = new Chess("7k/5Q2/6K1/8/8/8/8/8 b - - 0 1");
  assert.equal(chess.isStalemate(), true);
  assert.equal(chess.isDraw(), true);
});

test("threefold repetition is recognized", () => {
  const chess = new Chess();
  for (const move of ["Nf3", "Nf6", "Ng1", "Ng8", "Nf3", "Nf6", "Ng1", "Ng8"]) chess.move(move);
  assert.equal(chess.isThreefoldRepetition(), true);
  assert.equal(chess.isDraw(), true);
});
