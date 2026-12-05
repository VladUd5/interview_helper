"""Drive the real GTK widgets on the opt-in isolated test display."""

import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import time
from types import SimpleNamespace

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("GdkX11", "3.0")
from gi.repository import GdkX11, GLib, Gtk


main = Path(__file__).resolve().parent.parent / "desktop/main.py"
spec = importlib.util.spec_from_file_location("desktop_under_test", main)
desktop = importlib.util.module_from_spec(spec)
spec.loader.exec_module(desktop)
window = desktop.Desktop(SimpleNamespace(addr=sys.argv[1], secure=False, ca=None))


def labels(widget):
    if isinstance(widget, Gtk.Label):
        yield widget.get_text()
    elif isinstance(widget, Gtk.Container):
        for child in widget.get_children():
            yield from labels(child)


def xid():
    return hex(GdkX11.X11Window.get_xid(window.get_window()))


def check_exclusion(expected):
    assert xid() == expected, "desktop activity moved to another X11 window"
    result = subprocess.check_output(
        ["display-affinity", "get", "--id", expected], text=True, timeout=3,
    )
    assert result.strip() == f"{expected} exclude", "window is not excluded"


def scenario():
    assert not window.request_code.get_sensitive(), "login enabled before protection"
    yield lambda: window.protected and window.request_code.get_sensitive()
    target = xid()
    check_exclusion(target)

    window.email.set_text(sys.argv[2])
    window.request_code.clicked()
    yield lambda: window.code_requested
    window.code.set_text(os.environ["IA_DESKTOP_SMOKE_CODE"])
    window.confirm_code.clicked()
    yield lambda: window.authenticated
    assert not window.code.get_text(), "code was left in the entry"

    window.audio.set_active(True)
    window.open_meeting.clicked()
    yield lambda: window.meeting
    check_exclusion(target)
    window.question.get_buffer().set_text("Тестовый ручной вопрос")
    window.ask_button.clicked()
    yield lambda: "Проверенный ответ" in labels(window.feed)
    check_exclusion(target)
    yield lambda: {"Контроль микрофона", "Контроль выхода"}.issubset(labels(window.feed))
    window.close_meeting.clicked()
    yield lambda: not window.meeting
    check_exclusion(target)


steps = scenario()
waiting = None
deadline = time.monotonic() + 18
failure = None


def tick():
    global waiting, failure
    try:
        if time.monotonic() > deadline:
            raise TimeoutError("GTK scenario timeout: " + window.error.get_text())
        if waiting is None or waiting():
            waiting = next(steps)
        return True
    except StopIteration:
        window.close()
        return False
    except Exception as error:
        failure = error
        window.close()
        return False


GLib.timeout_add(40, tick)
Gtk.main()
if failure is not None:
    raise failure
print("desktop-smoke: OK")
