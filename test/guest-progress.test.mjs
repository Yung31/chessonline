import test from "node:test";
import assert from "node:assert/strict";
import { experienceForRank, rankForExperience, experienceForResult } from "../guest-progress.mjs";

test("guest experience maps to the existing rank thresholds", () => {
  assert.equal(rankForExperience(99).level, 1);
  assert.equal(rankForExperience(100).level, 2);
  assert.equal(rankForExperience(experienceForRank(50)).level, 50);
  assert.equal(rankForExperience(Number.MAX_SAFE_INTEGER).level, 50);
});

test("guest results preserve the existing EXP and streak bonuses", () => {
  assert.deepEqual(experienceForResult("win", 1, 4, 2), {
    experience: 39,
    winStreak: 3,
    bonuses: { upset: 6, streak: 3 }
  });
  assert.equal(experienceForResult("draw", 1, 1, 4).experience, 20);
  assert.equal(experienceForResult("loss", 1, 1, 4).winStreak, 0);
  assert.throws(() => experienceForResult("unknown", 1, 1, 0), /Unknown game outcome/);
});
