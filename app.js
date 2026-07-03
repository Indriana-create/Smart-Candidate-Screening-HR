/* ==========================================================================
   AI CV SCREENING HR - CORE LOGIC
   ========================================================================== */

// Global State
let supabaseClient = null;
let currentUser = null;
let connectionSettings = null;

// App data state
let jobs = [];
let candidates = [];
let screeningResults = [];
let hrValidations = [];

// Navigation and Selection state
let currentTab = 'dashboard';
let selectedJobId = null;
let selectedCandidateId = null;
let activePollerId = null;

// File Upload State
let selectedFile = null;

// Constants
const BUCKET_NAME = 'cv_files';

/* ==========================================================================
   INITIALIZATION & CONNECTION SETTINGS
   ========================================================================== */

document.addEventListener('DOMContentLoaded', () => {
  loadConnectionSettings();
  initRouter();
  setupEventListeners();
  checkConnectionAndInit();
});

// Load connection parameters from localStorage
function loadConnectionSettings() {
  const stored = localStorage.getItem('ai_screening_hr_settings');
  if (stored) {
    try {
      connectionSettings = JSON.parse(stored);
    } catch (e) {
      console.error("Failed to parse settings", e);
    }
  }
}

// Check configuration and initialize Supabase
function checkConnectionAndInit() {
  const blocker = document.getElementById('setup-blocker');
  
  if (!connectionSettings || !connectionSettings.supabaseUrl || !connectionSettings.supabaseAnonKey || !connectionSettings.n8nUrl) {
    blocker.classList.remove('hidden');
    // Pre-populate fields if we have partial settings
    if (connectionSettings) {
      document.getElementById('blocker-supabase-url').value = connectionSettings.supabaseUrl || '';
      document.getElementById('blocker-supabase-anon-key').value = connectionSettings.supabaseAnonKey || '';
      document.getElementById('blocker-n8n-url').value = connectionSettings.n8nUrl || '';
    }
    return;
  }
  
  blocker.classList.add('hidden');
  
  try {
    // Initialize Supabase Client
    supabaseClient = supabase.createClient(connectionSettings.supabaseUrl, connectionSettings.supabaseAnonKey);
    checkAuthSession();
  } catch (err) {
    console.error("Initialization error:", err);
    showToast("Error initializing Supabase client. Check credentials.", "error");
    blocker.classList.remove('hidden');
  }
}

// Save connection settings
function saveSettings(url, key, webhookUrl) {
  connectionSettings = {
    supabaseUrl: url.trim(),
    supabaseAnonKey: key.trim(),
    n8nUrl: webhookUrl.trim()
  };
  localStorage.setItem('ai_screening_hr_settings', JSON.stringify(connectionSettings));
  showToast("Connection settings saved successfully!", "success");
  
  // Re-initialize client
  checkConnectionAndInit();
}

/* ==========================================================================
   AUTHENTICATION MODULE
   ========================================================================== */

async function checkAuthSession() {
  if (!supabaseClient) return;
  
  try {
    const { data: { session }, error } = await supabaseClient.auth.getSession();
    if (error) throw error;
    
    if (session) {
      handleAuthSuccess(session.user);
    } else {
      handleAuthRequired();
    }
  } catch (err) {
    console.error("Session check error:", err);
    handleAuthRequired();
  }
  
  // Listen for auth changes
  supabaseClient.auth.onAuthStateChange((event, session) => {
    if (session) {
      handleAuthSuccess(session.user);
    } else {
      handleAuthRequired();
    }
  });
}

function handleAuthSuccess(user) {
  currentUser = user;
  document.getElementById('auth-container').classList.add('hidden');
  document.getElementById('app-container').classList.remove('hidden');
  
  // Update user badge (show display name / nickname if available, else email)
  const displayName = user.user_metadata?.display_name || user.email.split('@')[0];
  document.getElementById('sidebar-user-email').textContent = displayName;
  
  // Fetch initial data & update UI
  refreshData();
}

function handleAuthRequired() {
  currentUser = null;
  document.getElementById('app-container').classList.add('hidden');
  document.getElementById('auth-container').classList.remove('hidden');
  
  // Set default auth view to login
  showAuthTab('login');
}

function showAuthTab(type) {
  const loginForm = document.getElementById('login-form');
  const signupForm = document.getElementById('signup-form');
  const loginTab = document.getElementById('tab-login-btn');
  const signupTab = document.getElementById('tab-signup-btn');
  
  if (type === 'login') {
    loginForm.classList.remove('hidden');
    signupForm.classList.add('hidden');
    loginTab.classList.add('active');
    signupTab.classList.remove('active');
  } else {
    loginForm.classList.add('hidden');
    signupForm.classList.remove('hidden');
    loginTab.classList.remove('active');
    signupTab.classList.add('active');
  }
}

/* ==========================================================================
   DATABASE DATA FETCHING & POLLING
   ========================================================================== */

async function refreshData() {
  if (!supabaseClient || !currentUser) return;
  
  try {
    // 1. Fetch Jobs
    const { data: jobsData, error: jobsErr } = await supabaseClient
      .from('jobs')
      .select('*')
      .order('created_at', { ascending: false });
    if (jobsErr) throw jobsErr;
    jobs = jobsData || [];

    // 2. Fetch Candidates
    const { data: candData, error: candErr } = await supabaseClient
      .from('candidates')
      .select('*')
      .order('created_at', { ascending: false });
    if (candErr) throw candErr;
    candidates = candData || [];

    // 3. Fetch Screening Results
    const { data: screenData, error: screenErr } = await supabaseClient
      .from('screening_results')
      .select('*')
      .order('created_at', { ascending: false }); // Always get the latest runs first
    if (screenErr) throw screenErr;
    screeningResults = screenData || [];

    // 4. Fetch HR Validations
    const { data: valData, error: valErr } = await supabaseClient
      .from('hr_validation')
      .select('*');
    if (valErr) throw valErr;
    hrValidations = valData || [];

    // Update all views
    updateDashboardUI();
    updateJobsUI();
    updateUploadDropdown();
    updateResultsUI();
    
    // If a candidate is selected in detail view, update that page too
    if (selectedCandidateId && (currentTab === 'detail' || currentTab === 'candidate')) {
      loadCandidateDetail(selectedCandidateId);
    }
    
    // If a job is selected in flyout view, update flyout candidates list
    if (selectedJobId) {
      updateJobDetailFlyout(selectedJobId);
    }
    
  } catch (err) {
    console.error("Data fetch error:", err);
    showToast(`Error fetching database records: ${err.message}`, "error");
  }
}

