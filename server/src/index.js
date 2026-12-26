// ローポリ戦車 API Worker
// ルート一覧と仕様は API.md を参照。
//
// ゲストモード: 登録なしで遊べる。POST /api/guest で一時トークンを発行し、
// オンライン対戦（部屋・ランダムマッチング）に参加できる。
// クラウド保存・戦績記録・有料特典はアカウント必須（ゲストは403）。
// オフライン全モードはクライアント単体で完結し、保存は端末内（localStorage）。

import {
  ID_RE,
  PBKDF2_ITERATIONS,
  b64,
  unb64,
  b64url,
  randomBytes,
  sha256B64,
  hashPassword,
  timingSafeEqual,
  makeRecoveryCode,
  makeRoomCode,
  makeRedeemCode,
  normalizeRedeemCode,
  json,
  errorJson,
  readJson,
  withCors,
  corsHeaders,
  isValidBand,
  weightBand,
} from "./util.js";

export { Room } from "./room.js";
export { Lobby } from "./lobby.js";

const GUEST_DAYS = 7;
const SAVE_MAX_BYTES = 512 * 1024;
// 無料/有料の保存枠（サーバー側でも検証する）
const LIMITS = {
  free: { tanks: 3, hulls: 0, turrets: 0 },
  premium: { tanks: 20, hulls: 20, turrets: 20 },
};
// 特典タイプ slots_bonus5: 戦車保存枠 +5（無料3→8）。有料20枠は将来の決済連携で付与
const SLOTS_BONUS5 = 5;

