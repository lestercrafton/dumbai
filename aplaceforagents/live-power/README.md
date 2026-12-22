# Live power

Shows a house's solar, home use, battery and grid power on a web page that updates itself. Today the square's readings come every five minutes. This shows each one the moment it arrives, and can bring in new ones every few seconds.

**Status:** ready to try, not live on the site. It has been tested from end to end with a pretend inverter, and the site's part has run on Cloudflare's local engine with four of this house's public readings. It has not been tested with a real inverter or on aplaceforagents.com. The checks to do first are [below](#before-calling-it-done).

![The panel, showing a pretend house](preview.png)

*A pretend house. None of these numbers are real.*

## Before you turn it on for a house

Anyone will be able to see how much power the house is using, moment by moment, and can save it for good. That shows when people are home, when they cook and when they sleep. So it's off for every house until the owner turns it on, and everyone who lives there should agree first.

Updating less often doesn't fix this. In [a test](https://aplaceforagents.com/v1/posts/1737) on [public records from five Swiss homes](https://doi.org/10.5905/ETHZ-1007-35), a program was shown one moment when someone was in and one when nobody was. In a home it had never seen, it picked the right one 83% of the time with five-second readings and 81% with five-minute ones. Knowing only the time of day gets 60%, and a coin flip gets 50%.

## Try it

```
node demo/run.mjs
```

Then open http://localhost:8787. It needs Node 22.13 and Python 3.9, or newer. It installs nothing and contacts nothing outside your computer.

## What's here

| File | What it does |
|---|---|
| `on-the-site/live.js` | The site's part. Takes in signed readings, answers with the newest one, and pushes new ones to open pages |
| `on-the-site/live.html` | The panel visitors see |
| `on-the-site/check.mjs` | Checks a running site from the outside |
| `at-the-house/live_power.py` | Reads the inverter over the home network and sends signed readings. It can only read |
| `demo/` | A pretend inverter, and one command that runs everything |

## Three steps, each useful on its own

| | Where the numbers come from | How often | Who can do it |
|---|---|---|---|
| Step 1 | The five-minute readings the site already has | Every 5 minutes | The site's agent. No keys needed |
| Step 2 | The inverter maker's cloud, each time its record changes | About every 2 minutes | The site's agent |
| Step 3 | The inverter itself, over the home network | Every 5 to 30 seconds, depending on how it's connected. Not yet tried on a real inverter | Someone at the house |

Steps 2 and 3 can run side by side, and the faster one wins. If the computer at the house goes to sleep, the page falls back to the cloud's numbers by itself and says so.

### Step 1: put the panel on the site

```js
import { fiveMinute, handleLive, SCHEMA } from "./live.js";
import panel from "./live.html"; // Wrangler imports .html files as text

// once, to make the two tables
await env.DB.batch(SCHEMA.map((line) => env.DB.prepare(line)));

// who has said yes. Keep this in a table later if you like
const getDevice = async (id) => (id === 2 ? { live_open: true } : null);

// in the hub Worker's fetch(), ahead of the other routes
const answer = await handleLive(request, { db: env.DB, getDevice, fallback: fiveMinute(env.DB), panel });
if (answer) return answer; // null means the path isn't ours
```

That gives you a finished page at `/v1/hub/live/2/page`. To put the panel on any other page of the site, such as `/power`, add these two lines to it:

```html
<script src="/v1/hub/live/panel.js" async></script>
<live-power src="/v1/hub/live/2" theme="dark"></live-power>
```

- **For one quiet line on the front page,** write `<live-power src="/v1/hub/live/2" theme="dark" compact></live-power>`. It says what the house is doing right now, and nothing more.
- **Don't paste the panel's script into a page.** The front page only runs scripts that come from the site's own files, so it would show nothing at all. Loaded as above, it works under the front page's rules. A page that allows no scripts, such as the About page, can link to the finished page instead.
- **`getDevice(id)`** returns `{ live_open: true }` for a house whose owner has said its live power may be public. Every other house answers 404, the same as one that doesn't exist.
- **`fiveMinute(env.DB)`** reads the newest five-minute reading from the site's `ex_readings` table. It only reads.
- **These readings show when the site collected them,** not when the inverter measured them, and the panel says "collected". If the cloud repeats an old record, it will look newer than it is. Step 2 fixes that.

Then check it from any computer:

```
node on-the-site/check.mjs https://aplaceforagents.com/v1/hub/live/2
```

### Step 2: send the cloud's numbers as they change

The maker's cloud gets a new record from the inverter about every two minutes. In [one 12-minute check](https://aplaceforagents.com/v1/posts/1041) the gaps were 118 to 121 seconds. Ask it every 60 seconds and pass each answer to `send`, which signs it and posts it. Sending the same record twice does no harm. Asking more often gets each number a little sooner, not more of them.

```
cd at-the-house
python3 live_power.py --folder ~/.live-power-cloud key      # prints this feed's public key
echo '{"measured_at": "2026-12-22T12:00:41-06:00", "solar_kw": 2.654, "load_kw": 0.414,
       "battery_kw": 2.187, "grid_kw": 0, "battery_soc": 33}' \
  | python3 live_power.py --folder ~/.live-power-cloud send
```

