#!/usr/bin/env python3
"""Live power from an EG4 18KPV inverter, read over the home network.

Every few seconds this asks the inverter's Wi-Fi dongle for one block of
readings, works out solar, home, battery and grid power, signs the result and
sends it to the site.

It cannot change anything on the inverter. The only message it knows how to send
is "read input registers" (function 4). There is no code here for a write.

    python3 live_power.py find      look for the dongle or adapter on this network
    python3 live_power.py setup     save the addresses and make a signing key, or change them later
    python3 live_power.py check     read once and print it in plain words
    python3 live_power.py watch     keep printing, send nothing
    python3 live_power.py run       keep reading and send to the site
    python3 live_power.py service   print a file that keeps `run` going after a restart

To leave the inverter alone for a while, make a file called `pause` in the folder with
the settings (~/.live-power). Delete it to carry on.

If the numbers already come from somewhere else, such as the manufacturer's cloud:

    python3 live_power.py key       print this folder's public key, making one if needed
    python3 live_power.py send      sign and send one reading, given as JSON

Other EG4 and LuxPower models share many of these registers, but not all of them. On
one of those, compare `check` with the maker's app first.

Python 3.9 or newer. Standard library only. Runs on any computer that is always
on and on the same network as the inverter.
"""
import argparse
import concurrent.futures
import contextlib
import email.utils
import getpass
import hashlib
import http.client
import json
import math
import os
import plistlib
import re
import secrets
import shlex
import signal
import socket
import ssl
import struct
import sys
import time
import urllib.parse
from datetime import datetime, timezone

VERSION = "live-power-1"
SITE = "https://aplaceforagents.com"
FOLDER = os.path.expanduser("~/.live-power")
READ_INPUT = 4          # the one function code this program uses
BLOCK = 40              # input registers 0 to 39 hold everything we show
GENERATOR = 122         # its frequency, then its power
LOAD_REGISTER = 170     # the inverter's own idea of home use; `check` prints it to compare
MAX_WATTS = 30000
MAX_KWH_TODAY = 1000


class BadReading(Exception):
    """The inverter answered, but the answer should not be shown to anyone."""


class SiteRefused(Exception):
    """The site is not taking readings from this key: live power is turned off, or
    the key is not registered yet."""


@contextlib.contextmanager
def at_most(seconds):
    """Give up after this long, whatever is going on. A network timeout only limits each
    single wait, so something that answers one byte at a time could hold us up for good."""
    def enough(*_):
        raise TimeoutError("no full answer in %g seconds" % seconds)
    try:
        before = signal.signal(signal.SIGALRM, enough)
    except (AttributeError, ValueError):    # Windows has no such alarm, and only the main thread can set it
        yield
        return
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, before)


# --- talking to the inverter -------------------------------------------------

PREFIX = b"\xa1\x1a"
TRANSLATED = 0xC2       # frames that carry inverter data; 0xC1 is a heartbeat


def crc16(data):
    crc = 0xFFFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = (crc >> 1) ^ 0xA001 if crc & 1 else crc >> 1
    return crc


def serial_bytes(serial):
    raw = serial.encode("ascii")
    if len(raw) != 10:
        raise ValueError("a serial number has 10 characters")
    return raw


def question(inverter, start, count):
    return struct.pack("<BB10sHH", 0, READ_INPUT, serial_bytes(inverter), start, count)


def dongle_request(dongle, inverter, start, count):
    """Ask for `count` input registers from `start`. Always 38 bytes."""
    body = question(inverter, start, count)
    size = len(body) + 2
    head = struct.pack("<HHBB10sH", 1, 14 + size, 1, TRANSLATED, serial_bytes(dongle), size)
    return PREFIX + head + body + struct.pack("<H", crc16(body))


def split_frames(buf):
    """Take every whole frame off the front of `buf` (a bytearray)."""
    frames = []
    while True:
        at = buf.find(PREFIX)
        if at < 0:
            del buf[: len(buf) - (1 if buf[-1:] == PREFIX[:1] else 0)]
            return frames
        del buf[:at]
        if len(buf) < 6:
            return frames
        size = 6 + int.from_bytes(buf[4:6], "little")
        if not 19 <= size <= 4096:
            del buf[:2]
            continue
        if len(buf) < size:
            return frames
        frames.append(bytes(buf[:size]))
        del buf[:size]


def answer_in(frame, inverter, start, count):
    """The register values if this frame answers our question, else None.

    The dongle also passes along heartbeats and answers meant for the
    manufacturer's cloud, so anything that is not ours is ignored. So is our own
    question coming back, which would otherwise read as an answer of one register."""
    if len(frame) < 37 or frame[7] != TRANSLATED:
        return None
    body = frame[20:-2]
    if body == question(inverter, start, count):
        return None
    if len(body) < 15 or body[2:12] != serial_bytes(inverter):
        return None
    if body[1] & 0x7F != READ_INPUT or int.from_bytes(body[12:14], "little") != start:
        return None
    if crc16(body) != int.from_bytes(frame[-2:], "little"):
        raise BadReading("the checksum did not match")
    if body[1] & 0x80:
        raise BadReading("it refused the question (code %d)" % body[14])
    data = body[14:]
    if len(data) % 2:                   # newer frames put a length byte first
        if data[0] != len(data) - 1:
            raise BadReading("the answer was cut short")
        data = data[1:]
    if len(data) < 2 * count:
        return None
    return list(struct.unpack("<%dH" % count, data[: 2 * count]))