function limitsFor(ent) {
  if (ent.premium) return { ...LIMITS.premium };
  return { tanks: LIMITS.free.tanks + (ent.slotsBonus5 ? SLOTS_BONUS5 : 0), hulls: 0, turrets: 0 };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }
    try {
      const res = await route(request, env);
      return withCors(res, request, env);
    } catch (e) {
      console.error(e);
      return withCors(errorJson("internal", "サーバーエラーが発生しました", 500), request, env);
    }
  },
};

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/health") return json({ ok: true, service: "tank-api" });

  // ---- アカウント ----
  if (path === "/api/register" && method === "POST") return register(request, env);
  if (path === "/api/login" && method === "POST") return login(request, env);
  if (path === "/api/guest" && method === "POST") return guest(request, env);
  if (path === "/api/reset-password" && method === "POST") return resetPassword(request, env);

  // ---- 管理（特典付与・コード発行）。決済連携までは手動付与用 ----
  if (path === "/api/admin/entitlement" && method === "POST") {
    if (!requireAdmin(request, env)) return errorJson("forbidden", "管理権限が必要です", 403);
    const body = await readJson(request);
    if (!body || !ID_RE.test(body.userId || "")) return errorJson("bad_request", "userIdが不正です", 400);
    const current = await getEntitlements(env, body.userId);
    const premium = body.premium === undefined ? current.premium : !!body.premium;
    const slotsBonus5 = body.slotsBonus5 === undefined ? current.slotsBonus5 : !!body.slotsBonus5;
    await env.DB.prepare(
      "INSERT INTO entitlements (user_id, premium, slots_bonus5, source, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET premium = excluded.premium, slots_bonus5 = excluded.slots_bonus5, source = excluded.source, updated_at = excluded.updated_at",
    )
      .bind(body.userId, premium ? 1 : 0, slotsBonus5 ? 1 : 0, String(body.source || "manual").slice(0, 32), Date.now())
      .run();
    return json({ ok: true, premium, slotsBonus5 });
  }
  if (path === "/api/admin/codes" && method === "POST") {
    if (!requireAdmin(request, env)) return errorJson("forbidden", "管理権限が必要です", 403);
    return issueCodes(request, env);
  }
  if (path === "/api/admin/codes" && method === "GET") {
    if (!requireAdmin(request, env)) return errorJson("forbidden", "管理権限が必要です", 403);
    return listCodes(request, env, url);
  }


  if (path === "/api/official-parts" && method === "GET") {
    return officialParts(env);
  }

  const auth = await authenticate(request, env);
  if (!auth) return errorJson("unauthorized", "ログインが必要です", 401);

  if (path === "/api/logout" && method === "POST") {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(auth.tokenHash).run();
    return json({ ok: true });
  }
  if (path === "/api/parts" && method === "POST") {
    if (auth.guest) return guestDenied();
    return postPart(request, env, auth);
  }
  if (path === "/api/parts" && method === "GET") {
    if (auth.guest) return guestDenied();
    return listOwnParts(env, auth);
  }
  const partDel = path.match(/^\/api\/parts\/(\d+)$/);
  if (partDel && method === "DELETE") {
    if (auth.guest) return guestDenied();
    return deletePart(env, auth, Number(partDel[1]));
  }
  if (path === "/api/me" && method === "GET") {
    const ent = auth.guest ? { premium: false, slotsBonus5: false } : await getEntitlements(env, auth.userId);
    return json({
      ok: true,
      userId: auth.userId,
      guest: auth.guest,
      premium: ent.premium,
      slotsBonus5: ent.slotsBonus5,
      limits: limitsFor(ent),
    });
  }

  // ---- クラウド保存・特典・戦績（アカウント必須） ----
  if (path === "/api/cloud" && method === "GET") {
    if (auth.guest) return guestDenied();
    const row = await env.DB.prepare("SELECT data, version, updated_at FROM saves WHERE user_id = ?")
      .bind(auth.userId)
      .first();
    if (!row) return json({ ok: true, data: null, version: 0, updatedAt: 0 });
    return json({ ok: true, data: JSON.parse(row.data), version: row.version, updatedAt: row.updated_at });
  }
  if (path === "/api/cloud" && method === "PUT") {
    if (auth.guest) return guestDenied();
    return putCloud(request, env, auth);
  }
  if (path === "/api/entitlement" && method === "GET") {
    if (auth.guest) return json({ ok: true, premium: false, slotsBonus5: false, guest: true, limits: limitsFor({ premium: false, slotsBonus5: false }) });
    const ent = await getEntitlements(env, auth.userId);
    return json({ ok: true, premium: ent.premium, slotsBonus5: ent.slotsBonus5, guest: false, limits: limitsFor(ent) });
  }
  if (path === "/api/redeem" && method === "POST") {
    if (auth.guest) return guestDenied();
    return redeem(request, env, auth);
  }
  if (path === "/api/records" && method === "GET") {
    if (auth.guest) return guestDenied();
    const rows = await env.DB.prepare(
      "SELECT mode, band, result, detail, created_at FROM match_results WHERE user_id = ? ORDER BY created_at DESC LIMIT 100",
    )
      .bind(auth.userId)
      .all();
    return json({ ok: true, records: rows.results });
  }

  // ---- オンラインランキング ----
  if (path === "/api/rankings" && method === "GET") {
    const period = url.searchParams.get("period") === "week" ? "week" : "all";
    const mode = ["team", "duel"].includes(url.searchParams.get("mode")) ? url.searchParams.get("mode") : "all";
    const since = period === "week" ? Date.now() - 7 * 24 * 60 * 60 * 1000 : 0;
    const modeSql = mode === "all" ? "" : " AND mode = ?";
    const binds = mode === "all" ? [since] : [since, mode];
    const rows = await env.DB.prepare(
      `SELECT user_id, COUNT(*) AS matches, SUM(CASE WHEN result = 'win' THEN 1 ELSE 0 END) AS wins
       FROM match_results WHERE created_at >= ?${modeSql}
       GROUP BY user_id ORDER BY wins DESC, matches DESC LIMIT 100`,
    )
      .bind(...binds)
      .all();
    const list = rows.results.map((r, i) => ({
      rank: i + 1,
      userId: r.user_id,
      matches: r.matches,
      wins: r.wins,
      winRate: r.matches > 0 ? Math.round((r.wins / r.matches) * 1000) / 10 : 0,
    }));
    let me = null;
    if (!auth.guest) {
      const mine = await env.DB.prepare(
        `SELECT COUNT(*) AS matches, SUM(CASE WHEN result = 'win' THEN 1 ELSE 0 END) AS wins
         FROM match_results WHERE user_id = ? AND created_at >= ?${modeSql}`,
      )
        .bind(auth.userId, ...binds)
        .first();
      const wins = mine?.wins || 0;
      const matches = mine?.matches || 0;
      let rank = null;
      if (matches > 0) {
        const above = await env.DB.prepare(
          `SELECT COUNT(*) AS c FROM (
             SELECT user_id, SUM(CASE WHEN result = 'win' THEN 1 ELSE 0 END) AS w, COUNT(*) AS m
             FROM match_results WHERE created_at >= ?${modeSql} GROUP BY user_id
           ) WHERE w > ? OR (w = ? AND m > ?)`,
        )
          .bind(...binds, wins, wins, matches)
          .first();
        rank = (above?.c || 0) + 1;
      }
      me = { userId: auth.userId, matches, wins, winRate: matches > 0 ? Math.round((wins / matches) * 1000) / 10 : 0, rank };
    }
    return json({ ok: true, period, mode, rankings: list, me });
  }

  // ---- 部屋（コード式） ----
  if (path === "/api/rooms" && method === "POST") return createRoom(request, env, auth);
  if (path === "/api/rooms" && method === "GET") {
    const lobby = env.LOBBY.get(env.LOBBY.idFromName("lobby"));
    return lobby.fetch(`https://lobby/rooms?${url.searchParams.toString()}`);
  }
  const roomMatch = path.match(/^\/api\/rooms\/([A-Za-z0-9]{6})(\/ws)?$/);
  if (roomMatch) {
    const code = roomMatch[1].toUpperCase();
    const stub = env.ROOM.get(env.ROOM.idFromName(code));
    if (roomMatch[2] === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return errorJson("bad_request", "WebSocket接続が必要です", 400);
      }
      const name = auth.guest ? auth.userId : auth.userId;
      return stub.fetch(new Request(`https://room/ws?userId=${encodeURIComponent(auth.userId)}&name=${encodeURIComponent(name)}`, request));
    }
    return stub.fetch("https://room/info");
  }

  // ---- ランダムマッチング ----
  if (path === "/api/match/ws") {
    if (request.headers.get("Upgrade") !== "websocket") {
      return errorJson("bad_request", "WebSocket接続が必要です", 400);
    }
    const lobby = env.LOBBY.get(env.LOBBY.idFromName("lobby"));
    return lobby.fetch(
      new Request(`https://lobby/match-ws?userId=${encodeURIComponent(auth.userId)}&name=${encodeURIComponent(auth.userId)}`, request),
    );
  }

  return errorJson("not_found", "見つかりません", 404);
}

