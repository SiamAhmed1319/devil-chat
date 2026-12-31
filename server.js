const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  maxHttpBufferSize: 5 * 1024 * 1024,
});

const PORT = process.env.PORT || 3000;

const roomsState = new Map();

const USER_COLORS = [
  "#38bdf8",
  "#4ade80",
  "#f472b6",
  "#fbbf24",
  "#a78bfa",
  "#fb7185",
  "#2dd4bf",
  "#fb923c",
];

function getRoomState(roomName) {
  if (!roomsState.has(roomName)) {
    roomsState.set(roomName, { counter: 0, users: new Map() });
  }
  return roomsState.get(roomName);
}

function sanitizeNickname(rawName) {
  if (typeof rawName !== "string") return "";
  return rawName.trim().replace(/\s+/g, " ").slice(0, 20);
}

function cleanupUserFromRoom(socket, roomName) {
  if (!roomName || !roomsState.has(roomName)) return;
  const state = roomsState.get(roomName);
  const removedUser = state.users.get(socket.id);
  state.users.delete(socket.id);

  socket.leave(roomName);
  socket.to(roomName).emit("stop-typing", {
    socketId: socket.id,
    senderLabel: removedUser?.label || "Someone",
  });
  socket.to(roomName).emit("user-disconnected", {
    socketId: socket.id,
    senderLabel: removedUser?.label || "Someone",
    onlineCount: state.users.size,
  });

  if (state.users.size === 0) {
    roomsState.delete(roomName);
  }
}

app.use(express.static(path.join(__dirname, "Public")));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "Public", "index.html"));
});

io.on("connection", (socket) => {
  socket.on("join-room", (input) => {
    const roomName =
      typeof input === "string" ? input.trim() : String(input?.room || "").trim();
    if (!roomName) return;

    const customNickname =
      typeof input === "object" && input !== null ? sanitizeNickname(input.nickname) : "";

    if (socket.data.room && socket.data.room !== roomName) {
      cleanupUserFromRoom(socket, socket.data.room);
    }

    const state = getRoomState(roomName);
    state.counter += 1;

    const defaultLabel = `User ${state.counter}`;
    const label = customNickname || defaultLabel;
    const color = USER_COLORS[(state.counter - 1) % USER_COLORS.length];
    const profile = { id: socket.id, label, defaultLabel, color };

    state.users.set(socket.id, profile);
    socket.join(roomName);
    socket.data.room = roomName;
    socket.data.profile = profile;

    socket.emit("room-joined", {
      room: roomName,
      me: profile,
      onlineCount: state.users.size,
    });

    socket.to(roomName).emit("user-connected", {
      socketId: socket.id,
      senderLabel: label,
      color,
      onlineCount: state.users.size,
    });

    if (state.users.size > 1) {
      socket.emit("user-connected", {
        room: roomName,
        onlineCount: state.users.size,
      });
    }
  });

  socket.on("send-message", (data) => {
    const room = data?.room || socket.data.room;
    if (!room) return;

    const payload = data?.payload !== undefined ? data.payload : data?.message;
    if (payload === undefined || payload === null) return;

    const senderProfile = socket.data.profile || {
      id: socket.id,
      label: "User",
      color: "#38bdf8",
    };

    const enrichedPayload =
      typeof payload === "object" && payload !== null
        ? {
            ...payload,
            senderId: socket.id,
            senderLabel: senderProfile.label,
            senderColor: senderProfile.color,
          }
        : {
            id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            type: "text",
            message: String(payload),
            senderId: socket.id,
            senderLabel: senderProfile.label,
            senderColor: senderProfile.color,
          };

    socket.to(room).emit("receive-message", {
      room,
      payload: enrichedPayload,
      senderId: socket.id,
      senderLabel: senderProfile.label,
      senderColor: senderProfile.color,
    });
  });

  socket.on("typing", (data) => {
    const room = data?.room || socket.data.room;
    if (!room) return;
    const profile = socket.data.profile || { label: "User", color: "#38bdf8" };
    socket.to(room).emit("typing", {
      socketId: socket.id,
      senderLabel: profile.label,
      color: profile.color,
    });
  });

  socket.on("stop-typing", (data) => {
    const room = data?.room || socket.data.room;
    if (!room) return;
    const profile = socket.data.profile || { label: "User", color: "#38bdf8" };
    socket.to(room).emit("stop-typing", {
      socketId: socket.id,
      senderLabel: profile.label,
    });
  });

  socket.on("message-delivered", (data) => {
    const room = data?.room || socket.data.room;
    const messageId = data?.messageId;
    if (!room || !messageId) return;

    socket.to(room).emit("message-delivered", {
      messageId,
      socketId: socket.id,
    });
  });

  socket.on("message-seen", (data) => {
    const room = data?.room || socket.data.room;
    const messageIds = Array.isArray(data?.messageIds) ? data.messageIds : [];
    if (!room || messageIds.length === 0) return;

    socket.to(room).emit("message-seen", {
      messageIds,
      socketId: socket.id,
    });
  });

  socket.on("delete-message", (data) => {
    const room = data?.room || socket.data.room;
    const messageId = data?.messageId;
    if (!room || !messageId) return;

    socket.to(room).emit("delete-message", {
      messageId,
      socketId: socket.id,
    });
  });

  socket.on("disconnect", () => {
    const room = socket.data.room;
    if (room) {
      cleanupUserFromRoom(socket, room);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});