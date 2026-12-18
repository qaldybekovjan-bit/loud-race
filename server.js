const path = require("path");
const crypto = require("crypto");
const express = require("express");
const http = require("http");
const { WebSocketServer } = require("ws");

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

app.use(express.static(path.join(__dirname, "public")));

// Расширенный список зверьков без свиньи
const ANIMALS = [
  "🐴", "🐶", "🐱", "🐺", "🦊", "🐯", "🐻", "🦁",
  "🦅", "🐼", "🐰", "🦝", "🐨", "🦌", "🦒", "🦓",
  "🐸", "🐧", "🦉", "🦄", "🐮", "🐭", "🐹", "🧸",
  "🐔", "🦆", "🦢", "🦩", "🦚", "🦜", "🐢", "🐍",
  "🦎", "🦖", "🦕", "🐙", "🦑", "🦀", "🦞", "🦐",
  "🐬", "🐳", "🐋", "🦈", "🦭", "🐊", "🐅", "🐆",
  "🦍", "🦧", "🦣", "🐘", "🦛", "🦏", "🐪", "🐫",
  "🦘", "🦬", "🐃", "🐂", "🐐", "🐏", "🐑", "🦙",
  "🐕", "🐩", "🐈", "🐓", "🦃", "🕊️", "🦇", "🐝",
  "🦋", "🐌", "🪲", "🐞", "🦂", "🕷️", "🐠", "🐡"
];

const state = {
  phase: "intro", // "intro" | "lobby" | "race" | "finished"
  startedAt: 0,
  durationMs: 60000,
  players: new Map(), // id -> { id, name, avatar, badgeNum, progress, volume, finishedAt, lastSeen }
  winnerId: null,
};

function makeId() {
  return crypto.randomBytes(3).toString("hex");
}

function pickFreeAvatar(usedSet, fallbackIndex) {
  for (const emoji of ANIMALS) {
    if (!usedSet.has(emoji)) return emoji;
  }
  return ANIMALS[fallbackIndex % ANIMALS.length];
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
    return b.progress - a.progress;
  });
}

function snapshot() {
  const players = sortPlayers().map(({ id, name, avatar, badgeNum, progress, volume, finishedAt }) => ({
    id,
    name,
    avatar,
    badgeNum,
    progress,
    volume,
    finished: Boolean(finishedAt),
  }));
  return {
    type: "state",
    phase: state.phase,
    durationMs: state.durationMs,
    playersCount: state.players.size,
    players,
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

      if (data.cmd === "to_lobby") {
        state.phase = "lobby";
        state.winnerId = null;
      } else if (data.cmd === "start_race") {
        state.durationMs = Number(data.durationMs) || 60000;
        for (const p of state.players.values()) {
          p.progress = 0;
          p.volume = 0;
          p.finishedAt = null;
        }
        state.winnerId = null;
        state.phase = "race";
        state.startedAt = Date.now();
      } else if (data.cmd === "stop_race") {
        const sorted = sortPlayers();
        state.winnerId = sorted[0] ? sorted[0].id : null;
        state.phase = "finished";
      } else if (data.cmd === "reset_all") {
        state.players.clear();
        state.winnerId = null;
        state.phase = "lobby";
      }

      broadcast(snapshot());
      return;
    }

    if (data.type === "join") {
      role = "player";
      const name = String(data.name || "Гость").trim().slice(0, 18) || "Гость";
      playerId = data.playerId && state.players.has(data.playerId) ? data.playerId : makeId();
      const existing = state.players.get(playerId);

      const usedAvatars = new Set(
        Array.from(state.players.values())
          .filter((p) => p.id !== playerId)
          .map((p) => p.avatar)
      );
      const avatar = existing ? existing.avatar : pickFreeAvatar(usedAvatars, state.players.size);
      const badgeNum = existing ? existing.badgeNum : state.players.size + 1;

      state.players.set(playerId, {
        id: playerId,
        name,
        avatar,
        badgeNum,
        progress: existing ? existing.progress : 0,
        volume: 0,
        finishedAt: existing ? existing.finishedAt : null,
        lastSeen: Date.now(),
      });

      ws.send(JSON.stringify({ type: "joined", playerId, name, avatar, badgeNum }));
      broadcast(snapshot());
      return;
    }

    if (data.type === "voice" && playerId && state.phase === "race") {
      const p = state.players.get(playerId);
      if (!p || p.finishedAt) return;

      const vol = Math.max(0, Math.min(1, Number(data.volume) || 0));
      p.volume = vol;
      p.lastSeen = Date.now();

      const boosted = vol > 0.14 ? (vol - 0.14) * 1.35 : 0;
      p.progress = Math.min(100, p.progress + boosted);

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
  if (wss.clients.size > 0) broadcast(snapshot());
}, 120);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Loud Race server on :${PORT}`));