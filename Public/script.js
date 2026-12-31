const socket = typeof io !== "undefined" ? io() : null;

let currentRoom = "";
let myProfile = { id: null, label: "You", color: "#38bdf8", isHost: false };
let roomUsers = [];
let selectedImageData = null;
let activeReply = null;
let typingTimeout = null;
let isCurrentlyTyping = false;

const typingUsers = new Map();
const elSeenSet = new Set();
const joinRequestQueue = [];
let currentJoinRequest = null;

const MAX_IMAGE_SIZE_BYTES = 1.5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
]);

function generateMessageId() {
  return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function updateMyBadge() {
  const badge = document.getElementById("my-user-badge");
  if (!badge) return;
  badge.innerText = myProfile.isHost ? `${myProfile.label} (Host)` : myProfile.label;
  badge.style.borderColor = myProfile.color;
  badge.style.color = myProfile.color;
}

function updateOnlineCountBadge(count) {
  const badge = document.getElementById("online-count-badge");
  if (!badge) return;
  const safeCount = Math.max(1, Number(count) || 1);
  badge.innerText = `${safeCount} online`;
}

function renderOnlineUsersList() {
  const listEl = document.getElementById("online-users-list");
  if (!listEl) return;

  listEl.innerHTML = "";
  const listToRender =
    roomUsers.length > 0
      ? roomUsers
      : [
          {
            id: myProfile.id || "self",
            label: myProfile.label || "You",
            color: myProfile.color || "#38bdf8",
            isHost: Boolean(myProfile.isHost),
          },
        ];

  listToRender.forEach((user) => {
    const li = document.createElement("li");
    li.className = "online-user-item";

    const dot = document.createElement("span");
    dot.className = "online-user-dot";
    dot.style.backgroundColor = user.color || "#38bdf8";

    const nameSpan = document.createElement("span");
    nameSpan.className = "online-user-name";
    nameSpan.innerText = user.label || "User";

    li.appendChild(dot);
    li.appendChild(nameSpan);

    if (user.isHost) {
      const hostTag = document.createElement("span");
      hostTag.className = "online-user-tag host";
      hostTag.innerText = "Host";
      li.appendChild(hostTag);
    }

    if (user.id === myProfile.id) {
      const meTag = document.createElement("span");
      meTag.className = "online-user-tag you";
      meTag.innerText = "You";
      li.appendChild(meTag);
    }

    listEl.appendChild(li);
  });
}

function setRoomUsers(users, count) {
  roomUsers = Array.isArray(users) ? users : [];
  const selfEntry = roomUsers.find((u) => u.id === myProfile.id);
  if (selfEntry) {
    myProfile = {
      ...myProfile,
      label: selfEntry.label,
      color: selfEntry.color,
      isHost: Boolean(selfEntry.isHost),
    };
    updateMyBadge();
  }
  updateOnlineCountBadge(count ?? roomUsers.length ?? 1);
  renderOnlineUsersList();
}

function toggleOnlineUsersPopover(event) {
  if (event) event.stopPropagation();
  const popover = document.getElementById("online-users-popover");
  if (!popover) return;
  const willOpen = popover.classList.contains("hidden");
  if (willOpen) {
    renderOnlineUsersList();
    popover.classList.remove("hidden");
  } else {
    popover.classList.add("hidden");
  }
}

function closeOnlineUsersPopover() {
  document.getElementById("online-users-popover")?.classList.add("hidden");
}

document.addEventListener("click", (event) => {
  const popover = document.getElementById("online-users-popover");
  const badge = document.getElementById("online-count-badge");
  if (!popover || popover.classList.contains("hidden")) return;
  if (popover.contains(event.target) || badge?.contains(event.target)) return;
  closeOnlineUsersPopover();
});

function updateLockBadge(isLocked = true) {
  const badge = document.getElementById("room-lock-badge");
  if (!badge) return;
  badge.innerHTML = isLocked
    ? '<i class="fas fa-lock"></i> Locked'
    : '<i class="fas fa-unlock"></i> Open';
}

function updateStatusBanner(text, stateClass = "") {
  const statusDiv = document.getElementById("connection-status");
  if (!statusDiv) return;
  statusDiv.innerText = text;
  statusDiv.className = stateClass ? `status ${stateClass}` : "status";
}

function requestNotificationPermission() {
  if ("Notification" in window && Notification.permission === "default") {
    Notification.requestPermission().catch(() => {});
  }
}

function showInAppAlert(text) {
  const alertEl = document.getElementById("in-app-alert");
  if (!alertEl) return;
  alertEl.innerText = text;
  alertEl.classList.remove("hidden");
  clearTimeout(window._alertTimer);
  window._alertTimer = setTimeout(() => {
    alertEl.classList.add("hidden");
  }, 3000);
}

function triggerIncomingNotification(payload, senderLabel = "Someone") {
  const isImage = payload?.type === "image";
  const bodyText = isImage ? payload?.caption || "Sent a photo" : String(payload?.message ?? "");
  const titlePrefix = senderLabel
    ? `${senderLabel} · Room ${currentRoom || "Chat"}`
    : `Room: ${currentRoom || "Chat"}`;

  if (document.hidden || !document.hasFocus()) {
    if ("Notification" in window && Notification.permission === "granted") {
      const notif = new Notification(titlePrefix, {
        body: bodyText,
        icon: "ISC.png",
      });
      notif.onclick = () => {
        window.focus();
        notif.close();
      };
    }
  } else {
    showInAppAlert(`${senderLabel}: ${bodyText.slice(0, 60)}`);
  }
}

function renderJoinRequestBanner() {
  const banner = document.getElementById("join-request-banner");
  const textEl = document.getElementById("join-request-text");
  if (!banner || !textEl) return;

  if (!currentJoinRequest && joinRequestQueue.length > 0) {
    currentJoinRequest = joinRequestQueue.shift();
  }

  if (!currentJoinRequest) {
    banner.classList.add("hidden");
    return;
  }

  const extraCount = joinRequestQueue.length > 0 ? ` (+${joinRequestQueue.length} more)` : "";
  textEl.innerText = `${currentJoinRequest.nickname} wants to join${extraCount}`;
  banner.classList.remove("hidden");
}

function enqueueJoinRequest(req) {
  if (!req?.requesterId) return;
  if (joinRequestQueue.some((item) => item.requesterId === req.requesterId)) return;
  if (currentJoinRequest?.requesterId === req.requesterId) return;
  joinRequestQueue.push(req);
  renderJoinRequestBanner();
}

function removeJoinRequestById(requesterId) {
  if (!requesterId) return;
  if (currentJoinRequest?.requesterId === requesterId) {
    currentJoinRequest = null;
  }
  for (let i = joinRequestQueue.length - 1; i >= 0; i -= 1) {
    if (joinRequestQueue[i].requesterId === requesterId) {
      joinRequestQueue.splice(i, 1);
    }
  }
  renderJoinRequestBanner();
}

document.getElementById("approve-join-btn")?.addEventListener("click", () => {
  if (!currentJoinRequest || !socket) return;
  const targetId = currentJoinRequest.requesterId;
  currentJoinRequest = null;
  renderJoinRequestBanner();
  socket.emit("approve-join", { requesterId: targetId });
});

document.getElementById("disapprove-join-btn")?.addEventListener("click", () => {
  if (!currentJoinRequest || !socket) return;
  const targetId = currentJoinRequest.requesterId;
  currentJoinRequest = null;
  renderJoinRequestBanner();
  socket.emit("disapprove-join", { requesterId: targetId });
});

function setWaitingBox(visible, message = "Waiting for approval...") {
  const box = document.getElementById("waiting-approval-box");
  const text = document.getElementById("waiting-approval-text");
  if (!box || !text) return;
  text.innerText = message;
  if (visible) {
    box.classList.remove("hidden");
  } else {
    box.classList.add("hidden");
  }
}

function cancelJoinRequest() {
  if (socket) {
    socket.emit("leave-room");
  }
  setWaitingBox(false);
}

function openImageModal(src, title = "Image Preview") {
  if (!src) return;
  const modal = document.getElementById("image-modal");
  const img = document.getElementById("image-modal-img");
  const titleEl = document.getElementById("image-modal-title");
  const downloadLink = document.getElementById("image-download-link");

  if (!modal || !img || !downloadLink) return;

  img.src = src;
  if (titleEl) titleEl.innerText = title;

  const mimeMatch = src.match(/^data:image\/([a-zA-Z0-9+]+);base64,/);
  const ext = mimeMatch ? mimeMatch[1].replace("jpeg", "jpg") : "png";
  downloadLink.href = src;
  downloadLink.download = `chat-image-${Date.now()}.${ext}`;

  modal.classList.remove("hidden");
}

function closeImageModal(event) {
  if (event && event.target && event.target.id !== "image-modal") return;
  const modal = document.getElementById("image-modal");
  const img = document.getElementById("image-modal-img");
  if (modal) modal.classList.add("hidden");
  if (img) img.src = "";
}

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeImageModal();
    closeOnlineUsersPopover();
  }
});

