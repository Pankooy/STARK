import base64
import hashlib
import hmac
import os
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import (
    Depends,
    FastAPI,
    HTTPException,
    Query,
    Response,
    UploadFile,
    File,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from fastapi.staticfiles import StaticFiles
from sqlalchemy import Integer, delete, func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from .config import get_settings
from .database import SessionLocal, engine, get_db
from .models import (
    Base,
    Chat,
    ChatMember,
    ChatType,
    Message,
    MessageHiddenForUser,
    MessageReaction,
    User,
)
from .schemas import (
    ChatCreateRequest,
    ChatResponse,
    ChatMemberResponse,
    ChatMemberUpdateRequest,
    ChatStateUpdateRequest,
    LoginRequest,
    MessageCreateRequest,
    MessageReactionRequest,
    MessageReactionSummary,
    MessageResponse,
    MessageUpdateRequest,
    ProfileUpdateRequest,
    PublicUserResponse,
    RegisterRequest,
    TokenResponse,
    UserResponse,
)
from .security import (
    create_access_token,
    decode_access_token,
    hash_password,
    verify_password,
)

settings = get_settings()
bearer = HTTPBearer(auto_error=True)

SCHEMA_ADDITIONS = (
    ("chat_members", "pinned", "BOOLEAN NOT NULL DEFAULT FALSE"),
    ("chat_members", "archived", "BOOLEAN NOT NULL DEFAULT FALSE"),
    ("chat_members", "draft", "TEXT"),
    ("messages", "pinned", "BOOLEAN NOT NULL DEFAULT FALSE"),
    (
        "messages",
        "reply_to_id",
        "INTEGER REFERENCES messages(id) ON DELETE SET NULL",
    ),
    (
        "messages",
        "forwarded_from_id",
        "INTEGER REFERENCES messages(id) ON DELETE SET NULL",
    ),
    ("messages", "attachment_url", "TEXT"),
    ("messages", "attachment_name", "VARCHAR(255)"),
    ("messages", "attachment_type", "VARCHAR(128)"),
    ("messages", "attachment_size", "INTEGER"),
)


@asynccontextmanager
async def lifespan(app: FastAPI):
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
        if connection.dialect.name == "sqlite":
            for table, column, definition in SCHEMA_ADDITIONS:
                result = await connection.execute(text(f"PRAGMA table_info({table})"))
                names = {row[1] for row in result.fetchall()}
                if column not in names:
                    await connection.execute(
                        text(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
                    )
        elif connection.dialect.name == "postgresql":
            for table, column, definition in SCHEMA_ADDITIONS:
                await connection.execute(
                    text(
                        f"ALTER TABLE {table} ADD COLUMN IF NOT EXISTS "
                        f"{column} {definition}"
                    )
                )
    yield


app = FastAPI(title="STARK API", version="0.1.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=list(
        dict.fromkeys(
            [
                "https://stark-rosy-omega.vercel.app",
                *settings.cors_origin_list,
            ]
        )
    ),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

UPLOAD_DIR = Path(os.getenv("UPLOAD_DIR", "./uploads")).resolve()
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/uploads", StaticFiles(directory=str(UPLOAD_DIR)), name="uploads")


def remove_uploaded_file(url: str | None) -> None:
    if not url or not url.startswith("/uploads/"):
        return
    file_path = (UPLOAD_DIR / Path(url).name).resolve()
    if file_path.parent != UPLOAD_DIR:
        return
    try:
        file_path.unlink()
    except FileNotFoundError:
        pass


async def get_bearer_user(
    credentials: HTTPAuthorizationCredentials = Depends(bearer),
    db: AsyncSession = Depends(get_db),
) -> User:
    user_id = decode_access_token(credentials.credentials)
    if user_id is None:
        raise HTTPException(status_code=401, detail="Invalid token")
    user = await db.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=401, detail="User no longer exists")
    return user


@app.get("/api/health")
async def health() -> dict[str, str]:
    return {"status": "ok", "service": "stark-api"}


@app.get("/api/calls/ice-servers")
async def call_ice_servers(
    response: Response,
    current: User = Depends(get_bearer_user),
) -> dict[str, list[dict[str, object]]]:
    response.headers["Cache-Control"] = "no-store"
    ice_servers: list[dict[str, str] | list[str]] = [{"urls": settings.stun_url_list}]
    if settings.turn_url_list and settings.turn_shared_secret:
        expiry = int(time.time()) + 3600
        username = f"{expiry}:{current.id}"
        credential = base64.b64encode(
            hmac.new(
                settings.turn_shared_secret.encode(),
                username.encode(),
                hashlib.sha1,
            ).digest()
        ).decode()
        ice_servers.append(
            {
                "urls": settings.turn_url_list,
                "username": username,
                "credential": credential,
            }
        )
    return {"ice_servers": ice_servers}


@app.post("/api/auth/register", response_model=TokenResponse, status_code=201)
async def register(payload: RegisterRequest, db: AsyncSession = Depends(get_db)):
    existing = await db.scalar(
        select(User).where(
            (func.lower(User.email) == str(payload.email).lower())
            | (func.lower(User.username) == payload.username.lower())
        )
    )
    if existing:
        raise HTTPException(
            status_code=409, detail="Email or username is already in use"
        )

    user = User(
        email=str(payload.email),
        username=payload.username,
        display_name=payload.display_name,
        password_hash=hash_password(payload.password),
    )
    db.add(user)
    await db.flush()

    chat = Chat(title="Избранное", chat_type=ChatType.DIRECT)
    db.add(chat)
    await db.flush()
    db.add(ChatMember(chat_id=chat.id, user_id=user.id, role="owner"))
    await db.commit()
    await db.refresh(user)
    return TokenResponse(access_token=create_access_token(str(user.id)))


@app.post("/api/auth/login", response_model=TokenResponse)
async def login(payload: LoginRequest, db: AsyncSession = Depends(get_db)):
    user = await db.scalar(
        select(User).where(func.lower(User.email) == str(payload.email).lower())
    )
    if user is None or not verify_password(payload.password, user.password_hash):
        raise HTTPException(status_code=401, detail="Incorrect email or password")
    return TokenResponse(access_token=create_access_token(str(user.id)))


@app.get("/api/me", response_model=UserResponse)
async def me(user: User = Depends(get_bearer_user)):
    return user


@app.patch("/api/me", response_model=UserResponse)
async def update_me(
    payload: ProfileUpdateRequest,
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    updates = payload.model_dump(exclude_unset=True)
    if not updates:
        raise HTTPException(status_code=400, detail="No profile fields were provided")
    if "username" in updates:
        if updates["username"] is None:
            raise HTTPException(status_code=422, detail="Username cannot be empty")
        existing = await db.scalar(
            select(User).where(
                func.lower(User.username) == updates["username"].lower(),
                User.id != current.id,
            )
        )
        if existing:
            raise HTTPException(status_code=409, detail="Username is already in use")
    if "display_name" in updates:
        if updates["display_name"] is None:
            raise HTTPException(status_code=422, detail="Display name cannot be empty")
        updates["display_name"] = updates["display_name"].strip()
        if not updates["display_name"]:
            raise HTTPException(status_code=422, detail="Display name cannot be empty")
    if "bio" in updates and updates["bio"] is not None:
        updates["bio"] = updates["bio"].strip() or None

    for field, value in updates.items():
        setattr(current, field, value)
    await db.commit()
    await db.refresh(current)
    return current


@app.get("/api/users/search", response_model=list[PublicUserResponse])
async def search_users(
    q: str = Query(min_length=1, max_length=64),
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    pattern = f"%{q.lower()}%"
    users = await db.scalars(
        select(User)
        .where(
            (User.username.ilike(pattern) | User.display_name.ilike(pattern))
            & (User.id != current.id)
        )
        .limit(20)
    )
    return list(users)


@app.post("/api/chats/direct/{user_id}", response_model=ChatResponse)
async def start_direct_chat(
    user_id: int,
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    if user_id == current.id:
        raise HTTPException(
            status_code=400, detail="Use Saved Messages to chat with yourself"
        )

    peer = await db.get(User, user_id)
    if peer is None:
        raise HTTPException(status_code=404, detail="User not found")

    member_ids = (
        select(ChatMember.chat_id)
        .where(ChatMember.user_id.in_([current.id, peer.id]))
        .group_by(ChatMember.chat_id)
        .having(func.count(ChatMember.user_id) == 2)
    )
    existing = await db.scalar(
        select(Chat)
        .join(ChatMember, ChatMember.chat_id == Chat.id)
        .where(
            Chat.id.in_(member_ids),
            Chat.chat_type == ChatType.DIRECT,
        )
        .limit(1)
    )
    if existing is None:
        chat = Chat(title=peer.display_name, chat_type=ChatType.DIRECT)
        db.add(chat)
        await db.flush()
        db.add_all(
            [
                ChatMember(chat_id=chat.id, user_id=current.id, role="member"),
                ChatMember(chat_id=chat.id, user_id=peer.id, role="member"),
            ]
        )
        await db.commit()
        await db.refresh(chat)
        existing = chat
    return ChatResponse(
        id=existing.id,
        title=peer.display_name,
        chat_type=existing.chat_type.value,
        avatar_url=peer.avatar_url,
        peer_id=peer.id,
        peer_username=peer.username,
    )


@app.post("/api/chats", response_model=ChatResponse, status_code=201)
async def create_chat(
    payload: ChatCreateRequest,
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    chat_type = ChatType.GROUP if payload.member_ids else ChatType.DIRECT
    chat = Chat(title=payload.title, chat_type=chat_type)
    db.add(chat)
    await db.flush()
    db.add(ChatMember(chat_id=chat.id, user_id=current.id, role="owner"))
    for user_id in set(payload.member_ids):
        if await db.get(User, user_id):
            db.add(ChatMember(chat_id=chat.id, user_id=user_id, role="member"))
    await db.commit()
    await db.refresh(chat)
    return ChatResponse(
        id=chat.id,
        title=chat.title,
        chat_type=chat.chat_type.value,
        avatar_url=chat.avatar_url,
    )


@app.get("/api/chats/{chat_id}/members", response_model=list[ChatMemberResponse])
async def list_chat_members(
    chat_id: int,
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    membership = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id,
            ChatMember.user_id == current.id,
        )
    )
    if membership is None:
        raise HTTPException(status_code=403, detail="Not a member of this chat")
    rows = await db.execute(
        select(ChatMember, User)
        .join(User, User.id == ChatMember.user_id)
        .where(ChatMember.chat_id == chat_id)
        .order_by(ChatMember.role.desc(), User.display_name.asc())
    )
    return [
        ChatMemberResponse(
            id=member.id,
            user_id=user.id,
            username=user.username,
            display_name=user.display_name,
            role=member.role,
            pinned=member.pinned,
            archived=member.archived,
        )
        for member, user in rows.all()
    ]


@app.post("/api/chats/{chat_id}/members/{user_id}", status_code=201)
async def add_chat_member(
    chat_id: int,
    user_id: int,
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    membership = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id,
            ChatMember.user_id == current.id,
        )
    )
    if membership is None or membership.role not in {"admin", "owner"}:
        raise HTTPException(
            status_code=403, detail="Only administrators can add members"
        )
    chat = await db.get(Chat, chat_id)
    if chat is None or chat.chat_type != ChatType.GROUP:
        raise HTTPException(status_code=404, detail="Group not found")
    if await db.get(User, user_id) is None:
        raise HTTPException(status_code=404, detail="User not found")
    existing = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id,
            ChatMember.user_id == user_id,
        )
    )
    if existing:
        raise HTTPException(status_code=409, detail="User is already a member")
    db.add(ChatMember(chat_id=chat_id, user_id=user_id, role="member"))
    await db.commit()
    return {"added": True}


@app.delete("/api/chats/{chat_id}/members/{user_id}", status_code=204)
async def remove_chat_member(
    chat_id: int,
    user_id: int,
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    membership = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id,
            ChatMember.user_id == current.id,
        )
    )
    if membership is None or membership.role not in {"admin", "owner"}:
        raise HTTPException(
            status_code=403, detail="Only administrators can remove members"
        )
    if user_id == current.id:
        raise HTTPException(
            status_code=409, detail="Use the leave-chat action to remove yourself"
        )
    target = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id,
            ChatMember.user_id == user_id,
        )
    )
    if target is None:
        raise HTTPException(status_code=404, detail="Member not found")
    if target.role == "owner" and membership.role != "owner":
        raise HTTPException(status_code=403, detail="Owner cannot be removed")
    await db.delete(target)
    await db.commit()
    return Response(status_code=204)


