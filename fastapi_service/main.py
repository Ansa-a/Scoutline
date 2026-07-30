import sys
import asyncio
import uuid

# Playwright needs to spawn Chromium as a real subprocess. On Windows,
# asyncio's default SelectorEventLoop (which uvicorn uses there) does NOT
# support subprocess creation and raises NotImplementedError the moment
# Playwright tries to launch the browser. ProactorEventLoop does support it,
# so force that policy before uvicorn/asyncio ever creates a loop.
# NOTE: this only works if uvicorn is run WITHOUT --reload — the reload
# watcher spawns its own subprocess and resets this policy.
if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())
    
    
from dotenv import load_dotenv
load_dotenv(dotenv_path="../scoutline/.env")
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
from playwright.async_api import async_playwright, TimeoutError as PlaywrightTimeoutError
from bs4 import BeautifulSoup
from datetime import datetime
import httpx
import math
import random
import re
import time
import urllib.parse
import os

app = FastAPI()

_scan_start = 0.0


def log(msg: str):
    elapsed = time.monotonic() - _scan_start
    print(f"[{elapsed:6.1f}s] {msg}", flush=True)


# ---------------------------------------------------------------------------
# TUNING
# ---------------------------------------------------------------------------
SCROLL_PAUSE_RANGE = (0.5, 1.0)          # seconds between feed scrolls within a tile
DETAIL_PAUSE_RANGE = (0.1, 0.3)          # seconds between visiting each listing (per worker)
DETAIL_CONCURRENCY = 4                   # how many listing detail pages to scrape in parallel
TILE_CONCURRENCY = 6                     # how many tile pages to collect (scroll+gather) in parallel,keep this lower than DETAIL_CONCURRENCY — each tile page 
                                         # does more work (scrolling) than a detail page, and higher
                                         # concurrency against Maps search results is more likely to
                                         # trip Google's automated-traffic detection than concurrency
                                         # against place detail pages.
DETAIL_BATCH_SIZE = 50                   # How many tasks to queue in the event loop at once

# --- LinkedIn profile visits ---
# Visiting each person's actual /in/ profile (beyond the search-results card)
# gets richer detail, but every extra page load is another chance to trip
# LinkedIn's bot detection / commercial-use-limit checkpoint. Keep this low.
LINKEDIN_PROFILE_VISIT_LIMIT = 5         # max profiles to open per company
LINKEDIN_PROFILE_PAUSE_RANGE = (1.5, 3.0)  # seconds between profile visits

MAX_STAGNANT_SCROLLS = 3                 # stop scrolling a tile after N scrolls add nothing new
FEED_LOAD_TIMEOUT_MS = 15_000
DETAIL_LOAD_TIMEOUT_MS = 20_000
NAV_TIMEOUT_MS = 30_000

# --- Tiling ---
RING_CELL_METERS = 6_000                  # ~6km per tile — tuned for city-block-level density
MAX_RINGS = 8                            # raised from 4 — needed for large limits (e.g. 500)
                                         # to have enough geographic area to draw from
MAX_TILES = 150                          # raised from 40 for the same reason — tune down if a
                                         # single scan is taking too long, tune up further for
                                         # sparse/rural areas where each tile yields few new leads
CONSECUTIVE_EMPTY_RINGS_STOP = 2           # stop expanding after N rings add nothing new
TILE_VIEWPORT_PX = 900                   # matches browser viewport height, used for zoom calc

BLOCK_MARKERS = ["sorry/index", "detected unusual traffic", "our systems have detected"]

# --- Email scrape (bulk "Fetch Emails" button — httpx + BeautifulSoup, no
# browser needed since we're just reading static HTML off each business's
# own site) ---
EMAIL_SCRAPE_CONCURRENCY = 4      # parallel sites being scraped at once
EMAIL_BATCH_SIZE = 20
EMAIL_SCRAPE_TIMEOUT = 10.0                # seconds, per HTTP request
EMAIL_SCRAPE_PATHS = ["", "contact", "contact-us", "contact_us", "about", "about-us"]
EMAIL_SCRAPE_USER_AGENT = "Mozilla/5.0 (compatible; Scoutline-Lead-Scanner/1.0; +contact: your-email@example.com)"

EMAIL_RE = re.compile(r'[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}')

# Domains that show up constantly in scraped HTML but are never a real
# business contact address — tracking pixels, CDN placeholder addresses,
# website-builder boilerplate, image filenames that happen to match the
# email regex, etc. Extend this list as new junk domains turn up.
EMAIL_DOMAIN_BLOCKLIST = {
    "example.com", "sentry.io", "wixpress.com", "godaddy.com",
    "schema.org", "w3.org", "yourdomain.com", "domain.com",
}
EMAIL_FILE_EXT_RE = re.compile(r'\.(png|jpe?g|gif|svg|webp|css|js)$', re.IGNORECASE)

NOMINATIM_URL = "https://nominatim.openstreetmap.org/search"
USER_AGENT = "Scoutline-Lead-Scanner/1.0 (contact: your-email@example.com)"

PLACE_ID_RE = re.compile(r'!1s(0x[0-9a-fA-F]+:0x[0-9a-fA-F]+)')

PUA_ICON_RE = re.compile(
    '[\U0000E000-\U0000F8FF\U000F0000-\U000FFFFD\U00100000-\U0010FFFD]\\s*'
)


def clean_icon_text(text: str) -> str:
    """Strips the Private-Use-Area glyph Google renders as an icon
    (address pin, phone handset, etc.) plus any whitespace/newline
    left behind after it, from scraped detail-page button text."""
    return PUA_ICON_RE.sub('', text).strip()
class ScanRequest(BaseModel):
    category: str | None = Field(None, min_length=0)
    location: str = Field(..., min_length=1)
    limit: int = Field(20, ge=1)
    member_id: int = Field(...)

@app.get("/")
def check_status():
    return {"status": "online", "service": "Scoutline Local Web Engine (scraper + tiling)"}



# GEOCODING (Nominatim — free, no key)

async def geocode_location(location: str) -> tuple[float, float]:
    async with httpx.AsyncClient(timeout=15.0) as client:
        response = await client.get(
            NOMINATIM_URL,
            params={"q": location, "format": "json", "limit": 1},
            headers={"User-Agent": "Scoutline-Lead-Scanner/1.0 (contact: aannie.with.an.e@gmail.com)"}        )
        response.raise_for_status()
        data = response.json()
        log(f"[geocode] '{location}' resolved to: {data[0].get('display_name', 'unknown')}")

    if not data:
        raise HTTPException(status_code=400, detail=f"Could not resolve location '{location}'.")

    return float(data[0]["lat"]), float(data[0]["lon"])



# TILE GEOMETRY (pure math, ported from the old ring-tiling API version)

def offset_latlng(lat: float, lng: float, dx_meters: float, dy_meters: float) -> tuple[float, float]:
    lat_deg_per_meter = 1 / 111_320
    lng_deg_per_meter = 1 / (111_320 * math.cos(math.radians(lat)) or 1e-9)
    return lat + dy_meters * lat_deg_per_meter, lng + dx_meters * lng_deg_per_meter


def generate_ring_cells(ring: int):
    """Yields (dx, dy) meter offsets forming the Nth square ring of tiles
    around the origin (ring 0 is just the center tile itself)."""
    if ring == 0:
        yield (0.0, 0.0)
        return

    for gx in range(-ring, ring + 1):
        for gy in range(-ring, ring + 1):
            if max(abs(gx), abs(gy)) != ring:
                continue
            yield (gx * RING_CELL_METERS, gy * RING_CELL_METERS)


def calc_zoom_for_cell(lat: float, cell_meters: float) -> int:
    """Approximates the Google Maps zoom level whose viewport roughly
    covers a cell of this size, using the standard Web Mercator
    meters-per-pixel formula."""
    meters_per_pixel = cell_meters / TILE_VIEWPORT_PX
    try:
        zoom = math.log2(156543.03392 * math.cos(math.radians(lat)) / meters_per_pixel)
    except ValueError:
        zoom = 14
    return max(3, min(21, round(zoom)))