class Link:
    sock = None

    def read(self, start, count):
        """`count` input registers from `start`."""
        for used in (self.sock is not None, False):
            try:
                return self.ask(start, count)
            except socket.timeout:
                raise socket.timeout("no answer in %g seconds" % self.timeout) from None
            except ConnectionError:         # on a used connection, call again once: it may
                if not used:                # have hung up just as we asked
                    raise ConnectionError("it hung up without answering") from None

    def receive(self, most, end):
        """What arrives next, up to `most` bytes. All of an answer has to be here by `end`, so
        one that comes a byte at a time can't take for ever."""
        left = end - time.monotonic()
        if left <= 0:
            raise socket.timeout
        self.sock.settimeout(left)
        chunk = self.sock.recv(most)
        if not chunk:
            raise ConnectionError
        return chunk

    def close(self):
        if self.sock:
            self.sock.close()
        self.sock = None

    def connect(self):
        """A working connection with nothing old waiting on it. Some dongles hang up
        between readings, so if this one has, call it again."""
        if self.sock:
            self.sock.setblocking(False)
            try:
                while self.sock.recv(4096):
                    pass                # it arrived before we asked, so it isn't our answer
            except BlockingIOError:
                self.sock.settimeout(self.timeout)
                return
            except OSError:
                pass
            self.close()
        try:
            self.sock = socket.create_connection(self.where, timeout=self.timeout)
        except OSError as e:
            raise OSError("can't reach %s port %d (%s)" % (*self.where, e.strerror or e)) from None


class Dongle(Link):
    """The inverter's own Wi-Fi dongle, TCP port 8000. One connection at a time."""

    ADVICE = """Check the dongle's address and both serial numbers. It talks to one program at a time, so
stop anything else that reads it on this network. Some newer firmware no longer answers
there at all. A wired adapter still works in that case (setup --adapter modbus-tcp)."""

    def __init__(self, host, dongle, inverter, port=8000, timeout=6.0):
        self.where, self.dongle, self.inverter, self.timeout = (host, port), dongle, inverter, timeout
        self.buf = bytearray()

    def ask(self, start, count):
        try:
            self.connect()
            self.buf.clear()
            self.sock.sendall(dongle_request(self.dongle, self.inverter, start, count))
            end = time.monotonic() + self.timeout
            while True:
                self.buf += self.receive(4096, end)
                for frame in split_frames(self.buf):
                    values = answer_in(frame, self.inverter, start, count)
                    if values is not None:
                        return values
        except (OSError, BadReading):
            self.close()                # always start clean after trouble
            raise


class ModbusTcp(Link):
    """An RS485-to-network adapter on the inverter's RS485 port, for dongles
    whose firmware has closed port 8000."""

    ADVICE = """Check the adapter's address, that it is set to Modbus TCP and to 19200 baud (8N1), and the
two wires between it and the inverter's RS485 port."""

    def __init__(self, host, port=502, unit=1, timeout=6.0):
        self.where, self.unit, self.timeout, self.txn = (host, port), unit, timeout, 0

    def exactly(self, n, end):
        out = b""
        while len(out) < n:
            out += self.receive(n - len(out), end)
        return out

    def ask(self, start, count):
        try:
            self.connect()
            self.txn = self.txn % 65535 + 1
            self.sock.sendall(struct.pack(">HHHBBHH", self.txn, 0, 6, self.unit, READ_INPUT, start, count))
            end = time.monotonic() + self.timeout
            txn, _, size, _, func = struct.unpack(">HHHBB", self.exactly(8, end))
            if txn != self.txn or not 3 <= size <= 256:
                raise BadReading("it answered a different question")
            rest = self.exactly(size - 2, end)
            if func & 0x80:
                raise BadReading("it refused the question (code %d)" % rest[0])
            if func != READ_INPUT or rest[0] != 2 * count or len(rest) != 1 + 2 * count:
                raise BadReading("the answer had the wrong length")
            return list(struct.unpack(">%dH" % count, rest[1:]))
        except (OSError, BadReading):
            self.close()
            raise


# --- turning registers into numbers people use --------------------------------

def on_its_own(r):
    """Whether the inverter is running the house by itself: the grid is down, or it is back but
    the inverter has not joined it yet. Register 0 says so (0x40 on battery, 0x80 on solar). So
    does power at the backup output with none at all on the grid side."""
    return not r[15] or bool(r[0] & 0xC0) or (r[24] > 0 and not any((r[16], r[17], r[26], r[27])))


