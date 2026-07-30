<?php

namespace App\Http\Controllers;

use Illuminate\Support\Facades\Auth;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Http;
use App\Models\Business;
use App\Models\RecentSearch;
use Illuminate\Support\Facades\Cache;
class LeadScanController extends Controller
{
    // How long a job stays reachable after the last time anyone actually
    // polled it. Refreshed on every poll (see checkStatus), so a scan that's
    // genuinely being watched never expires mid-run no matter how long it
    // takes — this only counts down once nobody is polling anymore, which is
    // the actual "abandoned" case.
    const JOB_TTL_MINUTES = 20;

    private function activeJobsKey($memberId)
    {
        return "active_jobs:{$memberId}";
    }

    // Registers a job in the member's index so /scan/active can tell the
    // frontend "you have this running" after a reload, instead of the tab's
    // only record of it being in-memory JS state that dies on close.
    private function registerActiveJob($memberId, $jobId, $category, $location)
    {
        $key = $this->activeJobsKey($memberId);
        $jobs = Cache::get($key, []);
        $jobs[$jobId] = [
            'category'   => $category,
            'location'   => $location,
            'updated_at' => now()->toDateTimeString(),
        ];
        Cache::put($key, $jobs, now()->addMinutes(self::JOB_TTL_MINUTES));
    }

    // Called on every non-terminal poll. Bumps this job's entry (and the
    // whole index's TTL) forward so an actively-watched job can't fall out
    // of the index — or out of its lock — while it's still running.
    private function touchActiveJob($memberId, $jobId)
    {
        $key = $this->activeJobsKey($memberId);
        $jobs = Cache::get($key, []);
        if (isset($jobs[$jobId])) {
            $jobs[$jobId]['updated_at'] = now()->toDateTimeString();
            Cache::put($key, $jobs, now()->addMinutes(self::JOB_TTL_MINUTES));
        }
    }

    private function removeActiveJob($memberId, $jobId)
    {
        $key = $this->activeJobsKey($memberId);
        $jobs = Cache::get($key, []);
        if (isset($jobs[$jobId])) {
            unset($jobs[$jobId]);
            Cache::put($key, $jobs, now()->addMinutes(self::JOB_TTL_MINUTES));
        }
    }

    // GET /scan/active — lets the frontend ask "what's still running or
    // queued for me?" on page load, instead of only ever finding out via a
    // manual resubmit of the exact same search. Order matches submission
    // order (PHP arrays preserve insertion order), so the first entry is
    // whichever job the frontend should treat as primary.
    public function activeJobs()
    {
        $memberId = Auth::id();
        $jobs = Cache::get($this->activeJobsKey($memberId), []);

        $result = [];
        foreach ($jobs as $jobId => $meta) {
            $result[] = array_merge(['job_id' => $jobId], $meta);
        }

        return response()->json(['jobs' => $result]);
    }

     // Returns user's recent searches or most searched categories.
    public function history(Request $request)
    {
        if ($request->boolean('mine')) {
            $searches = RecentSearch::where('member_id', Auth::id())
                ->latest()
                ->take(20)
                ->get(['id', 'category', 'location', 'results']);
 
            return response()->json([
                'mode' => 'mine',
                'searches' => $searches,
            ]);
        }
 
        $categories = RecentSearch::mostSearchedCategories();
 
        return response()->json([
            'mode' => 'popular',
            'categories' => $categories,
        ]);
    }