// Start polling for a specific candidate screening result
function startResultPolling(candidateId) {
  if (activePollerId) {
    clearInterval(activePollerId);
  }
  
  let attempts = 0;
  const maxAttempts = 100; // ~5 minutes of polling
  
  activePollerId = setInterval(async () => {
    attempts++;
    if (attempts > maxAttempts) {
      clearInterval(activePollerId);
      activePollerId = null;
      showToast("Screening timed out. Please try triggering it again.", "error");
      updateScreeningTriggerUI('failed', "Polling timed out");
      return;
    }
    
    try {
      // Check if screening results exist for candidate (limit 1 to prevent errors if duplicates exist)
      const { data, error } = await supabaseClient
        .from('screening_results')
        .select('id')
        .eq('candidate_id', candidateId)
        .limit(1);
        
      if (error) throw error;
      
      if (data && data.length > 0) {
        // Result is in! Update candidate status in db
        clearInterval(activePollerId);
        activePollerId = null;
        
        const { error: updateErr } = await supabaseClient
          .from('candidates')
          .update({ status: 'screened' })
          .eq('id', candidateId);
          
        if (updateErr) throw updateErr;
        
        showToast("AI Screening Completed Successfully!", "success");
        updateScreeningTriggerUI('completed');
        
        // Refresh local data & redirect to detail view
        await refreshData();
        window.location.hash = `#candidate?id=${candidateId}`;
      }
    } catch (e) {
      console.error("Polling error:", e);
    }
  }, 3000); // Poll every 3 seconds
}

function updateScreeningTriggerUI(status, errorMsg = "") {
  const statusArea = document.getElementById('screening-workflow-status');
  const statusText = document.getElementById('workflow-status-text');
  const detailStatusArea = document.getElementById('detail-screening-workflow-status');
  const detailStatusText = document.getElementById('detail-workflow-status-text');
  
  let label = "Initializing...";
  if (status === 'processing') label = "AI Screening in progress...";
  if (status === 'completed') label = "Screening Completed!";
  if (status === 'failed') label = `Failed: ${errorMsg}`;
  
  if (statusArea) {
    statusArea.classList.remove('hidden');
    statusText.textContent = label;
  }
  
  if (detailStatusArea) {
    detailStatusArea.classList.remove('hidden');
    detailStatusText.textContent = label;
  }
  
  if (status === 'completed' || status === 'failed') {
    setTimeout(() => {
      if (statusArea) statusArea.classList.add('hidden');
      if (detailStatusArea) detailStatusArea.classList.add('hidden');
    }, 5000);
  }
}

/* ==========================================================================
   NAVIGATION & ROUTER
   ========================================================================== */

function initRouter() {
  window.addEventListener('hashchange', handleRouteChange);
  // Trigger initial route
  handleRouteChange();
}

function handleRouteChange() {
  const hash = window.location.hash || '#dashboard';
  
  // Parse sub-queries (e.g. #candidate?id=xxx)
  let cleanTab = hash;
  let params = {};
  
  if (hash.includes('?')) {
    const parts = hash.split('?');
    cleanTab = parts[0];
    const queryStr = parts[1];
    const pairs = queryStr.split('&');
    pairs.forEach(p => {
      const kv = p.split('=');
      params[kv[0]] = decodeURIComponent(kv[1]);
    });
  }
  
  currentTab = cleanTab.replace('#', '');
  
  // Navigation guarding
  if (!currentUser && currentTab !== 'auth') {
    window.location.hash = '#auth';
    return;
  }
  
  // Tab views mapping
  const tabs = ['dashboard', 'jobs', 'upload', 'results', 'detail'];
  tabs.forEach(t => {
    const view = document.getElementById(`view-${t}`);
    if (view) {
      if (t === currentTab || (t === 'detail' && currentTab === 'candidate')) {
        view.classList.remove('hidden');
      } else {
        view.classList.add('hidden');
      }
    }
  });
  
  // Highlight active sidebar link
  document.querySelectorAll('.nav-link').forEach(link => {
    const dataTab = link.getAttribute('data-tab');
    if (dataTab === currentTab || (dataTab === 'results' && currentTab === 'candidate')) {
      link.classList.add('active');
    } else {
      link.classList.remove('active');
    }
  });
  
  // Route logic execution
  if (currentTab === 'dashboard') {
    setPageTitle("Dashboard", "Welcome back! Here is a summary of candidate screening activities.");
  } else if (currentTab === 'jobs') {
    setPageTitle("Job Openings", "Manage job descriptions and candidate applications.");
    // Close detail panel on route change to jobs list unless it is opened explicitly
  } else if (currentTab === 'upload') {
    setPageTitle("Candidate Upload", "Register a new applicant and upload their resume document.");
    resetUploadForm();
  } else if (currentTab === 'results') {
    setPageTitle("Screening Results", "Review all candidate evaluation statuses and scores.");
  } else if (cleanTab === '#candidate') {
    setPageTitle("Candidate Screening Report", "AI analysis details and HR validation decision panel.");
    if (params.id) {
      selectedCandidateId = params.id;
      loadCandidateDetail(params.id);
    }
  }
  
  lucide.createIcons();
}

function setPageTitle(title, subtitle) {
  document.getElementById('page-title').textContent = title;
  document.getElementById('page-subtitle').textContent = subtitle;
}

/* ==========================================================================
   VIEW RENDERING & UI UPDATES
   ========================================================================== */