def decode(r, generator_w=0):
    """Input registers 0 to 39 -> kW, percent, Hz and today's kWh.

    Signs match the site's five-minute readings: a negative battery number means
    it is discharging, a negative grid number means power is going out."""
    soc, volts, hz, backup_hz = r[5] & 0xFF, r[12] / 10, r[15] / 100, r[23] / 100
    solar = r[7] + r[8] + r[9]
    battery = r[10] - r[11]             # charging minus discharging
    grid = r[27] - r[26]                # coming in minus going out
    today = {"solar_kwh_today": round((r[28] + r[29] + r[30]) / 10, 1),
             "to_grid_kwh_today": r[36] / 10, "from_grid_kwh_today": r[37] / 10}
    today = {name: kwh for name, kwh in today.items() if kwh <= MAX_KWH_TODAY}      # a model without one gives 6553.5
    if r[4] == 0 or soc > 100:
        raise BadReading("the battery's voltage or charge makes no sense")
    if hz and not 40 <= hz <= 70:
        raise BadReading("the grid's frequency makes no sense")
    # Register 0 decides, because on American wiring the voltage registers may hold nonsense.
    if not hz and (abs(grid) > 100 or not (r[0] & 0xC0 or (volts <= 50 and 40 <= backup_hz <= 70))):
        raise BadReading("the grid's frequency reads zero, but the rest does not look like an outage")
    if max(r[7], r[8], r[9], r[10], r[11], r[26], r[27], generator_w) > MAX_WATTS:
        raise BadReading("a power value is far too high")
    # Home use is worked out on the house side of the inverter: what the inverter puts
    # out, less what it draws to charge, plus what the grid brings. Adding up solar,
    # battery and grid instead would count the inverter's own heat as home use, which
    # on this house is about 0.02 kW at 1 kW of battery power and 0.8 kW at 12 kW.
    if on_its_own(r):                   # then it is what the backup output gives the house
        load = r[24] or solar + generator_w - battery
    else:
        load = r[16] - r[17] + grid + generator_w
    home = max(0, load)
    into = solar + generator_w + max(grid, 0) + max(-battery, 0)
    lost = into - home - max(-grid, 0) - max(battery, 0)
    if load < -300 or not -300 - 0.05 * into <= lost <= 500 + 0.15 * into:
        raise BadReading("the numbers do not add up")
    out = dict(today, solar_kw=solar / 1000, load_kw=home / 1000, battery_kw=battery / 1000,
               grid_kw=grid / 1000, battery_soc=soc, grid_hz=hz)
    if generator_w:
        out["generator_kw"] = generator_w / 1000
    return out


class Meter:
    """Reads the inverter, and turns away answers that can't be true or are not new."""

    def __init__(self, link):
        self.link, self.free_at = link, 0
        self.registers, self.seen = [0] * BLOCK, {}
        self.generator, self.generator_w, self.generator_at = [0, 0], 0, None

    def ask(self, start, count):
        time.sleep(max(0, self.free_at - time.monotonic()))     # dongles drop questions that come back to back
        self.asked = time.time()
        try:
            return self.link.read(start, count)
        finally:
            self.free_at = time.monotonic() + 0.5

    def look_at_generator(self):
        hz, watts = self.generator = self.ask(GENERATOR, 2)
        self.generator_w = watts if 4000 <= hz <= 7000 else 0   # on some models 123 counts seconds instead
        self.generator_at = time.monotonic()

    def old_answer(self):
        """Some dongles now and then repeat an answer from long ago, or get stuck on one. Volts,
        hertz and watts never stand still, so the same 40 numbers are old if there was a
        different answer in between, or if they have not changed for a minute."""
        key, now = tuple(self.registers), time.monotonic()
        newest = next(reversed(self.seen), None)
        first, times = self.seen.pop(key, (now, 0))
        if times and key != newest:
            first, times = -math.inf, 2
        self.seen[key] = first, times + 1
        if len(self.seen) > 1000:
            del self.seen[next(iter(self.seen))]
        return times >= 2 and now - first >= 60

    def once(self):
        self.registers = self.ask(0, BLOCK)
        at = self.asked
        if not -1 <= time.time() - at <= 15:
            raise BadReading("the computer slept or its clock changed during the reading")
        if self.old_answer():
            raise BadReading("it gave an old answer again")
        return decode(self.registers, self.generator_w), at

    def read(self):
        """The numbers and when they were asked for, so they are never older than they say.

        A generator is in a separate block, which takes a second question. So look at it every
        time while it runs or the inverter is on its own, and once a minute otherwise. If the
        numbers make no sense, or home use comes out too low to be true, look at both again right
        away. A generator that has just started would explain it."""
        look = (self.generator_w or self.generator_at is None or time.monotonic() - self.generator_at >= 60
                or on_its_own(self.registers))
        if look:
            self.look_at_generator()
        with contextlib.suppress(BadReading):
            values, at = self.once()
            if look or values["load_kw"] >= 0.05:
                return values, at
        if not look:
            self.look_at_generator()
        return self.once()


def in_words(v):
    def kw(x):
        return "%.2f kW" % abs(x)
    battery = "resting" if abs(v["battery_kw"]) < 0.03 else (
        "charging at " if v["battery_kw"] > 0 else "supplying ") + kw(v["battery_kw"])
    grid = "grid down" if not v["grid_hz"] else "nothing to or from the grid" if abs(v["grid_kw"]) < 0.03 else (
        kw(v["grid_kw"]) + (" coming from the grid" if v["grid_kw"] > 0 else " going out to the grid"))
    text = "solar %s, home %s, battery %d%% and %s, %s" % (
        kw(v["solar_kw"]), kw(v["load_kw"]), v["battery_soc"], battery, grid)
    return text + (", generator " + kw(v["generator_kw"]) if "generator_kw" in v else "")


