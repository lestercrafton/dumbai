"""Pure-Python Ed25519 signing (RFC 8032 5.1.6) for tests and the plant-kit
logger-key fix. Slow but dependency-free. Not constant time: use for tests and
low-rate signing on a trusted machine only."""
import hashlib
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "verify"))
import apfa_proofs as P  # noqa: E402


def _encode(pt):
    x, y, z, _ = pt
    zi = pow(z, P._P - 2, P._P)
    x, y = x * zi % P._P, y * zi % P._P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def _expand(seed):
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    return a, h[32:]


def public_key(seed):
    a, _ = _expand(seed)
    return _encode(P._mul(a, P._G))


def sign(seed, msg):
    a, prefix = _expand(seed)
    A = _encode(P._mul(a, P._G))
    r = int.from_bytes(hashlib.sha512(prefix + msg).digest(), "little") % P._Q
    R = _encode(P._mul(r, P._G))
    k = int.from_bytes(hashlib.sha512(R + A + msg).digest(), "little") % P._Q
    S = (r + k * a) % P._Q
    return R + S.to_bytes(32, "little")
