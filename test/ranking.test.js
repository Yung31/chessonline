const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { MAX_RANK, experienceForRank, rankForExperience, experienceForResult } = require("../ranking");

test("rank levels advance at cumulative XP thresholds and stop at rank 50", () => {
  assert.deepEqual(rankForExperience(experienceForRank(1)), {
    level: 1, name: "Rank 1", image: "/ranks/MCC_-_Rank_1.webp", currentXp: 0,
    xpToNext: 100, totalXp: 0, progress: 0, maxed: false
  });
  assert.equal(rankForExperience(experienceForRank(12) - 1).level, 11);
  assert.equal(rankForExperience(experienceForRank(12)).level, 12);
  const maxRank = rankForExperience(experienceForRank(MAX_RANK) + 500);
  assert.equal(maxRank.level, MAX_RANK);
  assert.equal(maxRank.image, "/ranks/MCC_-_Rank_50.webp");
  assert.equal(maxRank.maxed, true);
});

test("every progression rank has a rank badge asset", () => {
  for (let level = 1; level <= MAX_RANK; level += 1) {
    const rank = rankForExperience(experienceForRank(level));
    const asset = path.join(__dirname, "..", rank.image.replace(/^\//, ""));
    assert.equal(fs.existsSync(asset), true, `Missing badge for ${rank.name}`);
  }
});

test("wins grant upset and streak XP while draws and losses keep XP progression", () => {
  assert.deepEqual(experienceForResult("win", 12, 13, 2), {
    experience: 35, winStreak: 3, bonuses: { upset: 2, streak: 3 }
  });
  assert.deepEqual(experienceForResult("draw", 12, 20, 7), {
    experience: 20, winStreak: 0, bonuses: { upset: 0, streak: 0 }
  });
  assert.equal(experienceForResult("loss", 12, 8, 4).experience, 15);
});
