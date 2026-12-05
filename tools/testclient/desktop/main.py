#!/usr/bin/env python3
"""Local GTK shell. Authentication and meeting transport stay in the Node worker."""

import argparse
import json
from pathlib import Path
import queue
import subprocess
import threading

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk, Pango


class Worker:
    def __init__(self, receive, exited):
        bridge = Path(__file__).resolve().parent.parent / "dist/src/desktop-bridge.js"
        self.process = subprocess.Popen(
            ["node", str(bridge)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, encoding="utf-8", bufsize=1,
        )
        self.outgoing = queue.Queue()
        self.receive = receive
        self.exited = exited
        threading.Thread(target=self._write, daemon=True).start()
        threading.Thread(target=self._read, daemon=True).start()

    def send(self, message):
        self.outgoing.put(message)

    def _write(self):
        try:
            while True:
                message = self.outgoing.get()
                if message is None:
                    break
                self.process.stdin.write(json.dumps(message, ensure_ascii=False) + "\n")
                self.process.stdin.flush()
                if message["op"] == "shutdown":
                    break
        except (OSError, ValueError):
            pass
        finally:
            try:
                self.process.stdin.close()
            except (OSError, ValueError):
                pass

    def _read(self):
        try:
            for line in self.process.stdout:
                try:
                    message = json.loads(line)
                except (ValueError, TypeError):
                    continue
                if isinstance(message, dict):
                    GLib.idle_add(self.receive, message)
        except (OSError, ValueError):
            pass
        finally:
            self.process.stdout.close()
            self.process.wait()
            self.outgoing.put(None)
            GLib.idle_add(self.exited)


class Desktop(Gtk.Window):
    def __init__(self, args):
        super().__init__(title="Контур — помощник встречи")
        self.set_default_size(1080, 760)
        self.set_size_request(840, 580)
        self.connect("delete-event", self._delete)
        self.worker = None
        self.pending = {}
        self.sequence = 0
        self.authenticated = False
        self.code_requested = False
        self.meeting = False
        self.closing = False
        self.protected = False
        self.answer_labels = {}
        self.answer_texts = {}
        self.shutdown_timer = None
        self.protection_attempts = 0
        self._load_style()
        self.stack = Gtk.Stack()
        self.add(self.stack)
        gate = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=16)
        gate.set_valign(Gtk.Align.CENTER)
        gate.set_halign(Gtk.Align.CENTER)
        gate.set_border_width(36)
        gate.pack_start(self._label("КОНТУР", "heading"), False, False, 0)
        self.gate_status = self._label("Подключаем защиту окна…", "heading")
        gate.pack_start(self.gate_status, False, False, 0)
        self.gate_error = self._label("", "error")
        self.gate_error.set_line_wrap(True)
        self.gate_error.set_max_width_chars(64)
        gate.pack_start(self.gate_error, False, False, 0)
        self.retry_protect = self._button("Повторить подключение защиты", self._protect, "primary")
        gate.pack_start(self.retry_protect, False, False, 0)
        gate.pack_start(self._label("До подтверждения защиты вход и диалог недоступны.", "muted"), False, False, 0)
        self.stack.add_named(gate, "gate")
        root = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self.stack.add_named(root, "workspace")

        header = Gtk.Box(spacing=16)
        header.get_style_context().add_class("hero")
        brand = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=3)
        brand.pack_start(self._label("КОНТУР", "brand"), False, False, 0)
        header.pack_start(brand, True, True, 0)
        self.status = self._label("Вход в аккаунт", "status")
        header.pack_end(self.status, False, False, 0)
        root.pack_start(header, False, False, 0)

        body = Gtk.Box(spacing=22)
        body.set_border_width(22)
        root.pack_start(body, True, True, 0)
        sidebar = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=14)
        sidebar.set_size_request(280, -1)
        body.pack_start(sidebar, False, False, 0)
        sidebar.pack_start(self._label("ПОДКЛЮЧЕНИЕ", "section"), False, False, 0)
        self.addr = self._entry("Адрес сервера", args.addr)
        sidebar.pack_start(self.addr, False, False, 0)
        self.secure = Gtk.CheckButton(label="Защищённое соединение TLS")
        self.secure.set_active(args.secure)
        sidebar.pack_start(self.secure, False, False, 0)
        self.ca = self._entry("CA-файл (необязательно)", args.ca or "")
        sidebar.pack_start(self.ca, False, False, 0)
        self.email = self._entry("Электронная почта")
        self.email.set_input_purpose(Gtk.InputPurpose.EMAIL)
        sidebar.pack_start(self.email, False, False, 0)
        self.request_code = self._button("Получить код", self._request_code)
        sidebar.pack_start(self.request_code, False, False, 0)
        self.code = self._entry("Код из письма")
        self.code.set_visibility(False)
        self.code.set_input_purpose(Gtk.InputPurpose.PASSWORD)
        self.code.connect("activate", self._confirm_code)
        sidebar.pack_start(self.code, False, False, 0)
        self.confirm_code = self._button("Войти", self._confirm_code, "primary")
        sidebar.pack_start(self.confirm_code, False, False, 0)
        sidebar.pack_start(Gtk.Separator(), False, False, 2)
        sidebar.pack_start(self._label("ВСТРЕЧА", "section"), False, False, 0)
        self.title = self._entry("Название встречи", "Новая встреча")
        sidebar.pack_start(self.title, False, False, 0)
        self.audio = Gtk.CheckButton(label="Микрофон и системный звук")
        self.audio.set_active(True)
        sidebar.pack_start(self.audio, False, False, 0)
        self.open_meeting = self._button("Начать встречу", self._open, "primary")
        sidebar.pack_start(self.open_meeting, False, False, 0)
        self.close_meeting = self._button("Закончить встречу", self._close)
        sidebar.pack_start(self.close_meeting, False, False, 0)
        sidebar.pack_start(Gtk.Separator(), False, False, 2)
        self.protect_button = self._button("Защита окна подключена", self._protect)
        sidebar.pack_start(self.protect_button, False, False, 0)
        note = self._label("Только X11. Поддержка исключения зависит от среды захвата.", "muted")
        note.set_line_wrap(True)
        note.set_max_width_chars(30)
        sidebar.pack_start(note, False, False, 0)

        content = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
        body.pack_start(content, True, True, 0)
        content.pack_start(self._label("Диалог встречи", "heading"), False, False, 0)
        self.audio_status = self._label("Звук не запущен", "muted")
        content.pack_start(self.audio_status, False, False, 0)
        self.scroller = Gtk.ScrolledWindow()
        self.scroller.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        self.scroller.set_vexpand(True)
        self.scroller.get_style_context().add_class("feed")
        self.feed = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
        self.feed.set_border_width(16)
        self.scroller.add(self.feed)
        content.pack_start(self.scroller, True, True, 0)
        self.welcome = self._bubble("ГОТОВО К РАБОТЕ", "Войдите и начните встречу. Здесь появятся реплики и ответы помощника.", "welcome")
        self.error = self._label("", "error")
        self.error.set_line_wrap(True)
        self.error.set_max_width_chars(72)
        content.pack_start(self.error, False, False, 0)
        composer = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        composer.get_style_context().add_class("composer")
        self.question = Gtk.TextView()
        self.question.set_wrap_mode(Gtk.WrapMode.WORD_CHAR)
        self.question.set_left_margin(12)
        self.question.set_right_margin(12)
        self.question.set_top_margin(10)
        self.question.set_bottom_margin(10)
        self.question.connect("key-press-event", self._question_key)
        self.question.connect("populate-popup", self._hide_popup)
        input_scroll = Gtk.ScrolledWindow()
        input_scroll.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        input_scroll.set_min_content_height(74)
        input_scroll.set_max_content_height(130)
        input_scroll.set_propagate_natural_height(True)
        input_scroll.add(self.question)
        composer.pack_start(input_scroll, True, True, 0)
        bottom = Gtk.Box(spacing=12)
        bottom.pack_start(self._label("Ручной вопрос  ·  Ctrl + Enter", "muted"), True, True, 0)
        self.ask_button = self._button("Спросить помощника", self._ask, "primary")
        bottom.pack_end(self.ask_button, False, False, 0)
        composer.pack_start(bottom, False, False, 0)
        content.pack_start(composer, False, False, 0)
        self.stack.set_visible_child_name("gate")
        self.connect("map-event", self._mapped)
        self.show_all()
        try:
            self.worker = Worker(self._receive, self._worker_exited)
        except (OSError, ValueError):
            self._show_error("Не удалось запустить локальный процесс. Проверьте Node.js и сборку клиента.")
        self._refresh()

    @staticmethod
    def _label(text, style):
        label = Gtk.Label(label=text, xalign=0)
        label.get_style_context().add_class(style)
        return label

    @staticmethod
    def _entry(placeholder, value=""):
        entry = Gtk.Entry()
        entry.set_placeholder_text(placeholder)
        entry.set_text(value)
        entry.set_tooltip_text(placeholder)
        entry.set_width_chars(25)
        entry.connect("populate-popup", Desktop._hide_popup)
        return entry

    @staticmethod
    def _hide_popup(_widget, menu):
        # No separate windows should expose text outside the protected top-level.
        for child in menu.get_children():
            menu.remove(child)

    @staticmethod
    def _button(text, callback, style=None):
        button = Gtk.Button(label=text)
        button.connect("clicked", callback)
        if style:
            button.get_style_context().add_class(style)
        return button

    @staticmethod
    def _load_style():
        provider = Gtk.CssProvider()
        provider.load_from_path(str(Path(__file__).resolve().with_name("style.css")))
        Gtk.StyleContext.add_provider_for_screen(Gdk.Screen.get_default(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)

    def _bubble(self, title, text, style="reply"):
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=7)
        box.get_style_context().add_class("bubble")
        box.get_style_context().add_class(style)
        box.pack_start(self._label(title, "bubble-title"), False, False, 0)
        label = self._label(text, "bubble-text")
        label.set_line_wrap(True)
        label.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR)
        label.set_max_width_chars(68)
        label.set_selectable(True)
        label.connect("populate-popup", self._hide_popup)
        box.pack_start(label, False, False, 0)
        self.feed.pack_start(box, False, False, 0)
        box.show_all()
        self._scroll()
        return label

    def _scroll(self):
        def bottom():
            adjustment = self.scroller.get_vadjustment()
            adjustment.set_value(max(adjustment.get_lower(), adjustment.get_upper() - adjustment.get_page_size()))
            return False
        GLib.idle_add(bottom)

    def _show_error(self, message):
        self.error.set_text(message)
        self.gate_error.set_text(message if not self.protected else "")
        self.retry_protect.set_visible(bool(message) and not self.protected)

    def _busy(self, *ops):
        return any(op in ops for op, _ in self.pending.values())

    def _refresh(self):
        available = self.worker is not None and self.protected and not self.closing
        auth_busy = self._busy("request-code", "confirm-code")
        login = available and not self.authenticated and not auth_busy
        for widget in (self.addr, self.email, self.secure, self.ca, self.request_code):
            widget.set_sensitive(login)
        self.code.set_sensitive(login and self.code_requested)
        self.confirm_code.set_sensitive(login and self.code_requested)
        meeting_busy = self._busy("open", "close")
        can_open = available and self.authenticated and not self.meeting and not meeting_busy
        for widget in (self.title, self.audio, self.open_meeting):
            widget.set_sensitive(can_open)
        self.close_meeting.set_sensitive(available and self.meeting and not meeting_busy)
        self.ask_button.set_sensitive(available and self.meeting and not meeting_busy and not self._busy("ask"))
        self.question.set_sensitive(available and self.meeting and not meeting_busy)
        self.protect_button.set_sensitive(False)
        self.retry_protect.set_sensitive(self.worker is not None and not self.protected and not self._busy("protect") and not self.closing)
        self.retry_protect.set_visible(bool(self.gate_error.get_text()) and not self.protected)
        self.gate_status.set_text("Завершение…" if self.closing else "Защита не подключена" if self.gate_error.get_text() else "Подключаем защиту окна…")
        self.stack.set_visible_child_name("workspace" if self.protected else "gate")
        if self.closing:
            state = "Завершение…"
        elif self._busy("request-code", "confirm-code"):
            state = "Выполняется вход…"
        elif self._busy("open"):
            state = "Подключение…"
        elif self._busy("close"):
            state = "Завершение встречи…"
        elif self.meeting:
            state = "Встреча идёт" + (" · Ответ…" if self._busy("ask") else "")
        elif self.authenticated:
            state = "Вы вошли"
        else:
            state = "Вход в аккаунт"
        self.status.set_text(state if available or self.closing else "Нет соединения")

    def _send(self, op, context=None, **fields):
        if not self.worker or self.closing:
            return None
        if op != "protect" and not self.protected:
            self._show_error("Сначала необходимо подтвердить защиту окна.")
            return None
        self.sequence += 1
        request_id = self.sequence
        self.pending[request_id] = (op, context or {})
        self._show_error("")
        self.worker.send({"id": request_id, "op": op, **fields})
        self._refresh()
        return request_id

    def _connection(self):
        fields = {"addr": self.addr.get_text().strip(), "email": self.email.get_text().strip(), "secure": self.secure.get_active()}
        ca = self.ca.get_text().strip()
        if ca:
            fields["caFile"] = ca
        if not fields["addr"] or not fields["email"]:
            self._show_error("Укажите адрес сервера и электронную почту.")
            return None
        return fields

    def _request_code(self, _widget):
        if self.authenticated or self._busy("request-code", "confirm-code"):
            return
        fields = self._connection()
        if fields:
            self.code.set_text("")
            self._send("request-code", **fields)

    def _confirm_code(self, _widget):
        if self.authenticated or not self.code_requested or self._busy("request-code", "confirm-code"):
            return
        fields = self._connection()
        code = self.code.get_text().strip()
        if fields and code:
            self.code.set_text("")
            self._send("confirm-code", **fields, code=code)
        elif fields:
            self._show_error("Введите код из письма.")

    def _open(self, _widget):
        if self.authenticated and not self.meeting and not self._busy("open", "close"):
            audio = self.audio.get_active()
            self._send("open", {"audio": audio}, title=self.title.get_text().strip() or "Новая встреча", audio=audio)

    def _close(self, _widget):
        if self.meeting and not self._busy("open", "close"):
            self._send("close")

    def _question_key(self, _widget, event):
        if event.keyval in (Gdk.KEY_Return, Gdk.KEY_KP_Enter) and event.state & Gdk.ModifierType.CONTROL_MASK:
            self._ask(None)
            return True
        return False

    def _ask(self, _widget):
        if not self.meeting or self._busy("ask", "open", "close") or self.closing:
            return
        buffer = self.question.get_buffer()
        text = buffer.get_text(buffer.get_start_iter(), buffer.get_end_iter(), False).strip()
        if not text:
            return
        if len(text) > 4000:
            self._show_error("Сократите вопрос до 4000 символов.")
            return
        request_id = self._send("ask", {"text": text}, text=text)
        if request_id is not None:
            buffer.set_text("")
            self._bubble("ВАШ ВОПРОС", text, "question")
            self.answer_labels[request_id] = self._bubble("ПОМОЩНИК", "Готовлю ответ…")
            self.answer_texts[request_id] = ""

    def _own_window(self):
        gi.require_version("GdkX11", "3.0")
        from gi.repository import GdkX11
        window = self.get_window()
        if not isinstance(self.get_display(), GdkX11.X11Display) or window is None:
            raise RuntimeError("not-x11")
        xid = GdkX11.X11Window.get_xid(window)
        if not xid:
            raise RuntimeError("no-window")
        return window, xid

    def _mapped(self, *_args):
        # The worker verifies WM_STATE and actual exclusion. Gdk.property_get cannot
        # marshal this 32-bit X11 property reliably through PyGObject.
        GLib.timeout_add(100, self._automatic_protect)
        return False

    def _automatic_protect(self):
        if self.closing or self.protected or self._busy("protect"):
            return False
        self._protect(None, automatic=True)
        return False

    def _protect(self, _widget, automatic=False):
        if self.protected or self._busy("protect"):
            return
        try:
            _window, xid = self._own_window()
            if not self.get_mapped():
                self._show_error("Окно ещё не отображено менеджером окон. Повторите подключение защиты.")
                return
        except (ImportError, ValueError, TypeError, RuntimeError, AttributeError):
            self._show_error("Для защищённого интерфейса требуется сеанс X11.")
            return
        if automatic:
            self.protection_attempts += 1
        self._send("protect", {"automatic": automatic}, xid=str(xid))

    def _receive(self, message):
        if self.closing:
            return False
        event = message.get("event")
        if event == "delta":
            request_id = message.get("id")
            text = message.get("text")
            if request_id in self.answer_labels and isinstance(text, str):
                self.answer_texts[request_id] += text
                self.answer_labels[request_id].set_text(self.answer_texts[request_id])
                self._scroll()
            return False
        if event == "utterance":
            text = message.get("text")
            if isinstance(text, str):
                title = "МИКРОФОН" if message.get("track") == "microphone" else "СИСТЕМНЫЙ ЗВУК"
                self._bubble(title, text, "transcript")
            return False
        if event == "audio-loss":
            self.audio_status.set_text("Звук прерван · ручной вопрос доступен")
            self._show_error(message.get("message") or "Поток звука прерван.")
            return False
        if event == "audio-stopped":
            self.audio_status.set_text("Звук остановлен")
            return False
        request_id = message.get("id")
        pending = self.pending.pop(request_id, None)
        if not pending:
            return False
        op, context = pending
        if op == "close":
            # The worker always tears down local meeting/audio, including server errors.
            self.meeting = False
            self.audio_status.set_text("Звук остановлен")
        if message.get("ok") is not True:
            if op == "protect" and context.get("automatic") and self.protection_attempts < 3:
                self._show_error("")
                GLib.timeout_add(200, self._automatic_protect)
            else:
                self._show_error(message.get("message") or "Не удалось выполнить действие.")
            if op == "ask" and not self.answer_texts.get(request_id):
                self.answer_labels[request_id].set_text("Ответ не получен.")
                buffer = self.question.get_buffer()
                if buffer.get_char_count() == 0:
                    buffer.set_text(context.get("text", ""))
        elif op == "request-code":
            self.code_requested = True
            self._show_error("Код отправлен. Проверьте почту.")
        elif op == "confirm-code":
            self.authenticated = True
        elif op == "open":
            self.meeting = True
            self.audio_status.set_text("Микрофон и системный звук включены" if context.get("audio") else "Текстовый режим · звук выключен")
            self._bubble("ВСТРЕЧА НАЧАТА", "Можно задать вопрос вручную. Реплики появятся по мере распознавания.", "welcome")
        elif op == "close":
            self.meeting = False
            self.audio_status.set_text("Звук остановлен")
            self._bubble("ВСТРЕЧА ЗАВЕРШЕНА", "Диалог остаётся в этом окне.", "welcome")
        elif op == "protect":
            self.protected = True
        elif op == "ask" and not self.answer_texts.get(request_id):
            self.answer_labels[request_id].set_text("Пустой ответ.")
        if op == "ask":
            self.answer_labels.pop(request_id, None)
            self.answer_texts.pop(request_id, None)
        self._refresh()
        if op == "request-code" and self.code_requested:
            self.code.grab_focus()
        if op == "open" and self.meeting:
            self.question.grab_focus()
        return False

    def _worker_exited(self):
        self.worker = None
        if self.closing:
            self._finish_exit()
        else:
            for request_id in self.answer_labels:
                if not self.answer_texts.get(request_id):
                    self.answer_labels[request_id].set_text("Соединение прервано.")
            self.pending.clear()
            self.answer_labels.clear()
            self.answer_texts.clear()
            self.meeting = False
            self._show_error("Локальный процесс остановлен. Закройте окно и запустите клиент снова.")
            self.audio_status.set_text("Звук остановлен")
            self._refresh()
        return False

    def _delete(self, *_args):
        if self.closing:
            return True
        self.closing = True
        self.code.set_text("")
        self._refresh()
        if self.worker is None:
            self._finish_exit()
        else:
            self.sequence += 1
            self.worker.send({"id": self.sequence, "op": "shutdown"})
            self.shutdown_timer = GLib.timeout_add(2500, self._terminate_worker)
        return True

    def _terminate_worker(self):
        self.shutdown_timer = None
        if self.worker and self.worker.process.poll() is None:
            try:
                self.worker.process.terminate()
            except ProcessLookupError:
                pass
            self.shutdown_timer = GLib.timeout_add(1000, self._kill_worker)
        return False

    def _kill_worker(self):
        self.shutdown_timer = None
        if self.worker and self.worker.process.poll() is None:
            try:
                self.worker.process.kill()
            except ProcessLookupError:
                pass
        return False

    def _finish_exit(self):
        if self.shutdown_timer:
            GLib.source_remove(self.shutdown_timer)
            self.shutdown_timer = None
        self.destroy()
        Gtk.main_quit()


def main():
    parser = argparse.ArgumentParser(description="Контур — локальный клиент встречи (GTK3)")
    parser.add_argument("--addr", default="127.0.0.1:50051", help="адрес meeting node")
    parser.add_argument("--secure", action="store_true", help="включить TLS")
    parser.add_argument("--ca", help="путь к CA-файлу")
    args = parser.parse_args()
    Desktop(args)
    Gtk.main()


if __name__ == "__main__":
    main()