@app.patch("/api/chats/{chat_id}/members/{user_id}")
async def update_chat_member_role(
    chat_id: int,
    user_id: int,
    payload: ChatMemberUpdateRequest,
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    membership = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id,
            ChatMember.user_id == current.id,
        )
    )
    if membership is None or membership.role != "owner":
        raise HTTPException(status_code=403, detail="Only the owner can change roles")
    target = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id,
            ChatMember.user_id == user_id,
        )
    )
    if target is None:
        raise HTTPException(status_code=404, detail="Member not found")
    if payload.role == "owner" and target.user_id != current.id:
        membership.role = "admin"
    target.role = payload.role
    await db.commit()
    return {"role": target.role}


@app.get("/api/chats", response_model=list[ChatResponse])
async def list_chats(
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    chats = await db.execute(
        select(Chat, ChatMember.pinned, ChatMember.archived, ChatMember.draft)
        .join(ChatMember, ChatMember.chat_id == Chat.id)
        .where(ChatMember.user_id == current.id)
        .order_by(ChatMember.pinned.desc(), Chat.created_at.desc())
    )
    results = []
    for chat, pinned, archived, draft in chats.all():
        if chat.chat_type == ChatType.DIRECT:
            peer_member = await db.scalar(
                select(ChatMember)
                .where(ChatMember.chat_id == chat.id, ChatMember.user_id != current.id)
                .limit(1)
            )
            peer = await db.get(User, peer_member.user_id) if peer_member else None
            results.append(
                ChatResponse(
                    id=chat.id,
                    title=peer.display_name if peer else chat.title,
                    chat_type=chat.chat_type.value,
                    avatar_url=peer.avatar_url if peer else chat.avatar_url,
                    peer_id=peer.id if peer else None,
                    peer_username=peer.username if peer else None,
                    pinned=pinned,
                    archived=archived,
                    draft=draft,
                )
            )
        else:
            results.append(
                ChatResponse(
                    id=chat.id,
                    title=chat.title,
                    chat_type=chat.chat_type.value,
                    avatar_url=chat.avatar_url,
                    pinned=pinned,
                    archived=archived,
                    draft=draft,
                )
            )
    return results


@app.get("/api/chats/{chat_id}/messages", response_model=list[MessageResponse])
async def list_messages(
    chat_id: int,
    limit: int = Query(default=50, ge=1, le=100),
    before_id: int | None = Query(default=None, ge=1),
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    member = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id, ChatMember.user_id == current.id
        )
    )
    if member is None:
        raise HTTPException(status_code=403, detail="Not a member of this chat")
    query = (
        select(Message, User.display_name)
        .join(User, User.id == Message.sender_id)
        .where(Message.chat_id == chat_id)
        .where(
            ~select(MessageHiddenForUser.id)
            .where(
                MessageHiddenForUser.message_id == Message.id,
                MessageHiddenForUser.user_id == current.id,
            )
            .exists()
        )
    )
    if before_id is not None:
        query = query.where(Message.id < before_id)
    rows = await db.execute(query.order_by(Message.created_at.desc()).limit(limit))
    message_rows = rows.all()
    message_ids = [message.id for message, _ in message_rows]
    reaction_rows = []
    if message_ids:
        reaction_rows = (
            await db.execute(
                select(
                    MessageReaction.message_id,
                    MessageReaction.emoji,
                    func.count(MessageReaction.id),
                    func.max(func.cast(MessageReaction.user_id == current.id, Integer)),
                )
                .where(MessageReaction.message_id.in_(message_ids))
                .group_by(MessageReaction.message_id, MessageReaction.emoji)
            )
        ).all()
    reactions_by_message: dict[int, list[MessageReactionSummary]] = {}
    for message_id, emoji, count, reacted in reaction_rows:
        reactions_by_message.setdefault(message_id, []).append(
            MessageReactionSummary(emoji=emoji, count=count, reacted=bool(reacted))
        )
    response = [
        MessageResponse(
            id=message.id,
            chat_id=message.chat_id,
            sender_id=message.sender_id,
            sender_name=sender_name,
            body=message.body,
            edited=message.edited,
            deleted_for_all=message.deleted_for_all,
            pinned=message.pinned,
            reply_to_id=message.reply_to_id,
            forwarded_from_id=message.forwarded_from_id,
            attachment_url=message.attachment_url,
            attachment_name=message.attachment_name,
            attachment_type=message.attachment_type,
            attachment_size=message.attachment_size,
            created_at=message.created_at,
            reactions=reactions_by_message.get(message.id, []),
        )
        for message, sender_name in reversed(message_rows)
    ]
    return response


