// Lobby Durable Object: 部屋一覧とランダムマッチングキュー
//
// ランダムマッチング:
// - 重量帯（10t刻み9帯）× 対戦形式（team / duel）ごとにキューを持つ
// - team: 人数が揃えば即成立（6人=3対3 / 10人=5対5 / 14人=7対7）。
//   最初の参加から MATCH_WAIT_SEC 秒（既定25秒）経っても足りなければ、
//   集まった人数に合わせてAI車両を補充して開始する（1人だけでも 3対3 で開始）
// - duel（1対1三回勝負）: 2人揃えば即成立。待ち時間切れで1人ならAI相手に開始
// - AI車両は部屋主（先頭の人間プレイヤー）のクライアントがシミュレーションする

import { makeRoomCode, isValidBand } from "./util.js";

const TEAM_SIZES = [3, 5, 7]; // 片チームの人数

export class Lobby {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.rooms = new Map(); // code -> {code, mode, band, bandFree, players, capacity, started, finished, hostName, updatedAt}
    this.queues = new Map(); // `${mode}:${band}` -> {entries: [{ws, userId, name, vehicle, joinedAt}], deadline}
    this.wsQueue = new Map(); // ws -> queueKey
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/rooms" && request.method === "GET") {
      const band = url.searchParams.get("band");
      const mode = url.searchParams.get("mode");
      let list = [...this.rooms.values()].filter((r) => !r.started && !r.finished);
      if (band !== null) list = list.filter((r) => r.bandFree || r.band === Number(band));
      if (mode) list = list.filter((r) => r.mode === mode);
      list.sort((a, b) => b.updatedAt - a.updatedAt);
      return Response.json({ ok: true, rooms: list.slice(0, 50) });
    }

    if (url.pathname === "/room-update" && request.method === "POST") {
      const body = await request.json();
      if (body.finished || body.players === 0) this.rooms.delete(body.code);
      else this.rooms.set(body.code, { ...body, updatedAt: Date.now() });
      return Response.json({ ok: true });
    }

    if (url.pathname === "/match-ws") {
      const userId = url.searchParams.get("userId") || "";
      const name = (url.searchParams.get("name") || userId).slice(0, 24);
      if (!userId) return new Response("unauthorized", { status: 401 });
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server);
      server.serializeAttachment({ userId, name });
      this.send(server, { t: "hello", userId });
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("not found", { status: 404 });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > 16384) return;
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    const att = ws.deserializeAttachment() || {};
    const userId = att.userId;
    if (!userId) return;

    if (msg.t === "join") {
      const mode = msg.mode === "duel" ? "duel" : "team";
      const band = msg.band;
      if (!isValidBand(band)) {
        this.send(ws, { t: "error", error: "bad_band", message: "重量帯が不正です" });
        return;
      }
      const weight = msg.vehicle?.weight;
      const vehicleBand = typeof weight === "number" ? Math.min(8, Math.floor(weight / 10)) : -1;
      if (vehicleBand !== band) {
        this.send(ws, { t: "error", error: "band_mismatch", message: "車両の重量帯と合いません" });
        return;
      }
      this.leaveQueue(ws);
      const key = `${mode}:${band}`;
      let q = this.queues.get(key);
      if (!q) {
        q = { entries: [], deadline: 0 };
        this.queues.set(key, q);
      }
      q.entries.push({
        ws,
        userId,
        name: att.name || userId,
        vehicle: {
          name: String(msg.vehicle.name || "戦車").slice(0, 32),
          weight,
          band,
          reloadMs: typeof msg.vehicle.reloadMs === "number" ? msg.vehicle.reloadMs : 3000,
          design: msg.vehicle.design ?? null,
        },
        joinedAt: Date.now(),
      });
      this.wsQueue.set(ws, key);
      if (q.entries.length === 1) {
        const waitSec = Number(this.env.MATCH_WAIT_SEC || 25);
        q.deadline = Date.now() + waitSec * 1000;
        await this.state.storage.setAlarm(q.deadline);
      }
      this.send(ws, { t: "queued", mode, band, waiting: q.entries.length, deadline: q.deadline });
      this.notifyQueue(key);
      await this.tryMatch(key, false);
      return;
    }

    if (msg.t === "cancel") {
      this.leaveQueue(ws);
      this.send(ws, { t: "cancelled" });
      return;
    }
  }

  async webSocketClose(ws) {
    this.leaveQueue(ws);
  }

  leaveQueue(ws) {
    const key = this.wsQueue.get(ws);
    if (!key) return;
    this.wsQueue.delete(ws);
    const q = this.queues.get(key);
    if (q) {
      q.entries = q.entries.filter((e) => e.ws !== ws);
      if (q.entries.length === 0) this.queues.delete(key);
      else this.notifyQueue(key);
    }
  }

  notifyQueue(key) {
    const q = this.queues.get(key);
    if (!q) return;
    for (const e of q.entries) {
      this.send(e.ws, { t: "waiting", waiting: q.entries.length, deadline: q.deadline });
    }
  }

  async alarm() {
    const now = Date.now();
    for (const [key, q] of [...this.queues.entries()]) {
      if (q.deadline && now >= q.deadline) {
        await this.tryMatch(key, true);
      }
    }
    // 次の締切があれば再設定
    const next = Math.min(...[...this.queues.values()].map((q) => q.deadline || Infinity));
    if (Number.isFinite(next)) await this.state.storage.setAlarm(next);
  }

  // 成立判定。force=true は待ち時間切れ（AI補充で開始）
  async tryMatch(key, force) {
    const q = this.queues.get(key);
    if (!q || q.entries.length === 0) return;
    const [mode, bandStr] = key.split(":");
    const band = Number(bandStr);
    const n = q.entries.length;

    if (mode === "duel") {
      if (n >= 2) {
        const players = q.entries.splice(0, 2);
        await this.createMatch(mode, band, players, 0);
      } else if (force) {
        const players = q.entries.splice(0, 1);
        await this.createMatch(mode, band, players, 1); // AI相手1台
      }
    } else {
      // team: 揃った人数で即成立、force時はAI補充
      let perTeam = 0;
      if (n >= 14) perTeam = 7;
      else if (n >= 10) perTeam = 5;
      else if (n >= 6) perTeam = 3;
      if (perTeam > 0) {
        const players = q.entries.splice(0, perTeam * 2);
        await this.createMatch(mode, band, players, 0);
      } else if (force) {
        // 集まった人数に合わせた最小の編成へAI補充（1〜5人→3対3、6〜9人は上の即成立で処理済み）
        const players = q.entries.splice(0, n);
        const aiCount = 6 - n;
        await this.createMatch(mode, band, players, aiCount);
      }
    }

    if (q.entries.length === 0) this.queues.delete(key);
    else this.notifyQueue(key);
  }

  async createMatch(mode, band, players, aiCount) {
    const code = makeRoomCode();
    const roster = [];
    players.forEach((p, i) => {
      roster.push({
        playerId: `p${i + 1}-${p.userId}`,
        userId: p.userId,
        name: p.name,
        team: mode === "duel" ? i : i % 2,
        ai: false,
        vehicle: p.vehicle,
        ready: true,
      });
    });
    // AI補充: 人数の少ないチームへ順に入れる。AI車両は帯に合う既定車両（クライアントが帯プリセットで生成）
    const counts = [0, 0];
    for (const p of roster) counts[p.team]++;
    for (let i = 0; i < aiCount; i++) {
      const team = counts[0] <= counts[1] ? 0 : 1;
      counts[team]++;
      roster.push({
        playerId: `ai${i + 1}`,
        userId: null,
        name: `AI ${i + 1}`,
        team,
        ai: true,
        vehicle: { name: "AI戦車", weight: band * 10 + 5, band, reloadMs: 3000, design: null },
        ready: true,
      });
    }

    const host = players[0];
    const stub = this.env.ROOM.get(this.env.ROOM.idFromName(code));
    const res = await stub.fetch("https://room/init", {
      method: "POST",
      body: JSON.stringify({
        code,
        mode,
        band,
        bandFree: false,
        hostId: host.userId,
        roster,
      }),
    });
    if (!res.ok) {
      for (const p of players) this.send(p.ws, { t: "error", error: "match_failed", message: "部屋の作成に失敗しました" });
      return;
    }
    for (const p of players) {
      this.wsQueue.delete(p.ws);
      this.send(p.ws, {
        t: "matched",
        code,
        mode,
        band,
        you: roster.find((r) => r.userId === p.userId)?.playerId,
        host: host.userId,
        aiCount,
        roster: roster.map((r) => ({ playerId: r.playerId, name: r.name, team: r.team, ai: r.ai })),
      });
    }
  }

  send(ws, obj) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {
      /* 切断済み */
    }
  }
}
