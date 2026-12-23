"""Для чего нужен этот файл:
Точка входа микросервиса messaging-service: создаёт FastAPI-приложение, подключает маршруты и настраивает запуск и остановку.
"""

import logging
from contextlib import asynccontextmanager

import aio_pika
from fastapi import FastAPI

from app.config import get_settings
from app.store import close_store, init_store
from app.api import router as messaging_router, tinode_router
from shared.observability import instrument_app

settings = get_settings()
logging.basicConfig(
    level=getattr(logging, settings.log_level.upper(), logging.INFO),
    format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
)
logger = logging.getLogger(settings.service_name)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    logger.info("Starting %s", settings.service_name)
    await init_store()
    _app.state.rabbit_connection = await aio_pika.connect_robust(settings.rabbitmq_url)
    channel = await _app.state.rabbit_connection.channel(publisher_confirms=True)
    _app.state.messaging_exchange = await channel.declare_exchange(
        "messaging", aio_pika.ExchangeType.TOPIC, durable=True,
    )
    yield
    await _app.state.rabbit_connection.close()
    await close_store()
    logger.info("Stopped %s", settings.service_name)


app = FastAPI(
    title="Messaging Service",
    description="Tinode authentication bridge and UUID identity mapping with PostgreSQL persistence",
    version="0.1.0",
    lifespan=lifespan,
)
instrument_app(app, settings.service_name)

@app.get("/health")
async def health() -> dict:
    return {"status": "ok", "service": settings.service_name}


app.include_router(messaging_router)
app.include_router(tinode_router)