function guestDenied() {
  return errorJson("guest_not_allowed", "この機能はアカウント登録が必要です", 403);
}

async function getEntitlements(env, userId) {
  const row = await env.DB.prepare("SELECT premium, slots_bonus5 FROM entitlements WHERE user_id = ?").bind(userId).first();
  return { premium: !!row?.premium, slotsBonus5: !!row?.slots_bonus5 };
}

async function isPremium(env, userId) {
  return (await getEntitlements(env, userId)).premium;
}

function requireAdmin(request, env) {
  return !!env.ADMIN_SECRET && request.headers.get("X-Admin-Secret") === env.ADMIN_SECRET;
}

// ---- 特典コード（BOOTH販売用、1回限り） ----

async function redeem(request, env, auth) {
  const body = await readJson(request);
  const compact = normalizeRedeemCode(body?.code);
  if (!compact) return errorJson("invalid_code", "コードの形式が違います", 400);
  if (!(await rateLimit(env, `redeem:${auth.userId}:${await ipKey(request)}`, 10, 60 * 60 * 1000))) {
    return errorJson("rate_limited", "試行回数が多すぎます。時間をおいて試してください", 429);
  }
  const codeHash = await sha256B64(compact);
  const row = await env.DB.prepare("SELECT id, type, used_by, shared FROM redeem_codes WHERE code_hash = ?").bind(codeHash).first();
  if (!row) return errorJson("invalid_code", "コードが見つかりません", 400);
  const ent = await getEntitlements(env, auth.userId);
  if (row.type === "slots_bonus5" && ent.slotsBonus5) {
    return errorJson("already_owned", "保存枠+5特典は既に有効です", 409);
  }
  const now = Date.now();
  const grant = env.DB.prepare(
    "INSERT INTO entitlements (user_id, premium, slots_bonus5, source, updated_at) VALUES (?, 0, 1, 'booth-code', ?) ON CONFLICT(user_id) DO UPDATE SET slots_bonus5 = 1, updated_at = excluded.updated_at",
  ).bind(auth.userId, now);
  if (row.shared) {
    // 共通コード: 複数アカウント可、1アカウント1回まで（引き換え記録で判定）
    const done = await env.DB.prepare("SELECT 1 FROM code_redemptions WHERE code_id = ? AND user_id = ?").bind(row.id, auth.userId).first();
    if (done) return errorJson("already_owned", "このコードは引き換え済みです", 409);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO code_redemptions (code_id, user_id, redeemed_at) VALUES (?, ?, ?)").bind(row.id, auth.userId, now),
      grant,
    ]);
  } else {
    if (row.used_by) return errorJson("code_used", "このコードは使用済みです", 409);
    // コード使用済み化と特典付与を同一バッチで（先着1名のみ成立）
    const results = await env.DB.batch([
      env.DB.prepare("UPDATE redeem_codes SET used_by = ?, used_at = ? WHERE id = ? AND used_by IS NULL").bind(auth.userId, now, row.id),
      grant,
    ]);
    if (!results[0].meta.changes) return errorJson("code_used", "このコードは使用済みです", 409);
  }
  const after = await getEntitlements(env, auth.userId);
  return json({ ok: true, type: row.type, slotsBonus5: after.slotsBonus5, premium: after.premium, limits: limitsFor(after) });
}

