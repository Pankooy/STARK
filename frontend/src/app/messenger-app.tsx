"use client";

import { AnimatePresence, motion } from "motion/react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent } from "react";

const API = (process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000").replace(/\/$/, "");

type User = {
  id: number;
  username: string;
  display_name: string;
  email?: string;
  bio?: string | null;
  status?: string;
  avatar_url?: string | null;
};
type Chat = { id: number; title: string; chat_type: string; peer_id?: number | null; peer_username?: string | null };
type Message = {
  id: number;
  chat_id: number;
  sender_id: number;
  sender_name: string;
  body: string;
  created_at: string;
  reactions: MessageReaction[];
  edited?: boolean;
  deleted_for_all?: boolean;
  pinned?: boolean;
  reply_to_id?: number | null;
  attachment_url?: string | null;
  attachment_name?: string | null;
  attachment_type?: string | null;
  attachment_size?: number | null;
};
type MessageReaction = { emoji: string; count: number; reacted: boolean };
type AppSettings = {
  theme: "dark" | "light";
  textSize: "small" | "medium" | "large";
  enterToSend: boolean;
  desktopNotifications: boolean;
  messagePreview: boolean;
};
type CallMode = "audio" | "video";
type ActiveCall = {
  id: string;
  chatId: number;
  peerId: number;
  peerName: string;
  mode: CallMode;
};
type IncomingCall = ActiveCall;

const DEFAULT_SETTINGS: AppSettings = {
  theme: "dark",
  textSize: "medium",
  enterToSend: true,
  desktopNotifications: false,
  messagePreview: true,
};
const REACTION_EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "🔥"];
let cachedSettings: AppSettings | null = null;

class ApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

function subscribeToken(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener("stark-token-change", onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener("stark-token-change", onChange);
  };
}

function subscribeHydration() {
  return () => {};
}

function getToken() {
  return localStorage.getItem("stark_token");
}

function setStoredToken(token: string | null) {
  if (token) localStorage.setItem("stark_token", token);
  else localStorage.removeItem("stark_token");
  window.dispatchEvent(new Event("stark-token-change"));
}

function upsertMessage(current: Message[], incoming: Message) {
  if (current.some(message => message.id === incoming.id)) return current;
  return [...current, { ...incoming, reactions: incoming.reactions || [] }].sort((a, b) => a.id - b.id);
}

function getSettingsSnapshot(): AppSettings {
  if (typeof window === "undefined") return DEFAULT_SETTINGS;
  if (cachedSettings) return cachedSettings;
  try {
    const stored = JSON.parse(localStorage.getItem("stark_settings") || "{}") as Partial<AppSettings>;
    cachedSettings = {
      ...DEFAULT_SETTINGS,
      ...stored,
      theme: stored.theme === "light" || (!stored.theme && localStorage.getItem("stark_theme") === "light")
        ? "light"
        : "dark",
      textSize: ["small", "medium", "large"].includes(stored.textSize || "")
        ? stored.textSize as AppSettings["textSize"]
        : "medium",
      enterToSend: typeof stored.enterToSend === "boolean" ? stored.enterToSend : DEFAULT_SETTINGS.enterToSend,
      desktopNotifications: typeof stored.desktopNotifications === "boolean"
        ? stored.desktopNotifications
        : DEFAULT_SETTINGS.desktopNotifications,
      messagePreview: typeof stored.messagePreview === "boolean"
        ? stored.messagePreview
        : DEFAULT_SETTINGS.messagePreview,
    };
  } catch {
    cachedSettings = DEFAULT_SETTINGS;
  }
  return cachedSettings;
}

function subscribeSettings(onChange: () => void) {
  const update = () => {
    cachedSettings = null;
    onChange();
  };
  window.addEventListener("storage", update);
  window.addEventListener("stark-settings-change", update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener("stark-settings-change", update);
  };
}

async function responseError(response: Response) {
  const body = await response.json().catch(() => null);
  if (typeof body?.detail === "string") return new ApiError(response.status, body.detail);
  if (Array.isArray(body?.detail) && typeof body.detail[0]?.msg === "string") {
    return new ApiError(response.status, body.detail[0].msg);
  }
  return new ApiError(response.status, `Ошибка сервера (${response.status})`);
}

