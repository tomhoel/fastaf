import asyncio
import json
import weakref
from pathlib import Path

from aiohttp import web, WSMsgType

from bot import TypingBot
from config import Config

HERE = Path(__file__).parent


class Server:
    def __init__(self, config: Config):
        self.config = config
        self.bot: TypingBot | None = None
        self._ws_clients: weakref.WeakSet = weakref.WeakSet()

        app = web.Application()
        app.router.add_get("/", self._handle_index)
        app.router.add_get("/ws", self._handle_ws)
        self._app = app

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    async def _broadcast(self, msg: dict):
        text = json.dumps(msg)
        dead = []
        for ws in list(self._ws_clients):
            try:
                await ws.send_str(text)
            except Exception:
                dead.append(ws)
        for ws in dead:
            try:
                self._ws_clients.discard(ws)
            except Exception:
                pass

    def _log(self, msg: str, level: str = "info"):
        print(f"[{level.upper()}] {msg}")
        asyncio.ensure_future(self._broadcast({"type": "log", "msg": msg, "level": level}))

    def _stats_callback(self, **kwargs):
        asyncio.ensure_future(self._broadcast({"type": "stats", **kwargs}))

    # ------------------------------------------------------------------
    # Route handlers
    # ------------------------------------------------------------------

    async def _handle_index(self, request) -> web.FileResponse:
        return web.FileResponse(HERE / "ui" / "index.html")

    async def _handle_ws(self, request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        self._ws_clients.add(ws)

        # Send initial status
        await ws.send_str(json.dumps({
            "type": "status",
            "connected": self.bot is not None,
            "running": self.bot is not None and self.bot.stats.running,
        }))

        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                try:
                    data = json.loads(msg.data)
                    await self._handle_command(data)
                except Exception as e:
                    self._log(f"Command error: {e}", level="error")
            elif msg.type in (WSMsgType.ERROR, WSMsgType.CLOSE):
                break

        try:
            self._ws_clients.discard(ws)
        except Exception:
            pass

        return ws

    # ------------------------------------------------------------------
    # Command dispatch
    # ------------------------------------------------------------------

    async def _handle_command(self, data: dict):
        cmd = data.get("cmd") or data.get("type")

        if cmd == "start":
            wpm = data.get("wpm", self.config.target_wpm)
            self.config.target_wpm = int(wpm)
            self.bot = TypingBot(self.config, self._log)
            connected = await self.bot.connect()
            await self._broadcast({
                "type": "status",
                "connected": connected,
                "running": False,
            })
            if connected:
                asyncio.ensure_future(self._run_bot())

        elif cmd == "stop":
            if self.bot is not None:
                self.bot.stop()
            await self._broadcast({
                "type": "status",
                "connected": self.bot is not None,
                "running": False,
            })

        elif cmd == "config":
            wpm = data.get("wpm")
            if wpm is not None:
                self.config.target_wpm = int(wpm)
                self._log(f"Config updated: target_wpm={self.config.target_wpm}")

    # ------------------------------------------------------------------
    # Bot runner
    # ------------------------------------------------------------------

    async def _run_bot(self):
        try:
            await self.bot.run(stats_callback=self._stats_callback)
        except Exception as e:
            self._log(f"Bot error: {e}", level="error")
        finally:
            await self._broadcast({
                "type": "status",
                "connected": self.bot is not None,
                "running": False,
            })

    # ------------------------------------------------------------------
    # Entry point
    # ------------------------------------------------------------------

    def start(self):
        web.run_app(
            self._app,
            host="127.0.0.1",
            port=self.config.server_port,
            print=None,
        )
