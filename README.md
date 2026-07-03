# Smart Candidate Screening HR - Setup & Integration Guide

Welcome to the **Smart Candidate Screening HR** web application. This application serves as the frontend for recruiters to manage jobs, upload candidates, trigger AI CV screening via n8n, view reports, and input final HR validations.

---

## 1. Project Overview & Features

**Smart Candidate Screening HR** is a modern, high-performance recruitement portal built to streamline candidate evaluations using AI-driven automation. 

### Key Features:
* **Job Openings Management:** Create and edit job requirements, required/nice-to-have skills, and custom scoring rubrics.
* **Secure CV Upload:** Upload candidate PDF resumes directly to a secure Supabase Storage bucket (`cv_files`).
* **Automated AI Screening Workflow:** Triggers an n8n workflow that downloads the CV, extracts text, matches it against job descriptions using LLMs, and returns structured ratings.
* **Match Index Progress Ring:** Visualizes the candidate compatibility rating using a beautiful, interactive progress ring.
* **Skills, Gaps, & Risk Annotations:** Highlights matching skills, lists missing credentials, flags potential hiring risks, and auto-generates custom interview questions.
* **HR Validation Panel:** Allows recruiters to validate candidate reports and log final choices (*Approve*, *Backup*, *Reject*, *Need Manual Review*) with custom text feedback.
* **Personalized Nickname Profile:** Supports user-customized profile nicknames displayed dynamically in the portal sidebar and audit logs.
* **Self-Healing Infrastructure:** Equipped with browser UUID fallback generators, double-run protection (cleans up old entries on retry), and safety check overrides to prevent system freezes.

---

## 2. Architecture & Data Flow

Below is the layout of the system components and how data propagates from the frontend to the LLM model and database:

```mermaid
graph TD
    %% Frontend Client
    subgraph Client [Recruiter Browser]
        FE[Smart Candidate Screening UI]
    end

    %% Database & Storage
    subgraph Database [Supabase Cloud]
        DB_Jobs[(jobs Table)]
        DB_Cands[(candidates Table)]
        DB_Screen[(screening_results Table)]
        DB_Val[(hr_validation Table)]
        Bucket[(cv_files Storage Bucket)]
    end

    %% n8n Integration
    subgraph Automations [n8n Workflow]
        Webhook[Webhook Trigger]
        Downloader[Fetch CV PDF]
        Parser[Extract PDF Text]
        LLM[LLM Engine / Groq / OpenAI]
        InsertDB[Supabase Insert Node]
    end

    %% Flow arrows
    FE -->|1. Create / Edit| DB_Jobs
    FE -->|2. Register candidate & Upload PDF| DB_Cands
    FE -->|3. Upload file| Bucket
    FE -->|4. Trigger Webhook POST| Webhook
    
    Webhook -->|A. Get File Link| Downloader
    Downloader -->|B. Read File| Parser
    Parser -->|C. Send CV Text + Rubric| LLM
    LLM -->|D. Return Structured Analysis| InsertDB
    InsertDB -->|E. Write results| DB_Screen
    
    FE -->|5. Polls for changes / Self-heal| DB_Screen
    FE -->|6. Save HR validation decision| DB_Val
```

---

## 3. Supabase Database Schema

To initialize the database tables, run the following SQL scripts in the **SQL Editor** of your Supabase console:

```sql
-- 1. Create Jobs Table
CREATE TABLE jobs (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  title TEXT NOT NULL,
  job_requirement TEXT NOT NULL,
  scoring_rubric TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- Enable RLS on Jobs
ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Allow authenticated read/write access to jobs" ON jobs
  FOR ALL TO authenticated USING (true) WITH CHECK (true);


-- 2. Create Candidates Table
CREATE TABLE candidates (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  job_id UUID REFERENCES jobs(id) ON DELETE CASCADE NOT NULL,
  candidate_name TEXT NOT NULL,
  candidate_email TEXT NOT NULL,
  cv_file_url TEXT NOT NULL,
  status TEXT DEFAULT 'uploaded' CHECK (status IN ('uploaded', 'processing', 'screened', 'approved_interview', 'backup', 'rejected', 'manual_review')) NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- Enable RLS on Candidates
ALTER TABLE candidates ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Allow authenticated read/write access to candidates" ON candidates
  FOR ALL TO authenticated USING (true) WITH CHECK (true);


-- 3. Create Screening Results Table
CREATE TABLE screening_results (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  candidate_id UUID REFERENCES candidates(id) ON DELETE CASCADE NOT NULL UNIQUE,
  job_id UUID REFERENCES jobs(id) ON DELETE CASCADE NOT NULL,
  match_score NUMERIC NOT NULL CHECK (match_score >= 0 AND match_score <= 100),
  skill_match TEXT NOT NULL, -- Comma-separated skills matching / JSON Arrays
  gap TEXT NOT NULL, -- Bullets list / JSON Arrays
  recommendation TEXT NOT NULL, -- "Highly Recommended", etc.
  experience_summary TEXT NOT NULL,
  suggested_interview_questions TEXT NOT NULL,
  risk_notes TEXT,
  ai_notes TEXT,
  status TEXT DEFAULT 'completed' NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- Enable RLS on Screening Results
ALTER TABLE screening_results ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Allow authenticated read/write access to screening_results" ON screening_results
  FOR ALL TO authenticated USING (true) WITH CHECK (true);


-- 4. Create HR Validation Table
CREATE TABLE hr_validation (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  candidate_id UUID REFERENCES candidates(id) ON DELETE CASCADE NOT NULL UNIQUE,
  job_id UUID REFERENCES jobs(id) ON DELETE CASCADE NOT NULL,
  hr_decision TEXT NOT NULL CHECK (hr_decision IN ('Approve for Interview', 'Backup Candidate', 'Reject', 'Need Manual Review')),
  validation_note TEXT NOT NULL,
  validated_by TEXT NOT NULL, -- User Nickname / Display Name
  validated_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- Enable RLS on HR Validation
ALTER TABLE hr_validation ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Allow authenticated read/write access to hr_validation" ON hr_validation
  FOR ALL TO authenticated USING (true) WITH CHECK (true);
```