// --- 1. DASHBOARD ---
function updateDashboardUI() {
  // Compute metrics
  const totalJobsCount = jobs.length;
  const totalCandidatesCount = candidates.length;
  
  const screenedCandidates = candidates.filter(c => c.status !== 'uploaded' && c.status !== 'processing');
  const screenedCount = screenedCandidates.length;
  
  const pendingValidationCount = candidates.filter(c => c.status === 'screened').length;
  
  let avgScore = 0;
  if (screeningResults.length > 0) {
    const totalScore = screeningResults.reduce((acc, curr) => acc + (parseFloat(curr.match_score) || 0), 0);
    avgScore = Math.round(totalScore / screeningResults.length);
  }
  
  // Set UI values
  document.getElementById('kpi-total-jobs').textContent = totalJobsCount;
  document.getElementById('kpi-total-candidates').textContent = totalCandidatesCount;
  document.getElementById('kpi-screened-candidates').textContent = screenedCount;
  document.getElementById('kpi-pending-validation').textContent = pendingValidationCount;
  document.getElementById('kpi-avg-score').textContent = avgScore > 0 ? `${avgScore}%` : '0%';
  
  // Render Recent Screenings Table
  const tbody = document.getElementById('recent-screening-tbody');
  tbody.innerHTML = '';
  
  // Take top 5 candidates, order by created_at or status changes
  const recentCands = [...candidates].slice(0, 5);
  
  if (recentCands.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="text-center text-muted">No candidates found. Upload a candidate to start.</td></tr>`;
    return;
  }
  
  recentCands.forEach(cand => {
    const job = jobs.find(j => j.id === cand.job_id);
    const jobTitle = job ? job.title : 'Unknown Position';
    
    const screening = screeningResults.find(s => s.candidate_id === cand.id);
    const score = screening ? `${Math.round(screening.match_score)}%` : 'N/A';
    const scoreClass = screening ? (screening.match_score >= 80 ? 'high' : (screening.match_score <= 50 ? 'low' : '')) : '';
    const recommendation = screening ? screening.recommendation : 'Pending Screening';
    
    const validation = hrValidations.find(v => v.candidate_id === cand.id);
    const hrDecision = validation ? validation.hr_decision : 'Pending Review';
    
    tbody.innerHTML += `
      <tr>
        <td class="candidate-name-cell">${escapeHTML(cand.candidate_name)}</td>
        <td>${escapeHTML(jobTitle)}</td>
        <td><span class="score-badge ${scoreClass}">${score}</span></td>
        <td style="max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHTML(recommendation)}">${escapeHTML(recommendation)}</td>
        <td>${escapeHTML(hrDecision)}</td>
        <td><span class="badge badge-${cand.status}">${cand.status}</span></td>
        <td>
          <a href="#candidate?id=${cand.id}" class="btn btn-outline btn-sm">View Report</a>
        </td>
      </tr>
    `;
  });
  
  lucide.createIcons();
}

// --- 2. JOB OPENINGS ---
function updateJobsUI() {
  const container = document.getElementById('jobs-list-container');
  container.innerHTML = '';
  
  if (jobs.length === 0) {
    container.innerHTML = `
      <div class="loading-state card-full text-center">
        <i data-lucide="folder-open" style="width: 48px; height: 48px; color: var(--text-muted); margin-bottom:12px;"></i>
        <h4>No Job Openings Created</h4>
        <p class="text-muted">Create a job opening to start mapping and screening applicants.</p>
      </div>
    `;
    lucide.createIcons();
    return;
  }
  
  jobs.forEach(job => {
    // Count candidates
    const appliedCands = candidates.filter(c => c.job_id === job.id);
    const count = appliedCands.length;
    
    // Parse skills to render tags
    let requiredSkills = [];
    let requirementText = job.job_requirement || '';
    
    // Attempt to extract skills or parse structured format
    if (requirementText.includes("Required Skills:")) {
      const section = requirementText.split("Required Skills:")[1].split("Nice-to-Have Skills:")[0];
      requiredSkills = section.trim().split(',').map(s => s.trim()).filter(s => s);
    } else {
      // Fallback: take first 3 words
      requiredSkills = ['Details Configured'];
    }
    
    const dateFormatted = new Date(job.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    
    const card = document.createElement('div');
    card.className = 'job-card';
    card.innerHTML = `
      <div class="job-card-header">
        <div>
          <h4 class="job-card-title">${escapeHTML(job.title)}</h4>
          <span class="job-card-date">Created on ${dateFormatted}</span>
        </div>
        <button class="btn-icon job-card-action-btn" data-id="${job.id}" title="View Job Details">
          <i data-lucide="chevron-right"></i>
        </button>
      </div>
      <div class="job-card-body">
        ${escapeHTML(requirementText.split("Job Description:")[1]?.split("Required Skills:")[0]?.trim() || requirementText.substring(0, 150) + '...')}
      </div>
      <div class="job-skills-summary">
        ${requiredSkills.slice(0, 3).map(skill => `<span class="mini-tag required-tag">${escapeHTML(skill)}</span>`).join('')}
        ${requiredSkills.length > 3 ? `<span class="mini-tag">+${requiredSkills.length - 3} more</span>` : ''}
      </div>
      <div class="job-card-footer">
        <div class="candidate-applied-summary">
          <i data-lucide="users"></i>
          <span>${count} candidate${count === 1 ? '' : 's'} linked</span>
        </div>
      </div>
    `;
    
    // Click card opens detail sidebar flyout
    card.addEventListener('click', (e) => {
      // Avoid triggering when action buttons inside card are clicked
      if (e.target.closest('button') || e.target.closest('a')) return;
      openJobDetailFlyout(job.id);
    });
    
    // Detail button event
    card.querySelector('.job-card-action-btn').addEventListener('click', () => {
      openJobDetailFlyout(job.id);
    });
    
    container.appendChild(card);
  });
  
  lucide.createIcons();
}

function openJobDetailFlyout(jobId) {
  selectedJobId = jobId;
  updateJobDetailFlyout(jobId);
  document.getElementById('job-detail-panel').classList.remove('hidden');
}

function closeJobDetailFlyout() {
  selectedJobId = null;
  document.getElementById('job-detail-panel').classList.add('hidden');
}

function updateJobDetailFlyout(jobId) {
  const job = jobs.find(j => j.id === jobId);
  if (!job) return;
  
  document.getElementById('flyout-job-title').textContent = job.title;
  
  // Format requirements nicely
  const reqContainer = document.getElementById('flyout-job-requirements');
  const formattedHtml = escapeHTML(job.job_requirement)
    .replace(/Job Description:/g, '<strong>Job Description:</strong>')
    .replace(/Required Skills:/g, '<br><strong>Required Skills:</strong>')
    .replace(/Nice-to-Have Skills:/g, '<br><strong>Nice-to-Have Skills:</strong>')
    .replace(/Scoring Rubric:/g, '<br><strong>Scoring Rubric:</strong>');
  
  reqContainer.innerHTML = formattedHtml;
  
  // Rubric
  document.getElementById('flyout-job-rubric').textContent = job.scoring_rubric || 'No rubric configured.';
  
  // Edit Job click event
  const editBtn = document.getElementById('edit-job-btn');
  editBtn.onclick = () => {
    closeJobDetailFlyout();
    openEditJobModal(job);
  };
  
  // Load Candidates
  const jobCands = candidates.filter(c => c.job_id === jobId);
  document.getElementById('flyout-candidate-count').textContent = jobCands.length;
  
  const tbody = document.getElementById('flyout-candidates-tbody');
  tbody.innerHTML = '';
  
  if (jobCands.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" class="text-center text-muted">No candidates registered for this job.</td></tr>`;
    return;
  }
  
  jobCands.forEach(cand => {
    tbody.innerHTML += `
      <tr>
        <td class="candidate-name-cell">${escapeHTML(cand.candidate_name)}</td>
        <td>${escapeHTML(cand.candidate_email)}</td>
        <td><span class="badge badge-${cand.status}">${cand.status}</span></td>
        <td>
          <a href="#candidate?id=${cand.id}" class="btn btn-outline btn-sm">Report</a>
        </td>
      </tr>
    `;
  });
  
  lucide.createIcons();
}

// --- 3. CANDIDATE UPLOAD ---
function updateUploadDropdown() {
  const select = document.getElementById('upload-job-select');
  
  // Keep the placeholder option
  select.innerHTML = '<option value="" disabled selected>Choose a job opening...</option>';
  
  jobs.forEach(job => {
    select.innerHTML += `<option value="${job.id}">${escapeHTML(job.title)}</option>`;
  });
}

