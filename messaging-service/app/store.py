"""Store the mapping between application UUIDs and Tinode-generated UIDs."""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import String, Uuid, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from app.config import get_settings

settings = get_settings()
engine = create_async_engine(settings.database_url, pool_pre_ping=True)
SessionLocal = async_sessionmaker(engine, expire_on_commit=False)


class Base(DeclarativeBase):
    pass


class TinodeIdentity(Base):
    __tablename__ = "tinode_identities"

    user_id: Mapped[UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True)
    tinode_uid: Mapped[str] = mapped_column(String(32), unique=True, nullable=False)


async def init_store() -> None:
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)


async def close_store() -> None:
    await engine.dispose()


async def tinode_uid_for(user_id: UUID) -> str | None:
    async with SessionLocal() as session:
        return await session.scalar(select(TinodeIdentity.tinode_uid).where(TinodeIdentity.user_id == user_id))


async def bind_tinode_uid(user_id: UUID, tinode_uid: str) -> None:
    async with SessionLocal() as session:
        row = await session.get(TinodeIdentity, user_id)
        if row is None:
            session.add(TinodeIdentity(user_id=user_id, tinode_uid=tinode_uid))
        elif row.tinode_uid != tinode_uid:
            raise ValueError("Tinode identity is already linked to another UID")
        await session.commit()


async def user_id_for_tinode_uid(tinode_uid: str) -> UUID | None:
    async with SessionLocal() as session:
        return await session.scalar(select(TinodeIdentity.user_id).where(TinodeIdentity.tinode_uid == tinode_uid))
