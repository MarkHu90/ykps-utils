import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

const usage =
  "Usage: npm run license:issue -- --scopes 20:36[,21:36] [--id school-20] [--config config/mass-assignment.json]";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(usage);
  process.exit(0);
}

const scopes = (argument("--scopes") ?? "")
  .split(",")
  .map((scope) => scope.trim())
  .filter(Boolean);

if (scopes.length === 0 || scopes.some((scope) => !/^[1-9]\d*:[1-9]\d*$/.test(scope))) {
  console.error(usage);
  process.exit(1);
}

const schools = [...new Set(scopes.map((scope) => scope.split(":")[0]))];
const entry = {
  id: argument("--id") ?? `school-${schools.join("-")}`,
  key: randomBytes(32).toString("base64url"),
  scopes,
};

if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(entry.id)) {
  console.error("License id must be 1-100 characters of letters, digits, '.', '_' or '-'.");
  process.exit(1);
}

const configPath = argument("--config");
if (configPath !== undefined) {
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    console.error("Config file must contain a JSON object.");
    process.exit(1);
  }
  const licenses = Array.isArray(config.licenses) ? config.licenses : [];
  if (licenses.some((license) => license?.id === entry.id || license?.key === entry.key)) {
    console.error(`License id "${entry.id}" or generated key already exists in ${configPath}.`);
    process.exit(1);
  }
  config.licenses = [...licenses, entry];
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  console.log(`Added license "${entry.id}" to ${configPath}:`);
}

console.log(JSON.stringify(entry, null, 2));
console.log("\nEnter this key in the Mass Assignment Manager page (stored per browser).");
