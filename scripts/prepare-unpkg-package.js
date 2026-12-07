const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const output = path.join(root, "unpkg-package");
const rootPackage = require(path.join(root, "package.json"));
const frontendFiles = ["index.html", "styles.css", "app.js", "config.js", "guest-progress.mjs", "static-bot.mjs", "qrcode.js"];

fs.mkdirSync(output, { recursive: true });
for (const file of frontendFiles) {
  fs.copyFileSync(path.join(root, file), path.join(output, file));
}
fs.cpSync(path.join(root, "ranks"), path.join(output, "ranks"), { recursive: true });

const packageMetadata = {
  name: "chessonline-static-client",
  version: rootPackage.version,
  description: "ChessOnline browser frontend",
  files: [...frontendFiles, "ranks"]
};
fs.writeFileSync(
  path.join(output, "package.json"),
  `${JSON.stringify(packageMetadata, null, 2)}\n`
);

console.log(`Prepared frontend-only npm package in ${path.relative(root, output)}.`);
