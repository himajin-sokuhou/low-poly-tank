// 共通ユーティリティ（暗号・検証・レスポンス）

export const ID_RE = /^[A-Za-z0-9_-]{3,24}$/;
export const PBKDF2_ITERATIONS = 100000;

export function b64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function unb64(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function b64url(bytes) {
  return b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomBytes(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return a;
}

export async function sha256B64(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return b64(new Uint8Array(digest));
}

export async function hashPassword(password, saltBytes, iterations = PBKDF2_ITERATIONS) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations },
    key,
    256,
  );
  return b64(new Uint8Array(bits));
}

export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// 回復用コード: 紛らわしい文字を除く16文字（4文字×4ブロック表示用にハイフンなしで返す）
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function makeRecoveryCode() {
  const bytes = randomBytes(16);
  let out = "";
  for (const b of bytes) out += CODE_CHARS[b % CODE_CHARS.length];
  return out;
}

// 部屋コード: 6文字
// 特典コード: TANK-XXXX-XXXX-XXXX（紛らわしい文字を除く12文字）
export function makeRedeemCode() {
  const bytes = randomBytes(12);
  let body = "";
  for (const b of bytes) body += CODE_CHARS[b % CODE_CHARS.length];
  return `TANK-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`;
}

// 入力コードの正規化（ハイフン・空白除去、大文字化）。形式が違えば null
export function normalizeRedeemCode(input) {
  if (typeof input !== "string") return null;
  const compact = input.replace(/[\s-]/g, "").toUpperCase();
  if (!/^TANK[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{12}$/.test(compact)) return null;
  return compact;
}

export function makeRoomCode() {
  const bytes = randomBytes(6);
  let out = "";
  for (const b of bytes) out += CODE_CHARS[b % CODE_CHARS.length];
  return out;
}

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

export function errorJson(code, message, status) {
  return json({ ok: false, error: code, message }, status);
}

// JSONボディをサイズ上限付きで読む。失敗時は null
export async function readJson(request, maxBytes = 16384) {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > maxBytes) return null;
  const text = await request.text();
  if (text.length > maxBytes) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const headers = { Vary: "Origin" };
  // 許可オリジン本体に加え、そのサブドメイン（例: muse.ai 配下のSpace）も許可する
  const originAllowed = allowed.some((entry) => {
    if (entry === origin) return true;
    try {
      const o = new URL(origin);
      const a = new URL(entry);
      return o.protocol === "https:" && o.hostname.endsWith("." + a.hostname);
    } catch {
      return false;
    }
  });
  if (originAllowed) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "GET,POST,PUT,DELETE,OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Authorization,Content-Type";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return headers;
}

export function withCors(response, request, env) {
  // WebSocketアップグレード(101)は再構築すると webSocket が失われて例外になるため素通しする
  if (response.status === 101) return response;
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders(request, env))) headers.set(k, v);
  return new Response(response.body, { status: response.status, headers });
}

// 重量帯: 10t刻み9帯（0=10t未満 … 8=80t以上）
export function weightBand(weightT) {
  if (typeof weightT !== "number" || !Number.isFinite(weightT) || weightT < 0) return -1;
  return Math.min(8, Math.floor(weightT / 10));
}

export function isValidBand(band) {
  return Number.isInteger(band) && band >= 0 && band <= 8;
}

// 数値の範囲検証つき取り出し
export function num(v, min, max) {
  return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : null;
}
