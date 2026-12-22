#!/usr/bin/env python3
"""A pretend inverter dongle for tests and the demo. Speaks the same protocol on
TCP and refuses anything except a read, so it also proves the reader is read-only.

    python3 sim_inverter.py --port 8000 --dongle BA12345678 --inverter 1234567890
"""
import argparse
import math
import os
import socketserver
import struct
import sys
import threading
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "at-the-house"))
from live_power import PREFIX, crc16  # noqa: E402


def frame(dongle, inverter, start, values, func=4, protocol=2, tcp=0xC2, length_byte=True):
    data = struct.pack("<%dH" % len(values), *values)
    body = struct.pack("<BB10sH", 1, func, inverter.encode(), start)
    body += (bytes([len(data)]) if length_byte else b"") + data
    head = struct.pack("<HHBB10sH", protocol, 14 + len(body) + 2, 1, tcp, dongle.encode(), len(body) + 2)
    return PREFIX + head + body + struct.pack("<H", crc16(body))


def heartbeat(dongle):
    return PREFIX + struct.pack("<HHBB10sB", 2, 13, 1, 0xC1, dongle.encode(), 0)


class House:
    """Registers that add up. Set the powers directly, or call `drift`. Every number here is
    made up. None of them comes from a real house."""

    def __init__(self):
        self.r = [0] * 200
        self.looks = int(time.time() * 10)      # so a restart does not repeat old answers either
        self.r[28], self.r[36], self.r[37] = 214, 87, 22        # kWh today x 10: solar, to the grid, from it
        self.r[38], self.r[39] = 3810, 3795                     # volts inside the inverter x 10
        self.set(solar=0, load=612, battery=0, soc=71)

    def look(self):
        """The registers as somebody asking would get them. In a real house the volts and hertz
        never stand still, so here no two answers are the same either."""
        self.looks += 1
        r = list(self.r)
        for register, period in ((4, 3), (12, 7), (15, 5), (23, 4), (38, 37), (39, 41)):
            if r[register]:
                r[register] += self.looks % period - period // 2
        return r

    def set(self, solar=None, load=None, battery=None, soc=None, hz=60.0, generator=0, loss=None, joined=None):
        """Watts. battery > 0 is charging. The grid makes up the difference, and the
        inverter turns `loss` watts into heat (2% unless you say otherwise). hz=0 is an outage.
        joined=False is the few minutes after one, when the grid is back but the inverter still
        runs the house by itself."""
        r = self.r
        joined = hz > 0 if joined is None else joined
        solar = sum(r[7:10]) if solar is None else solar
        battery = r[10] - r[11] if battery is None else battery
        self.load = load = getattr(self, "load", 0) if load is None else load
        if loss is None:
            loss = round(0.02 * (solar + max(-battery, 0) if joined else load))
        if joined:
            ac = solar - battery - loss         # out of the inverter, or into it if negative
            grid = load - ac - generator
        else:                                   # by itself: the battery makes up the difference
            ac, grid, battery = 0, 0, solar + generator - load - loss
        sun, up, down = solar > 0, battery > 0, battery < 0
        if joined:
            r[0] = 0x04 * sun | (0x08 if sun else 0x20) * up | 0x10 * down or 0x11      # 0x11: the grid alone
        else:
            r[0] = 0x80 * sun | 0x08 * up | 0x40 * down
        r[4], r[5] = 521, (r[5] & 0xFF if soc is None else soc) | 99 << 8
        r[7], r[8], r[9] = solar - solar // 2, solar // 2, 0
        r[10], r[11] = max(battery, 0), max(-battery, 0)
        r[12], r[15], r[23] = (2401 if hz else 0), int(round(hz * 100)), 6000   # grid volts and Hz, backup Hz
        r[16], r[17], r[24] = max(ac, 0), max(-ac, 0), 0 if joined else load
        r[26], r[27] = max(-grid, 0), max(grid, 0)
        r[121], r[122], r[123] = (2400, 6000, generator) if generator else (0, 0, 0)    # volts x 10, Hz x 100, W
        r[170] = load if joined else 0

    def drift(self, t):
        """A believable partly cloudy afternoon with a fridge and a kettle."""
        clouds = 0.72 + 0.25 * math.sin(t / 47) + 0.06 * math.sin(t / 5)
        solar = int(4200 * max(0.05, clouds))
        load = 430 + (160 if t % 700 < 260 else 0) + (1500 if 90 < t % 400 < 150 else 0) + int(25 * math.sin(t / 3))
        self.set(solar=solar, load=load, battery=max(-3000, min(2500, solar - load)),
                 soc=71 + int(t / 600) % 20, hz=60 + 0.02 * math.sin(t / 11))


class Dongle(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, address, dongle="BA12345678", inverter="1234567890", house=None):
        super().__init__(address, Talk)
        self.dongle, self.inverter, self.house = dongle, inverter, house or House()
        self.fault = None               # a function(server, start, count, good_frame) -> bytes, or None
        self.greeting = b""             # bytes sent as soon as somebody connects
        self.reads, self.refused, self.connections = [], [], 0

    def start(self):
        threading.Thread(target=self.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        return self


class Talk(socketserver.BaseRequestHandler):
    def handle(self):
        s = self.server
        s.connections += 1
        try:
            if s.greeting:
                self.request.sendall(s.greeting)
            while True:
                q = b""
                while len(q) < 38:
                    more = self.request.recv(38 - len(q))
                    if not more:
                        return
                    q += more
                body = q[20:36]
                good = (q[:2] == PREFIX and q[7] == 0xC2 and body[1] == 4 and q[8:18] == s.dongle.encode()
                        and body[2:12] == s.inverter.encode() and crc16(body) == int.from_bytes(q[36:], "little"))
                if not good:
                    s.refused.append(q)
                    return
                start, count = struct.unpack("<HH", body[12:])
                s.reads.append((start, count))
                answer = frame(s.dongle, s.inverter, start, s.house.look()[start:start + count])
                if s.fault:
                    answer = s.fault(s, start, count, answer)
                    if answer is None:
                        return
                for piece in (answer if isinstance(answer, list) else [answer]):
                    self.request.sendall(piece)
                    if isinstance(answer, list):
                        time.sleep(0.01)
        except OSError:
            pass


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=8000)
    p.add_argument("--dongle", default="BA12345678")
    p.add_argument("--inverter", default="1234567890")
    a = p.parse_args()
    server = Dongle(("127.0.0.1", a.port), a.dongle, a.inverter).start()
    print("pretend inverter on 127.0.0.1:%d" % a.port, flush=True)
    t0 = time.time()
    while True:
        server.house.drift(time.time() - t0)
        time.sleep(1)
