from datetime import datetime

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


class ChatResponse(BaseModel):
    id: int
    title: str
    chat_type: str
    avatar_url: str | None = None
    peer_id: int | None = None
    peer_username: str | None = None


class MessageCreateRequest(BaseModel):
    body: str = Field(min_length=1, max_length=10000)


class MessageReactionRequest(BaseModel):
    emoji: str = Field(pattern=r"^(👍|❤️|😂|😮|😢|🔥)$")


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
    created_at: datetime
    reactions: list[MessageReactionSummary] = Field(default_factory=list)