    // Main method to scan businesses from Google Maps via Python service.
    //Implements caching logic, saves to database, updates session and RecentSearch.
// 1. Start the Scan
    public function startScan(Request $request)
    {
        $validated = $request->validate([
            'category' => 'nullable|string',
            'location' => 'required|string',
            'limit' => 'nullable|integer|min:1',
        ]);

        $limit = $validated['limit'] ?? 20;
        $memberId = Auth::id();
        // DEDUPLICATION: Check existing cache
        $existing = RecentSearch::where('member_id', Auth::id())
                                    ->where('category', $validated['category'])
                                    ->where('location', $validated['location'])
                                    ->latest()
                                    ->first();

        $cacheHasAllIds = $existing && !empty($existing->results)
            && collect($existing->results)->every(fn ($lead) => !empty($lead['id'] ?? null));

        if ($existing && $cacheHasAllIds && count($existing->results) >= $limit) {
            $results = array_slice($existing->results, 0, $limit);
            
            // Return cached response immediately so JS skips polling
            return response()->json([
                'cached' => true,
                'results' => $results
            ]);
        }
        $lockKey = "scanning:{$memberId}:{$validated['category']}:{$validated['location']}";
        if (Cache::has($lockKey)) {
            // Instead of just blocking the resubmit, check whether we know
            // which job owns this lock. If we do, hand that job_id back so
            // the frontend can resume polling it — this is what actually
            // matters if the user's browser closed mid-scan: the Python job
            // may still be running (or may have already finished with
            // results sitting unclaimed), and without this the only way to
            // ever see those results is to wait out the full lock TTL.
            $activeJobId = Cache::get("active_job:{$lockKey}");
            if ($activeJobId) {
                $this->touchActiveJob($memberId, $activeJobId);
                return response()->json([
                    'job_id' => $activeJobId,
                    'resuming' => true,
                ]);
            }

            return response()->json(['error' => 'This exact search is already running.'], 409);
        }
        Cache::put($lockKey, true, now()->addMinutes(self::JOB_TTL_MINUTES));
        // FRESH SCAN: Call Python service
        $pythonUrl = env('FASTAPI_URL', 'http://127.0.0.1:8001');

        try {
            $response = Http::post("{$pythonUrl}/api/scan/start", [
                'category' => !empty($validated['category']) ? $validated['category'] : 'businesses',
                'location' => $validated['location'],
                'limit' => $limit,
                'member_id' => Auth::id(),
            ]);

            if ($response->successful()) {
                $jobId = $response->json()['job_id'];

                // Remember which lock belongs to this job so checkStatus can
                // release it server-side the moment the job finishes — this
                // doesn't depend on the frontend tab staying open, unlike the
                // explicit /scan/release-lock call the JS makes on success.
                Cache::put("job_lock:{$jobId}", $lockKey, now()->addMinutes(self::JOB_TTL_MINUTES));

                // Reverse mapping: lets a resubmit of the same search find
                // and reconnect to this job instead of just bouncing off
                // the lock (see the resuming check above).
                Cache::put("active_job:{$lockKey}", $jobId, now()->addMinutes(self::JOB_TTL_MINUTES));

                $this->registerActiveJob($memberId, $jobId, $validated['category'] ?? '', $validated['location']);

                return response()->json([
                    'job_id' => $jobId
                ]);
            }

            return response()->json(['error' => 'Failed to start Python engine.'], 500);
        } catch (\Exception $e) {
            return response()->json(['error' => 'Connection exception: ' . $e->getMessage()], 500);
        }
    }

    // 2. Poll Python for Live Status
    public function checkStatus($jobId)
    {
        $pythonUrl = env('FASTAPI_URL', 'http://127.0.0.1:8001');
        $memberId = Auth::id();

        // Ownership check: job_lock's value is the lockKey this job was
        // created under, which embeds the owning member_id
        // ("scanning:{memberId}:..."). job_id is an unguessable uuid4, so
        // the practical risk is low, but there was previously no check at
        // all — any authenticated user polling another member's job_id
        // would get their live results back. Only enforced while the lock
        // still exists (i.e. job hasn't finished); that's also the only
        // window where there's anything sensitive to see.
        $ownerLockKey = Cache::get("job_lock:{$jobId}");
        if ($ownerLockKey && !str_starts_with($ownerLockKey, "scanning:{$memberId}:")) {
            return response()->json(['error' => 'Scan session no longer exists.'], 404);
        }

        try {
            $response = Http::get("{$pythonUrl}/api/scan/status/{$jobId}");

            if ($response->status() === 404) {
                // The job genuinely doesn't exist in Python's memory anymore
                // — most commonly because the FastAPI process restarted
                // (JOBS is a plain in-memory dict, wiped on every reload)
                // since this job_id was issued. This is NOT the same as a
                // connection failure, so don't mask it as one: pass the 404
                // through so the frontend's existing "Scan session lost"
                // handling actually fires instead of a misleading 500.
                $lockKey = Cache::pull("job_lock:{$jobId}");
                if ($lockKey) {
                    Cache::forget($lockKey);
                    Cache::forget("active_job:{$lockKey}");
                }
                $this->removeActiveJob($memberId, $jobId);
                return response()->json(['error' => 'Scan session no longer exists.'], 404);
            }

            if ($response->failed()) {
                return response()->json(['error' => 'Engine disconnected.'], 500);
            }

            $statusData = $response->json();

            // Release the scan lock the moment we see a terminal status —
            // this fires whenever ANYTHING polls this endpoint (this tab,
            // a different tab, a page reload), not just the one tab that
            // happened to be open when the scan started. That's what makes
            // it a real fix for orphaned locks instead of just another copy
            // of the same "hope the frontend calls release-lock" pattern.
            $finishedStatuses = ['done', 'completed', 'error'];
            if (in_array($statusData['status'] ?? null, $finishedStatuses) || ($statusData['isFinished'] ?? false)) {
                $lockKey = Cache::pull("job_lock:{$jobId}");
                if ($lockKey) {
                    Cache::forget($lockKey);
                    Cache::forget("active_job:{$lockKey}");
                }
                $this->removeActiveJob($memberId, $jobId);
            } else {
                // Still running/queued and someone is actually watching it —
                // slide every TTL tied to this job forward instead of
                // letting the original fixed 15-20 min window expire out
                // from under a scan that's simply taking a while (e.g. sat
                // in the queue behind others, or a big tile-based scan).
                if ($ownerLockKey) {
                    Cache::put($ownerLockKey, true, now()->addMinutes(self::JOB_TTL_MINUTES));
                    Cache::put("job_lock:{$jobId}", $ownerLockKey, now()->addMinutes(self::JOB_TTL_MINUTES));
                    Cache::put("active_job:{$ownerLockKey}", $jobId, now()->addMinutes(self::JOB_TTL_MINUTES));
                }
                $this->touchActiveJob($memberId, $jobId);
            }

            return response()->json($statusData);
        } catch (\Exception $e) {
            return response()->json(['error' => 'Connection error: ' . $e->getMessage()], 500);
        }
    }

