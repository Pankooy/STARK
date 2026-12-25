/* eslint-disable @next/next/no-img-element */
"use client";

import { AnimatePresence, motion } from "motion/react";
import { Icon, dayLabel } from "./ui";
import { Fragment } from "react";
import dynamic from "next/dynamic";
import VoiceMessage from "./voice-message";
import JumpToLatest from "./jump-to-latest";
import Image from "next/image";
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
type Chat = {
  id: number;
  title: string;
  chat_type: string;
  peer_id?: number | null;
  peer_username?: string | null;
  pinned?: boolean;
  archived?: boolean;
  draft?: string | null;
};
type ChatMember = {
  id: number;
  user_id: number;
  username: string;
  display_name: string;
  role: string;
};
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
type MessageOverride =
  | { type: "hidden" }
  | { type: "deleted"; body: string };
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
  if (current.some(message => message.id === incoming.id)) return current.map(m => m.id === incoming.id ? { ...m, ...incoming, reactions: incoming.reactions || m.reactions } : m);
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

const EmojiPanel = dynamic(() => import("./emoji-panel"), { ssr: false });
const ReactionMore = dynamic(() => import("./emoji-panel").then(m => m.ReactionMore), { ssr: false });
const POP = { type: "spring", stiffness: 520, damping: 30 } as const;