def build_tile_url(category: str, location: str, lat: float, lng: float, zoom: int) -> str:
    """Location is encoded BOTH as search text and via the @lat,lng,zoom
    map-center suffix. The suffix alone isn't reliable for generic/no-location
    queries (e.g. a bare category term) — Google's local-search ranking can
    fall back to the requesting IP's geolocation instead of honoring the
    map-center hint. Putting the location in the query text gives Google the
    same disambiguation signal a human typing the search would provide."""
    query = urllib.parse.quote(f"{category or 'businesses'} {location}".strip())
    return f"https://www.google.com/maps/search/{query}/@{lat},{lng},{zoom}z"


def extract_place_key(href: str) -> str:
    """Google embeds a stable per-place ID (hex pair after '!1s') in every
    place URL — used to dedupe the same business appearing across
    overlapping tiles. Falls back to the raw href if the pattern isn't found."""
    match = PLACE_ID_RE.search(href)
    return match.group(1) if match else href


async def _random_sleep(range_tuple):
    await asyncio.sleep(random.uniform(*range_tuple))


async def _raise_if_blocked(page):
    url = page.url.lower()
    if any(marker in url for marker in BLOCK_MARKERS):
        raise HTTPException(
            status_code=429,
            detail="Google flagged this session as automated traffic. Back off and retry later, "
                   "ideally with a longer delay or a different exit IP.",
        )



# COLLECT PHASE (per-tile scroll-and-gather)

async def collect_listing_links(page, limit: int) -> list[str]:
    """Scroll one tile's results feed until we have `limit` unique listing
    hrefs or scrolling stops surfacing anything new."""
    try:
        await page.wait_for_selector('div[role="feed"]', timeout=FEED_LOAD_TIMEOUT_MS)
    except PlaywrightTimeoutError:
        await _raise_if_blocked(page)
        return []  # this tile simply had no results panel — not fatal, just an empty tile

    feed = page.locator('div[role="feed"]')
    seen: set[str] = set()
    stagnant_rounds = 0

    while len(seen) < limit and stagnant_rounds < MAX_STAGNANT_SCROLLS:
        anchors = await page.locator('div[role="feed"] a[href*="/maps/place/"]').all()
        hrefs = set()
        for a in anchors:
            href = await a.get_attribute("href")
            if href:
                hrefs.add(href)

        if len(hrefs) == len(seen):
            stagnant_rounds += 1
        else:
            stagnant_rounds = 0
        seen = hrefs

        await feed.evaluate("(el) => el.scrollBy(0, el.scrollHeight)")
        await _random_sleep(SCROLL_PAUSE_RANGE)

    return list(seen)[:limit]


async def fetch_tile(context, category: str, location: str, lat: float, lng: float, remaining: int,
                     semaphore: asyncio.Semaphore) -> list[str]:
    """Open one tile in its own tab, scroll-collect its listing hrefs, and
    close it. Bounded by `semaphore` so we don't open MAX_TILES tabs at once."""
    async with semaphore:
        zoom = calc_zoom_for_cell(lat, RING_CELL_METERS)
        url = build_tile_url(category, location, lat, lng, zoom)
        page = await context.new_page()
        try:
            await page.goto(url, timeout=NAV_TIMEOUT_MS, wait_until="domcontentloaded")
            await _raise_if_blocked(page)
            return await collect_listing_links(page, remaining)
        except PlaywrightTimeoutError:
            return []
        finally:
            await page.close()


async def collect_tiled_listings(context, category: str, location: str, center_lat: float, center_lng: float,
                                 limit: int) -> tuple[list[str], dict]:
    seen_ids: set[str] = set()
    all_hrefs: list[str] = []
    tiles_used = 0
    ring = 0
    consecutive_empty = 0
    capped = False
    tile_semaphore = asyncio.Semaphore(TILE_CONCURRENCY)

    while len(all_hrefs) < limit and consecutive_empty < CONSECUTIVE_EMPTY_RINGS_STOP and ring <= MAX_RINGS:
        ring_cells = list(generate_ring_cells(ring))

        remaining_tile_budget = MAX_TILES - tiles_used
        if remaining_tile_budget <= 0:
            capped = True
            break
        if len(ring_cells) > remaining_tile_budget:
            ring_cells = ring_cells[:remaining_tile_budget]
            capped = True

        async def _do_tile(dx, dy):
            lat, lng = offset_latlng(center_lat, center_lng, dx, dy)
            remaining = max(limit - len(all_hrefs), 1)
            hrefs = await fetch_tile(context, category, location, lat, lng, remaining, tile_semaphore)
            return dx, dy, hrefs

        tile_results = await asyncio.gather(*[_do_tile(dx, dy) for dx, dy in ring_cells])

        ring_added_new = False
        for dx, dy, tile_hrefs in tile_results:
            tiles_used += 1
            new_count = 0
            for href in tile_hrefs:
                if len(all_hrefs) >= limit:
                    break
                key = extract_place_key(href)
                if key not in seen_ids:
                    seen_ids.add(key)
                    all_hrefs.append(href)
                    new_count += 1
            if new_count:
                ring_added_new = True

            log(f"[tile] ring {ring} @ ({dx:.0f}m,{dy:.0f}m): +{new_count} new "
                f"(total {len(all_hrefs)}/{limit}, tiles used {tiles_used}/{MAX_TILES})")

        if tiles_used >= MAX_TILES or len(all_hrefs) >= limit:
            break

        consecutive_empty = 0 if ring_added_new else consecutive_empty + 1
        ring += 1

    diagnostics = {"tiles_used": tiles_used, "rings_scanned": ring, "capped": capped}
    return all_hrefs, diagnostics


# ---------------------------------------------------------------------------
# DETAIL PHASE
# ---------------------------------------------------------------------------
async def scrape_listing(context, href: str, fallback_category: str, semaphore: asyncio.Semaphore,
                       counter: dict, total: int, on_result=None) -> dict | None:
    async with semaphore:
        page = await context.new_page()
        listing_start = time.monotonic()
        try:
            try:
                await page.goto(href, timeout=NAV_TIMEOUT_MS)
                await _raise_if_blocked(page)
                await page.wait_for_selector("h1", timeout=DETAIL_LOAD_TIMEOUT_MS)
            except PlaywrightTimeoutError:
                counter["done"] += 1
                log(f"[detail] {counter['done']}/{total} TIMED OUT ({time.monotonic() - listing_start:.1f}s) — {href[:80]}")
                return None

            name = (await page.locator("h1").first.inner_text()).strip()

            category_text = fallback_category
            try:
                cat_el = page.locator('button[jsaction*="category"]').first
                text = (await cat_el.inner_text()).strip()
                if text:
                    category_text = text
            except Exception:
                pass

            address = "N/A"
            try:
                address = clean_icon_text(await page.locator('button[data-item-id="address"]').first.inner_text())
            except Exception:
                pass

            website = "No Website Listed"
            try:
                href_website = await page.locator('a[data-item-id="authority"]').first.get_attribute("href")
                if href_website:
                    website = href_website
            except Exception:
                pass

            phone = "N/A"
            try:
                phone_el = page.locator('button[data-item-id^="phone:tel:"]').first
                phone = clean_icon_text(await phone_el.inner_text())
            except Exception:
                pass

            await _random_sleep(DETAIL_PAUSE_RANGE)

            counter["done"] += 1
            log(f"[detail] {counter['done']}/{total} done ({time.monotonic() - listing_start:.1f}s) — {name[:50]}")

            listing = {
                "name": name or "Unknown",
                "address": address,
                "phone": phone,
                "website": website,
                "category": category_text,
                "fetched_at": datetime.utcnow().strftime("%Y-%m-%d %H:%M:%S"),
            }
            if on_result:
                on_result(listing)
            return listing
        finally:
            await page.close()