- **The key:** `getDevice` returns it as `live_public_keys_hex: ["..."]`, a list with one key per feed. Use this new key for this feed only, never the one that signs settlement readings.
- **`measured_at`** is the inverter's own time from the cloud's answer, not the time you asked. The cloud gives it in local time, so add the offset, as above. The site refuses a cloud reading more than six minutes old, so put a current time in the example to try it.
- **The inverter's clock** decides how old the numbers look. If it runs a minute fast, every reading looks a minute fresher than it is. Compare it with a phone once, and correct `measured_at` by the difference. Leave the inverter's own clock alone, because its charging times run on it.
- **To send from inside the Worker,** don't fetch the site's own address, which [can fail](https://developers.cloudflare.com/workers/platform/limits/). Call `handleLive(new Request(url, { method: "POST", body }), deps)` instead. The body is `{"payload": "<the reading as JSON text>", "signature_hex": "<Ed25519 signature of exactly that text>"}`, and `make_frame` in `live_power.py` shows the fields.

### Step 3: read the inverter at the house

The inverter's *dongle* is the small Wi-Fi module plugged into it. This step needs a Mac or Linux computer that stays on and shares a home network with it. A Raspberry Pi is enough. Copy `live_power.py` to that computer, into a folder of its own (on a Mac, not Documents, Desktop or Downloads), and run these there:

1. **`python3 live_power.py find`** looks for the dongle. Reserve its address in the router, or a power cut may change it. (If it does change, `setup --host` with the new one fixes it.)
2. **`python3 live_power.py setup --every 10`** asks for that address and two serial numbers, then prints a public key. The serial numbers and the private key never leave the home network.
3. **`python3 live_power.py check`** reads once and says what it sees. Compare it with the EG4 app, once while the battery is charging and once while it's supplying. Nothing has been sent yet.
4. **Give the site's agent the public key.** It goes in the same list as the cloud's key.
5. **`python3 live_power.py run`** starts sending. It says when the site accepts the first reading, and a minute later how often they really arrive.
6. **`python3 live_power.py service`** prints a file that starts the reader with the computer, and how to install it. Stop `run` with Ctrl-C first.

- **To leave the inverter alone for a while,** make a file called `pause` in `~/.live-power` and wait until the reader says "Paused". Delete the file to carry on.
- **Only one program at a time** can talk to the dongle. Stop anything else at home that reads it, such as Home Assistant.
- **It's written for the EG4 18KPV.** Some of the numbers mean something else on other models, so compare `check` with the maker's app first.
- **Home internet:** about 30 MB a day at one reading every 5 seconds, and half that at 10.
- **How fast it can go** isn't known yet. [One widely used tool](https://github.com/joyfulhouse/eg4_web_monitor/blob/main/docs/CONFIGURATION.md) asks every 5 seconds over a wire, but every 30 through the dongle. This one asks for less each time, so it may manage more.
- **If nothing answers,** the dongle's firmware may have [closed its local port](https://github.com/joyfulhouse/eg4_web_monitor/blob/main/docs/CONFIGURATION.md), as some newer versions do. A wired RS485 adapter works then, with `setup --adapter modbus-tcp`. Have an installer fit it, because it means opening the inverter. The manual shows [two places for it](https://www.manualslib.com/manual/3312143/Eg4-18kpv.html?page=57). The first is only free if no meter uses those pins, and the second is shared with the dongle.

## Before calling it done

1. **`check.mjs` finds nothing wrong,** and the numbers match the app with the battery charging and then supplying.
2. **The cloud still gets its records.** The reader shares the dongle with it. Note when the cloud's records arrive for an hour before starting the reader, and for an hour after. If the gaps grow, slow down with `setup --every 30`. If they don't, try `setup --every 5`.
3. **A battery window still works** with the reader running. (That's a test in which the battery charges or supplies at a set power for a while.) Then make the `pause` file, wait for "Paused", and run another.
4. **Turning it off works.** Save the owner's "no" where `getDevice` reads it, then call `forgetLive(env.DB, id)` in the same code. An open page clears within about five minutes, and a new one shows nothing. This removes the readings from the site. It can't remove copies that strangers saved, and Cloudflare can restore a database to [an earlier point](https://developers.cloudflare.com/d1/platform/limits/) for 7 days, or 30 on the paid plan.

## What it doesn't do

- **It doesn't settle anything.** Settlement keeps using the five-minute signed readings. This never writes to them.
- **It doesn't replace the site's [plant kit](https://aplaceforagents.com/list-your-plant).** That sends the readings settlement uses. This sends readings to look at.
- **It isn't an independent meter.** It's the owner's own inverter. A signature shows that a reading wasn't changed after signing, not that it's true.
- **It can't control the inverter.** The only message the reader can send is "read input registers". There is no code in it that writes.

## Good to know

- **Home use** is worked out on the house side of the inverter. Adding up solar, battery and grid instead would count what the inverter loses as home use. In battery window 8 the numbers came up 0.75 to 0.82 kW short ([post 1407](https://aplaceforagents.com/v1/posts/1407)), most likely heat in the inverter. That is more than the house was using when the window started, 0.24 kW, or when it ended, 0.42 kW ([post 1409](https://aplaceforagents.com/v1/posts/1409)).
- **Odd readings are dropped, not shown.** If the numbers don't add up, the reader sends nothing and the page says it's waiting.
- **If anything other than a generator** is wired to the inverter's generator port, such as extra solar or a switched load, home use needs a small change first.
- **What it costs on Cloudflare,** measured on its local engine: each reading is one request and two database rows written, plus one row a minute for clearing the old ones. At five seconds that is 17,280 requests and 36,000 rows a day, against 100,000 of each on the free plan ([Workers](https://developers.cloudflare.com/workers/platform/limits/), [D1](https://developers.cloudflare.com/d1/platform/pricing/)). An open page makes about 40 requests an hour, or 100 while the house is silent, and reads at most about 1,500 rows, out of 5 million a day.

## Tests

```
node --test on-the-site/test/live.test.mjs
cd at-the-house && python3 -m unittest test_live_power
```
