const socket = typeof io !== 'undefined' ? io() : null;
let currentRoom = "";
let myProfile = { id: null, label: "You", color: "#38bdf8" };
let selectedImageData = null;
let activeReply = null;
let typingTimeout = null;
let isCurrentlyTyping = false;
const typingUsers = new Map();
const elSeenSet = new Set();
const MAX_IMAGE_SIZE_BYTES = 2 * 1024 * 1024;

function generateMessageId() {
    return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function updateMyBadge() {
    const badge = document.getElementById('my-user-badge');
    if (!badge) return;
    badge.innerText = myProfile.label;
    badge.style.borderColor = myProfile.color;
    badge.style.color = myProfile.color;
}

function requestNotificationPermission() {
    if ('Notification' in window && Notification.permission === 'default') {
        Notification.requestPermission().catch(() => {});
    }
}

function playAlertSound() {
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(740, ctx.currentTime);
        gain.gain.setValueAtTime(0.06, ctx.currentTime);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.12);
    } catch (_) {}
}

function showInAppAlert(text) {
    const alertEl = document.getElementById('in-app-alert');
    if (!alertEl) return;
    alertEl.innerText = text;
    alertEl.classList.remove('hidden');
    clearTimeout(window._alertTimer);
    window._alertTimer = setTimeout(() => {
        alertEl.classList.add('hidden');
    }, 3000);
}

