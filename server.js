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
const MAX_ROOM_LENGTH = 50;
const MAX_NICKNAME_LENGTH = 20;
const MAX_TEXT_LENGTH = 2000;
const MAX_IMAGE_DATA_URL_LENGTH = 3 * 1024 * 1024;
const ALLOWED_IMAGE_PREFIXES = [
  "data:image/png;base64,",
  "data:image/jpeg;base64,",
  "data:image/jpg;base64,",
  "data:image/gif;base64,",
  "data:image/webp;base64,",
];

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
    roomsState.set(roomName, {
      counter: 0,
      hostId: null,
      locked: false,
      users: new Map(),
      pendingRequests: new Map(),
    });
  }
  return roomsState.get(roomName);
}

function sanitizeRoomName(rawRoom) {
  if (typeof rawRoom !== "string") return "";
  return rawRoom.trim().slice(0, MAX_ROOM_LENGTH);
}

function sanitizeNickname(rawName) {
  if (typeof rawName !== "string") return "";
  return rawName.trim().replace(/\s+/g, " ").slice(0, MAX_NICKNAME_LENGTH);
}

function sanitizeText(rawText, maxLen = MAX_TEXT_LENGTH) {
  if (typeof rawText !== "string") return "";
  return rawText.trim().slice(0, maxLen);
}

function isValidImageDataUrl(value) {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_IMAGE_DATA_URL_LENGTH) return false;
  return ALLOWED_IMAGE_PREFIXES.some((prefix) => value.startsWith(prefix));
}

function sanitizeReplyTo(rawReply) {
  if (!rawReply || typeof rawReply !== "object") return null;
  const id = typeof rawReply.id === "string" ? rawReply.id.slice(0, 64) : "";
  if (!id) return null;
  const senderLabel = sanitizeText(rawReply.senderLabel, 30) || "User";
  const previewText = sanitizeText(rawReply.previewText, 80) || "Message";
  return { id, senderLabel, previewText };
}

function syncRoomFlags(state) {
  for (const [id, profile] of state.users.entries()) {
    profile.isHost = state.hostId === id;
  }
}

function emitRoomUsers(roomName, state) {
  syncRoomFlags(state);
  io.to(roomName).emit("room-users", {
    room: roomName,
    onlineCount: state.users.size,
    users: Array.from(state.users.values()),
  });
}

function addUserToRoom(socket, state, roomName, requestedLabel) {
  state.counter += 1;
  const defaultLabel = `User ${state.counter}`;
  const label = requestedLabel || defaultLabel;
  const color = USER_COLORS[(state.counter - 1) % USER_COLORS.length];
  const profile = {
    id: socket.id,
    label,
    defaultLabel,
    color,
    isHost: state.hostId === socket.id,
  };

  state.users.set(socket.id, profile);
  syncRoomFlags(state);
  socket.join(roomName);
  socket.data.room = roomName;
  socket.data.pendingRoom = null;
  socket.data.profile = profile;

  const onlineCount = state.users.size;
  const usersList = Array.from(state.users.values());

  socket.emit("room-joined", {
    room: roomName,
    me: profile,
    isHost: state.hostId === socket.id,
    locked: state.locked,
    onlineCount,
    users: usersList,
  });

  socket.to(roomName).emit("user-connected", {
    socketId: socket.id,
    senderLabel: label,
    color,
    onlineCount,
  });

  emitRoomUsers(roomName, state);
}

function clearPendingForSocket(socket) {
  const pendingRoom = socket.data.pendingRoom;
  if (!pendingRoom || !roomsState.has(pendingRoom)) return;
  const state = roomsState.get(pendingRoom);
  state.pendingRequests.delete(socket.id);
  if (state.users.size > 0) {
    for (const memberId of state.users.keys()) {
      io.to(memberId).emit("join-request-cancelled", { requesterId: socket.id });
    }
  } else if (state.hostId) {
    io.to(state.hostId).emit("join-request-cancelled", { requesterId: socket.id });
  }
  socket.data.pendingRoom = null;
  if (state.users.size === 0 && state.pendingRequests.size === 0) {
    roomsState.delete(pendingRoom);
  }
}