function resetUploadForm() {
  document.getElementById('upload-candidate-form').reset();
  selectedFile = null;
  document.getElementById('selected-file-info').classList.add('hidden');
  document.getElementById('cv-drop-zone').classList.remove('hidden');
  document.getElementById('upload-success-panel').classList.add('hidden');
  
  // Show full form in case it was shrunk
  document.querySelector('.upload-container-grid').style.gridTemplateColumns = '3fr 2fr';
}

function showUploadSuccess(candidate) {
  document.getElementById('upload-success-panel').classList.remove('hidden');
  document.getElementById('success-cand-name').textContent = candidate.candidate_name;
  document.getElementById('success-cand-email').textContent = candidate.candidate_email;
  
  // Store generated ID on the button
  const triggerBtn = document.getElementById('trigger-ai-screening-btn');
  triggerBtn.setAttribute('data-id', candidate.id);
  
  // Hide success panel spinner/status if shown previously
  document.getElementById('screening-workflow-status').classList.add('hidden');
  
  // Adapt layout to make success card side-by-side
  document.querySelector('.upload-container-grid').style.gridTemplateColumns = '3fr 2fr';
  
  showToast("Candidate registered successfully!", "success");
}

// --- 4. SCREENING RESULTS PAGE ---
function updateResultsUI() {
  // Populate filter dropdown
  const filterJob = document.getElementById('filter-job');
  // Keep 'All' option
  filterJob.innerHTML = '<option value="all">All Jobs</option>';
  jobs.forEach(job => {
    filterJob.innerHTML += `<option value="${job.id}">${escapeHTML(job.title)}</option>`;
  });

  renderResultsTable();
}