> [!IMPORTANT]
> **Database Fix Note:** The `validated_by` column on `hr_validation` must be of type **`TEXT`** (not `UUID`) to allow storing recruiter nicknames (e.g., `Indri`). If you previously created it as a UUID referencing auth.users, run the following SQL command in your Supabase SQL Editor:
> ```sql
> ALTER TABLE hr_validation DROP CONSTRAINT IF EXISTS hr_validation_validated_by_fkey;
> ALTER TABLE hr_validation ALTER COLUMN validated_by TYPE TEXT;
> ```

---

## 4. Storage Setup (Supabase Storage)

1. Open your **Supabase Dashboard** and navigate to **Storage**.
2. Click **New Bucket** and name it `cv_files`.
3. Keep the bucket **Public** (recommended for easy CV retrieval via `getPublicUrl()`).
4. Add the following **Storage RLS Policies** for `cv_files`:
   * **SELECT Policy**: Allow read access for `authenticated` users.
   * **INSERT Policy**: Allow insert access for `authenticated` users.

---

## 5. n8n Integration Details

When HR clicks the **Start AI Screening** button, the frontend sends an HTTP POST request to your specified n8n Webhook URL.

### Webhook POST Request Payload:
```json
{
  "candidate_id": "c1f71df4-cfcf-40ea-9bfd-4638a1bf185c",
  "job_id": "c6204b12-9c3f-40e9-9be9-a1bfa49c3b88",
  "cv_file_url": "https://[your-project].supabase.co/storage/v1/object/public/cv_files/cv_filename.pdf",
  "job_requirement": "Job Description:\nReact Dev...\n\nRequired Skills:\nReact, CSS..."
}
```

### Smart Mathematical Score Scaling:
Because different LLMs output compatibility ratings differently (some as decimal weights like `0.8` and others as raw index bounds like `80`), map the `match_score` inside your final Supabase Database Node using this smart expression to prevent scaling bugs:
```javascript
{{ parseFloat($node["Parse JSON"].json.match_score) <= 1 ? Math.round(parseFloat($node["Parse JSON"].json.match_score) * 100) : Math.round(parseFloat($node["Parse JSON"].json.match_score)) }}
```

---

## 6. Self-Healing Features

This application is built with defensive frontend practices to prevent errors:
* **UUID Fallback Generator:** Standard browsers block `crypto.randomUUID()` when opening files locally via `file://` protocol. The app provides a pure Javascript mathematical fallback UUID generator, ensuring file uploads never freeze.
* **SQL Duplication Protection:** If you trigger a re-screening for a candidate, the frontend automatically runs cleanup `DELETE` queries for `screening_results` and `hr_validation` rows before firing n8n. This prevents n8n's insert nodes from crashing on database unique-key violations.
* **Smart UI Auto-recovery:** If a candidate is marked as `'processing'` in the database but the analysis results already exist, the page automatically resolves the state, marks the candidate as `'screened'`, and displays the report, preventing stuck spinner loops.

---

## 7. Run the App Locally

Since the application is built entirely as a Single Page Application (SPA) using HTML, CSS, and Vanilla JavaScript, no build tooling or complex server setup is required.

### Option A: Local Python Server (Recommended)
Open a terminal in the project directory and run:
```bash
python -m http.server 8000
```
Then navigate to [http://localhost:8000](http://localhost:8000) in your web browser.

### Option B: Local Node static server (npx)
```bash
npx live-server
```

### Option C: Double-click index.html
You can open `index.html` directly in a browser. However, using a local HTTP server is recommended to prevent browser CORS blockages during file uploads and n8n webhook triggers.
