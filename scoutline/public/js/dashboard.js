// =========================================================================
// STICKY OFFSET SYNC — .stat-strip and .bulk-action-bar are both
// position:sticky (see dashboard.css). .stat-strip's height isn't fixed —
// its grid wraps to fewer columns at narrower widths — so .bulk-action-bar
// can't just hardcode a top offset without either leaving a gap or
// overlapping once the strip reflows. ResizeObserver keeps a CSS variable
// in sync with the strip's actual rendered height instead.
// =========================================================================
(function setupStickyOffsetSync() {
    const statStrip = document.getElementById('statStrip');
    if (!statStrip) return;

    const updateStickyOffset = () => {
        document.documentElement.style.setProperty(
            '--stat-strip-sticky-height',
            `${statStrip.offsetHeight}px`
        );
    };

    updateStickyOffset();

    if (window.ResizeObserver) {
        new ResizeObserver(updateStickyOffset).observe(statStrip);
    } else {
        // Older browser fallback — window resize won't catch content-driven
        // height changes (e.g. the limit-input/leads-found-text swap), but
        // it's better than nothing.
        window.addEventListener('resize', updateStickyOffset);
    }
})();

// =========================================================================
// LEDGER SCROLL HEIGHT SYNC — .ledger-scroll's CSS max-height is a static
// fallback (see dashboard.css). Anything above the table — the sticky
// header, the bulk-action-bar toggling on/off, scan alerts, the radar
// loader — changes how much viewport space is actually left for the row
// list, and a hardcoded px subtraction can't track that without going
// stale again every time the layout above it changes. This measures the
// real remaining space instead and fills it.
// =========================================================================
(function setupLedgerScrollHeightSync() {
    const scrollEl = document.querySelector('.ledger-scroll');
    const resultsArea = document.getElementById('resultsArea');
    if (!scrollEl || !resultsArea) return;

    const BOTTOM_BREATHING_ROOM = 24; // px left below the table before the viewport edge
    const MIN_HEIGHT = 200; // never shrink so far the table becomes unusable

    const updateLedgerScrollHeight = () => {
        const top = scrollEl.getBoundingClientRect().top;
        const available = window.innerHeight - top - BOTTOM_BREATHING_ROOM;
        scrollEl.style.maxHeight = `${Math.max(MIN_HEIGHT, available)}px`;
    };

    updateLedgerScrollHeight();
    window.addEventListener('resize', updateLedgerScrollHeight);

    // Catches everything else: bulk-action-bar appearing, the radar loader
    // showing/hiding, alerts, pagination summary text wrapping differently —
    // anything that changes #resultsArea's rendered height without a
    // window resize event firing.
    if (window.ResizeObserver) {
        new ResizeObserver(updateLedgerScrollHeight).observe(resultsArea);
    }
})();

const fetchedLeadsByIdx = {};
let pendingEnrichIdx = null;
let currentAbortController = null;
let activeScanInProgress = false;

// Businesses flagged for bulk email fetch (phase 2 — httpx+BeautifulSoup scrape).
// Keyed by business.id, NOT array index — index shifts on delete/pagination/re-scan,
// id doesn't. A business only has an id after /scan/save has assigned one, so rows
// without an id (mid-scan, pre-save) render with a disabled checkbox.
const selectedForEmailFetch = new Set();

// PAGINATION STATE
let RESULTS_PAGE_SIZE = 25;
let currentPage = 1;

// LEAD SEARCH STATE — filters the table by name/email/phone/address without
// touching currentResults itself, so bulk-select-by-id and the "Businesses
// Tracked" / "Active Signals" totals still reflect the full result set.
let leadSearchQuery = '';

function getFilteredResults() {
    const q = leadSearchQuery.trim().toLowerCase();
    if (!q) return currentResults;
    return currentResults.filter(biz => (
        String(biz.name || '').toLowerCase().includes(q) ||
        String(biz.email || '').toLowerCase().includes(q) ||
        String(biz.phone || '').toLowerCase().includes(q) ||
        String(biz.address || '').toLowerCase().includes(q)
    ));
}

// Every place that used to call renderResultsTable(currentResults, ...)
// should call this instead, so a live search stays applied across scans,
// bulk email fetches, and deletes. Stats are always computed off the full
// currentResults so the top strip doesn't shrink just because of a filter.
function refreshResultsView(page = currentPage) {
    renderResultsTable(getFilteredResults(), page, currentResults);
}
function mergeResultsById(existing, incoming) {
    const map = new Map(existing.map(b => [b.id, b]));
    incoming.forEach(b => map.set(b.id, b));
    return Array.from(map.values());
}
// UTILITY FUNCTIONS
const getCsrfToken = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
const escapeHtml = (val) => String(val || '').replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[m]));

const slugify = (text) => String(text).toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '') || 'export';

const csvEscape = (val) => /[",\n]/.test(String(val)) 
    ? '"' + String(val).replace(/"/g, '""') + '"' 
    : String(val);

// CSV DOWNLOAD HELPERS
function triggerCsvDownload(filename, content) {
    const blob = new Blob([content], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
}

function buildCsv(headers, rows) {
    return [
        headers.map(csvEscape).join(','),
        ...rows.map(row => row.map(csvEscape).join(','))
    ].join('\r\n');
}

// UI CONTROLLERS
function toggleSidebar() {
    const sidebar = document.getElementById('leftSidebar');
    const toggleBtn = document.querySelector('.sidebar-toggle');
    if (!sidebar) return;

    const isOpen = sidebar.classList.toggle('open');
    toggleBtn?.classList.toggle('is-hidden', isOpen);
    document.body.classList.toggle('sidebar-open', isOpen);
}

function closeSidebar() {
    document.getElementById('leftSidebar')?.classList.remove('open');
    document.body.classList.remove('sidebar-open');
    document.querySelector('.sidebar-toggle')?.classList.remove('is-hidden');
}

function openProfileDrawer() {
    document.getElementById('profileDrawerOverlay')?.classList.add('active');
    document.getElementById('profileDrawer')?.classList.add('open');
}

function closeProfileDrawer() {
    document.getElementById('profileDrawerOverlay')?.classList.remove('active');
    document.getElementById('profileDrawer')?.classList.remove('open');
}

function enrichLeads(idx) {
    pendingEnrichIdx = idx;
    document.getElementById('enrichFieldsModal')?.classList.add('open');
    document.getElementById('enrichModalOverlay')?.classList.add('open');
}

function closeEnrichModal() {
    document.getElementById('enrichFieldsModal')?.classList.remove('open');
    document.getElementById('enrichModalOverlay')?.classList.remove('open');
    pendingEnrichIdx = null;
}

// EDIT BUSINESS MODAL
let pendingEditIdx = null;

function openEditBusinessModal(idx) {
    const biz = currentResults[idx];
    if (!biz || biz.id == null) {
        // Shouldn't happen — the edit link is disabled for unsaved rows —
        // but the check stays here in case this is ever called some other way.
        alert('Save the scan before editing this business.');
        return;
    }

    pendingEditIdx = idx;
    document.getElementById('editBusinessId').value = biz.id;
    document.getElementById('editBusinessName').value = biz.name || '';
    document.getElementById('editBusinessAddress').value = biz.address || '';
    document.getElementById('editBusinessPhone').value = biz.phone || '';
    document.getElementById('editBusinessWebsite').value = (biz.website && biz.website !== 'No Website Listed') ? biz.website : '';
    document.getElementById('editBusinessEmail').value = biz.email || '';

    document.getElementById('editBusinessModal')?.classList.add('open');
    document.getElementById('editBusinessOverlay')?.classList.add('open');
}

function closeEditBusinessModal() {
    document.getElementById('editBusinessModal')?.classList.remove('open');
    document.getElementById('editBusinessOverlay')?.classList.remove('open');
    pendingEditIdx = null;
}

async function submitEditBusiness(event) {
    event.preventDefault();
    if (pendingEditIdx === null) return;

    const id = document.getElementById('editBusinessId').value;
    const payload = {
        name: document.getElementById('editBusinessName').value.trim(),
        address: document.getElementById('editBusinessAddress').value.trim(),
        phone: document.getElementById('editBusinessPhone').value.trim(),
        website: document.getElementById('editBusinessWebsite').value.trim(),
        email: document.getElementById('editBusinessEmail').value.trim(),
    };

    if (!payload.name || !payload.address) {
        alert('Name and address are required.');
        return;
    }

    const submitBtn = document.getElementById('editBusinessSubmitBtn');
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerText = 'Saving...';
    }

    try {
        const response = await fetch(`/lead-scan/business/${id}`, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'X-CSRF-TOKEN': getCsrfToken()
            },
            body: JSON.stringify(payload)
        });

        const data = await response.json();

        if (response.ok && data.success) {
            // Merge rather than replace — keeps `leads` and any other
            // fields the PUT response doesn't carry back.
            currentResults[pendingEditIdx] = {
                ...currentResults[pendingEditIdx],
                ...data.business
            };
            closeEditBusinessModal();
            refreshResultsView(currentPage);
        } else {
            alert(data.message || 'Failed to update business.');
        }
    } catch (err) {
        alert('An error occurred while saving.');
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.innerText = 'Save Changes';
        }
    }
}