function renderTypingIndicator() {
  const el = document.getElementById("typing-indicator");
  if (!el) return;
  const names = Array.from(typingUsers.values());
  if (names.length === 0) {
    el.classList.add("hidden");
    el.innerText = "";
    return;
  }
  if (names.length === 1) {
    el.innerText = `${names[0]} is typing...`;
  } else if (names.length === 2) {
    el.innerText = `${names[0]} and ${names[1]} are typing...`;
  } else {
    el.innerText = `${names.slice(0, 2).join(", ")} and others are typing...`;
  }
  el.classList.remove("hidden");
}

function emitStopTyping() {
  if (isCurrentlyTyping && socket && currentRoom) {
    socket.emit("stop-typing", { room: currentRoom });
  }
  isCurrentlyTyping = false;
  clearTimeout(typingTimeout);
}

function handleTypingInput() {
  const input = document.getElementById("message-input");
  if (!socket || !currentRoom || !input || input.disabled) return;
  if (!input.value.trim()) {
    emitStopTyping();
    return;
  }
  if (!isCurrentlyTyping) {
    isCurrentlyTyping = true;
    socket.emit("typing", { room: currentRoom });
  }
  clearTimeout(typingTimeout);
  typingTimeout = setTimeout(() => {
    emitStopTyping();
  }, 1200);
}

