"""Browser add-on: page injection, public config and account usage."""

import types
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from open_llm_vtuber.companion import (
    INERT_TYPE,
    STATIC_DIR,
    companion_config,
    inject,
    install_companion,
)
from open_llm_vtuber.config_manager.modes import ModesConfig
from open_llm_vtuber.monetization import (
    Monetization,
    MonetizationSettings,
    MonetizationStore,
)

INDEX = """<!doctype html>
<html>
  <head>
    <meta charset="UTF-8" />
    <script type="module" crossorigin src="./assets/main-abc.js"></script>
  </head>
  <body><div id="root"></div></body>
</html>"""


def _config(enabled=True):
    modes = ModesConfig(enabled=enabled)
    return types.SimpleNamespace(
        system_config=types.SimpleNamespace(modes_config=modes)
    )


def _mon(**kw):
    base = dict(enabled=True, jwt_secret="s" * 40)
    base.update(kw)
    return Monetization(
        MonetizationSettings(**base), store=MonetizationStore(":memory:")
    )


@pytest.fixture
def frontend(tmp_path):
    (tmp_path / "index.html").write_text(INDEX)
    return tmp_path


def test_inject_parks_app_script_and_adds_companion_first():
    html = inject(INDEX, {"auth": True, "note": "</script><b>"})
    assert '<script type="module"' not in html  # app can't start on its own
    assert (
        f'<script type="{INERT_TYPE}" crossorigin src="./assets/main-abc.js">' in html
    )
    head = html[html.index("<head>") :]
    assert head.index("/companion/companion.js") < head.index(INERT_TYPE)
    assert "</script><b>" not in html  # config can't break out of its tag


def test_inject_rejects_unexpected_html():
    with pytest.raises(ValueError):
        inject("<html><head></head></html>", {})


def test_config_without_monetization_needs_no_login():
    cfg = companion_config(_config(), None)
    assert cfg["auth"] is False and cfg["billing"] is False and cfg["modes"] is True
    assert [p["tier"] for p in cfg["plans"]] == ["free", "pro", "vip"]


def test_config_with_accounts_but_no_stripe():
    mon = _mon()
    cfg = companion_config(_config(enabled=False), mon)
    assert cfg["auth"] is True and cfg["billing"] is False and cfg["modes"] is False
    assert not any("sk_" in str(v) or "s" * 40 in str(v) for v in cfg.values())


def test_served_index_and_static(frontend):
    app = FastAPI()
    install_companion(app, _config(), None, frontend_dir=str(frontend))
    client = TestClient(app)
    for path in ("/", "/index.html"):
        res = client.get(path)
        assert res.status_code == 200 and "window.__COMPANION__" in res.text
        assert res.headers["cache-control"] == "no-store"
    assert client.get("/companion/companion.js").status_code == 200
    assert client.get("/companion/companion.css").status_code == 200


def test_missing_frontend_explains_fix(tmp_path):
    app = FastAPI()
    install_companion(app, _config(), None, frontend_dir=str(tmp_path / "nope"))
    res = TestClient(app).get("/")
    assert res.status_code == 503 and "submodule" in res.text


def test_account_reports_todays_usage():
    mon = _mon()
    app = FastAPI()
    mon.install(app)
    client = TestClient(app)
    token = client.post(
        "/auth/signup", json={"email": "a@example.com", "password": "password123"}
    ).json()["token"]
    user = mon.store.get_user_by_email("a@example.com")
    mon.meter.record_voice(user, 90.5)
    me = client.get("/auth/me", headers={"Authorization": f"Bearer {token}"}).json()
    assert me["usage_today"] == {"voice_seconds": 90.5, "vision_calls": 0}
    assert me["voice_seconds_per_day"] == 600


def test_static_files_exist_in_package():
    assert (STATIC_DIR / "companion.js").is_file()
    assert (STATIC_DIR / "companion.css").is_file()
    assert Path(STATIC_DIR).is_relative_to(Path(__file__).resolve().parents[1] / "src")