// SCAN & ENRICH LOGIC
function startScanRadar() {
    // Hide alerts and old results
    document.querySelectorAll('#resultsArea .scan-alert').forEach(el => el.style.display = 'none');
    document.getElementById('ledgerWrap').style.display = 'none';

    // A new scan means a new dataset — carrying over selections from the
    // previous search's business ids would silently queue emails for
    // businesses no longer even on screen.
    selectedForEmailFetch.clear();
    updateBulkEmailBar();

    // A new scan's dataset makes any old search term meaningless too.
    leadSearchQuery = '';
    const searchInput = document.getElementById('leadSearchInput');
    if (searchInput) searchInput.value = '';

    // Email column is opt-in per scan (revealed only via bulkFetchEmails) —
    // don't carry it over into a fresh search.
    document.getElementById('ledgerWrap')?.classList.remove('show-email-column');

    // Show radar
    document.getElementById('scanRadarLoader').classList.add('active');

    // Disable scan button
    const scanBtn = document.getElementById('scanBtn');
    if (scanBtn) {
        // Left enabled on purpose — this lets a user queue additional
        // searches while one is already running (backend now processes
        // one member's scans sequentially via SCAN_QUEUES in main.py).
        // Disabling here would make the queue unreachable from the UI.
        scanBtn.innerText = 'Add Another Search';
    }
}


async function runEnrichment(idx, fields) {
    const btn = document.getElementById(`fetchBtn-${idx}`);
    const wrapper = document.getElementById(`leadWrapper-${idx}`);
    const businessName = btn?.dataset.businessName || '';
    const website = btn?.dataset.businessWebsite || '';
    const businessPhone = btn?.dataset.businessPhone || '';

    if (!btn) return;

    btn.disabled = true;
    btn.innerText = 'Connecting...';

    currentAbortController = new AbortController();
    const timeoutId = setTimeout(() => currentAbortController.abort(), 1020000);

    try {
        const response = await fetch(document.getElementById('resultsArea').dataset.enrichUrl, {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json', 
                'X-CSRF-TOKEN': getCsrfToken() 
            },
            body: JSON.stringify({ name: businessName, website, fields }),
            signal: currentAbortController.signal
        });

        const data = await response.json();

        if (response.ok) {
            // Prefer the phone already known from the original scan (same
            // number shown in the main table row); fall back to whatever
            // the enrichment worker found on the company's own site.
            const companyPhone = businessPhone || data.business_phone || '';
            renderEnrichedLeads(idx, data.leads || [], businessName, companyPhone);
        } else {
            throw new Error(data.message || 'Failed to enrich');
        }
    } catch (err) {
        wrapper.innerHTML = `<div class="text-muted-color">Error: ${err.name === 'AbortError' ? 'Request timeout' : 'Failed to fetch'}</div>`;
        btn.disabled = false;
        btn.innerText = 'Retry';
    } finally {
        clearTimeout(timeoutId);
    }
}

const LEAD_PREVIEW_COUNT = 6;

function renderLeadEmailHtml(lead) {
    if (!lead.email) return `<div class="lead-contact-value"></div>`;
    const isGuess = lead.email_label && lead.email_label.startsWith('Pattern-Matched');
    return `
        <div class="lead-contact-value">
            ${escapeHtml(lead.email)}
            ${isGuess ? `<span class="text-muted-color" style="font-size:0.7rem; margin-left:6px;">(pattern-matched, unverified)</span>` : ''}
        </div>
    `;
}

function buildLeadWrapperHtml(idx, leads, companyPhone = '') {
    if (!leads.length) {
        return `<div class="text-muted-color">No additional records found.</div>`;
    }

    const preview = leads.slice(0, LEAD_PREVIEW_COUNT);
    const hasMore = leads.length > preview.length;

    return `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:8px;">
            ${companyPhone ? `<div class="text-muted-color" style="font-size:0.8rem;">Company line: ${escapeHtml(companyPhone)}</div>` : '<div></div>'}
            <div style="display:flex; align-items:center; gap:8px;">
                ${hasMore ? `<button class="reveal-btn" style="padding:6px 12px; font-size:0.75rem;" onclick="openAllLeadsView(${idx})">View All (${leads.length})</button>` : ''}
                <button class="icon-btn" onclick="downloadBusinessLeadsCsv(${idx})">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M4 19h16"/>
                    </svg>
                </button>
            </div>
        </div>
        ${preview.map(lead => `
            <div class="lead-card nested-card">
                <div class="lead-name">${escapeHtml(lead.name || '')}</div>
                <div class="lead-contact-value">${escapeHtml(lead.title || '')}</div>
                ${renderLeadEmailHtml(lead)}
                ${lead.phone ? `<div class="lead-contact-value phone-meta">${escapeHtml(lead.phone)}</div>` : ''}
            </div>
        `).join('')}
    `;
}

function openAllLeadsView(idx) {
    const entry = fetchedLeadsByIdx[idx];
    if (!entry) return;

    const title = document.getElementById('allLeadsTitle');
    const body = document.getElementById('allLeadsBody');
    if (title) title.textContent = `All Leads — ${entry.businessName} (${entry.leads.length})`;
    if (body) {
        const companyPhoneLine = entry.companyPhone
            ? `<div class="text-muted-color" style="font-size:0.8rem; margin-bottom:8px;">Company line: ${escapeHtml(entry.companyPhone)}</div>`
            : '';
        body.innerHTML = companyPhoneLine + entry.leads.map(lead => `
            <div class="lead-card nested-card">
                <div class="lead-name">${escapeHtml(lead.name || '')}</div>
                <div class="lead-contact-value">${escapeHtml(lead.title || '')}</div>
                ${renderLeadEmailHtml(lead)}
                ${lead.phone ? `<div class="lead-contact-value phone-meta">${escapeHtml(lead.phone)}</div>` : ''}
            </div>
        `).join('');
    }

    document.getElementById('allLeadsOverlay')?.classList.add('active');
    document.getElementById('allLeadsModal')?.classList.add('open');
}

function closeAllLeadsView() {
    document.getElementById('allLeadsOverlay')?.classList.remove('active');
    document.getElementById('allLeadsModal')?.classList.remove('open');
}

function renderEnrichedLeads(idx, leads, businessName, companyPhone = '') {
    const btn = document.getElementById(`fetchBtn-${idx}`);
    const wrapper = document.getElementById(`leadWrapper-${idx}`);
    const row = document.getElementById(`leadRow-${idx}`);

    if (!btn || !wrapper) return;

    btn.innerText = 'Enriched';
    btn.classList.add('active-enrich');
    btn.disabled = false;
    
    // Dynamically change button action to "View Leads" so it opens immediately without refresh
    btn.setAttribute('onclick', `toggleLeadRow(${idx})`);

    if (leads.length > 0) {
        fetchedLeadsByIdx[idx] = { businessName, leads, companyPhone };
        
        // FIX: Update current session results array so live state reflects the new leads
        if (currentResults[idx]) {
            currentResults[idx].leads = leads;
        }
    }
    
    wrapper.innerHTML = buildLeadWrapperHtml(idx, leads, companyPhone);
    row.style.display = 'table-row';
}

// Toggles visibility of a nested lead row that was pre-populated from history
// (business already had saved leads, so no fetch is needed).
function toggleLeadRow(idx) {
    const row = document.getElementById(`leadRow-${idx}`);
    if (!row) return;
    row.style.display = row.style.display === 'table-row' ? 'none' : 'table-row';
}

