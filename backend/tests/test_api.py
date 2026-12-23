import asyncio
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from httpx import ASGITransport, AsyncClient
from sqlalchemy import inspect, text
from sqlalchemy.engine import URL
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

import app.main as main
from app.database import get_db


@pytest.fixture
def isolated_db(tmp_path, monkeypatch):
    test_engine = create_async_engine(URL.create(
        "sqlite+aiosqlite",
        database=str(tmp_path / "stark-test.db"),
    ))
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir()
    test_sessions = async_sessionmaker(test_engine, expire_on_commit=False)

    async def override_get_db():
        async with test_sessions() as session:
            yield session

    monkeypatch.setattr(main, "engine", test_engine)
    monkeypatch.setattr(main, "SessionLocal", test_sessions)
    monkeypatch.setattr(main, "UPLOAD_DIR", upload_dir)
    main.app.dependency_overrides[get_db] = override_get_db
    yield
    main.app.dependency_overrides.clear()
    asyncio.run(test_engine.dispose())


@pytest.mark.asyncio
async def test_startup_adds_new_columns_to_existing_sqlite_schema(tmp_path, monkeypatch):
    test_engine = create_async_engine(
        URL.create("sqlite+aiosqlite", database=str(tmp_path / "legacy.db"))
    )
    async with test_engine.begin() as connection:
        await connection.execute(text(
            "CREATE TABLE chat_members ("
            "id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, "
            "user_id INTEGER NOT NULL, role VARCHAR(32) NOT NULL)"
        ))
        await connection.execute(text(
            "CREATE TABLE messages ("
            "id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, "
            "sender_id INTEGER NOT NULL, body TEXT NOT NULL, "
            "edited BOOLEAN NOT NULL, deleted_for_all BOOLEAN NOT NULL, "
            "created_at DATETIME NOT NULL)"
        ))

    monkeypatch.setattr(main, "engine", test_engine)
    async with main.app.router.lifespan_context(main.app):
        async with test_engine.connect() as connection:
            columns = await connection.run_sync(
                lambda sync_connection: {
                    table: {column["name"] for column in inspect(sync_connection).get_columns(table)}
                    for table in ("chat_members", "messages")
                }
            )
            tables = await connection.run_sync(
                lambda sync_connection: inspect(sync_connection).get_table_names()
            )
            assert {"pinned", "archived", "draft"} <= columns["chat_members"]
            assert "message_hidden_for_users" in tables
            assert {
                "pinned",
                "reply_to_id",
                "forwarded_from_id",
                "attachment_url",
                "attachment_name",
                "attachment_type",
                "attachment_size",
            } <= columns["messages"]
    await test_engine.dispose()


