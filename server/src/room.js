// Room Durable Object: 対戦部屋（チーム戦／1対1三回勝負）のWebSocket中継と進行管理
//
// 同期方式: 各クライアントが自車をシミュレーションし、状態・発射・命中を中継で共有する簡易方式。
// サーバーはシミュレーションをせず、中継・送信間隔と値の検証・勝敗進行の管理だけを行う。
// AI車両は部屋主（ホスト）クライアントがシミュレーションし、AIのidで状態を送る。

import { num } from "./util.js";

const MAX_PLAYERS = 14; // 7対7
const RECONNECT_GRACE_MS = 60000;
const STATE_MIN_INTERVAL_MS = 50; // 状態送信の下限間隔（推奨100ms）
const FIRE_MIN_INTERVAL_MS = 300; // 発射の下限間隔（装填時間による制限はクライアント申告値で上乗せ）
const MAX_DAMAGE = 300;

export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map(); // ws -> {userId, playerId, team, vehicle, lastStateAt, lastFireAt, connectedAt}
    this.room = null; // {code, mode:'team'|'duel', band, bandFree, hostId, started, createdAt, roster:[{playerId,userId,team,ai,vehicle}], wins:{}, round, roundAlive:{}, finished}
    this.snapshots = new Map(); // playerId -> 最新状態
  }

  async load() {
    if (!this.room) {
      this.room = (await this.state.storage.get("room")) || null;
    }
    return this.room;
  }

  async save() {
    if (this.room) await this.state.storage.put("room", this.room);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const room = await this.load();

    // 部屋の初期化（Workerの POST /api/rooms とマッチ成立時に呼ばれる内部API）
    if (url.pathname === "/init" && request.method === "POST") {
      if (room) return Response.json({ ok: false, error: "exists" }, { status: 409 });
      const body = await request.json();
      this.room = {
        code: body.code,
        mode: body.mode === "duel" ? "duel" : "team",
        band: body.band,
        bandFree: !!body.bandFree,
        hostId: body.hostId,
        started: false,
        finished: false,
        createdAt: Date.now(),
        roster: body.roster || [], // マッチ成立時は事前に編成済み（AI含む）
        wins: {}, // duel: playerId -> 勝数
        round: 0,
        roundAlive: {},
      };
      await this.save();
      return Response.json({ ok: true });
    }

    if (url.pathname === "/info") {
      if (!room) return Response.json({ ok: false, error: "not_found" }, { status: 404 });
      return Response.json({ ok: true, room: this.publicRoom() });
    }

    if (url.pathname === "/ws") {
      if (!room) return new Response("room not found", { status: 404 });
      const userId = url.searchParams.get("userId") || "";
      const name = (url.searchParams.get("name") || userId).slice(0, 24);
      if (!userId) return new Response("unauthorized", { status: 401 });
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server);
      server.serializeAttachment({ userId, name });
      this.attach(server, userId, name);
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("not found", { status: 404 });
  }

  publicRoom() {
    const r = this.room;
    return {
      code: r.code,
      mode: r.mode,
      band: r.band,
      bandFree: r.bandFree,
      hostId: r.hostId,
      started: r.started,
      finished: r.finished,
      players: r.roster.map((p) => ({
        playerId: p.playerId,
        userId: p.userId,
        name: p.name,
        team: p.team,
        ai: !!p.ai,
        vehicle: p.vehicle || null,
        connected: p.ai ? true : this.isConnected(p.userId),
      })),
      wins: r.wins,
      round: r.round,
    };
  }

  isConnected(userId) {
    for (const s of this.sessions.values()) if (s.userId === userId) return true;
    return false;
  }

  attach(ws, userId, name) {
    const room = this.room;
    // 既存メンバーなら再接続（席に戻る）。新規ならロスターへ追加（開始前のみ）
    let member = room.roster.find((p) => p.userId === userId && !p.ai);
    if (!member) {
      if (room.started) {
        this.send(ws, { t: "error", error: "already_started", message: "対戦はすでに始まっています" });
        ws.close(1008, "already_started");
        return;
      }
      const humans = room.roster.filter((p) => !p.ai).length;
      const capacity = room.mode === "duel" ? 2 : MAX_PLAYERS;
      if (humans >= capacity) {
        this.send(ws, { t: "error", error: "room_full", message: "部屋が満員です" });
        ws.close(1008, "room_full");
        return;
      }
      member = {
        playerId: `p${room.roster.length + 1}-${userId}`,
        userId,
        name,
        team: this.pickTeam(),
        ai: false,
        vehicle: null,
      };
      room.roster.push(member);
      this.save();
    }
    this.sessions.set(ws, {
      userId,
      playerId: member.playerId,
      team: member.team,
      lastStateAt: 0,
      lastFireAt: 0,
      connectedAt: Date.now(),
    });
    this.send(ws, {
      t: "welcome",
      you: member.playerId,
      room: this.publicRoom(),
      snapshots: Object.fromEntries(this.snapshots),
    });
    this.broadcast({ t: "room", room: this.publicRoom() }, ws);
    this.notifyLobby();
  }

  pickTeam() {
    const room = this.room;
    if (room.mode === "duel") {
      const taken = new Set(room.roster.map((p) => p.team));
      return taken.has(0) ? 1 : 0;
    }
    const counts = [0, 0];
    for (const p of room.roster) counts[p.team] = (counts[p.team] || 0) + 1;
    return counts[0] <= counts[1] ? 0 : 1;
  }

  async webSocketMessage(ws, message) {
    const session = this.sessions.get(ws);
    if (!session || typeof message !== "string" || message.length > 8192) return;
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    const room = this.room;
    const now = Date.now();

    switch (msg.t) {
      case "vehicle": {
        // 出撃車両の申告（名前・重量・装填時間・設計データ参照）。開始前のみ変更可
        if (room.started) return;
        const member = room.roster.find((p) => p.playerId === session.playerId);
        if (!member) return;
        const weight = num(msg.vehicle?.weight, 0, 200);
        if (weight === null) return;
        const band = Math.min(8, Math.floor(weight / 10));
        if (!room.bandFree && band !== room.band) {
          this.send(ws, { t: "error", error: "band_mismatch", message: "重量帯が部屋と合いません" });
          return;
        }
        member.vehicle = {
          name: String(msg.vehicle.name || "戦車").slice(0, 32),
          weight,
          band,
          reloadMs: num(msg.vehicle.reloadMs, 300, 30000) ?? 3000,
          design: msg.vehicle.design ?? null, // 自作戦車の設計JSON（tank-preset-v1互換）
        };
        await this.save();
        this.broadcast({ t: "room", room: this.publicRoom() });
        break;
      }

      case "ready": {
        const member = room.roster.find((p) => p.playerId === session.playerId);
        if (member) member.ready = !!msg.ready;
        await this.save();
        this.broadcast({ t: "room", room: this.publicRoom() });
        break;
      }

      case "start": {
        // 部屋主のみ開始できる
        if (session.userId !== room.hostId || room.started) return;
        const humans = room.roster.filter((p) => !p.ai);
        if (humans.some((p) => !p.vehicle)) {
          this.send(ws, { t: "error", error: "vehicle_missing", message: "車両が未選択のプレイヤーがいます" });
          return;
        }
        if (room.mode === "duel" && room.roster.length < 2) {
          this.send(ws, { t: "error", error: "need_opponent", message: "相手がまだいません" });
          return;
        }
        room.started = true;
        this.beginRound();
        await this.save();
        this.broadcast({ t: "start", room: this.publicRoom(), round: room.round });
        this.notifyLobby();
        break;
      }

      case "state": {
        // 自車（とホストが担当するAI車両）の状態。10回/秒目安
        if (!room.started || room.finished) return;
        if (now - session.lastStateAt < STATE_MIN_INTERVAL_MS) return;
        session.lastStateAt = now;
        const targetId = typeof msg.playerId === "string" ? msg.playerId : session.playerId;
        if (!this.canControl(session, targetId)) return;
        const st = this.sanitizeState(msg.state);
        if (!st) return;
        this.snapshots.set(targetId, st);
        this.broadcast({ t: "state", playerId: targetId, state: st }, ws);
        break;
      }

      case "fire": {
        if (!room.started || room.finished) return;
        const member = room.roster.find((p) => p.playerId === session.playerId);
        const minInterval = Math.max(FIRE_MIN_INTERVAL_MS, (member?.vehicle?.reloadMs ?? 3000) - 100);
        if (now - session.lastFireAt < minInterval) return;
        session.lastFireAt = now;
        const o = msg.origin, d = msg.dir;
        if (![o?.x, o?.y, o?.z, d?.x, d?.y, d?.z].every((v) => num(v, -2000, 2000) !== null)) return;
        this.broadcast(
          {
            t: "fire",
            playerId: session.playerId,
            seq: Number.isInteger(msg.seq) ? msg.seq : 0,
            origin: { x: o.x, y: o.y, z: o.z },
            dir: { x: d.x, y: d.y, z: d.z },
            shell: ["AP", "HEAT", "HE"].includes(msg.shell) ? msg.shell : "AP",
          },
          ws,
        );
        break;
      }

      case "hit": {
        // 射手が計算した命中結果。被弾者が hp で確定する
        if (!room.started || room.finished) return;
        const damage = num(msg.damage, 0, MAX_DAMAGE);
        if (damage === null || typeof msg.target !== "string") return;
        this.broadcast(
          { t: "hit", from: session.playerId, target: msg.target, damage, penetrated: !!msg.penetrated, seq: msg.seq ?? 0 },
          ws,
        );
        break;
      }

      case "hp": {
        // 被弾者（またはAI担当ホスト）によるHP確定。0以下で撃破として進行を進める
        if (!room.started || room.finished) return;
        const targetId = typeof msg.playerId === "string" ? msg.playerId : session.playerId;
        if (!this.canControl(session, targetId)) return;
        const hp = num(msg.hp, 0, 100000);
        if (hp === null) return;
        this.broadcast({ t: "hp", playerId: targetId, hp, by: msg.by ?? null }, ws);
        if (hp <= 0 && room.roundAlive[targetId]) {
          room.roundAlive[targetId] = false;
          await this.onKill(targetId, msg.by ?? null);
        }
        break;
      }

      case "chat": {
        const text = String(msg.text || "").slice(0, 120);
        if (text) this.broadcast({ t: "chat", playerId: session.playerId, text });
        break;
      }

      case "leave": {
        ws.close(1000, "leave");
        break;
      }
    }
  }

  canControl(session, playerId) {
    if (playerId === session.playerId) return true;
    // AI車両はホストだけが操作できる
    const member = this.room.roster.find((p) => p.playerId === playerId);
    return !!member?.ai && session.userId === this.room.hostId;
  }

  sanitizeState(st) {
    if (!st || typeof st !== "object") return null;
    const out = {};
    for (const k of ["x", "y", "z"]) {
      const v = num(st[k], -2000, 2000);
      if (v === null) return null;
      out[k] = v;
    }
    for (const k of ["yaw", "turretYaw", "gunPitch", "speed"]) {
      const v = num(st[k], -1000, 1000);
      if (v === null) return null;
      out[k] = v;
    }
    out.hp = num(st.hp, 0, 100000) ?? 0;
    out.alive = !!st.alive;
    return out;
  }

  beginRound() {
    const room = this.room;
    room.round += 1;
    room.roundAlive = {};
    for (const p of room.roster) room.roundAlive[p.playerId] = true;
    this.snapshots.clear();
  }

  async onKill(targetId, byId) {
    const room = this.room;
    this.broadcast({ t: "kill", target: targetId, by: byId, round: room.round });
    await this.save();

    if (room.mode === "duel") {
      const winner = room.roster.find((p) => p.playerId !== targetId);
      if (!winner) return;
      room.wins[winner.playerId] = (room.wins[winner.playerId] || 0) + 1;
      const matchWinner = room.wins[winner.playerId] >= 2 ? winner : null;
      this.broadcast({
        t: "round_end",
        round: room.round,
        winner: winner.playerId,
        wins: room.wins,
        matchWinner: matchWinner?.playerId ?? null,
      });
      if (matchWinner) {
        await this.finishMatch(matchWinner.playerId);
      } else {
        // 次ラウンド開始（クライアントは初期配置へ戻す）
        this.beginRound();
        await this.save();
        this.broadcast({ t: "round_start", round: room.round, wins: room.wins });
      }
      return;
    }

    // チーム戦: 片チーム全滅で決着
    const aliveTeams = new Set(
      room.roster.filter((p) => room.roundAlive[p.playerId]).map((p) => p.team),
    );
    if (aliveTeams.size <= 1) {
      const winTeam = [...aliveTeams][0] ?? null;
      await this.finishMatch(null, winTeam);
    }
  }

  async finishMatch(winnerPlayerId, winTeam = null) {
    const room = this.room;
    room.finished = true;
    await this.save();
    this.broadcast({
      t: "match_end",
      mode: room.mode,
      winner: winnerPlayerId,
      winTeam,
      wins: room.wins,
      rounds: room.round,
    });
    await this.recordResults(winnerPlayerId, winTeam);
    this.notifyLobby();
  }

  // 戦績をD1へ記録（アカウントの戦績として残す）
  async recordResults(winnerPlayerId, winTeam) {
    const room = this.room;
    const now = Date.now();
    try {
      for (const p of room.roster) {
        // ゲストの戦績は記録しない（アカウント必須）
        if (p.ai || !p.userId || p.userId.startsWith("guest-")) continue;
        const won =
          room.mode === "duel" ? p.playerId === winnerPlayerId : winTeam !== null && p.team === winTeam;
        await this.env.DB.prepare(
          "INSERT INTO match_results (user_id, mode, band, result, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
          .bind(
            p.userId,
            room.mode,
            room.band,
            won ? "win" : "lose",
            JSON.stringify({ rounds: room.round, wins: room.wins, vehicle: p.vehicle?.name ?? null }),
            now,
          )
          .run();
      }
    } catch (e) {
      console.error("recordResults failed", e);
    }
  }

  async webSocketClose(ws) {
    const session = this.sessions.get(ws);
    this.sessions.delete(ws);
    if (!session) return;
    const room = this.room;
    // 同じユーザーの別接続が生きている場合（再接続・二重接続の古い側が閉じた場合）は席を外さない
    if (this.isConnected(session.userId)) {
      this.broadcast({ t: "room", room: this.publicRoom() });
      return;
    }
    this.broadcast({ t: "room", room: this.publicRoom() });
    if (!room.started) {
      // 開始前の退出はロスターから外す（部屋主が抜けたら次の人を主にする）
      room.roster = room.roster.filter((p) => p.playerId !== session.playerId);
      if (room.hostId === session.userId) {
        const next = room.roster.find((p) => !p.ai);
        room.hostId = next?.userId ?? room.hostId;
      }
      await this.save();
      this.broadcast({ t: "room", room: this.publicRoom() });
      this.notifyLobby();
      return;
    }
    // 対戦中の切断: 60秒以内の再接続を待つ。戻らなければ撃破扱い
    const playerId = session.playerId;
    await this.state.storage.setAlarm(Date.now() + RECONNECT_GRACE_MS);
    this.state.storage.put(`disconnect:${playerId}`, Date.now());
  }

  async alarm() {
    const room = await this.load();
    if (!room || !room.started || room.finished) return;
    const now = Date.now();
    for (const p of room.roster) {
      if (p.ai || !room.roundAlive[p.playerId]) continue;
      const at = await this.state.storage.get(`disconnect:${p.playerId}`);
      if (at && now - at >= RECONNECT_GRACE_MS && !this.isConnected(p.userId)) {
        room.roundAlive[p.playerId] = false;
        await this.state.storage.delete(`disconnect:${p.playerId}`);
        await this.onKill(p.playerId, null);
      }
    }
  }

  send(ws, obj) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {
      /* 切断済み */
    }
  }

  broadcast(obj, exceptWs = null) {
    const text = JSON.stringify(obj);
    for (const ws of this.sessions.keys()) {
      if (ws === exceptWs) continue;
      try {
        ws.send(text);
      } catch {
        /* 切断済み */
      }
    }
  }

  // ロビーの部屋一覧へ現在の状態を伝える
  notifyLobby() {
    const room = this.room;
    if (!room) return;
    const lobby = this.env.LOBBY.get(this.env.LOBBY.idFromName("lobby"));
    const humans = room.roster.filter((p) => !p.ai).length;
    lobby
      .fetch("https://lobby/room-update", {
        method: "POST",
        body: JSON.stringify({
          code: room.code,
          mode: room.mode,
          band: room.band,
          bandFree: room.bandFree,
          players: humans,
          capacity: room.mode === "duel" ? 2 : MAX_PLAYERS,
          started: room.started,
          finished: room.finished,
          hostName: room.roster.find((p) => p.userId === room.hostId)?.name ?? "",
        }),
      })
      .catch(() => {});
  }
}