function cleanupUserFromRoom(socket, roomName) {
  const cleanRoom = sanitizeRoomName(roomName);
  if (!cleanRoom || !roomsState.has(cleanRoom)) return;
  const state = roomsState.get(cleanRoom);
  const hadUser = state.users.has(socket.id);
  const removedUser = state.users.get(socket.id);

  state.users.delete(socket.id);
  socket.leave(cleanRoom);
  if (socket.data.room === cleanRoom) {
    socket.data.room = null;
  }

  if (hadUser) {
    const onlineCount = state.users.size;
    if (state.hostId === socket.id) {
      const nextHostEntry = state.users.entries().next().value;
      state.hostId = nextHostEntry ? nextHostEntry[0] : null;
      syncRoomFlags(state);
      if (state.hostId) {
        io.to(state.hostId).emit("host-promoted", { room: cleanRoom });
      }
    }

    socket.to(cleanRoom).emit("stop-typing", {
      socketId: socket.id,
      senderLabel: removedUser?.label || "Someone",
    });
    socket.to(cleanRoom).emit("user-disconnected", {
      socketId: socket.id,
      senderLabel: removedUser?.label || "Someone",
      onlineCount,
    });

    if (state.users.size > 0) {
      emitRoomUsers(cleanRoom, state);
    }
  }

  if (state.users.size === 0 && state.pendingRequests.size === 0) {
    roomsState.delete(cleanRoom);
  }
}

app.use(express.static(path.join(__dirname, "Public")));
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "Public", "index.html"));
});