// RESULTS TABLE RENDERING
function renderResultsTable(results, page = 1, statsResults = null) {
    const tbody = document.getElementById('resultsTableBody');
    if (!tbody) return;

    // Different search, so any previously fetched enrichment state is stale.
    Object.keys(fetchedLeadsByIdx).forEach(key => delete fetchedLeadsByIdx[key]);

    currentPage = page;

    if (!results.length) {
        tbody.innerHTML = '';
        renderPaginationControls(results.length, page);
        updateStatStrip(statsResults || results);
        return;
    }

    const totalPages = Math.max(1, Math.ceil(results.length / RESULTS_PAGE_SIZE));
    currentPage = Math.min(Math.max(1, page), totalPages);

    const start = (currentPage - 1) * RESULTS_PAGE_SIZE;
    const end = start + RESULTS_PAGE_SIZE;
    const pageSlice = results.slice(start, end);

    tbody.innerHTML = pageSlice.map((biz, i) => {
        const index = start + i; // absolute index into currentResults, not page-relative
        const hasLeads = Array.isArray(biz.leads) && biz.leads.length > 0;
        const hasWebsite = !!(biz.website && biz.website !== 'No Website Listed');
        const canSelect = hasWebsite && biz.id != null;
        const isChecked = canSelect && selectedForEmailFetch.has(String(biz.id));
        const noSelectReason = !hasWebsite ? 'No website to scrape' : (biz.id == null ? 'Save the scan before selecting' : '');
        return `
        <tr>
            <td data-label="Select">
                <input type="checkbox" class="row-select-checkbox"
                    data-id="${escapeHtml(biz.id || '')}"
                    ${isChecked ? 'checked' : ''}
                    ${canSelect ? '' : 'disabled'}
                    ${noSelectReason ? `title="${escapeHtml(noSelectReason)}"` : ''}
                    onchange="toggleBusinessEmailSelection(this)">
            </td>
            <td data-label="Signal">
                <span class="signal-indicator${hasLeads ? ' signal-active' : ''}" title="${hasLeads ? 'Contacts found' : 'Not yet scanned'}">
                    <span class="bar"></span><span class="bar"></span><span class="bar"></span>
                </span>
            </td>
            <td class="cell-name" data-label="Business Name">${escapeHtml(biz.name)}</td>
            <td data-label="Address">${escapeHtml(biz.address)}</td>
            <td class="cell-phone" data-label="Phone">${escapeHtml(biz.phone)}</td>
            <td data-label="Web">
                ${biz.website && biz.website !== 'No Website Listed'
                    ? `<a href="${escapeHtml(biz.website)}" target="_blank" class="cell-link">Open URL</a>`
                    : `<span class="cell-unavailable">Unavailable</span>`}
            </td>
            <td data-label="Email" class="cell-email email-column">
                ${renderEmailCell(biz, isChecked)}
            </td>
            <td data-label="Category"><span class="cell-category-pill">${escapeHtml(biz.category)}</span></td>
            <td class="cell-scanned" data-label="Scanned At">${escapeHtml(biz.fetched_at || 'N/A')}</td>
            <td data-label="Actions" class="td-actions">
                <div class="td-actions-inner">
                    ${hasLeads
                        ? `<button class="reveal-btn active-enrich" id="fetchBtn-${index}" data-business-name="${escapeHtml(biz.name)}" data-business-website="${escapeHtml(biz.website)}" data-business-phone="${escapeHtml(biz.phone || '')}" onclick="toggleLeadRow(${index})">View Leads</button>`
                        : `<button class="reveal-btn" id="fetchBtn-${index}" data-business-name="${escapeHtml(biz.name)}" data-business-website="${escapeHtml(biz.website)}" data-business-phone="${escapeHtml(biz.phone || '')}" onclick="enrichLeads(${index})">Fetch</button>`}
                    <a href="#" class="btn-edit${biz.id == null ? ' is-disabled' : ''}" data-id="${escapeHtml(biz.id || '')}"
                        title="${biz.id == null ? 'Save the scan before editing' : 'Edit Business'}"
                        onclick="${biz.id == null ? 'return false;' : `openEditBusinessModal(${index}); return false;`}">
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor">
                            <path stroke-linecap="round" stroke-linejoin="round" d="m16.862 4.487 1.687-1.688a1.875 1.875 0 1 1 2.652 2.652L10.582 16.07a4.5 4.5 0 0 1-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 0 1 1.13-1.897l8.932-8.931Zm0 0L19.5 7.125" />
                        </svg>
                    </a>
                    <a href="#" class="btn-delete" data-id="${escapeHtml(biz.id || '')}" title="Delete Business">
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor">
                            <path stroke-linecap="round" stroke-linejoin="round" d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.166 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" />
                        </svg>
                    </a>
                </div>
            </td>
        </tr>
        <tr id="leadRow-${index}" class="nested-lead-row" style="display: none;">
            <td colspan="10"><div class="nested-lead-wrapper" id="leadWrapper-${index}"></div></td>
        </tr>
    `;
    }).join('');

    // Pre-populate wrapper content + CSV export state for businesses on THIS page
    // that already have saved leads (loaded from history), so no re-fetch is needed.
    pageSlice.forEach((biz, i) => {
        const index = start + i;
        if (Array.isArray(biz.leads) && biz.leads.length > 0) {
            fetchedLeadsByIdx[index] = { businessName: biz.name, leads: biz.leads, companyPhone: biz.phone || '' };
            const wrapper = document.getElementById(`leadWrapper-${index}`);
            if (wrapper) wrapper.innerHTML = buildLeadWrapperHtml(index, biz.leads, biz.phone || '');
        }
    });

    renderPaginationControls(results.length, currentPage);
    updateStatStrip(statsResults || results);
    syncSelectAllCheckbox();
    updateBulkEmailBar();
}

// Email cell has four states: not requested yet, in-flight (checked but no
// result back), found, or scraped-but-nothing-found/error. biz.email and
// biz.email_status are populated once bulkFetchEmails()'s response lands.
function renderEmailCell(biz, isChecked) {
    if (biz.email) {
        return `<span class="cell-email-value">${escapeHtml(biz.email)}</span>`;
    }
    if (biz.email_status === 'not_found') {
        return '<span class="cell-unavailable">No email found</span>';
    }
    if (biz.email_status === 'error') {
        return '<span class="cell-unavailable" title="Site did not respond">Error</span>';
    }
    if (isChecked) {
        return '<span class="cell-unavailable">Pending…</span>';
    }
    return '<span class="cell-unavailable">—</span>';
}

// BULK EMAIL SELECTION (httpx+BeautifulSoup scrape against each business's
// own website — see bulkFetchEmails() below for the actual call)
function toggleBusinessEmailSelection(checkbox) {
    const id = checkbox.dataset.id;
    if (!id) return;

    if (checkbox.checked) {
        selectedForEmailFetch.add(id);
    } else {
        selectedForEmailFetch.delete(id);
    }
    syncSelectAllCheckbox();
    updateBulkEmailBar();
}

// "Select all" applies to every selectable business in currentResults, not just
// the current page — matches how downloadCurrentSearchBusinessesCsv() already
// treats currentResults as the full result set, not a page slice.
function toggleSelectAllBusinesses(checkbox) {
    const selectableIds = currentResults
        .filter(b => b.id != null && b.website && b.website !== 'No Website Listed')
        .map(b => String(b.id));

    if (checkbox.checked) {
        selectableIds.forEach(id => selectedForEmailFetch.add(id));
    } else {
        selectableIds.forEach(id => selectedForEmailFetch.delete(id));
    }
    refreshResultsView(currentPage);
}

function syncSelectAllCheckbox() {
    const selectAll = document.getElementById('selectAllBusinesses');
    if (!selectAll) return;

    const selectableIds = currentResults
        .filter(b => b.id != null && b.website && b.website !== 'No Website Listed')
        .map(b => String(b.id));

    if (!selectableIds.length) {
        selectAll.checked = false;
        selectAll.indeterminate = false;
        selectAll.disabled = true;
        return;
    }

    selectAll.disabled = false;
    const selectedCount = selectableIds.filter(id => selectedForEmailFetch.has(id)).length;
    selectAll.checked = selectedCount === selectableIds.length;
    selectAll.indeterminate = selectedCount > 0 && selectedCount < selectableIds.length;
}

function updateBulkEmailBar() {
    const bar = document.getElementById('bulkEmailBar');
    const countEl = document.getElementById('bulkEmailCount');
    if (!bar || !countEl) return;

    const count = selectedForEmailFetch.size;
    countEl.textContent = `${count} selected`;
    bar.classList.toggle('is-hidden', count === 0);
}

