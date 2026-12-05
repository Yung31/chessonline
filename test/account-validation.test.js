const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isOffensiveUsername,
  normalizeEmail,
  normalizeUsername,
  validEmail,
  validUsername
} = require("../account-validation");

test("usernames normalize compatibility characters before case-insensitive lookup", () => {
  assert.equal(normalizeUsername("Ａlice"), "alice");
  assert.equal(validUsername("玩家_42"), true);
  assert.equal(validUsername("two words"), false);
});

test("username moderation checks multilingual dictionaries and common leetspeak", () => {
  assert.equal(isOffensiveUsername("mierda"), true);
  assert.equal(isOffensiveUsername("f_u_c_k"), true);
  assert.equal(isOffensiveUsername("chess_knight"), false);
});

test("recovery email validation normalizes case and rejects malformed addresses", () => {
  assert.equal(normalizeEmail("  User@Example.com "), "user@example.com");
  assert.equal(validEmail("user@example.com"), true);
  assert.equal(validEmail("bad-address"), false);
});
