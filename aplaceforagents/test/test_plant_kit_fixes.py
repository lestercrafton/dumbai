import json
import os
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "plant-kit"))
sys.path.insert(0, os.path.join(HERE, "..", "verify"))
import plant_kit_fixes as F  # noqa: E402
import apfa_proofs as P  # noqa: E402
import ed25519_sign as S  # noqa: E402

NOW = P.ms("2026-12-05T12:00:00.000Z") / 1000.0
GOOD = {"solar_kw": 3.0, "load_kw": 1.0, "battery_kw": 2.0, "grid_kw": 0.0, "battery_soc": 55,
        "measured_at": "2026-12-05T11:59:00.000Z"}


def write(doc):
    fd, p = tempfile.mkstemp(suffix=".json")
    with os.fdopen(fd, "w") as f:
        json.dump(doc, f)
    return p


class FileAdapter(unittest.TestCase):
    def test_bare_reading_is_unattested(self):
        r = F.adapter_json_file_v2(write(GOOD), now=NOW)
        self.assertEqual(r["source"], "json-file")
        self.assertEqual(r["provenance"]["transport"], "file")
        self.assertFalse(r["provenance"]["attested"])

    def test_signed_by_logger_key(self):
        seed = b"\x01" * 32
        pub = S.public_key(seed).hex()
        sig = S.sign(seed, P.canon(GOOD).encode()).hex()
        r = F.adapter_json_file_v2(write({"reading": GOOD, "signature_hex": sig}), logger_pubkey_hex=pub, now=NOW)
        self.assertTrue(r["provenance"]["attested"])
        bad = dict(GOOD, solar_kw=3.1, load_kw=1.1)
        with self.assertRaises(F.ReadingRejected):
            F.adapter_json_file_v2(write({"reading": bad, "signature_hex": sig}), logger_pubkey_hex=pub, now=NOW)
        with self.assertRaises(F.ReadingRejected):
            F.adapter_json_file_v2(write(GOOD), logger_pubkey_hex=pub, now=NOW)

    def test_rejections(self):
        cases = [dict(GOOD, load_kw=5.0),                                   # balance
                 dict(GOOD, measured_at="2026-12-05T11:40:00.000Z"),         # stale
                 dict(GOOD, measured_at="2026-12-05T12:10:00.000Z"),         # future
                 dict(GOOD, battery_soc=140),
                 dict(GOOD, solar_kw="3"),
                 dict(GOOD, solar_kw=float("inf"), load_kw=float("inf")),
                 {k: v for k, v in GOOD.items() if k != "grid_kw"}]
        for c in cases:
            with self.assertRaises(F.ReadingRejected, msg=c):
                F.adapter_json_file_v2(write(c), now=NOW)

    def test_frozen_and_counter(self):
        st = {}
        for i in range(11):
            F.adapter_json_file_v2(write(dict(GOOD, measured_at=P.iso(int(NOW * 1000) - 600000 + i * 50000))), now=NOW, state=st)
        with self.assertRaises(F.ReadingRejected):
            F.adapter_json_file_v2(write(dict(GOOD, measured_at=P.iso(int(NOW * 1000) - 5000))), now=NOW, state=st)
        st = {}
        F.adapter_json_file_v2(write(dict(GOOD, pv_kwh_today=10.0, measured_at="2026-12-05T11:58:00.000Z")), now=NOW, state=st)
        with self.assertRaises(F.ReadingRejected):
            F.adapter_json_file_v2(write(dict(GOOD, pv_kwh_today=9.0)), now=NOW, state=st)


class Resolve(unittest.TestCase):
    def test_literals(self):
        self.assertEqual(F.resolve_private("192.168.1.20"), "192.168.1.20")
        self.assertEqual(F.resolve_private("fe80::1"), "fe80::1")
        for ip in ("8.8.8.8", "2606:4700::1111", "::ffff:8.8.8.8", "0.0.0.0", "203.0.113.9", "100.64.0.1"):
            with self.assertRaises(F.ReadingRejected, msg=ip):
                F.resolve_private(ip)

    def test_rebinding_name_with_any_public_address_refused(self):
        fake = lambda h, p, *a: [(2, 1, 6, "", ("10.0.0.5", p)), (2, 1, 6, "", ("203.0.113.9", p))]
        with self.assertRaises(F.ReadingRejected):
            F.resolve_private("inverter.lan", 443, fake)
        ok = lambda h, p, *a: [(2, 1, 6, "", ("10.0.0.5", p))]
        self.assertEqual(F.resolve_private("inverter.lan", 443, ok), "10.0.0.5")


class PinnedTLS(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp()
        cls.crt, cls.key = os.path.join(cls.dir, "c.pem"), os.path.join(cls.dir, "k.pem")
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", cls.key, "-out", cls.crt,
                        "-days", "2", "-subj", "/CN=inverter.lan"], check=True, capture_output=True)
        cls.received = []
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(5)
        cls.port = srv.getsockname()[1]
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cls.crt, cls.key)

        def serve():
            while True:
                try:
                    c, _ = srv.accept()
                except OSError:
                    return
                try:
                    s = ctx.wrap_socket(c, server_side=True)
                    s.settimeout(2)
                    data = b""
                    try:
                        while b"\r\n\r\n" not in data:
                            chunk = s.recv(4096)
                            if not chunk:
                                break
                            data += chunk
                    except (socket.timeout, ssl.SSLError, OSError):
                        pass
                    cls.received.append(data)
                    if data:
                        body = b'{"ok":true}'
                        s.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n" % len(body) + body)
                    s.close()
                except (ssl.SSLError, OSError):
                    c.close()

        cls.srv = srv
        threading.Thread(target=serve, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.close()

    def test_pin_then_get(self):
        pin = F.pin_certificate("127.0.0.1", self.port)
        status, body = F.pinned_https_get("127.0.0.1", "/api", pin, port=self.port, headers={"Authorization": "Basic c2VjcmV0"})
        self.assertEqual((status, body), (200, b'{"ok":true}'))
        self.assertIn(b"Authorization: Basic c2VjcmV0", self.received[-1])

    def test_wrong_pin_sends_nothing(self):
        n = len(self.received)
        with self.assertRaises(F.ReadingRejected):
            F.pinned_https_get("127.0.0.1", "/api", "ab" * 32, port=self.port, headers={"Authorization": "Basic c2VjcmV0"})
        time.sleep(0.3)
        self.assertTrue(all(b"secret" not in r and b"c2VjcmV0" not in r for r in self.received[n:]))

    def test_no_pin_refused(self):
        with self.assertRaises(F.ReadingRejected):
            F.pinned_https_get("127.0.0.1", "/api", None, port=self.port)


class Fields(unittest.TestCase):
    def test_power_fields(self):
        self.assertEqual(F.power_fields({"ac_in_kwh": 0.0833333333, "ac_charge_enabled": False}),
                         {"ac_in_kwh": 0.083333, "ac_charge_enabled": False})
        self.assertEqual(F.power_fields({"ac_in_kwh": True}), {})
        self.assertEqual(F.power_fields({"ac_in_kwh": -3.0}), {})
        with self.assertRaises(ValueError):
            F.provenance("bluetooth")


if __name__ == "__main__":
    unittest.main()