function setReplyTarget(messageId, previewText, senderLabel = "Message") {
  if (!messageId) return;
  activeReply = {
    id: messageId,
    senderLabel,
    previewText: String(previewText || "Message").slice(0, 80),
  };
  const bar = document.getElementById("reply-preview-bar");
  const textEl = document.getElementById("reply-preview-text");
  if (bar && textEl) {
    textEl.innerText = `${senderLabel}: ${activeReply.previewText}`;
    bar.classList.remove("hidden");
  }
  document.getElementById("message-input")?.focus();
}

function clearReplyTarget() {
  activeReply = null;
  const bar = document.getElementById("reply-preview-bar");
  const textEl = document.getElementById("reply-preview-text");
  if (bar) bar.classList.add("hidden");
  if (textEl) textEl.innerText = "";
}

function applyMessageDeleted(messageId, emitToRoom = false) {
  if (!messageId) return;
  const msgDiv = document.querySelector(`[data-msg-id="${CSS.escape(messageId)}"]`);
  if (!msgDiv) return;
  msgDiv.classList.add("msg-deleted");
  msgDiv.innerHTML = `<span class="deleted-label"><i class="fas fa-ban"></i> This message was deleted</span>`;
  if (emitToRoom && socket && currentRoom) {
    socket.emit("delete-message", { room: currentRoom, messageId });
  }
}

function updateMessageStatus(messageId, status) {
  if (!messageId) return;
  const statusEl = document.querySelector(
    `[data-msg-id="${CSS.escape(messageId)}"] .msg-status`
  );
  if (!statusEl) return;
  const currentRank = Number(statusEl.dataset.rank || 1);
  const rankMap = { sent: 1, delivered: 2, seen: 3 };
  const nextRank = rankMap[status] || 1;
  if (nextRank < currentRank) return;

  statusEl.dataset.rank = String(nextRank);
  statusEl.classList.remove("status-sent", "status-delivered", "status-seen");
  if (status === "seen") {
    statusEl.innerText = "Seen ✓✓";
    statusEl.classList.add("status-seen");
  } else if (status === "delivered") {
    statusEl.innerText = "Delivered ✓✓";
    statusEl.classList.add("status-delivered");
  } else {
    statusEl.innerText = "Sent ✓";
    statusEl.classList.add("status-sent");
  }
}

function notifyMessagesSeen() {
  if (!socket || !currentRoom || document.hidden) return;
  const receivedIds = Array.from(document.querySelectorAll(".msg.received[data-msg-id]"))
    .map((el) => el.getAttribute("data-msg-id"))
    .filter((id) => id && !elSeenSet.has(id));
  if (receivedIds.length > 0) {
    receivedIds.forEach((id) => elSeenSet.add(id));
    socket.emit("message-seen", { room: currentRoom, messageIds: receivedIds });
  }
}

window.addEventListener("focus", notifyMessagesSeen);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) notifyMessagesSeen();
});

