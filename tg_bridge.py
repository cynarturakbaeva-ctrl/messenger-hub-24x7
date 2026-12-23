#!/usr/bin/env python3
"""Persistent Telegram bridge (Telethon) controlled via stdin/stdout JSON lines."""

import asyncio
import json
import os
import sys
from datetime import timezone
from telethon import TelegramClient, events
from telethon.sessions import StringSession
from telethon.tl.types import User


def emit(obj: dict):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def describe_media(msg) -> str | None:
    if not msg.media:
        return None
    if msg.photo:
        return "[Фото]"
    if msg.voice:
        return "[Дауыстық хабарлама]"
    if msg.video_note:
        return "[Дөңгелек видео]"
    if msg.video:
        return "[Видео]"
    if msg.sticker:
        return "[Стикер]"
    if msg.document:
        fname = getattr(msg.file, "name", None)
        return f"[Файл: {fname}]" if fname else "[Файл]"
    return f"[Медиа: {type(msg.media).__name__}]"


def fmt_time(dt) -> str:
    if not dt:
        return ""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    # Almaty / Aktau UTC+5
    from datetime import timedelta
    return (dt + timedelta(hours=5)).strftime("%Y-%m-%d %H:%M:%S")


async def handle_command(client: TelegramClient, me, cmd_obj: dict):
    req_id = cmd_obj.get("req_id")
    cmd = cmd_obj.get("cmd")
    try:
        if cmd == "send":
            target = str(cmd_obj["target"])
            text = str(cmd_obj["text"])
            peer = int(target) if target.lstrip("-").isdigit() else target
            sent = await client.send_message(peer, text)
            emit({"type": "response", "req_id": req_id, "ok": True, "result": {"chat_id": sent.chat_id, "message_id": sent.id}})

        elif cmd == "send_saved":
            text = str(cmd_obj["text"])
            sent = await client.send_message("me", text)
            emit({"type": "response", "req_id": req_id, "ok": True, "result": {"chat_id": sent.chat_id, "message_id": sent.id}})

        elif cmd == "list_chats":
            limit = int(cmd_obj.get("limit", 15))
            unread_only = bool(cmd_obj.get("unread_only", False))
            out = []
            async for d in client.iter_dialogs(limit=max(limit * 3, 60)):
                if not d.is_user:
                    continue
                ent = d.entity
                if not isinstance(ent, User) or ent.id in (me.id, 777000) or getattr(ent, "bot", False):
                    continue
                if unread_only and d.unread_count == 0:
                    continue
                out.append({
                    "chat_id": d.id,
                    "name": f"{ent.first_name or ''} {ent.last_name or ''}".strip() or ent.username or str(d.id),
                    "username": ent.username,
                    "unread_count": d.unread_count,
                    "last_time": fmt_time(d.date),
                    "last_message": (d.message.raw_text or describe_media(d.message) or "") if d.message else "",
                    "last_from_me": bool(d.message.out) if d.message else False,
                })
                if len(out) >= limit:
                    break
            emit({"type": "response", "req_id": req_id, "ok": True, "result": out})

        elif cmd == "history":
            target = str(cmd_obj["target"])
            limit = int(cmd_obj.get("limit", 20))
            peer = int(target) if target.lstrip("-").isdigit() else target
            ent = await client.get_entity(peer)
            msgs = await client.get_messages(ent, limit=limit)
            out = []
            for m in reversed(msgs):
                media = describe_media(m)
                txt = m.raw_text or ""
                disp = f"{media} {txt}".strip() if media else txt
                out.append({
                    "id": m.id,
                    "from": "me" if m.out else (getattr(ent, "first_name", None) or str(peer)),
                    "time": fmt_time(m.date),
                    "text": disp,
                })
            emit({"type": "response", "req_id": req_id, "ok": True, "result": out})

        else:
            emit({"type": "response", "req_id": req_id, "ok": False, "error": f"Unknown cmd: {cmd}"})
    except Exception as e:
        emit({"type": "response", "req_id": req_id, "ok": False, "error": str(e)})


async def stdin_reader(client: TelegramClient, me):
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader()
    protocol = asyncio.StreamReaderProtocol(reader)
    await loop.connect_read_pipe(lambda: protocol, sys.stdin)

    while True:
        line = await reader.readline()
        if not line:
            break
        s = line.decode("utf-8", "ignore").strip()
        if not s:
            continue
        try:
            obj = json.loads(s)
            asyncio.create_task(handle_command(client, me, obj))
        except Exception as e:
            emit({"type": "error", "error": f"Bad stdin JSON: {e}"})


async def main():
    api_id = os.environ.get("TG_API_ID")
    api_hash = os.environ.get("TG_API_HASH")
    session_str = os.environ.get("TG_STRING_SESSION")
    if not api_id or not api_hash or not session_str:
        emit({"type": "disabled", "reason": "Missing TG_API_ID, TG_API_HASH, or TG_STRING_SESSION"})
        while True:
            await asyncio.sleep(3600)

    client = TelegramClient(
        StringSession(session_str.strip()),
        int(api_id),
        api_hash.strip(),
        connection_retries=100000,
        retry_delay=5,
        auto_reconnect=True,
    )
    await client.connect()
    if not await client.is_user_authorized():
        emit({"type": "error", "error": "TG_STRING_SESSION is not authorized"})
        sys.exit(2)

    me = await client.get_me()
    # Trigger dialogs fetch so Telegram pushes updates reliably
    await client.get_dialogs(limit=20)

    emit({
        "type": "ready",
        "id": me.id,
        "name": f"{me.first_name or ''} {me.last_name or ''}".strip(),
        "username": me.username,
    })

    @client.on(events.NewMessage(incoming=True))
    async def on_new_msg(event):
        if not event.is_private:
            return
        sender = await event.get_sender()
        if not isinstance(sender, User):
            return
        if sender.id in (me.id, 777000) or getattr(sender, "bot", False):
            return
        media = describe_media(event.message)
        txt = event.message.raw_text or ""
        disp = f"{media} {txt}".strip() if media else txt
        name = f"{sender.first_name or ''} {sender.last_name or ''}".strip() or sender.username or str(sender.id)
        emit({
            "type": "incoming",
            "chat_id": str(event.chat_id),
            "message_id": event.message.id,
            "name": name,
            "username": sender.username,
            "time": fmt_time(event.message.date),
            "text": disp,
        })

    await asyncio.gather(
        stdin_reader(client, me),
        client.run_until_disconnected(),
    )


if __name__ == "__main__":
    asyncio.run(main())
