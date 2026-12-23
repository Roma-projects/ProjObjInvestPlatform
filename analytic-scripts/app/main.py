"""Запускает health endpoint и RabbitMQ consumer для расчётного сервиса."""

from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.consumer import consumer
from shared.observability import instrument_app


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await consumer.start()
    yield
    await consumer.stop()


app = FastAPI(title="Analytic Scripts", lifespan=lifespan)
instrument_app(app, "analytic-scripts")


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok", "service": "analytic-scripts"}
