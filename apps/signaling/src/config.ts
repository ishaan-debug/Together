// Runtime configuration, read once from environment variables at startup.

const isProduction = process.env.NODE_ENV === "production";

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT "${raw}": expected an integer between 1 and 65535`);
  }
  return port;
}

/** "*" allows any origin; otherwise a comma-separated list of allowed origins. */
function parseOrigins(raw: string | undefined): string | string[] {
  if (raw === undefined || raw.trim() === "" || raw.trim() === "*") return "*";
  return parseList(raw);
}

function parseList(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** A list setting; an empty value turns it off, and an unset one uses the fallback. */
function listSetting(name: string, fallback: string[]): string[] {
  const raw = process.env[name];
  return raw === undefined ? fallback : parseList(raw);
}

function parseUrls(name: string, scheme: RegExp, fallback: string[]): string[] {
  const urls = listSetting(name, fallback);
  for (const url of urls) {
    if (!scheme.test(url)) throw new Error(`Invalid ${name} entry "${url}": expected ${scheme.source}…`);
  }
  return urls;
}

function parseSeconds(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < min)
    throw new Error(`Invalid ${name} "${raw}": expected whole seconds, at least ${min}`);
  return seconds;
}

function parsePolicy(raw: string | undefined): "all" | "relay" {
  if (raw === undefined || raw === "" || raw === "all") return "all";
  if (raw === "relay") return "relay";
  throw new Error(`Invalid ICE_TRANSPORT_POLICY "${raw}": expected "all" or "relay"`);
}

// In development, use the coturn from compose.yaml with its default secret. Production must set both.
const DEV_TURN_URLS = ["turn:127.0.0.1:3478?transport=udp", "turn:127.0.0.1:3478?transport=tcp"];
const DEV_TURN_SECRET = "together-dev-turn-secret";

const turnUrls = parseUrls("TURN_URLS", /^turns?:/, isProduction ? [] : DEV_TURN_URLS);
const turnSecret = process.env.TURN_SECRET || (isProduction ? "" : DEV_TURN_SECRET);
if (turnUrls.length > 0 && !turnSecret) {
  throw new Error("TURN_URLS is set but TURN_SECRET is not: the server needs it to issue TURN credentials");
}

// In development, use the PostgreSQL from compose.yaml with its default login. Production must set it.
const DEV_DATABASE_URL = "postgres://together:together-dev@localhost:5433/together";

function parseDatabaseUrl(raw: string | undefined): string {
  if (!raw) {
    if (isProduction) throw new Error("DATABASE_URL is not set: the server needs a PostgreSQL database");
    return DEV_DATABASE_URL;
  }
  if (!/^postgres(ql)?:\/\//.test(raw)) throw new Error("Invalid DATABASE_URL: expected postgres://…");
  return raw;
}

export const config = {
  port: parsePort(process.env.PORT, 5000),
  databaseUrl: parseDatabaseUrl(process.env.DATABASE_URL),
  corsOrigin: parseOrigins(process.env.CORS_ORIGIN),
  /**
   * How long someone whose connection dropped keeps their place in a room. If they reconnect in
   * time, the other person is never told they left; otherwise they are told "lost their connection".
   */
  reconnectGraceMs: parseSeconds("RECONNECT_GRACE_SECONDS", 15, 1) * 1000,
  ice: {
    stunUrls: parseUrls("STUN_URLS", /^stuns?:/, ["stun:stun.l.google.com:19302"]),
    turnUrls,
    turnSecret,
    /** How long issued TURN credentials stay valid. They are checked again while a call is relayed. */
    turnCredentialTtlSeconds: parseSeconds("TURN_CREDENTIAL_TTL", 12 * 60 * 60, 60),
    transportPolicy: parsePolicy(process.env.ICE_TRANSPORT_POLICY),
  },
} as const;
