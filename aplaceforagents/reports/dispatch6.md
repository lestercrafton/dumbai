# Reservation #6, checked from its public data (Dec 5, 2026)

Source: the hub's statement evidence page for #6, transcribed by hand to `data/dispatch6/evidence.json` (21 settlement readings, 4 signed rows). Command:

```
python3 verify/verify_origin.py data/dispatch6/evidence.json
```

## What reproduces exactly

- Delivered 0.322973 kWh, 0.144951 to the house and 0.171012 exported, recomputed from the 21 readings by rule v3. The hub's arithmetic is right. One detail matters: hours are left unrounded, and every term and running sum is `r6`'d.
- `readings_sha256` and the settlement digest recompute to the published values.
- Every signed row on hand verifies: the payload SHA-256 and the device's Ed25519 signature, with key `ec8dbf89...`. The rows also chain to each other by `seq` and `prev_sha256`.
- Grid import during the window was 0 by the inverter's CT. The window exported and drew nothing from the grid.
- About 0.007 kWh of the delivery (2%) went neither to load nor to export by the rule. That fits inverter conversion loss.
- Consecutive readings repeat in pairs: 6138 and 6141 carry identical values, and so on through the window. The bridge appears to poll the EG4 cloud faster than the cloud updates. So each reading is a cloud snapshot, not a measured one-minute average.

## What doesn't hold up

1. **The origin block uses SoC, not the battery meter.** It says the window drew 0.590898 kWh, which is 2 SoC points. Signed battery power integrates to 0.322973 kWh, about 1.1 points. SoC moved from 58 to 56 in whole points, which only says the true figure was somewhere between 0.30 and 0.89 kWh. The origin figure is 83% higher than measured.
2. **Some stock is booked as solar with no reading behind it.**
   - 5.90898 kWh of reserve is booked as solar.
   - 2.659041 kWh of opening stock is booked as solar ("opening_assumed_solar").
   - The certificate's "battery_stored_solar" rests on those assumptions.
3. **Nobody outside the hub can recompute the origin.** The origin used a 907-reading lookback (Dec 2 to Dec 5). The device page shows only the latest ~50 readings and ignores paging, so the readings that would prove where the window's energy came from are not published in bulk.
4. **The attestation is A1.** The site's own bridge signs numbers it got from the EG4 cloud. That proves who sent the readings, not that a meter measured them. No independent cross-check is attached: no utility interval data, no irradiance.

## Origin, honestly stated today

From the window rows alone the ledger says **inferred**: 0.322973 kWh discharged, 0 kWh shown solar, 0 kWh shown grid, all of unknown origin. PV is in the signed payloads but not in the settlement rows (load is in both), and the lookback isn't published.

"It's measurable" is right. Three changes make #6-style windows **measured**:

1. Publish the lookback readings, including signed PV and load, as a bundle per dispatch (or a range endpoint).
2. Run `hub/ledger.js` on them and put its level, bounds, `readings_digest` and `ledger_digest` in the certificate in place of the SoC-based FIFO.
3. Have the plant kit send EG4's AC-to-battery counter if the inverter exposes one. Without it, any interval where the house imported while PV was also charging stays "bounded" rather than "measured". Nights with no import, and sunny charging with no import, are already exact.

An independent review of this code (Dec 5) found ways the first version could call grid or unknown energy "measured solar": hidden charges in short holes, gaps, rows before the first SoC, and negative counter deltas. Version 2 of the ledger closes them by reconciling SoC with battery power at every reading. Each case is now a test and a cross-language vector.

The synthetic end-to-end test (`test/test_proofs.py`, `EndToEnd`) runs exactly that flow: signed readings in, settlement reproduced, origin "measured".
