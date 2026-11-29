"""SQLite persistence for accounts, subscriptions, usage and webhook dedupe.

SQLite keeps a single-server deployment dependency-free. Every method is a short
transaction behind a lock, so it is safe to call from the event loop; move to
PostgreSQL before running more than one server process.
"""

from __future__ import annotations

import os
import sqlite3
import threading
import time
import uuid
from dataclasses import dataclass
from typing import Optional

from .tiers import Tier

_SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    tier TEXT NOT NULL DEFAULT 'free',
    stripe_customer_id TEXT UNIQUE,
    subscription_id TEXT,
    subscription_status TEXT,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
    user_id TEXT NOT NULL REFERENCES users(id),
    day TEXT NOT NULL,
    voice_seconds REAL NOT NULL DEFAULT 0,
    vision_calls INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
);
CREATE TABLE IF NOT EXISTS processed_events (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    received_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at REAL NOT NULL,
    admin_email TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    detail TEXT
);
CREATE INDEX IF NOT EXISTS usage_by_day ON usage (day);
"""

# Columns added after the first release; applied to existing databases on open.
_MIGRATIONS = (("users", "disabled", "INTEGER NOT NULL DEFAULT 0"),)


class EmailTaken(Exception):
    pass


@dataclass(frozen=True)
class User:
    id: str
    email: str
    password_hash: str
    tier: Tier
    stripe_customer_id: Optional[str]
    subscription_id: Optional[str]
    subscription_status: Optional[str]
    disabled: bool = False
    created_at: float = 0.0


@dataclass(frozen=True)
class Usage:
    voice_seconds: float = 0.0
    vision_calls: int = 0


class MonetizationStore:
    def __init__(self, path: str) -> None:
        if path != ":memory:":
            os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self._conn = sqlite3.connect(path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA foreign_keys = ON")
        if path != ":memory:":
            self._conn.execute("PRAGMA journal_mode = WAL")
        self._conn.executescript(_SCHEMA)
        for table, column, ddl in _MIGRATIONS:
            existing = {
                r["name"] for r in self._conn.execute(f"PRAGMA table_info({table})")
            }
            if column not in existing:
                with self._conn:
                    self._conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}")
        self._lock = threading.Lock()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    # ---- users

    def create_user(self, email: str, password_hash: str) -> User:
        user_id = uuid.uuid4().hex
        with self._lock:
            try:
                with self._conn:
                    self._conn.execute(
                        "INSERT INTO users (id, email, password_hash, created_at) "
                        "VALUES (?, ?, ?, ?)",
                        (user_id, email.lower(), password_hash, time.time()),
                    )
            except sqlite3.IntegrityError as e:
                raise EmailTaken(email) from e
        user = self.get_user(user_id)
        assert user is not None
        return user

    def get_user(self, user_id: str) -> Optional[User]:
        return self._one("SELECT * FROM users WHERE id = ?", (user_id,))

    def get_user_by_email(self, email: str) -> Optional[User]:
        return self._one("SELECT * FROM users WHERE email = ?", (email.lower(),))

    def get_user_by_customer(self, customer_id: str) -> Optional[User]:
        return self._one(
            "SELECT * FROM users WHERE stripe_customer_id = ?", (customer_id,)
        )

    def set_stripe_customer(self, user_id: str, customer_id: str) -> None:
        self._exec(
            "UPDATE users SET stripe_customer_id = ? WHERE id = ?",
            (customer_id, user_id),
        )

    def set_subscription(
        self,
        user_id: str,
        subscription_id: Optional[str],
        status: Optional[str],
        tier: Tier,
    ) -> None:
        self._exec(
            "UPDATE users SET subscription_id = ?, subscription_status = ?, tier = ? "
            "WHERE id = ?",
            (subscription_id, status, Tier(tier).value, user_id),
        )

    # ---- usage

    def add_usage(
        self, user_id: str, day: str, voice_seconds: float = 0, vision_calls: int = 0
    ) -> None:
        self._exec(
            "INSERT INTO usage (user_id, day, voice_seconds, vision_calls) "
            "VALUES (?, ?, ?, ?) ON CONFLICT(user_id, day) DO UPDATE SET "
            "voice_seconds = voice_seconds + excluded.voice_seconds, "
            "vision_calls = vision_calls + excluded.vision_calls",
            (user_id, day, voice_seconds, vision_calls),
        )

    def get_usage(self, user_id: str, day: str) -> Usage:
        with self._lock:
            row = self._conn.execute(
                "SELECT voice_seconds, vision_calls FROM usage "
                "WHERE user_id = ? AND day = ?",
                (user_id, day),
            ).fetchone()
        if row is None:
            return Usage()
        return Usage(row["voice_seconds"], row["vision_calls"])

    def reset_usage(self, user_id: str, day: str) -> None:
        self._exec("DELETE FROM usage WHERE user_id = ? AND day = ?", (user_id, day))

    # ---- admin

    def set_disabled(self, user_id: str, disabled: bool) -> None:
        self._exec(
            "UPDATE users SET disabled = ? WHERE id = ?", (int(disabled), user_id)
        )

    def list_users(
        self,
        query: str = "",
        tier: Optional[str] = None,
        limit: int = 50,
        offset: int = 0,
        days: tuple = (),
    ) -> tuple:
        """Users newest first with usage summed over `days`. Returns (rows, total)."""
        where, params = ["1 = 1"], []
        if query:
            where.append("u.email LIKE ? ESCAPE '\\'")
            escaped = (
                query.lower()
                .replace("\\", "\\\\")
                .replace("%", "\\%")
                .replace("_", "\\_")
            )
            params.append(f"%{escaped}%")
        if tier:
            where.append("u.tier = ?")
            params.append(tier)
        clause = " AND ".join(where)
        marks = ",".join("?" * len(days)) or "NULL"
        with self._lock:
            total = self._conn.execute(
                f"SELECT COUNT(*) FROM users u WHERE {clause}", params
            ).fetchone()[0]
            rows = self._conn.execute(
                "SELECT u.*, COALESCE(SUM(g.voice_seconds), 0) AS voice_seconds, "
                "COALESCE(SUM(g.vision_calls), 0) AS vision_calls FROM users u "
                f"LEFT JOIN usage g ON g.user_id = u.id AND g.day IN ({marks}) "
                f"WHERE {clause} GROUP BY u.id ORDER BY u.created_at DESC "
                "LIMIT ? OFFSET ?",
                [*days, *params, limit, offset],
            ).fetchall()
        return [
            (self._user(r), Usage(r["voice_seconds"], r["vision_calls"])) for r in rows
        ], total

    def tier_counts(self) -> list:
        """(tier, subscription_status, disabled, count) for every combination."""
        with self._lock:
            return [
                tuple(r)
                for r in self._conn.execute(
                    "SELECT tier, subscription_status, disabled, COUNT(*) FROM users "
                    "GROUP BY tier, subscription_status, disabled"
                )
            ]

    def signups_since(self, since: float) -> list:
        """Signup timestamps after `since`, oldest first."""
        with self._lock:
            return [
                r[0]
                for r in self._conn.execute(
                    "SELECT created_at FROM users WHERE created_at >= ? ORDER BY created_at",
                    (since,),
                )
            ]

    def usage_by_day(self, days: tuple) -> dict:
        """{day: (voice_seconds, vision_calls, active_users)} summed over all users."""
        if not days:
            return {}
        marks = ",".join("?" * len(days))
        with self._lock:
            rows = self._conn.execute(
                "SELECT day, SUM(voice_seconds), SUM(vision_calls), COUNT(*) FROM usage "
                f"WHERE day IN ({marks}) GROUP BY day",
                days,
            ).fetchall()
        return {r[0]: (r[1] or 0.0, r[2] or 0, r[3]) for r in rows}

    def add_audit(
        self, admin_email: str, action: str, target: str, detail: str = ""
    ) -> None:
        self._exec(
            "INSERT INTO admin_audit (at, admin_email, action, target, detail) "
            "VALUES (?, ?, ?, ?, ?)",
            (time.time(), admin_email, action, target, detail),
        )

    def list_audit(self, limit: int = 100) -> list:
        with self._lock:
            return [
                dict(r)
                for r in self._conn.execute(
                    "SELECT at, admin_email, action, target, detail FROM admin_audit "
                    "ORDER BY id DESC LIMIT ?",
                    (limit,),
                )
            ]

    # ---- webhook idempotency

    def claim_event(self, event_id: str, source: str) -> bool:
        """Record an incoming webhook event. False if it was already processed."""
        with self._lock:
            try:
                with self._conn:
                    self._conn.execute(
                        "INSERT INTO processed_events (id, source, received_at) "
                        "VALUES (?, ?, ?)",
                        (f"{source}:{event_id}", source, time.time()),
                    )
                return True
            except sqlite3.IntegrityError:
                return False

    def release_event(self, event_id: str, source: str) -> None:
        """Forget an event whose handling failed so the sender's retry is processed."""
        self._exec(
            "DELETE FROM processed_events WHERE id = ?", (f"{source}:{event_id}",)
        )

    # ---- helpers

    def _exec(self, sql: str, params: tuple) -> None:
        with self._lock:
            with self._conn:
                self._conn.execute(sql, params)

    def _one(self, sql: str, params: tuple) -> Optional[User]:
        with self._lock:
            row = self._conn.execute(sql, params).fetchone()
        if row is None:
            return None
        return self._user(row)

    @staticmethod
    def _user(row: sqlite3.Row) -> User:
        return User(
            id=row["id"],
            email=row["email"],
            password_hash=row["password_hash"],
            tier=Tier(row["tier"]),
            stripe_customer_id=row["stripe_customer_id"],
            subscription_id=row["subscription_id"],
            subscription_status=row["subscription_status"],
            disabled=bool(row["disabled"]),
            created_at=row["created_at"],
        )