function renderResultsTable() {
  const tbody = document.getElementById('results-table-tbody');
  tbody.innerHTML = '';
  
  // Get filter values
  const filterJobVal = document.getElementById('filter-job').value;
  const filterScoreVal = parseInt(document.getElementById('filter-score-range').value);
  const filterRecVal = document.getElementById('filter-recommendation').value;
  const filterDecVal = document.getElementById('filter-decision').value;
  const filterStatusVal = document.getElementById('filter-status').value;
  
  // Apply filtering logic client-side
  const filteredCandidates = candidates.filter(cand => {
    // 1. Job Filter
    if (filterJobVal !== 'all' && cand.job_id !== filterJobVal) return false;
    
    // Get screening info
    const screening = screeningResults.find(s => s.candidate_id === cand.id);
    const score = screening ? parseFloat(screening.match_score) || 0 : 0;
    const recommendation = screening ? screening.recommendation : '';
    
    // 2. Score Filter
    if (filterScoreVal > 0 && score < filterScoreVal) return false;
    
    // 3. Recommendation Filter
    if (filterRecVal !== 'all' && recommendation !== filterRecVal) return false;
    
    // Get HR Validation info
    const validation = hrValidations.find(v => v.candidate_id === cand.id);
    const decision = validation ? validation.hr_decision : 'pending';
    
    // 4. HR Decision Filter
    if (filterDecVal !== 'all') {
      if (filterDecVal === 'pending') {
        if (validation) return false; // Not pending
      } else {
        if (!validation || validation.hr_decision !== filterDecVal) return false;
      }
    }
    
    // 5. Status Filter
    if (filterStatusVal !== 'all' && cand.status !== filterStatusVal) return false;
    
    return true;
  });
  
  if (filteredCandidates.length === 0) {
    tbody.innerHTML = `<tr><td colspan="10" class="text-center text-muted">No candidates match the selected filters.</td></tr>`;
    return;
  }
  
  filteredCandidates.forEach(cand => {
    const job = jobs.find(j => j.id === cand.job_id);
    const jobTitle = job ? job.title : 'Unknown Position';
    
    const screening = screeningResults.find(s => s.candidate_id === cand.id);
    const scoreVal = screening ? Math.round(screening.match_score) : null;
    const score = scoreVal !== null ? `${scoreVal}%` : 'N/A';
    const scoreClass = scoreVal !== null ? (scoreVal >= 80 ? 'high' : (scoreVal <= 50 ? 'low' : '')) : '';
    const recommendation = screening ? screening.recommendation : 'Pending';
    
    // Skills tags
    let skillTags = '';
    if (screening && screening.skill_match) {
      const skillsArr = parseArrayField(screening.skill_match, ',');
      skillTags = skillsArr.slice(0, 2).map(s => `<span class="mini-tag required-tag">${escapeHTML(s)}</span>`).join(' ') + 
                  (skillsArr.length > 2 ? ` <span class="mini-tag">+${skillsArr.length - 2}</span>` : '');
    } else {
      skillTags = '<span class="text-muted italic">No skills analyzed</span>';
    }
    
    // Gaps
    let gapsText = '';
    if (screening && screening.gap) {
      const gapsArr = parseArrayField(screening.gap, '\n');
      
      gapsText = gapsArr.length > 0 ? escapeHTML(gapsArr[0].replace(/^[-\*\d\.\s]+/,'')) : 'No gaps identified';
      if (gapsArr.length > 1) gapsText += ` (+${gapsArr.length - 1})`;
    } else {
      gapsText = '<span class="text-muted">—</span>';
    }
    
    const validation = hrValidations.find(v => v.candidate_id === cand.id);
    const hrDecision = validation ? validation.hr_decision : 'Pending Review';
    
    const createdDate = new Date(cand.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    
    tbody.innerHTML += `
      <tr>
        <td class="candidate-name-cell">${escapeHTML(cand.candidate_name)}</td>
        <td>${escapeHTML(jobTitle)}</td>
        <td><span class="score-badge ${scoreClass}">${score}</span></td>
        <td>${skillTags}</td>
        <td style="max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${gapsText}</td>
        <td style="max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHTML(recommendation)}">${escapeHTML(recommendation)}</td>
        <td>${escapeHTML(hrDecision)}</td>
        <td><span class="badge badge-${cand.status}">${cand.status}</span></td>
        <td>${createdDate}</td>
        <td>
          <a href="#candidate?id=${cand.id}" class="btn btn-outline btn-sm">View Report</a>
        </td>
      </tr>
    `;
  });
  
  lucide.createIcons();
}

// --- 5. CANDIDATE AI SCREENING DETAIL PAGE ---
async function loadCandidateDetail(candidateId) {
  const cand = candidates.find(c => c.id === candidateId);
  const job = cand ? jobs.find(j => j.id === cand.job_id) : null;
  
  if (!cand || !job) {
    showToast("Candidate not found.", "error");
    window.location.hash = '#results';
    return;
  }
  
  // Fill profile details
  document.getElementById('detail-candidate-name').textContent = cand.candidate_name;
  document.getElementById('detail-candidate-email').textContent = cand.candidate_email;
  document.getElementById('detail-job-title').textContent = job.title;
  
  // CV Link
  const cvLink = document.getElementById('detail-cv-link');
  if (cand.cv_file_url) {
    cvLink.href = cand.cv_file_url;
    cvLink.classList.remove('hidden');
  } else {
    cvLink.href = "#";
    cvLink.classList.add('hidden');
  }
  
  // Status Badge
  const statusBadge = document.getElementById('detail-candidate-status');
  statusBadge.className = `badge badge-${cand.status}`;
  statusBadge.textContent = cand.status;
  
  // Check if screening results exist
  const screening = screeningResults.find(s => s.candidate_id === candidateId);
  
  const resultsCard = document.getElementById('detail-ai-results-card');
  const loadingCard = document.getElementById('detail-loading-card');
  const notScreenedCard = document.getElementById('detail-not-screened-card');
  
  // Self-heal: If status is stuck at 'processing' but n8n has already written the screening result,
  // update the candidate status to 'screened' and skip the loading card.
  if (cand.status === 'processing' && screening) {
    cand.status = 'screened';
    statusBadge.className = `badge badge-screened`;
    statusBadge.textContent = 'screened';
    
    // Update Supabase in background
    supabaseClient
      .from('candidates')
      .update({ status: 'screened' })
      .eq('id', candidateId)
      .then(({ error }) => {
        if (!error) refreshData();
      });
  }

  if (cand.status === 'processing') {
    loadingCard.classList.remove('hidden');
    resultsCard.classList.add('hidden');
    notScreenedCard.classList.add('hidden');
    
    // Automatically poll if we triggered it and page is reloaded
    if (!activePollerId) {
      startResultPolling(candidateId);
    }
  } else if (screening) {
    loadingCard.classList.add('hidden');
    resultsCard.classList.remove('hidden');
    notScreenedCard.classList.add('hidden');
    
    // Fill AI data
    const scoreVal = Math.round(screening.match_score);
    document.getElementById('detail-score-percent').textContent = scoreVal;
    
    // Update conic gradient on the progress circle
    const progressCircle = document.getElementById('detail-score-circle');
    progressCircle.style.background = `conic-gradient(var(--primary) ${scoreVal * 3.6}deg, var(--border-darker) 0deg)`;
    
    document.getElementById('detail-ai-recommendation').textContent = screening.recommendation || 'No recommendation submitted';
    document.getElementById('detail-ai-summary').textContent = screening.experience_summary || 'No experience summary compiled.';
    
    // Screening Timestamp
    const screenDate = new Date(screening.created_at).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    document.getElementById('detail-screening-time').textContent = `Screened on ${screenDate}`;
    
    // Skill matches tags
    const skillsContainer = document.getElementById('detail-skills-tags');
    skillsContainer.innerHTML = '';
    const skillsArr = parseArrayField(screening.skill_match, ',');
      
    if (skillsArr.length === 0 || (skillsArr.length === 1 && !skillsArr[0])) {
      skillsContainer.innerHTML = '<span class="text-muted italic">No matching skills identified.</span>';
    } else {
      skillsArr.forEach(skill => {
        skillsContainer.innerHTML += `<span class="skill-tag">${escapeHTML(skill)}</span>`;
      });
    }
    
    // Gaps bullets
    const gapsContainer = document.getElementById('detail-gaps-list');
    gapsContainer.innerHTML = '';
    const gapsArr = parseArrayField(screening.gap, '\n');
      
    if (gapsArr.length === 0) {
      gapsContainer.innerHTML = '<li><span class="text-secondary">No major gaps identified compared to job description.</span></li>';
    } else {
      gapsArr.forEach(gap => {
        gapsContainer.innerHTML += `<li>${escapeHTML(gap.replace(/^[-\*\d\.\s]+/,''))}</li>`;
      });
    }
    
    // Questions list
    const questionsContainer = document.getElementById('detail-questions-list');
    questionsContainer.innerHTML = '';
    const questionsArr = parseArrayField(screening.suggested_interview_questions, '\n');
      
    if (questionsArr.length === 0) {
      questionsContainer.innerHTML = '<li><span class="text-muted italic">No suggested interview prompts compiled.</span></li>';
    } else {
      questionsArr.forEach(q => {
        questionsContainer.innerHTML += `<li>${escapeHTML(q.replace(/^\d+[\.\s]+/,''))}</li>`;
      });
    }
    
    // Risk Notes & AI Notes
    document.getElementById('detail-risk-notes').textContent = screening.risk_notes || 'No critical risks identified.';
    document.getElementById('detail-ai-notes').textContent = screening.ai_notes || 'No internal notes submitted.';
    
  } else {
    loadingCard.classList.add('hidden');
    resultsCard.classList.add('hidden');
    notScreenedCard.classList.remove('hidden');
    
    // Attach trigger event to candidate detailed screen trigger button
    const triggerDetailBtn = document.getElementById('trigger-detail-screening-btn');
    triggerDetailBtn.onclick = () => {
      triggerAIScreening(candidateId);
    };
  }
  
  // HR Validation Decision Block Setup
  const validation = hrValidations.find(v => v.candidate_id === candidateId);
  const valForm = document.getElementById('hr-validation-form');
  const valResultBox = document.getElementById('validated-result-box');
  
  if (validation) {
    // Already validated
    valForm.classList.add('hidden');
    valResultBox.classList.remove('hidden');
    
    document.getElementById('saved-hr-decision').textContent = validation.hr_decision;
    document.getElementById('saved-validation-note').textContent = validation.validation_note;
    
    const validatedDate = new Date(validation.validated_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    document.getElementById('validation-meta-text').textContent = `By ${validation.validated_by || 'HR'} on ${validatedDate}`;
    
    // Setup Edit Button
    document.getElementById('edit-validation-btn').onclick = () => {
      valForm.classList.remove('hidden');
      valResultBox.classList.add('hidden');
      
      // Pre-fill form fields for edit
      const radios = valForm.elements['hr_decision'];
      for (let i = 0; i < radios.length; i++) {
        if (radios[i].value === validation.hr_decision) {
          radios[i].checked = true;
        }
      }
      document.getElementById('validation-note').value = validation.validation_note;
    };
  } else {
    valForm.classList.remove('hidden');
    valResultBox.classList.add('hidden');
    valForm.reset();
  }

  // Re-trigger and Re-screen button click handlers
  const forceBtn = document.getElementById('force-re-screen-btn');
  if (forceBtn) {
    forceBtn.onclick = () => {
      triggerAIScreening(candidateId);
    };
  }

  const reScreenBtn = document.getElementById('re-screen-btn');
  if (reScreenBtn) {
    reScreenBtn.onclick = () => {
      triggerAIScreening(candidateId);
    };
  }
  
  lucide.createIcons();
}

/* ==========================================================================
   FORM HANDLERS & WEB ACTIONS
   ========================================================================== */

function setupEventListeners() {
  // Blocker connection settings form submission
  document.getElementById('setup-blocker-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const url = document.getElementById('blocker-supabase-url').value;
    const key = document.getElementById('blocker-supabase-anon-key').value;
    const n8nUrl = document.getElementById('blocker-n8n-url').value;
    saveSettings(url, key, n8nUrl);
  });
  
  // Sidebar connection settings form
  document.getElementById('nav-settings-btn').addEventListener('click', () => {
    document.getElementById('settings-modal').classList.remove('hidden');
    if (connectionSettings) {
      document.getElementById('settings-supabase-url').value = connectionSettings.supabaseUrl || '';
      document.getElementById('settings-supabase-anon-key').value = connectionSettings.supabaseAnonKey || '';
      document.getElementById('settings-n8n-url').value = connectionSettings.n8nUrl || '';
    }
  });
  
  // Close connection settings modal
  document.getElementById('close-settings-modal').addEventListener('click', () => {
    document.getElementById('settings-modal').classList.add('hidden');
  });
  document.getElementById('cancel-settings-btn').addEventListener('click', () => {
    document.getElementById('settings-modal').classList.add('hidden');
  });
  
  // Submit connection settings modal
  document.getElementById('settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const url = document.getElementById('settings-supabase-url').value;
    const key = document.getElementById('settings-supabase-anon-key').value;
    const n8nUrl = document.getElementById('settings-n8n-url').value;
    saveSettings(url, key, n8nUrl);
    document.getElementById('settings-modal').classList.add('hidden');
  });

  // Auth form tabs
  document.getElementById('tab-login-btn').addEventListener('click', () => showAuthTab('login'));
  document.getElementById('tab-signup-btn').addEventListener('click', () => showAuthTab('signup'));

  // Auth form submissions
  document.getElementById('login-form').addEventListener('submit', handleLogin);
  document.getElementById('signup-form').addEventListener('submit', handleSignup);
  
  // Signout button
  document.getElementById('logout-btn').addEventListener('click', handleLogout);

  // Job creation modals
  document.getElementById('open-create-job-btn').addEventListener('click', () => {
    document.getElementById('job-modal-title').textContent = "Create Job Opening";
    document.getElementById('save-job-submit-btn').textContent = "Create Job";
    document.getElementById('create-job-form').reset();
    document.getElementById('edit-job-id').value = '';
    document.getElementById('create-job-modal').classList.remove('hidden');
  });
  
  document.getElementById('close-create-job-modal').addEventListener('click', () => {
    document.getElementById('create-job-modal').classList.add('hidden');
  });
  
  document.getElementById('cancel-create-job-btn').addEventListener('click', () => {
    document.getElementById('create-job-modal').classList.add('hidden');
  });
  
  document.getElementById('close-job-detail-btn').addEventListener('click', () => {
    closeJobDetailFlyout();
  });
  
  // Save Job Opening (Create / Update)
  document.getElementById('create-job-form').addEventListener('submit', handleJobSubmit);

  // Candidate Drag & Drop PDF upload
  const dropZone = document.getElementById('cv-drop-zone');
  const fileInput = document.getElementById('cv-file-input');
  
  dropZone.addEventListener('click', () => fileInput.click());
  
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('dragover');
  });
  
  dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('dragover');
  });
  
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    if (e.dataTransfer.files.length > 0) {
      processCVFile(e.dataTransfer.files[0]);
    }
  });
  
  fileInput.addEventListener('change', () => {
    if (fileInput.files.length > 0) {
      processCVFile(fileInput.files[0]);
    }
  });
  
  document.getElementById('remove-file-btn').addEventListener('click', () => {
    selectedFile = null;
    document.getElementById('selected-file-info').classList.add('hidden');
    dropZone.classList.remove('hidden');
    fileInput.value = '';
  });
  
  // Candidate Form submit
  document.getElementById('upload-candidate-form').addEventListener('submit', handleCandidateSubmit);
  
  // AI screening triggering
  document.getElementById('trigger-ai-screening-btn').addEventListener('click', (e) => {
    const candidateId = e.target.closest('button').getAttribute('data-id');
    triggerAIScreening(candidateId);
  });
  
  // Detail page back navigation
  document.getElementById('back-to-results-btn').addEventListener('click', () => {
    window.location.hash = '#results';
  });
  
  // HR Validation decision form submission
  document.getElementById('hr-validation-form').addEventListener('submit', handleHRValidationSubmit);
  
  // Results view filters change listeners
  document.getElementById('filter-job').addEventListener('change', renderResultsTable);
  document.getElementById('filter-recommendation').addEventListener('change', renderResultsTable);
  document.getElementById('filter-decision').addEventListener('change', renderResultsTable);
  document.getElementById('filter-status').addEventListener('change', renderResultsTable);
  
  const scoreSlider = document.getElementById('filter-score-range');
  const scoreVal = document.getElementById('score-val');
  scoreSlider.addEventListener('input', () => {
    scoreVal.textContent = scoreSlider.value;
    renderResultsTable();
  });
  
  document.getElementById('reset-filters-btn').addEventListener('click', async () => {
    document.getElementById('filter-job').value = 'all';
    scoreSlider.value = 0;
    scoreVal.textContent = 0;
    document.getElementById('filter-recommendation').value = 'all';
    document.getElementById('filter-decision').value = 'all';
    document.getElementById('filter-status').value = 'all';
    
    // Animate and disable refresh button during syncing
    const btn = document.getElementById('reset-filters-btn');
    btn.disabled = true;
    const originalHtml = btn.innerHTML;
    btn.innerHTML = '<div class="spinner"></div>';
    
    try {
      // Sync fresh records from Supabase
      await refreshData();
      showToast("Database synced and filters reset.", "success");
    } catch (e) {
      showToast("Sync failed: " + e.message, "error");
    } finally {
      btn.disabled = false;
      btn.innerHTML = originalHtml;
      lucide.createIcons();
    }
  });
}