async function bulkFetchEmails() {
    const ids = Array.from(selectedForEmailFetch);
    if (!ids.length) return;

    // UI Elements for Progress Tracking
    const progressContainer = document.getElementById('email-progress-container');
    const progressBar = document.getElementById('email-progress-bar');
    const progressText = document.getElementById('email-progress-text');
    const btn = document.getElementById('bulkFetchEmailsBtn');
    
    // Reveal progress bar and reset state
    if (progressContainer) progressContainer.style.display = 'block';
    if (progressBar) progressBar.style.width = '0%';
    if (progressText) progressText.innerText = `0 / ${ids.length}`;

    const originalLabel = btn?.innerText;
    if (btn) {
        btn.disabled = true;
        btn.innerText = 'Initializing...';
    }

    try {
        // 1. Start the background email job
        const startResponse = await fetch('/api/email/start', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-CSRF-TOKEN': getCsrfToken()
            },
            body: JSON.stringify({ ids: ids.map(Number) })
        });

        const startData = await startResponse.json();
        if (!startResponse.ok) throw new Error(startData.error || 'Failed to start email worker.');

        // Businesses we already had an email for get merged in immediately —
        // no need to wait on a scrape job for them.
        if (Array.isArray(startData.already_found) && startData.already_found.length > 0) {
            const knownById = {};
            startData.already_found.forEach(r => { knownById[String(r.id)] = r; });

            currentResults = currentResults.map(biz => {
                const match = knownById[String(biz.id)];
                if (!match) return biz;
                return { ...biz, email: match.email, email_status: match.email_status };
            });

            document.getElementById('ledgerWrap')?.classList.add('show-email-column');
            refreshResultsView(currentPage);
        }

        const jobId = startData.job_id;

        // Everything requested already had an email — nothing to poll.
        if (!jobId) {
            selectedForEmailFetch.clear();
            if (progressContainer) progressContainer.style.display = 'none';
            if (btn) {
                btn.disabled = false;
                btn.innerText = originalLabel || 'Fetch Emails';
            }
            return;
        }

        if (btn) btn.innerText = 'Scraping...';

        // Tracks how many of statusData.results have already been written
        // to the DB via save-live, so each poll tick only sends the new
        // ones instead of re-sending everything found so far.
        let savedEmailCount = 0;

        // 2. Poll the job status iteratively
        // 2. Poll the job status iteratively
        const pollInterval = setInterval(async () => {
            try {
                const statusResponse = await fetch(`/api/email/status/${jobId}`);
                if (!statusResponse.ok) throw new Error('Engine disconnected.');

                const statusData = await statusResponse.json();

                const processed = statusData.processed || 0;
                const expected = statusData.expected || ids.length;
                const percent = expected > 0 ? Math.round((processed / expected) * 100) : 0;
                
                if (progressBar) progressBar.style.width = `${percent}`;
                if (progressText) progressText.innerText = `${processed} / ${expected}`;

                // 👉 LIVE UPDATE: Yeh naya code har 2 seconds baad aane wale results ko sath-sath table par dikhayega
                if (statusData.results && Array.isArray(statusData.results) && statusData.results.length > 0) {
                    const liveById = {};
                    statusData.results.forEach(r => { liveById[String(r.id)] = r; });

                    currentResults = currentResults.map(biz => {
                        const match = liveById[String(biz.id)];
                        if (!match) return biz;
                        return { ...biz, email: match.email || biz.email, email_status: match.status };
                    });

                    // Table ko live refresh karein taaki 20, 40, 60... emails sath-sath show hote rahein
                    document.getElementById('ledgerWrap')?.classList.add('show-email-column');
                    refreshResultsView(currentPage);

                    // Persist only the newly-arrived results — if the job
                    // dies before reaching "done" (server restart, tab
                    // closed, unhandled exception), whatever's already
                    // been found up to this point is still in the DB
                    // instead of living only in this browser tab's memory.
                    if (statusData.results.length > savedEmailCount) {
                        const newEmailResults = statusData.results.slice(savedEmailCount);
                        savedEmailCount = statusData.results.length;

                        fetch('/api/email/save-live', {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'X-CSRF-TOKEN': getCsrfToken()
                            },
                            body: JSON.stringify({ results: newEmailResults })
                        }).catch(err => console.error("Live email save failed:", err));
                    }
                }

                // 3. Handle completion or failure status
                if (statusData.status === 'done' || statusData.status === 'completed' || statusData.status === 'error') {
                    clearInterval(pollInterval);

                    if (statusData.status === 'error') {
                        throw new Error(statusData.error || 'Error during background email scraping.');
                    }

                    if (progressText) progressText.innerText = "Saving results...";

                    // 4. Send final results back to Laravel
                    const saveResponse = await fetch('/api/email/save', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-CSRF-TOKEN': getCsrfToken()
                        },
                        body: JSON.stringify({ results: statusData.results })
                    });

                    const saveData = await saveResponse.json();
                    if (!saveResponse.ok) throw new Error('Failed to save email results.');

                    selectedForEmailFetch.clear();
                    if (progressContainer) progressContainer.style.display = 'none';
                    if (btn) {
                        btn.disabled = false;
                        btn.innerText = originalLabel || 'Fetch Emails';
                    }
                }
            } catch (err) {
                console.error("Polling error:", err);
                clearInterval(pollInterval);
                if (progressContainer) progressContainer.style.display = 'none';
                if (btn) {
                    btn.disabled = false;
                    btn.innerText = originalLabel || 'Fetch Emails';
                }
            }
        }, 2000); // Har 2 seconds baad status check aur live update hoga
    } catch (error) {
        console.error("Initialization error:", error);
        alert(error.message || 'An error occurred starting the bulk email search.');
        if (progressContainer) progressContainer.style.display = 'none';
        if (btn) {
            btn.disabled = false;
            btn.innerText = originalLabel || 'Fetch Emails';
        }
    }
}

function updateStatStrip(results) {
    const trackedEl = document.getElementById('statTracked');
    const signalsEl = document.getElementById('statSignals');
    if (!trackedEl) return;

    const tracked = results.length;
    const signals = results.filter(b => Array.isArray(b.leads) && b.leads.length > 0).length;

    trackedEl.textContent = tracked.toLocaleString();
    if (signalsEl) signalsEl.textContent = signals.toLocaleString();
}

function renderPaginationControls(totalCount, page) {
    const bar = document.getElementById('ledgerPagination');
    const summary = document.getElementById('paginationSummary');
    const indicator = document.getElementById('paginationPageIndicator');
    const prevBtn = document.getElementById('paginationPrevBtn');
    const nextBtn = document.getElementById('paginationNextBtn');
    if (!bar) return;

    if (!totalCount) {
        bar.classList.remove('active');
        return;
    }

    const totalPages = Math.max(1, Math.ceil(totalCount / RESULTS_PAGE_SIZE));
    const start = (page - 1) * RESULTS_PAGE_SIZE + 1;
    const end = Math.min(page * RESULTS_PAGE_SIZE, totalCount);

    bar.classList.add('active');
    if (summary) summary.textContent = `Showing ${start}–${end} of ${totalCount}`;
    if (indicator) indicator.textContent = `Page ${page} of ${totalPages}`;
    if (prevBtn) prevBtn.disabled = page <= 1;
    if (nextBtn) nextBtn.disabled = page >= totalPages;
}

function goToResultsPage(page) {
    refreshResultsView(page);
}

function updateScopeCount(count) {
    const text = document.getElementById('leadsFoundText');
    const input = document.getElementById('businessLimitInput');
    if (!text || !input) return;

    if (count > 0) {
        text.textContent = `Leads found: ${count}`;
        text.classList.remove('is-hidden');
        input.classList.add('is-hidden');
    } else {
        text.classList.add('is-hidden');
        input.classList.remove('is-hidden');
    }
}

// Lets the user click "Leads found: N" after a scan to bring back the
// limit input and run a fresh scan with a different limit.
function toggleLimitInput() {
    const text = document.getElementById('leadsFoundText');
    const input = document.getElementById('businessLimitInput');
    if (!text || !input) return;

    text.classList.add('is-hidden');
    input.classList.remove('is-hidden');
    input.focus();
    input.select();
}

// Keeps the visible Category/Location fields in sync with whatever search
// is actually occupying the primary radar slot right now — previously they
// just held whatever the user last typed, so once a queued or reconnected
// scan took over as primary (or the user queued something new, leaving
// their own typed values sitting there stale), the fields no longer matched
// what was actually running.
function setPrimaryScanFields(category, location) {
    const categoryInput = document.getElementById('categoryInput');
    const locationInput = document.getElementById('locationInput');
    if (categoryInput) categoryInput.value = category || '';
    if (locationInput) locationInput.value = location || '';
}

function loadCachedQuery(category, location, results) {
    const categoryInput = document.getElementById('categoryInput');
    const locationInput = document.getElementById('locationInput');
    if (categoryInput) categoryInput.value = category;
    if (locationInput) locationInput.value = location;

    // Different search loaded from history — same reasoning as startScanRadar().
    selectedForEmailFetch.clear();
    document.getElementById('ledgerWrap')?.classList.remove('show-email-column');

    currentResults = Array.isArray(results) ? results : [];

    // A new query loaded from history shouldn't stay filtered by whatever
    // was typed into the search box for the previous one.
    leadSearchQuery = '';
    const searchInput = document.getElementById('leadSearchInput');
    if (searchInput) searchInput.value = '';

    refreshResultsView(1);
    updateScopeCount(currentResults.length);

    document.getElementById('scanRadarLoader')?.classList.remove('active');
    const ledgerWrap = document.getElementById('ledgerWrap');
    if (ledgerWrap) ledgerWrap.style.display = '';

    document.querySelectorAll('#resultsArea .scan-alert').forEach(el => el.style.display = 'none');

    // Collapse the sidebar back out of the way now that the query has loaded.
    closeSidebar();
}

