from functools import lru_cache

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    app_name: str = "STARK"
    environment: str = "development"
    database_url: str = "sqlite+aiosqlite:///./stark.db"
    jwt_secret: str = "change-this-secret-before-production"
    jwt_algorithm: str = "HS256"
    access_token_minutes: int = 60 * 24 * 7
    cors_origins: str = "http://localhost:3000,http://127.0.0.1:3000,http://172.19.0.1:3000"
    @model_validator(mode="after")
    def require_production_secret(self):
        if self.environment == "production" and (len(self.jwt_secret) < 32 or self.jwt_secret.startswith("change-this")):
            raise ValueError("JWT_SECRET must be a random value of 32+ characters")
        return self

    stun_urls: str = "stun:stun.l.google.com:19302"
    turn_urls: str = ""
    turn_shared_secret: str = ""

    @property
    def cors_origin_list(self) -> list[str]:
        return [item.strip() for item in self.cors_origins.split(",") if item.strip()]

    @property
    def stun_url_list(self) -> list[str]:
        return [item.strip() for item in self.stun_urls.split(",") if item.strip()]

    @property
    def turn_url_list(self) -> list[str]:
        return [item.strip() for item in self.turn_urls.split(",") if item.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()