function enterChatScreen(roomName) {
  const roomDisplay = document.getElementById("room-display");
  if (roomDisplay) roomDisplay.innerText = roomName;

  setWaitingBox(false);
  document.getElementById("login-container")?.classList.add("hidden");
  document.getElementById("chat-container")?.classList.remove("hidden");

  const msgInput = document.getElementById("message-input");
  if (msgInput) {
    msgInput.disabled = false;
    msgInput.placeholder = "Message...";
    msgInput.focus();
  }
}

function startChat() {
  const roomInput = document.getElementById("room-input")?.value.trim() || "";
  const nicknameInput = document.getElementById("nickname-input")?.value.trim() || "";
  if (!roomInput) {
    alert("Please enter a valid Room ID!");
    return;
  }

  const targetRoom = roomInput.slice(0, 50);
  typingUsers.clear();
  elSeenSet.clear();
  joinRequestQueue.length = 0;
  currentJoinRequest = null;
  roomUsers = [];
  renderTypingIndicator();
  renderJoinRequestBanner();
  closeOnlineUsersPopover();
  clearReplyTarget();
  clearSelectedImage();

  requestNotificationPermission();

  if (socket) {
    socket.emit("join-room", { room: targetRoom, nickname: nicknameInput });
  } else {
    currentRoom = targetRoom;
    myProfile = {
      id: "local",
      label: nicknameInput || "User 1",
      color: "#38bdf8",
      isHost: true,
    };
    updateMyBadge();
    setRoomUsers([myProfile], 1);
    updateLockBadge(true);
    enterChatScreen(targetRoom);
  }
}

function handleImageSelect(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;

  if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
    alert("Please select a PNG, JPEG, GIF, or WebP image.");
    event.target.value = "";
    return;
  }

  if (file.size > MAX_IMAGE_SIZE_BYTES) {
    alert("Image size must be 1.5MB or less.");
    event.target.value = "";
    return;
  }

  const reader = new FileReader();
  reader.onload = function (e) {
    selectedImageData = e.target.result;
    const previewImg = document.getElementById("image-preview-img");
    const previewName = document.getElementById("image-preview-name");
    const previewBar = document.getElementById("image-preview-bar");
    if (previewImg) previewImg.src = selectedImageData;
    if (previewName) previewName.innerText = file.name;
    if (previewBar) previewBar.classList.remove("hidden");
  };
  reader.readAsDataURL(file);
}

function clearSelectedImage() {
  selectedImageData = null;
  const imgInput = document.getElementById("image-input");
  if (imgInput) imgInput.value = "";
  const previewBar = document.getElementById("image-preview-bar");
  if (previewBar) previewBar.classList.add("hidden");
  const previewImg = document.getElementById("image-preview-img");
  if (previewImg) previewImg.src = "";
  const previewName = document.getElementById("image-preview-name");
  if (previewName) previewName.innerText = "";
}

function sendMessage() {
  const input = document.getElementById("message-input");
  if (!input || input.disabled) return;

  const text = input.value.trim().slice(0, 2000);
  if (!text && !selectedImageData) return;

  const id = generateMessageId();
  emitStopTyping();
  const replyTo = activeReply ? { ...activeReply } : null;

  const packet = selectedImageData
    ? {
        id,
        type: "image",
        image: selectedImageData,
        caption: text.slice(0, 500),
        replyTo,
        senderLabel: myProfile.label,
        senderColor: myProfile.color,
      }
    : {
        id,
        type: "text",
        message: text,
        replyTo,
        senderLabel: myProfile.label,
        senderColor: myProfile.color,
      };

  appendMessage(packet, "sent");

  if (socket && currentRoom) {
    socket.emit("send-message", { room: currentRoom, payload: packet });
  }

  if (selectedImageData) {
    clearSelectedImage();
  }
  clearReplyTarget();
  input.value = "";
  input.focus();
}