// SIDEBAR HISTORY
function renderArchiveList(mode, items) {
    const list = document.getElementById('archiveList');
    const label = document.getElementById('archiveLabel');
    if (!list) return;

    if (mode === 'mine') {
        if (label) label.textContent = 'Your Recent Queries';

        if (!items.length) {
            list.innerHTML = `<div class="archive-empty">You haven't run any scans yet.</div>`;
            return;
        }

        list.innerHTML = items.map(s => {
            const count = Array.isArray(s.results) ? s.results.length : 0;
            return `
            <div class="lead-card interactive-card"
                 data-category="${escapeHtml(s.category)}"
                 data-location="${escapeHtml(s.location)}"
                 data-results="${escapeHtml(JSON.stringify(s.results || []))}">
                <div style="display: flex; justify-content: space-between; align-items: flex-start;">
                    <div class="lead-name highlight-gold" style="margin-bottom: 0;">${escapeHtml(s.category)}</div>
                    <button class="delete-search-btn btn-delete" data-id="${s.id}" title="Delete Search" style="background: none; border: none; color: var(--text-muted, #888); cursor: pointer; font-size: 14px; padding: 0 4px;">✕</button>
                </div>
                <div style="display: flex; justify-content: space-between; align-items: center; margin-top: 4px;">
                    <div class="lead-title" style="margin-top: 0;">${escapeHtml(s.location)}</div>
                    <span class="lead-title" style="color: var(--signal-green); font-family: var(--font-mono, monospace);">
                        ${count} ${count === 1 ? 'business' : 'businesses'}
                    </span>
                </div>
            </div>
        `;
        }).join('');
        return;
    }

    // Popular mode: aggregate counts only, no fetched business data, not clickable.
    if (label) label.textContent = 'Popular Categories';

    if (!items.length) {
        list.innerHTML = `<div class="archive-empty">No scans yet — run your first search to build the archive.</div>`;
        return;
    }

    list.innerHTML = items.map(c => `
        <div class="lead-card">
            <div class="lead-name highlight-gold">${escapeHtml(c.category)}</div>
            <div class="lead-title">${c.search_count} ${c.search_count === 1 ? 'search' : 'searches'}</div>
        </div>
    `).join('');
}

function filterUserHistory(userId, btn) {
    const archiveList = document.getElementById('archiveList');
    const historyUrl = archiveList?.dataset.historyUrl;
    if (!historyUrl || !btn) return;

    const showMineOnly = !btn.classList.contains('is-active');
    btn.classList.toggle('is-active', showMineOnly);
    btn.setAttribute('aria-pressed', String(showMineOnly));

    fetch(`${historyUrl}?mine=${showMineOnly ? 1 : 0}`, {
        headers: { 'Accept': 'application/json' }
    })
        .then(res => res.json())
        .then(data => {
            if (data.mode === 'mine') {
                renderArchiveList('mine', data.searches || []);
            } else {
                renderArchiveList('popular', data.categories || []);
            }
        })
        .catch(() => {
            // Leave the existing list in place if the request fails.
        });
}

// DOWNLOAD FUNCTIONS
// Single source of truth for what a "business" column means — used by both
// the popup checkboxes (via data-col) and the CSV builder, so adding a new
// exportable column only means adding one entry here.
const CSV_COLUMN_CONFIG = {
    name:       { label: 'Business Name', get: b => b.name || '' },
    address:    { label: 'Address',       get: b => b.address || '' },
    phone:      { label: 'Phone',         get: b => b.phone || '' },
    website:    { label: 'Website',       get: b => b.website || '' },
    email:      { label: 'Email',         get: b => b.email || '' },
    category:   { label: 'Category',      get: b => b.category || '' },
    fetched_at: { label: 'Scanned At',    get: b => b.fetched_at || '' },
};

function openDownloadColumnsModal() {
    if (!currentResults.length) {
        alert('No results to download yet — run a scan first.');
        return;
    }
    document.getElementById('downloadColumnsModal')?.classList.add('open');
    document.getElementById('downloadColumnsOverlay')?.classList.add('open');
}

function closeDownloadColumnsModal() {
    document.getElementById('downloadColumnsModal')?.classList.remove('open');
    document.getElementById('downloadColumnsOverlay')?.classList.remove('open');
}

function confirmDownloadColumns() {
    const checkedCols = Array.from(document.querySelectorAll('.dl-col-checkbox:checked'))
        .map(el => el.dataset.col)
        .filter(col => CSV_COLUMN_CONFIG[col]);

    if (!checkedCols.length) {
        alert('Select at least one column.');
        return;
    }

    downloadCurrentSearchBusinessesCsv(checkedCols);
    closeDownloadColumnsModal();
}

function downloadCurrentSearchBusinessesCsv(columns = Object.keys(CSV_COLUMN_CONFIG)) {
    if (!currentResults.length) {
        alert('No results to download yet — run a scan first.');
        return;
    }

    const headers = columns.map(col => CSV_COLUMN_CONFIG[col].label);
    const rows = currentResults.map(b => columns.map(col => CSV_COLUMN_CONFIG[col].get(b)));

    const location = document.getElementById('locationInput')?.value || 'search';
    triggerCsvDownload(`businesses_${slugify(location)}.csv`, buildCsv(headers, rows));
}

function downloadBusinessLeadsCsv(idx) {
    const entry = fetchedLeadsByIdx[idx];
    if (!entry?.leads?.length) return;

    const headers = ['Name', 'Title', 'Email', 'Email Status', 'Phone', 'Company Phone'];
    const rows = entry.leads.map(l => [
        l.name || '', 
        l.title || '', 
        l.email || '', 
        l.email_label || '',
        l.phone || '',
        entry.companyPhone || ''
    ]);

    triggerCsvDownload(`leads_${slugify(entry.businessName)}.csv`, buildCsv(headers, rows));
}

// INITIALIZE
document.addEventListener('DOMContentLoaded', () => {
    // Load initial results
    const resultsArea = document.getElementById('resultsArea');
    if (resultsArea?.dataset.initialResults) {
        try {
            currentResults = JSON.parse(resultsArea.dataset.initialResults);
        } catch (e) {
            currentResults = [];
        }
    }

    // Rows are no longer server-rendered (thousands of rows in raw HTML doesn't
    // scale) — render the first page client-side from the same data instead.
    refreshResultsView(1);

    document.getElementById('paginationPrevBtn')?.addEventListener('click', () => {
        goToResultsPage(currentPage - 1);
    });
    document.getElementById('paginationNextBtn')?.addEventListener('click', () => {
        goToResultsPage(currentPage + 1);
    });

    // Live lead search — filters by name/email/phone/address as the user types.
    document.getElementById('leadSearchInput')?.addEventListener('input', function () {
        leadSearchQuery = this.value;
        refreshResultsView(1);
    });
    // History Search Filter
    document.getElementById('historySearchInput')?.addEventListener('input', function(e) {
        const term = e.target.value.toLowerCase();
        const cards = document.querySelectorAll('#archiveList .lead-card');
    
        cards.forEach(card => {
           const text = card.innerText.toLowerCase();
           card.style.display = text.includes(term) ? '' : 'none';
        });
    });

    document.getElementById('selectAllBusinesses')?.addEventListener('change', function () {
        toggleSelectAllBusinesses(this);
    });

    // Was there anything still running or queued when this tab last closed?
    // Without this, a closed/reopened tab has no way to find out — the only
    // record of "a scan is in progress" used to live in JS state that dies
    // with the tab, and nobody polling meant nobody saving new leads either.
    reconnectActiveScans();

    // Form submit
    // Async Form Submit & Polling
    const scanForm = document.getElementById('scanForm');
    if (scanForm) {
        scanForm.addEventListener('submit', async (e) => {
            e.preventDefault();

            const formData = new FormData(scanForm);
            const data = Object.fromEntries(formData.entries());

            // A scan is already running — queue this one instead of taking
            // over the shared radar loader, so it gets its own status line.
            if (activeScanInProgress) {
                queueAdditionalScan(data);
                scanForm.querySelector('#categoryInput').value = '';
                scanForm.querySelector('#locationInput').value = '';
                return;
            }

            startPrimaryScan(data);
        });
    }

// Starts (or restarts) whichever scan occupies the primary radar slot.
// Pulled out of the submit handler so the 404-retry path in pollScanStatus
// can reuse the exact same start/resume/cache handling instead of dead-
// ending the user with "run a new scan manually" when the Python process
// restarts mid-scan.
async function startPrimaryScan(data, alreadyRetried = false) {
    const scanBtn = document.getElementById('scanBtn');
    activeScanInProgress = true;
    startScanRadar();
    setPrimaryScanFields(data.category, data.location);

    try {
        const startResponse = await fetch('/scan/start', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-CSRF-TOKEN': getCsrfToken(),
                'Accept': 'application/json'
            },
            body: JSON.stringify(data)
        });

        const startData = await startResponse.json();

        if (startResponse.status === 409) {
            // Genuinely rare now — only hits if the lock exists but
            // we couldn't find which job owns it (a tiny race window
            // right as a scan starts). Anything where we DO know the
            // job comes back as 200 + resuming:true below instead.
            alert(startData.error || 'This exact search is already running.');
            document.getElementById('scanRadarLoader').classList.remove('active');
            setPrimaryScanFields('', '');
            if (scanBtn) {
                scanBtn.disabled = false;
                scanBtn.innerText = 'Run Scan';
            }
            activeScanInProgress = false;
            return;
        }

        if (!startResponse.ok) throw new Error(startData.error || 'Failed to start scan');

        if (startData.resuming) {
            // Same search was already running server-side (e.g. this
            // tab was closed mid-scan and reopened) — reconnect to
            // the existing job instead of starting a duplicate one,
            // so whatever it already found isn't lost.
            const statusText = document.getElementById('scanRadarStatus');
            if (statusText) statusText.innerText = 'Reconnecting to your previous scan...';
        }

        if (startData.cached) {
            currentResults = startData.results;
            refreshResultsView(1);
            updateScopeCount(currentResults.length);

            const ledgerWrap = document.getElementById('ledgerWrap');
            if (ledgerWrap) ledgerWrap.style.display = '';
            document.querySelectorAll('#resultsArea .scan-alert').forEach(el => el.style.display = 'none');

            document.getElementById('scanRadarLoader').classList.remove('active');
            if (scanBtn) {
                scanBtn.disabled = false;
                scanBtn.innerText = 'Run Scan';
            }
            activeScanInProgress = false;
            return;
        }

        pollScanStatus(startData.job_id, data, 0, alreadyRetried);

    } catch (err) {
        console.error(err);
        alert("Something went wrong: " + err.message);
        document.getElementById('scanRadarLoader').classList.remove('active');
        setPrimaryScanFields('', '');
        if (scanBtn) {
            scanBtn.disabled = false;
            scanBtn.innerText = 'Run Scan';
        }
        activeScanInProgress = false;
    }
}