    // 3. Save Final Results to DB
    public function saveResults(Request $request)
    {
        $validated = $request->validate([
            'category' => 'nullable|string',
            'location' => 'required|string',
            'limit' => 'nullable|integer',
            'results' => 'required|array'
            
        ]);

        $results = $validated['results'];
        $memberId = Auth::id(); 
        $category = !empty($validated['category']) ? $validated['category'] : 'businesses';

        foreach ($results as &$lead) {
            $lead['fetched_at'] = $lead['fetched_at'] ?? now()->toDateTimeString();
            $business = Business::firstOrCreate(
                ['member_id' => $memberId, 'name' => $lead['name'], 'address' => $lead['address']],
                [
                    'category'   => $lead['category'],
                    'phone'      => $lead['phone'],
                    'website'    => $lead['website'],
                    'fetched_at' => $lead['fetched_at'],
                ]
            );
            $lead['id'] = $business->id;

            // Business already exists and was previously enriched — carry
            // the email forward instead of showing it as blank until the
            // user re-runs Fetch Emails for a business we already have.
            if (!empty($business->email)) {
                $lead['email'] = $business->email;
                $lead['email_status'] = 'found';
            }
        }
        unset($lead); 

        RecentSearch::create([
            'member_id' => $memberId,
            'category'  => $category, 
            'location'  => $validated['location'],
            'results'   => $results,
        ]);

        // Update session state
        session([
            'results'       => $results,
            'last_category' => $category,
            'last_location' => $validated['location'],
            'last_limit'    => $validated['limit'] ?? 20,
        ]);
        session()->save();

        return response()->json(['success' => true, 'results' => $results]);
    }
    // Business Deletion
   // Deletes a business from the database, updates session and all RecentSearch records. 

    public function destroyBusiness($businessId) {
        // 1. Delete from DB
        $business = Business::where('member_id', auth()->id())->findOrFail($businessId);
        $business->delete();

        // 2. Update the session 
        $results = session('results', []);
        $updatedResults = array_values(array_filter($results, function ($item) use ($businessId) {
            return ($item['id'] ?? null) != $businessId;
        }));
        session(['results' => $updatedResults]);

        // 3. Update the RecentSearch cache
        $recentSearches = RecentSearch::where('member_id', auth()->id())->get();
        foreach ($recentSearches as $search) {
            $search->results = array_values(array_filter($search->results, function ($item) use ($businessId) {
                return ($item['id'] ?? null) != $businessId;
            }));
            $search->save();
        }
        return response()->json(['success' => true]);
    }