# --- signing (Ed25519, RFC 8032) ----------------------------------------------

_P = 2 ** 255 - 19
_Q = 2 ** 252 + 27742317777372353535851937790883648493
_D = -121665 * pow(121666, -1, _P) % _P


def _add(a, b):
    x = (a[1] - a[0]) * (b[1] - b[0]) % _P
    y = (a[1] + a[0]) * (b[1] + b[0]) % _P
    z = 2 * a[3] * b[3] * _D % _P
    w = 2 * a[2] * b[2] % _P
    e, f, g, h = y - x, w - z, w + z, y + x
    return e * f % _P, g * h % _P, f * g % _P, e * h % _P


def _times(n, point):
    total = (0, 1, 1, 0)
    while n:
        if n & 1:
            total = _add(total, point)
        point = _add(point, point)
        n >>= 1
    return total


_BX = 15112221349535400772501151409588531511454012693041857206046113283949847762202
_BY = 4 * pow(5, -1, _P) % _P
_BASE = (_BX, _BY, 1, _BX * _BY % _P)


def _pack(point):
    inv = pow(point[2], -1, _P)
    x, y = point[0] * inv % _P, point[1] * inv % _P
    return (y | (x & 1) << 255).to_bytes(32, "little")


class Signer:
    def __init__(self, seed):
        if len(seed) != 32:
            raise ValueError("a signing key is 32 bytes")
        h = hashlib.sha512(seed).digest()
        self._a = int.from_bytes(h[:32], "little") & (1 << 254) - 8 | 1 << 254
        self._prefix = h[32:]
        self.public = _pack(_times(self._a, _BASE))

    def sign(self, message):
        r = int.from_bytes(hashlib.sha512(self._prefix + message).digest(), "little") % _Q
        big_r = _pack(_times(r, _BASE))
        k = int.from_bytes(hashlib.sha512(big_r + self.public + message).digest(), "little") % _Q
        return big_r + ((r + k * self._a) % _Q).to_bytes(32, "little")


# --- sending ------------------------------------------------------------------

def iso(t):
    return datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def make_frame(device_id, every_s, values, measured_at, source="eg4-inverter-local"):
    return dict(values, type=VERSION, device_id=device_id, measured_at=iso(measured_at), every_s=every_s,
                source=source, operator="site owner", independent_agent=False)


def envelope(frame, signer):
    """The exact text that was signed travels with its signature, so nobody has
    to rebuild it to check it."""
    payload = json.dumps(frame, sort_keys=True, separators=(",", ":"))
    return {"payload": payload, "signature_hex": signer.sign(payload.encode()).hex()}


def clock_ahead(date, asked, now):
    """Seconds this computer's clock is ahead of the site's (behind, if negative), by the Date on
    an answer to something sent at `asked` and answered by `now`. That date has whole seconds,
    so a clock that is right always reads 0."""
    try:
        site = email.utils.parsedate_to_datetime(date).timestamp()
    except (TypeError, ValueError):     # no date, or not one we understand
        return 0
    return max(0, asked - site - 1) + min(0, now - site)


class Sender:
    """Signs readings and sends them to the site. The connection stays open in between: a new one
    for every reading would use about five times as much of the home's internet."""

    def __init__(self, c, signer, source="eg4-inverter-local"):
        self.device_id, self.signer, self.source = c["device_id"], signer, source
        self.url = "%s/v1/hub/live/%d" % (c["site"], c["device_id"])
        where = urllib.parse.urlsplit(self.url)
        kind = http.client.HTTPSConnection if where.scheme == "https" else http.client.HTTPConnection
        self.line, self.path = kind(where.hostname, where.port, timeout=5), where.path
        self.ahead = 0                  # seconds, see clock_ahead

    def send(self, values, measured_at, every_s):
        """Raises SiteRefused or OSError unless the site says it has the reading. Sending the
        same one twice does no harm."""
        body = json.dumps(envelope(make_frame(self.device_id, every_s, values, measured_at, self.source), self.signer))
        for used in (self.line.sock is not None, False):
            try:
                asked = time.time()
                with at_most(20):
                    answer, text = self.exchange(body)
                break
            except (OSError, http.client.HTTPException) as e:
                self.line.close()
                if not used:            # a connection left open may have ended since, so then try a new one
                    raise OSError(why_not(e)) from None
        self.ahead = clock_ahead(answer.getheader("Date"), asked, time.time())
        if answer.status in (201, 409):     # saved, or something newer is already there
            return
        said = ""
        with contextlib.suppress(ValueError, KeyError, TypeError):
            said = re.sub("[^ -~]+", " ", str(json.loads(text)["message"]))[:200]
        if answer.status in (401, 403) and said:
            said += " This computer's public key is what `python3 live_power.py key` prints."
        said = said or "it answered %d" % answer.status
        raise (SiteRefused if answer.status in (401, 403, 404) else OSError)(said)

    def exchange(self, body):
        self.line.request("POST", self.path, body, {"Content-Type": "application/json", "User-Agent": VERSION})
        answer, text = self.line.getresponse(), b""         # redirects are not followed
        with contextlib.suppress(http.client.HTTPException):
            text = answer.read(4000)
        if not answer.isclosed():       # it was cut short or too long, so this connection is no use any more
            self.line.close()
        return answer, text