// 1. Add savedCount = 0 to track what has already been sent
// 1. Add savedCount = 0 to track what has already been sent
async function pollScanStatus(jobId, originalData, savedCount = 0, alreadyRetried = false) {
    const statusText = document.getElementById('scanRadarStatus');
    
    try {
        const response = await fetch(`/scan/status/${jobId}`);
        
        // Handle the 404 error if the scan session is lost
        if (response.status === 404) {
            // Mirrors the recovery pollQueuedScanStatus already had: a 404
            // here almost always means the Python process restarted
            // (JOBS is in-memory, wiped on reload), not that anything is
            // actually wrong with the search itself. Any leads it had
            // already found are safe (saved via save-live as they streamed
            // in), so retrying just re-walks tiles — it doesn't lose
            // correctness. Retry once only, so a genuinely broken backend
            // doesn't loop forever leaving the radar spinning.
            if (!alreadyRetried) {
                if (statusText) statusText.innerText = "Session lost — restarting scan...";
                startPrimaryScan(originalData, true);
                return;
            }
            if (statusText) statusText.innerText = "Scan session lost. Please run a new scan.";
            stopRadarAndResetButton();
            return; // Exit the loop
        }

        const data = await response.json();
        
        if (statusText) {
            if (data.status === 'queued' && data.queue_position) {
                statusText.innerText = `Queued — position ${data.queue_position} in line...`;
            } else {
                statusText.innerText = `Scanning... Found ${data.results?.length || 0} leads so far...`;
            }
        }
        // Live stream results into the UI AND Database
        // 2. Check if there are NEW results we haven't saved yet
        if (data.results && data.results.length > savedCount) {
            // Slice the array to only get the leads we haven't saved yet
            const newLeads = data.results.slice(savedCount);
            savedCount = data.results.length; // Update our tracker
            
            // Update UI
            currentResults = data.results;
            refreshResultsView(1);
            updateScopeCount(currentResults.length);
            const ledgerWrap = document.getElementById('ledgerWrap');
            if (ledgerWrap) ledgerWrap.style.display = '';

            // 3. Send ONLY the new leads to Laravel to be saved instantly
            fetch('/scan/save-live', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-TOKEN': getCsrfToken()
                },
                body: JSON.stringify({ results: newLeads })
            }).catch(err => console.error("Live save failed:", err));
        }

        // 4. Check for all completion statuses to stop the radar immediately
        if (data.status === 'done' || data.status === 'completed' || data.status === 'cached' || data.isFinished) {
            if (statusText) statusText.innerText = "Wrapping up scan cache...";
            fetch('/scan/release-lock', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': getCsrfToken() },
                body: JSON.stringify({ category: originalData.category, location: originalData.location })
            }).catch(err => console.error('Lock release failed:', err));
            // Hit Laravel to save the final payload (for search history)
            const saveResponse = await fetch('/scan/save', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-TOKEN': getCsrfToken()
                },
                body: JSON.stringify({
                    category: originalData.category,
                    location: originalData.location,
                    limit: originalData.limit,
                    results: data.results
                })
            });
            
            const saveData = await saveResponse.json();
            if (saveData.success) {
                currentResults = saveData.results; // Ensure IDs are updated
                refreshResultsView(1);
                const ledgerWrap = document.getElementById('ledgerWrap');
                if (ledgerWrap) ledgerWrap.style.display = '';
            }
            
            if (statusText) statusText.innerText = "Scan Complete!";
            stopRadarAndResetButton(); // Stops radar and resets button cleanly
            return; 
        }

        if (data.status === 'error') {
            if (statusText) statusText.innerText = "Scan failed: " + (data.error || "Unknown error.");
            fetch('/scan/release-lock', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': getCsrfToken() },
                body: JSON.stringify({ category: originalData.category, location: originalData.location })
            }).catch(err => console.error('Lock release failed:', err));
            stopRadarAndResetButton();
            return;
        }

        // 5. Pass savedCount back into the loop so it remembers for the next check
        setTimeout(() => pollScanStatus(jobId, originalData, savedCount, alreadyRetried), 3000);

    } catch (err) {
        console.error("Polling failed:", err);
        if (statusText) statusText.innerText = "Connection lost. Checking...";
        // 6. Pass savedCount here as well in case of error retry
        setTimeout(() => pollScanStatus(jobId, originalData, savedCount, alreadyRetried), 5000); 
    }
}

// Global registry of everything currently sitting in the queued list, in
// submission order. Lets stopRadarAndResetButton() hand the primary radar
// slot to whichever job is next the moment the current one finishes,
// instead of leaving an actively-running job stranded in the small queue
// line for its entire run.
let queuedScans = [];

function promoteNextQueuedScan() {
    if (queuedScans.length === 0) return false;

    const next = queuedScans.shift();
    next.cancelFlag.cancelled = true; // stop its own queued-poll loop
    next.entry.remove();

    activeScanInProgress = true;
    startScanRadar();
    setPrimaryScanFields(next.data.category, next.data.location);
    const statusText = document.getElementById('scanRadarStatus');
    if (statusText) {
        statusText.innerText = `Now running: ${next.data.category || 'businesses'} in ${next.data.location || ''}...`;
    }
    pollScanStatus(next.jobId, next.data, next.savedCount || 0);
    return true;
}

// Helper function to cleanly stop the radar and reset the button state
function stopRadarAndResetButton() {
    // Whatever finished (or died) in the primary slot, if something's
    // waiting in the queue it's next in line to actually execute (Python's
    // per-member queue already guarantees that server-side) — so it should
    // take over the primary UI instead of the radar going idle while a scan
    // is still genuinely running, just invisibly.
    if (promoteNextQueuedScan()) return;

    document.getElementById('scanRadarLoader')?.classList.remove('active');
    setPrimaryScanFields('', ''); // nothing's running — don't leave a finished search's values sitting there looking live
    const scanBtn = document.getElementById('scanBtn');
    if (scanBtn) {
        scanBtn.disabled = false;
        scanBtn.innerText = 'Run Scan';
    }
    activeScanInProgress = false;
}
// On load, asks Laravel "do I have anything still running or queued?" and
// rebuilds the UI to match — the same split as a live session (oldest job
// takes the primary radar slot, everything else resumes into the queued
// list) but reconstructed from server state instead of in-memory JS state
// that doesn't survive a closed tab.
async function reconnectActiveScans() {
    try {
        const res = await fetch('/scan/active', { headers: { 'Accept': 'application/json' } });
        if (!res.ok) return;

        const payload = await res.json();
        const jobs = payload.jobs || [];
        if (jobs.length === 0) return;

        const [primary, ...rest] = jobs;

        activeScanInProgress = true;
        startScanRadar();
        setPrimaryScanFields(primary.category, primary.location);
        const statusText = document.getElementById('scanRadarStatus');
        if (statusText) statusText.innerText = 'Reconnecting to your previous scan...';
        pollScanStatus(primary.job_id, { category: primary.category, location: primary.location });

        const listEl = document.getElementById('queuedScansList');
        rest.forEach((job) => {
            if (!listEl) return;
            const entry = document.createElement('div');
            entry.className = 'queued-scan-entry';
            entry.innerHTML = `
                <span class="queued-scan-label">${escapeHtml(job.category || 'businesses')} in ${escapeHtml(job.location || '')}</span>
                <span class="queued-scan-status">Reconnecting...</span>
            `;
            listEl.appendChild(entry);

            const data = { category: job.category, location: job.location };
            const cancelFlag = { cancelled: false };
            const record = { jobId: job.job_id, data, entry, cancelFlag, savedCount: 0 };
            queuedScans.push(record);
            pollQueuedScanStatus(job.job_id, data, entry, 0, false, cancelFlag, record);
        });
    } catch (err) {
        console.error('Reconnect check failed:', err);
    }
}

