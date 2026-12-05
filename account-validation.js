const { Profanity } = require("@2toad/profanity");

const PROFANITY_LANGUAGES = ["ar", "zh", "en", "fr", "de", "hi", "it", "ja", "ko", "pt", "ru", "es"];
const usernameProfanity = new Profanity({ languages: PROFANITY_LANGUAGES, unicodeWordBoundaries: true });
const extraBlockedTerms = (process.env.BLOCKED_USERNAME_TERMS || "")
  .split(",")
  .map((term) => term.trim())
  .filter(Boolean);
if (extraBlockedTerms.length) usernameProfanity.addWords(extraBlockedTerms);

function normalizeUsername(username) {
  return username.normalize("NFKC").toLowerCase();
}

function validUsername(username) {
  if (typeof username !== "string") return false;
  const normalized = username.normalize("NFKC");
  const length = Array.from(normalized).length;
  return length >= 3 && length <= 18 && /^[\p{L}\p{N}_]+$/u.test(normalized);
}

function isOffensiveUsername(username) {
  const normalized = normalizeUsername(username)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[013457]/g, (digit) => ({ 0: "o", 1: "i", 3: "e", 4: "a", 5: "s", 7: "t" })[digit]);
  const separated = normalized.replace(/[_\d]+/g, " ");
  const compact = normalized.replace(/[_\d]+/g, "");
  return usernameProfanity.exists(separated) || usernameProfanity.exists(compact);
}

function normalizeEmail(email) {
  return email.trim().toLowerCase();
}

function validEmail(email) {
  return typeof email === "string" &&
    email.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

module.exports = { isOffensiveUsername, normalizeEmail, normalizeUsername, validEmail, validUsername };