export default function MessengerApp() {
  const hydrated = useSyncExternalStore(subscribeHydration, () => true, () => false);
  const token = useSyncExternalStore(subscribeToken, getToken, () => null);
  const appSettings = useSyncExternalStore(subscribeSettings, getSettingsSnapshot, () => DEFAULT_SETTINGS);
  const pathname = usePathname();
  const router = useRouter();
  const [me, setMe] = useState<User | null>(null);
  const [mode, setMode] = useState<"login" | "register">("login");
  const [showPassword, setShowPassword] = useState(false);
  const [formError, setFormError] = useState("");
  const [pageError, setPageError] = useState("");
  const [chats, setChats] = useState<Chat[]>([]);
  const [activeChat, setActiveChat] = useState<Chat | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [newMessageIds, setNewMessageIds] = useState<Set<number>>(() => new Set());
  const [reactionMenuFor, setReactionMenuFor] = useState<number | null>(null);
  const [deleteMenuFor, setDeleteMenuFor] = useState<number | null>(null);
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [clearChatOpen, setClearChatOpen] = useState(false);
  const [clearingChat, setClearingChat] = useState(false);
  const [recordingVoice, setRecordingVoice] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [draft, setDraft] = useState("");
  const [chatFilter, setChatFilter] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [groupCreatorOpen, setGroupCreatorOpen] = useState(false);
  const [groupTitle, setGroupTitle] = useState("");
  const [groupSearch, setGroupSearch] = useState("");
  const [groupSearchResults, setGroupSearchResults] = useState<User[]>([]);
  const [groupMembersToAdd, setGroupMembersToAdd] = useState<User[]>([]);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [groupError, setGroupError] = useState("");
  const [chatMembers, setChatMembers] = useState<ChatMember[]>([]);
  const [memberSearch, setMemberSearch] = useState("");
  const [memberSearchResults, setMemberSearchResults] = useState<User[]>([]);
  const [memberError, setMemberError] = useState("");
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [contactQuery, setContactQuery] = useState("");
  const [users, setUsers] = useState<User[]>([]);
  const [usersQuery, setUsersQuery] = useState("");
  const [mobileListOpen, setMobileListOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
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
  const activeChatRef = useRef<Chat | null>(null);
  const messageGenerationRef = useRef(0);
  const messageOverridesRef = useRef(new Map<number, MessageOverride>());
  const activeCallRef = useRef<ActiveCall | null>(null);
  const callPhaseRef = useRef(callPhase);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const localStreamRef = useRef<MediaStream | null>(null);
  const callTimeoutRef = useRef<number | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [socketEpoch, setSocketEpoch] = useState(0);
  const retryRef = useRef(0);
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordingStreamRef = useRef<MediaStream | null>(null);
  const recordingChunksRef = useRef<Blob[]>([]);
  const discardRecordingRef = useRef(false);
  const recordingStartedAtRef = useRef(0);
  const groupDialogRef = useRef<HTMLElement | null>(null);
  const settingsRef = useRef(appSettings);
  const notificationAvailable = hydrated
    && typeof window !== "undefined"
    && "Notification" in window
    && Notification.permission === "granted";

  const authHeaders = useCallback(() => ({
    Authorization: `Bearer ${token}`,
  }), [token]);
  const activeChatId = activeChat?.id;

  const markNewMessage = useCallback((messageId: number) => {
    setNewMessageIds(current => {
      const next = new Set(current);
      next.add(messageId);
      return next;
    });
    window.setTimeout(() => {
      setNewMessageIds(current => {
        if (!current.has(messageId)) return current;
        const next = new Set(current);
        next.delete(messageId);
        return next;
      });
    }, 360);
  }, []);

  const selectChat = useCallback((chat: Chat | null) => {
    if (activeChatRef.current?.id !== chat?.id && mediaRecorderRef.current) {
      finishVoiceRecording(true);
    }
    activeChatRef.current = chat;
    setActiveChat(chat);
    setDraft(chat
      ? chat.draft ?? localStorage.getItem(`stark_draft_${chat.id}`) ?? ""
      : "");
    setReplyTo(null);
    setEditingMessageId(null);
    setChatMembers([]);
    setMemberSearchResults([]);
    setMemberSearch("");
    setMemberError("");
    setReactionMenuFor(null);
    setDeleteMenuFor(null);
    setEmojiPickerOpen(false);
  }, []);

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
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "38px";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 128)}px`;
  }, [draft, editingMessageId]);

  useEffect(() => {
    settingsRef.current = appSettings;
    callPhaseRef.current = callPhase;
  }, [appSettings, callPhase]);

  useEffect(() => {
    if (!recordingVoice) return;
    const timer = window.setInterval(() => {
      setRecordingSeconds(Math.floor((Date.now() - recordingStartedAtRef.current) / 1000));
    }, 250);
    return () => window.clearInterval(timer);
  }, [recordingVoice]);

  useEffect(() => () => {
    discardRecordingRef.current = true;
    if (mediaRecorderRef.current?.state === "recording") mediaRecorderRef.current.stop();
    recordingStreamRef.current?.getTracks().forEach(track => track.stop());
  }, []);

  useEffect(() => {
    const chatId = activeChat?.id;
    if (!chatId || !token || editingMessageId !== null) return;
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(`${API}/api/chats/${chatId}/state`, {
          method: "PATCH",
          headers: { ...authHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify({ draft }),
        });
        if (!response.ok) throw await responseError(response);
        localStorage.setItem(`stark_draft_${chatId}`, draft);
        setChats(current => current.map(chat => chat.id === chatId ? { ...chat, draft } : chat));
      } catch (error) {
        setPageError(error instanceof Error ? error.message : "Не удалось сохранить черновик");
      }
    }, 700);
    return () => window.clearTimeout(timer);
  }, [activeChat?.id, authHeaders, draft, editingMessageId, token]);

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
    const current = activeChatRef.current;
    if (!current) {
      selectChat(items[0] || null);
      return;
    }
    const updated = items.find(chat => chat.id === current.id);
    if (!updated) {
      selectChat(items[0] || null);
    } else if (
      updated.title !== current.title
      || updated.chat_type !== current.chat_type
      || updated.peer_username !== current.peer_username
      || updated.pinned !== current.pinned
      || updated.archived !== current.archived
      || updated.draft !== current.draft
    ) {
      activeChatRef.current = updated;
      setActiveChat(updated);
    }
  }, [authHeaders, selectChat, token]);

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
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    messagesContainerRef.current?.animate([{ opacity: 0, transform: "translateY(12px)" }, { opacity: 1, transform: "none" }], { duration: 240, easing: "cubic-bezier(.22,1,.36,1)" });
  }, [activeChatId]);

  useEffect(() => {
    if (!token || !activeChatId) {
      socketRef.current?.close();
      socketRef.current = null;
      return;
    }

    let active = true;
    const controller = new AbortController();
    const messageGeneration = messageGenerationRef.current;
    fetch(`${API}/api/chats/${activeChatId}/messages`, {
      headers: authHeaders(),
      signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw await responseError(response);
      return response.json() as Promise<Message[]>;
    }).then(items => {
      if (active && messageGeneration === messageGenerationRef.current) {
        const visibleItems = items.flatMap(message => {
          const override = messageOverridesRef.current.get(message.id);
          if (override?.type === "hidden") return [];
          if (override?.type === "deleted") {
            return [{
              ...message,
              body: override.body,
              deleted_for_all: true,
              attachment_url: null,
              attachment_name: null,
              attachment_type: null,
              attachment_size: null,
              reactions: [],
            }];
          }
          return [message];
        });
        setMessages(current => visibleItems.reduce(
          (loaded, message) => upsertMessage(loaded, message),
          current.filter(message => message.chat_id === activeChatId),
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
    const websocketUrl = new URL(`${API.replace(/^http/, "ws")}/api/ws/chats/${activeChatId}`);
    websocketUrl.searchParams.set("token", token);
    const socket = new WebSocket(websocketUrl);
    socketRef.current = socket;
    let retryTimer = 0;
    socket.onopen = () => { retryRef.current = 0; };
    socket.onclose = event => {
      if (!active || event.code === 1008) return;
      const delay = Math.min(30000, 1000 * 2 ** retryRef.current++);
      retryTimer = window.setTimeout(() => setSocketEpoch(n => n + 1), delay);
    };
    socket.onmessage = event => {
      try {
        const payload = JSON.parse(event.data);
        if (payload.type === "message") {
          const incoming = payload.message as Message;
          markNewMessage(incoming.id);
          setMessages(current => upsertMessage(current, incoming));
        } else if (payload.type === "reaction") {
          setMessages(current => current.map(message => message.id === payload.message_id
            ? { ...message, reactions: payload.reactions as MessageReaction[] }
            : message));
        } else if (payload.type === "message_edit") {
          setMessages(current => current.map(message => message.id === payload.message.id
            ? { ...message, ...(payload.message as Message) }
            : message));
        } else if (payload.type === "message_delete") {
          messageOverridesRef.current.set(payload.message_id as number, {
            type: "deleted",
            body: payload.body as string,
          });
          setMessages(current => current.map(message => message.id === payload.message_id
            ? {
                ...message,
                body: payload.body as string,
                deleted_for_all: true,
                attachment_url: null,
                attachment_name: null,
                attachment_type: null,
                attachment_size: null,
                reactions: [],
              }
            : message));
        } else if (payload.type === "message_hide" && payload.user_id === me?.id) {
          messageOverridesRef.current.set(payload.message_id as number, { type: "hidden" });
          setMessages(current => current.filter(message => message.id !== payload.message_id));
        } else if (payload.type === "chat_clear") {
          messageGenerationRef.current += 1;
          setMessages(current => current.filter(message => message.chat_id !== activeChatId));
          setMessageSearch("");
          setMessageSearchResults([]);
          clearStoredChatDraft(activeChatId);
        } else if (payload.type === "chat_clear_for_user" && payload.user_id === me?.id) {
          messageGenerationRef.current += 1;
          setMessages(current => current.filter(message => message.chat_id !== activeChatId));
          setMessageSearch("");
          setMessageSearchResults([]);
          clearStoredChatDraft(activeChatId);
        } else if (payload.type === "message_pin") {
          setMessages(current => current.map(message => message.id === payload.message_id
            ? { ...message, pinned: Boolean(payload.pinned) }
            : message));
        }
      } catch {
        setPageError("Получено некорректное событие чата");
      }
    };
    socket.onerror = () => {
      if (active && socketRef.current === socket) {
        setPageError("Соединение с чатом потеряно. Проверьте подключение.");
      }
    };

    return () => {
      active = false;
      window.clearTimeout(retryTimer);
      controller.abort();
      socket.close();
    };
  }, [activeChatId, authHeaders, markNewMessage, me?.id, token, socketEpoch]);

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

  useEffect(() => {
    if (!token || !groupCreatorOpen || groupSearch.trim().length < 2) {
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(
          `${API}/api/users/search?q=${encodeURIComponent(groupSearch.trim())}`,
          { headers: authHeaders(), signal: controller.signal },
        );
        if (!response.ok) throw await responseError(response);
        setGroupSearchResults(await response.json());
      } catch (error) {
        if (!controller.signal.aborted) {
          setGroupError(error instanceof Error ? error.message : "Не удалось найти участников");
        }
      }
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [authHeaders, groupCreatorOpen, groupSearch, token]);

  useEffect(() => {
    if (!token || !activeChat || activeChat.chat_type !== "group") {
      return;
    }
    const controller = new AbortController();
    fetch(`${API}/api/chats/${activeChat.id}/members`, {
      headers: authHeaders(),
      signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw await responseError(response);
      return response.json() as Promise<ChatMember[]>;
    }).then(setChatMembers).catch(error => {
      if (!controller.signal.aborted) {
        setMemberError(error instanceof Error ? error.message : "Не удалось загрузить участников");
      }
    });
    return () => controller.abort();
  }, [activeChat, authHeaders, token]);

  useEffect(() => {
    if (!token || activeChat?.chat_type !== "group" || memberSearch.trim().length < 2) {
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(
          `${API}/api/users/search?q=${encodeURIComponent(memberSearch.trim())}`,
          { headers: authHeaders(), signal: controller.signal },
        );
        if (!response.ok) throw await responseError(response);
        const candidates: User[] = await response.json();
        setMemberSearchResults(candidates.filter(candidate =>
          !chatMembers.some(member => member.user_id === candidate.id),
        ));
      } catch (error) {
        if (!controller.signal.aborted) {
          setMemberError(error instanceof Error ? error.message : "Не удалось найти пользователя");
        }
      }
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [activeChat?.chat_type, authHeaders, chatMembers, memberSearch, token]);

  useEffect(() => {
    if (!groupCreatorOpen) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = groupDialogRef.current;
    const focusable = dialog?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    focusable?.[0]?.focus();
    const handleDialogKeys = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setGroupCreatorOpen(false);
        return;
      }
      if (event.key !== "Tab" || !focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    dialog?.addEventListener("keydown", handleDialogKeys);
    return () => {
      dialog?.removeEventListener("keydown", handleDialogKeys);
      previousFocus?.focus();
    };
  }, [groupCreatorOpen]);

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
    selectChat(null);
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
      selectChat(chat);
      setContactQuery("");
      router.push("/");
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Не удалось открыть диалог");
    }
  }

  async function createGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || creatingGroup || !groupTitle.trim() || !groupMembersToAdd.length) return;
    setCreatingGroup(true);
    setGroupError("");
    try {
      const response = await fetch(`${API}/api/chats`, {
        method: "POST",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({
          title: groupTitle.trim(),
          member_ids: groupMembersToAdd.map(user => user.id),
        }),
      });
      if (!response.ok) throw await responseError(response);
      const chat: Chat = await response.json();
      setChats(current => [chat, ...current.filter(item => item.id !== chat.id)]);
      selectChat(chat);
      setGroupCreatorOpen(false);
      setGroupTitle("");
      setGroupSearch("");
      setGroupMembersToAdd([]);
      setMobileListOpen(false);
    } catch (error) {
      setGroupError(error instanceof Error ? error.message : "Не удалось создать группу");
    } finally {
      setCreatingGroup(false);
    }
  }

  async function updateChatState(updates: { pinned?: boolean; archived?: boolean }) {
    if (!activeChat || !token) return;
    try {
      const response = await fetch(`${API}/api/chats/${activeChat.id}/state`, {
        method: "PATCH",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify(updates),
      });
      if (!response.ok) throw await responseError(response);
      const state = await response.json() as { pinned: boolean; archived: boolean };
      const updated = { ...activeChat, ...state };
      activeChatRef.current = updated;
      setActiveChat(updated);
      setChats(current => current.map(chat => chat.id === updated.id ? updated : chat));
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Не удалось изменить настройки чата");
    }
  }

  async function addGroupMember(user: User) {
    if (!activeChat || !token) return;
    setMemberError("");
    try {
      const response = await fetch(`${API}/api/chats/${activeChat.id}/members/${user.id}`, {
        method: "POST",
        headers: authHeaders(),
      });
      if (!response.ok) throw await responseError(response);
      setChatMembers(current => [...current, {
        id: user.id,
        user_id: user.id,
        username: user.username,
        display_name: user.display_name,
        role: "member",
      }]);
      setMemberSearch("");
      setMemberSearchResults([]);
    } catch (error) {
      setMemberError(error instanceof Error ? error.message : "Не удалось добавить участника");
    }
  }

  async function removeGroupMember(userId: number) {
    if (!activeChat || !token) return;
    setMemberError("");
    try {
      const response = await fetch(`${API}/api/chats/${activeChat.id}/members/${userId}`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      if (!response.ok) throw await responseError(response);
      setChatMembers(current => current.filter(member => member.user_id !== userId));
    } catch (error) {
      setMemberError(error instanceof Error ? error.message : "Не удалось удалить участника");
    }
  }

  async function updateGroupMemberRole(userId: number, role: string) {
    if (!activeChat || !token) return;
    setMemberError("");
    try {
      const response = await fetch(`${API}/api/chats/${activeChat.id}/members/${userId}`, {
        method: "PATCH",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
      });
      if (!response.ok) throw await responseError(response);
      setChatMembers(current => current.map(member => member.user_id === userId
        ? { ...member, role }
        : member));
    } catch (error) {
      setMemberError(error instanceof Error ? error.message : "Не удалось изменить роль");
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
        localStorage.removeItem(`stark_draft_${activeChat.id}`);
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
        body: JSON.stringify({
          body: draft.trim(),
          reply_to_id: replyTo?.id,
        }),
      });
      if (!response.ok) throw await responseError(response);
      const message: Message = await response.json();
      markNewMessage(message.id);
      setMessages(current => upsertMessage(current, message));
      setDraft("");
      localStorage.removeItem(`stark_draft_${activeChat.id}`);
      setReplyTo(null);
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Не удалось отправить сообщение");
    } finally {
      setSending(false);
    }
  }

  async function deleteMessage(messageId: number, forAll: boolean) {
    if (!activeChat || !token) return;
    try {
      const response = await fetch(
        `${API}/api/chats/${activeChat.id}/messages/${messageId}?for_all=${forAll}`,
        { method: "DELETE", headers: authHeaders() },
      );
      if (!response.ok) throw await responseError(response);
      if (forAll) {
        messageOverridesRef.current.set(messageId, {
          type: "deleted",
          body: "Сообщение удалено",
        });
        setMessages(current => current.map(message => message.id === messageId
          ? {
              ...message,
              body: "Сообщение удалено",
              deleted_for_all: true,
              attachment_url: null,
              attachment_name: null,
              attachment_type: null,
              attachment_size: null,
              reactions: [],
            }
          : message));
      } else {
        messageOverridesRef.current.set(messageId, { type: "hidden" });
        setMessages(current => current.filter(message => message.id !== messageId));
      }
      setDeleteMenuFor(null);
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Не удалось удалить сообщение");
    }
  }

  async function clearChat(forAll: boolean) {
    if (!activeChat || !token || clearingChat) return;
    setClearingChat(true);
    try {
      const response = await fetch(
        `${API}/api/chats/${activeChat.id}/messages?for_all=${forAll}`,
        { method: "DELETE", headers: authHeaders() },
      );
      if (!response.ok) throw await responseError(response);
      const chatId = activeChat.id;
      messageGenerationRef.current += 1;
      if (!forAll) {
        setMessages(current => {
          current.filter(message => message.chat_id === chatId).forEach(message => {
            messageOverridesRef.current.set(message.id, { type: "hidden" });
          });
          return current.filter(message => message.chat_id !== chatId);
        });
      } else {
        setMessages(current => current.filter(message => message.chat_id !== chatId));
      }
      setMessageSearch("");
      setMessageSearchResults([]);
      clearStoredChatDraft(chatId);
      setClearChatOpen(false);
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Не удалось очистить чат");
    } finally {
      setClearingChat(false);
    }
  }

  function clearStoredChatDraft(chatId: number) {
    localStorage.removeItem(`stark_draft_${chatId}`);
    setChats(current => current.map(chat => chat.id === chatId ? { ...chat, draft: null } : chat));
    const current = activeChatRef.current;
    if (current?.id === chatId) {
      const updated = { ...current, draft: null };
      activeChatRef.current = updated;
      setActiveChat(updated);
      setDraft("");
    }
  }

  async function toggleMessagePin(message: Message) {
    if (!activeChat || !token) return;
    try {
      const response = await fetch(
        `${API}/api/chats/${activeChat.id}/messages/${message.id}/pin`,
        { method: "POST", headers: authHeaders() },
      );
      if (!response.ok) throw await responseError(response);
      const result = await response.json() as { pinned: boolean };
      setMessages(current => current.map(item => item.id === message.id
        ? { ...item, pinned: result.pinned }
        : item));
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Не удалось закрепить сообщение");
    }
  }

  async function uploadAttachment(file: File, chatId = activeChat?.id) {
    if (!chatId || !token || uploading) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.append("file", file);
      const response = await fetch(`${API}/api/chats/${chatId}/attachments`, {
        method: "POST",
        headers: authHeaders(),
        body: form,
      });
      if (!response.ok) throw await responseError(response);
      const message: Message = await response.json();
      markNewMessage(message.id);
      setMessages(current => upsertMessage(current, message));
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Не удалось загрузить файл");
    } finally {
      setUploading(false);
      if (attachmentInputRef.current) attachmentInputRef.current.value = "";
    }
  }

  async function startVoiceRecording() {
    if (!activeChat || !token || recordingVoice || uploading) return;
    const chatId = activeChat.id;
    if (!window.isSecureContext) {
      setPageError("Для записи голосовых сообщений откройте STARK через localhost или HTTPS.");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setPageError("Этот браузер не поддерживает запись голосовых сообщений.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"]
        .find(type => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recordingStreamRef.current = stream;
      mediaRecorderRef.current = recorder;
      recordingChunksRef.current = [];
      discardRecordingRef.current = false;
      recordingStartedAtRef.current = Date.now();
      recorder.ondataavailable = event => {
        if (event.data.size > 0) recordingChunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        const chunks = recordingChunksRef.current;
        const audioType = recorder.mimeType || mimeType || "audio/webm";
        recordingChunksRef.current = [];
        mediaRecorderRef.current = null;
        recordingStreamRef.current?.getTracks().forEach(track => track.stop());
        recordingStreamRef.current = null;
        setRecordingVoice(false);
        setRecordingSeconds(0);
        if (discardRecordingRef.current) {
          discardRecordingRef.current = false;
          return;
        }
        if (!chunks.length) {
          setPageError("Не удалось записать голосовое сообщение.");
          return;
        }
        void uploadAttachment(
          new File(chunks, `voice-${Date.now()}.webm`, { type: audioType }),
          chatId,
        );
      };
      recorder.start();
      setRecordingSeconds(0);
      setRecordingVoice(true);
    } catch (error) {
      recordingStreamRef.current?.getTracks().forEach(track => track.stop());
      recordingStreamRef.current = null;
      setPageError(error instanceof DOMException && error.name === "NotAllowedError"
        ? "Разрешите доступ к микрофону в настройках браузера."
        : error instanceof Error ? error.message : "Не удалось начать запись.");
    }
  }

  function finishVoiceRecording(discard = false) {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state !== "recording") return;
    discardRecordingRef.current = discard;
    recorder.stop();
  }

  function insertComposerEmoji(emoji: string) {
    const textarea = textareaRef.current;
    const start = textarea?.selectionStart ?? draft.length;
    const end = textarea?.selectionEnd ?? draft.length;
    const nextDraft = `${draft.slice(0, start)}${emoji}${draft.slice(end)}`;
    setDraft(nextDraft);
    if (activeChat && editingMessageId === null) {
      localStorage.setItem(`stark_draft_${activeChat.id}`, nextDraft);
    }
    setEmojiPickerOpen(false);
    window.requestAnimationFrame(() => {
      textarea?.focus();
      textarea?.setSelectionRange(start + emoji.length, start + emoji.length);
    });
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

  useEffect(() => {
    if (newMessageIds.size === 0) return;
    const frame = window.requestAnimationFrame(() => {
      const container = messagesContainerRef.current;
      const last = container?.lastElementChild as HTMLElement | null | undefined;
      if (container && (last?.classList.contains("mine") || container.scrollHeight - container.scrollTop - container.clientHeight - (last?.offsetHeight ?? 0) < 160)) {
        container.scrollTo({ top: container.scrollHeight, behavior: "smooth" });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [newMessageIds]);

  if (!hydrated) return <main className="startup"><Image className="brand" src="/stark-icon.png" alt="STARK" width={44} height={44} priority /></main>;

  if (!token) return (
    <main className="auth">
      <motion.section initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} className="auth-card">
        <Image className="brand" src="/stark-icon.png" alt="STARK" width={44} height={44} priority />
        <h1>{mode === "login" ? "Добро пожаловать" : "Создать аккаунт"}</h1>
        <p>{mode === "login" ? "Войдите в STARK" : "Начните общение в STARK"}</p>
        <form onSubmit={submitAuth}>
          {mode === "register" && <>
            <div className="field"><label htmlFor="displayName">Имя</label><input id="displayName" name="displayName" maxLength={128} required /></div>
            <div className="field"><label htmlFor="username">Username</label><input id="username" name="username" pattern="[A-Za-z0-9_]{3,64}" required /></div>
          </>}
          <div className="field"><label htmlFor="email">Email</label><input id="email" name="email" type="email" autoComplete="email" required /></div>
          <div className="field">
            <label htmlFor="password">Пароль</label>
            <div className="password-input-wrap">
              <input id="password" name="password" type={showPassword ? "text" : "password"} minLength={8} autoComplete={mode === "login" ? "current-password" : "new-password"} required />
              <button className="password-visibility" type="button" onClick={() => setShowPassword(visible => !visible)} aria-label={showPassword ? "Скрыть пароль" : "Показать пароль"} aria-pressed={showPassword} title={showPassword ? "Скрыть пароль" : "Показать пароль"}>
                {showPassword
                  ? <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 3l18 18" /><path d="M10.6 10.6a2 2 0 0 0 2.8 2.8" /><path d="M9.9 5.2A10.8 10.8 0 0 1 12 5c5 0 8.5 4.5 9.5 7-.4 1-1.2 2-2.1 2.9" /><path d="M6.2 6.2C3.9 7.6 2.8 9.5 2.5 12c1 2.5 4.5 7 9.5 7 1 0 2-.2 2.9-.5" /></svg>
                  : <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 12s3.5-7 9.5-7 9.5 7 9.5 7-3.5 7-9.5 7-9.5-7-9.5-7Z" /><circle cx="12" cy="12" r="2.5" /></svg>}
              </button>
            </div>
          </div>
          {formError && <div className="error" role="alert">{formError}</div>}
          <button className="primary" type="submit">{mode === "login" ? "Войти" : "Создать аккаунт"}</button>
        </form>
        <button className="auth-switch" onClick={() => { setFormError(""); setShowPassword(false); setMode(mode === "login" ? "register" : "login"); }}>
          {mode === "login" ? "Нет аккаунта? Создать" : "Уже есть аккаунт? Войти"}
        </button>
      </motion.section>
    </main>
  );

  const isContacts = pathname === "/contacts";
  const isSettings = pathname === "/settings";
  const isProfile = pathname === "/profile";
  const isMobileListOpen = isContacts || mobileListOpen;
  const visibleChats = chats
    .filter(chat => Boolean(chat.archived) === showArchived)
    .filter(chat => chat.title.toLowerCase().includes(chatFilter.toLowerCase()))
    .sort((first, second) => Number(Boolean(second.pinned)) - Number(Boolean(first.pinned)));
  const visibleUsers = usersQuery === contactQuery.trim() ? users : [];
  const currentMessages = activeChat ? messages.filter(message => message.chat_id === activeChat.id) : [];
  const currentGroupRole = chatMembers.find(member => member.user_id === me?.id)?.role;
  const canManageGroup = currentGroupRole === "admin" || currentGroupRole === "owner";

  return (
    <>
    <main className={`app-shell ${isMobileListOpen ? "mobile-list-open" : ""} ${detailsOpen ? "details-open" : ""}`}>
      <aside className="rail">
        <Link className="brand" href="/" aria-label="STARK — чаты"><Image className="brand-image" src="/stark-icon.png" alt="" width={44} height={44} /><span className="brand-name">STARK</span></Link>
        <nav className="rail-nav" aria-label="Основная навигация">
            <Link className={`nav-item ${!isContacts && !isSettings && !isProfile ? "active" : ""}`} href="/" aria-current={!isContacts && !isSettings && !isProfile ? "page" : undefined}>
              <svg className="nav-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M5 5.5h14A1.5 1.5 0 0 1 20.5 7v9a1.5 1.5 0 0 1-1.5 1.5H8l-4.5 3v-13A2 2 0 0 1 5.5 5.5Z" /><path d="M8 10h8M8 13.5h5" /></svg><span>Чаты</span>
            </Link>
            <Link className={`nav-item ${isContacts ? "active" : ""}`} href="/contacts" aria-current={isContacts ? "page" : undefined}>
              <svg className="nav-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="9" cy="8" r="3.25" /><path d="M3.5 19v-1.25A4.75 4.75 0 0 1 8.25 13h1.5a4.75 4.75 0 0 1 4.75 4.75V19Z" /><path d="M16 5.1a3.25 3.25 0 0 1 0 6.3M16.5 13h.25a4.75 4.75 0 0 1 3.75 4.75V19H17" /></svg><span>Контакты</span>
            </Link>
            <Link className={`nav-item ${isSettings ? "active" : ""}`} href="/settings" aria-current={isSettings ? "page" : undefined}>
              <svg className="nav-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z" /><path d="m19.4 15 .1.1a1.7 1.7 0 1 1-2.4 2.4l-.1-.1a1.7 1.7 0 0 0-2.9 1.2v.2a1.7 1.7 0 1 1-3.4 0v-.2a1.7 1.7 0 0 0-2.9-1.2l-.1.1a1.7 1.7 0 1 1-2.4-2.4l.1-.1a1.7 1.7 0 0 0-1.2-2.9H4a1.7 1.7 0 1 1 0-3.4h.2a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a1.7 1.7 0 1 1 2.4-2.4l.1.1a1.7 1.7 0 0 0 2.9-1.2V4a1.7 1.7 0 1 1 3.4 0v.2a1.7 1.7 0 0 0 2.9 1.2l.1-.1a1.7 1.7 0 1 1 2.4 2.4l-.1.1a1.7 1.7 0 0 0 1.2 2.9h.2a1.7 1.7 0 1 1 0 3.4h-.2a1.7 1.7 0 0 0-1.2.9Z" /></svg><span>Настройки</span>
            </Link>
        </nav>
        <Link className="rail-profile" href="/profile" title={`Профиль ${me?.display_name || ""}`}>
          <span className="avatar">{me?.display_name?.[0]?.toUpperCase() || "U"}</span>
          <span className="profile-link-label">Профиль</span>
        </Link>
      </aside>

      <aside className="chat-list">
        <div className="panel-head">
          <div><p className="eyebrow">STARK MESSENGER</p><h1>{isContacts ? "Контакты" : showArchived ? "Архив" : "Чаты"}</h1></div>
          <button className="mobile-list-close button-secondary" onClick={() => { setMobileListOpen(false); if (isContacts) router.push("/"); }}>Закрыть список</button>
        </div>
        {isContacts ? (
          <>
            <label className="search"><svg className="search-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="10.8" cy="10.8" r="6.3" /><path d="m16 16 4.2 4.2" /></svg><input type="search" value={contactQuery} onChange={event => setContactQuery(event.target.value)} placeholder="Имя или username" aria-label="Поиск пользователей" /></label>
            <div className="list-hint">{contactQuery.trim().length < 2 ? "Введите минимум 2 символа" : searching ? "Ищем пользователей…" : `${users.length} найдено`}</div>
            {visibleUsers.map(user => (
              <button className="chat-row" key={user.id} onClick={() => void startChat(user)}>
                <div className="avatar">{user.display_name[0]?.toUpperCase() || "?"}</div>
                <div className="chat-meta"><strong>{user.display_name}</strong><span>@{user.username}</span></div>
                <span className="start-chat-label">Написать</span>
              </button>
            ))}
            {contactQuery.trim().length >= 2 && !searching && visibleUsers.length === 0 && <p className="list-hint">Ничего не найдено</p>}
          </>
        ) : (
          <>
            <div className="chat-list-actions">
              <Link className="button-secondary" href="/contacts">Найти человека</Link>
              <button className="button-primary" onClick={() => {
                setGroupError("");
                setGroupTitle("");
                setGroupSearch("");
                setGroupSearchResults([]);
                setGroupMembersToAdd([]);
                setGroupCreatorOpen(true);
              }}>Создать группу</button>
            </div>
            <button className={`archive-toggle ${showArchived ? "selected" : ""}`} onClick={() => setShowArchived(value => !value)}>
              {showArchived ? "Показать все чаты" : "Архивные чаты"}
              <span>{chats.filter(chat => chat.archived).length}</span>
            </button>
            <label className="search"><svg className="search-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="10.8" cy="10.8" r="6.3" /><path d="m16 16 4.2 4.2" /></svg><input type="search" value={chatFilter} onChange={event => setChatFilter(event.target.value)} placeholder="Название чата" aria-label="Поиск по чатам" /></label>
            <AnimatePresence>
              {visibleChats.map(chat => (
                <motion.button layout="position" initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} key={chat.id}
                  className={`chat-row ${activeChat?.id === chat.id ? "active" : ""}`}
                  aria-pressed={activeChat?.id === chat.id}
                  style={{ "--hue": (Number(chat.id) * 67) % 360 } as object}
                  onClick={() => { selectChat(chat); setMobileListOpen(false); setDetailsOpen(false); }}>
                  {activeChat?.id === chat.id && <motion.span layoutId="chat-active" className="chat-pill" transition={POP} />}
                <div className="avatar">{chat.title[0]?.toUpperCase() || "S"}</div>
                  <div className="chat-meta"><strong>{chat.title}</strong><span>{chat.chat_type === "direct" ? "Личный чат" : "Групповой чат"}</span></div>
                  {chat.pinned && <span className="chat-state-label">Закреплён</span>}
                </motion.button>
              ))}
            </AnimatePresence>
            {visibleChats.length === 0 && <p className="list-hint">{chatFilter ? "Чаты не найдены" : "Пока нет чатов"}</p>}
          </>
        )}
      </aside>

      <section aria-label="Основная область STARK" className={`conversation ${isSettings || isProfile || (isContacts && !activeChat) || !activeChat ? "single-page" : ""} ${pageError ? "has-error" : ""}`}>
        {pageError && <div className="toast-error" role="alert"><span>{pageError}</span><button className="button-secondary" onClick={() => setPageError("")}>Закрыть</button></div>}
        {isSettings ? (
          <motion.div key={pathname} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.22, ease: "easeOut" }} className="page-content">
            <h1>Настройки</h1>
            <p>Управляйте отображением, отправкой сообщений и уведомлениями.</p>
            <div className="setting-row"><div><strong>Тема оформления</strong><span>Переключение между тёмной и светлой темой</span></div><button className="secondary-button" onClick={toggleTheme}>Переключить тему</button></div>
            <label className="setting-row"><div><strong>Размер текста</strong><span>Размер текста в сообщениях</span></div><select className="setting-select" value={appSettings.textSize} onChange={event => updateSettings({ textSize: event.target.value as AppSettings["textSize"] })}><option value="small">Маленький</option><option value="medium">Обычный</option><option value="large">Крупный</option></select></label>
            <label className="setting-row"><div><strong>Enter отправляет сообщение</strong><span>Отключите, чтобы Enter добавлял новую строку</span></div><input className="setting-toggle" type="checkbox" checked={appSettings.enterToSend} onChange={event => updateSettings({ enterToSend: event.target.checked })} /></label>
            <label className="setting-row"><div><strong>Уведомления на рабочем столе</strong><span>{notificationAvailable ? "Показывать уведомления о новых сообщениях, пока вкладка скрыта" : "Браузер запросит разрешение на уведомления"}</span></div><input className="setting-toggle" type="checkbox" checked={appSettings.desktopNotifications} onChange={event => void setDesktopNotifications(event.target.checked)} /></label>
            <label className="setting-row"><div><strong>Показывать текст уведомлений</strong><span>Если отключить, уведомление не покажет содержание сообщения</span></div><input className="setting-toggle" type="checkbox" checked={appSettings.messagePreview} disabled={!appSettings.desktopNotifications} onChange={event => updateSettings({ messagePreview: event.target.checked })} /></label>
            {settingsError && <p className="error" role="alert">{settingsError}</p>}
            <div className="setting-row"><div><strong>Аккаунт</strong><span>{me?.email}</span></div><button className="secondary-button" onClick={logout}>Выйти</button></div>
          </motion.div>
        ) : isProfile ? (
          <motion.div key={pathname} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.22, ease: "easeOut" }} className="page-content profile-page">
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
          </motion.div>
        ) : isContacts && !activeChat ? (
          <motion.div key={pathname} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.22, ease: "easeOut" }} className="empty-state"><Image className="brand" src="/stark-icon.png" alt="STARK" width={44} height={44} /><h2>Найдите собеседника</h2><p>Ищите пользователей по имени или username и начните личный диалог.</p></motion.div>
        ) : activeChat ? (
          <>
            <header className="conversation-head">
              <button className="mobile-list-toggle button-secondary" onClick={() => setMobileListOpen(true)}>Список чатов</button>
              <div className="avatar">{activeChat.title[0]?.toUpperCase() || "S"}</div>
              <div className="conversation-title"><h2>{activeChat.title}</h2><p>{activeChat.chat_type === "direct" ? "Личный чат" : "Групповой чат"}</p></div>
              <div className="conversation-tools">
                <label className="message-search"><svg className="search-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="10.8" cy="10.8" r="6.3" /><path d="m16 16 4.2 4.2" /></svg><input type="search" value={messageSearch} onChange={event => void searchMessageHistory(event.target.value)} placeholder="Поиск в чате" aria-label="Поиск по сообщениям" /></label>
                {activeChat.chat_type === "direct" && activeChat.peer_id && <>
                  <button className="button-secondary" onClick={() => void startCall("audio")}>Аудиозвонок</button>
                  <button className="button-secondary" onClick={() => void startCall("video")}>Видеозвонок</button>
                </>}
                <button className="button-secondary details-toggle" onClick={() => setDetailsOpen(value => !value)} aria-expanded={detailsOpen}>Сведения</button>
              </div>
            </header>
            <div ref={messagesContainerRef} className="messages" aria-live="polite">
              {messageSearch.trim().length >= 2 && <div className="message-search-results">
                <strong>Результаты поиска: {messageSearchResults.length}</strong>
                {messageSearchResults.slice(0, 8).map(result => (
                  <button key={result.id} onClick={() => {
                    setMessages(current => upsertMessage(current, result));
                    setMessageSearch("");
                    setMessageSearchResults([]);
                    window.setTimeout(() => {
                      document.querySelector(`[data-message-id="${result.id}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
                    }, 0);
                  }}>
                    {result.body}
                  </button>
                ))}
              </div>}
              <AnimatePresence initial={false} key={activeChatId}>
              {currentMessages.map((message, index) => (<Fragment key={message.id}>
                {dayLabel(message.created_at) !== dayLabel(currentMessages[index - 1]?.created_at) && <div className="day-divider">{dayLabel(message.created_at)}</div>}
                <motion.div layout={false} key={message.id}
                  exit={{ opacity: 0, scale: 0.9, height: 0, paddingTop: 0, paddingBottom: 0, marginTop: -7, overflow: "hidden" }}
                  onContextMenu={event => { if (message.deleted_for_all || window.getSelection()?.toString() || (event.target as HTMLElement).closest("a")) return; event.preventDefault(); setReactionMenuFor(message.id); }}
                  data-message-id={message.id}
                  className={`message ${message.sender_id === me?.id ? "mine" : ""} ${newMessageIds.has(message.id) ? "is-new" : ""}`}>
                  {message.reply_to_id && <div className="reply-reference">
                    Ответ на: {currentMessages.find(item => item.id === message.reply_to_id)?.body || "Сообщение"}
                  </div>}
                  {message.pinned && <span className="message-status">Закреплённое сообщение</span>}
                  {message.attachment_url && (message.attachment_type?.startsWith("audio/") ? <VoiceMessage src={`${API}${message.attachment_url}`} /> : <a className="attachment-link" href={`${API}${message.attachment_url}`} target="_blank" rel="noreferrer">
                    {message.attachment_type?.startsWith("image/")
                      ? <img src={`${API}${message.attachment_url}`} alt={message.attachment_name || "Изображение"} />
                      : message.attachment_type?.startsWith("video/")
                        ? <video src={`${API}${message.attachment_url}`} controls aria-label={`Видео: ${message.attachment_name || "вложение"}`} />
                          : `Скачать ${message.attachment_name || "файл"}`}
                  </a>)}
                  {!(message.attachment_type?.startsWith("audio/") && (message.body === message.attachment_name || /голосовое сообщение/i.test(message.body))) && <span>{message.body}</span>}
                  {message.edited && <small className="edited-label">изменено</small>}
                  <small>{new Date(message.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</small>
                  {!message.deleted_for_all && <div className="message-actions" aria-label="Действия с сообщением">
                    <button className="message-action-icon" type="button" onClick={() => setReplyTo(message)} aria-label="Ответить" title="Ответить">
                      <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M9 17 4 12l5-5" /><path d="M20 18v-2a4 4 0 0 0-4-4H4" /></svg>
                    </button>
                    {message.sender_id === me?.id && <>
                      <button className="message-action-icon" type="button" onClick={() => { setEditingMessageId(message.id); setDraft(message.body); setReplyTo(null); }} aria-label="Изменить" title="Изменить">
                        <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m15 5 4 4" /><path d="M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z" /></svg>
                      </button>
                      <button className="message-action-icon message-delete" type="button" onClick={() => setDeleteMenuFor(deleteMenuFor === message.id ? null : message.id)} aria-label="Удалить сообщение" title="Удалить сообщение">
                        <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="m19 6-1 14H6L5 6" /><path d="M10 11v5M14 11v5" /></svg>
                      </button>
                    </>}
                    {message.sender_id !== me?.id && (
                      <button className="message-action-icon message-delete" type="button" onClick={() => setDeleteMenuFor(deleteMenuFor === message.id ? null : message.id)} aria-label="Удалить сообщение у меня" title="Удалить у меня">
                        <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="m19 6-1 14H6L5 6" /><path d="M10 11v5M14 11v5" /></svg>
                      </button>
                    )}
                    {deleteMenuFor === message.id && <div className="delete-menu" role="group" aria-label="Выберите, где удалить сообщение">
                      <button type="button" onClick={() => void deleteMessage(message.id, false)}>Удалить у меня</button>
                      {message.sender_id === me?.id && <button type="button" onClick={() => void deleteMessage(message.id, true)}>Удалить у всех</button>}
                    </div>}
                    {canManageGroup && activeChat.chat_type === "group" && (
                      <button onClick={() => void toggleMessagePin(message)}>
                        {message.pinned ? "Открепить" : "Закрепить"}
                      </button>
                    )}
                  </div>}
                  <div className="message-reactions">
                    <AnimatePresence initial={false}>{message.reactions.map(reaction => <motion.button layout initial={{ scale: 0, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0, opacity: 0 }} whileTap={{ scale: 0.85 }} transition={POP} key={reaction.emoji} className={`reaction-chip ${reaction.reacted ? "reacted" : ""}`} onClick={() => void toggleReaction(message, reaction.emoji)} aria-label={`Поставить ${reaction.emoji}, сейчас ${reaction.count} реакций`}>{reaction.emoji} {reaction.count}</motion.button>)}</AnimatePresence>
                    <button className="reaction-add" onClick={() => setReactionMenuFor(reactionMenuFor === message.id ? null : message.id)} aria-expanded={reactionMenuFor === message.id}>Добавить реакцию</button>
                    {reactionMenuFor === message.id && <div className="reaction-menu">{REACTION_EMOJIS.map(emoji => <button key={emoji} onClick={() => { void toggleReaction(message, emoji); setReactionMenuFor(null); }} aria-label={`Поставить реакцию ${emoji}`}>{emoji}</button>)}<ReactionMore onPick={emoji => { void toggleReaction(message, emoji); setReactionMenuFor(null); }} /></div>}
                  </div>
                </motion.div></Fragment>
              ))}
              </AnimatePresence>
              {currentMessages.length === 0 && <div className="empty-chat">Начните разговор — отправьте первое сообщение.</div>}
            </div>
            <div className="composer-area">
              <JumpToLatest key={activeChat?.id} targetRef={messagesContainerRef} />
              {replyTo && <div className="reply-compose">
                <div><strong>Ответ {replyTo.sender_name}</strong><span>{replyTo.body}</span></div>
                <button type="button" onClick={() => setReplyTo(null)}>Отменить ответ</button>
              </div>}
              <form className="composer" onSubmit={sendMessage}>
              {editingMessageId !== null && <button className="composer-cancel" type="button" onClick={() => { setEditingMessageId(null); setDraft(""); }} aria-label="Отменить изменение" title="Отменить изменение">
                <span className="composer-cancel-label">Отменить изменение</span>
                <span className="composer-cancel-compact" aria-hidden="true">×</span>
              </button>}
              <input ref={attachmentInputRef} className="attachment-input" type="file" accept="image/*,video/*,audio/*,.pdf,.txt,.doc,.docx,.zip" onChange={event => {
                const file = event.target.files?.[0];
                if (file) void uploadAttachment(file);
              }} aria-label="Выбрать файл" />
              <button className="button-secondary attach-button" type="button" onClick={() => attachmentInputRef.current?.click()} disabled={uploading || recordingVoice} aria-label="Добавить файл" title="Добавить файл">
                <span className="attach-label">{uploading ? "Загрузка…" : "Добавить файл"}</span>
                <span className="attach-compact-label" aria-hidden="true">{uploading ? "…" : <Icon name="clip" />}</span>
              </button>
              {editingMessageId === null && <div className="composer-emoji-wrap">
                <button className="composer-tool-button" type="button" onClick={() => setEmojiPickerOpen(open => !open)} aria-label="Добавить эмодзи" aria-expanded={emojiPickerOpen} title="Эмодзи"><Icon name="smile" /></button>
                {emojiPickerOpen && <div className="emoji-pop"><EmojiPanel onPick={insertComposerEmoji} /></div>}
              </div>}
              {editingMessageId === null && <div className={`voice-controls ${recordingVoice ? "is-recording" : ""}`}>
                {recordingVoice ? <>
                  <span className="recording-timer" role="timer" aria-label={`Запись ${recordingSeconds} секунд`}>● {String(Math.floor(recordingSeconds / 60)).padStart(2, "0")}:{String(recordingSeconds % 60).padStart(2, "0")}</span>
                  <button className="voice-send-button" type="button" onClick={() => finishVoiceRecording()} aria-label="Остановить и отправить голосовое сообщение">Готово</button>
                  <button className="voice-cancel-button" type="button" onClick={() => finishVoiceRecording(true)} aria-label="Отменить запись">×</button>
                </> : <button className="composer-tool-button voice-record-button" type="button" onClick={() => void startVoiceRecording()} disabled={uploading} aria-label="Записать голосовое сообщение" title="Голосовое сообщение">
                  {uploading ? "…" : <Icon name="mic" />}
                </button>}
              </div>}
              <label className="composer-input-label">
                <span className="visually-hidden">{editingMessageId !== null ? "Изменить сообщение" : "Текст сообщения"}</span>
                <textarea ref={textareaRef} value={draft} onChange={event => {
                  setDraft(event.target.value);
                    if (activeChat && editingMessageId === null) localStorage.setItem(`stark_draft_${activeChat.id}`, event.target.value);
                }} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && appSettings.enterToSend) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} placeholder={editingMessageId !== null ? "Изменить сообщение" : "Напишите сообщение…"} maxLength={10000} rows={1} />
              </label>
              <button className="button-primary send" type="submit" disabled={!draft.trim() || sending || recordingVoice} aria-label={sending ? "Отправка…" : editingMessageId !== null ? "Сохранить изменение" : "Отправить"}>
                <span className="send-label">{sending ? "Отправка…" : editingMessageId !== null ? "Сохранить" : "Отправить"}</span>
                <span className="send-compact" aria-hidden="true">{sending ? "…" : editingMessageId !== null ? "✓" : <Icon name="send" />}</span>
              </button>
              </form>
              <p className="composer-hint">Enter — отправить · Shift + Enter — новая строка · Черновик сохраняется на этом устройстве</p>
            </div>
          </>
        ) : (
          <motion.div key={pathname} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.22, ease: "easeOut" }} className="empty-state"><Image className="brand" src="/stark-icon.png" alt="STARK" width={44} height={44} /><h2>Ваши разговоры — в STARK</h2><p>Выберите чат, найдите собеседника или создайте группу.</p>
            <div className="empty-state-actions">
              <button className="button-secondary mobile-empty-action" onClick={() => setMobileListOpen(true)}>Открыть список чатов</button>
              <Link className="primary-link" href="/contacts">Найти собеседника</Link>
              <button className="button-secondary" onClick={() => {
                setGroupError("");
                setGroupTitle("");
                setGroupSearch("");
                setGroupSearchResults([]);
                setGroupMembersToAdd([]);
                setGroupCreatorOpen(true);
              }}>Создать группу</button>
            </div>
          </motion.div>
        )}
      </section>

      <aside className="details" aria-label="Сведения о чате">
        {activeChat ? (
          <>
            <button className="details-close button-secondary" onClick={() => setDetailsOpen(false)}>Закрыть сведения</button>
            <div className="details-profile">
              <div className="avatar">{activeChat.title[0]?.toUpperCase() || "S"}</div>
              <h2>{activeChat.title}</h2><p>{activeChat.peer_username ? `@${activeChat.peer_username}` : activeChat.chat_type === "direct" ? "Избранное" : "Групповой чат"}</p>
            </div>
            <section className="details-section">
              <h3>Настройки чата</h3>
              <p className="detail-note">{activeChat.chat_type === "direct" ? "Личный диалог между аккаунтами STARK." : "Управление группой и её участниками."}</p>
              <div className="details-actions">
                <button className="button-secondary" onClick={() => void updateChatState({ pinned: !activeChat.pinned })}>
                  {activeChat.pinned ? "Открепить чат" : "Закрепить чат"}
                </button>
                <button className="button-secondary" onClick={() => void updateChatState({ archived: !activeChat.archived })}>
                  {activeChat.archived ? "Вернуть из архива" : "Архивировать чат"}
                </button>
                <button className="button-secondary clear-chat-button" onClick={() => setClearChatOpen(true)}>
                  Очистить историю
                </button>
              </div>
            </section>
            {activeChat.chat_type === "group" && <section className="details-section group-members">
              <div className="section-heading"><h3>Участники</h3><span>{chatMembers.length}</span></div>
              <p className="detail-note">{canManageGroup ? "Вы можете управлять участниками группы." : "Список участников группы."}</p>
              {canManageGroup && <label className="field-label">
                <span>Добавить участника</span>
                <input type="search" value={memberSearch} onChange={event => {
                  setMemberSearchResults([]);
                  setMemberSearch(event.target.value);
                }} placeholder="Имя или username" />
              </label>}
              {memberSearchResults.length > 0 && <div className="member-search-results">
                {memberSearchResults.map(user => <button key={user.id} onClick={() => void addGroupMember(user)}>
                  <span>{user.display_name} <small>@{user.username}</small></span><span>Добавить</span>
                </button>)}
              </div>}
              {memberError && <p className="error" role="alert">{memberError}</p>}
              <ul className="member-list">
                {chatMembers.map(member => <li key={member.user_id}>
                  <span className="member-avatar">{member.display_name[0]?.toUpperCase() || "?"}</span>
                  <span className="member-name"><strong>{member.display_name}</strong><small>@{member.username} · {member.role === "owner" ? "Владелец" : member.role === "admin" ? "Администратор" : "Участник"}</small></span>
                  {currentGroupRole === "owner" && member.user_id !== me?.id && <button className="member-action" onClick={() => void updateGroupMemberRole(member.user_id, member.role === "admin" ? "member" : "admin")}>
                    {member.role === "admin" ? "Снять админку" : "Назначить админом"}
                  </button>}
                  {canManageGroup && member.user_id !== me?.id && member.role !== "owner" && <button className="member-action member-remove" onClick={() => void removeGroupMember(member.user_id)}>Удалить</button>}
                </li>)}
              </ul>
            </section>}
          </>
        ) : (
          <div className="details-placeholder"><strong>STARK</strong><span>Выберите чат, чтобы увидеть его сведения</span></div>
        )}
      </aside>
    </main>
    <AnimatePresence>
      {groupCreatorOpen && <motion.div
        className="modal-backdrop"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        onClick={() => setGroupCreatorOpen(false)}
      >
        <motion.section
          ref={groupDialogRef}
          className="group-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="group-dialog-title"
          initial={{ opacity: 0, y: 18, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 10, scale: 0.99 }}
          transition={{ duration: 0.2, ease: "easeOut" }}
          onClick={event => event.stopPropagation()}
        >
          <header className="group-dialog-header">
            <div>
              <h2 id="group-dialog-title">Создать группу</h2>
              <p>Выберите название и добавьте хотя бы одного участника.</p>
            </div>
            <button className="button-secondary" type="button" onClick={() => setGroupCreatorOpen(false)}>Закрыть</button>
          </header>
          <form id="create-group-form" className="group-dialog-body" onSubmit={createGroup}>
            <label className="field-label" htmlFor="group-title">
              <span>Название группы</span>
              <input id="group-title" value={groupTitle} onChange={event => setGroupTitle(event.target.value)} maxLength={128} required autoFocus />
            </label>
            <label className="field-label" htmlFor="group-member-search">
              <span>Найти участников по имени или username</span>
              <input id="group-member-search" type="search" value={groupSearch} onChange={event => {
                setGroupSearchResults([]);
                setGroupSearch(event.target.value);
              }} placeholder="Например, username" />
            </label>
            {groupMembersToAdd.length > 0 && <div className="selected-members" aria-label="Выбранные участники">
              {groupMembersToAdd.map(user => <span className="selected-member" key={user.id}>
                {user.display_name}
                <button type="button" aria-label={`Убрать ${user.display_name}`} onClick={() => setGroupMembersToAdd(current => current.filter(item => item.id !== user.id))}>Убрать</button>
              </span>)}
            </div>}
            {groupSearchResults.length > 0 && <div className="group-search-results" aria-label="Результаты поиска пользователей">
              {groupSearchResults
                .filter(user => !groupMembersToAdd.some(member => member.id === user.id))
                .map(user => <button type="button" key={user.id} onClick={() => {
                  setGroupMembersToAdd(current => [...current, user]);
                  setGroupSearch("");
                  setGroupSearchResults([]);
                }}>
                  <span>{user.display_name}<small>@{user.username}</small></span>
                  <span>Добавить</span>
                </button>)}
            </div>}
            {groupSearch.trim().length > 0 && groupSearch.trim().length < 2 && <p className="list-hint">Введите минимум 2 символа для поиска.</p>}
            {groupError && <p className="error" role="alert">{groupError}</p>}
            {groupMembersToAdd.length === 0 && <p className="list-hint">Чтобы создать группу, добавьте одного или нескольких пользователей.</p>}
          </form>
          <footer className="group-dialog-footer">
            <button className="button-secondary" type="button" onClick={() => setGroupCreatorOpen(false)}>Отмена</button>
            <button className="button-primary" type="submit" form="create-group-form" disabled={creatingGroup || !groupTitle.trim() || groupMembersToAdd.length === 0}>
              {creatingGroup ? "Создаём группу…" : "Создать группу"}
            </button>
          </footer>
        </motion.section>
      </motion.div>}
    </AnimatePresence>
    <AnimatePresence>
      {clearChatOpen && activeChat && <motion.div
        className="modal-backdrop"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        onClick={() => { if (!clearingChat) setClearChatOpen(false); }}
      >
        <motion.section
          className="group-dialog clear-chat-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="clear-chat-title"
          aria-describedby="clear-chat-description"
          initial={{ opacity: 0, y: 18, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 10, scale: 0.99 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
          onClick={event => event.stopPropagation()}
        >
          <header className="group-dialog-header">
            <div>
              <h2 id="clear-chat-title">Очистить чат?</h2>
              <p id="clear-chat-description">Выберите, у кого исчезнет история переписки с «{activeChat.title}».</p>
            </div>
            <button className="button-secondary" type="button" onClick={() => setClearChatOpen(false)} disabled={clearingChat}>Закрыть</button>
          </header>
          <div className="clear-chat-options">
            <button className="button-secondary" type="button" onClick={() => void clearChat(false)} disabled={clearingChat}>
              <strong>Только у меня</strong>
              <span>История останется у собеседника.</span>
            </button>
            <button className="button-secondary danger-action" type="button" onClick={() => void clearChat(true)} disabled={clearingChat}>
              <strong>{clearingChat ? "Очищаем…" : "У всех участников"}</strong>
              <span>История чата будет удалена для всех без возможности восстановления.</span>
            </button>
          </div>
          <footer className="group-dialog-footer">
            <button className="button-secondary" type="button" onClick={() => setClearChatOpen(false)} disabled={clearingChat}>Отмена</button>
          </footer>
        </motion.section>
      </motion.div>}
    </AnimatePresence>
    <AnimatePresence>
    {callPhase !== "idle" && <motion.div
      className="call-backdrop"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18, ease: "easeOut" }}
    >
      <motion.section
        className="call-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Звонок STARK"
        initial={{ opacity: 0, y: 16, scale: 0.985 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: 8, scale: 0.99 }}
        transition={{ duration: 0.22, ease: "easeOut" }}
      >
        <div className="call-dialog-head">
          <div><h2>{incomingCall ? "Входящий звонок" : activeCall?.peerName || "Звонок"}</h2><p>{callPhase === "incoming" ? (incomingCall?.mode === "video" ? "Видеозвонок" : "Аудиозвонок") : callPhase === "calling" ? "Вызов…" : callPhase === "connecting" ? "Подключение…" : "Соединение установлено"}</p></div>
          {callPhase !== "incoming" && <button className="button-secondary" onClick={rejectOrEndCall}>Завершить звонок</button>}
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
      </motion.section>
    </motion.div>}
    </AnimatePresence>
    {callError && callPhase === "idle" && <div className="toast-error call-toast" role="alert"><span>{callError}</span><button className="button-secondary" onClick={() => setCallError("")}>Закрыть</button></div>}
    </>
  );
}