    // Update Business
    public function updateBusiness(Request $request, $id)
    {
        $validated = $request->validate([
            'name' => 'required|string|max:255',
            'address' => 'required|string|max:255',
            'phone' => 'nullable|string|max:50',
            'website' => 'nullable|string|max:255',
            'email' => 'nullable|email|max:255',
        ]);

        $memberId = Auth::id();
        $business = Business::where('member_id', $memberId)->findOrFail($id);
        $business->update($validated);

        // Patch session('results') — same reasoning as destroyBusiness() and
        // saveEmailResults(): without this, a refresh reverts the row to
        // whatever was cached at scan time, since session('results') is
        // never re-derived from the businesses table.
        $sessionResults = session('results', []);
        foreach ($sessionResults as &$lead) {
            if (($lead['id'] ?? null) == $id) {
                $lead['name']    = $business->name;
                $lead['address'] = $business->address;
                $lead['phone']   = $business->phone;
                $lead['website'] = $business->website;
                $lead['email']   = $business->email;
            }
        }
        unset($lead);
        session(['results' => $sessionResults]);

        // Patch RecentSearch history snapshots too, so reopening this search
        // later from the sidebar shows the edit instead of the stale value.
        $recentSearches = RecentSearch::where('member_id', $memberId)->get();
        foreach ($recentSearches as $search) {
            $searchChanged = false;
            $searchResults = $search->results ?? [];
            foreach ($searchResults as &$lead) {
                if (($lead['id'] ?? null) == $id) {
                    $lead['name']    = $business->name;
                    $lead['address'] = $business->address;
                    $lead['phone']   = $business->phone;
                    $lead['website'] = $business->website;
                    $lead['email']   = $business->email;
                    $searchChanged = true;
                }
            }
            unset($lead);
            if ($searchChanged) {
                $search->results = $searchResults;
                $search->save();
            }
        }

        return response()->json(['success' => true, 'business' => $business]);
    }

    // 1. Start Email Job on Python Engine
    public function startEmailScan(Request $request)
    {
        $validated = $request->validate([
            'ids'   => 'required|array|min:1',
            'ids.*' => 'integer',
        ]);

        $memberId = Auth::id();

        $businesses = Business::where('member_id', $memberId)
            ->whereIn('id', $validated['ids'])
            ->get(['id', 'name', 'address', 'website', 'email']);

        if ($businesses->isEmpty()) {
            return response()->json(['error' => 'No valid businesses found.'], 404);
        }

        // Skip re-scraping anything we already have an email for. DB is the
        // source of truth here (kept live by saveEmailLiveResults) — the
        // RecentSearch cache can lag behind it, so we don't use that.
        $alreadyKnown = $businesses->filter(fn ($b) => !empty($b->email))->values();
        $needsScraping = $businesses->filter(fn ($b) => empty($b->email))->values();

        $alreadyKnownResults = $alreadyKnown->map(fn ($b) => [
            'id'           => $b->id,
            'email'        => $b->email,
            'email_status' => 'found',
        ])->values()->all();

        // Nothing left to scrape — return the known emails directly with no
        // job_id so the frontend doesn't try to poll a job that never started.
        if ($needsScraping->isEmpty()) {
            return response()->json([
                'job_id' => null,
                'already_found' => $alreadyKnownResults,
            ]);
        }

        $lastLocation = session('last_location', 'Lahore');
        $pythonUrl = env('FASTAPI_URL', 'http://127.0.0.1:8001');

        try {
            $response = Http::post("{$pythonUrl}/api/email/start", [
                'businesses' => $needsScraping->map(fn ($b) => [
                    'id'       => $b->id,
                    'name'     => $b->name,
                    'website'  => $b->website ?? 'No Website Listed',
                    'location' => $lastLocation,
                ])->values()->all(),
            ]);

            if ($response->successful()) {
                return response()->json([
                    'job_id' => $response->json()['job_id'],
                    'already_found' => $alreadyKnownResults,
                ]);
            }

            return response()->json(['error' => 'Failed to start email worker.'], 500);
        } catch (\Exception $e) {
            return response()->json(['error' => 'Connection exception: ' . $e->getMessage()], 500);
        }
    }

    // 2. Poll Python for Live Email Job Status
    public function checkEmailStatus($jobId)
    {
        $pythonUrl = env('FASTAPI_URL', 'http://127.0.0.1:8001');
        
        try {
            $response = Http::get("{$pythonUrl}/api/email/status/{$jobId}");

            if ($response->failed()) {
                return response()->json(['error' => 'Engine disconnected.'], 500);
            }

            return response()->json($response->json());
        } catch (\Exception $e) {
            return response()->json(['error' => 'Connection error: ' . $e->getMessage()], 500);
        }
    }