// Check details of drag and drop file CV
function processCVFile(file) {
  if (file.type !== 'application/pdf') {
    showToast("Invalid file format. Please upload a PDF resume.", "error");
    return;
  }
  
  if (file.size > 5 * 1024 * 1024) {
    showToast("File size too large. PDF must be under 5MB.", "error");
    return;
  }
  
  selectedFile = file;
  
  document.getElementById('file-name-span').textContent = `${file.name} (${(file.size / 1024 / 1024).toFixed(2)} MB)`;
  document.getElementById('cv-drop-zone').classList.add('hidden');
  document.getElementById('selected-file-info').classList.remove('hidden');
}

// Authentication Actions
async function handleLogin(e) {
  e.preventDefault();
  const email = document.getElementById('login-email').value;
  const password = document.getElementById('login-password').value;
  const submitBtn = document.getElementById('login-submit-btn');
  
  submitBtn.disabled = true;
  submitBtn.innerHTML = '<div class="spinner"></div> Signing In...';
  
  try {
    const { error } = await supabaseClient.auth.signInWithPassword({ email, password });
    if (error) throw error;
    showToast("Logged in successfully!", "success");
  } catch (err) {
    showToast(`Authentication failed: ${err.message}`, "error");
    submitBtn.disabled = false;
    submitBtn.innerHTML = '<span>Sign In</span><i data-lucide="arrow-right"></i>';
    lucide.createIcons();
  }
}

