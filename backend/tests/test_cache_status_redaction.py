"""``GET /api/cache`` says where the cache lives without handing out how to reach it.

``database_path`` was ``settings.resolved_database_url`` verbatim (BUG-017, 26
Nov bug hunt): a SQLite path under the user's home folder, and -- the day the
URL is a Postgres one -- its password, to any caller that can reach the API.
What a status line needs is the kind of database and its name.
"""

from __future__ import annotations

from app.config import Settings

from test_api_contract import client  # noqa: F401 - the shared fixture


def label(url: str) -> str:
    return Settings(database_url=url).database_label


def test_a_server_url_loses_its_user_and_password():
    text = label("postgresql+psycopg://miles:s3cret-pw@localhost:5432/mrl")

    assert "s3cret-pw" not in text
    assert "miles" not in text
    assert text == "postgresql://localhost:5432/mrl"


def test_a_url_with_credentials_and_no_port_keeps_nothing_secret():
    text = label("postgresql://miles:s3cret-pw@localhost/mrl?sslmode=require")

    assert "s3cret-pw" not in text
    assert "sslmode" not in text
    assert text == "postgresql://localhost/mrl"


def test_a_sqlite_url_keeps_only_the_file_name():
    text = label("sqlite:///C:/Users/someone/project/backend/var/market_replay_lab.db")

    assert text == "sqlite:///market_replay_lab.db"
    assert "someone" not in text


def test_an_in_memory_database_says_so():
    assert label("sqlite://") == "sqlite:///:memory:"


def test_the_endpoint_answers_with_the_label_and_never_the_url(client):  # noqa: F811
    from app.config import get_settings

    body = client.get("/api/cache").json()
    url = get_settings().resolved_database_url

    assert body["database_path"] == get_settings().database_label
    assert url not in body["database_path"]
    # The scratch directory this module's database lives in is not in it either.
    assert "api-contract" not in body["database_path"]
    assert body["database_path"].startswith("sqlite:///")