@pytest.mark.asyncio
async def test_accounts_can_start_and_use_direct_chat(isolated_db):
    async with main.app.router.lifespan_context(main.app):
        transport = ASGITransport(app=main.app)
        async with AsyncClient(transport=transport, base_url="http://test") as client:
            for origin in (
                "http://localhost:3000",
                "http://127.0.0.1:3000",
                "http://172.19.0.1:3000",
                "https://stark-rosy-omega.vercel.app",
            ):
                preflight = await client.options(
                    "/api/auth/register",
                    headers={
                        "Origin": origin,
                        "Access-Control-Request-Method": "POST",
                        "Access-Control-Request-Headers": "content-type",
                    },
                )
                assert preflight.status_code == 200
                assert preflight.headers["access-control-allow-origin"] == origin

            suffix = uuid4().hex[:12]

            async def register(username: str):
                response = await client.post("/api/auth/register", json={
                    "email": f"{username}@example.com",
                    "password": "secure-test-password",
                    "username": username,
                    "display_name": username.title(),
                })
                assert response.status_code == 201
                return {"Authorization": f"Bearer {response.json()['access_token']}"}

            alice_headers = await register(f"alice_{suffix}")
            bob_headers = await register(f"bob_{suffix}")
            bob = (await client.get("/api/me", headers=bob_headers)).json()
            updated_profile = await client.patch(
                "/api/me",
                headers=alice_headers,
                json={"display_name": f"Updated Alice {suffix}", "bio": "Hello"},
            )
            assert updated_profile.status_code == 200
            assert updated_profile.json()["bio"] == "Hello"
            duplicate_username = await client.patch(
                "/api/me",
                headers=alice_headers,
                json={"username": bob["username"]},
            )
            assert duplicate_username.status_code == 409

            search = await client.get(
                f"/api/users/search?q={bob['username']}",
                headers=alice_headers,
            )
            assert search.status_code == 200
            assert search.json()[0]["username"] == bob["username"]
            assert "email" not in search.json()[0]

            first_chat = await client.post(
                f"/api/chats/direct/{bob['id']}",
                headers=alice_headers,
            )
            second_chat = await client.post(
                f"/api/chats/direct/{bob['id']}",
                headers=alice_headers,
            )
            assert first_chat.status_code == 200
            assert first_chat.json()["id"] == second_chat.json()["id"]
            reverse_chat = await client.post(
                f"/api/chats/direct/{(await client.get('/api/me', headers=alice_headers)).json()['id']}",
                headers=bob_headers,
            )
            assert reverse_chat.json()["id"] == first_chat.json()["id"]
            bob_chats = await client.get("/api/chats", headers=bob_headers)
            assert any(
                chat["id"] == first_chat.json()["id"]
                and chat["title"] == f"Updated Alice {suffix}"
                for chat in bob_chats.json()
            )

            message = await client.post(
                f"/api/chats/{first_chat.json()['id']}/messages",
                headers=alice_headers,
                json={"body": "Hello from STARK"},
            )
            assert message.status_code == 201

            history = await client.get(
                f"/api/chats/{first_chat.json()['id']}/messages",
                headers=bob_headers,
            )
            assert history.status_code == 200
            assert history.json()[0]["body"] == "Hello from STARK"


def test_direct_chat_delivers_messages_over_websocket(isolated_db):
    with TestClient(main.app) as client:
        suffix = uuid4().hex[:12]

        def register(username: str):
            response = client.post("/api/auth/register", json={
                "email": f"{username}@example.com",
                "password": "secure-test-password",
                "username": username,
                "display_name": username.title(),
            })
            assert response.status_code == 201
            return response.json()["access_token"]

        alice_token = register(f"wsalice_{suffix}")
        bob_token = register(f"wsbob_{suffix}")
        alice_headers = {"Authorization": f"Bearer {alice_token}"}
        bob_headers = {"Authorization": f"Bearer {bob_token}"}
        bob = client.get("/api/me", headers=bob_headers).json()
        chat = client.post(f"/api/chats/direct/{bob['id']}", headers=alice_headers).json()

        with client.websocket_connect(
            f"/api/ws/chats/{chat['id']}?token={bob_token}"
        ) as websocket:
            with client.websocket_connect(f"/api/ws/calls?token={bob_token}") as notifications:
                response = client.post(
                    f"/api/chats/{chat['id']}/messages",
                    headers=alice_headers,
                    json={"body": "Realtime delivery"},
                )
                assert response.status_code == 201
                event = websocket.receive_json()
                assert event["type"] == "message"
                assert event["message"]["body"] == "Realtime delivery"
                notification = notifications.receive_json()
                assert notification["type"] == "notification:message"
                assert notification["sender_name"] == f"wsalice_{suffix}".title()
                assert notification["body"] == "Realtime delivery"


