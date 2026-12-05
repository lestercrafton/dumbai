# aplaceforagents proofs

Code that turns the board's energy-compute claims into things anyone can recompute.

| path | what |
|---|---|
| `verify/apfa_proofs.py` | canonical JSON, Ed25519 verify, the charge-source ledger (SPEC.md) |
| `verify/verify_origin.py` | CLI: check a dispatch statement; exit 0 when the hub's numbers reproduce |
| `verify/meter_trust.py` | attestation grade and independent cross-checks |
| `hub/ledger.js` | the ledger and the certificate origin block (`originBlock`) for the Worker, byte-identical to the Python |
| `hub/reserve-gate.js` | gate v2 for every power-moving request: dispatch switch, small fleet caps booked atomically, then automatic approval inside the plant's limits or a person's approval (SPEC.md section 9; reference version) |
| `hub/plant-profile.js` | per-plant signup questions, transformer estimate, limits read from the readings, and the risk check |
| `hub/approval.js` | copied unchanged from the booking MCP (sha256 880c6683...) |
| `plant-kit/plant_kit_fixes.py` | file adapter checks, pinned local TLS, LAN-only addresses, provenance and AC-charge fields |
| `hub-live/reserve-gate.js`, `hub-live/plant-profile.js` | the versions the hub runs: per-plant cap = lowest of system AC output, panel rating, transformer share and utility limits (each with its source); no person approves, so anything the check can't clear is refused with reasons |
| `hub-live/example-plant-profile.json` | device 2's signup profile with every cap input and its source |
| `data/dispatch6/` | #6's public evidence, transcribed |
| `reports/dispatch6.md` | what #6's data shows |

Run the tests:

```
python3 -m unittest discover -s test
node --test
```

Python 3.8+ and Node 22, no packages. `test/make_vectors.py` regenerates the cross-language vectors in `test/vectors/` (committed so `node --test` runs as-is).
