"""Для чего нужен этот файл:
Собирает настройки из переменных окружения. Так адреса баз данных и другие параметры можно менять без правки исходного кода.
"""

from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env", env_file_encoding="utf-8", extra="ignore"
    )

    database_url: str
    rabbitmq_url: str
    auth_url: str = "http://api-gateway:8000"
    auth_internal_url: str = "http://auth-service:8000"
    tinode_url: str = "wss://tinode:6060/tinode"
    tinode_api_key: str = Field(min_length=1)
    tinode_auth_bridge_secret: str = Field(min_length=32)
    gateway_shared_secret: str = Field(min_length=32)
    auth_moderation_secret: str = Field(min_length=32)
    tinode_tls_ca_file: str = "/run/tinode-tls/server.crt"
    tinode_max_upload_bytes: int = 8 * 1024 * 1024
    log_level: str = "INFO"
    service_name: str = "messaging-service"
    service_port: int = 8004

@lru_cache
def get_settings() -> Settings:
    return Settings()