def test_message_reactions_are_persistent_and_toggleable(isolated_db):
    with TestClient(main.app) as client:
        suffix = uuid4().hex[:12]

        def register(username: str):
            response = client.post("/api/auth/register", json={
                "email": f"{username}@example.com",
                "password": "secure-test-password",
                "username": username,
                "display_name": username.title(),
            })
            assert response.status_code == 201
            return {"Authorization": f"Bearer {response.json()['access_token']}"}

        alice_headers = register(f"reactalice_{suffix}")
        bob_headers = register(f"reactbob_{suffix}")
        bob = client.get("/api/me", headers=bob_headers).json()
        chat = client.post(
            f"/api/chats/direct/{bob['id']}",
            headers=alice_headers,
        ).json()
        message = client.post(
            f"/api/chats/{chat['id']}/messages",
            headers=alice_headers,
            json={"body": "React to this"},
        ).json()

        added = client.post(
            f"/api/chats/{chat['id']}/messages/{message['id']}/reactions",
            headers=alice_headers,
            json={"emoji": "👍"},
        )
        assert added.status_code == 200
        assert added.json() == [{"emoji": "👍", "count": 1, "reacted": True}]

        history = client.get(
            f"/api/chats/{chat['id']}/messages",
            headers=bob_headers,
        )
        assert history.json()[0]["reactions"] == [
            {"emoji": "👍", "count": 1, "reacted": False}
        ]

        removed = client.post(
            f"/api/chats/{chat['id']}/messages/{message['id']}/reactions",
            headers=alice_headers,
            json={"emoji": "👍"},
        )
        assert removed.status_code == 200
        assert removed.json() == []


def test_call_signaling_is_relayed_only_between_direct_chat_members(isolated_db):
    with TestClient(main.app) as client:
        suffix = uuid4().hex[:12]

        def register(username: str):
            response = client.post("/api/auth/register", json={
                "email": f"{username}@example.com",
                "password": "secure-test-password",
                "username": username,
                "display_name": username.title(),
            })
            assert response.status_code == 201
            return response.json()["access_token"]

        alice_token = register(f"callalice_{suffix}")
        bob_token = register(f"callbob_{suffix}")
        outsider_token = register(f"calloutsider_{suffix}")
        alice_headers = {"Authorization": f"Bearer {alice_token}"}
        bob_headers = {"Authorization": f"Bearer {bob_token}"}
        outsider = client.get(
            "/api/me",
            headers={"Authorization": f"Bearer {outsider_token}"},
        ).json()
        alice_id = client.get("/api/me", headers=alice_headers).json()["id"]
        bob = client.get("/api/me", headers=bob_headers).json()
        chat = client.post(
            f"/api/chats/direct/{bob['id']}",
            headers=alice_headers,
        ).json()

        with client.websocket_connect(f"/api/ws/calls?token={alice_token}") as alice:
            with client.websocket_connect(f"/api/ws/calls?token={bob_token}") as bob_socket:
                alice.send_json({
                    "type": "call:invite",
                    "chat_id": chat["id"],
                    "call_id": "test-call-123",
                    "to_user_id": bob["id"],
                    "mode": "video",
                })
                invitation = bob_socket.receive_json()
                assert invitation["type"] == "call:invite"
                assert invitation["from_name"] == f"Callalice_{suffix}".title()
                assert invitation["mode"] == "video"

                bob_socket.send_json({
                    "type": "call:accept",
                    "chat_id": chat["id"],
                    "call_id": "test-call-123",
                    "to_user_id": alice_id,
                })
                accepted = alice.receive_json()
                assert accepted["type"] == "call:accept"
                assert accepted["from_user_id"] == bob["id"]

                bob_socket.send_json({
                    "type": "call:offer",
                    "chat_id": chat["id"],
                    "call_id": "test-call-123",
                    "to_user_id": alice_id,
                    "description": {"type": "offer", "sdp": "v=0\r\n"},
                })
                offer = alice.receive_json()
                assert offer["type"] == "call:offer"
                assert offer["description"]["sdp"] == "v=0\r\n"

                bob_socket.send_json({
                    "type": "call:ice",
                    "chat_id": chat["id"],
                    "call_id": "test-call-123",
                    "to_user_id": alice_id,
                    "candidate": {
                        "candidate": "candidate:test",
                        "sdpMid": "0",
                        "sdpMLineIndex": 0,
                    },
                })
                ice = alice.receive_json()
                assert ice["type"] == "call:ice"
                assert ice["candidate"]["candidate"] == "candidate:test"

            ended = alice.receive_json()
            assert ended["type"] == "call:end"
            alice.send_json({
                "type": "call:invite",
                "chat_id": chat["id"],
                "call_id": "unauthorized-call",
                "to_user_id": outsider["id"],
                "mode": "audio",
            })
            error = alice.receive_json()
            assert error["type"] == "call:error"
            assert "участникам" in error["message"]