@app.post(
    "/api/chats/{chat_id}/messages", response_model=MessageResponse, status_code=201
)
async def send_message(
    chat_id: int,
    payload: MessageCreateRequest,
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    member = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id, ChatMember.user_id == current.id
        )
    )
    if member is None:
        raise HTTPException(status_code=403, detail="Not a member of this chat")
    if payload.reply_to_id is not None:
        replied = await db.scalar(
            select(Message).where(
                Message.id == payload.reply_to_id,
                Message.chat_id == chat_id,
            )
        )
        if replied is None:
            raise HTTPException(status_code=404, detail="Reply message not found")
    if payload.forwarded_from_id is not None:
        forwarded = await db.get(Message, payload.forwarded_from_id)
        if forwarded is None:
            raise HTTPException(status_code=404, detail="Forwarded message not found")
    message = Message(
        chat_id=chat_id,
        sender_id=current.id,
        body=payload.body,
        reply_to_id=payload.reply_to_id,
        forwarded_from_id=payload.forwarded_from_id,
    )
    db.add(message)
    await db.commit()
    await db.refresh(message)
    await realtime.broadcast(
        chat_id,
        {
            "type": "message",
            "message": {
                "id": message.id,
                "chat_id": message.chat_id,
                "sender_id": message.sender_id,
                "sender_name": current.display_name,
                "body": message.body,
                "edited": message.edited,
                "deleted_for_all": message.deleted_for_all,
                "pinned": message.pinned,
                "reply_to_id": message.reply_to_id,
                "forwarded_from_id": message.forwarded_from_id,
                "attachment_url": message.attachment_url,
                "attachment_name": message.attachment_name,
                "attachment_type": message.attachment_type,
                "attachment_size": message.attachment_size,
                "created_at": message.created_at.isoformat(),
                "reactions": [],
            },
        },
    )
    recipient_ids = await db.scalars(
        select(ChatMember.user_id).where(
            ChatMember.chat_id == chat_id,
            ChatMember.user_id != current.id,
        )
    )
    for recipient_id in recipient_ids:
        await call_connections.send_all(
            recipient_id,
            {
                "type": "notification:message",
                "chat_id": chat_id,
                "sender_id": current.id,
                "sender_name": current.display_name,
                "body": message.body,
            },
        )
    return MessageResponse(
        id=message.id,
        chat_id=message.chat_id,
        sender_id=message.sender_id,
        sender_name=current.display_name,
        body=message.body,
        edited=message.edited,
        deleted_for_all=message.deleted_for_all,
        pinned=message.pinned,
        reply_to_id=message.reply_to_id,
        forwarded_from_id=message.forwarded_from_id,
        attachment_url=message.attachment_url,
        attachment_name=message.attachment_name,
        attachment_type=message.attachment_type,
        attachment_size=message.attachment_size,
        created_at=message.created_at,
    )