# ---------------------------------------------------------------------------
# ORCHESTRATION
# ---------------------------------------------------------------------------
async def run_scan(category: str, location: str, limit: int, on_result=None) -> tuple[list[dict], dict]:
    global _scan_start
    _scan_start = time.monotonic()
    log(f"[scan] starting: category='{category}' location='{location}' limit={limit}")

    center_lat, center_lng = await geocode_location(location)
    log(f"[scan] geocoded '{location}' -> ({center_lat:.5f}, {center_lng:.5f})")

    results: list[dict] = []
    diagnostics = {"tiles_used": 0, "rings_scanned": 0, "capped": False}

    async with async_playwright() as p:
        browser = await p.chromium.launch(
            headless=False,
            args=["--disable-blink-features=AutomationControlled"],
        )
        context = await browser.new_context(
            locale="en-US",
            user_agent=(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
            ),
            viewport={"width": 1366, "height": TILE_VIEWPORT_PX},
        )
        await context.route("**/*", lambda route: route.abort() 
        if route.request.resource_type in ["image", "stylesheet", "media", "font"] 
        else route.continue_()
    )

        try:
            hrefs, diagnostics = await collect_tiled_listings(context, category, location, center_lat, center_lng, limit)
            if not hrefs:
                raise HTTPException(status_code=404, detail=f"No businesses found for '{category}' near '{location}'.")

            log(f"[scan] collect phase done: {len(hrefs)} unique listings across "
                f"{diagnostics['tiles_used']} tiles / {diagnostics['rings_scanned']} rings — "
                f"starting detail scrape (concurrency={DETAIL_CONCURRENCY})")

            semaphore = asyncio.Semaphore(DETAIL_CONCURRENCY)
            counter = {"done": 0}
            results = []

            for i in range(0, len(hrefs), DETAIL_BATCH_SIZE):
                batch_hrefs = hrefs[i:i + DETAIL_BATCH_SIZE]
                
                log(f"[scan] Queuing batch of {len(batch_hrefs)} listings ({min(i + DETAIL_BATCH_SIZE, len(hrefs))}/{len(hrefs)})...")
                
                tasks = [
                    scrape_listing(context, href, category, semaphore, counter, len(hrefs), on_result)
                    for href in batch_hrefs
                ]
                
                batch_scraped = await asyncio.gather(*tasks)
                results.extend([listing for listing in batch_scraped if listing])
                
                await asyncio.sleep(0.5)

            log(f"[scan] finished: {len(results)}/{len(hrefs)} listings scraped successfully")

        finally:
            await browser.close()

    return results, diagnostics


@app.post("/api/scan")
async def scan_places(request: ScanRequest):
    search_category = request.category.strip() if request.category else "businesses"

    try:
        results, diagnostics = await run_scan(search_category, request.location, request.limit)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Scraping failed: {str(e)}")

    return {
        "results": results,
        "complete": len(results) >= request.limit and not diagnostics["capped"],
        "tiles_used": diagnostics["tiles_used"],
        "rings_scanned": diagnostics["rings_scanned"],
        "capped": diagnostics["capped"],
    }


JOBS: dict[str, dict] = {}
EMAIL_JOBS: dict[str, dict] = {}
SCAN_QUEUES: dict[int, asyncio.Queue] = {}
QUEUE_ORDERS: dict[int, list[str]] = {}
ACTIVE_WORKERS: set[int] = set()

# JOBS/EMAIL_JOBS are plain in-memory dicts that nothing ever removed entries
# from — every scan and email job ever run stayed in RAM for the life of the
# process, which is a slow leak that eventually degrades or OOMs this
# service. JOB_RETENTION_SECONDS controls how long a *finished* job's entry
# survives (long enough for Laravel to still poll/save it after completion,
# short enough not to accumulate forever); _cleanup_loop sweeps on a timer.
JOB_RETENTION_SECONDS = 30 * 60


async def _cleanup_loop():
    while True:
        await asyncio.sleep(5 * 60)
        now = time.time()

        for job_id in [jid for jid, job in JOBS.items()
                        if job.get("finished_at") and now - job["finished_at"] > JOB_RETENTION_SECONDS]:
            JOBS.pop(job_id, None)

        for job_id in [jid for jid, job in EMAIL_JOBS.items()
                        if job.get("finished_at") and now - job["finished_at"] > JOB_RETENTION_SECONDS]:
            EMAIL_JOBS.pop(job_id, None)

        # A member's queue/order entries are only ever created, never
        # dropped, even once fully drained — clear the empties so a member
        # who ran one scan a month ago doesn't keep a permanent (if tiny)
        # entry in these dicts forever.
        for member_id in [mid for mid, q in SCAN_QUEUES.items()
                           if q.empty() and mid not in ACTIVE_WORKERS]:
            SCAN_QUEUES.pop(member_id, None)
            QUEUE_ORDERS.pop(member_id, None)


@app.on_event("startup")
async def _start_cleanup_loop():
    asyncio.create_task(_cleanup_loop())


def get_or_create_queue(member_id: int) -> asyncio.Queue:
    if member_id not in SCAN_QUEUES:
        SCAN_QUEUES[member_id] = asyncio.Queue()
        QUEUE_ORDERS[member_id] = []
    return SCAN_QUEUES[member_id]

async def _run_job(job_id: str, category: str, location: str, limit: int):
    job = JOBS[job_id]

    def on_result(listing: dict):
        job["results"].append(listing)
        job["collected"] = len(job["results"])

    try:
        results, diagnostics = await run_scan(category, location, limit, on_result=on_result)
        job["diagnostics"] = diagnostics
        job["status"] = "done"
        job["complete"] = len(results) >= limit and not diagnostics["capped"]
    except HTTPException as e:
        job["status"] = "error"
        job["error"] = e.detail
    except Exception as e:
        job["status"] = "error"
        job["error"] = f"Scraping failed: {str(e)}"
    finally:
        job["finished_at"] = time.time()
async def scan_worker(member_id: int):
    """Runs one member's queued scans one at a time. Different members
    get their own worker, so one member's scans never wait behind
    another member's — but within one member's queue, nothing overlaps."""
    queue = SCAN_QUEUES[member_id]
    order = QUEUE_ORDERS[member_id]
    try:
        while not queue.empty():
            job_id, category, location, limit = await queue.get()
            if job_id in order:
                order.remove(job_id)
            JOBS[job_id]["status"] = "running"
            await _run_job(job_id, category, location, limit)
            queue.task_done()
    finally:
        ACTIVE_WORKERS.discard(member_id)


@app.post("/api/scan/start")
async def start_scan(request: ScanRequest):
    search_category = request.category.strip() if request.category else "businesses"
    job_id = uuid.uuid4().hex

    JOBS[job_id] = {
        "status": "queued",
        "results": [],
        "collected": 0,
        "expected": request.limit,
        "diagnostics": {},
        "complete": False,
        "error": None,
        "finished_at": None,
    }

    queue = get_or_create_queue(request.member_id)
    QUEUE_ORDERS[request.member_id].append(job_id)
    await queue.put((job_id, search_category, request.location, request.limit))

    if request.member_id not in ACTIVE_WORKERS:
        ACTIVE_WORKERS.add(request.member_id)
        asyncio.create_task(scan_worker(request.member_id))

    return {"job_id": job_id, "queue_position": len(QUEUE_ORDERS[request.member_id])}