def test_call_ice_endpoint_does_not_expose_turn_shared_secret(isolated_db, monkeypatch):
    monkeypatch.setattr(main.settings, "turn_urls", "turn:relay.example.test:3478")
    monkeypatch.setattr(main.settings, "turn_shared_secret", "test-shared-secret")
    with TestClient(main.app) as client:
        response = client.post("/api/auth/register", json={
            "email": f"ice_{uuid4().hex[:12]}@example.com",
            "password": "secure-test-password",
            "username": f"ice_{uuid4().hex[:12]}",
            "display_name": "Ice test",
        })
        assert response.status_code == 201
        headers = {"Authorization": f"Bearer {response.json()['access_token']}"}

        ice_response = client.get("/api/calls/ice-servers", headers=headers)
        assert ice_response.status_code == 200
        assert ice_response.headers["cache-control"] == "no-store"
        ice_servers = ice_response.json()["ice_servers"]
        assert ice_servers[0]["urls"] == ["stun:stun.l.google.com:19302"]
        assert ice_servers[1]["urls"] == ["turn:relay.example.test:3478"]
        assert ice_servers[1]["username"].split(":")[1].isdigit()
        assert "test-shared-secret" not in ice_response.text


def test_message_edit_delete_search_attachment_and_chat_state(isolated_db):
    with TestClient(main.app) as client:
        suffix = uuid4().hex[:12]

        def register(username: str):
            response = client.post("/api/auth/register", json={
                "email": f"{username}@example.com",
                "password": "secure-test-password",
                "username": username,
                "display_name": username.title(),
            })
            assert response.status_code == 201
            return response.json()["access_token"]

        alice_token = register(f"editalice_{suffix}")
        bob_token = register(f"editbob_{suffix}")
        headers = {"Authorization": f"Bearer {alice_token}"}
        bob_headers = {"Authorization": f"Bearer {bob_token}"}
        bob = client.get("/api/me", headers=bob_headers).json()
        chat = client.post(
            f"/api/chats/direct/{bob['id']}",
            headers=headers,
        ).json()

        message = client.post(
            f"/api/chats/{chat['id']}/messages",
            headers=headers,
            json={"body": "Original searchable text"},
        ).json()
        edited = client.patch(
            f"/api/chats/{chat['id']}/messages/{message['id']}",
            headers=headers,
            json={"body": "Edited searchable text"},
        )
        assert edited.status_code == 200
        assert edited.json()["edited"] is True

        reply = client.post(
            f"/api/chats/{chat['id']}/messages",
            headers=headers,
            json={"body": "A reply", "reply_to_id": message["id"]},
        )
        assert reply.status_code == 201
        assert reply.json()["reply_to_id"] == message["id"]

        search = client.get(
            f"/api/chats/{chat['id']}/search?q=edited",
            headers=bob_headers,
        )
        assert search.status_code == 200
        assert search.json()[0]["body"] == "Edited searchable text"

        deleted = client.delete(
            f"/api/chats/{chat['id']}/messages/{message['id']}",
            headers=headers,
        )
        assert deleted.status_code == 204

        upload = client.post(
            f"/api/chats/{chat['id']}/attachments",
            headers=headers,
            files={"file": ("note.txt", b"hello attachment", "text/plain")},
        )
        assert upload.status_code == 201
        assert upload.json()["attachment_name"] == "note.txt"

        voice = client.post(
            f"/api/chats/{chat['id']}/attachments",
            headers=headers,
            files={"file": ("voice.webm", b"audio data", "audio/webm;codecs=opus")},
        )
        assert voice.status_code == 201
        assert voice.json()["attachment_type"] == "audio/webm"

        history = client.get(
            f"/api/chats/{chat['id']}/messages",
            headers=headers,
        )
        assert any(item["attachment_url"] == upload.json()["attachment_url"] for item in history.json())

        state = client.patch(
            f"/api/chats/{chat['id']}/state",
            headers=headers,
            json={"pinned": True, "draft": "saved draft"},
        )
        assert state.status_code == 200
        assert state.json() == {
            "pinned": True,
            "archived": False,
            "draft": "saved draft",
        }
        chat_list = client.get("/api/chats", headers=headers)
        saved_chat = next(item for item in chat_list.json() if item["id"] == chat["id"])
        assert saved_chat["pinned"] is True
        assert saved_chat["draft"] == "saved draft"


