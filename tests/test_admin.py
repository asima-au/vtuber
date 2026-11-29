"""Admin dashboard API: access control, numbers, actions and audit trail."""

import asyncio
import sqlite3

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import open_llm_vtuber.websocket_handler as wsh
from open_llm_vtuber.monetization import (
    Monetization,
    MonetizationSettings,
    MonetizationStore,
    StreamEvent,
    Tier,
)

ADMIN = "boss@example.com"
PW = "password123"


class FakeSessions:
    def __init__(self):
        self.closed_users, self.closed_sessions = [], []
        self.items = []

    def live_sessions(self):
        return list(self.items)

    async def disconnect_session(self, uid, reason=""):
        self.closed_sessions.append(uid)
        return True

    async def disconnect_user(self, user_id, reason=""):
        self.closed_users.append(user_id)
        return 1


def make(admins=(ADMIN,)):
    mon = Monetization(
        MonetizationSettings(
            enabled=True,
            jwt_secret="s" * 40,
            http_rate_per_min=10_000,
            admin_emails=frozenset(admins),
        ),
        store=MonetizationStore(":memory:"),
    )
    mon.sessions = FakeSessions()
    app = FastAPI()
    mon.install(app)
    return mon, TestClient(app)


def signup(client, email):
    r = client.post("/auth/signup", json={"email": email, "password": PW})
    return {"Authorization": f"Bearer {r.json()['token']}"}


@pytest.fixture
def env():
    mon, client = make()
    admin = signup(client, ADMIN)
    yield mon, client, admin
    mon.store.close()


def test_access_control(env):
    mon, client, admin = env
    user = signup(client, "fan@example.com")
    assert client.get("/admin/api/overview").status_code == 401
    assert client.get("/admin/api/overview", headers=user).status_code == 403
    assert client.get("/admin/api/overview", headers=admin).status_code == 200
    assert client.get("/admin/api/me", headers=admin).json() == {"email": ADMIN}


def test_admin_api_absent_without_admin_emails():
    mon, client = make(admins=())
    admin = signup(client, ADMIN)
    assert client.get("/admin/api/me", headers=admin).status_code == 404


def test_overview_counts_revenue_from_paying_users_only(env):
    mon, client, admin = env
    for i, (tier, status_) in enumerate(
        [
            ("pro", "active"),
            ("pro", "trialing"),
            ("vip", "active"),
            ("pro", "comped"),
            ("free", "canceled"),
        ]
    ):
        signup(client, f"u{i}@example.com")
        u = mon.store.get_user_by_email(f"u{i}@example.com")
        mon.store.set_subscription(u.id, f"sub{i}", status_, Tier(tier))
    mon.meter.record_voice(u, 120)
    mon.sessions.items = [{"id": "x", "mode": "cook"}, {"id": "y", "mode": "game"}]
    o = client.get("/admin/api/overview", headers=admin).json()
    assert o["users"]["total"] == 6
    assert o["plans"]["pro"] == {"paying": 2, "comped": 1, "other": 0}
    assert o["mrr_usd"] == pytest.approx(2 * 14.99 + 29.99)
    assert o["signups"]["last_7d"] == 6 and len(o["signups"]["series"]) == 30
    assert o["today"]["voice_minutes"] == 2.0 and o["today"]["active_users"] == 1
    assert o["live"] == {"sessions": 2, "modes": {"chat": 0, "game": 1, "cook": 1}}


def test_comp_plan_and_audit(env):
    mon, client, admin = env
    signup(client, "fan@example.com")
    fan = mon.store.get_user_by_email("fan@example.com")
    r = client.post(
        f"/admin/api/users/{fan.id}/plan", json={"tier": "pro"}, headers=admin
    )
    assert r.status_code == 200 and r.json()["tier"] == "pro"
    assert mon.store.get_user(fan.id).subscription_status == "comped"
    entry = client.get("/admin/api/audit", headers=admin).json()["entries"][0]
    assert entry["admin_email"] == ADMIN and entry["action"] == "set_plan"
    assert entry["target"] == "fan@example.com" and entry["detail"] == "free -> pro"

    client.post(f"/admin/api/users/{fan.id}/plan", json={"tier": "free"}, headers=admin)
    assert mon.store.get_user(fan.id).subscription_status is None


def test_cannot_override_a_stripe_subscription(env):
    mon, client, admin = env
    signup(client, "payer@example.com")
    payer = mon.store.get_user_by_email("payer@example.com")
    mon.store.set_subscription(payer.id, "sub_1", "active", Tier.PRO)
    r = client.post(
        f"/admin/api/users/{payer.id}/plan", json={"tier": "vip"}, headers=admin
    )
    assert r.status_code == 409 and "Stripe" in r.json()["detail"]