@app.post(
    "/api/chats/{chat_id}/messages/{message_id}/reactions",
    response_model=list[MessageReactionSummary],
)
async def toggle_message_reaction(
    chat_id: int,
    message_id: int,
    payload: MessageReactionRequest,
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    member = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id,
            ChatMember.user_id == current.id,
        )
    )
    if member is None:
        raise HTTPException(status_code=403, detail="Not a member of this chat")
    message = await db.scalar(
        select(Message).where(Message.id == message_id, Message.chat_id == chat_id)
    )
    if message is None:
        raise HTTPException(status_code=404, detail="Message not found")

    reaction = await db.scalar(
        select(MessageReaction).where(
            MessageReaction.message_id == message_id,
            MessageReaction.user_id == current.id,
            MessageReaction.emoji == payload.emoji,
        )
    )
    if reaction is None:
        db.add(
            MessageReaction(
                message_id=message_id,
                user_id=current.id,
                emoji=payload.emoji,
            )
        )
    else:
        await db.delete(reaction)
    await db.commit()

    rows = (
        await db.execute(
            select(
                MessageReaction.emoji,
                func.count(MessageReaction.id),
                func.max(func.cast(MessageReaction.user_id == current.id, Integer)),
            )
            .where(MessageReaction.message_id == message_id)
            .group_by(MessageReaction.emoji)
        )
    ).all()
    summaries = [
        MessageReactionSummary(emoji=emoji, count=count, reacted=bool(reacted))
        for emoji, count, reacted in rows
    ]
    await realtime.broadcast(
        chat_id,
        {
            "type": "reaction",
            "message_id": message_id,
            "reactions": [item.model_dump() for item in summaries],
        },
    )
    return summaries