@app.get("/api/scan/status/{job_id}")
async def scan_status(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Unknown job_id.")

    queue_position = None
    for order in QUEUE_ORDERS.values():
        if job_id in order:
            queue_position = order.index(job_id) + 1
            break

    return {
        "status": job["status"],
        "collected": job["collected"],
        "expected": job["expected"],
        "results": job["results"],
        "complete": job["complete"],
        "diagnostics": job["diagnostics"],
        "error": job["error"],
        "queue_position": queue_position,
    }


# ---------------------------------------------------------------------------
# BULK EMAIL SCRAPE — httpx + BeautifulSoup + Playwright JS Fallback
# ---------------------------------------------------------------------------
class EmailScrapeBusiness(BaseModel):
    id: int | str
    website: str = Field("No Website Listed")
    name: str | None = None
    location: str | None = "Lahore"


class EmailScrapeRequest(BaseModel):
    businesses: list[EmailScrapeBusiness] = Field(..., min_length=1)


def _looks_like_real_email(email: str) -> bool:
    domain = email.rsplit("@", 1)[-1].lower()
    if domain in EMAIL_DOMAIN_BLOCKLIST:
        return False
    if EMAIL_FILE_EXT_RE.search(email):
        return False
    return True


def decode_cloudflare_email(cf_encoded: str) -> str | None:
    try:
        r = int(cf_encoded[:2], 16)
        return "".join([chr(int(cf_encoded[i:i+2], 16) ^ r) for i in range(2, len(cf_encoded), 2)])
    except Exception:
        return None


async def _search_engine_dork_email(client: httpx.AsyncClient, business_name: str, location: str) -> str | None:
    if not business_name or business_name == "Unknown":
        return None
        
    query = f'"{business_name}" "{location}" email contact "@"'
    url = "https://html.duckduckgo.com/html/"
    
    try:
        response = await client.post(url, data={"q": query}, timeout=6.0)
        if response.status_code != 200:
            return None
            
        soup = BeautifulSoup(response.text, 'html.parser')
        snippets = soup.find_all('a', class_='result__snippet')
        combined_text = " ".join([s.get_text() for s in snippets])
        
        matches = EMAIL_RE.findall(combined_text)
        valid_emails = [e for e in matches if _looks_like_real_email(e)]
        
        if valid_emails:
            for e in valid_emails:
                if any(k in e.lower() for k in ['info', 'contact', 'hello', 'support', 'sales', 'admin', 'office']):
                    return e
            return valid_emails[0]
    except Exception:
        pass
        
    return None


def _extract_emails(html: str) -> list[str]:
    soup = BeautifulSoup(html, "html.parser")
    candidates: list[str] = []

    cf_tag = soup.find(class_=re.compile("__cf_email__", re.I))
    if cf_tag and cf_tag.has_attr("data-cfemail"):
        decoded = decode_cloudflare_email(cf_tag["data-cfemail"])
        if decoded:
            candidates.append(decoded)

    for a in soup.find_all("a", href=True):
        href = a["href"]
        if href.lower().startswith("mailto:"):
            addr = href.split(":", 1)[1].split("?")[0].strip()
            if addr:
                candidates.append(addr)

    candidates.extend(EMAIL_RE.findall(soup.get_text(" ")))

    seen: set[str] = set()
    deduped: list[str] = []
    for email in candidates:
        key = email.lower()
        if key in seen or not _looks_like_real_email(email):
            continue
        seen.add(key)
        deduped.append(email)

    return deduped
# --- Add near your other regex constants (e.g. next to EMAIL_RE) ---

# Matches common phone formats: (123) 456-7890, 123-456-7890, 123.456.7890,
# +1 123 456 7890, +44 20 1234 5678, etc. Deliberately permissive on
# separators/spacing since business sites format numbers inconsistently.
PHONE_RE = re.compile(
    r'(?:(?:\+|00)\d{1,3}[\s.-]?)?'          # optional country code
    r'(?:\(\d{1,4}\)[\s.-]?)?'               # optional area code in parens
    r'\d{2,4}[\s.-]?\d{2,4}[\s.-]?\d{2,4}(?:[\s.-]?\d{2,4})?'
)

# Filters out obvious false positives PHONE_RE will otherwise match:
# years, zip codes alone, sequences that are too short to be a real number.
def _looks_like_real_phone(raw: str) -> bool:
    digits = re.sub(r'\D', '', raw)
    if len(digits) < 7 or len(digits) > 15:
        return False
    # Reject all-same-digit junk like "0000000000"
    if len(set(digits)) == 1:
        return False
    return True


def _extract_phones(html: str) -> list[str]:
    soup = BeautifulSoup(html, "html.parser")
    candidates: list[str] = []

    # tel: links are the most reliable source — explicit and unambiguous
    for a in soup.find_all("a", href=True):
        href = a["href"]
        if href.lower().startswith("tel:"):
            raw = href.split(":", 1)[1].split("?")[0].strip()
            if raw:
                candidates.append(raw)

    # Fallback: regex over visible text (footer, contact page, etc.)
    text = soup.get_text(" ")
    candidates.extend(PHONE_RE.findall(text))

    seen: set[str] = set()
    deduped: list[str] = []
    for raw in candidates:
        cleaned = raw.strip()
        if not _looks_like_real_phone(cleaned):
            continue
        key = re.sub(r'\D', '', cleaned)  # dedupe on digits only
        if key in seen:
            continue
        seen.add(key)
        deduped.append(cleaned)

    return deduped


async def scrape_phone_for_site(website: str) -> list[str]:
    """Crawls a business's own site for a phone number: homepage + common
    contact/about paths, tel: links first then regex fallback. Mirrors the
    static-crawl tier of the email pipeline (no search-dork or Playwright
    fallback — phone numbers are less reliably indexed by search snippets,
    and this keeps the added request volume/risk minimal)."""
    if not website or "No Website Listed" in website or website in ("URL", "company.com"):
        return []

    base = website if website.startswith(("http://", "https://")) else f"https://{website}"
    parsed = urllib.parse.urlparse(base)
    if not parsed.netloc:
        return []

    variants = [
        f"{parsed.scheme}://{parsed.netloc}",
        f"https://www.{parsed.netloc}",
        f"http://www.{parsed.netloc}",
    ]

    headers = {"User-Agent": EMAIL_SCRAPE_USER_AGENT}
    async with httpx.AsyncClient(headers=headers, timeout=EMAIL_SCRAPE_TIMEOUT, follow_redirects=True) as client:
        for base_url in variants:
            for path in EMAIL_SCRAPE_PATHS:
                url = f"{base_url.rstrip('/')}/{path}" if path else base_url
                try:
                    response = await client.get(url)
                    if response.status_code >= 400:
                        continue
                    phones = _extract_phones(response.text)
                    if phones:
                        return phones
                except Exception:
                    continue

    return []
def _discover_contact_links(html: str, base_url: str) -> list[str]:
    soup = BeautifulSoup(html, "html.parser")

    keywords = [
        "contact",
        "about",
        "support",
        "reach",
        "touch",
        "location",
        "office",
    ]

    links = []

    for a in soup.find_all("a", href=True):
        href = a["href"].strip()

        text = a.get_text(" ", strip=True).lower()
        href_lower = href.lower()

        if any(k in text or k in href_lower for k in keywords):
            absolute = urllib.parse.urljoin(base_url, href)

            if absolute not in links:
                links.append(absolute)

    return links

async def _scrape_emails_with_playwright(website: str) -> list[str]:
    """Headless browser fallback for JavaScript-rendered Single Page Apps."""
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=False)
        context = await browser.new_context(user_agent=EMAIL_SCRAPE_USER_AGENT)
        page = await context.new_page()
        try:
            base = website if website.startswith(("http://", "https://")) else f"https://{website}"
            parsed = urllib.parse.urlparse(base)
            root = f"{parsed.scheme}://{parsed.netloc}" if parsed.netloc else base
            variants = [root, f"https://www.{parsed.netloc}", f"http://www.{parsed.netloc}"] if parsed.netloc else [base]

            for base_url in variants:
                for path in EMAIL_SCRAPE_PATHS:
                    url = f"{base_url.rstrip('/')}/{path}" if path else base_url
                    try:
                        await page.goto(url, timeout=10_000, wait_until="domcontentloaded")
                        content = await page.content()
                        emails = _extract_emails(content)
                        if emails:
                            return emails
                    except Exception:
                        continue
        finally:
            await browser.close()
    return []


