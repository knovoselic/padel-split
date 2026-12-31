// Fetches current court prices from the public Playtomic endpoint and writes a
// compact price schedule to public/prices.json.
// Runs in GitHub Actions before deploy (or locally: node scripts/fetch-prices.js).

const https = require("https");
const fs = require("fs");
const path = require("path");
const config = require("../config");

// Sampling windows for the two price tiers. The real weekday switch is around
// 14:30 local, and Playtomic prorates longer slots that span it; sampling well
// inside each tier keeps those intermediate rates out of the medians.
const MORNING_SAMPLE_END = "12:00";
const PEAK_SAMPLE_START = "15:00";
const DAYS_TO_FETCH = 9; // today + the next few days (merged for full coverage)
const ATTEMPTS_PER_DAY = 3;
const RETRY_DELAY_MS = 2000;

// Playtomic's CloudFront distribution rejects requests without browser
// Sec-Fetch-* headers (HTTP 403). These are required for the availability
// endpoint.
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Referer": "https://playtomic.com/clubs/pannonian-padel",
  "Origin": "https://playtomic.com",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "same-origin",
  "Sec-Fetch-Dest": "empty",
  "sec-ch-ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Windows"',
};

const localPartsFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: config.timezone,
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function parsePrice(str) {
  if (typeof str !== "string") return null;
  const m = str.replace(",", ".").match(/(\d+(?:\.\d+)?)/);
  return m ? parseFloat(m[1]) : null;
}

function slotRate(slot) {
  const p = parsePrice(slot.price);
  if (p == null || !slot.duration) return null;
  return p / (slot.duration / 60);
}

function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function timeToMin(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

function formatHHMM(min) {
  min = ((Math.round(min) % 1440) + 1440) % 1440;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function clubToday() {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: config.timezone, year: "numeric", month: "2-digit", day: "2-digit",
  });
  return fmt.format(new Date());
}

