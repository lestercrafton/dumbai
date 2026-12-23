# Charge-source ledger, apfa-charge-source-ledger-2

What it answers: of the energy a battery delivered in a dispatch window, how much is shown by meter readings to have come from solar, how much could have come from the grid, and how much nobody can say.

Two implementations must agree byte for byte: `verify/apfa_proofs.py` (reference, standard library) and `hub/ledger.js` (Worker, WebCrypto). `test/vectors/` pins them together.

## 1. Inputs

Intervals in time order, one per inverter reading, power held constant over the reading:

| field | meaning |
|---|---|
| `t0`, `t1` | reading window (plant kit: `window_start`, `measured_at`) |
| `pv_kw` | PV power, >= 0 (the `power_kw` payload's `value`) |
| `battery_kw` | + charging, - discharging |
| `grid_kw` | + importing, - exporting (inverter CT) |
| `load_kw` | house load (the paired `load_kw` payload) |
| `soc` | state of charge at `t1`, whole points on EG4 |
| `ac_in_kwh` | optional: metered AC energy into the battery this reading (rectifier / AC-charge counter delta) |
| `ac_charge_enabled` | optional: the inverter's AC-charge setting as read |

Profile: `usable_kwh`, `reserve_pct`, optional `ac_coupled_generation` (false only if the owner declares there is no AC-coupled PV or generator). Window: `start`, `end`.

Every energy is `r6(kW x hours)` with `r6(x) = floor(x*1e6 + 0.5)/1e6`, and running sums are `r6`'d at each step. Intervals are split at the window edges.

## 2. Per charge interval

With C charge, D discharge, I import, X export, P PV, L load (kWh):

- grid into battery, at most: `upper = min(C, I, ac_in_kwh if present)`
- grid into battery, at least: `lower = max(0, C - P)`; with a counter and `ac_coupled_generation = false`, `lower = max(lower, min(C, ac_in_kwh))`
- solar counted: `min(C - upper, P)`, never more than the PV reading
- the rest of `C - upper` (no PV reading, or PV smaller than the non-grid part) is **unknown**; PV below `C - upper` is also counted as a `meter_conflict`
- the interval is **determined** when `upper - lower <= 2e-6`

Each charge becomes a lot `{kwh, solar_min, grid_max, unknown, exact}`.

## 3. Stock and draw order

- The ledger starts at the first reading that has a SoC. Earlier rows are left out and counted.
- Opening stock above the reserve floor is one **unknown** lot. The first reading's own battery energy, over the whole reading, is backed out, because SoC is reported at the end of a reading.
- A hole longer than 300 s is a gap. A gap whose SoC rises adds an **unknown** lot of that rise, after backing out the next reading's own energy.
- At the end of every reading, the stock (lots plus floor) is compared with SoC.
  - If SoC is more than 1.5 points above the stock, the excess is an **unknown** lot. That is a charge the battery meter didn't see.
  - If SoC is more than 1.5 points below, the difference is drawn as loss.
- A negative AC-counter delta is treated as missing and counted as a meter conflict.
- A reading missing PV or load counts as a balance failure.
- Discharge draws lots first in, first out. Anything drawn below the floor is **unknown**.
- In the window, each discharged kWh carries its lot's solar, grid and unknown parts. These always sum to the discharge.

## 4. Origin level of the window

- `measured`: every window kWh comes from determined lots, none is unknown, there is no gap and no unexplained SoC rise before the window ends, and at most 2% of intervals fail the energy balance `PV + import + discharge = load + charge + export`. The tolerance is the larger of 0.15 kW x h and 8% of inflow.
- `bounded`: no unknown energy, but some came from intervals where import, charge and PV overlapped. Those carry a grid share between `lower` and `upper`.
- `inferred`: some unknown energy, or the readings don't balance.
- `none`: no discharge.

`origin_reasons` says why, in words. `window_solar_kwh_shown` and `window_solar_share_min` are non-zero only for measured or bounded windows. `window_attribution.solar_min_kwh` is the FIFO split under the readings as given, and is not a guarantee when the level is inferred.

## 5. Digests

- `readings_digest = sha256(canon([[id, payload_sha256, load_payload_sha256], ...]))`
- `ledger_digest = sha256(canon(ledger without ledger_digest))`
- `canon` sorts keys by code point, drops nulls, uses no spaces, and formats numbers like JavaScript's `JSON.stringify` (so 1e-6 is `0.000001`; Python's `json.dumps` writes `1e-06`, which is why the hub's recompute.py canon can disagree with the Worker on small numbers).

## 6. What "measured" does and doesn't mean

Measured means the inverter's own meters, signed by the site's key, account for the energy. It does not mean an independent meter agrees. `verify/meter_trust.py` grades that separately:

- **Attestation:** A0 unsigned; A1 owner software, cloud or file; A2 on-site gateway on a local bus or pinned TLS; A3 signed in the meter or a revenue meter.
- **Cross-checks:** night PV, PV versus satellite irradiance, PV counter versus power, SoC versus power, utility interval data (Green Button / AMI), frozen values, hash chain.

A certificate should carry both the ledger level and the trust grade.

## 7. Known limits

- A hidden charge smaller than 1.5 SoC points inside a hole shorter than 300 s can't be seen. Either cut those limits or require readings with no holes.
- The draw order is a convention (first in, first out). Physically, battery energy is fungible.
- Round-trip losses are booked when SoC shows them, as draws from the oldest stock.

## 8. Certificate origin block, apfa-energy-origin-2

`origin_block(ledger, delivered_kwh, trust)` in Python and `originBlock(...)` in `hub/ledger.js` turn a ledger into the `energy_origin` block a certificate carries. The two are byte-identical on 418 cross-language cases (`test/vectors/origin_blocks.json`) and on 4,000 random cases, malformed input included.

- The ledger's shares come from the battery meter. They are applied to the metered delivery only if the two agree within the larger of 0.01 kWh and 5%. If they don't, the block's level drops to `inferred`, no solar is shown, and the first reason says why. `ledger_origin_level` keeps the ledger's own level.
- `delivered_solar_kwh_min = r6(min(delivered, discharge) * solar_min / discharge)`, so a delivery never carries more solar than the battery gave up. `delivered_grid_kwh_max` is worked out the same way and capped at what's left of the delivery. Both fields appear only when the level is measured or bounded.
- `not_counted_as_solar` names the opening stock and the reserve floor, which are never booked as solar.
- `claim` is one sentence a buyer can read. It states a solar figure only for measured or bounded windows, says "signed" only when the attestation is A1 or higher and signatures passed, and always names the attestation level and how many independent cross-checks passed. For an inferred window it gives the reason that decided the level.
- `meter_trust` must be null or `{attestation: A0..A3, independent_checks_passed: [str], failed: [str], attestation_note?: str}`. Any other shape is refused in both languages, as is a delivery outside 0 to 1e9 kWh.
- `origin_digest = sha256(canon(block without origin_digest))`. `ledger_digest` and `readings_digest` tie the block to the full ledger, which should be published beside the certificate.

`verify_origin.py` builds the block the evidence supports and prints its claim. A payload's own provenance counts toward attestation only after its signature verifies. If the hub publishes a block under this rule:

- `origin_block_trust` fails when the hub's `meter_trust` is malformed, names checks that don't exist, claims a higher attestation or more independent checks than the verifier found, or leaves out a check the verifier saw fail.
- With the signed lookback, `origin_block` recomputes the block and fails on any difference. Without it, the check is skipped and the output says so.
- A block that carries a claim or digest under any other rule fails, so renaming the rule doesn't avoid the check.

## 9. Dispatch gate v2: plant profiles and automatic approval

`hub/plant-profile.js` (pure) and `hub/reserve-gate.js` (D1) decide every request that moves power. There are three outcomes: book it automatically, book it only with a signed human approval, or refuse it.

**Always, before anything else.** `APFA_DISPATCH_ENABLED` must be exactly `"true"`. The fleet hard caps (3 kW and 60 minutes per request, 3 kWh per request, 6 kWh and 8 requests per handle per day, 3 kW across all devices) still apply. Environment variables can lower them, never raise them. One guarded INSERT books the slot, so racing requests can't both take the last kW. The body's handle must equal the handle the hub authenticated (`callerHandle`); a different one is refused, and a missing one can only be booked by a person.

**Signup profile, per plant** (`SIGNUP_QUESTIONS`, `normalizeProfile`). It records:
- the inverter's rated AC output, and the site's solar and whether it runs through that inverter
- whether an export limiter is fitted; its kW; whether it is continuous, on a schedule, or triggered by grid state; its schedule; and whether the utility approved it
- the utility terms: export allowed, the export cap (a number, or "none" only when the agreement says so), grid charging allowed, exporting grid energy allowed, and blackout hours ("none" when there are none)
- the site's time zone, and its service size in amps and volts
- the transformer's kVA (standard sizes only; from the owner, the nameplate or the utility), the number of homes on it, the kW of neighbours' solar on it, and the house's peak load

Blank answers are kept as unknown and listed. Wrong input is refused, such as watts entered as kW, a transformer size that isn't standard, or times not written as "HH:MM". Only the server marks a profile confirmed, when the owner confirms it while signed in. Any change saved without that leaves it unconfirmed.

**Automated answers.** `estimateTransformerKva(homes)` gives a labelled rule-of-thumb range. The check plans on the low end of that range, never the typical size. `suggestFromReadings` finds an export limit (exports that level off at one value) and the 99th-percentile house load. `contextFromReadings` builds what the check needs from the device's signed readings: state of charge, freshness, recent highs, and `grid_charge_seen_48h` (true, false, or unknown when the readings have gaps).

**The check** (`assessRequest`). Anything unknown, missing or malformed goes to a person. Nothing unknown counts as "no limit".
- **Refused** (even with an approval):
  - over the inverter's rating
  - in blackout hours
  - more possible export than the utility cap allows, counting the site's own solar, with no limiter to hold it
  - grid charging the program forbids
  - grid energy exported against the program's terms. That means a discharge within 48 hours after a grid charge (booked, or seen in the readings), or a grid charge before a discharge that is already booked
  - a stored profile that no longer reads, fails its hash, or has another version
- **A person approves:**
  - who is asking: a caller the hub didn't verify, a handle's first booking on a plant, bursts, or many plants in a day
  - the plant's state: readings for another plant, stale, from the future or incomplete; far above the plant's usual power; not enough energy stored or room above the reserve
  - the profile: none, unconfirmed or stale, or changed since a person last approved a booking on it
  - unknown answers: utility terms, solar, blackout hours, transformer, homes, neighbours' solar, service size or voltage
  - an export limiter that the utility hasn't approved, or whose limit the readings don't show exports levelling off at (no exports at all prove nothing)
  - too much for the transformer: reverse flow (export plus neighbours' solar, assuming the neighbours use nothing) or load (charging plus the house plus 4 kW for each other home)
  - more than 80% of the main breaker
  - a discharge more than 15 minutes ahead, where the program forbids exporting grid energy and the plant can grid-charge (the readings can't see charging that hasn't happened yet)
- **Automatic**, when `APFA_AUTO_APPROVE` is exactly `"true"`, nothing above applies, and the caps hold. Otherwise the request goes to a person with `auto_approve_off`.

Every request is logged before it is assessed (`apfa_gate_requests`), refused ones included, with its findings and the profile's hash. Burst counts therefore include refused tries.

**Known limits:**
- Plants are not grouped by transformer, because there is no transformer ID. Two plants on one transformer are each checked alone.
- There is no voltage-rise model.
- Request IDs are global: a handle can take another's ID, but that only blocks a booking, it never books one.
- The checks trust the hub's signed readings.