def test_messages_can_be_hidden_per_user_and_chat_can_be_cleared(isolated_db):
    with TestClient(main.app) as client:
        suffix = uuid4().hex[:12]

        def register(username: str):
            response = client.post("/api/auth/register", json={
                "email": f"{username}@example.com",
                "password": "secure-test-password",
                "username": username,
                "display_name": username.title(),
            })
            assert response.status_code == 201
            return {"Authorization": f"Bearer {response.json()['access_token']}"}

        alice_headers = register(f"clearalice_{suffix}")
        bob_headers = register(f"clearbob_{suffix}")
        bob = client.get("/api/me", headers=bob_headers).json()
        chat = client.post(
            f"/api/chats/direct/{bob['id']}",
            headers=alice_headers,
        ).json()
        message = client.post(
            f"/api/chats/{chat['id']}/messages",
            headers=alice_headers,
            json={"body": "Keep this for Bob"},
        ).json()
        message_url = f"/api/chats/{chat['id']}/messages/{message['id']}"

        hidden = client.delete(message_url, headers=bob_headers)
        assert hidden.status_code == 204
        assert client.get(
            f"/api/chats/{chat['id']}/messages", headers=bob_headers
        ).json() == []
        assert len(client.get(
            f"/api/chats/{chat['id']}/messages", headers=alice_headers
        ).json()) == 1
        forbidden = client.delete(
            f"{message_url}?for_all=true", headers=bob_headers
        )
        assert forbidden.status_code == 403

        client.post(
            f"/api/chats/{chat['id']}/messages",
            headers=alice_headers,
            json={"body": "Still visible for Bob"},
        )
        personal_clear = client.delete(
            f"/api/chats/{chat['id']}/messages", headers=alice_headers
        )
        assert personal_clear.status_code == 204
        assert client.get(
            f"/api/chats/{chat['id']}/messages", headers=alice_headers
        ).json() == []
        assert len(client.get(
            f"/api/chats/{chat['id']}/messages", headers=bob_headers
        ).json()) == 1

        shared_message = client.post(
            f"/api/chats/{chat['id']}/messages",
            headers=alice_headers,
            json={"body": "Remove this for everyone"},
        ).json()
        deleted_for_all = client.delete(
            f"/api/chats/{chat['id']}/messages/{shared_message['id']}?for_all=true",
            headers=alice_headers,
        )
        assert deleted_for_all.status_code == 204
        bob_history = client.get(
            f"/api/chats/{chat['id']}/messages", headers=bob_headers
        ).json()
        assert any(
            item["id"] == shared_message["id"] and item["deleted_for_all"]
            for item in bob_history
        )

        client.post(
            f"/api/chats/{chat['id']}/messages",
            headers=alice_headers,
            json={"body": "Clear for both"},
        )
        attachment = client.post(
            f"/api/chats/{chat['id']}/attachments",
            headers=alice_headers,
            files={"file": ("voice.webm", b"audio data", "audio/webm")},
        )
        assert attachment.status_code == 201
        stored_attachment = Path(main.UPLOAD_DIR) / attachment.json()["attachment_url"].rsplit("/", 1)[-1]
        shared_clear = client.delete(
            f"/api/chats/{chat['id']}/messages?for_all=true",
            headers=alice_headers,
        )
        assert shared_clear.status_code == 204
        assert not stored_attachment.exists()
        for headers in (alice_headers, bob_headers):
            history = client.get(
                f"/api/chats/{chat['id']}/messages", headers=headers
            )
            assert history.status_code == 200
            assert history.json() == []