async def _scrape_emails_for_site(
    client: httpx.AsyncClient,
    website: str,
    business_name: str = "",
    location: str = "",
) -> list[str]:
    # 1. Try static HTTPX crawling first
    if website and "No Website Listed" not in website:
        base = website if website.startswith(("http://", "https://")) else f"https://{website}"
        parsed = urllib.parse.urlparse(base)

        if parsed.netloc:
            root = f"{parsed.scheme}://{parsed.netloc}"
            variants = [
                root,
                f"https://www.{parsed.netloc}",
                f"http://www.{parsed.netloc}",
            ]

            for base_url in variants:
                try:
                    response = await client.get(
                        base_url,
                        timeout=EMAIL_SCRAPE_TIMEOUT,
                        follow_redirects=True,
                    )

                    if response.status_code >= 400:
                        continue

                    emails = _extract_emails(response.text)
                    if emails:
                        return emails

                    discovered_links = _discover_contact_links(response.text, base_url)

                    urls_to_visit = [
                        f"{base_url.rstrip('/')}/{path}" if path else base_url
                        for path in EMAIL_SCRAPE_PATHS
                    ]
                    urls_to_visit.extend(discovered_links)
                    urls_to_visit = list(dict.fromkeys(urls_to_visit))

                    for url in urls_to_visit:
                        try:
                            page_response = await client.get(
                                url,
                                timeout=EMAIL_SCRAPE_TIMEOUT,
                                follow_redirects=True,
                            )

                            if page_response.status_code >= 400:
                                continue

                            emails = _extract_emails(page_response.text)
                            if emails:
                                return emails
                        except Exception:
                            continue

                except Exception:
                    continue

    # 2. Search-engine fallback
    if business_name:
        fallback_email = await _search_engine_dork_email(
            client, business_name, location
        )
        if fallback_email:
            return [fallback_email]

    # 3. Playwright fallback
    if website and "No Website Listed" not in website:
        pw_emails = await _scrape_emails_with_playwright(website)
        if pw_emails:
            return pw_emails

    return []


async def _scrape_one_business(sem: asyncio.Semaphore, client: httpx.AsyncClient, biz: EmailScrapeBusiness) -> dict:
    async with sem:
        try:
            emails = await _scrape_emails_for_site(client, biz.website, biz.name or "", biz.location or "Lahore")
        except Exception as e:
            log(f"[email-scrape] {biz.website} -> error: {e}")
            return {"id": biz.id, "email": None, "emails": [], "status": "error"}

        if emails:
            return {"id": biz.id, "email": emails[0], "emails": emails, "status": "found"}
        return {"id": biz.id, "email": None, "emails": [], "status": "not_found"}



async def _run_email_job(job_id: str, businesses: list[EmailScrapeBusiness]):

    job = EMAIL_JOBS[job_id]

    headers = {
        "User-Agent": EMAIL_SCRAPE_USER_AGENT
    }

    sem = asyncio.Semaphore(EMAIL_SCRAPE_CONCURRENCY)

    try:
        async with httpx.AsyncClient(headers=headers) as client:

            total = len(businesses)

            for start in range(0, total, EMAIL_BATCH_SIZE):

                batch = businesses[start:start + EMAIL_BATCH_SIZE]

                log(
                    f"[email-job] Batch {(start // EMAIL_BATCH_SIZE)+1} "
                    f"({start+1}-{min(start+len(batch), total)}/{total})"
                )

                tasks = [
                    _scrape_one_business(
                        sem,
                        client,
                        biz
                    )
                    for biz in batch
                ]

                batch_results = await asyncio.gather(*tasks)

                job["results"].extend(batch_results)
                job["processed"] = len(job["results"])

                await asyncio.sleep(0.5)

        job["status"] = "done"
    except Exception as e:
        # Previously unhandled — any exception here (client setup, a bug in
        # a scrape call that escapes _scrape_one_business's own try/except,
        # etc.) left the job silently stuck on "running" forever, since
        # nothing ever set a terminal status. The frontend would then poll
        # it indefinitely with no way to know it had died.
        job["status"] = "error"
        job["error"] = f"Email scrape failed: {str(e)}"
    finally:
        job["finished_at"] = time.time()

@app.post("/api/email/start")
async def start_email_scrape(request: EmailScrapeRequest):

    job_id = uuid.uuid4().hex

    EMAIL_JOBS[job_id] = {
        "status": "running",
        "results": [],
        "processed": 0,
        "expected": len(request.businesses),
        "error": None,
        "finished_at": None,
    }

    asyncio.create_task(
        _run_email_job(job_id, request.businesses)
    )

    return {
        "job_id": job_id
    }


@app.get("/api/email/status/{job_id}")
async def email_status(job_id: str):

    job = EMAIL_JOBS.get(job_id)

    if not job:
        raise HTTPException(
            status_code=404,
            detail="Unknown email job."
        )

    return {
        "status": job["status"],
        "processed": job["processed"],
        "expected": job["expected"],
        "results": job["results"],
        "error": job["error"],
    }
# ---------------------------------------------------------------------------
# LINKEDIN EMPLOYEE SCRAPING (PLAYWRIGHT + COOKIE INJECTION)
# ---------------------------------------------------------------------------
# This function utilizes Playwright to navigate LinkedIn search results and extract
# employee names and titles. It requires a valid 'li_at' session cookie to bypass
# login screens and avoid immediate bot detection.
# WARNING: Using personal accounts can lead to permanent bans. Always use a 
# dummy/disposable account to retrieve the 'li_at' cookie.

# --- Session health tracking -------------------------------------------------
# When the li_at cookie dies (expires, or the account gets checkpointed/flagged),
# EVERY subsequent call would otherwise still spend up to NAV_TIMEOUT_MS launching
# a browser and navigating, just to fail the same way. Once we detect the dead
# session, we flip this flag so later calls fail instantly instead of repeating
# the same doomed navigation across an entire batch of companies.
LINKEDIN_URL_MARKERS = ("/checkpoint/", "/authwall", "/login", "uas/login")

_linkedin_status = {
    "dead": False,
    "reason": None,
    "since": None,       # ISO timestamp
    "company": None,     # which company's request first surfaced it
}


def _mark_linkedin_dead(reason: str, company_name: str):
    _linkedin_status["dead"] = True
    _linkedin_status["reason"] = reason
    _linkedin_status["since"] = datetime.utcnow().isoformat() + "Z"
    _linkedin_status["company"] = company_name
    log(f"[linkedin-scrape] SESSION MARKED DEAD ({reason}). "
        f"Skipping LinkedIn for subsequent companies until /api/linkedin/reset is called "
        f"or the cookie is refreshed.")


class LinkedInSessionDead(Exception):
    """Raised immediately (no browser launch) once the session is known dead."""
    pass