async function handleSignup(e) {
  e.preventDefault();
  const displayName = document.getElementById('signup-name').value.trim();
  const email = document.getElementById('signup-email').value;
  const password = document.getElementById('signup-password').value;
  const submitBtn = document.getElementById('signup-submit-btn');
  
  submitBtn.disabled = true;
  submitBtn.innerHTML = '<div class="spinner"></div> Creating Account...';
  
  try {
    const { error } = await supabaseClient.auth.signUp({ 
      email, 
      password,
      options: {
        data: {
          display_name: displayName
        }
      }
    });
    if (error) throw error;
    showToast("Verification email or account created! Please sign in.", "info");
    showAuthTab('login');
  } catch (err) {
    showToast(`Registration failed: ${err.message}`, "error");
  } finally {
    submitBtn.disabled = false;
    submitBtn.innerHTML = '<span>Create Account</span><i data-lucide="user-plus"></i>';
    lucide.createIcons();
  }
}

async function handleLogout() {
  if (!supabaseClient) return;
  try {
    const { error } = await supabaseClient.auth.signOut();
    if (error) throw error;
    showToast("Logged out successfully.", "success");
    handleAuthRequired();
  } catch (err) {
    showToast(`Logout error: ${err.message}`, "error");
  }
}

// Save Job (Create or Edit)
async function handleJobSubmit(e) {
  e.preventDefault();
  const jobId = document.getElementById('edit-job-id').value;
  const title = document.getElementById('job-title-input').value;
  const desc = document.getElementById('job-description-input').value;
  const reqSkills = document.getElementById('job-skills-required').value;
  const niceSkills = document.getElementById('job-skills-nice').value;
  const rubric = document.getElementById('job-rubric-input').value;
  
  const submitBtn = document.getElementById('save-job-submit-btn');
  submitBtn.disabled = true;
  submitBtn.textContent = "Saving...";
  
  // Structure the job requirements
  const structuredReq = `
Job Description:
${desc.trim()}

Required Skills:
${reqSkills.trim()}

Nice-to-Have Skills:
${niceSkills.trim()}

Scoring Rubric:
${rubric.trim()}
`.trim();

  try {
    if (jobId) {
      // Update
      const { error } = await supabaseClient
        .from('jobs')
        .update({
          title,
          job_requirement: structuredReq,
          scoring_rubric: rubric
        })
        .eq('id', jobId);
        
      if (error) throw error;
      showToast("Job opening updated successfully!", "success");
    } else {
      // Insert
      const { error } = await supabaseClient
        .from('jobs')
        .insert({
          title,
          job_requirement: structuredReq,
          scoring_rubric: rubric
        });
        
      if (error) throw error;
      showToast("Job opening created successfully!", "success");
    }
    
    document.getElementById('create-job-modal').classList.add('hidden');
    refreshData();
  } catch (err) {
    showToast(`Database error: ${err.message}`, "error");
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = jobId ? "Save Changes" : "Create Job";
  }
}

function openEditJobModal(job) {
  document.getElementById('job-modal-title').textContent = "Edit Job Opening";
  document.getElementById('save-job-submit-btn').textContent = "Save Changes";
  document.getElementById('edit-job-id').value = job.id;
  document.getElementById('job-title-input').value = job.title;
  document.getElementById('job-rubric-input').value = job.scoring_rubric || '';
  
  // Parse fields out of structured requirements
  let desc = '';
  let req = '';
  let nice = '';
  const text = job.job_requirement || '';
  
  if (text.includes("Job Description:") && text.includes("Required Skills:")) {
    desc = text.split("Job Description:")[1].split("Required Skills:")[0].trim();
    req = text.split("Required Skills:")[1].split("Nice-to-Have Skills:")[0].trim();
    nice = text.split("Nice-to-Have Skills:")[1].split("Scoring Rubric:")[0].trim();
  } else {
    desc = text;
  }
  
  document.getElementById('job-description-input').value = desc;
  document.getElementById('job-skills-required').value = req;
  document.getElementById('job-skills-nice').value = nice;
  
  document.getElementById('create-job-modal').classList.remove('hidden');
}

// Candidate CV Uploader
async function handleCandidateSubmit(e) {
  e.preventDefault();
  const jobId = document.getElementById('upload-job-select').value;
  const name = document.getElementById('upload-candidate-name').value;
  const email = document.getElementById('upload-candidate-email').value;
  
  if (!selectedFile) {
    showToast("Please drag & drop or select a CV PDF file.", "error");
    return;
  }
  
  const submitBtn = document.getElementById('upload-submit-btn');
  submitBtn.disabled = true;
  submitBtn.innerHTML = '<div class="spinner"></div> Uploading CV...';
  
  try {
    // Generate UUID/Unique filepath for CV file
    const uniqueId = generateUUID();
    const cleanFileName = selectedFile.name.replace(/[^a-zA-Z0-9]/g, '_');
    const fileExt = 'pdf';
    const filePath = `cv_${uniqueId}.${fileExt}`;
    
    // 1. Upload file to Supabase Storage
    const { data: storageData, error: storageErr } = await supabaseClient.storage
      .from(BUCKET_NAME)
      .upload(filePath, selectedFile, {
        cacheControl: '3600',
        upsert: false
      });
      
    if (storageErr) {
      throw new Error(`Storage upload failed: ${storageErr.message}. Ensure bucket "${BUCKET_NAME}" exists in Supabase and RLS policies allow authenticated inserts.`);
    }
    
    // 2. Fetch CV File Public URL
    const { data: { publicUrl } } = supabaseClient.storage
      .from(BUCKET_NAME)
      .getPublicUrl(filePath);
      
    // 3. Save Candidate row in candidates table
    const { data: candidateData, error: dbErr } = await supabaseClient
      .from('candidates')
      .insert({
        job_id: jobId,
        candidate_name: name,
        candidate_email: email,
        cv_file_url: publicUrl,
        status: 'uploaded'
      })
      .select()
      .single();
      
    if (dbErr) throw dbErr;
    
    // Success: Update state & show workflow screen
    showUploadSuccess(candidateData);
    refreshData();
    
  } catch (err) {
    console.error(err);
    showToast(err.message, "error");
    submitBtn.disabled = false;
    submitBtn.innerHTML = '<i data-lucide="upload-cloud"></i> <span>Upload & Save Candidate</span>';
    lucide.createIcons();
  }
}