// Handles a search submitted while another one is already running. Gives
// it its own small status line in #queuedScansList instead of writing to
// the shared #scanRadarStatus, which the primary scan already owns.
async function queueAdditionalScan(data, existingEntry = null, alreadyRetried = false, cancelFlag = null, existingRecord = null) {
    const listEl = document.getElementById('queuedScansList');
    if (!listEl) return;

    let entry = existingEntry;
    if (!entry) {
        entry = document.createElement('div');
        entry.className = 'queued-scan-entry';
        entry.innerHTML = `
            <span class="queued-scan-label">${escapeHtml(data.category || 'businesses')} in ${escapeHtml(data.location || '')}</span>
            <span class="queued-scan-status">Starting...</span>
        `;
        listEl.appendChild(entry);
    }

    if (!cancelFlag) cancelFlag = { cancelled: false };
    const record = existingRecord || { jobId: null, data, entry, cancelFlag, savedCount: 0 };
    if (!existingRecord) queuedScans.push(record);

    try {
        const startResponse = await fetch('/scan/start', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-CSRF-TOKEN': getCsrfToken(),
                'Accept': 'application/json'
            },
            body: JSON.stringify(data)
        });

        const startData = await startResponse.json();
        if (!startResponse.ok) throw new Error(startData.error || 'Failed to start scan');

        if (startData.cached) {
            currentResults = mergeResultsById(currentResults, startData.results);
            refreshResultsView(currentPage);
            updateScopeCount(currentResults.length);
            entry.remove();
            queuedScans = queuedScans.filter(r => r !== record);
            return;
        }

        if (startData.resuming) {
            const statusSpan = entry.querySelector('.queued-scan-status');
            if (statusSpan) statusSpan.innerText = 'Reconnecting...';
        }

        record.jobId = startData.job_id;
        pollQueuedScanStatus(startData.job_id, data, entry, 0, alreadyRetried, cancelFlag, record);

    } catch (err) {
        console.error(err);
        const statusSpan = entry.querySelector('.queued-scan-status');
        if (statusSpan) statusSpan.innerText = 'Failed to queue.';
        queuedScans = queuedScans.filter(r => r !== record);
    }
}

// Same job as pollScanStatus, but writes into its own queue entry instead
// of #scanRadarStatus, and appends results instead of overwriting.
// cancelFlag/record let promoteNextQueuedScan() take this job over into the
// primary radar slot mid-poll: once cancelFlag.cancelled is set, this loop
// stops touching the (now-removed) queue entry instead of fighting with
// pollScanStatus over the same job.
async function pollQueuedScanStatus(jobId, originalData, entry, savedCount = 0, alreadyRetried = false, cancelFlag = null, record = null) {
    if (cancelFlag && cancelFlag.cancelled) return;

    const statusSpan = entry.querySelector('.queued-scan-status');

    try {
        const response = await fetch(`/scan/status/${jobId}`);

        if (cancelFlag && cancelFlag.cancelled) return;

        if (response.status === 404) {
            // The job is genuinely gone (e.g. the Python process restarted
            // mid-scan) — there's no crawl position to resume from, since
            // that state only ever lived in that dead process's memory.
            // What we CAN do is stop dead-ending the user here: fire the
            // same search again automatically instead of leaving "Session
            // lost." as a permanent stop sign. Any businesses the dead scan
            // already found are safe (they were saved via save-live as they
            // streamed in), so this isn't throwing away real progress —
            // it's re-walking tiles, which costs time but not correctness.
            // Guarded to retry only once so a persistently broken backend
            // doesn't loop forever.
            if (!alreadyRetried) {
                if (statusSpan) statusSpan.innerText = 'Session lost — restarting scan...';
                queueAdditionalScan(originalData, entry, true, cancelFlag, record);
                return;
            }
            if (statusSpan) statusSpan.innerText = 'Session lost. Please retry manually.';
            queuedScans = queuedScans.filter(r => r !== record);
            return;
        }

        const data = await response.json();

        if (statusSpan) {
            if (data.status === 'queued' && data.queue_position) {
                statusSpan.innerText = `Queued — position ${data.queue_position}`;
            } else {
                statusSpan.innerText = `Scanning... ${data.results?.length || 0} found`;
            }
        }

        if (data.results && data.results.length > savedCount) {
            const newLeads = data.results.slice(savedCount);
            savedCount = data.results.length;
            if (record) record.savedCount = savedCount;

            fetch('/scan/save-live', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-TOKEN': getCsrfToken()
                },
                body: JSON.stringify({ results: newLeads })
            }).catch(err => console.error('Live save failed:', err));
        }

        if (data.status === 'done' || data.status === 'completed' || data.status === 'cached' || data.isFinished) {
            if (statusSpan) statusSpan.innerText = 'Wrapping up...';
            fetch('/scan/release-lock', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': getCsrfToken() },
                body: JSON.stringify({ category: originalData.category, location: originalData.location })
            }).catch(err => console.error('Lock release failed:', err));
            const saveResponse = await fetch('/scan/save', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-TOKEN': getCsrfToken()
                },
                body: JSON.stringify({
                    category: originalData.category,
                    location: originalData.location,
                    limit: originalData.limit,
                    results: data.results
                })
            });

            const saveData = await saveResponse.json();
            if (saveData.success) {
                currentResults = mergeResultsById(currentResults, saveData.results);
                refreshResultsView(currentPage);
                updateScopeCount(currentResults.length);
            }

            entry.remove();
            queuedScans = queuedScans.filter(r => r !== record);
            return;
        }

        if (data.status === 'error') {
            if (statusSpan) statusSpan.innerText = 'Scan failed: ' + (data.error || 'Unknown error.');
            fetch('/scan/release-lock', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': getCsrfToken() },
                body: JSON.stringify({ category: originalData.category, location: originalData.location })
            }).catch(err => console.error('Lock release failed:', err));
            queuedScans = queuedScans.filter(r => r !== record);
            return;
        }

        setTimeout(() => pollQueuedScanStatus(jobId, originalData, entry, savedCount, alreadyRetried, cancelFlag, record), 3000);

    } catch (err) {
        console.error('Queued scan polling failed:', err);
        if (statusSpan) statusSpan.innerText = 'Connection lost. Retrying...';
        setTimeout(() => pollQueuedScanStatus(jobId, originalData, entry, savedCount, alreadyRetried, cancelFlag, record), 5000);
    }
}

    // Archive card clicks (delegated so re-rendered lists from filterUserHistory still work)
    document.getElementById('archiveList')?.addEventListener('click', (e) => {
        const card = e.target.closest('.interactive-card');
        if (!card) return;

        let results = [];
        try {
            results = JSON.parse(card.dataset.results || '[]');
        } catch (err) {
            results = [];
        }

        loadCachedQuery(card.dataset.category || '', card.dataset.location || '', results);
    });

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            closeSidebar();
            closeProfileDrawer();
            closeEnrichModal();
            closeAllLeadsView();
        }
    });
});

// Make functions globally available
window.toggleSidebar = toggleSidebar;
window.closeSidebar = closeSidebar;
window.openProfileDrawer = openProfileDrawer;
window.closeProfileDrawer = closeProfileDrawer;
window.enrichLeads = enrichLeads;
window.closeEnrichModal = closeEnrichModal;
window.confirmEnrich = async () => {
    const idx = pendingEnrichIdx;
    if (idx === null) return;

    const fields = ['name'];
    if (document.getElementById('fieldTitle').checked) fields.push('title');
    if (document.getElementById('fieldEmail').checked) fields.push('email');
    if (document.getElementById('fieldPhone').checked) fields.push('phone');

    closeEnrichModal();
    await runEnrichment(idx, fields);
};

