"""Запускает health endpoint, MongoDB индексы и consumer очереди Parsers."""

from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.config import get_settings
from app.storage import MongoStorage
from app.worker import ParserQueueConsumer
from shared.observability import instrument_app

settings = get_settings()
storage = MongoStorage()
consumer = ParserQueueConsumer(storage)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Подключает базу и очередь при старте и закрывает их при завершении."""
    await storage.connect()
    await consumer.start(settings.rabbitmq_url)
    yield
    await consumer.stop()
    await storage.close()


app = FastAPI(title="Parsers", lifespan=lifespan)
instrument_app(app, "parsers")


@app.get("/health")
async def health() -> dict[str, str]:
    """Сообщает Docker Compose, что веб-процесс Parsers отвечает."""
    return {"status": "ok", "service": "parsers"}
