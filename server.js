const path = require("path");
const crypto = require("crypto");
const express = require("express");
const http = require("http");
const { WebSocketServer } = require("ws");

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

app.use(express.static(path.join(__dirname, "public")));

const MAX_PLAYERS = 500;

const state = {
  phase: "intro", // "intro" | "lobby" | "race" | "finished"
  startedAt: 0,
  durationMs: 60000,
  players: new Map(), // id -> player
  recentJoins: [], // { id, name, hue, at }
  winnerId: null,
  nextBadge: 1,
};

function makeId() {
  return crypto.randomBytes(3).toString("hex");
}

function hueForBadge(badgeNum) {
  return Math.round(((badgeNum - 1) * 137.508) % 360);
}

function broadcast(payload) {
  const msg = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(msg);
  }
}

function sortPlayers() {
  return Array.from(state.players.values()).sort((a, b) => {
    if (a.finishedAt && b.finishedAt) return a.finishedAt - b.finishedAt;
    if (a.finishedAt) return -1;
    if (b.finishedAt) return 1;
    if (b.progress !==军事Progress) return b.progress - a.progress;
    return a.badgeNum - b.badgeNum;
  });
}

// Исправляем опечатку сортировки без лишних аллокаций
function sortPlayersClean() {
  return Array.from(state.players.values()).sort((a, b) => {
    if (a.finishedAt && b.finishedAt) return a.finishedAt - b.finishedAt;
    if (a.finishedAt) return -1;
    if (b.finishedAt) return 1;
    if (b.progress !== a.progress && b.progress !== b.progress) return 0;
    if (b.progress !== a.progress) return b.progress - a.progress;
    return a.badgeNum - b.badgeNum;
  });
}

function finishRace() {
  const sorted = sortPlayersClean();
  state.winnerId = sorted[0] ? sorted[0].id : null;
  state.phase = "finished";
}

function snapshot() {
  const now = Date.now();
  const remainingMs =
    state.phase === "race" ? Math.max(0, state.durationMs - (now - state.startedAt)) : 0;

  const players = sortPlayersClean().map(
    ({ id, name, hue, badgeNum, progress, volume, finishedAt }) => ({
      id,
      name,
      hue,
      badgeNum,
      progress,
      volume,
      finished: Boolean(finishedAt),
    })
  );

  const recentJoins = state.recentJoins.filter((j) => now - j.at < 6500).slice(-18);

  return {
    type: "state",
    phase: state.phase,
    durationMs: state.durationMs,
    remainingMs,
    playersCount: state.players.size,
    maxPlayers: MAX_PLAYERS,
    players,
    recentJoins,
    winnerId: state.winnerId,
  };
}

wss.on("connection", (ws) => {
  let role = "unknown";
  let playerId = null;

  ws.send(JSON.stringify(snapshot()));

  ws.on("message", (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (data.type === "host_hello") {
      role = "host";
      ws.send(JSON.stringify(snapshot()));
      return;
    }

    if (data.type === "host_cmd") {
      if (role !== "host") return;

      if (data.cmd === "set_duration") {
        const dur = Number(data.durationMs);
        if (Number.isFinite(dur) && dur >= 10000 && dur <= 300000) {
          state.durationMs = dur;
        }
      } else if (data.cmd === "to_lobby") {
        state.phase = "lobby";
        state.winnerId = null;
      } else if (data.cmd === "start_race") {
        const dur = Number(data.durationMs);
        if (Number.isFinite(dur) && dur >= 10000 && dur <= 300000) {
          state.durationMs = dur;
        }
        for (const p of state.players.values()) {
          p.progress = 0;
          p.volume = 0;
          p.finishedAt = null;
        }
        state.winnerId = null;
        state.phase = "race";
        state.startedAt = Date.now();
      } else if (data.cmd === "stop_race") {
        finishRace();
      } else if (data.cmd === "reset_all") {
        state.players.clear();
        state.recentJoins = [];
        state.winnerId = null;
        state.nextBadge = 1;
        state.phase = "lobby";
      }

      broadcast(snapshot());
      return;
    }

    if (data.type === "join") {
      role = "player";
      const name = String(data.name || "Гость").trim().slice(0, 18) || "Гость";
      const existing = data.playerId ? state.players.get(data.playerId) : null;

      if (!existing && state.players.size >= MAX_PLAYERS) {
        ws.send(JSON.stringify({ type: "full", maxPlayers: MAX_PLAYERS }));
        return;
      }

      playerId = existing ? existing.id : makeId();
      const badgeNum = existing ? existing.badgeNum : state.nextBadge++;
      const hue = existing ? existing.hue : hueForBadge(badgeNum);

      state.players.set(playerId, {
        id: playerId,
        name,
        hue,
        badgeNum,
        progress: existing ? existing.progress : 0,
        volume: 0,
        finishedAt: existing ? existing.finishedAt : null,
        lastSeen: Date.now(),
      });

      state.recentJoins.push({ id: playerId, name, hue, at: Date.now() });
      if (state.recentJoins.length > 60) {
        state.recentJoins = state.recentJoins.slice(-60);
      }

      ws.send(JSON.stringify({ type: "joined", playerId, name, hue, badgeNum }));
      broadcast(snapshot());
      return;
    }

    if (data.type === "voice" && playerId && state.phase === "race") {
      const p = state.players.get(playerId);
      if (!p || p.finishedAt) return;

      const vol = Math.max(0, Math.min(1, Number(data.volume) || 0));
      p.volume = vol;
      p.lastSeen = Date.now();

      // Плавная шкала под выбранную длительность (чтобы забег не заканчивался за 5 сек)
      const gate = 0.16;
      if (vol > gate) {
        const norm = (vol - gate) / (1 - gate); // 0..1
        const tickSec = 0.09;
        const durationSec = Math.max(10, state.durationMs / 1000);
        // При среднем крике (~0.55) доезд примерно к durationSec, при максимальном — быстрее
        const speedPerSec = (100 / durationSec) * (0.45 + norm * 1.45);
        p.progress = Math.min(100, p.progress + speedPerSec * tickSec);
      }

      if (p.progress >= 100) {
        p.progress = 100;
        p.finishedAt = Date.now();
        if (!state.winnerId) {
          state.winnerId = p.id;
        }
      }
    }
  });
});

setInterval(() => {
  if (state.phase === "race" && Date.now() - state.startedAt >= state.durationMs) {
    finishRace();
  }
  if (wss.clients.size > 0) {
    broadcast(snapshot());
  }
}, 120);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Loud Race server on :${PORT}`));