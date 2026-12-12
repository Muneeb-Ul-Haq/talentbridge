# Job Referral Autopilot

A free ($0/month), fully automated AI Training & RLHF job board with your
referral links attached, plus a pre-vetted candidate talent pool.
You manage everything from a Google Sheet on your Chromebook — no code.

## How it works (the whole system in 30 seconds)

1. **Google Sheet = your control panel.** You paste referral links there.
2. **GitHub Actions = the robot.** Every 4 hours it fetches new jobs from
   company career feeds (Greenhouse / Lever / Ashby public feeds), cleans and
   tags them with AI (Gemini free tier), attaches your referral links, removes
   closed jobs, and updates the website files.
3. **Cloudflare Pages = your website.** Free hosting, free HTTPS, updates
   itself ~30 seconds after each robot run.
4. **Tally forms = candidate intake.** One public form on the website
   (talent pool), one private form just for you (quick-add a platform).
5. **Apps Script + Brevo/Gmail = auto emails.** New candidates are AI-scored
   1–10 and get a welcome email automatically.

Jobs come from two sources: real postings on public ATS feeds, and
"rolling applications" platform listings (micro1, Outlier, DataAnnotation,
Alignerr, Mindrift…) because annotator roles are never posted to ATS feeds.

## One-time setup checklist (plain language, ~30–45 min total)

You need free accounts: Google (you have it), GitHub, Cloudflare, Tally,
Brevo, Google AI Studio. No credit card anywhere.

### 1. GitHub (stores the website + runs the robot)
- Create a **public** repository named `job-referral-autopilot`
  (public = free unlimited robot minutes).
- Upload all files from this folder to it.
- Repo → Settings → Secrets and variables → Actions → add:
  - Secret `GEMINI_API_KEY` — free key from https://aistudio.google.com
    (Get API key → Create). Optional but recommended; site works without it.
  - Variable `SITE_URL` — your website address once Cloudflare gives it
    (step 2), e.g. `https://job-referral-autopilot.pages.dev`

### 2. Cloudflare Pages (your free website)
- Cloudflare dashboard → Workers & Pages → Create → Pages →
  Connect to Git → pick the `job-referral-autopilot` repo.
- Build settings: framework **None**, build command **empty**,
  output directory **`public`**.
- Deploy. You get a free `*.pages.dev` address with HTTPS.
  Put that address in GitHub variable `SITE_URL` (step 1).

### 3. Google Sheet (your control panel)
- Create a spreadsheet named **Job Referral Autopilot** with 3 tabs:
  - `Referrals` with headers:
    `Platform_Name | Careers_URL | ATS_Type | ATS_Slug | Referral_Link | Pay_Range | Categories | Status | Link_Mode`
  - `Jobs` (can stay empty — the website data lives in GitHub)
  - `Candidates` with headers:
    `Timestamp | Full Name | Email | Primary Skill | Country | LinkedIn/Resume URL | Score | Top Skills | Welcome Sent`
- Copy the platform rows from `data/referrals.json` into `Referrals`
  (one row per platform; Categories separated by commas).
- Extensions → Apps Script → delete the sample code → paste everything from
  `apps-script/Code.gs` → Save.
- Apps Script → Project Settings (gear) → Script Properties → add:
  - `GITHUB_TOKEN` — GitHub → Settings → Developer settings →
    Fine-grained tokens → generate for this repo only, with
    **Contents: Read and write** + **Actions: Read and write**
  - `GITHUB_REPO` — e.g. `your-username/job-referral-autopilot`
  - `GEMINI_API_KEY` — same free key as step 1
  - `BREVO_API_KEY` + `BREVO_SENDER` — optional (step 5); Gmail is the fallback
  - `SITE_URL` — your `*.pages.dev` address
- Back in Apps Script, run `installTriggers` once and approve permissions.
  Reload the Sheet — you'll see a **⚡ Website Autopilot** menu.

### 4. Tally forms (free)
- **Public form** "Join Pre-Vetted AI Talent Pool": Full Name, Email,
  Primary Skill (Coding / STEM / Writing / Languages), Country,
  LinkedIn/Resume URL. Tally → Integrations → Google Sheets → connect it to
  the `Candidates` tab. Embed/share its link in the website's Talent Pool tab.
  Turn on Tally's spam protection.
- **Private form** "Quick-Add Platform" (just for you — bookmark it):
  Platform_Name, Careers_URL, Referral_Link, Pay_Range, Categories.
  Connect it to the `Referrals` tab, Status default `Active`.
  Don't share this link publicly.

### 5. Brevo (free emails, optional but recommended)
- Create free Brevo account (300 emails/day free), verify your sender email,
  copy the API key into Apps Script Properties (`BREVO_API_KEY`,
  `BREVO_SENDER`). Without Brevo, welcome emails go via your Gmail instead.

### 6. First run
- In the Sheet: **⚡ Website Autopilot → Update Website Now**.
- Wait ~2 minutes, open your `*.pages.dev` site — jobs are live.
- After that, the robot runs itself every 4 hours. A weekly top-10 digest
  appears every Sunday as a GitHub Issue in your repo (copy it into an email
  or newsletter).

## Daily use cheat sheet (that's all you ever do)

- **Add your referral link:** paste it in the `Referrals` tab next to the
  company → ⚡ Website Autopilot → Update Website Now. Done.
- **Add a new platform:** use your private Quick-Add Tally form, or add a row
  in `Referrals` (Status `Active`, Link_Mode `direct_ats` unless the platform
  allows referral parameters → `append_param`).
- **Pause a platform:** set its Status to `Paused` → Update Website Now.
- **See candidates:** open the `Candidates` tab — score and welcome-email
  status fill in automatically every 4 hours.

## Referral link modes (stay compliant)

- `direct_ats` (default): Apply goes straight to the job posting; platform
  cards use your referral link if you pasted one.
- `append_param`: your referral code is attached to every job link
  (e.g. micro1 `referralCode=YOUR_CODE`). Only use where the platform
  explicitly allows public referral links.
- `general_redirect`: Apply goes to the official careers page only
  (for platforms that restrict referral deep-links).

## Compliance notes

- Only public, unauthenticated career feeds are read. No logins bypassed,
  no scraping behind auth walls.
- The site is an independent aggregator — no company trademark in the name,
  non-affiliation + FTC referral disclosure shown to visitors.
- Platform listings are labelled "rolling applications", never fake postings.
- Secrets live only in GitHub Secrets and Apps Script Properties — never in
  the Sheet, the code, or the website.
- Candidate emails respect a daily cap (50/day in `Code.gs`) well under
  Brevo/Gmail free limits. Only email people who submitted the form.

## Files

| File | What it is |
|---|---|
| `scripts/autopilot.py` | The robot: fetch → clean/tag → referral links → rebuild site data |
| `data/referrals.json` | Mirror of your Sheet's Referrals tab (21 platforms seeded) |
| `public/` | Website (index.html + generated jobs.json, platforms.json, job pages) |
| `.github/workflows/sync.yml` | Robot schedule: every 4 hours + manual button |
| `.github/workflows/digest.yml` | Sunday top-10 digest as a GitHub Issue |
| `apps-script/Code.gs` | Sheet menu, push-to-GitHub, candidate scoring + welcome emails |
