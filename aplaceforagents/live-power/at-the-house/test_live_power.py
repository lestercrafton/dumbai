"""python3 -m unittest -v test_live_power"""
import contextlib
import email.utils
import hashlib
import http.server
import io
import json
import os
import re
import socket
import socketserver
import stat
import struct
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))


def text_of(*path):
    with open(os.path.join(*path), encoding="utf-8") as f:
        return f.read()


sys.path[:0] = [HERE, os.path.join(HERE, "..", "demo")]
import live_power as L  # noqa: E402
import sim_inverter as S  # noqa: E402

DG, INV = "BA12345678", "1234567890"


def once(handle):
    """A dongle that hangs up after each answer."""
    def short(self):
        recv, self.request = self.request.recv, mock.Mock(wraps=self.request)
        asked = [0]

        def limited(n):
            if asked[0] >= 38:
                return b""
            got = recv(n)
            asked[0] += len(got)
            return got
        self.request.recv = limited
        handle(self)
    return short


class Clock:
    """Stands in for the `time` module inside the reader. Waiting takes no time, it only moves
    the clock, and `end` presses Ctrl-C."""
    strftime = staticmethod(time.strftime)

    def __init__(self):
        self.now, self.wall, self.end, self.plans = 0.0, 1.8e9, None, []

    def monotonic(self):
        return self.now

    def time(self):
        return self.wall + self.now

    def sleep(self, seconds):
        self.now += seconds
        while self.plans and self.plans[0][0] <= self.now:
            self.plans.pop(0)[1]()
        if self.end is not None and self.now >= self.end:
            raise KeyboardInterrupt