    // Saves email results incrementally as the Python email job streams them
    // in (same reasoning as saveLiveResults for scans) — without this, an
    // email job that dies mid-run (server restart, tab closed, unhandled
    // exception never setting status to "error") loses every email already
    // found, because the only write to Business.email used to happen on job
    // completion. This intentionally skips patching RecentSearch history on
    // every call — that's a heavier loop, deferred to saveEmailResults()
    // once the job actually finishes.
    public function saveEmailLiveResults(Request $request)
    {
        $validated = $request->validate([
            'results' => 'required|array'
        ]);

        $results = $validated['results'];
        $emailById = collect($results)->keyBy('id');
        $memberId = Auth::id();

        $businesses = Business::where('member_id', $memberId)
            ->whereIn('id', $emailById->keys())
            ->get();

        foreach ($businesses as $business) {
            $match = $emailById->get($business->id);
            if ($match && !empty($match['email'])) {
                $business->update(['email' => $match['email']]);
            }
        }

        // Keep the in-progress session in sync too, so a page refresh
        // mid-job still reflects whatever's been saved so far.
        $sessionResults = session('results', []);
        foreach ($sessionResults as &$lead) {
            $match = $emailById->get($lead['id'] ?? null);
            if ($match) {
                $lead['email'] = $match['email'];
                $lead['email_status'] = $match['status'];
            }
        }
        unset($lead);
        session(['results' => $sessionResults]);

        return response()->json(['success' => true]);
    }

    // 3. Save Final Scraped Emails to Database and Session
    public function saveEmailResults(Request $request)
    {
        $validated = $request->validate([
            'results' => 'required|array'
        ]);

        $results = $validated['results'];
        $emailById = collect($results)->keyBy('id');
        $memberId = Auth::id();

        $businesses = Business::where('member_id', $memberId)
            ->whereIn('id', $emailById->keys())
            ->get();

        foreach ($businesses as $business) {
            $match = $emailById->get($business->id);
            if ($match && !empty($match['email'])) {
                $business->update(['email' => $match['email']]);
            }
        }

        $sessionResults = session('results', []);
        foreach ($sessionResults as &$lead) {
            $match = $emailById->get($lead['id'] ?? null);
            if ($match) {
                $lead['email'] = $match['email'];
                $lead['email_status'] = $match['status'];
            }
        }
        unset($lead);
        session(['results' => $sessionResults]);

        // Also patch RecentSearch history snapshots so reopening this search
        // later from the sidebar shows the email instead of "pending" —
        // session('results') alone only covers the currently-open scan.
        $recentSearches = RecentSearch::where('member_id', $memberId)->get();
        foreach ($recentSearches as $search) {
            $searchChanged = false;
            $searchResults = $search->results ?? [];
            foreach ($searchResults as &$lead) {
                $match = $emailById->get($lead['id'] ?? null);
                if ($match) {
                    $lead['email'] = $match['email'];
                    $lead['email_status'] = $match['status'];
                    $searchChanged = true;
                }
            }
            unset($lead);
            if ($searchChanged) {
                $search->results = $searchResults;
                $search->save();
            }
        }

        return response()->json(['success' => true, 'results' => $results]);
    }

    // Insert this below your checkStatus method
    // Saves leads incrementally as the Python engine streams them
    public function saveLiveResults(Request $request)
    {
        $validated = $request->validate([
            'results' => 'required|array'
        ]);

        $memberId = Auth::id(); 
        $savedLeads = [];

        foreach ($validated['results'] as $lead) {
            $lead['fetched_at'] = $lead['fetched_at'] ?? now()->toDateTimeString();
            
            // firstOrCreate ensures we don't create duplicates if the same lead is sent twice
            $business = Business::firstOrCreate(
                ['member_id' => $memberId, 'name' => $lead['name'], 'address' => $lead['address']],
                [
                    'category'   => $lead['category'] ?? 'businesses',
                    'phone'      => $lead['phone'] ?? null,
                    'website'    => $lead['website'] ?? null,
                    'fetched_at' => $lead['fetched_at'],
                ]
            );
            
            $lead['id'] = $business->id;

            // Same as saveResults() — surface an already-known email instead
            // of showing blank/pending on a business we've enriched before.
            if (!empty($business->email)) {
                $lead['email'] = $business->email;
                $lead['email_status'] = 'found';
            }

            $savedLeads[] = $lead;
        }

        return response()->json(['success' => true, 'results' => $savedLeads]);
    }

public function deleteSearch(Request $request, $id)
{
    // Use RecentSearch and member_id to match your database schema
    $searchRecord = RecentSearch::where('member_id', Auth::id())->find($id);

    if ($searchRecord) {
        $searchRecord->delete();
        return response()->json(['success' => true, 'message' => 'Search deleted successfully']);
    }

    return response()->json(['success' => false, 'message' => 'Record not found'], 404);
}
public function releaseLock(Request $request)
{
    $validated = $request->validate([
        'category' => 'nullable|string',
        'location' => 'required|string',
    ]);

    $memberId = Auth::id();
    $category = !empty($validated['category']) ? $validated['category'] : 'businesses';

    Cache::forget("scanning:{$memberId}:{$category}:{$validated['location']}");

    return response()->json(['success' => true]);
}
}