// Trigger n8n Webhook & Poll candidate state
async function triggerAIScreening(candidateId) {
  const cand = candidates.find(c => c.id === candidateId);
  const job = cand ? jobs.find(j => j.id === cand.job_id) : null;
  
  if (!cand || !job) {
    showToast("Invalid candidate metadata selected.", "error");
    return;
  }
  
  // Set UI state to processing
  updateScreeningTriggerUI('processing');
  
  const triggerBtn = document.getElementById('trigger-ai-screening-btn');
  const triggerDetailBtn = document.getElementById('trigger-detail-screening-btn');
  
  if (triggerBtn) triggerBtn.disabled = true;
  if (triggerDetailBtn) triggerDetailBtn.disabled = true;
  
  try {
    // 0. Clean up previous results to support fresh re-screening (avoids unique key violation in n8n insert)
    await supabaseClient
      .from('screening_results')
      .delete()
      .eq('candidate_id', candidateId);
      
    await supabaseClient
      .from('hr_validation')
      .delete()
      .eq('candidate_id', candidateId);

    // 1. Update candidate status in db to processing
    const { error: updateErr } = await supabaseClient
      .from('candidates')
      .update({ status: 'processing' })
      .eq('id', candidateId);
      
    if (updateErr) throw updateErr;
    
    // Refresh local cache status
    cand.status = 'processing';
    
    // 2. Send POST request to n8n production webhook
    const payload = {
      candidate_id: cand.id,
      job_id: job.id,
      cv_file_url: cand.cv_file_url,
      job_requirement: job.job_requirement
    };
    
    const response = await fetch(connectionSettings.n8nUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    
    if (!response.ok) {
      throw new Error(`n8n webhook responded with status ${response.status}`);
    }
    
    showToast("Screening started! Connecting with n8n workflow...", "info");
    
    // 3. Start polling the DB for the result
    startResultPolling(candidateId);
    
  } catch (err) {
    console.error("AI trigger failed:", err);
    showToast(`AI Screening Trigger Failed: ${err.message}`, "error");
    updateScreeningTriggerUI('failed', err.message);
    
    // Re-enable buttons
    if (triggerBtn) triggerBtn.disabled = false;
    if (triggerDetailBtn) triggerDetailBtn.disabled = false;
    
    // Revert status to uploaded in database
    await supabaseClient
      .from('candidates')
      .update({ status: 'uploaded' })
      .eq('id', candidateId);
    
    refreshData();
  }
}

// Submit HR Validation Note & update candidate decision
async function handleHRValidationSubmit(e) {
  e.preventDefault();
  const decisionVal = document.querySelector('input[name="hr_decision"]:checked').value;
  const noteVal = document.getElementById('validation-note').value;
  
  const submitBtn = document.getElementById('validation-submit-btn');
  submitBtn.disabled = true;
  submitBtn.innerHTML = '<div class="spinner"></div> Submitting validation...';
  
  // Map decisions to corresponding candidate status
  let statusVal = 'screened';
  if (decisionVal === 'Approve for Interview') statusVal = 'approved_interview';
  if (decisionVal === 'Backup Candidate') statusVal = 'backup';
  if (decisionVal === 'Reject') statusVal = 'rejected';
  if (decisionVal === 'Need Manual Review') statusVal = 'manual_review';
  
  const cand = candidates.find(c => c.id === selectedCandidateId);
  if (!cand) return;
  
  try {
    // 1. Submit HR validation record.
    // Check if validation already exists for candidate
    const existingVal = hrValidations.find(v => v.candidate_id === selectedCandidateId);
    
    const nickname = currentUser.user_metadata?.display_name || currentUser.email.split('@')[0];
    
    if (existingVal) {
      // Update
      const { error } = await supabaseClient
        .from('hr_validation')
        .update({
          hr_decision: decisionVal,
          validation_note: noteVal,
          validated_by: nickname,
          validated_at: new Date().toISOString()
        })
        .eq('id', existingVal.id);
        
      if (error) throw error;
    } else {
      // Insert
      const { error } = await supabaseClient
        .from('hr_validation')
        .insert({
          candidate_id: selectedCandidateId,
          job_id: cand.job_id,
          hr_decision: decisionVal,
          validation_note: noteVal,
          validated_by: nickname,
          validated_at: new Date().toISOString()
        });
        
      if (error) throw error;
    }
    
    // 2. Update candidate status in db
    const { error: statusErr } = await supabaseClient
      .from('candidates')
      .update({ status: statusVal })
      .eq('id', selectedCandidateId);
      
    if (statusErr) throw statusErr;
    
    showToast("HR Validation Submitted Successfully!", "success");
    
    // Refresh and update UI
    await refreshData();
    
  } catch (err) {
    showToast(`Submission failed: ${err.message}`, "error");
  } finally {
    submitBtn.disabled = false;
    submitBtn.innerHTML = '<i data-lucide="check-square"></i> <span>Submit Validation Decision</span>';
    lucide.createIcons();
  }
}

/* ==========================================================================
   HELPER UTILITIES
   ========================================================================== */

function parseArrayField(field, delimiter = ',') {
  if (!field) return [];
  if (Array.isArray(field)) return field;
  
  if (typeof field === 'string') {
    const trimmed = field.trim();
    // Check if it looks like a JSON array
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map(item => typeof item === 'string' ? item.trim() : item);
        }
      } catch (e) {
        console.warn("Failed to parse field as JSON array:", e);
      }
    }
    
    // Fallback: clean brackets/quotes and split
    const cleanStr = trimmed
      .replace(/^\[|\]$/g, '') // remove outer brackets
      .replace(/^"|"$/g, '')   // remove outer quotes
      .trim();
      
    if (!cleanStr) return [];
    
    return cleanStr.split(delimiter).map(item => {
      return item.trim()
        .replace(/^["']|["']$/g, '') // remove surrounding quotes
        .trim();
    }).filter(item => item);
  }
  
  return [];
}

function generateUUID() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Safe fallback UUID generator
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

function showToast(message, type = 'success') {
  const container = document.getElementById('toast-container');
  
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  
  let icon = 'check-circle-2';
  if (type === 'error') icon = 'alert-octagon';
  if (type === 'info') icon = 'info';
  
  toast.innerHTML = `
    <div class="toast-icon-box">
      <i data-lucide="${icon}"></i>
    </div>
    <span>${message}</span>
  `;
  
  container.appendChild(toast);
  lucide.createIcons();
  
  // Animation transition out
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(100%)';
    toast.style.transition = 'all 0.5s ease';
    setTimeout(() => {
      toast.remove();
    }, 500);
  }, 4000);
}

function escapeHTML(str) {
  if (!str) return '';
  return str.replace(/[&<>'"]/g, 
    tag => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;'
    }[tag] || tag)
  );
}