async def scrape_linkedin_employees(company_name: str, cookie_value: str) -> list[dict]:
    """
    Scrapes employee names and titles from LinkedIn for a given company.
    Requires a valid 'li_at' cookie string to bypass authentication.
    """
    if _linkedin_status["dead"]:
        raise LinkedInSessionDead(
            f"LinkedIn session already marked dead ({_linkedin_status['reason']}) "
            f"since {_linkedin_status['since']} — first seen on "
            f"'{_linkedin_status['company']}'. Skipping without launching a browser."
        )

    log(f"[linkedin-scrape]  Searching for {company_name} employees on LinkedIn...")
    
    async with async_playwright() as p:
        # Running in headless mode for server/backend compatibility. 
        # Change to headless=False during local debugging if you need to see the browser.
        browser = await p.chromium.launch(headless=True)
        context = await browser.new_context()

        # Inject Authentication Cookie to bypass the login screen
        cookies = [
            {
                "name": "li_at",
                "value": cookie_value,
                "domain": ".linkedin.com",
                "path": "/"
            }
        ]
        await context.add_cookies(cookies)

        page = await context.new_page()

        # Navigate to LinkedIn Search URL for people associated with the company
        search_url = f"https://www.linkedin.com/search/results/people/?keywords={urllib.parse.quote(company_name)}"
        log("[linkedin-scrape] Navigating to LinkedIn search results...")
        
        employees: list[dict] = []
        
        try:
            try:
                await page.goto(search_url, wait_until="domcontentloaded", timeout=NAV_TIMEOUT_MS)
            except Exception as goto_err:
                # ERR_TOO_MANY_REDIRECTS (and similar) means LinkedIn is bouncing
                # this cookie through its auth/checkpoint flow instead of serving
                # the page — i.e. the session is dead, not a transient network blip.
                if "ERR_TOO_MANY_REDIRECTS" in str(goto_err):
                    _mark_linkedin_dead("redirect_loop — cookie invalid/expired or account checkpointed", company_name)
                raise

            # Even when goto() succeeds without raising, LinkedIn may have
            # quietly landed us on a login/checkpoint page instead of the
            # search results — catch that case too.
            current_url = page.url
            if any(marker in current_url for marker in LINKEDIN_URL_MARKERS):
                _mark_linkedin_dead(f"redirected_to_auth_wall ({current_url})", company_name)
                raise LinkedInSessionDead(f"Landed on auth/checkpoint page: {current_url}")

            await page.wait_for_selector('a[href*="/in/"]', timeout=15000)
            # Pull structured data via JS: for each profile link, walk up to the
            # nearest <li> (or a fixed number of ancestors as fallback), then grab
            # the visible text lines inside that container. This survives LinkedIn
            # renaming/hashing its CSS classes, since we never reference a class name.
            raw_result = await page.evaluate("""
            () => {
                const links = Array.from(document.querySelectorAll('a[href*="/in/"]'));
                const seenHrefs = new Set();
                const seenNames = new Set();
                const results = [];
                let blurredCount = 0;

                // Matches connection-degree badges like "1st", "2nd", "3rd+",
                // with or without the leading bullet ("• 3rd+"), so they don't
                // get mistaken for the job title.
                const connectionDegreeRe = /^[•·]?\\s*(1st|2nd|3rd\\+?)$/i;

                for (const link of links) {
                    // Find the enclosing result card by climbing ancestors
                    // ONLY as long as the ancestor still contains exactly
                    // one profile link (this one). The moment climbing
                    // further would pull a second "/in/" link into the
                    // container, stop — this prevents two different
                    // people's cards from being merged into one container
                    // (which was causing lines[0] to always be the same
                    // first name, collapsing everyone into 1 result).
                    let container = link;
                    let parent = link.parentElement;
                    while (
                        parent &&
                        parent.tagName !== 'BODY' &&
                        parent.querySelectorAll('a[href*="/in/"]').length === 1
                    ) {
                        container = parent;
                        parent = parent.parentElement;
                    }

                    // De-dupe pass 1: multiple links (avatar + name) can point
                    // to the same profile within one card, and LinkedIn often
                    // appends different tracking query params to each
                    // occurrence of the same profile link — strip those
                    // before comparing.
                    const href = link.getAttribute('href').split('?')[0].split('#')[0];
                    if (seenHrefs.has(href)) continue;
                    seenHrefs.add(href);

                    // Collect distinct non-empty text lines within the card,
                    // in DOM order, skipping button/UI labels and connection
                    // degree badges.
                    const skipWords = new Set(['View', 'Follow', 'Connect', 'Message']);
                    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
                    const lines = [];
                    let node;
                    while ((node = walker.nextNode())) {
                        const text = node.textContent.trim();
                        if (!text || skipWords.has(text)) continue;
                        if (connectionDegreeRe.test(text)) continue;
                        if (lines.length === 0 || lines[lines.length - 1] !== text) {
                            lines.push(text);
                        }
                    }

                    if (lines.length === 0) continue;

                    const name = lines[0];
                    const title = lines.length > 1 ? lines[1] : 'Unknown Role';

                    if (name.includes('LinkedIn Member')) {
                        blurredCount++;
                        continue;
                    }

                    // TEMP DEBUG: capture every candidate before any dedupe
                    // so we can see exactly what's colliding.
                    if (!window.__rawCandidates) window.__rawCandidates = [];
                    window.__rawCandidates.push({ name, title, href });

                    // De-dupe pass 2: the SAME person can appear under two
                    // genuinely different hrefs — e.g. once as a real search
                    // result, once inside a "People also viewed"/suggested
                    // widget elsewhere on the page. Href-based dedupe alone
                    // can't catch that, so also dedupe on normalized name.
                    const normalizedName = name.trim().toLowerCase();
                    if (seenNames.has(normalizedName)) continue;
                    seenNames.add(normalizedName);

                    results.push({ name, title, href });
                }

                return {
                    employees: results,
                    totalCards: seenHrefs.size,
                    blurredCount: blurredCount,
                    rawCandidates: window.__rawCandidates || []
                };
            }
            """)

            employees = raw_result["employees"]
            total_cards = raw_result["totalCards"]
            blurred_count = raw_result["blurredCount"]
            raw_candidates = raw_result["rawCandidates"]

            log(f"[linkedin-scrape] Diagnostics for {company_name}: "
                f"total_cards={total_cards}, blurred_as_LinkedIn_Member={blurred_count}, "
                f"usable_named_results={len(employees)}")
            for i, c in enumerate(raw_candidates):
                log(f"[linkedin-scrape]   raw[{i}] name='{c['name']}' title='{c['title']}' href='{c['href']}'")
            if total_cards > 0 and blurred_count / total_cards > 0.5:
                log(f"[linkedin-scrape] WARNING: over half of results are blurred — "
                    f"this looks like LinkedIn's Commercial Use Limit, not a scraping bug")

            # --- Visit individual profile pages for richer detail ---
            # Search-result cards only give name + headline/title. Opening the
            # actual /in/<slug> page gets a bit more (location, about summary)
            # at the cost of one extra page load per person — capped and
            # throttled since this is the highest-risk part of the whole flow.
            visit_count = min(len(employees), LINKEDIN_PROFILE_VISIT_LIMIT)
            for i in range(visit_count):
                emp = employees[i]
                href = emp.get("href")
                if not href:
                    continue
                profile_url = href if href.startswith("http") else f"https://www.linkedin.com{href}"
                try:
                    await page.goto(profile_url, wait_until="domcontentloaded", timeout=NAV_TIMEOUT_MS)

                    current_url = page.url
                    if any(marker in current_url for marker in LINKEDIN_URL_MARKERS):
                        _mark_linkedin_dead(
                            f"redirected_to_auth_wall on profile visit ({current_url})", company_name
                        )
                        log(f"[linkedin-scrape] Stopping profile visits for {company_name} — session went dead.")
                        break

                    profile_detail = await page.evaluate("""
                    () => {
                        const getText = (sel) => {
                            const el = document.querySelector(sel);
                            return el ? el.textContent.trim() : null;
                        };
                        return {
                            location: getText('.text-body-small.inline.t-black--light.break-words'),
                            about: getText('#about ~ * .inline-show-more-text, #about ~ * span[aria-hidden="true"]'),
                        };
                    }
                    """)
                    emp["location"] = profile_detail.get("location")
                    emp["about"] = profile_detail.get("about")
                    log(f"[linkedin-scrape] Visited profile for '{emp['name']}' "
                        f"(location={emp['location']!r})")
                except Exception as e:
                    log(f"[linkedin-scrape] Failed to load profile for '{emp.get('name')}': {e}")

                await _random_sleep(LINKEDIN_PROFILE_PAUSE_RANGE)

            # Drop href before returning — it's internal to this function,
            # callers only expect name/title(+location/about).
            for emp in employees:
                emp.pop("href", None)

            log(f"[linkedin-scrape] Successfully scraped {len(employees)} profiles for {company_name} "
                f"({visit_count} with full profile detail)")

        except Exception as e:
            log(f"[linkedin-scrape] Error finding LinkedIn results for {company_name}: {e}")
        finally:
            await browser.close()

        return employees