@app.patch("/api/chats/{chat_id}/messages/{message_id}", response_model=MessageResponse)
async def edit_message(
    chat_id: int,
    message_id: int,
    payload: MessageUpdateRequest,
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    message = await db.scalar(
        select(Message).where(Message.id == message_id, Message.chat_id == chat_id)
    )
    if message is None:
        raise HTTPException(status_code=404, detail="Message not found")
    if message.sender_id != current.id:
        raise HTTPException(
            status_code=403, detail="Only the author can edit this message"
        )
    if message.deleted_for_all:
        raise HTTPException(status_code=409, detail="Deleted messages cannot be edited")
    message.body = payload.body
    message.edited = True
    await db.commit()
    await db.refresh(message)
    await realtime.broadcast(
        chat_id,
        {
            "type": "message_edit",
            "message": {
                "id": message.id,
                "chat_id": message.chat_id,
                "sender_id": message.sender_id,
                "sender_name": current.display_name,
                "body": message.body,
                "edited": True,
                "deleted_for_all": False,
                "created_at": message.created_at.isoformat(),
                "reactions": [],
            },
        },
    )
    return MessageResponse(
        id=message.id,
        chat_id=message.chat_id,
        sender_id=message.sender_id,
        sender_name=current.display_name,
        body=message.body,
        edited=True,
        deleted_for_all=False,
        pinned=message.pinned,
        reply_to_id=message.reply_to_id,
        forwarded_from_id=message.forwarded_from_id,
        created_at=message.created_at,
    )


@app.delete("/api/chats/{chat_id}/messages/{message_id}", status_code=204)
async def delete_message(
    chat_id: int,
    message_id: int,
    for_all: bool = Query(default=False),
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    member = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id, ChatMember.user_id == current.id
        )
    )
    if member is None:
        raise HTTPException(status_code=403, detail="Not a member of this chat")
    message = await db.scalar(
        select(Message).where(Message.id == message_id, Message.chat_id == chat_id)
    )
    if message is None:
        raise HTTPException(status_code=404, detail="Message not found")
    if for_all:
        if message.sender_id != current.id:
            raise HTTPException(
                status_code=403, detail="Only the author can delete this message for everyone"
            )
        attachment_url = message.attachment_url
        message.deleted_for_all = True
        message.body = "Сообщение удалено"
        message.attachment_url = None
        message.attachment_name = None
        message.attachment_type = None
        message.attachment_size = None
        await db.execute(
            delete(MessageReaction).where(MessageReaction.message_id == message_id)
        )
        await db.commit()
        remove_uploaded_file(attachment_url)
        await realtime.broadcast(
            chat_id,
            {
                "type": "message_delete",
                "message_id": message.id,
                "body": message.body,
            },
        )
    else:
        hidden = await db.scalar(
            select(MessageHiddenForUser).where(
                MessageHiddenForUser.message_id == message_id,
                MessageHiddenForUser.user_id == current.id,
            )
        )
        if hidden is None:
            db.add(
                MessageHiddenForUser(message_id=message_id, user_id=current.id)
            )
            await db.commit()
        await realtime.broadcast(
            chat_id,
            {
                "type": "message_hide",
                "message_id": message_id,
                "user_id": current.id,
            },
        )
    return Response(status_code=204)


