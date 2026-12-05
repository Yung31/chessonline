const test = require("node:test");
const assert = require("node:assert/strict");
const { Chess } = require("chess.js");
const { chooseBotMove } = require("../bot");

test("bot takes a free queen instead of choosing a random move", () => {
  const chess = new Chess("4k3/8/8/4q3/3Q4/8/8/4K3 b - - 0 1");
  const position = chess.fen();

  const move = chooseBotMove(chess);

  assert.equal(move.from, "e5");
  assert.equal(move.to, "d4");
  assert.equal(chess.fen(), position);
});