if (socket) {
  socket.on("waiting-approval", (info = {}) => {
    setWaitingBox(true, info.message || "Room is locked. Waiting for approval...");
  });

  socket.on("join-request", (req) => {
    enqueueJoinRequest(req);
  });

  socket.on("join-request-cancelled", ({ requesterId }) => {
    removeJoinRequestById(requesterId);
  });

  socket.on("join-request-resolved", ({ requesterId }) => {
    removeJoinRequestById(requesterId);
  });

  socket.on("join-rejected", (info = {}) => {
    setWaitingBox(false);
    alert(info.reason || "Your join request was declined.");
  });

  socket.on("host-promoted", () => {
    myProfile.isHost = true;
    updateMyBadge();
    renderOnlineUsersList();
    showInAppAlert("You are now the room host.");
  });

  socket.on("room-joined", (data) => {
    currentRoom = data?.room || currentRoom;
    if (data?.me) {
      myProfile = {
        ...data.me,
        isHost: Boolean(data?.isHost ?? data.me.isHost),
      };
      updateMyBadge();
    }

    const count = Number(data?.onlineCount ?? data?.users?.length ?? 1);
    setRoomUsers(data?.users || [], count);
    updateLockBadge(Boolean(data?.locked ?? true));
    enterChatScreen(currentRoom);

    const others = Array.isArray(data?.users)
      ? data.users.filter((u) => u.id !== myProfile.id).map((u) => u.label)
      : [];

    if (others.length > 0) {
      updateStatusBanner(
        `Connected (${count} online) · With ${others.slice(0, 3).join(", ")}`,
        "connected"
      );
    } else if (myProfile.isHost) {
      updateStatusBanner("Room created & locked. Waiting for others to request...", "");
    } else {
      updateStatusBanner("Waiting for other party to join...", "");
    }
  });

  socket.on("room-users", (data = {}) => {
    if (data.room && currentRoom && data.room !== currentRoom) return;
    setRoomUsers(data.users || [], data.onlineCount);
  });

  socket.on("receive-message", (data) => {
    const raw = data?.payload ? data.payload : data;
    const senderLabel = raw?.senderLabel || data?.senderLabel || "User";
    const senderColor = raw?.senderColor || data?.senderColor || "#38bdf8";
    const packet = {
      id: raw?.id || generateMessageId(),
      type: typeof raw === "object" && raw?.type === "image" ? "image" : "text",
      image: raw?.image,
      caption: raw?.caption,
      message: typeof raw === "string" ? raw : raw?.message,
      replyTo: raw?.replyTo || null,
      senderLabel,
      senderColor,
    };

    if (data?.senderId && typingUsers.has(data.senderId)) {
      typingUsers.delete(data.senderId);
      renderTypingIndicator();
    }

    appendMessage(packet, "received");
    triggerIncomingNotification(packet, senderLabel);

    if (socket && currentRoom && packet.id) {
      socket.emit("message-delivered", { room: currentRoom, messageId: packet.id });
      if (!document.hidden && document.hasFocus()) {
        elSeenSet.add(packet.id);
        socket.emit("message-seen", { room: currentRoom, messageIds: [packet.id] });
      }
    }
  });

  socket.on("delete-message", ({ messageId }) => {
    applyMessageDeleted(messageId, false);
  });

  socket.on("typing", ({ socketId, senderLabel = "User" }) => {
    if (!socketId) return;
    typingUsers.set(socketId, senderLabel);
    renderTypingIndicator();
  });

  socket.on("stop-typing", ({ socketId }) => {
    if (!socketId) return;
    typingUsers.delete(socketId);
    renderTypingIndicator();
  });

  socket.on("message-delivered", ({ messageId }) => {
    updateMessageStatus(messageId, "delivered");
  });

  socket.on("message-seen", ({ messageIds = [] }) => {
    messageIds.forEach((id) => updateMessageStatus(id, "seen"));
  });

  socket.on("user-connected", (info = {}) => {
    const count = Number(info.onlineCount || 1);
    updateOnlineCountBadge(count);
    const msg = info.senderLabel
      ? `${info.senderLabel} joined · Connected (${count} online)`
      : `Connected (${count} online)`;
    updateStatusBanner(msg, "connected");
    const input = document.getElementById("message-input");
    if (input) {
      input.disabled = false;
      input.placeholder = "Message...";
    }
  });

  socket.on("user-disconnected", (info = {}) => {
    if (info.socketId) {
      typingUsers.delete(info.socketId);
      renderTypingIndicator();
    }
    const leftLabel = info.senderLabel || "A user";
    const remaining = Math.max(0, Number(info.onlineCount ?? 0));
    updateOnlineCountBadge(Math.max(1, remaining));
    const msg =
      remaining > 0
        ? `${leftLabel} left (${remaining} online)`
        : `${leftLabel} left the chat`;
    updateStatusBanner(msg, "disconnected");
  });
}

