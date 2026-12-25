from datetime import datetime

import unicodedata
from pydantic import field_validator
from pydantic import BaseModel, EmailStr, Field


class RegisterRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=8, max_length=128)
    username: str = Field(pattern=r"^[A-Za-z0-9_]{3,64}$")
    display_name: str = Field(min_length=1, max_length=128)


class LoginRequest(BaseModel):
    email: EmailStr
    password: str


class ProfileUpdateRequest(BaseModel):
    username: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_]{3,64}$")
    display_name: str | None = Field(default=None, min_length=1, max_length=128)
    bio: str | None = Field(default=None, max_length=500)


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"


class UserResponse(BaseModel):
    id: int
    email: str | None
    username: str
    display_name: str
    avatar_url: str | None = None
    bio: str | None = None
    status: str


class PublicUserResponse(BaseModel):
    id: int
    username: str
    display_name: str
    avatar_url: str | None = None
    bio: str | None = None
    status: str


class ChatCreateRequest(BaseModel):
    title: str = Field(min_length=1, max_length=128)
    member_ids: list[int] = Field(default_factory=list)


class ChatMemberUpdateRequest(BaseModel):
    role: str = Field(pattern=r"^(member|admin|owner)$")


class ChatMemberResponse(BaseModel):
    id: int
    user_id: int
    username: str
    display_name: str
    role: str
    pinned: bool = False
    archived: bool = False


class ChatResponse(BaseModel):
    id: int
    title: str
    chat_type: str
    avatar_url: str | None = None
    peer_id: int | None = None
    peer_username: str | None = None
    pinned: bool = False
    archived: bool = False
    draft: str | None = None


class MessageCreateRequest(BaseModel):
    body: str = Field(min_length=1, max_length=10000)
    reply_to_id: int | None = None
    forwarded_from_id: int | None = None


class MessageUpdateRequest(BaseModel):
    body: str = Field(min_length=1, max_length=10000)


class ChatStateUpdateRequest(BaseModel):
    pinned: bool | None = None
    archived: bool | None = None
    draft: str | None = None


class MessageReactionRequest(BaseModel):
    emoji: str = Field(min_length=1, max_length=8)

    @field_validator("emoji")
    @classmethod
    def only_emoji(cls, value: str) -> str:
        kinds = [unicodedata.category(c) for c in value]
        if "So" not in kinds or any(k not in {"So", "Sk", "Mn", "Me", "Cf"} for k in kinds):
            raise ValueError("Expected an emoji")
        return value


class MessageReactionSummary(BaseModel):
    emoji: str
    count: int
    reacted: bool


class MessageResponse(BaseModel):
    id: int
    chat_id: int
    sender_id: int
    sender_name: str
    body: str
    edited: bool
    deleted_for_all: bool
    pinned: bool = False
    reply_to_id: int | None = None
    forwarded_from_id: int | None = None
    attachment_url: str | None = None
    attachment_name: str | None = None
    attachment_type: str | None = None
    attachment_size: int | None = None
    created_at: datetime
    reactions: list[MessageReactionSummary] = Field(default_factory=list)