# ---------------------------------------------------------------------------
# ENRICHMENT MODELS & ENDPOINT (100% FREE ROUTE)
# ---------------------------------------------------------------------------
class EnrichmentRequest(BaseModel):
    name: str
    website: str | None = None
    domain: str | None = None
    # Already collected during the original Google Maps scan — passing these
    # through lets /extract-leads fall back to known-good data instead of
    # coming up empty when the company website has no scrapable contact info.
    maps_phone: str | None = None      # e.g. the "phone" field from scrape_listing
    location: str | None = None        # city/state — improves the email search-dork fallback

async def scrape_real_emails_for_domain(domain: str) -> list[str]:
    """Asynchronously fetches public emails from the company website."""
    found_emails = set()
    if not domain or domain == "No Website Listed" or domain == "URL":
        return list(found_emails)
        
    clean_domain = domain.replace("https://", "").replace("http://", "").split("/")[0]
    headers = {"User-Agent": EMAIL_SCRAPE_USER_AGENT}
    
    async with httpx.AsyncClient(headers=headers, timeout=EMAIL_SCRAPE_TIMEOUT, follow_redirects=True) as client:
        for path in EMAIL_SCRAPE_PATHS:
            url = f"https://{clean_domain}/{path}" if path else f"https://{clean_domain}/"
            try:
                response = await client.get(url)
                if response.status_code == 200:
                    soup = BeautifulSoup(response.text, 'html.parser')
                    # Extract via mailto: links
                    for a in soup.find_all('a', href=True):
                        href = a['href']
                        if href.startswith('mailto:'):
                            raw_email = href.replace('mailto:', '').split('?')[0].strip().lower()
                            if EMAIL_RE.match(raw_email) and raw_email.split('@')[-1] not in EMAIL_DOMAIN_BLOCKLIST:
                                found_emails.add(raw_email)
                    # Extract via raw text matching
                    matches = EMAIL_RE.findall(soup.get_text())
                    for raw_email in matches:
                        raw_email = raw_email.lower().strip()
                        if raw_email.split('@')[-1] not in EMAIL_DOMAIN_BLOCKLIST:
                            found_emails.add(raw_email)
            except Exception:
                continue
                
    return list(found_emails)


# ---------------------------------------------------------------------------
# WORK-EMAIL PATTERN GUESSING + BEST-EFFORT VERIFICATION
# ---------------------------------------------------------------------------
# We deliberately only guess a person's WORK email at the company we're
# already researching (name + company domain) — never a personal email.
# Looking up someone's personal email by name, on LinkedIn or via a Google
# search, isn't something this scrapes for: it's not publicly available in
# any legitimate way, and pursuing it turns a business-lead tool into a
# lookup on a private individual.
NAME_SUFFIX_RE = re.compile(
    r',?\s*(Esq\.?|Jr\.?|Sr\.?|II|III|IV|Ph\.?D\.?|MD|CPA|MBA)\s*$', re.IGNORECASE
)
BAD_EMAIL_DOMAINS_FOR_GUESSING = {"company.com", None, ""}


def _split_name_for_email(full_name: str) -> tuple[str, str] | None:
    """Best-effort first/last name split for building email guesses.
    Strips trailing credentials (", Esq.", "Jr.", etc.) and single-letter
    middle initials, then takes the first and last remaining tokens."""
    if not full_name:
        return None
    cleaned = NAME_SUFFIX_RE.sub('', full_name).strip()
    tokens = [t for t in cleaned.split() if not re.fullmatch(r"[A-Za-z]\.?", t)]
    if len(tokens) < 2:
        return None
    first = re.sub(r'[^A-Za-z]', '', tokens[0]).lower()
    last = re.sub(r'[^A-Za-z]', '', tokens[-1]).lower()
    if not first or not last:
        return None
    return first, last


def generate_email_candidates(full_name: str, domain: str | None) -> list[str]:
    """Common corporate email patterns, most-likely first. This is a guess,
    not a scrape — nothing here confirms the address actually exists."""
    if not domain or domain in BAD_EMAIL_DOMAINS_FOR_GUESSING:
        return []
    split = _split_name_for_email(full_name)
    if not split:
        return []
    first, last = split
    candidates = [
        f"{first}.{last}@{domain}",
        f"{first[0]}{last}@{domain}",
        f"{first}@{domain}",
        f"{first}{last}@{domain}",
        f"{first}_{last}@{domain}",
        f"{last}.{first}@{domain}",
    ]
    seen: set[str] = set()
    deduped = []
    for c in candidates:
        if c not in seen:
            seen.add(c)
            deduped.append(c)
    return deduped


# Per-domain cache so one blocked/catch-all domain doesn't cost every
# employee at that company a slow, doomed SMTP round trip.
# Per-domain cache so one blocked/catch-all domain doesn't cost every
# employee at that company a slow, doomed SMTP round trip.
_smtp_domain_status: dict[str, str] = {}   # domain -> "ok" | "unreachable" | "catchall"
_smtp_domain_locks: dict[str, asyncio.Lock] = {}  # one lock per domain, prevents concurrent
                                                    # employees at the same company from all
                                                    # redundantly re-probing "is this catch-all?"


def _get_domain_lock(domain: str) -> asyncio.Lock:
    if domain not in _smtp_domain_locks:
        _smtp_domain_locks[domain] = asyncio.Lock()
    return _smtp_domain_locks[domain]


async def _resolve_mx_hosts(domain: str) -> list[str]:
    try:
        import dns.resolver  # requires `pip install dnspython`
    except ImportError:
        log("[email-verify] dnspython not installed — skipping SMTP verification "
            "(pip install dnspython to enable it)")
        return []
    loop = asyncio.get_event_loop()
    try:
        answers = await loop.run_in_executor(None, dns.resolver.resolve, domain, "MX")
        return [str(r.exchange).rstrip('.') for r in sorted(answers, key=lambda r: r.preference)]
    except Exception:
        return []


def _smtp_check_sync(mx_host: str, email: str) -> bool | None:
    """True = mail server accepted the address, False = explicitly rejected,
    None = inconclusive (timeout, connection refused, greylisting, etc.).
    Never actually sends anything — this is just a RCPT TO probe."""
    import smtplib
    try:
        with smtplib.SMTP(mx_host, 25, timeout=6) as smtp:
            smtp.helo("verify.example.com")
            smtp.mail("verify@example.com")
            code, _ = smtp.rcpt(email)
            return code == 250
    except Exception:
        return None