function triggerIncomingNotification(payload, senderLabel = "Someone") {
    const isImage = payload?.type === 'image';
    const bodyText = isImage ? "Sent a photo" : String(payload?.message ?? "");
    const titlePrefix = senderLabel ? `${senderLabel} · Room ${currentRoom || 'Chat'}` : `Room: ${currentRoom || 'Chat'}`;

    playAlertSound();

    if (document.hidden || !document.hasFocus()) {
        if ('Notification' in window && Notification.permission === 'granted') {
            const notif = new Notification(titlePrefix, {
                body: bodyText,
                icon: 'ISC.png'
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

function renderTypingIndicator() {
    const el = document.getElementById('typing-indicator');
    if (!el) return;

    const names = Array.from(typingUsers.values());
    if (names.length === 0) {
        el.classList.add('hidden');
        el.innerText = "";
        return;
    }

    if (names.length === 1) {
        el.innerText = `${names[0]} is typing...`;
    } else if (names.length === 2) {
        el.innerText = `${names[0]} and ${names[1]} are typing...`;
    } else {
        el.innerText = `${names.slice(0, 2).join(', ')} and others are typing...`;
    }
    el.classList.remove('hidden');
}

function emitStopTyping() {
    if (isCurrentlyTyping && socket && currentRoom) {
        socket.emit('stop-typing', { room: currentRoom });
    }
    isCurrentlyTyping = false;
    clearTimeout(typingTimeout);
}

function handleTypingInput() {
    const input = document.getElementById('message-input');
    if (!socket || !currentRoom || input.disabled) return;

    if (!input.value.trim()) {
        emitStopTyping();
        return;
    }

    if (!isCurrentlyTyping) {
        isCurrentlyTyping = true;
        socket.emit('typing', { room: currentRoom });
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
        previewText: String(previewText || "Message").slice(0, 80)
    };
    const bar = document.getElementById('reply-preview-bar');
    const textEl = document.getElementById('reply-preview-text');
    if (bar && textEl) {
        textEl.innerText = `${senderLabel}: ${activeReply.previewText}`;
        bar.classList.remove('hidden');
    }
    document.getElementById('message-input')?.focus();
}

function clearReplyTarget() {
    activeReply = null;
    const bar = document.getElementById('reply-preview-bar');
    const textEl = document.getElementById('reply-preview-text');
    if (bar) bar.classList.add('hidden');
    if (textEl) textEl.innerText = "";
}

function applyMessageDeleted(messageId, emitToRoom = false) {
    if (!messageId) return;
    const msgDiv = document.querySelector(`[data-msg-id="${messageId}"]`);
    if (!msgDiv) return;

    msgDiv.classList.add('msg-deleted');
    msgDiv.innerHTML = `<span class="deleted-label"><i class="fas fa-ban"></i> This message was deleted</span>`;

    if (emitToRoom && socket && currentRoom) {
        socket.emit('delete-message', { room: currentRoom, messageId });
    }
}

function updateMessageStatus(messageId, status) {
    if (!messageId) return;
    const statusEl = document.querySelector(`[data-msg-id="${messageId}"] .msg-status`);
    if (!statusEl) return;

    const currentRank = Number(statusEl.dataset.rank || 1);
    const rankMap = { sent: 1, delivered: 2, seen: 3 };
    const nextRank = rankMap[status] || 1;

    if (nextRank < currentRank) return;

    statusEl.dataset.rank = String(nextRank);
    statusEl.classList.remove('status-sent', 'status-delivered', 'status-seen');

    if (status === 'seen') {
        statusEl.innerText = 'Seen ✓✓';
        statusEl.classList.add('status-seen');
    } else if (status === 'delivered') {
        statusEl.innerText = 'Delivered ✓✓';
        statusEl.classList.add('status-delivered');
    } else {
        statusEl.innerText = 'Sent ✓';
        statusEl.classList.add('status-sent');
    }
}

function notifyMessagesSeen() {
    if (!socket || !currentRoom || document.hidden) return;
    const receivedIds = Array.from(document.querySelectorAll('.msg.received[data-msg-id]'))
        .map((el) => el.getAttribute('data-msg-id'))
        .filter((id) => id && !elSeenSet.has(id));

    if (receivedIds.length > 0) {
        receivedIds.forEach((id) => elSeenSet.add(id));
        socket.emit('message-seen', { room: currentRoom, messageIds: receivedIds });
    }
}

window.addEventListener('focus', notifyMessagesSeen);
document.addEventListener('visibilitychange', () => {
    if (!document.hidden) notifyMessagesSeen();
});

function startChat() {
    const roomInput = document.getElementById('room-input').value.trim();
    const nicknameInput = document.getElementById('nickname-input')?.value.trim() || "";
    if (!roomInput) return alert("Please enter a valid Room ID!");

    currentRoom = roomInput;
    requestNotificationPermission();

    if (socket) {
        socket.emit('join-room', { room: currentRoom, nickname: nicknameInput });
    } else {
        myProfile = {
            id: 'local',
            label: nicknameInput || 'User 1',
            color: '#38bdf8'
        };
        updateMyBadge();
    }

    document.getElementById('room-display').innerText = currentRoom;
    document.getElementById('login-container').classList.add('hidden');
    document.getElementById('chat-container').classList.remove('hidden');

    const msgInput = document.getElementById('message-input');
    msgInput.disabled = false;
    msgInput.placeholder = "Message...";
}

function handleImageSelect(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
        alert("Please select a valid image file.");
        event.target.value = "";
        return;
    }

    if (file.size > MAX_IMAGE_SIZE_BYTES) {
        alert("Image size must be 2MB or less.");
        event.target.value = "";
        return;
    }

    const reader = new FileReader();
    reader.onload = function (e) {
        selectedImageData = e.target.result;
        document.getElementById('image-preview-img').src = selectedImageData;
        document.getElementById('image-preview-name').innerText = file.name;
        document.getElementById('image-preview-bar').classList.remove('hidden');
    };
    reader.readAsDataURL(file);
}

function clearSelectedImage() {
    selectedImageData = null;
    const imgInput = document.getElementById('image-input');
    if (imgInput) imgInput.value = "";
    const previewBar = document.getElementById('image-preview-bar');
    if (previewBar) previewBar.classList.add('hidden');
    const previewImg = document.getElementById('image-preview-img');
    if (previewImg) previewImg.src = "";
}

function sendMessage() {
    const input = document.getElementById('message-input');
    const text = input.value.trim();
    if ((!text && !selectedImageData) || input.disabled) return;

    const id = generateMessageId();
    emitStopTyping();

    const replyTo = activeReply ? { ...activeReply } : null;

    const packet = selectedImageData
        ? {
            id,
            type: 'image',
            image: selectedImageData,
            caption: text,
            replyTo,
            senderLabel: myProfile.label,
            senderColor: myProfile.color
          }
        : {
            id,
            type: 'text',
            message: text,
            replyTo,
            senderLabel: myProfile.label,
            senderColor: myProfile.color
          };

    appendMessage(packet, 'sent');

    if (socket) {
        socket.emit('send-message', { room: currentRoom, payload: packet });
    }

    if (selectedImageData) {
        clearSelectedImage();
    }
    clearReplyTarget();

    input.value = "";
    input.focus();
}

if (socket) {
    socket.on('room-joined', (data) => {
        if (data?.me) {
            myProfile = data.me;
            updateMyBadge();
        }
    });

    socket.on('receive-message', (data) => {
        const raw = data?.payload ? data.payload : data;
        const senderLabel = raw?.senderLabel || data?.senderLabel || "User";
        const senderColor = raw?.senderColor || data?.senderColor || "#38bdf8";

        const packet = {
            id: raw?.id || generateMessageId(),
            type: typeof raw === 'object' && raw?.type === 'image' ? 'image' : 'text',
            image: raw?.image,
            caption: raw?.caption,
            message: typeof raw === 'string' ? raw : raw?.message,
            replyTo: raw?.replyTo || null,
            senderLabel,
            senderColor
        };

        if (data?.senderId && typingUsers.has(data.senderId)) {
            typingUsers.delete(data.senderId);
            renderTypingIndicator();
        }

        appendMessage(packet, 'received');
        triggerIncomingNotification(packet, senderLabel);

        if (socket && currentRoom && packet.id) {
            socket.emit('message-delivered', { room: currentRoom, messageId: packet.id });
            if (!document.hidden && document.hasFocus()) {
                elSeenSet.add(packet.id);
                socket.emit('message-seen', { room: currentRoom, messageIds: [packet.id] });
            }
        }
    });

    socket.on('delete-message', ({ messageId }) => {
        applyMessageDeleted(messageId, false);
    });

    socket.on('typing', ({ socketId, senderLabel = "User" }) => {
        if (!socketId) return;
        typingUsers.set(socketId, senderLabel);
        renderTypingIndicator();
    });

    socket.on('stop-typing', ({ socketId }) => {
        if (!socketId) return;
        typingUsers.delete(socketId);
        renderTypingIndicator();
    });

    socket.on('message-delivered', ({ messageId }) => {
        updateMessageStatus(messageId, 'delivered');
    });

    socket.on('message-seen', ({ messageIds = [] }) => {
        messageIds.forEach((id) => updateMessageStatus(id, 'seen'));
    });

    socket.on('user-connected', (info = {}) => {
        const statusDiv = document.getElementById('connection-status');
        if (statusDiv) {
            const countText = info.onlineCount ? `Connected (${info.onlineCount} online)` : "Connected";
            statusDiv.innerText = info.senderLabel ? `${info.senderLabel} joined · ${countText}` : countText;
            statusDiv.className = "status connected";
        }
        const input = document.getElementById('message-input');
        input.disabled = false;
        input.placeholder = "Message...";
    });

    socket.on('user-disconnected', (info = {}) => {
        if (info.socketId) {
            typingUsers.delete(info.socketId);
            renderTypingIndicator();
        }
        const statusDiv = document.getElementById('connection-status');
        if (statusDiv) {
            const leftLabel = info.senderLabel || "A user";
            const remaining = Number(info.onlineCount ?? 0);
            statusDiv.innerText = remaining > 0 ? `${leftLabel} left (${remaining} online)` : `${leftLabel} left the chat`;
            statusDiv.className = "status disconnected";
        }
    });
}

function appendMessage(packet, type) {
    const chatBox = document.getElementById('chat-box');
    const msgDiv = document.createElement('div');
    msgDiv.classList.add('msg', type);

    const msgId = packet?.id || generateMessageId();
    msgDiv.setAttribute('data-msg-id', msgId);

    const senderLabel = type === 'sent'
        ? `${myProfile.label} (You)`
        : (packet?.senderLabel || "User");
    const senderColor = type === 'sent'
        ? '#e0f2fe'
        : (packet?.senderColor || '#38bdf8');

    const senderHeader = document.createElement('div');
    senderHeader.className = 'msg-sender-tag';
    senderHeader.innerText = senderLabel;
    senderHeader.style.color = senderColor;
    msgDiv.appendChild(senderHeader);

    const isImage = typeof packet === 'object' && packet?.type === 'image' && packet?.image;
    let previewForReply = "Photo";

    if (packet?.replyTo?.previewText) {
        const quoteBox = document.createElement('div');
        quoteBox.className = 'reply-quote';
        const replyPrefix = packet.replyTo.senderLabel ? `${packet.replyTo.senderLabel}: ` : "";
        quoteBox.innerText = `${replyPrefix}${packet.replyTo.previewText}`;
        msgDiv.appendChild(quoteBox);
    }

    if (isImage) {
        const img = document.createElement('img');
        img.src = packet.image;
        img.alt = "Shared image";
        img.className = "chat-image";
        img.onclick = () => window.open(packet.image, "_blank");
        msgDiv.appendChild(img);

        if (packet.caption) {
            const cap = document.createElement('div');
            cap.className = "img-caption";
            cap.innerText = packet.caption;
            msgDiv.appendChild(cap);
            previewForReply = packet.caption;
        }
    } else {
        const textVal = typeof packet === 'object' ? (packet?.message ?? "") : String(packet);
        const textNode = document.createElement('div');
        textNode.innerText = textVal;
        msgDiv.appendChild(textNode);
        previewForReply = textVal || "Message";
    }

    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'msg-actions';

    const replyBtn = document.createElement('button');
    replyBtn.type = 'button';
    replyBtn.className = 'msg-action-btn';
    replyBtn.title = 'Reply';
    replyBtn.innerHTML = '<i class="fas fa-reply"></i>';
    replyBtn.onclick = () => setReplyTarget(msgId, previewForReply, senderLabel);
    actionsDiv.appendChild(replyBtn);

    if (type === 'sent') {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'msg-action-btn delete-btn';
        delBtn.title = 'Delete';
        delBtn.innerHTML = '<i class="fas fa-trash"></i>';
        delBtn.onclick = () => applyMessageDeleted(msgId, true);
        actionsDiv.appendChild(delBtn);

        const statusSpan = document.createElement('span');
        statusSpan.className = 'msg-status status-sent';
        statusSpan.dataset.rank = '1';
        statusSpan.innerText = 'Sent ✓';
        msgDiv.appendChild(statusSpan);
    }

    msgDiv.appendChild(actionsDiv);
    chatBox.appendChild(msgDiv);
    chatBox.scrollTop = chatBox.scrollHeight;
}

function handleKeyPress(event) {
    if (event.key === 'Enter') sendMessage();
}

function leaveChat() {
    emitStopTyping();
    typingUsers.clear();
    renderTypingIndicator();
    clearReplyTarget();
    elSeenSet.clear();
    currentRoom = "";
    clearSelectedImage();

    const chatBox = document.getElementById('chat-box');
    chatBox.innerHTML = '<div id="connection-status" class="status">Waiting for other party to join...</div>';

    document.getElementById('room-input').value = "";
    const nickEl = document.getElementById('nickname-input');
    if (nickEl) nickEl.value = "";
    document.getElementById('message-input').value = "";
    document.getElementById('message-input').disabled = false;

    document.getElementById('chat-container').classList.add('hidden');
    document.getElementById('login-container').classList.remove('hidden');

    window.location.reload();
}

window.onbeforeunload = function () {
    leaveChat();
};