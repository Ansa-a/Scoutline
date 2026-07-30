<x-layout>
    <x-slot:styles>
        <link rel="stylesheet" href="{{ asset('css/dashboard.css') }}">
        <link rel="stylesheet" href="{{ asset('css/sidebar.css') }}">
    </x-slot:styles>
    <x-slot:title>Prospector — Live Lead Radar</x-slot:title>
    <!-- MENU TOGGLE (Left Sidebar) -->
    <div class="sidebar-toggle" onclick="toggleSidebar()" title="Open Navigation">
        <svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" fill="none" stroke="currentColor"
            stroke-width="3" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24">
            <path d="M9 18l6-6-6-6"></path>
        </svg>
    </div>
    <!-- Left Sliding Sidebar Component -->
    <x-sidebar />
    <!-- MAIN DASHBOARD CONTENT -->
    <section class="dashboard dashboard-shifted">
        <!-- Dashboard Header -->
        <div class="sticky-top-panel"></div>
            <div class="dash-head">
                <div>
                    <span class="dash-eyebrow">SCOUTLINE // OPERATOR CONSOLE</span>
                    <h2>Local Business Discovery</h2>
                </div>
                <span class="scope-count" id="scopeCount">
                    {{-- Both elements always render. Only ONE is visible at a time,
                    toggled via the .is-hidden class (never removed from the DOM),
                    so the limit input can never silently disappear again. --}}
                    <span id="leadsFoundText" class="scope-leads-text{{ session('results') ? '' : ' is-hidden' }}"
                        onclick="toggleLimitInput()" title="Click to run a new scan with a different limit">
                        Leads found: {{ session('results') ? count(session('results')) : 0 }}
                    </span>
                    <input type="number" id="businessLimitInput" name="limit" form="scanForm" min="1" step="1"
                        value="{{ old('limit', session('last_limit', 20)) }}" placeholder="How many businesses?"
                        class="scope-limit-input{{ session('results') ? ' is-hidden' : '' }}">
                </span>
            </div>

            <!-- STAT READOUT STRIP -->
            <div class="stat-strip" id="statStrip">
                <div class="stat-card stat-primary">
                    <div class="stat-label">Businesses Tracked</div>
                    <div class="stat-value" id="statTracked">0</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">Active Signals</div>
                    <div class="stat-value" id="statSignals">0</div>
                </div>
                <div class="stat-card stat-search">
                    <div class="stat-label">Search Leads</div>
                    <input type="text" id="leadSearchInput" class="stat-search-input"
                        placeholder="Name, email, phone, or address" autocomplete="off">
                </div>
            </div>

            <style>
                /* Scoped fallback styling for the lead search stat card — move this
                into dashboard.css once that file is available, this block can
                then be deleted. */
                .stat-card.stat-search {
                    display: flex;
                    flex-direction: column;
                    justify-content: center;
                }

                .stat-search-input {
                    background: rgba(255, 255, 255, 0.05);
                    border: 1px solid rgba(255, 255, 255, 0.12);
                    border-radius: 6px;
                    color: inherit;
                    font-size: 0.95rem;
                    padding: 6px 10px;
                    margin-top: 4px;
                    width: 100%;
                    box-sizing: border-box;
                }

                .stat-search-input:focus {
                    outline: none;
                    border-color: var(--color-signal, #38bdf8);
                }

                .stat-search-input::placeholder {
                    color: #a1a1aa;
                }
            </style>

            <!-- SCAN FORM -->
            <form action="#" method="POST" class="console" id="scanForm">
                @csrf

                <div class="console-field">
                    <label for="categoryInput">Category</label>
                    <input type="text" id="categoryInput" name="category" placeholder="e.g. Logistics, Bakery"
                        value="{{ old('category', session('last_category', '')) }}">
                </div>

                <div class="console-field">
                    <label for="locationInput">Location</label>
                    <input type="text" id="locationInput" name="location" placeholder="e.g. Gulberg, Lahore"
                        value="{{ old('location', session('last_location', '')) }}">
                </div>

                <button type="submit" class="btn btn-signal" id="scanBtn">
                    <span class="mini-sweep" id="btnSweep"></span>
                    <span id="scanBtnLabel">Run Scan</span>
                </button>

                <!-- Download CSV Button -->
                <button type="button" class="icon-btn" id="downloadBusinessesBtn"
                    onclick="openDownloadColumnsModal()" title="Download this search (CSV)"
                    aria-label="Download this search as CSV">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"
                        stroke-linejoin="round">
                        <path d="M12 3v12" />
                        <path d="M7 10l5 5 5-5" />
                        <path d="M4 19h16" />
                    </svg>
                </button>
            </form>
        </div>
        <!-- RESULTS AREA -->
        <div id="resultsArea" data-enrich-url="{{ route('api.enrich') }}"
            data-initial-results="{{ json_encode(session('results') ?? []) }}">

            <!-- Error / Info Messages -->
            @if(session('error'))
                <div class="scan-alert scan-alert-error">
                    {{ session('error') }}
                </div>
            @endif

            @if(session('info'))
                <div class="scan-alert scan-alert-info">
                    {{ session('info') }}
                </div>
            @endif

            <!-- Scanning Loader -->
            <div class="scan-radar-loader" id="scanRadarLoader">
                <div class="scan-radar">
                    <div class="scan-radar-axis-h"></div>
                    <div class="scan-radar-axis-v"></div>
                    <div class="scan-radar-pulse pulse-1"></div>
                    <div class="scan-radar-pulse pulse-2"></div>
                    <div class="scan-radar-pulse pulse-3"></div>
                    <div class="scan-radar-sweep"></div>
                    <div class="scan-radar-target t1"></div>
                    <div class="scan-radar-target t2"></div>
                    <div class="scan-radar-target t3"></div>
                </div>
                <p class="scan-radar-status" id="scanRadarStatus">Scanning for businesses...</p>
            </div>
            <div id="queuedScansList" class="queued-scans-list"></div>

            <!-- Bulk Email Fetch Bar (shown once at least one business is selected) -->
            <div class="bulk-action-bar is-hidden" id="bulkEmailBar">
                <span id="bulkEmailCount">0 selected</span>
                <button type="button" class="btn btn-signal" id="bulkFetchEmailsBtn" onclick="bulkFetchEmails()">
                    Fetch Emails
                </button>
            </div>
            <div id="email-progress-container" class="mt-3" style="display: none;">
                <div class="d-flex justify-content-between mb-1" style="font-size: 0.85rem;">
                    <span class="fw-bold" style="color: var(--color-signal, #38bdf8);">Fetching Emails...</span>
                    <span id="email-progress-text" style="color: #a1a1aa;">0 / 0</span>
                </div>
                <div class="progress"
                    style="height: 8px; background: rgba(255,255,255,0.05); border-radius: 4px; overflow: hidden;">
                    <div id="email-progress-bar" class="progress-bar progress-bar-striped progress-bar-animated"
                        role="progressbar"
                        style="width: 0%; background: var(--color-signal, #38bdf8); transition: width 0.3s ease;"></div>
                </div>
            </div>

            <!-- Results Table -->
            <div class="ledger" id="ledgerWrap">
                <div class="ledger-scroll">
                    <table>
                        <colgroup>
                            <col class="col-select">
                            <col class="col-signal">
                            <col class="col-name">
                            <col class="col-address">
                            <col class="col-phone">
                            <col class="col-web">
                            <col class="col-email email-column">
                            <col class="col-category">
                            <col class="col-scanned">
                            <col class="col-actions">
                        </colgroup>
                        <thead>
                            <tr>
                                <th class="th-select">
                                    <input type="checkbox" id="selectAllBusinesses"
                                        title="Select all businesses (across all pages) that have a website">
                                </th>
                                <th class="th-signal">Signal</th>
                                <th>Business Name</th>
                                <th>Address</th>
                                <th>Phone</th>
                                <th>Web</th>
                                <th class="email-column">Email</th>
                                <th>Category</th>
                                <th>Scanned At</th>
                                <th>Actions</th>
                            </tr>
                        </thead>
                        <tbody id="resultsTableBody"></tbody>
                    </table>
                </div>
                <div class="ledger-pagination" id="ledgerPagination">
    <div class="pagination-info">
        <span id="paginationSummary"></span>
        
        <!-- NEW: Number Input for Page Size -->
        <input type="number" id="pageSizeInput" class="page-size-input" 
               value="25" min="1" 
               placeholder="Qty"
               onchange="changePageSize(this.value)" 
               title="Results per page">
    </div>
    
    <div class="ledger-pagination-controls">
        <button type="button" class="reveal-btn" id="paginationPrevBtn">Prev</button>
        <span id="paginationPageIndicator"></span>
        <button type="button" class="reveal-btn" id="paginationNextBtn">Next</button>
    </div>
</div>
            </div>
        </div>
    </section>
    <!-- MODALS & DRAWERS -->
    <x-slot:modalsAndDrawers>

        <!-- Enrich Fields Modal -->
        <div class="drawer-overlay" id="enrichModalOverlay" onclick="closeEnrichModal()"></div>
        <div class="drawer" id="enrichFieldsModal" style="max-width: 380px;">
            <div class="drawer-head">
                <span class="drawer-close" onclick="closeEnrichModal()">&times;</span>
                <h3>Select Details to Fetch</h3>
            </div>
            <div class="drawer-body">
                <p style="font-size: 0.85rem; color: #a1a1aa; margin-bottom: 12px;">
                    Email and Phone use Apollo credits. Uncheck what you don't need to save credits.
                </p>
                <label style="display:block; margin-bottom:10px;">
                    <input type="checkbox" id="fieldTitle" checked> Title
                </label>
                <label style="display:block; margin-bottom:10px;">
                    <input type="checkbox" id="fieldEmail" checked> Email
                </label>
                <label style="display:block; margin-bottom:10px;">
                    <input type="checkbox" id="fieldPhone" checked> Phone
                </label>
                <button class="btn btn-signal" style="width:100%; margin-top:10px;" onclick="confirmEnrich()">
                    Fetch Selected
                </button>
            </div>
        </div>

        <!-- All Leads Modal -->
        <div class="drawer-overlay" id="allLeadsOverlay" onclick="closeAllLeadsView()"></div>
        <div class="drawer" id="allLeadsModal" style="max-width: 640px;">
            <div class="drawer-head">
                <span class="drawer-close" onclick="closeAllLeadsView()">&times;</span>
                <h3 id="allLeadsTitle">All Leads</h3>
            </div>
            <div class="drawer-body" id="allLeadsBody"></div>
        </div>


        <!-- Edit Business Popup -->
        <div class="popup-modal-overlay" id="editBusinessOverlay" onclick="closeEditBusinessModal()"></div>
        <div class="popup-modal" id="editBusinessModal" role="dialog" aria-modal="true" aria-labelledby="editBusinessTitle">
            <div class="popup-modal-head">
                <h3 id="editBusinessTitle">Edit Business</h3>
                <span class="popup-modal-close" onclick="closeEditBusinessModal()">&times;</span>
            </div>
            <div class="popup-modal-body">
                <form id="editBusinessForm" onsubmit="submitEditBusiness(event)">
                    <input type="hidden" id="editBusinessId">

                    <div class="console-field" style="margin-bottom: 12px;">
                        <label for="editBusinessName">Business Name</label>
                        <input type="text" id="editBusinessName" required>
                    </div>

                    <div class="console-field" style="margin-bottom: 12px;">
                        <label for="editBusinessAddress">Address</label>
                        <input type="text" id="editBusinessAddress" required>
                    </div>

                    <div class="console-field" style="margin-bottom: 12px;">
                        <label for="editBusinessPhone">Phone</label>
                        <input type="text" id="editBusinessPhone">
                    </div>

                    <div class="console-field" style="margin-bottom: 12px;">
                        <label for="editBusinessWebsite">Website</label>
                        <input type="text" id="editBusinessWebsite">
                    </div>

                    <div class="console-field" style="margin-bottom: 12px;">
                        <label for="editBusinessEmail">Email</label>
                        <input type="email" id="editBusinessEmail">
                    </div>

                    <button type="submit" class="btn btn-signal" id="editBusinessSubmitBtn" style="width:100%;">
                        Save Changes
                    </button>
                </form>
            </div>
        </div>

        <style>
            /* Scoped popup for Edit Business — deliberately NOT using .drawer,
            which is the slide-in-from-the-side component (enrich modal, all
            leads modal). This is a centered, dead-center popup instead. Move
            into dashboard.css proper once that's convenient; can delete this
            block then. */
            .popup-modal-overlay {
                display: none;
                position: fixed;
                inset: 0;
                background: rgba(0, 0, 0, 0.6);
                z-index: 200;
            }
            .popup-modal-overlay.open { display: block; }

            .popup-modal {
                display: none;
                position: fixed;
                top: 50%;
                left: 50%;
                transform: translate(-50%, -50%);
                width: 90%;
                max-width: 420px;
                max-height: 85vh;
                overflow-y: auto;
                background: var(--bg-panel, #14161c);
                border: 1px solid var(--border-dark, rgba(255,255,255,0.12));
                border-radius: 10px;
                z-index: 201;
                box-shadow: 0 20px 60px rgba(0, 0, 0, 0.5);
            }
            .popup-modal.open { display: block; }

            .popup-modal-head {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 16px 20px;
                border-bottom: 1px solid var(--border-dark, rgba(255,255,255,0.12));
            }
            .popup-modal-head h3 { margin: 0; font-size: 1rem; }

            .popup-modal-close {
                cursor: pointer;
                font-size: 1.4rem;
                line-height: 1;
                color: #a1a1aa;
                padding: 0 4px;
            }
            .popup-modal-close:hover { color: var(--text-white, #fff); }

            .popup-modal-body { padding: 20px; }

            /* Custom scrollbar — default browser scrollbar looked exactly
            like what it is: unstyled. */
            .popup-modal {
                scrollbar-width: thin;
                scrollbar-color: rgba(255, 255, 255, 0.25) transparent;
            }
            .popup-modal::-webkit-scrollbar { width: 8px; }
            .popup-modal::-webkit-scrollbar-track { background: transparent; }
            .popup-modal::-webkit-scrollbar-thumb {
                background: rgba(255, 255, 255, 0.2);
                border-radius: 4px;
            }
            .popup-modal::-webkit-scrollbar-thumb:hover {
                background: rgba(255, 255, 255, 0.35);
            }
        </style>

        <!-- Download Columns Popup -->
        <div class="popup-modal-overlay" id="downloadColumnsOverlay" onclick="closeDownloadColumnsModal()"></div>
        <div class="popup-modal" id="downloadColumnsModal" role="dialog" aria-modal="true" aria-labelledby="downloadColumnsTitle" style="max-width: 340px;">
            <div class="popup-modal-head">
                <h3 id="downloadColumnsTitle">Choose Columns</h3>
                <span class="popup-modal-close" onclick="closeDownloadColumnsModal()">&times;</span>
            </div>
            <div class="popup-modal-body">
                <p style="font-size: 0.85rem; color: #a1a1aa; margin-bottom: 14px;">
                    Select which columns to include in the CSV.
                </p>
                <label style="display:block; margin-bottom:10px;">
                    <input type="checkbox" class="dl-col-checkbox" data-col="name" checked> Business Name
                </label>
                <label style="display:block; margin-bottom:10px;">
                    <input type="checkbox" class="dl-col-checkbox" data-col="address" checked> Address
                </label>
                <label style="display:block; margin-bottom:10px;">
                    <input type="checkbox" class="dl-col-checkbox" data-col="phone" checked> Phone
                </label>
                <label style="display:block; margin-bottom:10px;">
                    <input type="checkbox" class="dl-col-checkbox" data-col="website" checked> Website
                </label>
                <label style="display:block; margin-bottom:10px;">
                    <input type="checkbox" class="dl-col-checkbox" data-col="email" checked> Email
                </label>
                <label style="display:block; margin-bottom:10px;">
                    <input type="checkbox" class="dl-col-checkbox" data-col="category" checked> Category
                </label>
                <label style="display:block; margin-bottom:14px;">
                    <input type="checkbox" class="dl-col-checkbox" data-col="fetched_at" checked> Scanned At
                </label>
                <button class="btn btn-signal" style="width:100%;" onclick="confirmDownloadColumns()">
                    Download CSV
                </button>
            </div>
        </div>

    </x-slot:modalsAndDrawers>

    <!-- Dashboard JavaScript -->
    <script src="{{ asset('js/dashboard.js') }}"></script>
</x-layout>