export default function MessengerApp() {
  const hydrated = useSyncExternalStore(subscribeHydration, () => true, () => false);
  const token = useSyncExternalStore(subscribeToken, getToken, () => null);
  const appSettings = useSyncExternalStore(subscribeSettings, getSettingsSnapshot, () => DEFAULT_SETTINGS);
  const pathname = usePathname();
  const router = useRouter();
  const [me, setMe] = useState<User | null>(null);
  const [mode, setMode] = useState<"login" | "register">("login");
  const [formError, setFormError] = useState("");
  const [pageError, setPageError] = useState("");
  const [chats, setChats] = useState<Chat[]>([]);
  const [activeChat, setActiveChat] = useState<Chat | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [reactionMenuFor, setReactionMenuFor] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [chatFilter, setChatFilter] = useState("");
  const [contactQuery, setContactQuery] = useState("");
  const [users, setUsers] = useState<User[]>([]);
  const [usersQuery, setUsersQuery] = useState("");
  const [mobileListOpen, setMobileListOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [editingMessageId, setEditingMessageId] = useState<number | null>(null);
  const [messageSearch, setMessageSearch] = useState("");
  const [messageSearchResults, setMessageSearchResults] = useState<Message[]>([]);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState("");
  const [profileSaved, setProfileSaved] = useState(false);
  const [settingsError, setSettingsError] = useState("");
  const [callPhase, setCallPhase] = useState<"idle" | "incoming" | "calling" | "connecting" | "active">("idle");
  const [incomingCall, setIncomingCall] = useState<IncomingCall | null>(null);
  const [activeCall, setActiveCall] = useState<ActiveCall | null>(null);
  const [callError, setCallError] = useState("");
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [microphoneEnabled, setMicrophoneEnabled] = useState(true);
  const [cameraEnabled, setCameraEnabled] = useState(true);
  const socketRef = useRef<WebSocket | null>(null);
  const callSocketRef = useRef<WebSocket | null>(null);
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const activeCallRef = useRef<ActiveCall | null>(null);
  const callPhaseRef = useRef(callPhase);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const localStreamRef = useRef<MediaStream | null>(null);
  const callTimeoutRef = useRef<number | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);
  const settingsRef = useRef(appSettings);
  const notificationAvailable = hydrated
    && typeof window !== "undefined"
    && "Notification" in window
    && Notification.permission === "granted";

  const authHeaders = useCallback(() => ({
    Authorization: `Bearer ${token}`,
  }), [token]);

  const updateSettings = useCallback((updates: Partial<AppSettings>) => {
    const next = { ...getSettingsSnapshot(), ...updates };
    cachedSettings = next;
    localStorage.setItem("stark_settings", JSON.stringify(next));
    window.dispatchEvent(new Event("stark-settings-change"));
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = appSettings.theme;
    document.documentElement.dataset.textSize = appSettings.textSize;
  }, [appSettings.theme, appSettings.textSize]);

  useEffect(() => {
    settingsRef.current = appSettings;
    callPhaseRef.current = callPhase;
  }, [appSettings, callPhase]);

  const sendCallSignal = useCallback((payload: Record<string, unknown>) => {
    const socket = callSocketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setCallError("Нет соединения для сигнализации. Попробуйте ещё раз.");
      return false;
    }
    socket.send(JSON.stringify(payload));
    return true;
  }, []);

  const cleanupCall = useCallback(() => {
    if (callTimeoutRef.current !== null) window.clearTimeout(callTimeoutRef.current);
    callTimeoutRef.current = null;
    peerConnectionRef.current?.close();
    peerConnectionRef.current = null;
    localStreamRef.current?.getTracks().forEach(track => track.stop());
    localStreamRef.current = null;
    pendingIceRef.current = [];
    activeCallRef.current = null;
    callPhaseRef.current = "idle";
    setLocalStream(null);
    setRemoteStream(null);
    setIncomingCall(null);
    setActiveCall(null);
    setCallPhase("idle");
    setMicrophoneEnabled(true);
    setCameraEnabled(true);
  }, []);

  const createPeerConnection = useCallback(async (call: ActiveCall) => {
    const response = await fetch(`${API}/api/calls/ice-servers`, {
      headers: authHeaders(),
    });
    if (!response.ok) throw await responseError(response);
    const config = await response.json() as { ice_servers: RTCIceServer[] };
    const peer = new RTCPeerConnection({ iceServers: config.ice_servers });
    peerConnectionRef.current = peer;
    const localStream = localStreamRef.current;
    if (localStream) localStream.getTracks().forEach(track => peer.addTrack(track, localStream));
    peer.onicecandidate = event => {
      if (event.candidate) {
        sendCallSignal({
          type: "call:ice",
          chat_id: call.chatId,
          call_id: call.id,
          to_user_id: call.peerId,
          candidate: event.candidate.toJSON(),
        });
      }
    };
    peer.ontrack = event => {
      const stream = event.streams[0] || new MediaStream([event.track]);
      setRemoteStream(stream);
    };
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === "connected") {
        if (callTimeoutRef.current !== null) window.clearTimeout(callTimeoutRef.current);
        callTimeoutRef.current = null;
        callPhaseRef.current = "active";
        setCallPhase("active");
      } else if (peer.connectionState === "failed") {
        setCallError("Не удалось установить соединение. Проверьте сеть и TURN-сервер.");
        sendCallSignal({
          type: "call:end",
          chat_id: call.chatId,
          call_id: call.id,
          to_user_id: call.peerId,
        });
        cleanupCall();
      }
    };
    return peer;
  }, [authHeaders, cleanupCall, sendCallSignal]);

  const handleCallMessage = useCallback(async (event: MessageEvent) => {
    try {
      const payload = JSON.parse(event.data) as Record<string, unknown>;
      if (payload.type === "notification:message") {
        if (
          document.hidden
          && settingsRef.current.desktopNotifications
          && "Notification" in window
          && Notification.permission === "granted"
        ) {
          const sender = typeof payload.sender_name === "string" ? payload.sender_name : "Новое сообщение";
          const body = settingsRef.current.messagePreview && typeof payload.body === "string"
            ? payload.body
            : "Вам пришло новое сообщение";
          new Notification(sender, { body });
        }
        return;
      }

      const eventType = payload.type;
      const callId = typeof payload.call_id === "string" ? payload.call_id : "";
      const chatId = typeof payload.chat_id === "number" ? payload.chat_id : 0;
      const fromUserId = typeof payload.from_user_id === "number" ? payload.from_user_id : 0;
      const fromName = typeof payload.from_name === "string" ? payload.from_name : "Контакт";

      if (eventType === "call:invite") {
        if (callPhaseRef.current !== "idle") {
          sendCallSignal({
            type: "call:busy",
            chat_id: chatId,
            call_id: callId,
            to_user_id: fromUserId,
          });
          return;
        }
        const mode = payload.mode === "video" ? "video" : "audio";
        const incoming: IncomingCall = {
          id: callId,
          chatId,
          peerId: fromUserId,
          peerName: fromName,
          mode,
        };
        setCallError("");
        callPhaseRef.current = "incoming";
        setIncomingCall(incoming);
        setCallPhase("incoming");
        return;
      }

      if (eventType === "call:error") {
        setCallError(typeof payload.message === "string" ? payload.message : "Ошибка сигнализации");
        return;
      }

      const currentCall = activeCallRef.current;
      if (!currentCall || currentCall.id !== callId) return;

      if (eventType === "call:accept") {
        if (callTimeoutRef.current !== null) window.clearTimeout(callTimeoutRef.current);
        callTimeoutRef.current = null;
        callPhaseRef.current = "connecting";
        setCallPhase("connecting");
        const peer = await createPeerConnection(currentCall);
        const offer = await peer.createOffer();
        await peer.setLocalDescription(offer);
        sendCallSignal({
          type: "call:offer",
          chat_id: currentCall.chatId,
          call_id: currentCall.id,
          to_user_id: currentCall.peerId,
          description: peer.localDescription?.toJSON(),
        });
      } else if (eventType === "call:offer") {
        const peer = peerConnectionRef.current;
        if (!peer || typeof payload.description !== "object" || payload.description === null) return;
        await peer.setRemoteDescription(payload.description as RTCSessionDescriptionInit);
        for (const candidate of pendingIceRef.current.splice(0)) {
          await peer.addIceCandidate(candidate);
        }
        const answer = await peer.createAnswer();
        await peer.setLocalDescription(answer);
        sendCallSignal({
          type: "call:answer",
          chat_id: currentCall.chatId,
          call_id: currentCall.id,
          to_user_id: currentCall.peerId,
          description: peer.localDescription?.toJSON(),
        });
      } else if (eventType === "call:answer") {
        const peer = peerConnectionRef.current;
        if (!peer || typeof payload.description !== "object" || payload.description === null) return;
        await peer.setRemoteDescription(payload.description as RTCSessionDescriptionInit);
        for (const candidate of pendingIceRef.current.splice(0)) {
          await peer.addIceCandidate(candidate);
        }
      } else if (eventType === "call:ice") {
        const peer = peerConnectionRef.current;
        if (typeof payload.candidate !== "object" || payload.candidate === null) return;
        const candidate = payload.candidate as RTCIceCandidateInit;
        if (!peer || !peer.remoteDescription) pendingIceRef.current.push(candidate);
        else await peer.addIceCandidate(candidate);
      } else if (eventType === "call:reject" || eventType === "call:busy" || eventType === "call:unavailable") {
        const message = eventType === "call:reject"
          ? `${currentCall.peerName} отклонил(а) звонок`
          : eventType === "call:busy" ? `${currentCall.peerName} сейчас занят(а)` : "Пользователь сейчас недоступен";
        cleanupCall();
        setCallError(message);
      } else if (eventType === "call:end") {
        cleanupCall();
      }
    } catch (error) {
      setCallError(error instanceof Error ? error.message : "Ошибка во время звонка");
      cleanupCall();
    }
  }, [cleanupCall, createPeerConnection, sendCallSignal]);

  const loadChats = useCallback(async (signal?: AbortSignal) => {
    if (!token) return;
    const response = await fetch(`${API}/api/chats`, { headers: authHeaders(), signal });
    if (!response.ok) {
      if (response.status === 401) setStoredToken(null);
      throw await responseError(response);
    }
    const items: Chat[] = await response.json();
    setChats(items);
    setActiveChat(current => {
      if (!current) return items[0] || null;
      const updated = items.find(chat => chat.id === current.id);
      if (!updated) return items[0] || null;
      if (
        updated.title === current.title
        && updated.chat_type === current.chat_type
        && updated.peer_username === current.peer_username
      ) return current;
      return updated;
    });
  }, [authHeaders, token]);

  useEffect(() => {
    if (!token) return;

    const controller = new AbortController();
    async function loadAccount() {
      try {
        const [profileResponse] = await Promise.all([
          fetch(`${API}/api/me`, { headers: authHeaders(), signal: controller.signal }),
          loadChats(controller.signal),
        ]);
        if (!profileResponse.ok) throw await responseError(profileResponse);
        setMe(await profileResponse.json());
        setPageError("");
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) setStoredToken(null);
        else setPageError(error instanceof Error ? error.message : "Не удалось загрузить аккаунт");
      }
    }
    void loadAccount();
    return () => controller.abort();
  }, [authHeaders, loadChats, token]);

  useEffect(() => {
    if (!token) {
      callSocketRef.current?.close();
      callSocketRef.current = null;
      return;
    }

    let stopped = false;
    let retryTimer = 0;
    const connect = () => {
      if (stopped) return;
      const websocketUrl = new URL(`${API.replace(/^http/, "ws")}/api/ws/calls`);
      websocketUrl.searchParams.set("token", token);
      const socket = new WebSocket(websocketUrl);
      callSocketRef.current = socket;
      socket.onmessage = event => void handleCallMessage(event);
      socket.onclose = event => {
        if (callSocketRef.current === socket) callSocketRef.current = null;
        if (event.code === 1008) {
          setStoredToken(null);
          return;
        }
        if (!stopped) retryTimer = window.setTimeout(connect, 2000);
      };
    };
    connect();
    return () => {
      stopped = true;
      window.clearTimeout(retryTimer);
      callSocketRef.current?.close();
      callSocketRef.current = null;
      cleanupCall();
    };
  }, [cleanupCall, handleCallMessage, token]);

  useEffect(() => {
    if (!token) return;
    const timer = window.setInterval(() => {
      void loadChats().catch(error => {
        if (error instanceof ApiError && error.status === 401) {
          setStoredToken(null);
          return;
        }
        setPageError(error instanceof Error ? error.message : "Не удалось обновить список чатов");
      });
    }, 6000);
    return () => window.clearInterval(timer);
  }, [loadChats, token]);

  useEffect(() => {
    if (!token || !activeChat) {
      socketRef.current?.close();
      socketRef.current = null;
      return;
    }

    let active = true;
    const controller = new AbortController();
    fetch(`${API}/api/chats/${activeChat.id}/messages`, {
      headers: authHeaders(),
      signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw await responseError(response);
      return response.json() as Promise<Message[]>;
    }).then(items => {
      if (active) {
        setMessages(current => items.reduce(
          (loaded, message) => upsertMessage(loaded, message),
          current.filter(message => message.chat_id === activeChat.id),
        ));
      }
    }).catch(error => {
      if (active && !controller.signal.aborted) {
        if (error instanceof ApiError && error.status === 401) {
          setStoredToken(null);
          return;
        }
        setPageError(error instanceof Error ? error.message : "Не удалось загрузить сообщения");
      }
    });

    socketRef.current?.close();
    const websocketUrl = new URL(`${API.replace(/^http/, "ws")}/api/ws/chats/${activeChat.id}`);
    websocketUrl.searchParams.set("token", token);
    const socket = new WebSocket(websocketUrl);
    socketRef.current = socket;
    socket.onmessage = event => {
      try {
        const payload = JSON.parse(event.data);
        if (payload.type === "message") {
          setMessages(current => upsertMessage(current, payload.message as Message));
        } else if (payload.type === "reaction") {
          setMessages(current => current.map(message => message.id === payload.message_id
            ? { ...message, reactions: payload.reactions as MessageReaction[] }
            : message));
        } else if (payload.type === "message_edit") {
          setMessages(current => current.map(message => message.id === payload.message.id
            ? { ...message, ...(payload.message as Message) }
            : message));
        } else if (payload.type === "message_delete") {
          setMessages(current => current.map(message => message.id === payload.message_id
            ? { ...message, body: payload.body as string, deleted_for_all: true }
            : message));
        }
      } catch {
        setPageError("Получено некорректное событие чата");
      }
    };
    socket.onerror = () => setPageError("Соединение с чатом потеряно. Проверьте подключение.");

    return () => {
      active = false;
      controller.abort();
      socket.close();
    };
  }, [activeChat, authHeaders, token]);

  useEffect(() => {
    if (pathname !== "/contacts" || !token || contactQuery.trim().length < 2) {
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const response = await fetch(
          `${API}/api/users/search?q=${encodeURIComponent(contactQuery.trim())}`,
          { headers: authHeaders(), signal: controller.signal },
        );
        if (!response.ok) throw await responseError(response);
        setUsers(await response.json());
        setUsersQuery(contactQuery.trim());
      } catch (error) {
        if (!controller.signal.aborted) {
          if (error instanceof ApiError && error.status === 401) {
            setStoredToken(null);
            return;
          }
          setPageError(error instanceof Error ? error.message : "Не удалось выполнить поиск");
        }
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [authHeaders, contactQuery, pathname, token]);

  async function submitAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError("");
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email"));
    const password = String(form.get("password"));
    const body = mode === "login"
      ? { email, password }
      : {
          email,
          password,
          username: String(form.get("username") || ""),
          display_name: String(form.get("displayName") || ""),
        };
    try {
      const response = await fetch(`${API}/api/auth/${mode}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw await responseError(response);
      const data = await response.json();
      setStoredToken(data.access_token);
    } catch (error) {
      setFormError(error instanceof TypeError
        ? "Не удалось подключиться к серверу. Проверьте запуск backend и настройки CORS."
        : error instanceof Error ? error.message : "Не удалось войти");
    }
  }

  function logout() {
    rejectOrEndCall();
    setStoredToken(null);
    setMe(null);
    setChats([]);
    setActiveChat(null);
    setMessages([]);
    router.push("/");
  }

  async function startChat(user: User) {
    if (!token) return;
    setPageError("");
    try {
      const response = await fetch(`${API}/api/chats/direct/${user.id}`, {
        method: "POST",
        headers: authHeaders(),
      });
      if (!response.ok) throw await responseError(response);
      const chat: Chat = await response.json();
      setChats(current => current.some(item => item.id === chat.id) ? current : [chat, ...current]);
      setActiveChat(chat);
      setContactQuery("");
      router.push("/");
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Не удалось открыть диалог");
    }
  }

  async function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft.trim() || !activeChat || !token || sending) return;
    if (editingMessageId !== null) {
      setSending(true);
      try {
        const response = await fetch(
          `${API}/api/chats/${activeChat.id}/messages/${editingMessageId}`,
          {
            method: "PATCH",
            headers: { ...authHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify({ body: draft.trim() }),
          },
        );
        if (!response.ok) throw await responseError(response);
        const message: Message = await response.json();
        setMessages(current => current.map(item => item.id === message.id ? { ...item, ...message } : item));
        setEditingMessageId(null);
        setDraft("");
      } catch (error) {
        setPageError(error instanceof Error ? error.message : "Не удалось изменить сообщение");
      } finally {
        setSending(false);
      }
      return;
    }
    setSending(true);
    try {
      const response = await fetch(`${API}/api/chats/${activeChat.id}/messages`, {
        method: "POST",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ body: draft.trim() }),
      });
      if (!response.ok) throw await responseError(response);
      const message: Message = await response.json();
      setMessages(current => upsertMessage(current, message));
      setDraft("");
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Не удалось отправить сообщение");
    } finally {
      setSending(false);
    }
  }

  async function deleteMessage(messageId: number) {
    if (!activeChat || !token) return;
    try {
      const response = await fetch(
        `${API}/api/chats/${activeChat.id}/messages/${messageId}`,
        { method: "DELETE", headers: authHeaders() },
      );
      if (!response.ok) throw await responseError(response);
      setMessages(current => current.map(message => message.id === messageId
        ? { ...message, body: "Сообщение удалено", deleted_for_all: true }
        : message));
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Не удалось удалить сообщение");
    }
  }

  async function uploadAttachment(file: File) {
    if (!activeChat || !token || uploading) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.append("file", file);
      const response = await fetch(`${API}/api/chats/${activeChat.id}/attachments`, {
        method: "POST",
        headers: authHeaders(),
        body: form,
      });
      if (!response.ok) throw await responseError(response);
      const message: Message = await response.json();
      setMessages(current => upsertMessage(current, message));
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Не удалось загрузить файл");
    } finally {
      setUploading(false);
      if (attachmentInputRef.current) attachmentInputRef.current.value = "";
    }
  }

  async function searchMessageHistory(query: string) {
    setMessageSearch(query);
    if (!activeChat || !token || query.trim().length < 2) {
      setMessageSearchResults([]);
      return;
    }
    try {
      const response = await fetch(
        `${API}/api/chats/${activeChat.id}/search?q=${encodeURIComponent(query.trim())}`,
        { headers: authHeaders() },
      );
      if (!response.ok) throw await responseError(response);
      setMessageSearchResults(await response.json());
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Не удалось выполнить поиск");
    }
  }

  async function toggleReaction(message: Message, emoji: string) {
    if (!token || !activeChat) return;
    try {
      const response = await fetch(
        `${API}/api/chats/${activeChat.id}/messages/${message.id}/reactions`,
        {
          method: "POST",
          headers: { ...authHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify({ emoji }),
        },
      );
      if (!response.ok) throw await responseError(response);
      const reactions = await response.json() as MessageReaction[];
      setMessages(current => current.map(item => item.id === message.id
        ? { ...item, reactions }
        : item));
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Не удалось поставить реакцию");
    }
  }

  async function startCall(mode: CallMode) {
    if (!activeChat?.peer_id || callPhaseRef.current !== "idle") return;
    if (!window.isSecureContext) {
      setCallError("Для доступа к микрофону и камере откройте STARK через localhost или HTTPS.");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined") {
      setCallError("Этот браузер не поддерживает аудио- и видеозвонки.");
      return;
    }
    if (callSocketRef.current?.readyState !== WebSocket.OPEN) {
      setCallError("Соединение для звонков ещё не готово. Подождите и попробуйте снова.");
      return;
    }
    setCallError("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: mode === "video",
      });
      localStreamRef.current = stream;
      setLocalStream(stream);
      const call: ActiveCall = {
        id: crypto.randomUUID(),
        chatId: activeChat.id,
        peerId: activeChat.peer_id,
        peerName: activeChat.title,
        mode,
      };
      activeCallRef.current = call;
      callPhaseRef.current = "calling";
      setActiveCall(call);
      setCallPhase("calling");
      if (!sendCallSignal({
        type: "call:invite",
        chat_id: call.chatId,
        call_id: call.id,
        to_user_id: call.peerId,
        mode,
      })) cleanupCall();
      else {
        callTimeoutRef.current = window.setTimeout(() => {
          if (activeCallRef.current?.id !== call.id || callPhaseRef.current !== "calling") return;
          sendCallSignal({
            type: "call:end",
            chat_id: call.chatId,
            call_id: call.id,
            to_user_id: call.peerId,
          });
          cleanupCall();
          setCallError("На звонок не ответили.");
        }, 30000);
      }
    } catch (error) {
      cleanupCall();
      const message = error instanceof Error ? error.message : "Не удалось получить доступ к устройствам";
      setCallError(error instanceof DOMException && error.name === "NotAllowedError"
        ? "Разрешите доступ к микрофону и камере в настройках браузера."
        : message);
    }
  }

  async function acceptIncomingCall() {
    if (!incomingCall) return;
    if (!window.isSecureContext) {
      setCallError("Для доступа к микрофону и камере откройте STARK через localhost или HTTPS.");
      return;
    }
    if (callSocketRef.current?.readyState !== WebSocket.OPEN) {
      setCallError("Соединение для звонков потеряно. Попробуйте позже.");
      return;
    }
    const call = incomingCall;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: call.mode === "video",
      });
      localStreamRef.current = stream;
      setLocalStream(stream);
      activeCallRef.current = call;
      callPhaseRef.current = "connecting";
      setActiveCall(call);
      setIncomingCall(null);
      setCallPhase("connecting");
      await createPeerConnection(call);
      if (!sendCallSignal({
        type: "call:accept",
        chat_id: call.chatId,
        call_id: call.id,
        to_user_id: call.peerId,
      })) cleanupCall();
    } catch (error) {
      cleanupCall();
      setCallError(error instanceof DOMException && error.name === "NotAllowedError"
        ? "Разрешите доступ к микрофону и камере в настройках браузера."
        : error instanceof Error ? error.message : "Не удалось принять звонок");
    }
  }

  function rejectOrEndCall() {
    const call = activeCallRef.current || incomingCall;
    if (call) {
      sendCallSignal({
        type: callPhaseRef.current === "incoming" ? "call:reject" : "call:end",
        chat_id: call.chatId,
        call_id: call.id,
        to_user_id: call.peerId,
      });
    }
    cleanupCall();
  }

  function toggleMicrophone() {
    const enabled = !microphoneEnabled;
    localStreamRef.current?.getAudioTracks().forEach(track => { track.enabled = enabled; });
    setMicrophoneEnabled(enabled);
  }

  function toggleCamera() {
    const enabled = !cameraEnabled;
    localStreamRef.current?.getVideoTracks().forEach(track => { track.enabled = enabled; });
    setCameraEnabled(enabled);
  }

  async function setDesktopNotifications(enabled: boolean) {
    setSettingsError("");
    if (!enabled) {
      updateSettings({ desktopNotifications: false });
      return;
    }
    if (!("Notification" in window)) {
      setSettingsError("Этот браузер не поддерживает уведомления.");
      return;
    }
    if (!window.isSecureContext) {
      setSettingsError("Для уведомлений откройте приложение через localhost или HTTPS.");
      return;
    }
    try {
      const permission = Notification.permission === "default"
        ? await Notification.requestPermission()
        : Notification.permission;
      if (permission !== "granted") {
        setSettingsError("Разрешение на уведомления не выдано в настройках браузера.");
        return;
      }
      updateSettings({ desktopNotifications: true });
    } catch (error) {
      setSettingsError(error instanceof Error ? error.message : "Не удалось включить уведомления.");
    }
  }

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || savingProfile) return;
    setSavingProfile(true);
    setProfileError("");
    setProfileSaved(false);
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetch(`${API}/api/me`, {
        method: "PATCH",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({
          display_name: String(form.get("display_name") || ""),
          username: String(form.get("username") || ""),
          bio: String(form.get("bio") || ""),
        }),
      });
      if (!response.ok) throw await responseError(response);
      setMe(await response.json());
      setProfileSaved(true);
    } catch (error) {
      setProfileError(error instanceof Error ? error.message : "Не удалось сохранить профиль");
    } finally {
      setSavingProfile(false);
    }
  }

  function toggleTheme() {
    updateSettings({ theme: appSettings.theme === "light" ? "dark" : "light" });
  }

  useEffect(() => {
    if (localVideoRef.current) localVideoRef.current.srcObject = localStream;
  }, [localStream]);

  useEffect(() => {
    if (remoteVideoRef.current) remoteVideoRef.current.srcObject = remoteStream;
    if (remoteAudioRef.current) remoteAudioRef.current.srcObject = remoteStream;
  }, [remoteStream]);

  if (!hydrated) return <main className="startup"><div className="brand">S</div></main>;

  if (!token) return (
    <main className="auth">
      <motion.section initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} className="auth-card">
        <div className="brand">S</div>
        <h1>{mode === "login" ? "Добро пожаловать" : "Создать аккаунт"}</h1>
        <p>{mode === "login" ? "Войдите в STARK" : "Начните общение в STARK"}</p>
        <form onSubmit={submitAuth}>
          {mode === "register" && <>
            <div className="field"><label htmlFor="displayName">Имя</label><input id="displayName" name="displayName" maxLength={128} required /></div>
            <div className="field"><label htmlFor="username">Username</label><input id="username" name="username" pattern="[A-Za-z0-9_]{3,64}" required /></div>
          </>}
          <div className="field"><label htmlFor="email">Email</label><input id="email" name="email" type="email" autoComplete="email" required /></div>
          <div className="field"><label htmlFor="password">Пароль</label><input id="password" name="password" type="password" minLength={8} autoComplete={mode === "login" ? "current-password" : "new-password"} required /></div>
          {formError && <div className="error" role="alert">{formError}</div>}
          <button className="primary" type="submit">{mode === "login" ? "Войти" : "Создать аккаунт"}</button>
        </form>
        <button className="auth-switch" onClick={() => { setFormError(""); setMode(mode === "login" ? "register" : "login"); }}>
          {mode === "login" ? "Нет аккаунта? Создать" : "Уже есть аккаунт? Войти"}
        </button>
      </motion.section>
    </main>
  );

  const isContacts = pathname === "/contacts";
  const isSettings = pathname === "/settings";
  const isProfile = pathname === "/profile";
  const isMobileListOpen = isContacts || mobileListOpen;
  const visibleChats = chats.filter(chat => chat.title.toLowerCase().includes(chatFilter.toLowerCase()));
  const visibleUsers = usersQuery === contactQuery.trim() ? users : [];
  const currentMessages = activeChat ? messages.filter(message => message.chat_id === activeChat.id) : [];

  return (
    <>
    <main className={`app-shell ${isMobileListOpen ? "mobile-list-open" : ""}`}>
      <aside className="rail">
        <Link className="brand" href="/" aria-label="STARK — чаты">S</Link>
        <nav className="rail-nav" aria-label="Основная навигация">
          <Link className={`icon-button ${!isContacts && !isSettings && !isProfile ? "active" : ""}`} href="/" aria-label="Чаты" title="Чаты">▰</Link>
          <Link className={`icon-button ${isContacts ? "active" : ""}`} href="/contacts" aria-label="Контакты" title="Контакты">◉</Link>
          <Link className={`icon-button ${isSettings ? "active" : ""}`} href="/settings" aria-label="Настройки" title="Настройки">⚙</Link>
        </nav>
        <Link className="rail-profile" href="/profile" title="Профиль">{me?.display_name?.[0] || "U"}</Link>
      </aside>

      <aside className="chat-list">
        <div className="panel-head">
          <h1>{isContacts ? "Контакты" : "Чаты"}</h1>
          {!isContacts && <Link className="icon-button" href="/contacts" aria-label="Найти собеседника" title="Найти собеседника">＋</Link>}
          <button className="icon-button mobile-list-close" onClick={() => { setMobileListOpen(false); if (isContacts) router.push("/"); }} aria-label="Закрыть список">×</button>
        </div>
        {isContacts ? (
          <>
            <label className="search"><span>⌕</span><input value={contactQuery} onChange={event => setContactQuery(event.target.value)} placeholder="Имя или username" aria-label="Поиск пользователей" /></label>
            <div className="list-hint">{contactQuery.trim().length < 2 ? "Введите минимум 2 символа" : searching ? "Ищем пользователей…" : `${users.length} найдено`}</div>
            {visibleUsers.map(user => (
              <button className="chat-row" key={user.id} onClick={() => void startChat(user)}>
                <div className="avatar">{user.display_name[0]?.toUpperCase() || "?"}</div>
                <div className="chat-meta"><strong>{user.display_name}</strong><span>@{user.username}</span></div>
                <span className="start-chat-icon">↗</span>
              </button>
            ))}
            {contactQuery.trim().length >= 2 && !searching && visibleUsers.length === 0 && <p className="list-hint">Ничего не найдено</p>}
          </>
        ) : (
          <>
            <label className="search"><span>⌕</span><input value={chatFilter} onChange={event => setChatFilter(event.target.value)} placeholder="Поиск по чатам" aria-label="Поиск по чатам" /></label>
            <AnimatePresence>
              {visibleChats.map(chat => (
                <motion.button layout initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} key={chat.id}
                  className={`chat-row ${activeChat?.id === chat.id ? "active" : ""}`}
                  onClick={() => { setActiveChat(chat); setMobileListOpen(false); }}>
                  <div className="avatar">{chat.title[0]?.toUpperCase() || "S"}</div>
                  <div className="chat-meta"><strong>{chat.title}</strong><span>{chat.chat_type === "direct" ? "Личный чат" : "Групповой чат"}</span></div>
                </motion.button>
              ))}
            </AnimatePresence>
            {visibleChats.length === 0 && <p className="list-hint">{chatFilter ? "Чаты не найдены" : "Пока нет чатов"}</p>}
          </>
        )}
      </aside>

      <section className={`conversation ${isSettings || isProfile || (isContacts && !activeChat) || !activeChat ? "single-page" : ""}`}>
        {isSettings ? (
          <div className="page-content">
            <h1>Настройки</h1>
            <p>Управляйте отображением, отправкой сообщений и уведомлениями.</p>
            <div className="setting-row"><div><strong>Тема оформления</strong><span>Переключение между тёмной и светлой темой</span></div><button className="secondary-button" onClick={toggleTheme}>Переключить тему</button></div>
            <label className="setting-row"><div><strong>Размер текста</strong><span>Размер текста в сообщениях</span></div><select className="setting-select" value={appSettings.textSize} onChange={event => updateSettings({ textSize: event.target.value as AppSettings["textSize"] })}><option value="small">Маленький</option><option value="medium">Обычный</option><option value="large">Крупный</option></select></label>
            <label className="setting-row"><div><strong>Enter отправляет сообщение</strong><span>Отключите, чтобы Enter добавлял новую строку</span></div><input className="setting-toggle" type="checkbox" checked={appSettings.enterToSend} onChange={event => updateSettings({ enterToSend: event.target.checked })} /></label>
            <label className="setting-row"><div><strong>Уведомления на рабочем столе</strong><span>{notificationAvailable ? "Показывать уведомления о новых сообщениях, пока вкладка скрыта" : "Браузер запросит разрешение на уведомления"}</span></div><input className="setting-toggle" type="checkbox" checked={appSettings.desktopNotifications} onChange={event => void setDesktopNotifications(event.target.checked)} /></label>
            <label className="setting-row"><div><strong>Показывать текст уведомлений</strong><span>Если отключить, уведомление не покажет содержание сообщения</span></div><input className="setting-toggle" type="checkbox" checked={appSettings.messagePreview} disabled={!appSettings.desktopNotifications} onChange={event => updateSettings({ messagePreview: event.target.checked })} /></label>
            {settingsError && <p className="error" role="alert">{settingsError}</p>}
            <div className="setting-row"><div><strong>Аккаунт</strong><span>{me?.email}</span></div><button className="secondary-button" onClick={logout}>Выйти</button></div>
          </div>
        ) : isProfile ? (
          <div className="page-content profile-page">
            <div className="avatar profile-avatar">{me?.display_name?.[0]?.toUpperCase() || "U"}</div>
            <h1>Профиль</h1>
            <p>Ваши данные аккаунта STARK</p>
            <form className="profile-form" key={`${me?.id}-${me?.username}-${me?.display_name}`} onSubmit={saveProfile}>
              <div className="field"><label htmlFor="profile-name">Отображаемое имя</label><input id="profile-name" name="display_name" defaultValue={me?.display_name || ""} maxLength={128} required /></div>
              <div className="field"><label htmlFor="profile-username">Username</label><input id="profile-username" name="username" defaultValue={me?.username || ""} pattern="[A-Za-z0-9_]{3,64}" required /></div>
              <div className="field"><label htmlFor="profile-bio">О себе</label><textarea id="profile-bio" name="bio" defaultValue={me?.bio || ""} maxLength={500} rows={3} /></div>
              {me?.email && <div className="setting-row"><div><strong>Email</strong><span>{me.email}</span></div></div>}
              {profileError && <p className="error" role="alert">{profileError}</p>}
              {profileSaved && <p className="success-message" role="status">Изменения сохранены</p>}
              <button className="primary" type="submit" disabled={savingProfile}>{savingProfile ? "Сохраняем…" : "Сохранить профиль"}</button>
            </form>
          </div>
        ) : isContacts && !activeChat ? (
          <div className="empty-state"><div className="brand">S</div><h2>Найдите собеседника</h2><p>Ищите пользователей по имени или username и начните личный диалог.</p></div>
        ) : activeChat ? (
          <>
            <header className="conversation-head">
              <button className="icon-button mobile-list-toggle" onClick={() => setMobileListOpen(true)} aria-label="Показать список чатов">☰</button>
              <div className="avatar">{activeChat.title[0]?.toUpperCase() || "S"}</div>
              <div className="conversation-title"><h2>{activeChat.title}</h2><p>{activeChat.chat_type === "direct" ? "Личный чат" : "Групповой чат"}</p></div>
              <label className="message-search"><span>⌕</span><input value={messageSearch} onChange={event => void searchMessageHistory(event.target.value)} placeholder="Поиск" aria-label="Поиск в переписке" /></label>
              {activeChat.chat_type === "direct" && activeChat.peer_id && <div className="conversation-actions">
                <button className="icon-button" onClick={() => void startCall("audio")} aria-label="Начать аудиозвонок" title="Аудиозвонок">☎</button>
                <button className="icon-button" onClick={() => void startCall("video")} aria-label="Начать видеозвонок" title="Видеозвонок">▣</button>
              </div>}
            </header>
            <div className="messages" aria-live="polite">
              {messageSearch.trim().length >= 2 && <div className="message-search-results">
                <strong>Результаты поиска: {messageSearchResults.length}</strong>
                {messageSearchResults.slice(0, 8).map(result => (
                  <button key={result.id} onClick={() => {
                    setMessageSearch("");
                    setMessageSearchResults([]);
                    document.querySelector(`[data-message-id="${result.id}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
                  }}>
                    {result.body}
                  </button>
                ))}
              </div>}
              {currentMessages.map(message => (
                <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} key={message.id}
                  data-message-id={message.id}
                  className={`message ${message.sender_id === me?.id ? "mine" : ""}`}>
                  {message.attachment_url && <a className="attachment-link" href={`${API}${message.attachment_url}`} target="_blank" rel="noreferrer">
                    {message.attachment_type?.startsWith("image/")
                      ? <img src={`${API}${message.attachment_url}`} alt={message.attachment_name || "Изображение"} />
                      : message.attachment_type?.startsWith("video/")
                        ? <video src={`${API}${message.attachment_url}`} controls />
                        : message.attachment_type?.startsWith("audio/")
                          ? <audio src={`${API}${message.attachment_url}`} controls />
                          : `Скачать ${message.attachment_name || "файл"}`}
                  </a>}
                  <span>{message.body}</span>
                  {message.edited && <small className="edited-label">изменено</small>}
                  <small>{new Date(message.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</small>
                  {message.sender_id === me?.id && !message.deleted_for_all && <div className="message-actions">
                    <button onClick={() => { setEditingMessageId(message.id); setDraft(message.body); }} aria-label="Изменить сообщение">✎</button>
                    <button onClick={() => void deleteMessage(message.id)} aria-label="Удалить сообщение">×</button>
                  </div>}
                  <div className="message-reactions">
                    {message.reactions.map(reaction => <button key={reaction.emoji} className={`reaction-chip ${reaction.reacted ? "reacted" : ""}`} onClick={() => void toggleReaction(message, reaction.emoji)} aria-label={`${reaction.emoji}, ${reaction.count} реакций`}>{reaction.emoji} {reaction.count}</button>)}
                    <button className="reaction-add" onClick={() => setReactionMenuFor(reactionMenuFor === message.id ? null : message.id)} aria-label="Добавить реакцию">＋</button>
                    {reactionMenuFor === message.id && <div className="reaction-menu">{REACTION_EMOJIS.map(emoji => <button key={emoji} onClick={() => { void toggleReaction(message, emoji); setReactionMenuFor(null); }} aria-label={`Поставить реакцию ${emoji}`}>{emoji}</button>)}</div>}
                  </div>
                </motion.div>
              ))}
              {currentMessages.length === 0 && <div className="empty-chat">Начните разговор — отправьте первое сообщение.</div>}
            </div>
            <form className="composer" onSubmit={sendMessage}>
              {editingMessageId !== null && <button className="composer-cancel" type="button" onClick={() => { setEditingMessageId(null); setDraft(""); }} aria-label="Отменить изменение">×</button>}
              <input ref={attachmentInputRef} className="attachment-input" type="file" accept="image/*,video/*,audio/*,.pdf,.txt,.doc,.docx,.zip" onChange={event => {
                const file = event.target.files?.[0];
                if (file) void uploadAttachment(file);
              }} aria-label="Выбрать файл" />
              <button className="attach-button" type="button" onClick={() => attachmentInputRef.current?.click()} disabled={uploading} aria-label="Прикрепить файл">{uploading ? "…" : "＋"}</button>
              <textarea value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && appSettings.enterToSend) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} placeholder={editingMessageId !== null ? "Изменить сообщение" : "Сообщение"} aria-label="Текст сообщения" maxLength={10000} rows={1} />
              <button className="send" type="submit" disabled={!draft.trim() || sending} aria-label={editingMessageId !== null ? "Сохранить изменение" : "Отправить сообщение"}>{sending ? "…" : "➤"}</button>
            </form>
          </>
        ) : (
          <div className="empty-state"><div className="brand">S</div><h2>Ваши разговоры — в STARK</h2><p>Выберите чат или найдите пользователя, чтобы начать общение.</p><Link className="primary-link" href="/contacts">Найти собеседника</Link></div>
        )}
        {pageError && <div className="toast-error" role="alert"><span>{pageError}</span><button onClick={() => setPageError("")} aria-label="Закрыть сообщение">×</button></div>}
      </section>

      <aside className="details">
        {activeChat ? (
          <>
            <div className="details-profile">
              <div className="avatar">{activeChat.title[0]?.toUpperCase() || "S"}</div>
              <h2>{activeChat.title}</h2><p>{activeChat.peer_username ? `@${activeChat.peer_username}` : activeChat.chat_type === "direct" ? "Избранное" : "Групповой чат"}</p>
            </div>
            <h3>Сведения о чате</h3>
            <p className="detail-note">{activeChat.chat_type === "direct" ? "Личный диалог между аккаунтами STARK." : "Общение с участниками группы."}</p>
          </>
        ) : (
          <div className="details-placeholder"><strong>STARK</strong><span>Выберите чат, чтобы увидеть его сведения</span></div>
        )}
      </aside>
    </main>
    {callPhase !== "idle" && <div className="call-backdrop">
      <section className="call-dialog" role="dialog" aria-modal="true" aria-label="Звонок STARK">
        <div className="call-dialog-head">
          <div><h2>{incomingCall ? "Входящий звонок" : activeCall?.peerName || "Звонок"}</h2><p>{callPhase === "incoming" ? (incomingCall?.mode === "video" ? "Видеозвонок" : "Аудиозвонок") : callPhase === "calling" ? "Вызов…" : callPhase === "connecting" ? "Подключение…" : "Соединение установлено"}</p></div>
          {callPhase !== "incoming" && <button className="icon-button" onClick={rejectOrEndCall} aria-label="Завершить звонок">×</button>}
        </div>
        {(activeCall?.mode === "video" || incomingCall?.mode === "video") && <div className="call-videos">
          {remoteStream && <video ref={remoteVideoRef} autoPlay playsInline aria-label="Видео собеседника" />}
          {localStream && <video ref={localVideoRef} autoPlay muted playsInline className="local-video" aria-label="Ваше видео" />}
        </div>}
        {activeCall?.mode === "audio" && remoteStream && <audio ref={remoteAudioRef} autoPlay />}
        {callError && <p className="call-error" role="alert">{callError}</p>}
        <div className="call-controls">
          {incomingCall ? <>
            <button className="call-decline" onClick={rejectOrEndCall}>Отклонить</button>
            <button className="call-accept" onClick={() => void acceptIncomingCall()}>Принять</button>
          </> : <>
            <button className={`call-control ${microphoneEnabled ? "" : "disabled"}`} onClick={toggleMicrophone} aria-label={microphoneEnabled ? "Выключить микрофон" : "Включить микрофон"}>{microphoneEnabled ? "Микрофон" : "Без звука"}</button>
            {activeCall?.mode === "video" && <button className={`call-control ${cameraEnabled ? "" : "disabled"}`} onClick={toggleCamera} aria-label={cameraEnabled ? "Выключить камеру" : "Включить камеру"}>{cameraEnabled ? "Камера" : "Камера выкл."}</button>}
            <button className="call-decline" onClick={rejectOrEndCall}>Завершить</button>
          </>}
        </div>
      </section>
    </div>}
    {callError && callPhase === "idle" && <div className="toast-error call-toast" role="alert"><span>{callError}</span><button onClick={() => setCallError("")} aria-label="Закрыть сообщение">×</button></div>}
    </>
  );
}
