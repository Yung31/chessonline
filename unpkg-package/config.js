const localHosts = ["localhost", "127.0.0.1"];
const isLocal = localHosts.includes(window.location.hostname) || window.location.port === "3000";
window.CHESS_API_URL = isLocal
  ? window.location.origin
  : "https://chessonline-1-oofm.onrender.com";