def test_disable_blocks_login_token_and_live_sessions(env):
    mon, client, admin = env
    fan_headers = signup(client, "fan@example.com")
    fan = mon.store.get_user_by_email("fan@example.com")
    r = client.post(
        f"/admin/api/users/{fan.id}/disabled", json={"disabled": True}, headers=admin
    )
    assert r.status_code == 200 and r.json()["disabled"] is True
    assert mon.sessions.closed_users == [fan.id]
    assert client.get("/auth/me", headers=fan_headers).status_code == 401
    login = client.post(
        "/auth/login", json={"email": "fan@example.com", "password": PW}
    )
    assert login.status_code == 403

    client.post(
        f"/admin/api/users/{fan.id}/disabled", json={"disabled": False}, headers=admin
    )
    assert client.get("/auth/me", headers=fan_headers).status_code == 200


def test_admin_cannot_disable_self(env):
    mon, client, admin = env
    me = mon.store.get_user_by_email(ADMIN)
    r = client.post(
        f"/admin/api/users/{me.id}/disabled", json={"disabled": True}, headers=admin
    )
    assert r.status_code == 400


def test_reset_usage(env):
    mon, client, admin = env
    signup(client, "fan@example.com")
    fan = mon.store.get_user_by_email("fan@example.com")
    mon.meter.record_voice(fan, 600)
    assert mon.meter.voice_seconds_left(fan) == 0
    r = client.post(f"/admin/api/users/{fan.id}/reset-usage", headers=admin)
    assert r.json()["voice_seconds_today"] == 0
    assert mon.meter.voice_seconds_left(fan) == 600


def test_user_search_treats_wildcards_literally(env):
    mon, client, admin = env
    for e in ("a_b@example.com", "axb@example.com", "100%@example.com"):
        signup(client, e)

    def got(q):
        r = client.get("/admin/api/users", params={"q": q}, headers=admin)
        return [u["email"] for u in r.json()["users"]]

    assert got("a_b") == ["a_b@example.com"]
    assert got("%") == ["100%@example.com"]
    page = client.get(
        "/admin/api/users", params={"tier": "free", "limit": 2}, headers=admin
    ).json()
    assert page["total"] == 4 and len(page["users"]) == 2


def test_disconnect_session(env):
    mon, client, admin = env
    mon.sessions.items = [{"id": "abc123", "email": "fan@example.com", "mode": "chat"}]
    assert (
        client.post("/admin/api/sessions/abc123/disconnect", headers=admin).status_code
        == 200
    )
    assert mon.sessions.closed_sessions == ["abc123"]
    assert (
        client.post("/admin/api/sessions/nope/disconnect", headers=admin).status_code
        == 404
    )


@pytest.mark.asyncio
async def test_stream_event_statuses():
    mon, _ = make()
    stream = mon.stream
    stream.queue._maxsize = 2
    follow = StreamEvent("twitch", "follow", "a")
    stream.submit(follow)
    stream.submit(StreamEvent("twitch", "bits", "b", 2.0))
    stream.submit(StreamEvent("twitch", "follow", "c"))  # lowest and newest: dropped
    stream.submit(StreamEvent("twitch", "donation", "d", 20.0))  # pushes out follow "a"
    status_of = {e["event"].viewer: e["status"] for e in stream.recent}
    assert status_of == {"a": "dropped", "b": "queued", "c": "dropped", "d": "queued"}

    seen = []

    async def dispatch(event):
        seen.append(event.viewer)
        return event.viewer != "b"  # nobody online for "b"

    stream.start(dispatch)
    for _ in range(20):
        await asyncio.sleep(0)
    await stream.stop()
    status_of = {e["event"].viewer: e["status"] for e in stream.recent}
    assert seen == ["d", "b"]
    assert status_of["d"] == "spoken" and status_of["b"] == "no streamer online"


def test_old_database_gets_disabled_column(tmp_path):
    path = str(tmp_path / "old.sqlite3")
    conn = sqlite3.connect(path)
    conn.executescript(
        "CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, "
        "password_hash TEXT NOT NULL, tier TEXT NOT NULL DEFAULT 'free', "
        "stripe_customer_id TEXT UNIQUE, subscription_id TEXT, subscription_status TEXT, "
        "created_at REAL NOT NULL);"
        "INSERT INTO users VALUES ('u1', 'old@example.com', 'x', 'pro', NULL, NULL, 'active', 1);"
    )
    conn.commit()
    conn.close()
    store = MonetizationStore(path)
    user = store.get_user("u1")
    assert user.disabled is False and user.tier == Tier.PRO
    store.close()


class ClosableSocket:
    def __init__(self):
        self.closed = None

    async def close(self, code=1000, reason=""):
        self.closed = code


@pytest.mark.asyncio
async def test_handler_lists_and_disconnects_sessions():
    mon, _ = make()
    handler = wsh.WebSocketHandler(default_context_cache=None, monetization=mon)
    mon.store.create_user("fan@example.com", "x")
    fan = mon.store.get_user_by_email("fan@example.com")
    sock = ClosableSocket()
    handler.client_connections["s1"] = sock
    handler.client_users["s1"] = fan
    handler.client_connected_at["s1"] = 0
    sessions = handler.live_sessions()
    assert sessions[0]["email"] == "fan@example.com" and sessions[0]["mode"] is None
    assert await handler.disconnect_user(fan.id) == 1
    assert sock.closed == 4403