io.on("connection", (socket) => {
  socket.on("join-room", (input) => {
    const rawRoom = typeof input === "string" ? input : input?.room;
    const roomName = sanitizeRoomName(rawRoom);
    if (!roomName) return;

    const customNickname =
      typeof input === "object" && input !== null ? sanitizeNickname(input.nickname) : "";

    if (socket.data.room && socket.data.room !== roomName) {
      cleanupUserFromRoom(socket, socket.data.room);
    }
    if (socket.data.pendingRoom && socket.data.pendingRoom !== roomName) {
      clearPendingForSocket(socket);
    }

    const state = getRoomState(roomName);

    if (state.users.size === 0 && !state.hostId) {
      state.hostId = socket.id;
      state.locked = true;
      addUserToRoom(socket, state, roomName, customNickname);
      return;
    }

    if (state.users.has(socket.id)) {
      syncRoomFlags(state);
      const me = state.users.get(socket.id);
      socket.emit("room-joined", {
        room: roomName,
        me,
        isHost: state.hostId === socket.id,
        locked: state.locked,
        onlineCount: state.users.size,
        users: Array.from(state.users.values()),
      });
      return;
    }

    if (
      state.locked &&
      (state.users.size > 0 || (state.hostId && io.sockets.sockets.get(state.hostId)))
    ) {
      const requesterLabel = customNickname || `Guest_${socket.id.slice(0, 4)}`;
      socket.data.pendingRoom = roomName;
      state.pendingRequests.set(socket.id, {
        requesterId: socket.id,
        nickname: requesterLabel,
        room: roomName,
      });

      socket.emit("waiting-approval", {
        room: roomName,
        message: "Room is locked. Waiting for approval...",
      });

      const requestPayload = {
        requesterId: socket.id,
        nickname: requesterLabel,
        room: roomName,
      };

      if (state.users.size > 0) {
        for (const memberId of state.users.keys()) {
          io.to(memberId).emit("join-request", requestPayload);
        }
      } else if (state.hostId) {
        io.to(state.hostId).emit("join-request", requestPayload);
      }
      return;
    }

    if (!state.hostId) {
      state.hostId = socket.id;
      state.locked = true;
    }
    addUserToRoom(socket, state, roomName, customNickname);
  });

  socket.on("approve-join", ({ requesterId } = {}) => {
    const roomName = socket.data.room;
    if (!roomName || !roomsState.has(roomName)) return;
    const state = roomsState.get(roomName);
    if (!state.users.has(socket.id)) return;

    const reqInfo = state.pendingRequests.get(requesterId);
    if (!reqInfo) return;
    state.pendingRequests.delete(requesterId);

    io.to(roomName).emit("join-request-resolved", { requesterId });

    const requesterSocket = io.sockets.sockets.get(requesterId);
    if (!requesterSocket) return;

    addUserToRoom(requesterSocket, state, roomName, reqInfo.nickname);
    requesterSocket.emit("join-approved", { room: roomName });
  });

  socket.on("disapprove-join", ({ requesterId } = {}) => {
    const roomName = socket.data.room;
    if (!roomName || !roomsState.has(roomName)) return;
    const state = roomsState.get(roomName);
    if (!state.users.has(socket.id)) return;

    const reqInfo = state.pendingRequests.get(requesterId);
    state.pendingRequests.delete(requesterId);

    io.to(roomName).emit("join-request-resolved", { requesterId });

    const requesterSocket = io.sockets.sockets.get(requesterId);
    if (requesterSocket) {
      requesterSocket.data.pendingRoom = null;
      requesterSocket.emit("join-rejected", {
        room: roomName,
        reason: "Your join request was declined.",
      });
    }

    if (reqInfo && state.users.size === 0 && state.pendingRequests.size === 0) {
      roomsState.delete(roomName);
    }
  });

  socket.on("leave-room", () => {
    clearPendingForSocket(socket);
    if (socket.data.room) {
      cleanupUserFromRoom(socket, socket.data.room);
    }
  });

  socket.on("send-message", (data) => {
    const room = sanitizeRoomName(data?.room || socket.data.room);
    if (!room || socket.data.room !== room) return;

    const rawPayload = data?.payload !== undefined ? data.payload : data?.message;
    if (rawPayload === undefined || rawPayload === null) return;

    const senderProfile = socket.data.profile || {
      id: socket.id,
      label: "User",
      color: "#38bdf8",
    };

    const msgId =
      typeof rawPayload === "object" && typeof rawPayload.id === "string" && rawPayload.id.trim()
        ? rawPayload.id.trim().slice(0, 64)
        : `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const replyTo =
      typeof rawPayload === "object" ? sanitizeReplyTo(rawPayload.replyTo) : null;

    let enrichedPayload = null;

    if (typeof rawPayload === "object" && rawPayload.type === "image") {
      if (!isValidImageDataUrl(rawPayload.image)) return;
      const caption = sanitizeText(rawPayload.caption, 500);
      enrichedPayload = {
        id: msgId,
        type: "image",
        image: rawPayload.image,
        caption,
        replyTo,
        senderId: socket.id,
        senderLabel: senderProfile.label,
        senderColor: senderProfile.color,
      };
    } else {
      const textVal =
        typeof rawPayload === "string"
          ? sanitizeText(rawPayload)
          : sanitizeText(rawPayload.message);
      if (!textVal) return;
      enrichedPayload = {
        id: msgId,
        type: "text",
        message: textVal,
        replyTo,
        senderId: socket.id,
        senderLabel: senderProfile.label,
        senderColor: senderProfile.color,
      };
    }

    socket.to(room).emit("receive-message", {
      room,
      payload: enrichedPayload,
      senderId: socket.id,
      senderLabel: senderProfile.label,
      senderColor: senderProfile.color,
    });
  });

  socket.on("typing", (data) => {
    const room = sanitizeRoomName(data?.room || socket.data.room);
    if (!room || socket.data.room !== room) return;
    const profile = socket.data.profile || { label: "User", color: "#38bdf8" };
    socket.to(room).emit("typing", {
      socketId: socket.id,
      senderLabel: profile.label,
      color: profile.color,
    });
  });

  socket.on("stop-typing", (data) => {
    const room = sanitizeRoomName(data?.room || socket.data.room);
    if (!room || socket.data.room !== room) return;
    const profile = socket.data.profile || { label: "User", color: "#38bdf8" };
    socket.to(room).emit("stop-typing", {
      socketId: socket.id,
      senderLabel: profile.label,
    });
  });

  socket.on("message-delivered", (data) => {
    const room = sanitizeRoomName(data?.room || socket.data.room);
    const messageId = typeof data?.messageId === "string" ? data.messageId.slice(0, 64) : "";
    if (!room || socket.data.room !== room || !messageId) return;
    socket.to(room).emit("message-delivered", {
      messageId,
      socketId: socket.id,
    });
  });

  socket.on("message-seen", (data) => {
    const room = sanitizeRoomName(data?.room || socket.data.room);
    const messageIds = Array.isArray(data?.messageIds)
      ? data.messageIds
          .filter((id) => typeof id === "string" && id.trim().length > 0)
          .map((id) => id.trim().slice(0, 64))
          .slice(0, 100)
      : [];
    if (!room || socket.data.room !== room || messageIds.length === 0) return;
    socket.to(room).emit("message-seen", {
      messageIds,
      socketId: socket.id,
    });
  });

  socket.on("delete-message", (data) => {
    const room = sanitizeRoomName(data?.room || socket.data.room);
    const messageId = typeof data?.messageId === "string" ? data.messageId.slice(0, 64) : "";
    if (!room || socket.data.room !== room || !messageId) return;
    socket.to(room).emit("delete-message", {
      messageId,
      socketId: socket.id,
    });
  });

  socket.on("disconnect", () => {
    clearPendingForSocket(socket);
    const room = socket.data.room;
    if (room) {
      cleanupUserFromRoom(socket, room);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});