@app.delete("/api/chats/{chat_id}/messages", status_code=204)
async def clear_chat_messages(
    chat_id: int,
    for_all: bool = Query(default=False),
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    member = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id, ChatMember.user_id == current.id
        )
    )
    if member is None:
        raise HTTPException(status_code=403, detail="Not a member of this chat")

    if for_all:
        message_ids = select(Message.id).where(Message.chat_id == chat_id)
        attachment_urls = list(
            await db.scalars(
                select(Message.attachment_url).where(Message.chat_id == chat_id)
            )
        )
        await db.execute(
            delete(MessageReaction).where(MessageReaction.message_id.in_(message_ids))
        )
        await db.execute(
            delete(MessageHiddenForUser).where(
                MessageHiddenForUser.message_id.in_(message_ids)
            )
        )
        await db.execute(delete(Message).where(Message.chat_id == chat_id))
        await db.execute(
            update(ChatMember).where(ChatMember.chat_id == chat_id).values(draft=None)
        )
        await db.commit()
        for attachment_url in attachment_urls:
            remove_uploaded_file(attachment_url)
        await realtime.broadcast(chat_id, {"type": "chat_clear"})
    else:
        message_ids = list(
            await db.scalars(select(Message.id).where(Message.chat_id == chat_id))
        )
        hidden_ids = await db.scalars(
            select(MessageHiddenForUser.message_id).where(
                MessageHiddenForUser.user_id == current.id,
                MessageHiddenForUser.message_id.in_(message_ids),
            )
        )
        already_hidden = set(hidden_ids)
        db.add_all(
            MessageHiddenForUser(message_id=message_id, user_id=current.id)
            for message_id in message_ids
            if message_id not in already_hidden
        )
        member.draft = None
        await db.commit()
        await realtime.broadcast(
            chat_id, {"type": "chat_clear_for_user", "user_id": current.id}
        )
    return Response(status_code=204)


@app.post("/api/chats/{chat_id}/messages/{message_id}/pin")
async def pin_message(
    chat_id: int,
    message_id: int,
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    member = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id,
            ChatMember.user_id == current.id,
        )
    )
    if member is None:
        raise HTTPException(status_code=403, detail="Not a member of this chat")
    if member.role not in {"admin", "owner"}:
        raise HTTPException(
            status_code=403, detail="Only administrators can pin messages"
        )
    message = await db.scalar(
        select(Message).where(Message.id == message_id, Message.chat_id == chat_id)
    )
    if message is None:
        raise HTTPException(status_code=404, detail="Message not found")
    message.pinned = not message.pinned
    await db.commit()
    await realtime.broadcast(
        chat_id,
        {"type": "message_pin", "message_id": message.id, "pinned": message.pinned},
    )
    return {"pinned": message.pinned}


@app.get("/api/chats/search", response_model=list[ChatResponse])
async def search_chats(
    q: str = Query(min_length=1, max_length=64),
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    pattern = f"%{q.lower()}%"
    chats = await db.scalars(
        select(Chat)
        .join(ChatMember, ChatMember.chat_id == Chat.id)
        .where(ChatMember.user_id == current.id, func.lower(Chat.title).like(pattern))
        .limit(50)
    )
    return [
        ChatResponse(
            id=chat.id,
            title=chat.title,
            chat_type=chat.chat_type.value,
            avatar_url=chat.avatar_url,
        )
        for chat in chats
    ]


@app.get("/api/chats/{chat_id}/search", response_model=list[MessageResponse])
async def search_messages(
    chat_id: int,
    q: str = Query(min_length=1, max_length=256),
    limit: int = Query(default=50, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    member = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id,
            ChatMember.user_id == current.id,
        )
    )
    if member is None:
        raise HTTPException(status_code=403, detail="Not a member of this chat")
    rows = await db.execute(
        select(Message, User.display_name)
        .join(User, User.id == Message.sender_id)
        .where(
            Message.chat_id == chat_id,
            Message.body.ilike(f"%{q}%"),
            ~select(MessageHiddenForUser.id)
            .where(
                MessageHiddenForUser.message_id == Message.id,
                MessageHiddenForUser.user_id == current.id,
            )
            .exists(),
        )
        .order_by(Message.created_at.desc())
        .limit(limit)
    )
    return [
        MessageResponse(
            id=message.id,
            chat_id=message.chat_id,
            sender_id=message.sender_id,
            sender_name=sender_name,
            body=message.body,
            edited=message.edited,
            deleted_for_all=message.deleted_for_all,
            pinned=message.pinned,
            reply_to_id=message.reply_to_id,
            forwarded_from_id=message.forwarded_from_id,
            attachment_url=message.attachment_url,
            attachment_name=message.attachment_name,
            attachment_type=message.attachment_type,
            attachment_size=message.attachment_size,
            created_at=message.created_at,
        )
        for message, sender_name in rows.all()
    ]


@app.post(
    "/api/chats/{chat_id}/attachments", response_model=MessageResponse, status_code=201
)
async def upload_attachment(
    chat_id: int,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    member = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id,
            ChatMember.user_id == current.id,
        )
    )
    if member is None:
        raise HTTPException(status_code=403, detail="Not a member of this chat")
    content_type = (file.content_type or "application/octet-stream").split(";", 1)[0]
    if content_type not in {
        "image/jpeg",
        "image/png",
        "image/gif",
        "image/webp",
        "video/mp4",
        "video/webm",
        "audio/mpeg",
        "audio/mp4",
        "audio/webm",
        "audio/ogg",
        "application/pdf",
        "text/plain",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/zip",
    }:
        raise HTTPException(status_code=415, detail="File type is not supported")
    data = await file.read(25 * 1024 * 1024 + 1)
    if len(data) > 25 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="File exceeds the 25 MB limit")
    safe_name = Path(file.filename or "attachment").name
    stored_name = f"{uuid.uuid4().hex}_{safe_name}"
    (UPLOAD_DIR / stored_name).write_bytes(data)
    url = f"/uploads/{stored_name}"
    message = Message(
        chat_id=chat_id,
        sender_id=current.id,
        body=f"📎 {safe_name}",
        attachment_url=url,
        attachment_name=safe_name,
        attachment_type=content_type,
        attachment_size=len(data),
    )
    db.add(message)
    await db.commit()
    await db.refresh(message)
    await realtime.broadcast(
        chat_id,
        {
            "type": "message",
            "message": {
                "id": message.id,
                "chat_id": message.chat_id,
                "sender_id": message.sender_id,
                "sender_name": current.display_name,
                "body": message.body,
                "edited": False,
                "deleted_for_all": False,
                "pinned": False,
                "attachment_url": url,
                "attachment_name": safe_name,
                "attachment_type": content_type,
                "attachment_size": len(data),
                "created_at": message.created_at.isoformat(),
                "reactions": [],
            },
        },
    )
    return MessageResponse(
        id=message.id,
        chat_id=message.chat_id,
        sender_id=message.sender_id,
        sender_name=current.display_name,
        body=message.body,
        edited=False,
        deleted_for_all=False,
        pinned=False,
        attachment_url=url,
        attachment_name=safe_name,
        attachment_type=content_type,
        attachment_size=len(data),
        created_at=message.created_at,
    )


