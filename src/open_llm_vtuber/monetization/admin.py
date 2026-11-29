"""Admin API behind the /admin dashboard.

Only accounts listed in ADMIN_EMAILS get in; every request is checked here, the
page itself holds no secrets. Every change an admin makes is written to the
admin_audit table with who did it.
"""

from __future__ import annotations

import datetime as dt
import time
from typing import Any, Optional, Protocol

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel

from .auth import AuthService
from .metering import UsageMeter
from .store import MonetizationStore, User
from .stream_events import StreamEventIngestor
from .tiers import ACTIVE_STATUSES, PRICE_LABELS, Tier, entitlements_for

COMP_STATUS = "comped"  # subscription_status for plans an admin granted
DAY_S = 86400


class LiveSessions(Protocol):
    def live_sessions(self) -> list: ...

    async def disconnect_session(self, client_uid: str, reason: str = "") -> bool: ...

    async def disconnect_user(self, user_id: str, reason: str = "") -> int: ...


def monthly_price(tier: Tier) -> float:
    """Monthly price in dollars, read from the plan labels ("$14.99/mo")."""
    label = PRICE_LABELS[tier].lstrip("$").split("/")[0]
    try:
        return float(label)
    except ValueError:
        return 0.0


def _days_back(today: str, n: int) -> list:
    end = dt.date.fromisoformat(today)
    return [(end - dt.timedelta(days=i)).isoformat() for i in range(n - 1, -1, -1)]


class PlanChange(BaseModel):
    tier: Tier


class DisableChange(BaseModel):
    disabled: bool