window.toggleLimitInput = toggleLimitInput;
window.toggleLeadRow = toggleLeadRow;
window.openAllLeadsView = openAllLeadsView;
window.closeAllLeadsView = closeAllLeadsView;
window.downloadBusinessLeadsCsv = downloadBusinessLeadsCsv;
window.loadCachedQuery = loadCachedQuery;
window.filterUserHistory = filterUserHistory;
window.downloadCurrentSearchBusinessesCsv = downloadCurrentSearchBusinessesCsv;
window.openDownloadColumnsModal = openDownloadColumnsModal;
window.closeDownloadColumnsModal = closeDownloadColumnsModal;
window.confirmDownloadColumns = confirmDownloadColumns;
window.toggleBusinessEmailSelection = toggleBusinessEmailSelection;
window.toggleSelectAllBusinesses = toggleSelectAllBusinesses;
window.bulkFetchEmails = bulkFetchEmails;
window.openEditBusinessModal = openEditBusinessModal;
window.closeEditBusinessModal = closeEditBusinessModal;
window.submitEditBusiness = submitEditBusiness;
// =========================================================================
// 5. DELETE LEAD EVENT CONTROLLER (GLOBAL DELEGATION)
// =========================================================================
document.addEventListener('DOMContentLoaded', function () {
    const tableBody = document.getElementById('resultsTableBody');

    if (tableBody) {
        tableBody.addEventListener('click', function (e) {
            // Find the closest delete link element
            const deleteLink = e.target.closest('.btn-delete');
            if (!deleteLink) return;

            e.preventDefault();

            const businessId = deleteLink.dataset.id;
            const row = deleteLink.closest('tr');

            if (!businessId) {
                alert('This business cannot be deleted because its ID is missing.');
                return;
            }

            if (!confirm('Are you sure you want to delete this business?')) {
                return;
            }

            // Fire DELETE request
            fetch(`/lead-scan/business/${businessId}`, {
                method: 'DELETE',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    'X-CSRF-TOKEN': getCsrfToken() // Uses your existing utility function
                }
            })
            .then(async response => {
                const data = await response.json();

                if (response.ok && data.success) {
                    // Smooth animation
                    row.style.transition = 'all 0.3s ease';
                    row.style.opacity = '0';
                    row.style.transform = 'translateX(-20px)';

                    setTimeout(() => {
                        // Keep the in-memory array in sync so paginating away and
                        // back doesn't bring the deleted row back.
                        currentResults = currentResults.filter(b => String(b.id) !== String(businessId));
                        selectedForEmailFetch.delete(String(businessId));
                        updateScopeCount(currentResults.length);
                        refreshResultsView(currentPage);
                    }, 300);
                } else {
                    alert(data.message || 'Failed to delete record.');
                }
            })
            .catch(error => {
                console.error('Error:', error);
                alert('An error occurred. Please try again.');
            });
        });
    }
});
document.addEventListener('DOMContentLoaded', () => {
    // Select all toggle buttons on the page
    document.querySelectorAll('.toggle-password-btn').forEach(button => {
        button.addEventListener('click', function() {
            // The input field is right before the button in the HTML structure
            const input = this.previousElementSibling;
            const eyeIcon = this.querySelector('svg');

            // Toggle input type
            const isPassword = input.getAttribute('type') === 'password';
            input.setAttribute('type', isPassword ? 'text' : 'password');

            // Swap SVG content
            if (isPassword) {
                // Eye Slash Icon
                eyeIcon.innerHTML = `
                    <path stroke-linecap="round" stroke-linejoin="round" d="M3.98 8.223A10.477 10.477 0 0 0 1.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.451 10.451 0 0 1 12 4.5c4.756 0 8.773 3.162 10.065 7.498a10.522 10.522 0 0 1-4.293 5.774M6.228 6.228 3 3m3.228 3.228 3.65 3.65m7.894 7.894L21 21m-3.228-3.228-3.65-3.65m0 0a3 3 0 1 0-4.243-4.243m4.242 4.242L9.88 9.88" />
                `;
            } else {
                // Regular Eye Icon
                eyeIcon.innerHTML = `
                    <path stroke-linecap="round" stroke-linejoin="round" d="M2.036 12.322a1.012 1.012 0 0 1 0-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178Z" />
                    <path stroke-linecap="round" stroke-linejoin="round" d="M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z" />
                `;
            }
        });
    });
});
document.addEventListener('DOMContentLoaded', () => {
    const profileForm = document.getElementById('profileForm');
    
    if (profileForm) {
        profileForm.addEventListener('submit', async function(e) {
            e.preventDefault();
            
            const formData = new FormData(this);
            // Convert FormData to a plain object or send it directly. 
            // Since your route expects JSON, let's map it:
            const data = Object.fromEntries(formData.entries());

            try {
                const response = await fetch(this.action, {
                    method: 'POST', // Laravel patch can be spoofed or sent via POST with _method
                    headers: {
                        'Content-Type': 'application/json',
                        'Accept': 'application/json',
                        'X-CSRF-TOKEN': document.querySelector('meta[name="csrf-token"]').getAttribute('content')
                    },
                    body: JSON.stringify(data)
                });

                const result = await response.json();

               if (response.ok && result.success) {
    // Show the status message in the drawer
                  const statusDiv = document.getElementById('profileStatus');
                  if (statusDiv) {
                     statusDiv.style.color = 'green';
                     statusDiv.textContent = result.message || 'Password changed successfully! Redirecting...';
                     }

    // Wait 1.5 seconds before redirecting
                   if (result.redirect) {
                     setTimeout(() => {
                           window.location.href = result.redirect;
                     }, 1500);
    }
              } else {
                    alert(result.message || 'Failed to update profile.');
                }
            } catch (error) {
                console.error('Error:', error);
                alert('An error occurred while updating your profile.');
            }
        });
    }
});
function changePageSize(newSize) {
    let parsedSize = parseInt(newSize, 10);
    
    // Fallback to 25 if the input is empty or invalid
    if (isNaN(parsedSize) || parsedSize < 1) {
        parsedSize = 25;
        const inputEl = document.getElementById('pageSizeInput');
        if (inputEl) inputEl.value = parsedSize;
    }
    
    RESULTS_PAGE_SIZE = parsedSize;
    currentPage = 1; 
    renderResultsTable(currentResults, currentPage);
}

window.changePageSize = changePageSize;
document.addEventListener('DOMContentLoaded', function () {
    document.addEventListener('click', function (e) {
        if (e.target && e.target.classList.contains('delete-search-btn')) {
            const searchId = e.target.dataset.id;

            if (confirm('Are you sure you want to delete this search?')) {
                fetch(`/search/history/${searchId}`, {
                    method: 'DELETE',
                    headers: {
                        'X-CSRF-TOKEN': document.querySelector('meta[name="csrf-token"]').getAttribute('content'),
                        'Content-Type': 'application/json'
                    }
                })
                .then(response => response.json())
                .then(data => {
                    if (data.success) {
                        e.target.closest('.lead-card').remove();
                    } else {
                        alert('Failed to delete the search.');
                    }
                })
                .catch(error => console.error('Error:', error));
            }
        }
    });
});
// =========================================================================
// AUTO-LOGOUT TIMER LOGIC
// =========================================================================
document.addEventListener('DOMContentLoaded', () => {
    const timerInputGroup = document.getElementById('timerInputGroup');
    const timerHours = document.getElementById('timerHours');
    const timerMinutes = document.getElementById('timerMinutes');
    const timerSeconds = document.getElementById('timerSeconds');
    
    const setTimerBtn = document.getElementById('setTimerBtn');
    const clearTimerBtn = document.getElementById('clearTimerBtn');
    const timerDisplay = document.getElementById('timerDisplay');
    
    let logoutInterval;

    function updateTimerUI() {
        const logoutTime = localStorage.getItem('scoutline_auto_logout');
        
        if (logoutTime) {
            const now = Date.now();
            const diff = parseInt(logoutTime) - now;

            if (diff <= 0) {
                // Time is up! 
                clearTimeout(logoutInterval);
                localStorage.removeItem('scoutline_auto_logout');
                
                // Find the existing logout form in the sidebar and submit it
                const logoutForm = document.querySelector('form[action*="logout"]');
                if (logoutForm) logoutForm.submit();
            } else {
                // Calculate hours, minutes, and seconds
                const hours = Math.floor(diff / 3600000);
                const minutes = Math.floor((diff % 3600000) / 60000);
                const seconds = Math.floor((diff % 60000) / 1000);
                
                // Format with leading zeros (e.g., 01:09:05)
                timerDisplay.textContent = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
                
                // Update UI state: Show countdown, hide inputs
                timerDisplay.style.display = 'block';
                if (timerInputGroup) timerInputGroup.style.display = 'none';
                if (setTimerBtn) setTimerBtn.style.display = 'none';
                if (clearTimerBtn) clearTimerBtn.style.display = 'block';
            }
        } else {
            // No timer set. Reset UI to default.
            timerDisplay.style.display = 'none';
            if (timerInputGroup) timerInputGroup.style.display = 'flex';
            if (setTimerBtn) setTimerBtn.style.display = 'block';
            if (clearTimerBtn) clearTimerBtn.style.display = 'none';
        }
    }

    if (setTimerBtn) {
        setTimerBtn.addEventListener('click', () => {
            // Parse inputs, defaulting to 0 if left blank
            const h = parseInt(timerHours?.value, 10) || 0;
            const m = parseInt(timerMinutes?.value, 10) || 0;
            const s = parseInt(timerSeconds?.value, 10) || 0;
            
            // Convert to total milliseconds
            const totalMs = (h * 3600000) + (m * 60000) + (s * 1000);
            
            if (totalMs > 0) {
                const targetTime = Date.now() + totalMs;
                localStorage.setItem('scoutline_auto_logout', targetTime);
                
                // Clear input fields for next time
                if (timerHours) timerHours.value = '';
                if (timerMinutes) timerMinutes.value = '';
                if (timerSeconds) timerSeconds.value = '';
                
                updateTimerUI();
                clearInterval(logoutInterval);
                logoutInterval = setInterval(updateTimerUI, 1000);
            }
        });
    }

    if (clearTimerBtn) {
        clearTimerBtn.addEventListener('click', () => {
            localStorage.removeItem('scoutline_auto_logout');
            clearInterval(logoutInterval);
            updateTimerUI();
        });
    }

    // Check if a timer is already running on page load
    if (localStorage.getItem('scoutline_auto_logout')) {
        updateTimerUI();
        logoutInterval = setInterval(updateTimerUI, 1000);
    }
});