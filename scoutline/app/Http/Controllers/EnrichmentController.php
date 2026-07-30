<?php

namespace App\Http\Controllers;

use Illuminate\Support\Facades\Auth;
use App\Models\Business;
use App\Models\Lead;
use App\Models\RecentSearch;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Str;
use Illuminate\Http\Request;

class EnrichmentController extends Controller
{
    // Main method that handles the lead enrichment request. Validates input,
    // routes to a free local scraper/extractor instead of paid Apollo credits,
    // saves data, and returns leads.
    public function enrich(Request $request)
    {
        set_time_limit(500);
        try {
            $validated = $request->validate([
                'name'     => 'required|string|max:255',
                'website'  => 'nullable|string|max:255',
                'fields'   => 'nullable|array',
                'fields.*' => 'string|in:name,title,email,phone',
            ]);

            Log::info('Enrichment request received', [
                'name'    => $validated['name'],
                'website' => $validated['website'] ?? null,
            ]);

            $fields = $validated['fields'] ?? ['name', 'title', 'email', 'phone'];
            $companyName = $validated['name'];
            $website = $validated['website'] ?? null;

            if (strtolower($website) === 'open url' || strtolower($website) === 'url') {
                $website = null;
            }
            $domain = $this->extractDomain($website);
            $leads = [];
            $businessPhone = null;
            $businessEmail = null;

            // Look up the already-scraped Business record BEFORE calling the
            // Python worker so we can hand it the phone number/address
            // already captured off the Google Maps listing. That gives the
            // enrichment worker a fallback to use when the company's own
            // website has no scrapable contact info.
            $memberId = Auth::id();
            $business = Business::where('member_id', $memberId)
                ->where('website', $website)
                ->latest()
                ->first();

            // =========================================================================
            // FREE ALTERNATIVE ROUTE: Call your local Python/FastAPI scraper worker
            // instead of consuming paid Apollo API credits.
            // =========================================================================
            try {
                $pythonWorkerUrl = env('PYTHON_SCRAPER_URL', 'http://127.0.0.1:8001/extract-leads');

                // Raised from 120s — concurrent SMTP verification on the Python
                // side should now finish well under this, but keep headroom
                // for genuinely large employee lists.
                $response = Http::timeout(300)
                    ->acceptJson()
                    ->post($pythonWorkerUrl, [
                        'name'       => $companyName,
                        'website'    => $website,
                        'domain'     => $domain,
                        'maps_phone' => $business->phone ?? null,
                        'location'   => $business->address ?? null,
                    ]);

                if ($response->successful()) {
                    $data = $response->json();
                    $leads = $data['leads'] ?? [];
                    $businessPhone = $data['business_phone'] ?? null;
                    $businessEmail = $data['business_email'] ?? null;
                } else {
                    Log::warning('Python extraction worker failed', [
                        'status' => $response->status(),
                        'body'   => $response->body(),
                    ]);

                    // Don't cache a failure as if it were real data — return
                    // an honest error instead of silently overwriting any
                    // previously-good cached leads for this business.
                    return response()->json([
                        'leads' => [],
                        'error' => 'Enrichment worker returned an error. Please try again.'
                    ], 502);
                }
            } catch (\Exception $e) {
                Log::error('Could not connect to local free scraper worker', ['error' => $e->getMessage()]);

                // Timed out or connection failed — this is the case that was
                // silently destroying good data by caching "No Employee Data
                // Found" over real results the worker may still be finishing
                // in the background. Return an honest error instead.
                return response()->json([
                    'leads' => [],
                    'error' => 'The enrichment worker took too long to respond. This can happen for companies with many employees — please try again in a moment.'
                ], 504);
            }

            // Only reached on a genuine successful Python response now — even
            // if $leads is legitimately empty, that's real data, not a timeout.
            if (empty($leads)) {
                $leads = [
                    [
                        'name'  => 'No Employee Data Found',
                        'title' => 'N/A',
                        'email' => 'Not available',
                        'phone' => 'Not available',
                    ]
                ];
            }

            // Prevent duplicate entry errors — unique slug so businesses
            // without websites don't overwrite each other.
            $fallbackDomain = $domain ?? Str::slug($companyName);

            Lead::updateOrCreate(
                [
                    'member_id' => $memberId,
                    'domain'    => $fallbackDomain,
                ],
                [
                    'business_id' => $business->id ?? null,
                    'leads'       => $leads,
                ]
            );

            $this->persistLeadsToHistory($memberId, $companyName, $website, $leads);

            return response()->json([
                'leads'          => $this->filterFields($leads, $fields),
                'business_phone' => $businessPhone,
                'business_email' => $businessEmail,
            ]);

        } catch (\Exception $e) {
            Log::error('Enrichment failed', ['message' => $e->getMessage()]);
            return response()->json(['leads' => [], 'error' => 'Something went wrong. Please try again.'], 500);
        }
    }