@app.patch("/api/chats/{chat_id}/state")
async def update_chat_state(
    chat_id: int,
    payload: ChatStateUpdateRequest,
    db: AsyncSession = Depends(get_db),
    current: User = Depends(get_bearer_user),
):
    member = await db.scalar(
        select(ChatMember).where(
            ChatMember.chat_id == chat_id,
            ChatMember.user_id == current.id,
        )
    )
    if member is None:
        raise HTTPException(status_code=403, detail="Not a member of this chat")
    updates = payload.model_dump(exclude_unset=True)
    for field, value in updates.items():
        setattr(member, field, value)
    await db.commit()
    return {"pinned": member.pinned, "archived": member.archived, "draft": member.draft}


class Realtime:
    def __init__(self):
        self.connections: dict[int, set[WebSocket]] = {}

    async def connect(self, chat_id: int, socket: WebSocket):
        await socket.accept()
        self.connections.setdefault(chat_id, set()).add(socket)

    def disconnect(self, chat_id: int, socket: WebSocket):
        self.connections.setdefault(chat_id, set()).discard(socket)

    async def broadcast(self, chat_id: int, payload: dict):
        for socket in list(self.connections.get(chat_id, set())):
            try:
                await socket.send_json(payload)
            except (RuntimeError, WebSocketDisconnect):
                self.disconnect(chat_id, socket)


realtime = Realtime()


class CallConnections:
    def __init__(self):
        self.connections: dict[int, set[WebSocket]] = {}
        self.call_routes: dict[tuple[int, str], dict[int, WebSocket]] = {}

    async def connect(self, user_id: int, socket: WebSocket):
        await socket.accept()
        self.connections.setdefault(user_id, set()).add(socket)

    async def disconnect(self, user_id: int, socket: WebSocket):
        self.connections.setdefault(user_id, set()).discard(socket)
        for route_key, participants in list(self.call_routes.items()):
            if participants.get(user_id) is not socket:
                continue
            peer_id = next(
                (
                    participant_id
                    for participant_id in participants
                    if participant_id != user_id
                ),
                None,
            )
            peer_socket = participants.get(peer_id) if peer_id is not None else None
            if peer_socket is not None:
                try:
                    await peer_socket.send_json(
                        {
                            "type": "call:end",
                            "chat_id": route_key[0],
                            "call_id": route_key[1],
                            "from_user_id": user_id,
                        }
                    )
                except (RuntimeError, WebSocketDisconnect):
                    self.connections.get(peer_id, set()).discard(peer_socket)
            self.call_routes.pop(route_key, None)

    async def send_all(self, user_id: int, payload: dict) -> bool:
        sent = False
        for socket in list(self.connections.get(user_id, set())):
            try:
                await socket.send_json(payload)
                sent = True
            except (RuntimeError, WebSocketDisconnect):
                self.connections.get(user_id, set()).discard(socket)
        return sent

    async def relay(
        self,
        sender_id: int,
        target_id: int,
        sender_socket: WebSocket,
        payload: dict,
    ) -> bool:
        route_key = (payload["chat_id"], payload["call_id"])
        if payload["type"] == "call:invite":
            target_sockets = self.connections.get(target_id, set())
            if route_key in self.call_routes or not target_sockets:
                return False
            target_socket = next(iter(target_sockets))
            self.call_routes[route_key] = {
                sender_id: sender_socket,
                target_id: target_socket,
            }
        else:
            participants = self.call_routes.get(route_key)
            if (
                participants is None
                or participants.get(sender_id) is not sender_socket
                or participants.get(target_id) is None
            ):
                return False
            target_socket = participants[target_id]

        try:
            await target_socket.send_json(payload)
        except (RuntimeError, WebSocketDisconnect):
            self.connections.get(target_id, set()).discard(target_socket)
            self.call_routes.pop(route_key, None)
            return False
        if payload["type"] in {"call:reject", "call:busy", "call:end"}:
            self.call_routes.pop(route_key, None)
        return True