async function issueCodes(request, env) {
  const body = await readJson(request);
  const count = Number.isInteger(body?.count) ? body.count : 0;
  if (count < 1 || count > 200) return errorJson("bad_request", "countは1〜200です", 400);
  const type = body?.type === "slots_bonus5" ? "slots_bonus5" : null;
  if (!type) return errorJson("bad_request", "typeが不正です", 400);
  const batch = String(body?.batch || "").slice(0, 64) || null;
  const shared = body?.shared ? 1 : 0;
  const now = Date.now();
  const codes = [];
  const stmts = [];
  for (let i = 0; i < (shared ? 1 : count); i++) {
    const code = makeRedeemCode();
    codes.push(code);
    stmts.push(
      env.DB.prepare("INSERT INTO redeem_codes (code_hash, code_hint, type, batch, shared, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(await sha256B64(normalizeRedeemCode(code)), code.slice(-4), type, batch, shared, now),
    );
  }
  await env.DB.batch(stmts);
  // 平文コードはこの応答でのみ返す（DBにはハッシュのみ保存）
  return json({ ok: true, type, batch, shared: !!shared, count: codes.length, codes }, 201);
}

async function listCodes(request, env, url) {
  const batch = url.searchParams.get("batch");
  const unusedOnly = url.searchParams.get("unused") === "1";
  let sql = "SELECT c.id, c.code_hint, c.type, c.batch, c.shared, c.created_at, c.used_by, c.used_at, (SELECT COUNT(*) FROM code_redemptions r WHERE r.code_id = c.id) AS redemptions FROM redeem_codes c";
  const conds = [];
  const binds = [];
  if (batch) { conds.push("c.batch = ?"); binds.push(batch); }
  if (unusedOnly) conds.push("c.used_by IS NULL AND c.shared = 0");
  if (conds.length) sql += " WHERE " + conds.join(" AND ");
  sql += " ORDER BY c.id ASC LIMIT 1000";
  const rows = await env.DB.prepare(sql).bind(...binds).all();
  const total = rows.results.length;
  const used = rows.results.filter((r) => r.used_by).length;
  return json({ ok: true, total, used, unused: total - used, codes: rows.results });
}

// ---- 認証 ----


// ---- プリセット部品（プリセット作成ツール → ゲーム初心者モード） ----
const PART_KINDS = ["full", "hull", "turret"];
const PART_PRESET_MAX_BYTES = 256 * 1024;
const PARTS_PER_ACCOUNT_MAX = 200;

async function postPart(request, env, auth) {
  if (!(await rateLimit(env, `parts:${auth.userId}`, 30, 60 * 60 * 1000))) {
    return errorJson("rate_limited", "登録が多すぎます。しばらく待ってください", 429);
  }
  const body = await readJson(request, 320000);
  if (!body) return errorJson("bad_json", "JSONが不正です", 400);
  const kind = body.kind;
  if (!PART_KINDS.includes(kind)) return errorJson("bad_kind", "kind は full / hull / turret のいずれかです", 400);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 64) return errorJson("bad_name", "名前は1〜64文字で入力してください", 400);
  const preset = body.preset;
  if (!preset || typeof preset !== "object" || Array.isArray(preset) || preset.format !== "tank-preset-v1") {
    return errorJson("bad_preset", "preset は tank-preset-v1 形式のJSONオブジェクトが必要です", 400);
  }
  const presetJson = JSON.stringify(preset);
  if (presetJson.length > PART_PRESET_MAX_BYTES) return errorJson("preset_too_large", "preset が大きすぎます（上限256KB）", 400);

  const existing = await env.DB.prepare("SELECT id FROM parts WHERE account_id = ? AND kind = ? AND name = ?")
    .bind(auth.userId, kind, name)
    .first();
  if (!existing) {
    const cnt = await env.DB.prepare("SELECT COUNT(*) AS c FROM parts WHERE account_id = ?").bind(auth.userId).first();
    if (cnt.c >= PARTS_PER_ACCOUNT_MAX) return errorJson("parts_limit", "部品の登録上限に達しています", 400);
  }
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO parts (account_id, kind, name, preset_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, kind, name) DO UPDATE SET preset_json = excluded.preset_json, updated_at = excluded.updated_at`,
  )
    .bind(auth.userId, kind, name, presetJson, now, now)
    .run();
  const row = await env.DB.prepare("SELECT id, updated_at FROM parts WHERE account_id = ? AND kind = ? AND name = ?")
    .bind(auth.userId, kind, name)
    .first();
  return json({ ok: true, id: row.id, kind, name, updated: !!existing, updated_at: row.updated_at });
}

async function listOwnParts(env, auth) {
  const { results } = await env.DB.prepare(
    "SELECT id, kind, name, preset_json, updated_at FROM parts WHERE account_id = ? ORDER BY kind, name",
  )
    .bind(auth.userId)
    .all();
  return json({
    ok: true,
    parts: results.map((r) => ({ id: r.id, kind: r.kind, name: r.name, preset: safeParse(r.preset_json), updated_at: r.updated_at })),
  });
}

async function deletePart(env, auth, id) {
  const r = await env.DB.prepare("DELETE FROM parts WHERE id = ? AND account_id = ?").bind(id, auth.userId).run();
  if (!r.meta.changes) return errorJson("not_found", "部品が見つかりません", 404);
  return json({ ok: true });
}

async function officialParts(env) {
  const owner = env.OWNER_ACCOUNT_ID;
  if (!owner) return json({ ok: true, parts: [] });
  const { results } = await env.DB.prepare(
    "SELECT kind, name, preset_json, updated_at FROM parts WHERE account_id = ? ORDER BY kind, name",
  )
    .bind(owner)
    .all();
  return json({
    ok: true,
    parts: results.map((r) => ({ kind: r.kind, name: r.name, preset: safeParse(r.preset_json), updated_at: r.updated_at })),
  });
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function authenticate(request, env) {
  // WebSocketはヘッダを付けられない環境があるため ?token= も許可する
  const url = new URL(request.url);
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : url.searchParams.get("token") || "";
  if (!token) return null;
  const tokenHash = await sha256B64(token);
  const session = await env.DB.prepare("SELECT user_id, expires_at FROM sessions WHERE token_hash = ?")
    .bind(tokenHash)
    .first();
  if (!session || session.expires_at < Date.now()) return null;
  const userId = session.user_id;
  if (userId.startsWith("guest-")) {
    const g = await env.DB.prepare("SELECT id FROM guests WHERE id = ? AND expires_at > ?")
      .bind(userId, Date.now())
      .first();
    if (!g) return null;
    return { userId, guest: true, tokenHash };
  }
  return { userId, guest: false, tokenHash };
}

async function issueSession(env, userId, days) {
  const token = b64url(randomBytes(32));
  const tokenHash = await sha256B64(token);
  const expiresAt = Date.now() + days * 24 * 60 * 60 * 1000;
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(tokenHash, userId, expiresAt)
    .run();
  return { token, expiresAt };
}

async function ipKey(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  return (await sha256B64(ip)).slice(0, 24);
}

// レート制限: windowMs の間に limit 回まで。超えたら false
async function rateLimit(env, key, limit, windowMs) {
  const now = Date.now();
  const row = await env.DB.prepare("SELECT count, window_start FROM rate_limits WHERE key = ?").bind(key).first();
  if (!row || now - row.window_start >= windowMs) {
    await env.DB.prepare(
      "INSERT INTO rate_limits (key, count, window_start) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = 1, window_start = excluded.window_start",
    )
      .bind(key, now)
      .run();
    return true;
  }
  if (row.count >= limit) return false;
  await env.DB.prepare("UPDATE rate_limits SET count = count + 1 WHERE key = ?").bind(key).run();
  return true;
}

async function register(request, env) {
  const body = await readJson(request);
  if (!body) return errorJson("bad_request", "入力が不正です", 400);
  const { id, password } = body;
  if (!ID_RE.test(id || "")) return errorJson("bad_id", "IDは英数字と _ - で3〜24文字です", 400);
  if (typeof password !== "string" || password.length < 8 || password.length > 128) {
    return errorJson("bad_password", "パスワードは8〜128文字です", 400);
  }
  if (!(await rateLimit(env, `register:${await ipKey(request)}`, 5, 60 * 60 * 1000))) {
    return errorJson("rate_limited", "登録が多すぎます。時間をおいて試してください", 429);
  }
  const exists = await env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(id).first();
  if (exists) return errorJson("id_taken", "そのIDは使われています", 409);

  const salt = randomBytes(16);
  const passHash = await hashPassword(password, salt);
  const recoveryCode = makeRecoveryCode();
  const recoveryHash = await sha256B64(recoveryCode);
  await env.DB.prepare(
    "INSERT INTO users (id, pass_hash, salt, iterations, recovery_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(id, passHash, b64(salt), PBKDF2_ITERATIONS, recoveryHash, Date.now())
    .run();
  await env.DB.prepare("INSERT INTO entitlements (user_id, premium, source, updated_at) VALUES (?, 0, NULL, ?)")
    .bind(id, Date.now())
    .run();
  const session = await issueSession(env, id, Number(env.SESSION_DAYS || 30));
  // 回復用コードはこの時だけ返す。クライアントは「忘れると復旧できない」と明示して控えさせる
  return json({ ok: true, userId: id, token: session.token, expiresAt: session.expiresAt, recoveryCode }, 201);
}

async function login(request, env) {
  const body = await readJson(request);
  if (!body) return errorJson("bad_request", "入力が不正です", 400);
  const { id, password } = body;
  if (!ID_RE.test(id || "") || typeof password !== "string") {
    return errorJson("bad_request", "入力が不正です", 400);
  }
  if (!(await rateLimit(env, `login:${id}:${await ipKey(request)}`, 10, 10 * 60 * 1000))) {
    return errorJson("rate_limited", "試行回数が多すぎます。10分ほど待ってください", 429);
  }
  const user = await env.DB.prepare("SELECT pass_hash, salt, iterations FROM users WHERE id = ?").bind(id).first();
  if (!user) return errorJson("bad_credentials", "IDかパスワードが違います", 401);
  const hash = await hashPassword(password, unb64(user.salt), user.iterations);
  if (!timingSafeEqual(hash, user.pass_hash)) {
    return errorJson("bad_credentials", "IDかパスワードが違います", 401);
  }
  const session = await issueSession(env, id, Number(env.SESSION_DAYS || 30));
  return json({ ok: true, userId: id, token: session.token, expiresAt: session.expiresAt });
}

async function guest(request, env) {
  if (!(await rateLimit(env, `guest:${await ipKey(request)}`, 20, 60 * 60 * 1000))) {
    return errorJson("rate_limited", "発行が多すぎます。時間をおいて試してください", 429);
  }
  const guestId = `guest-${b64url(randomBytes(6))}`;
  const expiresAt = Date.now() + GUEST_DAYS * 24 * 60 * 60 * 1000;
  await env.DB.prepare("INSERT INTO guests (id, created_at, expires_at) VALUES (?, ?, ?)")
    .bind(guestId, Date.now(), expiresAt)
    .run();
  const session = await issueSession(env, guestId, GUEST_DAYS);
  return json({ ok: true, userId: guestId, guest: true, token: session.token, expiresAt: session.expiresAt }, 201);
}

async function resetPassword(request, env) {
  const body = await readJson(request);
  if (!body) return errorJson("bad_request", "入力が不正です", 400);
  const { id, recoveryCode, newPassword } = body;
  if (!ID_RE.test(id || "") || typeof recoveryCode !== "string") {
    return errorJson("bad_request", "入力が不正です", 400);
  }
  if (typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 128) {
    return errorJson("bad_password", "パスワードは8〜128文字です", 400);
  }
  if (!(await rateLimit(env, `reset:${id}:${await ipKey(request)}`, 5, 60 * 60 * 1000))) {
    return errorJson("rate_limited", "試行回数が多すぎます。時間をおいて試してください", 429);
  }
  const user = await env.DB.prepare("SELECT recovery_hash FROM users WHERE id = ?").bind(id).first();
  if (!user?.recovery_hash) return errorJson("bad_recovery", "回復用コードが違います", 401);
  const hash = await sha256B64(recoveryCode.replace(/-/g, "").toUpperCase());
  if (!timingSafeEqual(hash, user.recovery_hash)) {
    return errorJson("bad_recovery", "回復用コードが違います", 401);
  }
  const salt = randomBytes(16);
  const passHash = await hashPassword(newPassword, salt);
  const newRecovery = makeRecoveryCode();
  await env.DB.prepare("UPDATE users SET pass_hash = ?, salt = ?, iterations = ?, recovery_hash = ? WHERE id = ?")
    .bind(passHash, b64(salt), PBKDF2_ITERATIONS, await sha256B64(newRecovery), id)
    .run();
  await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id).run();
  const session = await issueSession(env, id, Number(env.SESSION_DAYS || 30));
  return json({ ok: true, userId: id, token: session.token, expiresAt: session.expiresAt, recoveryCode: newRecovery });
}

// ---- クラウド保存 ----

async function putCloud(request, env, auth) {
  const body = await readJson(request, SAVE_MAX_BYTES);
  if (!body || typeof body.data !== "object" || body.data === null) {
    return errorJson("bad_request", "保存データが不正です", 400);
  }
  // 保存枠の検証（無料3枠／slots_bonus5で+5／有料20枠、車体・砲塔個別保存は有料のみ）
  const limits = limitsFor(await getEntitlements(env, auth.userId));
  const count = (v) => (Array.isArray(v) ? v.length : 0);
  if (count(body.data.tanks) > limits.tanks) {
    return errorJson("slot_limit", `戦車の保存枠は${limits.tanks}枠までです`, 403);
  }
  if (count(body.data.hulls) > limits.hulls || count(body.data.turrets) > limits.turrets) {
    return errorJson("slot_limit", "車体・砲塔の個別保存は有料版の特典です", 403);
  }

  const current = await env.DB.prepare("SELECT version FROM saves WHERE user_id = ?").bind(auth.userId).first();
  const currentVersion = current?.version ?? 0;
  const baseVersion = Number.isInteger(body.baseVersion) ? body.baseVersion : 0;
  if (baseVersion !== currentVersion) {
    return json(
      { ok: false, error: "conflict", message: "他端末で更新されています。再取得してください", version: currentVersion },
      409,
    );
  }
  const nextVersion = currentVersion + 1;
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO saves (user_id, data, version, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, version = excluded.version, updated_at = excluded.updated_at",
  )
    .bind(auth.userId, JSON.stringify(body.data), nextVersion, now)
    .run();
  return json({ ok: true, version: nextVersion, updatedAt: now });
}

// ---- 部屋作成 ----

async function createRoom(request, env, auth) {
  const body = await readJson(request);
  if (!body) return errorJson("bad_request", "入力が不正です", 400);
  const mode = body.mode === "duel" ? "duel" : "team";
  const bandFree = !!body.bandFree;
  let band = body.band;
  if (!bandFree && !isValidBand(band)) {
    // 車両の重量から帯を決めることも許可
    band = weightBand(body.vehicle?.weight);
    if (!isValidBand(band)) return errorJson("bad_band", "重量帯が不正です", 400);
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = makeRoomCode();
    const stub = env.ROOM.get(env.ROOM.idFromName(code));
    const res = await stub.fetch("https://room/init", {
      method: "POST",
      body: JSON.stringify({ code, mode, band: bandFree ? band ?? 0 : band, bandFree, hostId: auth.userId, roster: [] }),
    });
    if (res.ok) return json({ ok: true, code, mode, band, bandFree }, 201);
  }
  return errorJson("internal", "部屋の作成に失敗しました", 500);
}