function appendMessage(packet, type) {
  const chatBox = document.getElementById("chat-box");
  if (!chatBox) return;

  const msgDiv = document.createElement("div");
  msgDiv.classList.add("msg", type);
  const msgId = packet?.id || generateMessageId();
  msgDiv.setAttribute("data-msg-id", msgId);

  const rawSenderName = packet?.senderLabel || myProfile.label || "User";
  const senderTagText = type === "sent" ? `${myProfile.label} (You)` : rawSenderName;
  const senderColor = type === "sent" ? "#e0f2fe" : packet?.senderColor || "#38bdf8";

  const senderHeader = document.createElement("div");
  senderHeader.className = "msg-sender-tag";
  senderHeader.innerText = senderTagText;
  senderHeader.style.color = senderColor;
  msgDiv.appendChild(senderHeader);

  const isImage = typeof packet === "object" && packet?.type === "image" && packet?.image;
  let previewForReply = "Photo";

  if (packet?.replyTo?.previewText) {
    const quoteBox = document.createElement("div");
    quoteBox.className = "reply-quote";
    const replyPrefix = packet.replyTo.senderLabel ? `${packet.replyTo.senderLabel}: ` : "";
    quoteBox.innerText = `${replyPrefix}${packet.replyTo.previewText}`;
    msgDiv.appendChild(quoteBox);
  }

  if (isImage) {
    const img = document.createElement("img");
    img.src = packet.image;
    img.alt = packet.caption || "Shared image";
    img.className = "chat-image";
    img.onclick = () =>
      openImageModal(packet.image, packet.caption || `Image from ${rawSenderName}`);
    msgDiv.appendChild(img);

    if (packet.caption) {
      const cap = document.createElement("div");
      cap.className = "img-caption";
      cap.innerText = packet.caption;
      msgDiv.appendChild(cap);
      previewForReply = packet.caption;
    }
  } else {
    const textVal = typeof packet === "object" ? packet?.message ?? "" : String(packet);
    const textNode = document.createElement("div");
    textNode.innerText = textVal;
    msgDiv.appendChild(textNode);
    previewForReply = textVal || "Message";
  }

  const actionsDiv = document.createElement("div");
  actionsDiv.className = "msg-actions";

  const replyBtn = document.createElement("button");
  replyBtn.type = "button";
  replyBtn.className = "msg-action-btn";
  replyBtn.title = "Reply";
  replyBtn.innerHTML = '<i class="fas fa-reply"></i>';
  replyBtn.onclick = () => setReplyTarget(msgId, previewForReply, rawSenderName);
  actionsDiv.appendChild(replyBtn);

  if (type === "sent") {
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "msg-action-btn delete-btn";
    delBtn.title = "Delete";
    delBtn.innerHTML = '<i class="fas fa-trash"></i>';
    delBtn.onclick = () => applyMessageDeleted(msgId, true);
    actionsDiv.appendChild(delBtn);

    const statusSpan = document.createElement("span");
    statusSpan.className = "msg-status status-sent";
    statusSpan.dataset.rank = "1";
    statusSpan.innerText = "Sent ✓";
    msgDiv.appendChild(statusSpan);
  }

  msgDiv.appendChild(actionsDiv);
  chatBox.appendChild(msgDiv);
  chatBox.scrollTop = chatBox.scrollHeight;
}

function handleKeyPress(event) {
  if (event.key === "Enter") sendMessage();
}

function leaveChat() {
  if (socket && currentRoom) {
    socket.emit("leave-room");
  }
  emitStopTyping();
  typingUsers.clear();
  joinRequestQueue.length = 0;
  currentJoinRequest = null;
  roomUsers = [];
  renderTypingIndicator();
  renderJoinRequestBanner();
  closeOnlineUsersPopover();
  clearReplyTarget();
  elSeenSet.clear();
  clearSelectedImage();
  setWaitingBox(false);
  closeImageModal();
  currentRoom = "";
  myProfile = { id: socket?.id || null, label: "You", color: "#38bdf8", isHost: false };

  const chatBox = document.getElementById("chat-box");
  if (chatBox) {
    chatBox.innerHTML = '<div id="connection-status" class="status">Waiting for other party to join...</div>';
  }

  const roomInput = document.getElementById("room-input");
  if (roomInput) roomInput.value = "";

  const nickEl = document.getElementById("nickname-input");
  if (nickEl) nickEl.value = "";

  const msgInput = document.getElementById("message-input");
  if (msgInput) {
    msgInput.value = "";
    msgInput.disabled = false;
  }

  document.getElementById("chat-container")?.classList.add("hidden");
  document.getElementById("login-container")?.classList.remove("hidden");
}

window.addEventListener("beforeunload", () => {
  if (socket && (currentRoom || document.getElementById("waiting-approval-box")?.classList.contains("hidden") === false)) {
    socket.emit("leave-room");
  }
});