def build_admin_router(
    auth: AuthService,
    store: MonetizationStore,
    meter: UsageMeter,
    stream: StreamEventIngestor,
    admin_emails: frozenset,
    sessions: Any,
) -> APIRouter:
    """`sessions` is a zero-argument callable returning the live-session
    handler (or None before the WebSocket route exists)."""
    router = APIRouter(prefix="/admin/api", tags=["admin"])

    def require_admin(user: User = Depends(auth.current_user)) -> User:
        if user.email not in admin_emails:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Admins only")
        return user

    def live() -> Optional[LiveSessions]:
        return sessions()

    def target(user_id: str) -> User:
        user = store.get_user(user_id)
        if user is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "No such user")
        return user

    def user_row(user: User, usage_today: Any, usage_week: Any = None) -> dict:
        ent = entitlements_for(user.tier)
        return {
            "id": user.id,
            "email": user.email,
            "tier": user.tier.value,
            "subscription_status": user.subscription_status,
            "stripe_customer": bool(user.stripe_customer_id),
            "paying": user.subscription_status in ACTIVE_STATUSES,
            "disabled": user.disabled,
            "admin": user.email in admin_emails,
            "created_at": user.created_at,
            "voice_seconds_today": round(usage_today.voice_seconds, 1),
            "vision_calls_today": usage_today.vision_calls,
            "voice_seconds_7d": round(usage_week.voice_seconds, 1)
            if usage_week
            else None,
            "vision_calls_7d": usage_week.vision_calls if usage_week else None,
            "voice_limit_s": ent.voice_seconds_per_day,
            "vision_limit": ent.vision_calls_per_day,
        }

    @router.get("/me")
    def me(admin: User = Depends(require_admin)) -> dict:
        return {"email": admin.email}

    @router.get("/overview")
    def overview(_: User = Depends(require_admin)) -> dict:
        now = time.time()
        today = meter.today()

        plans = {t.value: {"paying": 0, "comped": 0, "other": 0} for t in Tier}
        total = disabled = 0
        for tier, sub_status, is_disabled, count in store.tier_counts():
            total += count
            if is_disabled:
                disabled += count
                continue
            bucket = (
                "paying"
                if sub_status in ACTIVE_STATUSES
                else "comped"
                if sub_status == COMP_STATUS
                else "other"
            )
            plans[tier][bucket] += count
        mrr = sum(
            plans[t.value]["paying"] * monthly_price(t) for t in (Tier.PRO, Tier.VIP)
        )

        days30 = _days_back(today, 30)
        signups = {d: 0 for d in days30}
        start = dt.datetime.fromisoformat(days30[0]).replace(tzinfo=dt.timezone.utc)
        for ts in store.signups_since(start.timestamp()):
            day = dt.datetime.fromtimestamp(ts, dt.timezone.utc).date().isoformat()
            if day in signups:
                signups[day] += 1

        days14 = _days_back(today, 14)
        usage = store.usage_by_day(tuple(days14))
        usage_series = [
            {
                "day": d,
                "voice_minutes": round(usage.get(d, (0, 0, 0))[0] / 60, 1),
                "vision_calls": usage.get(d, (0, 0, 0))[1],
                "active_users": usage.get(d, (0, 0, 0))[2],
            }
            for d in days14
        ]

        handler = live()
        sessions = handler.live_sessions() if handler else []
        modes = {"chat": 0, "game": 0, "cook": 0}
        for s in sessions:
            if s["mode"] in modes:
                modes[s["mode"]] += 1

        return {
            "generated_at": now,
            "users": {"total": total, "disabled": disabled},
            "plans": plans,
            "mrr_usd": round(mrr, 2),
            "signups": {
                "last_7d": sum(list(signups.values())[-7:]),
                "last_30d": sum(signups.values()),
                "series": [{"day": d, "count": c} for d, c in signups.items()],
            },
            "today": usage_series[-1],
            "usage_series": usage_series,
            "live": {"sessions": len(sessions), "modes": modes},
            "stream_queue": len(stream.queue),
        }

    @router.get("/users")
    def users(
        q: str = Query("", max_length=100),
        tier: Optional[Tier] = None,
        limit: int = Query(25, ge=1, le=100),
        offset: int = Query(0, ge=0),
        _: User = Depends(require_admin),
    ) -> dict:
        today = meter.today()
        week = tuple(_days_back(today, 7))
        rows, total = store.list_users(
            q.strip(), tier.value if tier else None, limit, offset, week
        )
        return {
            "total": total,
            "users": [
                user_row(u, store.get_usage(u.id, today), week_usage)
                for u, week_usage in rows
            ],
        }

    @router.post("/users/{user_id}/plan")
    async def set_plan(
        user_id: str, body: PlanChange, admin: User = Depends(require_admin)
    ) -> dict:
        user = target(user_id)
        if user.subscription_status in ACTIVE_STATUSES:
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "This user pays through Stripe. Change their plan in the Stripe "
                "dashboard, or the next Stripe update would undo it.",
            )
        new_status = None if body.tier == Tier.FREE else COMP_STATUS
        store.set_subscription(user.id, user.subscription_id, new_status, body.tier)
        store.add_audit(
            admin.email,
            "set_plan",
            user.email,
            f"{user.tier.value} -> {body.tier.value}",
        )
        updated = target(user_id)
        return user_row(updated, store.get_usage(user_id, meter.today()))

    @router.post("/users/{user_id}/disabled")
    async def set_disabled(
        user_id: str, body: DisableChange, admin: User = Depends(require_admin)
    ) -> dict:
        user = target(user_id)
        if user.id == admin.id and body.disabled:
            raise HTTPException(
                status.HTTP_400_BAD_REQUEST, "You can't disable yourself"
            )
        store.set_disabled(user.id, body.disabled)
        kicked = 0
        handler = live()
        if body.disabled and handler:
            kicked = await handler.disconnect_user(user.id, "account disabled")
        store.add_audit(
            admin.email,
            "disable" if body.disabled else "enable",
            user.email,
            f"{kicked} session(s) closed" if kicked else "",
        )
        updated = target(user_id)
        return user_row(updated, store.get_usage(user_id, meter.today()))

    @router.post("/users/{user_id}/reset-usage")
    async def reset_usage(user_id: str, admin: User = Depends(require_admin)) -> dict:
        user = target(user_id)
        today = meter.today()
        before = store.get_usage(user.id, today)
        store.reset_usage(user.id, today)
        store.add_audit(
            admin.email,
            "reset_usage",
            user.email,
            f"{round(before.voice_seconds / 60, 1)} voice min, {before.vision_calls} vision",
        )
        return user_row(user, store.get_usage(user.id, today))

    @router.get("/sessions")
    def sessions_list(_: User = Depends(require_admin)) -> dict:
        handler = live()
        return {"sessions": handler.live_sessions() if handler else []}

    @router.post("/sessions/{session_id}/disconnect")
    async def disconnect(session_id: str, admin: User = Depends(require_admin)) -> dict:
        handler = live()
        found = next(
            (
                s
                for s in (handler.live_sessions() if handler else [])
                if s["id"] == session_id
            ),
            None,
        )
        if found is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Session already ended")
        await handler.disconnect_session(session_id, "disconnected by admin")
        store.add_audit(
            admin.email, "disconnect", found["email"] or "guest", session_id[:8]
        )
        return {"ok": True}

    @router.get("/stream-events")
    def stream_events(_: User = Depends(require_admin)) -> dict:
        events = []
        for entry in reversed(stream.recent):
            ev = entry["event"]
            events.append(
                {
                    "at": entry["at"],
                    "status": entry["status"],
                    "platform": ev.platform,
                    "kind": ev.kind,
                    "viewer": ev.viewer,
                    "amount_usd": ev.amount_usd,
                    "count": ev.count,
                    "message": ev.message,
                }
            )
        return {"queued": len(stream.queue), "events": events}

    @router.get("/audit")
    def audit(
        limit: int = Query(50, ge=1, le=200), _: User = Depends(require_admin)
    ) -> dict:
        return {"entries": store.list_audit(limit)}

    return router