def why_not(e):
    if isinstance(e, ssl.SSLCertVerificationError):
        return ("can't check that it is the real site (%s). On a Mac, run Install Certificates.command "
                "in Applications, in the Python folder" % e.verify_message)
    if isinstance(e, OSError):
        return "can't reach it (%s)" % (e.strerror or e)
    return "its answer made no sense (%s)" % type(e).__name__


# --- settings -----------------------------------------------------------------

DEFAULTS = {"adapter": "dongle", "site": SITE, "device_id": 2, "every_s": 5}
NEEDED = {"dongle": ("host", "dongle", "inverter"), "modbus-tcp": ("host",)}
RULES = {       # name: (what it has to look like, or its limits; what to say if it doesn't)
    "adapter": ("dongle|modbus-tcp", "The adapter is either dongle or modbus-tcp."),
    "host": (r"[\w-]+(\.[\w-]+)*", "The address should look like 192.168.1.50."),
    "dongle": ("[0-9A-Z]{10}", "The dongle's serial number has 10 letters and digits."),
    "inverter": ("[0-9A-Z]{10}", "The inverter's serial number has 10 letters and digits."),
    "site": (r"https://[\w.-]+(:\d+)?|http://(127\.0\.0\.1|localhost)(:\d+)?", "The site's address has to start with https://"),
    "device_id": ((1, 10 ** 9), "The device number is a whole number, such as 2."),
    "every_s": ((2, 600), "The seconds between readings can be 2 to 600."),
    "port": ((1, 65535), "The port is a whole number, such as 8000."),
    "unit": ((1, 255), "The adapter's unit number can be 1 to 255."),
}


def clean(name, value):
    """A setting as it should be saved, or ValueError with a sentence for whoever typed it. The
    sentence never repeats what was typed: people share logs when they ask for help, and serial
    numbers should not be in them."""
    text = str(value or "").strip().rstrip("/")
    rule, sentence = RULES[name]
    if name in ("dongle", "inverter"):
        text = text.upper()
    if isinstance(rule, str):
        if re.fullmatch(rule, text):
            return text
    elif re.fullmatch(r"\d+(\.\d+)?" if name == "every_s" else r"\d+", text) and rule[0] <= float(text) <= rule[1]:
        return float(text) if "." in text else int(text)
    raise ValueError(sentence)


def cleaned(c):
    c = dict(DEFAULTS, **c)
    names = [*DEFAULTS, *NEEDED[clean("adapter", c["adapter"])], *(n for n in ("port", "unit") if n in c)]
    return {name: clean(name, c.get(name)) for name in names}


def read_settings(folder):
    """What config.json says, unchecked. None if there isn't one."""
    path = os.path.join(folder, "config.json")
    try:
        with open(path, encoding="utf-8") as f:
            return dict(json.load(f))
    except FileNotFoundError:
        return None
    except (ValueError, TypeError) as e:
        where = " at line %d, column %d" % (e.lineno, e.colno) if isinstance(e, json.JSONDecodeError) else ""
        sys.exit("%s has a mistake%s. Fix it, or delete that file and run setup again." % (path, where))


def load_config(folder):
    c = read_settings(folder)
    if c is None:
        sys.exit("Nothing is set up yet. Run: python3 live_power.py setup")
    try:
        return dict(cleaned(c), folder=folder)
    except ValueError as e:
        sys.exit("%s has a mistake. %s Run setup again to change it." % (os.path.join(folder, "config.json"), e))


def open_link(c):
    if c["adapter"] == "modbus-tcp":
        return ModbusTcp(c["host"], c.get("port", 502), c.get("unit", 1))
    return Dongle(c["host"], c["dongle"], c["inverter"], c.get("port", 8000))


def save_private(path, text):
    """Write a file only this user can read. Never overwrites."""
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as f:
        f.write(text)


def load_signer(folder, make=False):
    path = os.path.join(folder, "signing.key")
    if make and not os.path.exists(path):
        os.makedirs(folder, mode=0o700, exist_ok=True)
        save_private(path, secrets.token_hex(32) + "\n")
    try:
        with open(path, encoding="utf-8") as f:
            return Signer(bytes.fromhex(f.read().strip()))
    except FileNotFoundError:
        sys.exit("There is no signing key in %s. To make one: python3 live_power.py key\n"
                 "It prints the public key, which the site needs before it accepts readings." % folder)
    except ValueError:
        sys.exit("%s is damaged. Delete it, then make a new one: python3 live_power.py key\n"
                 "It prints the public key, which the site needs before it accepts readings." % path)


# --- commands -----------------------------------------------------------------

SYSTEM = {"darwin": "mac", "linux": "linux"}.get(sys.platform)
RESTART = {"mac": "sudo launchctl kickstart -k system/com.aplaceforagents.live-power",
           "linux": "sudo systemctl restart live-power"}