function datePlus(days) {
  const [y, m, d] = clubToday().split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

// Playtomic returns start_date/start_time in UTC; the app classifies prices by
// the club's local time and distinguishes weekdays from weekends.
function localSlotParts(utcDate, utcTime) {
  const dt = new Date(`${utcDate}T${utcTime}Z`);
  if (Number.isNaN(dt.getTime())) return null;
  const parts = {};
  for (const part of localPartsFmt.formatToParts(dt)) parts[part.type] = part.value;
  return {
    hhmm: `${parts.hour}:${parts.minute}`,
    weekday: parts.weekday,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fetchAvailability(date) {
  const q = new URLSearchParams({
    tenant_id: config.tenantId,
    date,
    sport_id: config.sportId,
  });
  const url = `https://playtomic.com/api/clubs/availability?${q.toString()}`;
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: HEADERS }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        if (res.statusCode !== 200) {
          const snippet = data.replace(/\s+/g, " ").trim().slice(0, 160);
          return reject(new Error(`HTTP ${res.statusCode}${snippet ? ": " + snippet : ""}`));
        }
        try {
          const parsed = JSON.parse(data);
          resolve(Array.isArray(parsed) ? parsed : []);
        } catch (e) {
          reject(new Error("invalid JSON: " + e.message));
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(15000, () => req.destroy(new Error("timeout")));
  });
}

async function fetchDay(date) {
  let lastErr;
  for (let attempt = 1; attempt <= ATTEMPTS_PER_DAY; attempt++) {
    try {
      return await fetchAvailability(date);
    } catch (e) {
      lastErr = e;
      if (attempt < ATTEMPTS_PER_DAY) {
        console.warn(`Fetch ${date} attempt ${attempt} failed: ${e.message}; retrying`);
        await sleep(RETRY_DELAY_MS * attempt);
      }
    }
  }
  throw lastErr;
}

function readExistingPrices() {
  const target = path.join(__dirname, "..", "public", "prices.json");
  try {
    return JSON.parse(fs.readFileSync(target, "utf8"));
  } catch {
    return null;
  }
}

async function main() {
  const existing = readExistingPrices();

  // Collect all slots (per court) across multiple days, split by weekday/weekend
  const buckets = {}; // resource_id -> { morning, peak, weekend_morning, weekend_peak, weekdaySlots }
  for (const c of config.courts) {
    buckets[c.id] = {
      morning: [], peak: [], weekend_morning: [], weekend_peak: [], weekdaySlots: [],
    };
  }

  let fetched = 0;
  let samples = 0;
  const errors = [];
  for (let i = 0; i < DAYS_TO_FETCH; i++) {
    const date = datePlus(i);
    let data;
    try {
      data = await fetchDay(date);
    } catch (e) {
      console.warn(`Skipping ${date}: ${e.message}`);
      errors.push(`${date}: ${e.message}`);
      continue;
    }
    fetched++;
    for (const entry of data) {
      const b = buckets[entry.resource_id];
      if (!b) continue;
      const startDate = entry.start_date || date;
      for (const slot of entry.slots || []) {
        const local = localSlotParts(startDate, slot.start_time);
        if (!local) continue;
        const rate = slotRate(slot);
        if (rate == null) continue;
        samples++;
        const weekend = local.weekday === "Sat" || local.weekday === "Sun";
        if (local.hhmm <= MORNING_SAMPLE_END) {
          (weekend ? b.weekend_morning : b.morning).push(rate);
        } else if (local.hhmm >= PEAK_SAMPLE_START) {
          (weekend ? b.weekend_peak : b.peak).push(rate);
        }
        if (!weekend) {
          b.weekdaySlots.push({
            startMin: timeToMin(local.hhmm),
            duration: Number(slot.duration),
            rate,
          });
        }
      }
    }
  }

  if (fetched === 0) {
    throw new Error(`no successful responses from Playtomic (${errors[0] || "no data"})`);
  }
  if (samples === 0) {
    throw new Error(`Playtomic returned no usable price slots across ${fetched} day(s)`);
  }

  const courts = {};
  for (const c of config.courts) {
    const b = buckets[c.id] || {
      morning: [], peak: [], weekend_morning: [], weekend_peak: [], weekdaySlots: [],
    };
    const prev = existing?.courts?.[c.id];
    const morning = median(b.morning) ?? prev?.morning ?? 20;
    const peak = median(b.peak) ?? prev?.peak ?? (c.indoor ? 28 : 24);
    // Weekends are full price at this club; fall back to peak if no weekend
    // samples were available in the fetched window.
    const weekendMorning = median(b.weekend_morning) ?? prev?.weekend_morning ?? peak;
    const weekendPeak = median(b.weekend_peak) ?? prev?.weekend_peak ?? peak;
    if (b.morning.length === 0 || b.peak.length === 0) {
      console.warn(`${c.name}: incomplete weekday samples, kept previous/default rates`);
    }
    if (b.weekend_morning.length === 0 || b.weekend_peak.length === 0) {
      console.warn(`${c.name}: incomplete weekend samples, using peak rate`);
    }

    // Playtomic prorates weekday slots that span the morning→peak switch:
    // price = (morning * (B - start) + peak * (end - B)) / 60, so any slot with
    // an intermediate rate implies B. Take the median across all such slots so
    // the app follows Playtomic automatically if the switch time moves.
    let peakStart = null;
    if (peak > morning + 0.01) {
      const implied = [];
      for (const slot of b.weekdaySlots) {
        if (!(slot.rate > morning + 0.01 && slot.rate < peak - 0.01)) continue;
        const boundary = slot.startMin + slot.duration * (peak - slot.rate) / (peak - morning);
        if (Number.isFinite(boundary)) implied.push(boundary);
      }
      if (implied.length) {
        peakStart = formatHHMM(median(implied));
        console.log(`${c.name}: derived transition boundary ${peakStart} (${implied.length} mixed slots)`);
      }
    }
    if (!peakStart) {
      peakStart = prev?.peak_start || "14:30";
      console.warn(`${c.name}: no mixed slots to derive transition, kept ${peakStart}`);
    }

    courts[c.id] = {
      name: c.name,
      indoor: c.indoor,
      morning: Math.round(morning * 100) / 100,
      peak: Math.round(peak * 100) / 100,
      weekend_morning: Math.round(weekendMorning * 100) / 100,
      weekend_peak: Math.round(weekendPeak * 100) / 100,
      peak_start: peakStart,
    };
    console.log(
      `${c.name}: weekday morning ${courts[c.id].morning} €/h, peak ${courts[c.id].peak} €/h ` +
      `(${b.morning.length}/${b.peak.length} samples), transition ${peakStart}; weekend ` +
      `${courts[c.id].weekend_morning}/${courts[c.id].weekend_peak} €/h ` +
      `(${b.weekend_morning.length}/${b.weekend_peak.length} samples)`
    );
  }

  const out = {
    generated_at: new Date().toISOString(),
    currency: config.currency,
    tenant_id: config.tenantId,
    fetched_days: fetched,
    fetched_slots: samples,
    courts,
  };

  const target = path.join(__dirname, "..", "public", "prices.json");
  fs.writeFileSync(target, JSON.stringify(out, null, 2) + "\n");
  console.log(`\nWritten: ${target} (${fetched}/${DAYS_TO_FETCH} days, ${samples} slots)`);
}

main().catch((e) => {
  // Never publish fallback prices with a fresh timestamp: keep the existing
  // prices.json and fail so the stale fetch is visible.
  const msg = `Price fetch failed: ${e.message}`;
  if (process.env.GITHUB_ACTIONS === "true") {
    console.log(`::error::${msg}`);
  }
  console.error(msg);
  process.exit(1);
});