    // Extracts clean domain name from a full website URL. Removes http/https, www, and converts to lowercase.
    private function extractDomain(?string $website): ?string
    {
        if (!$website) {
            return null;
        }

        $website = trim($website);
        if (empty($website) || strtolower($website) === 'no website listed') {
            return null;
        }

        if (!preg_match('#^https?://#i', $website)) {
            $website = 'http://' . $website;
        }

        $host = parse_url($website, PHP_URL_HOST);
        return $host ? preg_replace('/^www\./i', '', strtolower($host)) : null;
    }

    // Filters the leads array to return only the requested fields.
    private function filterFields(array $leads, array $fields): array
    {
        return array_map(function ($lead) use ($fields) {
            return array_intersect_key($lead, array_flip($fields));
        }, $leads);
    }

    // Updates the RecentSearch history for the user with the latest leads data.
    private function persistLeadsToHistory(?int $memberId, string $businessName, ?string $businessWebsite, array $leads): void
    {
        if (!$memberId) return;

        $displayLeads = $this->filterFields($leads, ['name', 'title', 'email', 'phone']);

        $searches = RecentSearch::where('member_id', $memberId)->get(['id', 'results']);

        foreach ($searches as $search) {
            $results = $search->results ?? [];
            $changed = false;

            foreach ($results as &$biz) {
                if (($biz['name'] ?? null) === $businessName &&
                    ($biz['website'] ?? null) === $businessWebsite) {
                    $biz['leads'] = $displayLeads;
                    $changed = true;
                }
            }
            unset($biz);

            if ($changed) {
                $search->update(['results' => $results]);
            }
        }
    }

    public function updateLeads(Request $request, $businessId)
    {
        $validated = $request->validate([
            'leads' => 'required|array',
            'leads.*.name' => 'required|string|max:255',
            'leads.*.title' => 'nullable|string|max:255',
            'leads.*.email' => 'nullable|string|max:255',
            'leads.*.phone' => 'nullable|string|max:255',
        ]);

        $memberId = Auth::id();

        $leadRecord = Lead::where('member_id', $memberId)
            ->where(function ($query) use ($businessId) {
                $query->where('business_id', $businessId)
                      ->orWhere('id', $businessId);
            })->first();

        if ($leadRecord) {
            $leadRecord->update(['leads' => $validated['leads']]);
        }

        $recentSearches = RecentSearch::where('member_id', $memberId)->get();
        foreach ($recentSearches as $search) {
            $results = $search->results ?? [];
            $updated = false;

            foreach ($results as &$business) {
                if (isset($business['id']) && $business['id'] == $businessId) {
                    $business['leads'] = $validated['leads'];
                    $updated = true;
                }
            }
            unset($business);

            if ($updated) {
                $search->update(['results' => $results]);
            }
        }

        return response()->json([
            'success' => true,
            'message' => 'Leads updated successfully.',
            'leads' => $validated['leads']
        ]);
    }
}