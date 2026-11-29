"""Browser add-on for the stock Open-LLM-VTuber web app.

The web app is a prebuilt bundle from a separate project, so instead of forking
it the server injects one script into its index.html. That script adds login,
plans and upgrades, the chat/game/cook switcher and screen/camera sharing, and
attaches the login token to the app's own WebSocket connection.

The app's own module script is made inert in the served HTML and started by the
add-on once the visitor is signed in (or straight away when no login is needed),
so an unauthenticated page never opens a session.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Optional

from fastapi import FastAPI
from starlette.responses import FileResponse, HTMLResponse, Response
from starlette.staticfiles import StaticFiles

from ..config_manager.utils import Config
from ..monetization import Monetization
from ..monetization.tiers import PRICE_LABELS, Tier, entitlements_for

STATIC_DIR = Path(__file__).parent / "static"
INERT_TYPE = "text/x-companion-app"
_MODULE_SCRIPT_RE = re.compile(r'<script\s+type="module"', re.IGNORECASE)


def companion_config(config: Config, monetization: Optional[Monetization]) -> dict:
    """Public, non-secret settings the add-on needs. Embedded in the page."""
    modes = config.system_config.modes_config
    auth = bool(monetization and monetization.settings.require_ws_auth)
    plans = []
    for tier in Tier:
        ent = entitlements_for(tier)
        plans.append(
            {
                "tier": tier.value,
                "price": PRICE_LABELS[tier],
                "modes": sorted(ent.modes),
                "voice_seconds_per_day": ent.voice_seconds_per_day,
                "vision_calls_per_day": ent.vision_calls_per_day,
            }
        )
    return {
        "auth": auth,
        "billing": bool(auth and monetization.billing),
        "modes": modes.enabled,
        "default_mode": modes.default_mode,
        "max_fps": modes.vision.max_fps,
        "plans": plans,
    }


def inject(index_html: str, cfg: dict) -> str:
    """Add the add-on to the app's index.html and park the app's own script."""
    # "</" can't appear inside the inline JSON, so it can't close the script tag.
    cfg_json = json.dumps(cfg, separators=(",", ":")).replace("</", "<\\/")
    tags = (
        f"<script>window.__COMPANION__={cfg_json};</script>\n"
        '    <script src="/companion/companion.js"></script>\n    '
    )
    html, count = _MODULE_SCRIPT_RE.subn(f'<script type="{INERT_TYPE}"', index_html)
    if count == 0:
        raise ValueError("index.html has no module script to start")
    head = html.lower().find("<head>")
    if head < 0:
        raise ValueError("index.html has no <head>")
    at = head + len("<head>")
    return html[:at] + "\n    " + tags + html[at:]


def install_companion(
    app: FastAPI,
    config: Config,
    monetization: Optional[Monetization],
    frontend_dir: str = "frontend",
) -> None:
    """Serve the add-on and the injected index page. Call before the frontend
    catch-all mount, so these routes win over it."""
    cfg = companion_config(config, monetization)
    index_path = Path(frontend_dir) / "index.html"

    async def index() -> Response:
        if not index_path.is_file():
            return HTMLResponse(
                "Web app not found. Run: git submodule update --init --recursive",
                status_code=503,
            )
        html = inject(index_path.read_text(encoding="utf-8"), cfg)
        return HTMLResponse(html, headers={"Cache-Control": "no-store"})

    app.add_api_route("/", index, methods=["GET"], include_in_schema=False)
    app.add_api_route("/index.html", index, methods=["GET"], include_in_schema=False)

    async def admin_page() -> Response:
        # Public shell only: every number on it comes from /admin/api, which
        # checks ADMIN_EMAILS on each request.
        return FileResponse(
            STATIC_DIR / "admin.html",
            headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex"},
        )

    app.add_api_route("/admin", admin_page, methods=["GET"], include_in_schema=False)
    app.mount("/companion", StaticFiles(directory=str(STATIC_DIR)), name="companion")
