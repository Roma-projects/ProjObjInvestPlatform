"""Для чего нужен этот файл:
Описывает HTTP-маршруты этой части API и связывает адреса и методы запросов с функциями-обработчиками.
"""

from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query

from app.dependencies import require_gateway
from app.services.catalog_analytics import RANGE_HOURS, CatalogRow, summarize_catalog
from app.schemas.search import (
    CatalogQueryRequest,
    CatalogMapRequest,
    SearchResponse,
    SuggestRequest,
    SuggestResponse,
)
from app.services.search_service import search_service

router = APIRouter(prefix="/api/v1/search", tags=["search"], dependencies=[Depends(require_gateway)])


def _as_aware(value: datetime | None) -> datetime | None:
    """Mongo returns naive UTC datetimes; the analytics math compares aware values only."""
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


@router.get("/analytics/summary")
async def catalog_analytics_summary(
    range_key: str = Query(default="7d", alias="range", pattern="^(24h|7d|30d)$"),
) -> dict:
    """Catalog metrics for moderators. The gateway enforces the moderator role on this path."""
    window_start = datetime.now(timezone.utc) - timedelta(hours=RANGE_HOURS[range_key])
    raw = await search_service.catalog_rows_for_analytics(window_start)
    rows = [
        CatalogRow(
            business_type=item.get("business_type"),
            verification_status=item.get("verification_status"),
            published_at=_as_aware(item.get("published_at")),
        )
        for item in raw
    ]
    return summarize_catalog(rows, range_key)


@router.get("/catalog")
async def search_catalog(
    q: str | None = Query(None, max_length=120),
    business_type: str | None = None,
    min_price: float | None = Query(None, ge=0),
    max_price: float | None = Query(None, ge=0),
    verification_status: str | None = Query(None, pattern="^(all|basic|deep)$"),
    sort: str = Query("newest", pattern="^(newest|price_asc|price_desc)$"),
    cursor: str | None = None,
    limit: int = Query(20, ge=1, le=100),
) -> dict:
    """Return public business cards; the cursor keeps page boundaries stable."""
    return await search_service.search_businesses(
        q=q, business_type=business_type, min_price=min_price, max_price=max_price,
        verification_status=verification_status, sort=sort, cursor=cursor, limit=limit,
    )


@router.post("/catalog/query")
async def search_catalog_json(body: CatalogQueryRequest) -> dict:
    """Filter public businesses from a JSON body so browser filters need no query string."""
    return await search_service.search_businesses(
        q=body.q,
        business_type=body.business_type,
        min_price=body.min_price,
        max_price=body.max_price,
        verification_status=None if body.verification_status == "all" else body.verification_status,
        sort=body.sort,
        cursor=body.cursor,
        limit=body.limit,
        deal_composition=body.deal_composition,
        property_type=body.property_type,
        property_condition=body.property_condition,
        transfer_method=body.transfer_method,
        revenue_trend=body.revenue_trend,
        city=body.city,
    )


@router.post("/catalog/map")
async def catalog_map_json(body: CatalogMapRequest) -> dict:
    """Return coordinates and titles for published listings using a JSON body."""
    return await search_service.map_businesses(body.model_dump(exclude_none=True))


@router.get("/catalog/seller/{seller_id}")
async def get_seller_catalog(seller_id: str) -> dict:
    items = await search_service.get_seller_businesses(seller_id)
    return {"items": items}


@router.get("/catalog/{listing_id}")
async def get_catalog_business(listing_id: str) -> dict:
    item = await search_service.get_business(listing_id)
    if item is None:
        raise HTTPException(status_code=404, detail="Published listing not found")
    return item


@router.get("", response_model=SearchResponse)
async def search(
    q: str | None = None,
    min_price: float | None = None,
    max_price: float | None = None,
    rooms: int | None = None,
    min_area: float | None = None,
    max_area: float | None = None,
    type: str | None = None,
    lat_min: float | None = None,
    lat_max: float | None = None,
    lng_min: float | None = None,
    lng_max: float | None = None,
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
) -> SearchResponse:
    return await search_service.search(
        q=q,
        min_price=min_price,
        max_price=max_price,
        rooms=rooms,
        min_area=min_area,
        max_area=max_area,
        listing_type=type,
        lat_min=lat_min,
        lat_max=lat_max,
        lng_min=lng_min,
        lng_max=lng_max,
        page=page,
        page_size=page_size,
    )


@router.get("/suggest", response_model=SuggestResponse)
async def suggest(
    q: str = Query(..., min_length=1),
    limit: int = Query(10, ge=1, le=50),
) -> SuggestResponse:
    return await search_service.suggest(q, limit=limit)


@router.post("/suggest", response_model=SuggestResponse)
async def suggest_json(body: SuggestRequest) -> SuggestResponse:
    """JSON variant for search suggestions; keeps search terms out of the URL."""
    return await search_service.suggest(body.q, limit=body.limit)