async def verify_email_pattern(candidates: list[str], domain: str) -> tuple[str | None, bool]:
    """Tries to confirm one of the guessed addresses actually exists via
    SMTP. Returns (best_guess_or_verified_email, was_verified).

    Best-effort only: many networks/hosts block outbound port 25 entirely
    (common on residential ISPs and some cloud providers), and many mail
    servers accept-then-bounce (greylisting) rather than rejecting at RCPT
    time — both show up as inconclusive here, not as confirmation either
    way. A "catch-all" domain (accepts any address) is detected and treated
    as unverifiable rather than falsely marking every guess as good.

    Safe to call concurrently for multiple employees at the same company —
    the domain-level lock ensures only one task actually performs the
    "is this catch-all?" probe; everyone else reuses its result."""
    if not candidates:
        return None, False

    status = _smtp_domain_status.get(domain)
    if status in ("unreachable", "catchall"):
        return candidates[0], False

    async with _get_domain_lock(domain):
        # Re-check — another concurrent task may have just finished probing
        # this domain while we were waiting for the lock.
        status = _smtp_domain_status.get(domain)
        if status in ("unreachable", "catchall"):
            return candidates[0], False

        if status != "ok":
            mx_hosts = await _resolve_mx_hosts(domain)
            if not mx_hosts:
                _smtp_domain_status[domain] = "unreachable"
                return candidates[0], False

            mx_host = mx_hosts[0]
            _smtp_domain_status[f"{domain}_mx"] = mx_host
            loop = asyncio.get_event_loop()

            bogus = f"nonexistent-{uuid.uuid4().hex[:10]}@{domain}"
            bogus_result = await loop.run_in_executor(None, _smtp_check_sync, mx_host, bogus)

            if bogus_result is None:
                _smtp_domain_status[domain] = "unreachable"
                return candidates[0], False
            if bogus_result is True:
                _smtp_domain_status[domain] = "catchall"
                return candidates[0], False

            _smtp_domain_status[domain] = "ok"

    mx_host = _smtp_domain_status.get(f"{domain}_mx")
    if not mx_host:
        return candidates[0], False

    loop = asyncio.get_event_loop()
    for candidate in candidates[:2]:   # trimmed from 3 — cuts worst-case further
        result = await loop.run_in_executor(None, _smtp_check_sync, mx_host, candidate)
        if result is True:
            return candidate, True

    return candidates[0], False


# GATEKEEPER: Yeh ensure karega ke ek waqt mein sirf 1 browser chale
linkedin_semaphore = asyncio.Semaphore(1) 

@app.post("/extract-leads")
async def extract_leads(data: EnrichmentRequest):
    company_name = data.name
    website = data.website
    domain = data.domain
    leads = []

    if not domain or domain == "No Website Listed" or domain == "URL":
        clean_slug = "".join([c for c in company_name.lower() if c.isalnum()])[:15]
        domain = f"{clean_slug}.com" if clean_slug else "company.com"
    else:
        domain = domain.replace("https://", "").replace("http://", "").split("/")[0]

    site_for_scrape = website if website and "No Website Listed" not in website else domain

    headers = {"User-Agent": EMAIL_SCRAPE_USER_AGENT}
    async with httpx.AsyncClient(headers=headers) as client:
        scraped_emails = await _scrape_emails_for_site(
            client,
            site_for_scrape,
            business_name=company_name,
            location=data.location or "",
        )
    primary_email = scraped_emails[0] if scraped_emails else "Email Not found"
    log(f"[email-scrape] site='{site_for_scrape}' found={scraped_emails}")

    scraped_phones = await scrape_phone_for_site(site_for_scrape)
    if scraped_phones:
        primary_phone = scraped_phones[0]
        log(f"[phone-scrape] site='{site_for_scrape}' found={scraped_phones}")
    elif data.maps_phone and _looks_like_real_phone(data.maps_phone):
        # Website had nothing scrapable — fall back to the phone number
        # already captured straight off the Google Maps listing itself.
        primary_phone = data.maps_phone
        log(f"[phone-scrape] site='{site_for_scrape}' found nothing — "
            f"using maps_phone fallback: {primary_phone}")
    else:
        primary_phone = "Phone Not found"
        log(f"[phone-scrape] site='{site_for_scrape}' found=[] and no usable maps_phone fallback")

    cookie_val = os.getenv("MY_LINKEDIN_COOKIE")
    if cookie_val:
        try:
            # 🛑 SEMAPHORE APPLIED: Agar 50 requests ikhthi aayengi, toh 49 wait karengi jab tak pehli complete na ho
            async with linkedin_semaphore:
                linkedin_employees = await scrape_linkedin_employees(company_name, cookie_val)

                # Verify all employees' emails CONCURRENTLY instead of one at
                # a time — this was the main cause of enrichment requests
                # taking 3-4+ minutes and timing out on the Laravel side.
                # Bounded by a semaphore so we don't open too many SMTP
                # connections to the same mail server at once.
                smtp_semaphore = asyncio.Semaphore(5)

                async def _verify_one_employee(emp: dict) -> dict:
                    candidates = generate_email_candidates(emp["name"], domain)
                    if candidates:
                        async with smtp_semaphore:
                            guessed_email, verified = await verify_email_pattern(candidates, domain)
                    else:
                        guessed_email, verified = (None, False)

                    if guessed_email:
                        emp_email = guessed_email
                        email_label = "Verified" if verified else "Pattern-Matched (Unverified)"
                    else:
                        emp_email = None
                        email_label = None

                    return {
                        "name": emp["name"],
                        "title": emp["title"],
                        "location": emp.get("location"),
                        "about": emp.get("about"),
                        "email": emp_email,
                        "email_label": email_label,
                        # NOT this person's personal number — that isn't
                        # publicly scrapable (LinkedIn only shares it with
                        # the profile owner's connections, if they added one
                        # at all). primary_phone is the company's own
                        # switchboard/contact number, so we don't stamp it
                        # onto every individual as if it were theirs. It's
                        # still returned once at the top level as
                        # "business_phone" for anyone who wants to show it
                        # at the company level instead.
                        "phone": None,
                        "source": "LinkedIn Verified"
                    }

                if linkedin_employees:
                    verified_leads = await asyncio.gather(
                        *[_verify_one_employee(emp) for emp in linkedin_employees]
                    )
                    leads.extend(verified_leads)
        except LinkedInSessionDead as e:
            # Session already known dead (redirect loop / checkpoint) — this
            # is not a fresh error, just the fast-skip path kicking in.
            # Falls through to the pattern-matched fallback below.
            log(f"[linkedin-scrape] Skipped for '{company_name}' — session dead: {e}")
        except Exception as e:
            log(f"LinkedIn scrape error in /extract-leads: {e}")

    if not leads:
        base_company = company_name.split('-')[0].split(',')[0].strip()
        leads.append({
            "name": f"{base_company} Executive",
            "title": "Not found",
            "email": primary_email,
            "phone": primary_phone,
            "source": "Pattern-Matched Fallback"
        })

    return {
        "leads": leads,
        # Company-level contact info, returned once — not duplicated onto
        # every individual lead. Use this for a "Company Phone"/"Company
        # Email" column rather than implying it's any one person's own.
        "business_phone": primary_phone,
        "business_email": primary_email,
    }


# ---------------------------------------------------------------------------
# LINKEDIN SESSION STATUS / RESET
# ---------------------------------------------------------------------------
@app.get("/api/linkedin/status")
def linkedin_status():
    """Check whether the LinkedIn session has been marked dead (redirect loop /
    checkpoint), and since when. Use this to confirm the failure mode before
    digging through logs."""
    return _linkedin_status


@app.post("/api/linkedin/reset")
def linkedin_reset():
    """Clear the dead-session flag so scraping resumes on the next call.

    Call this AFTER you've actually fixed the underlying problem — e.g. put a
    fresh li_at cookie in the .env file — otherwise the very next company will
    just hit the same redirect loop and re-mark it dead. This also reloads
    the .env file so an updated MY_LINKEDIN_COOKIE is picked up without a full
    server restart.
    """
    was_dead = _linkedin_status["dead"]
    previous_reason = _linkedin_status["reason"]

    load_dotenv(dotenv_path="../scoutline/.env", override=True)

    _linkedin_status["dead"] = False
    _linkedin_status["reason"] = None
    _linkedin_status["since"] = None
    _linkedin_status["company"] = None

    log("[linkedin-scrape] Session status manually reset via /api/linkedin/reset.")
    return {
        "reset": True,
        "was_dead": was_dead,
        "previous_reason": previous_reason,
        "cookie_present": bool(os.getenv("MY_LINKEDIN_COOKIE")),
    }