call_connections = CallConnections()


CALL_SIGNAL_TYPES = {
    "call:invite",
    "call:accept",
    "call:reject",
    "call:busy",
    "call:offer",
    "call:answer",
    "call:ice",
    "call:end",
}


async def validate_direct_call_members(
    chat_id: int, sender_id: int, target_id: int
) -> bool:
    async with SessionLocal() as db:
        chat = await db.get(Chat, chat_id)
        if chat is None or chat.chat_type != ChatType.DIRECT:
            return False
        member_ids = set(
            await db.scalars(
                select(ChatMember.user_id).where(ChatMember.chat_id == chat_id)
            )
        )
        return member_ids == {sender_id, target_id}


def sanitize_call_signal(
    payload: dict, sender_id: int, sender_name: str
) -> dict | None:
    event_type = payload.get("type")
    if event_type not in CALL_SIGNAL_TYPES:
        return None
    call_id = payload.get("call_id")
    chat_id = payload.get("chat_id")
    target_id = payload.get("to_user_id")
    if (
        not isinstance(call_id, str)
        or not 1 <= len(call_id) <= 64
        or not isinstance(chat_id, int)
        or isinstance(chat_id, bool)
        or chat_id < 1
        or not isinstance(target_id, int)
        or isinstance(target_id, bool)
        or target_id < 1
        or target_id == sender_id
    ):
        return None
    signal = {
        "type": event_type,
        "chat_id": chat_id,
        "call_id": call_id,
        "from_user_id": sender_id,
        "from_name": sender_name,
    }
    if event_type == "call:invite":
        mode = payload.get("mode")
        if mode not in {"audio", "video"}:
            return None
        signal["mode"] = mode
    elif event_type in {"call:offer", "call:answer"}:
        description = payload.get("description")
        if (
            not isinstance(description, dict)
            or description.get("type") != event_type.split(":")[1]
            or not isinstance(description.get("sdp"), str)
            or not 1 <= len(description["sdp"]) <= 50000
        ):
            return None
        signal["description"] = {
            "type": description["type"],
            "sdp": description["sdp"],
        }
    elif event_type == "call:ice":
        candidate = payload.get("candidate")
        if candidate is not None:
            if (
                not isinstance(candidate, dict)
                or not isinstance(candidate.get("candidate"), str)
                or len(candidate["candidate"]) > 2048
            ):
                return None
            signal["candidate"] = {
                key: candidate.get(key)
                for key in ("candidate", "sdpMid", "sdpMLineIndex", "usernameFragment")
            }
    return signal


@app.websocket("/api/ws/calls")
async def call_socket(websocket: WebSocket, token: str = Query(min_length=1)):
    user_id = decode_access_token(token)
    if user_id is None:
        await websocket.close(code=1008)
        return
    async with SessionLocal() as db:
        user = await db.get(User, user_id)
    if user is None:
        await websocket.close(code=1008)
        return

    await call_connections.connect(user_id, websocket)
    try:
        while True:
            payload = await websocket.receive_json()
            if not isinstance(payload, dict):
                await websocket.send_json(
                    {
                        "type": "call:error",
                        "message": "Некорректное событие звонка",
                    }
                )
                continue
            signal = sanitize_call_signal(payload, user_id, user.display_name)
            target_id = payload.get("to_user_id")
            if (
                signal is None
                or not isinstance(target_id, int)
                or isinstance(target_id, bool)
            ):
                await websocket.send_json(
                    {
                        "type": "call:error",
                        "message": "Некорректное событие звонка",
                    }
                )
                continue
            if not await validate_direct_call_members(
                signal["chat_id"], user_id, target_id
            ):
                await websocket.send_json(
                    {
                        "type": "call:error",
                        "call_id": signal["call_id"],
                        "message": "Звонки доступны только участникам личного чата",
                    }
                )
                continue
            forwarded = await call_connections.relay(
                user_id, target_id, websocket, signal
            )
            if not forwarded and signal["type"] == "call:invite":
                await websocket.send_json(
                    {
                        "type": "call:unavailable",
                        "call_id": signal["call_id"],
                    }
                )
            elif not forwarded:
                await websocket.send_json(
                    {
                        "type": "call:error",
                        "call_id": signal["call_id"],
                        "message": "Звонок завершён или соединение уже закрыто",
                    }
                )
    except WebSocketDisconnect:
        pass
    finally:
        await call_connections.disconnect(user_id, websocket)


@app.websocket("/api/ws/chats/{chat_id}")
async def chat_socket(
    websocket: WebSocket, chat_id: int, token: str = Query(min_length=1)
):
    user_id = decode_access_token(token)
    if user_id is None:
        await websocket.close(code=1008)
        return
    async with SessionLocal() as db:
        member = await db.scalar(
            select(ChatMember).where(
                ChatMember.chat_id == chat_id, ChatMember.user_id == user_id
            )
        )
    if member is None:
        await websocket.close(code=1008)
        return
    await realtime.connect(chat_id, websocket)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        realtime.disconnect(chat_id, websocket)