class WithDongle(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        patch = mock.patch.object(L, "time", self.clock)
        patch.start()
        self.addCleanup(patch.stop)
        self.sim = S.Dongle(("127.0.0.1", 0)).start()
        self.link = L.Dongle("127.0.0.1", DG, INV, self.sim.server_address[1], timeout=0.6)
        self.meter = L.Meter(self.link)

    def tearDown(self):
        self.link.close()
        self.sim.shutdown()
        self.sim.server_close()


class Wire(WithDongle):
    def test_request_is_the_published_38_byte_read(self):
        q = L.dongle_request(DG, INV, 0, 40)
        self.assertEqual(q[:20].hex(), "a11a0100200001c2" + DG.encode().hex() + "1200")
        self.assertEqual(q[20:36].hex(), "0004" + INV.encode().hex() + "00002800")
        self.assertEqual(int.from_bytes(q[36:], "little"), L.crc16(q[20:36]))
        self.assertEqual(L.crc16(b"123456789"), 0x4B37)  # the standard CRC-16/MODBUS check value

    def test_reads_and_never_sends_anything_else(self):
        for _ in range(5):
            self.meter.read()
        self.assertEqual(self.sim.refused, [])
        self.assertEqual(set(self.sim.reads), {(122, 2), (0, 40)})
        self.assertEqual(self.sim.reads.count((122, 2)), 1)     # once a minute, not every time
        self.assertEqual(self.sim.connections, 1)               # stays connected

    def test_no_write_function_in_the_source(self):
        src = text_of(HERE, "live_power.py")
        self.assertEqual(len(re.findall(r"\.sendall\(", src)), 2)       # one per adapter
        for call in re.findall(r"sendall\((.*)\)", src):
            self.assertTrue("dongle_request(" in call or "READ_INPUT" in call, call)
        self.assertEqual(re.findall(r"READ_INPUT\s*=\s*(\d+)", src), ["4"])

    def test_answer_in_tiny_pieces(self):
        self.sim.fault = lambda s, a, n, good: [good[i:i + 7] for i in range(0, len(good), 7)]
        self.assertEqual(self.meter.read()[0]["load_kw"], 0.612)

    def test_ignores_heartbeats_and_answers_meant_for_the_cloud(self):
        other = [9] * 40
        self.sim.greeting = S.heartbeat(DG)
        self.sim.fault = lambda s, a, n, good: (
            S.heartbeat(DG) + S.frame(DG, "9999999999", a, other[:n]) + S.frame(DG, INV, a + 40, other[:n])
            + S.frame(DG, INV, a, other[:n], func=3) + good)
        self.assertEqual(self.meter.read()[0]["load_kw"], 0.612)

    def test_accepts_a_longer_answer_and_one_without_a_length_byte(self):
        self.sim.fault = lambda s, a, n, good: S.frame(DG, INV, a, s.house.r[a:a + 77])
        self.assertEqual(self.meter.read()[0]["load_kw"], 0.612)
        self.sim.fault = lambda s, a, n, good: S.frame(DG, INV, a, s.house.r[a:a + n], protocol=1, length_byte=False)
        self.assertEqual(self.meter.read()[0]["load_kw"], 0.612)

    def test_refuses_damaged_short_and_error_answers_then_recovers(self):
        def flip(s, a, n, good):
            bad = bytearray(good)
            bad[-4] ^= 1
            return bytes(bad)
        cut = lambda s, a, n, good: S.frame(DG, INV, a, [1] * (n - 1)) if n > 2 else good
        code = lambda s, a, n, good: S.frame(DG, INV, a, [2], func=0x84, length_byte=False)
        for fault, words in ((flip, "checksum"), (cut, "no answer in 0.6 seconds"), (code, "refused the question .code 2.")):
            self.sim.fault = fault
            with self.assertRaisesRegex((L.BadReading, OSError), words):
                self.meter.read()
        self.sim.fault = None
        self.assertEqual(self.meter.read()[0]["load_kw"], 0.612)

    def test_old_bytes_are_not_mistaken_for_a_new_reading(self):
        old = S.frame(DG, INV, 0, self.sim.house.r[:40])
        self.sim.fault = lambda s, start, count, good: [good, old, old]     # it repeats itself after answering
        self.meter.read()
        time.sleep(0.1)
        self.sim.fault = None
        self.sim.house.set(load=2000)
        self.assertEqual(self.meter.read()[0]["load_kw"], 2.0)
        self.assertEqual(self.sim.connections, 1)

    def test_a_dongle_that_hangs_up_after_every_answer_costs_nothing(self):
        with mock.patch.object(S.Talk, "handle", once(S.Talk.handle)):
            for watts in (300, 400, 500):
                self.sim.house.set(load=watts)
                self.assertEqual(self.meter.read()[0]["load_kw"], watts / 1000)
                time.sleep(0.05)

    def test_a_dongle_that_hangs_up_just_as_it_is_asked_costs_nothing(self):
        asked = {}

        def fault(s, start, count, good):
            asked[s.connections] = asked.get(s.connections, 0) + 1
            return good if asked[s.connections] < 3 else None
        self.sim.fault = fault
        for watts in range(300, 1300, 100):
            self.sim.house.set(load=watts)
            self.assertEqual(self.meter.read()[0]["load_kw"], watts / 1000)
        self.assertGreater(self.sim.connections, 4)

    def test_a_reading_is_as_old_as_the_question(self):
        asked = []

        def slow(s, start, count, good):
            if start == 0:
                asked.append(self.clock.time())
                self.clock.wall += 2
            return good
        self.sim.fault = slow
        self.assertEqual(self.meter.read()[1], asked[0])
        for jump in (40, -40):                                  # asleep, or the clock was set
            self.sim.fault = lambda s, start, count, good: setattr(self.clock, "wall", self.clock.wall + jump) or good
            with self.assertRaisesRegex(L.BadReading, "slept"):
                self.meter.read()

    def test_dongle_that_hangs_up(self):
        self.sim.fault = lambda *a: None
        with self.assertRaisesRegex(ConnectionError, "hung up without answering"):
            self.meter.read()
        self.sim.fault = None
        self.meter.read()

    def test_dongle_that_goes_silent(self):
        self.sim.fault = lambda *a: b""
        with self.assertRaisesRegex(socket.timeout, "no answer in 0.6 seconds"):
            self.meter.read()

    def test_our_own_question_coming_back_is_not_an_answer(self):
        self.sim.fault = lambda s, a, n, good: L.dongle_request(DG, INV, a, n) + good
        self.assertEqual(self.link.read(123, 1), [0])
        self.assertEqual(self.meter.read()[0]["load_kw"], 0.612)

    def test_a_dongle_stuck_on_one_answer_is_found_out(self):
        live, same = self.sim.house.look, self.sim.house.look()
        self.sim.house.look = lambda: same
        for _ in range(13):                                     # every 5 seconds: a minute of it is allowed
            self.meter.read()
            self.clock.sleep(4)
        with self.assertRaisesRegex(L.BadReading, "old answer"):
            for _ in range(3):
                self.meter.read()
                self.clock.sleep(4)
        self.sim.house.look = live
        self.meter.read()

    def test_an_old_answer_among_new_ones_is_asked_again(self):
        old = []

        def stale(s, start, count, good):
            if start == 0 and not old:
                old.append(good)
            return old[0] if start == 0 and len(s.reads) % 4 == 0 else good
        self.sim.fault = stale
        self.meter.read()
        for watts in range(700, 1200, 10):
            self.sim.house.set(load=watts)
            self.assertEqual(self.meter.read()[0]["load_kw"], watts / 1000)
            self.clock.sleep(5)

    def test_split_frames_survives_any_garbage(self):
        import random
        rng = random.Random(7)
        good = S.frame(DG, INV, 0, list(range(40)))
        for _ in range(400):
            noise = bytes(rng.choice((0xA1, 0x1A, 0, 255, rng.randrange(256))) for _ in range(rng.randrange(60)))
            buf, seen = bytearray(), 0
            stream = good + noise + good * 80
            i = 0
            while i < len(stream):
                n = rng.randrange(1, 900)
                buf += stream[i:i + n]
                i += n
                seen += sum(f == good for f in L.split_frames(buf))
            self.assertGreaterEqual(seen, 40)                   # noise costs a few frames, never the connection


class Numbers(WithDongle):
    # Signed readings this house has already published, in watts: solar, home, battery, grid.
    # Daytime: posts 1577 and -156. Night: window 6. Battery at 12 kW: window 8, post 1409
    # (solar there was 126 to 142 W; 130 stands in for it).
    REAL = ((2654, 414, 2187, 0), (9636, 1891, 7552, 0), (9112, 445, 8486, 0), (9030, 5870, 2981, 0),
            (8581, 5787, 2625, 0), (0, 538, -968, -410), (0, 556, -968, -390), (0, 378, -969, -566),
            (130, 236, -12055, -11141), (130, 420, -12032, -11005))

    def test_the_real_readings_come_back_unchanged(self):
        for solar, home, battery, grid in self.REAL:
            heat = solar - battery + grid - home
            self.assertGreater(heat, 0)
            self.sim.house.set(solar=solar, load=home, battery=battery, loss=heat)
            v = L.decode(self.sim.house.r[:40])
            self.assertEqual((v["solar_kw"], v["load_kw"], v["battery_kw"], v["grid_kw"]),
                             (solar / 1000, home / 1000, battery / 1000, grid / 1000))

    def test_the_inverters_own_heat_is_not_home_use(self):
        # Solar less battery plus grid says 1.0 kW here. The house was using 0.24.
        self.sim.house.set(solar=130, load=236, battery=-12055, loss=808)
        self.assertEqual(self.meter.read()[0]["load_kw"], 0.236)

    def test_signs_match_the_five_minute_readings(self):
        # Real reading 6138: battery supplying 968 W, 410 W going out, home using 538 W.
        self.sim.house.set(solar=0, load=538, battery=-968, soc=58, loss=20)
        self.sim.house.r[28] = 396
        v, _ = self.meter.read()
        self.assertEqual((v["solar_kw"], v["load_kw"], v["battery_kw"], v["grid_kw"], v["battery_soc"]),
                         (0, 0.538, -0.968, -0.41, 58))
        self.assertEqual(v["solar_kwh_today"], 39.6)

    def test_home_use_is_right_whatever_else_is_going_on(self):
        import random
        rng = random.Random(1)
        for _ in range(500):
            solar, load, battery = rng.randrange(12000), rng.randrange(15000), rng.randrange(-9000, 9000)
            gen = rng.choice((0, 0, 0, rng.randrange(1, 7000)))
            heat = rng.randrange(round(0.07 * (solar + abs(battery))) + 1)
            self.sim.house.set(solar=solar, load=load, battery=battery, generator=gen, loss=heat)
            v = L.decode(self.sim.house.r[:40], gen)
            self.assertAlmostEqual(v["load_kw"], load / 1000)
            self.assertAlmostEqual(v["solar_kw"] + v.get("generator_kw", 0) + v["grid_kw"],
                                   v["load_kw"] + v["battery_kw"] + heat / 1000)

    def test_generator_is_counted_and_followed(self):
        self.sim.house.set(solar=0, load=2000, battery=0, generator=1500)
        v, _ = self.meter.read()
        self.assertEqual((v["generator_kw"], v["load_kw"], v["grid_kw"]), (1.5, 2.0, 0.5))
        self.sim.house.set(solar=0, load=2000, battery=0, generator=1700)
        self.assertEqual(self.meter.read()[0]["generator_kw"], 1.7)
        self.sim.house.r[122] = 0                               # the 6000XP counts seconds in register 123
        self.sim.house.set(solar=0, load=2000, battery=0)
        self.sim.house.r[123] = 7200
        for _ in range(2):
            v, _ = self.meter.read()
            self.assertEqual((v.get("generator_kw"), v["load_kw"]), (None, 2.0))

    def test_a_generator_that_has_just_started_never_makes_home_use_wrong(self):
        self.sim.house.set(solar=0, load=500, battery=0)
        self.meter.read()
        for watts in (500, 3000):                               # it covers the house, or more than that
            self.sim.house.set(solar=0, load=500, battery=0, generator=watts)
            v, _ = self.meter.read()
            self.assertEqual((v["load_kw"], v["generator_kw"]), (0.5, watts / 1000))
            self.sim.house.set(solar=0, load=500, battery=0)
            self.meter.read()
        for empty in (False, True):                             # in an outage; some models leave register 24 empty
            self.sim.house.set(solar=0, load=1500, hz=0, loss=30)
            self.meter.read()
            self.sim.house.set(solar=0, load=1500, hz=0, loss=30, generator=1000)
            if empty:
                self.sim.house.r[24] = 0
            v, _ = self.meter.read()
            self.assertEqual((v["load_kw"], v["generator_kw"]), (1.53 if empty else 1.5, 1))

    def test_grid_down_is_a_reading_not_an_error(self):
        self.sim.house.set(solar=0, load=700, hz=0)
        v, _ = self.meter.read()
        self.assertEqual((v["grid_hz"], v["grid_kw"], v["load_kw"], v["battery_kw"]), (0, 0, 0.7, -0.714))
        self.assertIn("grid down", L.in_words(v))
        self.sim.house.r[24] = 0                                # models that leave this one empty
        self.assertEqual(self.meter.read()[0]["load_kw"], 0.714)

    def test_home_use_is_right_while_the_inverter_waits_to_rejoin_the_grid(self):
        for solar in (0, 540, 3000):
            for state in (None, 0x11):                          # register 0 says so, or only the backup output does
                self.sim.house.set(solar=solar, load=540, joined=False)
                if state:
                    self.sim.house.r[0] = state
                v, _ = self.meter.read()
                self.assertEqual((v["load_kw"], v["grid_kw"], v["grid_hz"] > 59), (0.54, 0, True))
        self.sim.house.set(solar=0, load=540, joined=False)
        self.sim.house.r[27] = 6                                # a few watts of noise on the grid side
        self.assertEqual(self.meter.read()[0]["load_kw"], 0.54)

    def test_one_zero_is_not_an_outage(self):
        for solar, battery in ((0, 0), (720, 0)):               # the grid is feeding the house, or just connected
            self.sim.house.set(solar=solar, load=700, battery=battery)
            wrong = list(self.sim.house.r[:40])
            wrong[15] = 0
            with self.assertRaisesRegex(L.BadReading, "outage"):
                L.decode(wrong)
        self.sim.house.set(solar=0, load=700, hz=0)
        wrong = list(self.sim.house.r[:40])
        wrong[0] = wrong[23] = 0                                # switched off: no backup output either
        with self.assertRaisesRegex(L.BadReading, "outage"):
            L.decode(wrong)
        for i in (26, 27):                                      # power moving through a grid that is down
            wrong = list(self.sim.house.r[:40])
            wrong[i] = 300
            with self.assertRaisesRegex(L.BadReading, "outage"):
                L.decode(wrong)

    def test_an_outage_is_shown_whatever_the_voltage_registers_say(self):
        for solar in (0, 540, 3000):
            for volts in (0, 230, 599, 2401, 65000):            # tenths of a volt
                self.sim.house.set(solar=solar, load=540, hz=0)
                self.sim.house.r[12] = volts
                v, _ = self.meter.read()
                self.assertEqual((v["load_kw"], v["grid_kw"], v["grid_hz"]), (0.54, 0, 0))
        self.sim.house.set(solar=0, load=540, hz=0)
        self.sim.house.r[0] = 0                                 # and with nothing in register 0, if the rest fits
        self.assertEqual(self.meter.read()[0]["grid_hz"], 0)

    def test_nonsense_is_refused(self):
        good = self.sim.house.r[:40]
        for i, value in ((4, 0), (5, 120), (15, 1234), (7, 65535), (10, 40000), (26, 9000), (16, 9000), (17, 9000), (7, 5000)):
            bad = list(good)
            bad[i] = value
            with self.assertRaises(L.BadReading, msg="register %d" % i):
                L.decode(bad)
        for bad in ([0] * 40, [65535] * 40):
            with self.assertRaises(L.BadReading):
                L.decode(bad)

    def test_a_total_that_cannot_be_true_is_left_out(self):
        good = self.sim.house.r[:40]
        everything = L.decode(good)
        for i, name in ((28, "solar_kwh_today"), (29, "solar_kwh_today"), (30, "solar_kwh_today"),
                        (36, "to_grid_kwh_today"), (37, "from_grid_kwh_today")):
            for value in (10001, 65535):                        # a model without that register gives 65535
                odd = list(good)
                odd[i] = value
                self.assertEqual(L.decode(odd), {k: v for k, v in everything.items() if k != name})

    def test_numbers_that_agree_can_still_be_far_too_high(self):
        r = list(self.sim.house.r[:40])
        for i in (7, 8, 9, 10, 11, 16, 17, 26, 27):
            r[i] = 0
        r[7] = r[16] = r[26] = 40000            # 40 kW of sun, all of it sold
        with self.assertRaisesRegex(L.BadReading, "far too high"):
            L.decode(r)


class ModbusTcp(unittest.TestCase):
    def serve(self, answer):
        listener = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(listener.close)

        def go():
            with contextlib.suppress(OSError):
                c, _ = listener.accept()
                with c:
                    while True:
                        q = c.recv(12)
                        if len(q) < 12:
                            return
                        c.sendall(answer(q))
        threading.Thread(target=go, daemon=True).start()
        link = L.ModbusTcp("127.0.0.1", listener.getsockname()[1], timeout=0.6)
        self.addCleanup(link.close)
        return link

    def test_reads_and_refuses(self):
        house = S.House()

        def good(q):
            txn, _, size, unit, func, start, count = struct.unpack(">HHHBBHH", q)
            self.assertEqual((size, func), (6, 4))
            data = struct.pack(">%dH" % count, *house.r[start:start + count])
            return struct.pack(">HHHBBB", txn, 0, 3 + len(data), unit, func, len(data)) + data
        with mock.patch.object(L, "time", Clock()):
            self.assertEqual(L.Meter(self.serve(good)).read()[0]["load_kw"], 0.612)
        error = lambda q: q[:2] + struct.pack(">HHBBB", 0, 3, 1, 0x84, 2)
        stale = lambda q: b"\xff\xff" + good(q)[2:]
        short = lambda q: struct.pack(">HHHBBB", int.from_bytes(q[:2], "big"), 0, 5, 1, 4, 2) + b"\0\0"
        for bad in (error, stale, short):
            with self.assertRaises(L.BadReading):
                self.serve(bad).read(0, 40)

    def test_an_answer_that_only_drips_in_is_given_up(self):
        listener = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(listener.close)

        def go():
            with contextlib.suppress(OSError):
                c, _ = listener.accept()
                with c:
                    c.sendall(c.recv(12)[:4] + b"\0\x53")       # an answer of 83 bytes ...
                    for _ in range(40):                         # ... one at a time
                        time.sleep(0.1)
                        c.sendall(b"\0")
        threading.Thread(target=go, daemon=True).start()
        link = L.ModbusTcp("127.0.0.1", listener.getsockname()[1], timeout=0.5)
        self.addCleanup(link.close)
        started = time.monotonic()
        with self.assertRaisesRegex(socket.timeout, "no answer in 0.5 seconds"):
            link.read(0, 40)
        self.assertLess(time.monotonic() - started, 1.5)


class Signing(unittest.TestCase):
    # RFC 8032 section 7.1, tests 1 to 3 and SHA(abc)
    VECTORS = (
        ("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
         "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "",
         "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"),
        ("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
         "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", "72",
         "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"),
        ("c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
         "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025", "af82",
         "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a"),
        ("833fe62409237b9d62ec77587520911e9a759cec1d19755b7da901b96dca3d42",
         "ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf",
         hashlib.sha512(b"abc").hexdigest(),
         "dc2a4459e7369633a52b1bf277839a00201009a3efbf3ecb69bea2186c26b58909351fc9ac90b3ecfdfbc7c66431e0303dca179c138ac17ad9bef1177331a704"),
    )

    def test_rfc_8032(self):
        for seed, public, message, signature in self.VECTORS:
            s = L.Signer(bytes.fromhex(seed))
            self.assertEqual(s.public.hex(), public)
            self.assertEqual(s.sign(bytes.fromhex(message)).hex(), signature)


class Commands(WithDongle):
    """The real commands, with a stand-in for the site and for the clock."""

    def setUp(self):
        super().setUp()
        self.folder = os.path.join(tempfile.mkdtemp(), "live")
        self.got, self.status, self.text, self.ahead, self.hang_up = [], 201, "{}", 0, False
        test = self

        class Site(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            disable_nagle_algorithm = True

            def do_POST(self):
                doc = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                test.got.append(types.SimpleNamespace(
                    path=self.path, headers=dict(self.headers), doc=doc, reading=json.loads(doc["payload"]),
                    at=test.clock.now, caller=self.client_address))
                self.send_response(test.status(len(test.got)) if callable(test.status) else test.status)
                self.send_header("Content-Length", str(len(test.text)))
                self.end_headers()
                self.wfile.write(test.text.encode())
                self.close_connection = test.hang_up            # without telling the reader first

            def date_time_string(self, timestamp=None):
                return email.utils.formatdate(test.clock.time() - test.ahead, usegmt=True)

            def log_message(self, *a):
                pass
        self.site = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Site)
        self.site.block_on_close = False
        threading.Thread(target=self.site.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        self.addCleanup(self.site.server_close)
        self.addCleanup(self.site.shutdown)
        self.address = "http://127.0.0.1:%d" % self.site.server_address[1]
        self.first = self.do("setup", "--host", "127.0.0.1", "--dongle", DG, "--inverter", INV, "--site", self.address + "/")
        self.path = os.path.join(self.folder, "config.json")
        self.key = os.path.join(self.folder, "signing.key")
        self.change(port=self.sim.server_address[1])

    def config(self):
        return json.loads(text_of(self.path))

    def change(self, **settings):
        """Edit config.json by hand."""
        c = dict(self.config(), **settings)
        with open(self.path, "w") as f:
            json.dump(c, f)

    def do(self, *words):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.code = L.main(["--folder", self.folder, *words])
        return out.getvalue()

    def stops(self, *words):
        """The one sentence it stops with. Never a traceback, never a serial number."""
        with self.assertRaises(SystemExit) as stop:
            self.do(*words)
        said = str(stop.exception.code)
        for secret in (DG, INV, DG[:-1], INV[:-1]):
            self.assertNotIn(secret, said)
        return said

    def run_for(self, seconds, *plans):
        """`run` until Ctrl-C that many seconds from now. Returns what it printed, without the times."""
        self.clock.plans = [(self.clock.now + t, f) for t, f in plans]
        self.clock.end = self.clock.now + seconds
        try:
            lines = self.do("run").splitlines()
        finally:
            self.clock.end = None
        for line in lines:
            self.assertRegex(line, r"^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d  \S")
        self.assertIn("Sending to %s/v1/hub/live/2 every " % self.address, lines[0])
        return [line[21:] for line in lines[1:]]

    def came_after(self, *seconds):
        """Whether the readings came this many seconds apart, give or take the half second that
        a look at the generator takes."""
        gaps = [b.at - a.at for a, b in zip(self.got, self.got[1:])]
        self.assertEqual([gap for gap, s in zip(gaps, seconds) if abs(gap - s) > 0.6], [], gaps)
        self.assertGreaterEqual(len(gaps), len(seconds))

    # --- setup

    def test_settings_and_key_are_private(self):
        for path in (self.path, self.key):
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(self.folder).st_mode), 0o700)
        self.assertIn(L.load_signer(self.folder).public.hex(), self.first)

    def test_setup_changes_one_thing_and_keeps_the_rest(self):
        key, before = text_of(self.key), self.config()
        said = self.do("setup", "--every", "10")
        self.assertEqual(self.config(), dict(before, every_s=10))
        self.assertIn("Changed: seconds between readings to 10.\nIf the reader is running, restart it", said)
        self.assertNotIn("public key", said)
        self.assertIn("Changed: address to 192.168.1.51.", self.do("setup", "--host", "192.168.1.51"))
        self.assertEqual(self.config(), dict(before, every_s=10, host="192.168.1.51"))
        self.assertIn("Changed: dongle serial number.", self.do("setup", "--dongle", "ke12345678"))
        self.assertEqual(self.config()["dongle"], "KE12345678")
        self.assertIn("Nothing changed.", self.do("setup", "--every", "10"))
        self.assertIn("public key for device 3", self.do("setup", "--device", "3"))
        self.assertEqual(text_of(self.key), key)
        self.assertEqual(stat.S_IMODE(os.stat(self.path).st_mode), 0o600)
        self.assertEqual(sorted(os.listdir(self.folder)), ["config.json", "signing.key"])

    def test_setup_offers_the_present_answers(self):
        with mock.patch("builtins.input", side_effect=["", "KE1234", "KE12345678", ""]) as asked:
            said = self.do("setup")
        self.assertIn("The dongle's serial number has 10 letters and digits.", said)
        self.assertIn("[127.0.0.1]", asked.call_args_list[0][0][0])
        self.assertEqual((self.config()["host"], self.config()["dongle"], self.config()["inverter"]), ("127.0.0.1", "KE12345678", INV))

    def test_the_first_setup_asks_for_what_it_was_not_given(self):
        self.folder += "2"
        with mock.patch("builtins.input", side_effect=["", "http://192.168.1.50", "192.168.1..50", "192.168.1.50", INV]) as asked:
            said = self.do("setup", "--dongle", DG)
        self.assertEqual(said.count("The address should look like 192.168.1.50."), 3)
        self.assertEqual(asked.call_count, 5)
        self.assertEqual(json.loads(text_of(self.folder, "config.json")),
                         {"adapter": "dongle", "site": "https://aplaceforagents.com", "device_id": 2, "every_s": 5,
                          "host": "192.168.1.50", "dongle": DG, "inverter": INV})
        self.folder += "3"
        with mock.patch("builtins.input", side_effect=EOFError):
            self.assertIn("Give it as an option instead: setup --dongle", self.stops("setup", "--host", "192.168.1.50"))
        self.assertFalse(os.path.exists(self.folder))

    def test_another_kind_of_adapter_has_its_own_address(self):
        with mock.patch("builtins.input", side_effect=["192.168.1.60"]):
            self.do("setup", "--adapter", "modbus-tcp")
        c = self.config()
        self.assertEqual((c["host"], "port" in c, "dongle" in c), ("192.168.1.60", False, False))
        self.assertIsInstance(L.open_link(L.load_config(self.folder)), L.ModbusTcp)

    def test_a_wrong_option_is_one_plain_sentence(self):
        before = text_of(self.path)
        for words, sentence in ((("--every", "1"), "2 to 600"), (("--every", "601"), "2 to 600"), (("--every", "nan"), "2 to 600"),
                                (("--every", "often"), "2 to 600"), (("--device", "two"), "whole number"), (("--device", "2.5"), "whole number"),
                                (("--host", "192.168.1..50"), "192.168.1.50"), (("--site", "http://aplaceforagents.com"), "https://"),
                                (("--dongle", DG[:-1]), "10 letters and digits"), (("--inverter", INV + "9"), "10 letters and digits")):
            self.assertRegex(self.stops("setup", *words), "^The [^\n]*%s[^\n]*$" % re.escape(sentence))
        self.assertEqual(text_of(self.path), before)

    def test_a_mistake_in_the_settings_file_is_one_plain_sentence(self):
        good = text_of(self.path)
        with open(self.path, "w") as f:
            f.write(json.dumps(json.loads(good), indent=2).replace(",\n", "\n", 1))     # a forgotten comma
        for command in ("run", "check", "watch", "service", "setup"):
            self.assertRegex(self.stops(command), r"config\.json has a mistake at line 3, column 3\. Fix it")
        with open(self.path, "w") as f:
            f.write(good)
        for name, value in (("dongle", DG[:-1]), ("every_s", 900), ("host", None), ("port", "x"), ("adapter", "usb")):
            self.change(**{name: value})
            for command in ("run", "check"):
                self.assertRegex(self.stops(command), r"config\.json has a mistake\. The [^\n]*\. Run setup again to change it\.$")
            with open(self.path, "w") as f:
                f.write(good)
        self.change(every_s=900)
        self.do("setup", "--every", "10")                       # and setup can put it right
        self.assertEqual(self.config()["every_s"], 10)

    def test_only_setup_and_key_make_a_key(self):
        os.remove(self.key)
        for command in ("run", "service"):
            self.assertIn("There is no signing key in %s. To make one: python3 live_power.py key" % self.folder, self.stops(command))
        self.do("check")
        self.assertFalse(os.path.exists(self.key))
        self.assertIn("public key for device 2", self.do("setup", "--every", "5"))      # a new key is always shown
        made = self.do("key").strip()
        self.assertEqual(made, L.load_signer(self.folder).public.hex())
        for damaged in ("", "ab" * 31, "not a key"):
            with open(self.key, "w") as f:
                f.write(damaged)
            for command in ("run", "key", "setup"):
                with mock.patch("builtins.input", side_effect=["", "", ""]):
                    self.assertIn("signing.key is damaged. Delete it", self.stops(command))
            self.assertEqual(text_of(self.key), damaged)        # never replaced behind anyone's back

    def test_trouble_with_the_folder_is_one_line(self):
        self.folder = self.path                                 # a file, not a folder
        self.assertIn("That did not work: ", self.stops("run"))

    # --- check, watch, find, service

    def test_check_says_it_in_plain_words(self):
        self.sim.house.set(solar=1200, load=700, battery=300, loss=30)
        text = self.do("check")
        self.assertEqual(self.code, 0)
        self.assertIn("solar 1.20 kW, home 0.70 kW, battery 71% and charging at 0.30 kW, 0.17 kW going out to the grid.", text)
        self.assertIn("own load register says 0.70 kW", text)
        self.assertEqual(self.got, [])                          # check never sends
        self.sim.house.r[170] = 65536 - 25
        self.assertIn("own load register says -0.03 kW", self.do("check"))
        self.sim.house.r[16] = 9000                             # a model that means something else by it
        text = self.do("check")
        self.assertEqual(self.code, 1)
        self.assertIn("would not be sent", text)
        self.assertIn(" 9000 ", text)                           # the raw values, to work out why
        self.assertNotIn(INV, text)
        self.sim.fault = lambda *a: None
        text = self.do("check")
        self.assertEqual(self.code, 1)
        self.assertIn("No reading: it hung up without answering.\nCheck the dongle's address and both serial numbers.", text)
        self.assertIn("one program at a time", text)

    def test_what_the_grid_is_doing_in_words(self):
        for watts, words in ((-170, "0.17 kW going out to the grid"), (900, "0.90 kW coming from the grid"), (10, "nothing to or from the grid")):
            self.sim.house.set(solar=2000, load=1000, battery=1000 + watts, loss=0)
            self.assertIn(words, L.in_words(L.decode(self.sim.house.r[:40])))

    def test_a_wired_adapter_gets_its_own_advice(self):
        free = socket.create_server(("127.0.0.1", 0))
        port = free.getsockname()[1]
        free.close()
        self.do("setup", "--adapter", "modbus-tcp", "--host", "127.0.0.1")
        self.change(port=port)
        text = self.do("check")
        self.assertIn("No reading: can't reach 127.0.0.1 port %d (Connection refused).\nCheck the adapter's address" % port, text)
        self.assertIn("19200 baud", text)
        self.assertNotIn("serial number", text)

    def test_watch_prints_and_sends_nothing(self):
        self.clock.end = 11
        lines = self.do("watch").splitlines()
        self.assertEqual((len(lines), self.got), (3, []))
        self.assertIn("  solar 0.00 kW, home 0.61 kW, battery 71% and resting, 0.61 kW coming from the grid", lines[0])
        self.clock.end = self.clock.now + 60
        with mock.patch.object(L, "print", side_effect=BrokenPipeError, create=True), self.assertRaises(SystemExit):
            self.do("watch")                                    # `watch | head` ends with head

    def test_find_looks_for_both_kinds(self):
        there = {("192.168.1.50", 8000), ("192.168.1.60", 502)}
        with mock.patch.object(L, "my_network", lambda: ["192.168.1.%d" % i for i in range(1, 255)]):
            with mock.patch.object(L, "answers", lambda place: place in there):
                text = self.do("find")
            self.assertEqual(self.code, 0)
            self.assertIn("192.168.1.50: something answers on port 8000, which is what the Wi-Fi dongle uses", text)
            self.assertIn("192.168.1.60: something answers on port 502, which is what a wired adapter uses", text)
            with mock.patch.object(L, "answers", lambda place: False):
                self.assertIn("Nothing answered.", self.do("find"))
            self.assertEqual(self.code, 1)
        self.assertTrue(L.answers(self.sim.server_address))
        with mock.patch.object(L.socket.socket, "connect", side_effect=OSError(101, "Network is unreachable")):
            self.assertEqual(self.stops("find"), "This computer is not on a network.")

    def test_service_files_are_valid_and_change_nothing(self):
        import plistlib
        folder = os.path.join(self.folder, 'a "b" 100% $HOME')
        os.mkdir(folder)
        for path in (self.path, self.key):
            os.rename(path, os.path.join(folder, os.path.basename(path)))
        self.folder = folder
        with contextlib.redirect_stderr(io.StringIO()) as how:
            mac = plistlib.loads(self.do("service", "--system", "mac").encode())
            linux = self.do("service", "--system", "linux")
        self.assertEqual(mac["ProgramArguments"][2:], ["--folder", self.folder, "run"])
        self.assertTrue(mac["KeepAlive"] and mac["RunAtLoad"])
        self.assertIn('a \\"b\\" 100%% $$HOME" "run"\n', linux)
        for words in ("LaunchDaemons", "live_power.py --folder '%s' service | sudo tee" % folder,
                      "sudo launchctl kickstart -k system/com.aplaceforagents.live-power", "sudo systemctl restart live-power"):
            self.assertIn(words, how.getvalue())
        self.assertEqual(sorted(os.listdir(folder)), ["config.json", "signing.key"])
        with contextlib.redirect_stderr(io.StringIO()) as how, mock.patch.object(L, "SYSTEM", None):
            self.assertEqual(self.do("service"), "")            # nothing that could be saved by mistake
        self.assertEqual(self.code, 1)
        self.assertIn("On Windows, use Task Scheduler", how.getvalue())
        self.folder += "2"
        self.assertEqual(self.stops("service"), "Nothing is set up yet. Run: python3 live_power.py setup")

    # --- run

    def test_sends_exactly_what_it_signed_and_no_serial_numbers(self):
        self.run_for(11)
        self.assertEqual(len(self.got), 3)
        post = self.got[0]
        self.assertEqual(post.path, "/v1/hub/live/2")
        self.assertEqual(set(post.doc), {"payload", "signature_hex"})
        self.assertEqual((post.reading["type"], post.reading["device_id"], post.reading["load_kw"], post.reading["every_s"]),
                         ("live-power-1", 2, 0.612, 5))
        wire = str(self.got)
        for secret in (DG, INV, text_of(self.key).strip(), "Python"):
            self.assertNotIn(secret, wire)
        self.assertEqual(post.doc["signature_hex"], L.load_signer(self.folder).sign(post.doc["payload"].encode()).hex())

    def test_a_reading_every_5_seconds_over_one_connection(self):
        said = self.run_for(120)
        self.assertEqual(said, ["The site accepted the first reading.", "Readings reach the site about every 5 seconds."])
        self.came_after(*[5] * 23)
        self.assertEqual(len({post.caller for post in self.got}), 1)
        self.assertEqual(self.sim.connections, 1)

    def test_a_connection_the_site_has_closed_costs_nothing(self):
        self.hang_up = True
        with mock.patch.object(self.clock, "sleep", lambda s, sleep=self.clock.sleep: time.sleep(0.02) or sleep(s)):
            self.assertEqual(self.run_for(31), ["The site accepted the first reading."])
        self.came_after(*[5] * 6)
        self.assertEqual(len({post.caller for post in self.got}), 7)

    def test_a_slow_dongle_rests_as_long_as_it_worked(self):
        asked = []

        def slow(s, start, count, good):
            asked.append((self.clock.now, start))
            self.clock.now += 4 if start == 0 else 0
            return good
        self.sim.fault = slow
        self.run_for(60)
        blocks = [at for at, start in asked if start == 0]
        self.assertTrue(all(b - a - 4 >= 4 for a, b in zip(blocks, blocks[1:])), blocks)
        self.assertEqual({post.reading["every_s"] for post in self.got[1:]}, {8})      # and it says so to the site
        self.came_after(9, *[8] * 5)

    def test_trouble_is_told_once_and_nothing_is_made_up(self):
        def broken():
            self.sim.fault = lambda *a: None

        def fixed():
            self.sim.fault = None
        said = self.run_for(260, (12, broken), (100, fixed))
        self.assertEqual(said, ["The site accepted the first reading.", "Trouble with the inverter: it hung up without answering",
                                "Working again.", "Readings reach the site about every 5 seconds."])
        self.assertEqual([post for post in self.got if 12 < post.at < 100], [])
        self.came_after(5, 5)

    def test_waits_longer_after_each_failure_but_never_less_than_asked(self):
        self.status = 500
        self.text = '{"error": "x", "message": "The\\nstore\\u001b[31m is busy."}'
        self.assertEqual(self.run_for(300), ["Trouble with the site: The store [31m is busy."])
        self.came_after(5, 10, 20, 40, 60, 60)
        self.got.clear()
        self.do("setup", "--every", "300")
        self.text = "<html>a page nobody wants in a log</html>"
        self.assertEqual(self.run_for(1000), ["Trouble with the site: it answered 500"])
        self.came_after(300, 300, 300)
        self.got.clear()
        self.status = 403
        self.run_for(2000)
        self.came_after(300, 600, 600)

    def test_a_no_from_the_site_is_asked_again_until_it_is_a_yes(self):
        self.text = '{"error": "bad_signature", "message": "This reading is not signed by a key registered for this device."}'
        self.status = lambda n: 403 if n <= 8 or n == 12 else 201       # the key gets registered later
        said = self.run_for(3000)
        no = ("The site said no: This reading is not signed by a key registered for this device. This computer's public key is what "
              "`python3 live_power.py key` prints. Still asking, every 30 seconds at first and every 10 minutes later.")
        self.assertEqual(said[:5], [no, "The site accepted the first reading.", "Working again.", no, "Working again."])
        self.came_after(30, 60, 120, 240, 480, 600, 600, 600, 5, 5, 5, 30, 5)
        self.got.clear()
        self.status, self.text = 404, "not json"
        self.assertEqual(self.run_for(10)[0].split(" Still")[0], "The site said no: it answered 404.")

    def test_no_answer_from_the_site_can_stop_the_reader(self):
        ok = b"HTTP/1.1 201 Created\r\nContent-Length: 2\r\n\r\n{}"
        odd = {
            "not http": (b"\x15\x03\x01 garbage\r\n\r\n", "its answer made no sense (BadStatusLine)"),
            "a login page": (b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello", "it answered 200"),
            "an error cut short": (b"HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: chunked\r\n\r\nff\r\n<html>", "it answered 502"),
            "a very long header": (b"HTTP/1.1 201 Created\r\nX: " + b"a" * 70000 + b"\r\n\r\n", "its answer made no sense (LineTooLong)"),
            "nothing": (b"", "can't reach it (Remote end closed connection without response)"),
            "a redirect": (b"HTTP/1.1 302 Found\r\nLocation: /elsewhere\r\nContent-Length: 0\r\n\r\n", "it answered 302"),
        }
        replies, verbs = [], []

        class Odd(socketserver.BaseRequestHandler):
            def handle(self):
                verbs.append(self.request.recv(65536).split(b" ")[0])
                self.request.sendall(replies.pop(0) if replies else ok)
        with socketserver.TCPServer(("127.0.0.1", 0), Odd) as server:
            threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
            self.address = "http://127.0.0.1:%d" % server.server_address[1]
            self.do("setup", "--site", self.address)
            for name, (reply, words) in odd.items():
                replies[:], verbs[:] = [reply], []
                self.assertEqual(self.run_for(9), ["Trouble with the site: " + words, "The site accepted the first reading.", "Working again."], name)
                self.assertEqual(verbs, [b"POST"] * 2, name)    # a redirect is never followed
            server.shutdown()

    def test_a_site_that_only_drips_is_given_up(self):
        class Drip(socketserver.BaseRequestHandler):
            def handle(self):
                with contextlib.suppress(OSError):
                    self.request.recv(65536)
                    for _ in range(100):
                        self.request.sendall(b"H")
                        time.sleep(0.05)
        limit = L.at_most
        with socketserver.TCPServer(("127.0.0.1", 0), Drip) as server, mock.patch.object(L, "at_most", lambda s: limit(s / 50)):
            threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
            self.address = "http://127.0.0.1:%d" % server.server_address[1]
            self.do("setup", "--site", self.address)
            started = time.monotonic()
            self.assertEqual(self.run_for(2), ["Trouble with the site: can't reach it (no full answer in 0.4 seconds)"])
            self.assertLess(time.monotonic() - started, 2)
            server.shutdown()

    def test_a_pause_file_is_noticed_while_running(self):
        pause = os.path.join(self.folder, "pause")
        said = self.run_for(100, (22, lambda: open(pause, "w").close()), (50, lambda: os.remove(pause)))
        self.assertEqual(said[:3], ["The site accepted the first reading.", "Paused, because %s exists. The inverter is left alone "
                                    "until that file is gone." % pause, "Working again."])
        self.assertEqual([post.at for post in self.got if 20 < post.at < 50], [])
        self.assertTrue([post for post in self.got if 50 <= post.at <= 55.5])
        self.assertEqual(self.sim.connections, 2)               # it hung up, so the EG4 app or another program can have it

    def test_a_second_copy_stops(self):
        with L.only_one(self.folder):
            for command in ("run", "watch"):
                self.assertEqual(self.stops(command), "Another copy is already running with these settings, so this one stopped.")
        self.assertEqual(self.sim.reads, [])
        self.run_for(1)                                         # the first one has ended
        with mock.patch.dict(sys.modules, fcntl=None), L.only_one(self.folder):
            self.run_for(1)                                     # Windows has no such lock

    def test_a_wrong_clock_is_told_once(self):
        for ahead, words in ((8, "about 8 seconds fast"), (-20, "about 20 seconds slow")):
            self.ahead = ahead
            said = [line for line in self.run_for(60) if "clock" in line]
            self.assertEqual((len(said), words in said[0]), (1, True), said)
        self.status, self.ahead = 422, -300                     # and when it is why the site turns readings away
        self.assertIn("clock is about 300 seconds slow", " ".join(self.run_for(10)))
        self.status = 201
        for self.ahead in (-4, 0, 4):
            self.assertNotIn("clock", " ".join(self.run_for(60)))
        self.assertEqual([L.clock_ahead(date, 0, 1) for date in (None, "", "yesterday")], [0, 0, 0])

    def test_a_full_disk_does_not_stop_it(self):
        full = mock.Mock(write=mock.Mock(side_effect=OSError(28, "No space left on device")))
        full.fileno.side_effect = OSError
        self.clock.end = 11
        with contextlib.redirect_stdout(full):
            self.assertEqual(L.main(["--folder", self.folder, "run"]), 0)
        self.assertTrue(full.write.called)
        self.assertEqual(len(self.got), 3)

    def test_a_log_file_starts_over_before_it_gets_big(self):
        log = os.path.join(self.folder, "log.txt")
        for mode in ("a", "w"):                                 # how launchd opens it, and how `>` does
            with open(log, mode) as f, contextlib.redirect_stdout(f):
                f.write("x" * 1000001)
                f.flush()
                L.say("one")
                L.say("two")
            self.assertRegex(text_of(log), r"^[-:\d ]{19}  one\n[-:\d ]{19}  two\n$")

    def test_the_reader_outlives_its_own_mistakes(self):
        with mock.patch.object(L, "decode", side_effect=[ZeroDivisionError("oops"), mock.DEFAULT, mock.DEFAULT],
                               return_value={"load_kw": 1}):
            said = self.run_for(9)
        self.assertEqual(said[0], "Trouble with the inverter: ZeroDivisionError('oops')")
        self.assertEqual(said[-1], "Working again.")

    def test_something_newer_on_the_site_is_not_trouble(self):
        self.status = 409
        self.assertEqual(self.run_for(11), ["The site accepted the first reading."])

    def test_numbers_from_somewhere_else_can_be_sent_too(self):
        reading = {"measured_at": "2026-12-22T12:00:41-06:00", "solar_kw": 2.654, "load_kw": 0.414, "battery_kw": 2.187, "grid_kw": 0, "battery_soc": 33}

        def send(v, *more):
            with mock.patch("sys.stdin", io.StringIO(v if isinstance(v, str) else json.dumps(v))), contextlib.redirect_stderr(io.StringIO()) as err:
                self.do("send", "--site", self.address, *more)
            return self.code, err.getvalue()
        self.assertEqual(send(reading), (0, ""))
        post = self.got[-1]
        self.assertEqual(post.path, "/v1/hub/live/2")
        self.assertEqual(post.reading, dict(reading, measured_at="2026-12-22T18:00:41.000Z", type="live-power-1", device_id=2, every_s=120,
                                            source="eg4-cloud", operator="site owner", independent_agent=False))
        key = bytes.fromhex(self.do("key").strip())
        self.assertEqual(key, L.load_signer(self.folder).public)
        self.assertEqual(L.load_signer(self.folder).sign(post.doc["payload"].encode()).hex(), post.doc["signature_hex"])
        self.assertEqual(send(dict(reading, measured_at="2026-12-22T18:00:41Z"))[0], 0)
        self.assertEqual(self.got[-1].reading["measured_at"], "2026-12-22T18:00:41.000Z")
        n = len(self.got)
        self.assertIn("time zone", send(dict(reading, measured_at="2026-12-22 12:00:41"))[1])       # local time by itself is refused
        self.assertEqual(send(reading, "--every", "900")[0], 2)
        for junk in ("", "[]", "{}", '{"measured_at": 5}', '{"measured_at": "noon"}'):
            self.assertEqual(send(junk)[0], 2, junk)
        self.assertEqual(len(self.got), n)
        self.status = 409                   # the same record again
        self.assertEqual(send(reading), (0, ""))
        for self.status in (403, 422, 500):
            code, said = send(reading)
            self.assertEqual((code, str(self.status) in said), (1, True))


if __name__ == "__main__":
    unittest.main()
