const MAX_RANK = 50;

function experienceForRank(rank) {
  const completedRanks = Math.max(0, Math.min(MAX_RANK - 1, Math.floor(rank) - 1));
  return completedRanks * 100 + 25 * completedRanks * (completedRanks - 1);
}

function rankForExperience(experience) {
  const totalExperience = Math.max(0, Math.floor(experience));
  let level = 1;
  while (level < MAX_RANK && totalExperience >= experienceForRank(level + 1)) level += 1;

  const floor = experienceForRank(level);
  const maxed = level === MAX_RANK;
  const nextFloor = maxed ? floor : experienceForRank(level + 1);
  const currentXp = totalExperience - floor;
  const xpToNext = nextFloor - floor;
  return {
    level,
    name: `Rank ${level}`,
    image: `/ranks/MCC_-_Rank_${level}.${level === 36 ? "png" : "webp"}`,
    currentXp,
    xpToNext,
    totalXp: totalExperience,
    progress: maxed ? 100 : Math.floor((currentXp / xpToNext) * 100),
    maxed
  };
}

function experienceForResult(outcome, rank, opponentRank, currentWinStreak) {
  const resultXp = { win: 20, draw: 10, loss: 5 }[outcome];
  if (resultXp === undefined) throw new Error(`Unknown game outcome: ${outcome}`);

  const nextWinStreak = outcome === "win" ? currentWinStreak + 1 : 0;
  const upsetBonus = outcome === "win"
    ? Math.min(12, Math.max(0, opponentRank - rank) * 2)
    : 0;
  const streakBonus = outcome === "win" ? Math.min(12, Math.floor(nextWinStreak / 3) * 3) : 0;

  return {
    experience: 10 + resultXp + upsetBonus + streakBonus,
    winStreak: nextWinStreak,
    bonuses: { upset: upsetBonus, streak: streakBonus }
  };
}

module.exports = { MAX_RANK, experienceForRank, rankForExperience, experienceForResult };