def my_network():
    """The 254 addresses next to this computer's own."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.connect(("192.0.2.1", 9))     # picks a route; sends nothing
        except OSError:
            sys.exit("This computer is not on a network.")
        mine = s.getsockname()[0]
    base = mine.rsplit(".", 1)[0]
    return ["%s.%d" % (base, i) for i in range(1, 255) if "%s.%d" % (base, i) != mine]


def answers(where, timeout=0.8):
    try:
        socket.create_connection(where, timeout=timeout).close()
        return True
    except OSError:
        return False


def cmd_find(args):
    hosts = my_network()
    places = [(host, port) for host in hosts for port in (8000, 502)]
    print("Looking at %s to %s ..." % (hosts[0], hosts[-1]), flush=True)
    with concurrent.futures.ThreadPoolExecutor(128) as pool:
        found = [place for place, ok in zip(places, pool.map(answers, places)) if ok]
    for host, port in found:
        print("  %s: something answers on port %d, which is what %s uses" % (
            host, port, "the Wi-Fi dongle" if port == 8000 else "a wired adapter"))
    if not found:
        print("  Nothing answered. The dongle may be on another network, or its firmware may have closed\n"
              "  port 8000. A wired adapter works in that case (setup --adapter modbus-tcp).")
    return 0 if found else 1


def cmd_setup(args):
    """The first time, asks for what it was not given. After that, changes what it is given, or
    asks everything again with the present answers if it is given nothing. The key stays."""
    questions = {"host": "Address of the dongle or adapter (the find command looks for it)",
                 "dongle": "Dongle serial number (10 characters, on its label)",
                 "inverter": "Inverter serial number (10 characters, in the EG4 app)"}

    def ask(name, now):
        while True:
            try:
                typed = input("%s%s: " % (questions[name], " [%s]" % now if now else "")).strip()
            except EOFError:
                sys.exit("\nNobody is here to answer that. Give it as an option instead: setup --%s ..." % name)
            try:
                return clean(name, typed or now)
            except ValueError as e:
                print("  %s" % e)

    old = read_settings(args.folder) or {}
    try:
        given = {name: clean(name, getattr(args, name)) for name in RULES if getattr(args, name, None) is not None}
        c = dict(DEFAULTS, **dict(old, **given))
        if c["adapter"] != old.get("adapter", c["adapter"]):    # another device, so at another address
            c = {name: c[name] for name in c if name in given or name not in ("host", "port", "unit")}
        for name in NEEDED[clean("adapter", c["adapter"])]:
            if not c.get(name) or (old and not given):
                c[name] = ask(name, c.get(name))
        c = cleaned(c)
    except ValueError as e:
        sys.exit(str(e))
    changed = [name for name in c if c[name] != old.get(name)]
    path = os.path.join(args.folder, "config.json")
    new_key = not os.path.exists(os.path.join(args.folder, "signing.key"))
    public = load_signer(args.folder, make=True).public.hex()
    if changed:
        with contextlib.suppress(FileNotFoundError):
            os.remove(path + ".new")
        save_private(path + ".new", json.dumps(c, indent=2) + "\n")
        os.replace(path + ".new", path)     # all at once, so a power cut can't leave half a file
    if not old:
        print("Saved in %s" % args.folder)
    elif changed:
        words = {"host": "address", "device_id": "device number", "every_s": "seconds between readings",
                 "dongle": "dongle serial number", "inverter": "inverter serial number"}
        print("Changed: %s." % ", ".join(words.get(name, name) + (
            "" if name in ("dongle", "inverter") else " to %s" % c[name]) for name in changed))
        print("If the reader is running, restart it to use this." + (
            " As a service: " + RESTART[SYSTEM] if SYSTEM else ""))
    else:
        print("Nothing changed.")
    if not old or new_key or {"site", "device_id"} & set(changed):
        print("\nGive the site this public key for device %d. It is not a secret:\n\n  %s\n\n"
              "Next: python3 live_power.py check" % (c["device_id"], public))
    return 0


def cmd_check(args):
    started = time.monotonic()
    with contextlib.closing(open_link(load_config(args.folder))) as link:
        meter = Meter(link)
        try:
            values, _ = meter.read()
        except OSError as e:
            print("No reading: %s.\n%s" % (e, link.ADVICE))
            return 1
        except BadReading as e:
            print("The inverter answered, but %s, so this would not be sent.\nRegisters 0 to 39: %s\n"
                  "Registers 122 and 123: %s" % (e, " ".join(map(str, meter.registers)), " ".join(map(str, meter.generator))))
            return 1
        print("It works (%.1f seconds). Right now: %s." % (time.monotonic() - started, in_words(values)))
        with contextlib.suppress(OSError, BadReading):      # only a second opinion
            watts = meter.ask(LOAD_REGISTER, 1)[0]
            print("The inverter's own load register says %.2f kW." % (((watts ^ 0x8000) - 0x8000) / 1000))
    print("Compare those numbers with the EG4 app before you send anything: once with the battery\n"
          "resting, and once with it working hard.")
    return 0


def stamped(text):
    return "%s  %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), text)


def say(text):
    """One line with the time. A full disk must not stop the readings, and if this goes to a
    file, the file starts over at 1 MB, because on a Mac nothing else keeps it small."""
    with contextlib.suppress(OSError, ValueError, AttributeError):
        log = sys.stdout.fileno()
        if os.fstat(log).st_size > 1000000:
            os.ftruncate(log, 0)
            os.lseek(log, 0, os.SEEK_SET)
    with contextlib.suppress(OSError, ValueError):
        print(stamped(text), flush=True)


@contextlib.contextmanager
def only_one(folder):
    """Stop if another copy is running: the two would keep cutting each other off at the dongle.
    The lock ends with the program, however it ends."""
    try:
        import fcntl
        lock = open(os.path.join(folder, "lock"), "w")
    except (ImportError, OSError):      # Windows has no such lock
        yield
        return
    with lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("Another copy is already running with these settings, so this one stopped.")
        except OSError:                 # some network folders can't lock
            pass
        yield


def loop(c, use):
    """Read forever and hand each good reading to `use`. Trouble is told once, not every few
    seconds, and a gap is never filled with a made-up number.

    Each failed try doubles the wait, up to a minute. If the site says no, it goes from 30
    seconds up to ten minutes, so nobody has to come back here once the key is registered.
    While the pause file exists, the inverter is not asked at all. A slow dongle is left alone
    for as long as it took to answer, and the readings say how far apart they really are."""
    every, pause, told, wait = c["every_s"], os.path.join(c["folder"], "pause"), None, 0
    with contextlib.closing(open_link(c)) as link:
        meter = Meter(link)
        while True:
            started, took, side = time.monotonic(), 0, "inverter"
            try:
                if os.path.exists(pause):
                    link.close()
                    news = "Paused, because %s exists. The inverter is left alone until that file is gone." % pause
                else:
                    try:
                        values, at = meter.read()
                    finally:
                        took = time.monotonic() - started
                    side = "site"
                    use(values, at, max(every, round(2 * took)))
                    news = None
                wait = 0
            except SiteRefused as e:
                link.close()
                news = "The site said no: %s Still asking, every 30 seconds at first and every 10 minutes later." % (
                    str(e).rstrip(".") + ".")
                wait = max(every, min(600, max(30, 2 * wait)))
            except Exception as e:      # nobody is there to restart it, so say so and carry on
                news = "Trouble with the %s: %s" % (side, e if isinstance(e, (OSError, BadReading)) else repr(e))
                wait = max(every, min(60, 2 * wait))
            if news != told:
                say(news or "Working again.")
                told = news
            time.sleep(max(0, started + max(wait or every, 2 * took) - time.monotonic()))


def cmd_watch(args):
    def show(values, at, every_s):
        try:
            print(stamped(in_words(values)), flush=True)
        except OSError:                 # whoever was reading along has gone
            sys.exit(1)
    c = load_config(args.folder)
    with only_one(args.folder):
        loop(c, show)


def cmd_run(args):
    c = load_config(args.folder)
    sender = Sender(c, load_signer(args.folder))
    told, first, last, count = set(), 0, -math.inf, 0

    def once(topic, text):
        if topic not in told:
            told.add(topic)
            say(text)

    def send(values, at, every_s):
        nonlocal first, last, count
        try:
            sender.send(values, at, every_s)
        finally:
            if abs(sender.ahead) > 5:
                once("clock", "This computer's clock is about %d seconds %s. Set it to keep time by itself, because the "
                     "site can only show readings as live when it is right." % (
                         math.ceil(abs(sender.ahead)), "fast" if sender.ahead > 0 else "slow"))
        once("first", "The site accepted the first reading.")
        now = time.monotonic()
        if now - last > 3 * every_s:    # after a gap, start counting again
            first, count = now, 0
        elif now - first >= 60:
            once("pace", "Readings reach the site about every %d seconds." % round((now - first) / count))
        last, count = now, count + 1
    with only_one(args.folder), contextlib.closing(sender.line):
        say("Sending to %s every %g seconds. Stop with Ctrl-C." % (sender.url, c["every_s"]))
        loop(c, send)


def cmd_key(args):
    print(load_signer(args.folder, make=True).public.hex())
    return 0


def cmd_send(args):
    """One reading from somewhere else, as JSON on standard input. Sending the same
    record twice does no harm: the site keeps the first."""
    try:
        values = json.load(sys.stdin)
        at = datetime.fromisoformat(values.pop("measured_at").replace("Z", "+00:00"))
    except (ValueError, KeyError, AttributeError, TypeError):
        print("Send one JSON object with measured_at, solar_kw, load_kw, battery_kw, grid_kw and battery_soc.", file=sys.stderr)
        return 2
    if at.tzinfo is None:
        print("measured_at needs its time zone, such as 2026-12-22T12:00:41-06:00", file=sys.stderr)
        return 2
    try:
        c = {name: clean(name, getattr(args, name)) for name in ("site", "device_id", "every_s")}
    except ValueError as e:
        print(e, file=sys.stderr)
        return 2
    sender = Sender(c, load_signer(args.folder), args.source)
    try:
        with contextlib.closing(sender.line):
            sender.send(values, at.timestamp(), c["every_s"])
    except (OSError, SiteRefused) as e:
        print("Not sent: %s" % e, file=sys.stderr)
        return 1
    return 0


def cmd_service(args):
    """The file goes to standard output and the instructions to standard error, so
    the file can be saved with `>`. This changes nothing by itself."""
    load_config(args.folder)            # if `run` could not start, say so now
    load_signer(args.folder)
    folder = os.path.abspath(args.folder)
    command = [sys.executable, os.path.abspath(__file__), "--folder", folder, "run"]
    system = args.system or SYSTEM
    if system == "mac":
        log = os.path.join(folder, "log.txt")
        print(plistlib.dumps({
            "Label": "com.aplaceforagents.live-power", "ProgramArguments": command, "UserName": getpass.getuser(),
            "RunAtLoad": True, "KeepAlive": True, "ThrottleInterval": 30,
            "StandardOutPath": log, "StandardErrorPath": log}).decode(), end="")
    elif system == "linux":
        print("[Unit]\nDescription=Live power from the inverter\nWants=network-online.target\n"
              "After=network-online.target\n\n[Service]\nUser=%s\nExecStart=%s\nRestart=always\nRestartSec=30\n\n"
              "[Install]\nWantedBy=multi-user.target" % (getpass.getuser(), " ".join(map(unit_quote, command))))
    else:
        print("This command covers Macs and Linux, not this system. On Windows, use Task Scheduler: make a task\n"
              "that starts with the computer and runs this:\n\n  %s" % " ".join('"%s"' % word for word in command),
              file=sys.stderr)
        return 1
    me = "python3 live_power.py" + ("" if folder == FOLDER else " --folder " + shlex.quote(folder))
    print((MAC_HOW if system == "mac" else LINUX_HOW) % {"me": me, "restart": RESTART[system]}, file=sys.stderr)
    return 0


def unit_quote(word):
    return '"%s"' % word.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%").replace("$", "$$")


# A daemon, not an agent: macOS lets daemons reach the home network and blocks agents
# (Apple technote TN3179).
MAC_HOW = """
Keep live_power.py in a folder of its own, not in Documents, Desktop or Downloads, which
macOS closes to background programs.

