"""Run My Feed as a localized Windows tray application."""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from ipaddress import ip_address
from pathlib import Path

import pystray
import uvicorn
from PIL import Image, ImageDraw
from zeroconf import IPVersion, ServiceInfo, Zeroconf


HOST = "0.0.0.0"
PORT = int(os.environ.get("TELEGRAM_FEED_PORT", "8000"))
LOCAL_HOSTNAME = "myfeed.local."
SITE_URL = f"http://myfeed.local:{PORT}"
FALLBACK_SITE_URL = f"http://localhost:{PORT}"
LANGUAGE_FILE = Path(__file__).resolve().parent / "cache" / "ui-language.txt"
THEME_FILE = Path(__file__).resolve().parent / "cache" / "ui-theme.txt"
TRAY_TEXT = {
    "ru": {
        "name": "Моя лента",
        "open": "Открыть ленту",
        "restart": "Перезапустить ленту",
        "quit": "Завершить",
        "starting": "запускается",
        "running": "работает",
        "error": "ошибка запуска",
        "ready": "Лента доступна. Дважды нажмите значок, чтобы открыть её.",
        "failed": "Не удалось запустить сайт на порту {port}.",
    },
    "en": {
        "name": "My Feed",
        "open": "Open feed",
        "restart": "Restart feed",
        "quit": "Quit",
        "starting": "starting",
        "running": "running",
        "error": "startup error",
        "ready": "The feed is ready. Double-click the icon to open it.",
        "failed": "Could not start the site on port {port}.",
    },
}


def read_ui_language() -> str:
    try:
        return "en" if LANGUAGE_FILE.read_text(encoding="utf-8").strip() == "en" else "ru"
    except OSError:
        return "ru"


def read_ui_theme() -> str:
    try:
        return "light" if THEME_FILE.read_text(encoding="utf-8").strip() == "light" else "dark"
    except OSError:
        return "dark"


def local_ipv4_addresses() -> list[str]:
    """Return usable LAN addresses, preferring the active default route."""
    addresses: list[str] = []
    try:
        route_socket = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            route_socket.connect(("192.0.2.1", 80))
            addresses.append(route_socket.getsockname()[0])
        finally:
            route_socket.close()
    except OSError:
        pass
    try:
        addresses.extend(
            entry[4][0]
            for entry in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)
        )
    except OSError:
        pass

    usable: list[str] = []
    for address in addresses:
        try:
            parsed = ip_address(address)
        except ValueError:
            continue
        if parsed.is_loopback or parsed.is_unspecified or address in usable:
            continue
        usable.append(address)
    return usable


def register_local_site() -> tuple[Zeroconf, ServiceInfo] | None:
    """Advertise myfeed.local and the HTTP service over multicast DNS."""
    addresses = local_ipv4_addresses()
    if not addresses:
        return None
    zeroconf = Zeroconf(ip_version=IPVersion.V4Only)
    service = ServiceInfo(
        "_http._tcp.local.",
        "MyFeed._http._tcp.local.",
        addresses=[socket.inet_aton(address) for address in addresses],
        port=PORT,
        properties={b"path": b"/", b"name": b"MyFeed"},
        server=LOCAL_HOSTNAME,
    )
    try:
        zeroconf.register_service(service, allow_name_change=True)
    except OSError:
        zeroconf.close()
        return None
    return zeroconf, service


def create_tray_image(theme: str = "dark") -> Image.Image:
    """Draw the theme-aware paper plane used by the browser icon."""
    scale = 4
    size = 64 * scale
    image = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    light = theme == "light"
    plane_color = "#ffffff" if light else "#f5a052"
    plane = [(7, 25), (57, 7), (39, 57), (29, 36), (7, 25)]
    draw.line(
        [(x * scale, y * scale) for x, y in plane],
        fill=plane_color,
        width=5 * scale,
        joint="curve",
    )
    draw.line(
        [(57 * scale, 7 * scale), (29 * scale, 36 * scale)],
        fill=plane_color,
        width=5 * scale,
    )

    return image.resize((64, 64), Image.Resampling.LANCZOS)


def run_tray_app() -> None:
    tray_language = read_ui_language()
    tray_theme = read_ui_theme()
    tray_status = "starting"
    site_url = SITE_URL
    restart_requested = False

    def tray_text(key: str) -> str:
        return TRAY_TEXT[tray_language][key]

    config = uvicorn.Config(
        "app:app",
        host=HOST,
        port=PORT,
        access_log=False,
        log_level="warning",
        log_config=None,
    )
    server = uvicorn.Server(config)
    server_thread = threading.Thread(
        target=server.run,
        name="telegram-feed-server",
        daemon=False,
    )

    def open_site(_icon: pystray.Icon | None = None, _item: object = None) -> None:
        webbrowser.open(site_url, new=2)

    def quit_app(icon: pystray.Icon, _item: object = None) -> None:
        server.should_exit = True
        icon.stop()

    def restart_app(icon: pystray.Icon, _item: object = None) -> None:
        nonlocal restart_requested
        restart_requested = True
        server.should_exit = True
        icon.stop()

    menu = pystray.Menu(
        pystray.MenuItem(lambda _item: tray_text("open"), open_site, default=True),
        pystray.MenuItem(lambda _item: tray_text("restart"), restart_app),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem(lambda _item: tray_text("quit"), quit_app),
    )
    icon = pystray.Icon(
        "my-feed",
        create_tray_image(tray_theme),
        f"{tray_text('name')} — {tray_text('starting')}",
        menu,
    )

    def refresh_tray_language() -> None:
        icon.title = f"{tray_text('name')} — {tray_text(tray_status)}"
        icon.update_menu()

    def monitor_server() -> None:
        nonlocal tray_language, tray_theme, tray_status
        ready_notification_shown = False
        while server_thread.is_alive():
            next_language = read_ui_language()
            if next_language != tray_language:
                tray_language = next_language
                refresh_tray_language()
            next_theme = read_ui_theme()
            if next_theme != tray_theme:
                tray_theme = next_theme
                icon.icon = create_tray_image(tray_theme)
            if server.started and not ready_notification_shown:
                ready_notification_shown = True
                tray_status = "running"
                refresh_tray_language()
                try:
                    icon.notify(tray_text("ready"), tray_text("name"))
                except (NotImplementedError, RuntimeError):
                    pass
            time.sleep(0.2)

        if ready_notification_shown or server.should_exit:
            return
        tray_status = "error"
        refresh_tray_language()
        try:
            icon.notify(tray_text("failed").format(port=PORT), tray_text("name"))
        except (NotImplementedError, RuntimeError):
            pass
        time.sleep(2)
        icon.stop()

    def setup_tray(running_icon: pystray.Icon) -> None:
        running_icon.visible = True
        threading.Thread(
            target=monitor_server,
            name="telegram-feed-tray-monitor",
            daemon=True,
        ).start()

    local_site = register_local_site()
    if local_site is None:
        site_url = FALLBACK_SITE_URL
    server_thread.start()
    try:
        icon.run(setup=setup_tray)
    finally:
        server.should_exit = True
        server_thread.join(timeout=10)
        if restart_requested and server_thread.is_alive():
            server.force_exit = True
            server_thread.join(timeout=5)
        if local_site is not None:
            zeroconf, service = local_site
            try:
                zeroconf.unregister_service(service)
            finally:
                zeroconf.close()
        if restart_requested:
            script = Path(__file__).resolve()
            creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            subprocess.Popen(
                [sys.executable, str(script)],
                cwd=str(script.parent),
                close_fds=True,
                creationflags=creation_flags,
            )


if __name__ == "__main__":
    run_tray_app()