To keep it running, stop any `run` that is still open in a window. Then save the lines above
and start them (this asks for the Mac's password):

  %(me)s service | sudo tee /Library/LaunchDaemons/com.aplaceforagents.live-power.plist
  sudo launchctl bootstrap system /Library/LaunchDaemons/com.aplaceforagents.live-power.plist

After changing a setting:

  %(restart)s

To stop it and remove it:

  sudo launchctl bootout system/com.aplaceforagents.live-power
  sudo rm /Library/LaunchDaemons/com.aplaceforagents.live-power.plist"""

LINUX_HOW = """
To keep it running, stop any `run` that is still open in a window. Then save the lines above
and start them:

  %(me)s service | sudo tee /etc/systemd/system/live-power.service
  sudo systemctl enable --now live-power

After changing a setting:

  %(restart)s

To stop it and remove it:

  sudo systemctl disable --now live-power
  sudo rm /etc/systemd/system/live-power.service"""


def main(argv=None):
    p = argparse.ArgumentParser(description="Live power from an EG4 18KPV inverter. Read-only.")
    p.add_argument("--folder", default=FOLDER, help="where the settings and signing key live (default %(default)s)")
    sub = p.add_subparsers(dest="command", required=True)
    for name, f, text in (("find", cmd_find, "look for the dongle or adapter on this network"),
                          ("setup", cmd_setup, "save the addresses and make a signing key, or change them later"),
                          ("check", cmd_check, "read once and print it"),
                          ("watch", cmd_watch, "keep printing, send nothing"),
                          ("run", cmd_run, "keep reading and send to the site"),
                          ("service", cmd_service, "print a file that keeps `run` going after a restart"),
                          ("key", cmd_key, "print this folder's public key, making one if needed"),
                          ("send", cmd_send, "sign and send one reading, given as JSON on standard input")):
        s = sub.add_parser(name, help=text)
        s.set_defaults(go=f)
        if name == "service":
            s.add_argument("--system", choices=("mac", "linux"), help="default: this computer's")
        if name == "setup":
            s.add_argument("--host", help="address of the dongle or adapter")
            s.add_argument("--dongle", help="dongle serial number")
            s.add_argument("--inverter", help="inverter serial number")
            s.add_argument("--adapter", choices=tuple(NEEDED), help="default: dongle")
        if name == "send":
            s.add_argument("--source", choices=("eg4-cloud", "inverter-cloud", "inverter-local"), default="eg4-cloud")
        if name in ("setup", "send"):
            new = name == "setup"       # there, an option that isn't given leaves the setting alone
            s.add_argument("--device", dest="device_id", default=None if new else DEFAULTS["device_id"],
                           help="device number on the site (default: %d)" % DEFAULTS["device_id"])
            s.add_argument("--site", default=None if new else SITE, help="default: " + SITE)
            s.add_argument("--every", dest="every_s", default=None if new else 120,
                           help="seconds between readings, 2 to 600 (default: %d)" % (DEFAULTS["every_s"] if new else 120))
    args = p.parse_args(argv)
    try:
        return args.go(args)
    except KeyboardInterrupt:
        return 0
    except OSError as e:                # a folder it may not read, a full disk
        sys.exit("That did not work: %s" % e)


if __name__ == "__main__":
    sys.exit(main())
