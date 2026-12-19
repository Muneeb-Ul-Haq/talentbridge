#!/usr/bin/env python3
"""
Job Referral Autopilot — backend sync engine ($0, stdlib only).

Reads data/referrals.json (GitHub-side mirror of the Google Sheet "Referrals"
tab; Apps Script pushes edits here), polls public unauthenticated ATS feeds
(Greenhouse / Lever / Ashby), keeps AI-training / RLHF-relevant roles,
enriches them (Gemini free tier if GEMINI_API_KEY is set, heuristic fallback
otherwise), applies per-platform referral rules, and regenerates the static
site data in public/:

  public/jobs.json          all active jobs (frontend reads this)
  public/platforms.json     active platforms + live job counts
  public/_redirects         Cloudflare Pages /go/<company-slug> 302 rules
  public/jobs/<slug>.html   static SEO page per job (JobPosting JSON-LD)
  public/sitemap.xml        from SITE_URL env (default placeholder)

Dead-link pruning is automatic: outputs are regenerated from scratch each
run, so a job that disappears from its feed disappears from the site.
Evergreen "platform listings" (rolling applications at micro1, Outlier,
DataAnnotation, Alignerr, Mindrift, Mercor experts, ...) persist, because
annotator/expert roles are not posted to ATS feeds.

Referral rules (link_mode per platform, default direct_ats):
  append_param     ATS job URL gets the referral param appended
                   (referral_link may be a full URL with ?referralCode=XXXX
                    or just "referralCode=XXXX"); platform listing links
                   straight to referral_link.
  general_redirect Always link to careers_url (restricted platforms);
                   frontend shows a "copy exact role title" helper.
  direct_ats       Link straight to the ATS posting; platform listing uses
                   referral_link if set, else careers_url.
If referral_link is empty, everything falls back to careers/ATS URLs, so the
site works before the owner pastes any referral links.

Usage:
  python3 scripts/autopilot.py            # full sync, writes public/
  python3 scripts/autopilot.py --dry-run  # same, no secrets needed
  python3 scripts/autopilot.py --digest   # print weekly top-10 markdown

Env: GEMINI_API_KEY (optional), SITE_URL (optional),
     GEMINI_MAX_CALLS (default 40), GEMINI_BUDGET_SECONDS (default 480),
     GEMINI_TIMEOUT_SECONDS (default 15)
No secrets in code.
"""
import argparse, hashlib, html, json, os, re, sys, time, urllib.parse, urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REFERRALS_PATH = ROOT / "data" / "referrals.json"
JOB_REFERRALS_PATH = ROOT / "data" / "job_referrals.json"
MANUAL_JOBS_PATH = ROOT / "data" / "manual_jobs.json"
PUBLIC = ROOT / "public"
UA = {"User-Agent": "JobReferralAutopilot/1.0 (public ATS feed reader)"}
TIMEOUT = 30
SITE_URL = os.environ.get("SITE_URL", "https://talentbridge-r0w.pages.dev").rstrip("/")
FTC_DISCLOSURE = (
    "Disclosure: This is an independent job aggregator, not affiliated with "
    "the companies listed. Some Apply links are referral links — if you sign "
    "up or get hired through them, we may earn a commission at no extra "
    "cost to you."
)

INCLUDE = re.compile(
    r"(ai trainer|rlhf|data annotat|annotation|human feedback|model eval|"
    r"evaluator|red team|prompt|labell?er|labeling|rater|reviewer|"
    r"domain expert|subject matter expert|\bsme\b|expert|tutor|"
    r"coding expert|math expert|science expert|medical expert|legal expert|"
    r"writing expert|researcher|contributor|contractor|freelanc|"
    r"data quality|quality analyst|linguist|transcri|locali[sz]ation)",
    re.I)
EXCLUDE = re.compile(
    r"(account executive|sales|recruit|people ops|human resources|"
    r"chief|vp |vice president|director of|head of|general counsel|"
    r"finance manager|controller|marketing manager|growth|brand|"
    r"customer success|support engineer|solutions architect|"
    r"software engineer|backend|frontend|full.?stack|devops|"
    r"product manager|product designer|data scientist|ml engineer|"
    r"machine learning engineer|research scientist|intern\b)",
    re.I)

# Skill tags used by the frontend filters. Order matters (specific first).
DOMAIN_RULES = [
    ("Medical",  r"(medical|clinical|health|pharma|biology|chemistry|nurse|doctor|life science)"),
    ("Legal",    r"(legal|law|attorney|paralegal)"),
    ("Finance",  r"(finance|financial|accounting|banking|insurance|investment)"),
    ("Math",     r"(math|algebra|calculus|statistics)"),
    ("Language", r"(linguist|language|transcri|locali[sz]ation|translation|hindi|urdu|spanish|french|german)"),
    ("Coding",   r"(cod|software|python|javascript|developer|programming)"),
    ("Writing",  r"(writ|editor|content|copy|journal)"),
    ("STEM",     r"(stem|science|physics|engineering|research)"),
]
DOMAIN_TAGS = [d for d, _ in DOMAIN_RULES] + ["Generalist"]

PLATFORM_LISTINGS = {
    "micro1": "AI Expert / Trainer roles (rolling applications)",
    "Outlier": "AI Trainer roles — coding, math, science, writing (rolling applications)",
    "DataAnnotation": "AI Trainer / Chatbot Evaluator roles (rolling applications)",
    "Alignerr": "Domain Expert / AI Trainer roles (rolling applications)",
    "Mindrift": "AI Tutor / Expert roles (rolling applications)",
    "Mercor": "Expert roles for AI labs (rolling applications)",
    "Handshake": "AI Fellow / Expert roles (rolling applications)",
    "Surge AI": "Expert AI Trainer roles (rolling applications)",
    "AfterQuery": "Professional Expert roles (rolling applications)",
    "Terac": "Expert AI Training projects (rolling applications)",
    "Sapien": "AI Trainer / Data Labeling roles (rolling applications)",
    "Toloka": "AI Trainer / Rater roles (rolling applications)",
    "Appen": "AI Data / Search Evaluation roles (rolling applications)",
    "Invisible Technologies": "Expert / Operations roles (rolling applications)",
    "Labelbox": "Alignerr Expert roles via Labelbox (rolling applications)",
    "Prolific": "Research Participant / Expert studies (rolling applications)",
    "Karya": "Data Work / Annotation roles (rolling applications)",
}


def http_json(url, headers=None, data=None, method=None, timeout=TIMEOUT):
    req = urllib.request.Request(url, headers={**UA, **(headers or {})},
                                 data=data, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        body = r.read().decode("utf-8", "replace")
        return json.loads(body) if body.strip() else None


def strip_html(text):
    if not text:
        return ""
    text = re.sub(r"<[^>]+>", " ", html.unescape(text))
    return re.sub(r"\s+", " ", text).strip()


def slugify(text):
    s = re.sub(r"[^a-z0-9]+", "-", str(text).lower()).strip("-")
    return s[:90] or "job"


def esc(text):
    return html.escape(str(text or ""), quote=True)


# ---------- ATS fetchers (public, unauthenticated feeds only) ----------
def fetch_greenhouse(slug):
    d = http_json(f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs?content=true")
    return [{
        "external_job_id": f"greenhouse:{j['id']}",
        "title": j.get("title", "").strip(),
        "location": (j.get("location") or {}).get("name"),
        "apply_url": j.get("absolute_url"),
        "description": strip_html(j.get("content", ""))[:12000],
    } for j in d.get("jobs", [])]


def fetch_lever(slug):
    d = http_json(f"https://api.lever.co/v0/postings/{slug}?mode=json")
    out = []
    for j in d if isinstance(d, list) else []:
        cats = j.get("categories") or {}
        out.append({
            "external_job_id": f"lever:{j['id']}",
            "title": j.get("text", "").strip(),
            "location": cats.get("location"),
            "apply_url": j.get("hostedUrl") or j.get("applyUrl"),
            "description": strip_html(j.get("descriptionPlain") or j.get("description", ""))[:12000],
        })
    return out


def fetch_ashby(slug):
    d = http_json(f"https://api.ashbyhq.com/posting-api/job-board/{slug}?includeCompensation=true")
    out = []
    for j in d.get("jobs", []):
        comp = j.get("compensation") or {}
        out.append({
            "external_job_id": f"ashby:{j['id']}",
            "title": j.get("title", "").strip(),
            "location": j.get("location"),
            "apply_url": j.get("applyUrl") or j.get("jobUrl"),
            "description": strip_html(j.get("descriptionHtml", ""))[:12000],
            "compensation_summary": comp.get("compensationTierSummary"),
        })
    return out


FETCHERS = {"greenhouse": fetch_greenhouse, "lever": fetch_lever, "ashby": fetch_ashby}


# ---------- Referral router ----------
def referral_param(referral_link):
    """Extract 'key=value' param from a referral link or bare param string."""
    link = (referral_link or "").strip()
    if not link:
        return ""
    if "=" in link and "://" not in link:
        return link.lstrip("?&")
    qs = urllib.parse.urlparse(link).query
    return qs  # may be '' if the referral is path-based


_job_referrals = None
def job_referral_override(job):
    """Per-job referral link (many platforms issue one link per job).
    data/job_referrals.json maps external_job_id OR original apply_url
    to the owner's per-job referral URL. Wins over platform-level rules."""
    global _job_referrals
    if _job_referrals is None:
        try:
            _job_referrals = json.loads(JOB_REFERRALS_PATH.read_text())
        except Exception:
            _job_referrals = {}
    for key in (job.get("external_job_id"), job.get("apply_url")):
        if key and _job_referrals.get(str(key)):
            return str(_job_referrals[str(key)]).strip()
    return ""

def route_apply_url(platform, job, is_platform_listing=False):
    override = job_referral_override(job)
    if override:
        return override
    mode = (platform.get("link_mode") or "direct_ats").strip()
    referral = (platform.get("referral_link") or "").strip()
    careers = (platform.get("careers_url") or "").strip()
    url = job.get("apply_url") or careers
    if mode == "general_redirect":
        return careers or url
    if is_platform_listing:
        return referral or careers or url
    if mode == "append_param" and referral:
        param = referral_param(referral)
        if param:
            sep = "&" if "?" in url else "?"
            return f"{url}{sep}{param}"
        return referral  # path-based referral link: use it as-is
    return url  # direct_ats


def go_url(platform):
    """Cloaked /go/<slug> target: referral if set, else careers page."""
    if (platform.get("link_mode") or "") == "general_redirect":
        return (platform.get("careers_url") or "").strip()
    return (platform.get("referral_link") or "").strip() or \
           (platform.get("careers_url") or "").strip()


# ---------- Enrichment: Gemini (optional) + heuristic fallback ----------
def heuristic_enrich(job):
    text = job["title"]
    if not any(re.search(p, text, re.I) for _, p in DOMAIN_RULES):
        text = f"{job['title']} {job.get('description', '')[:800]}"
    domain = "Generalist"
    for name, pat in DOMAIN_RULES:
        if re.search(pat, text, re.I):
            domain = name
            break
    pay = None
    m = re.search(r"\$\s?(\d{1,3})(?:\s?[-–]\s?\$?\s?(\d{1,3}))?\s?(?:/|per\s)?\s?(?:hr|hour)",
                  f"{job['title']} {job.get('description', '')[:4000]}", re.I)
    if m:
        lo, hi = int(m.group(1)), int(m.group(2) or m.group(1))
        if 3 <= lo <= 500:
            pay = round((lo + hi) / 2, 2)
    tips = [
        f"Mirror the exact language of the {job['title']} posting in your application; screeners match on domain keywords first.",
        "Prepare 2-3 short examples showing careful, rubric-based judgment (accuracy over speed) — that is what RLHF/annotation assessments test.",
        "Complete any sample task slowly and re-read instructions twice; most rejections are instruction-following misses, not knowledge gaps.",
    ]
    summary = strip_html(job.get("description", ""))[:180].strip()
    return domain, pay, tips, summary


def _env_int(name, default):
    try:
        return max(0, int(os.environ.get(name, default)))
    except (TypeError, ValueError):
        return default


# Hard budget so enrichment can never eat the whole 20-minute workflow:
# after the call/time budget (or 3 straight failures) every remaining job
# uses the heuristic fallback, which needs no network.
GEMINI_MAX_CALLS = _env_int("GEMINI_MAX_CALLS", 40)
GEMINI_BUDGET_SECONDS = _env_int("GEMINI_BUDGET_SECONDS", 480)
GEMINI_TIMEOUT = max(1, _env_int("GEMINI_TIMEOUT_SECONDS", 15))
_gemini_state = {"calls": 0, "failures": 0, "deadline": None, "stopped": False}


def _gemini_budget_ok():
    st = _gemini_state
    if st["stopped"]:
        return False
    if st["deadline"] is None:
        st["deadline"] = time.monotonic() + GEMINI_BUDGET_SECONDS
    reason = None
    if st["calls"] >= GEMINI_MAX_CALLS:
        reason = f"call budget {GEMINI_MAX_CALLS} reached"
    elif time.monotonic() >= st["deadline"]:
        reason = f"time budget {GEMINI_BUDGET_SECONDS}s reached"
    elif st["failures"] >= 3:
        reason = "3 consecutive failures (circuit breaker)"
    if reason:
        st["stopped"] = True
        print(f"  gemini budget: {reason} after {st['calls']} calls; "
              "heuristic fallback for the rest of this run", file=sys.stderr)
        return False
    return True


def gemini_enrich(job):
    key = os.environ.get("GEMINI_API_KEY")
    if not key or not _gemini_budget_ok():
        return None
    _gemini_state["calls"] += 1
    prompt = (
        "You enrich AI-training job listings. Reply with ONLY JSON: "
        '{"domain_tag":"Coding|Math|STEM|Medical|Legal|Finance|Language|Writing|Generalist",'
        '"hourly_pay_estimate": number or null,'
        '"summary":"one concise sentence",'
        '"prep_tips":["tip1","tip2","tip3"]}\n'
        f"Title: {job['title']}\nDescription: {job.get('description', '')[:6000]}"
    )
    url = ("https://generativelanguage.googleapis.com/v1beta/models/"
           f"gemini-3.5-flash-lite:generateContent?key={key}")
    try:
        d = http_json(url, headers={"Content-Type": "application/json"},
                      data=json.dumps({"contents": [{"parts": [{"text": prompt}]}],
                                       "generationConfig": {"responseMimeType": "application/json"}}).encode(),
                      method="POST", timeout=GEMINI_TIMEOUT)
        parsed = json.loads(d["candidates"][0]["content"]["parts"][0]["text"])
        domain = parsed.get("domain_tag") if parsed.get("domain_tag") in DOMAIN_TAGS else "Generalist"
        pay = parsed.get("hourly_pay_estimate")
        tips = [str(t)[:300] for t in (parsed.get("prep_tips") or [])][:3]
        if len(tips) < 3:
            _gemini_state["failures"] += 1
            return None
        _gemini_state["failures"] = 0
        return domain, (float(pay) if isinstance(pay, (int, float)) else None), \
            tips, str(parsed.get("summary") or "")[:240]
    except Exception as e:
        _gemini_state["failures"] += 1
        print(f"  gemini fallback ({type(e).__name__})", file=sys.stderr)
        return None


def enrich(job):
    return gemini_enrich(job) or heuristic_enrich(job)


def relevant(title):
    return bool(INCLUDE.search(title)) and not EXCLUDE.search(title)


def badge_for(job, is_new=True):
    if job.get("hourly_pay_estimate") and job["hourly_pay_estimate"] >= 40:
        return "Highest Pay"
    if is_new:
        return "New"
    return ""


# ---------- Collect ----------
def make_job(platform, raw, is_platform_listing=False):
    domain, pay, tips, summary = enrich(raw)
    name = platform["platform_name"]
    if is_platform_listing:
        slug = f"{slugify(name)}-ai-trainer-expert-roles"
    else:
        digest = hashlib.sha1(raw["external_job_id"].encode()).hexdigest()[:8]
        slug = f"{slugify(name)}-{slugify(raw['title'])}-{digest}"
    if raw.get("hourly_pay_estimate"):
        pay = float(raw["hourly_pay_estimate"])
    job = {
        "id": raw["external_job_id"],
        "slug": slug,
        "title": raw["title"],
        "company": name,
        "company_slug": slugify(name),
        "location": raw.get("location") or "Remote",
        "is_remote": True,
        "domain_tag": domain,
        "skill": domain,
        "hourly_pay_estimate": pay,
        "pay_range": raw.get("pay_range") or platform.get("pay_range") or "",
        "referral_amount": raw.get("referral_amount") or "",
        "summary": summary,
        "prep_tips": tips,
        "description": raw.get("description", ""),
        "final_apply_url": route_apply_url(platform, raw, is_platform_listing),
        "go_url": f"/go/{slugify(name)}",
        "link_mode": platform.get("link_mode") or "direct_ats",
        "platform_priority": platform.get("priority") or 999,
        "platform_tier": platform.get("tier") or 3,
        "is_platform_listing": is_platform_listing,
        "is_active": True,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    job["badge"] = badge_for(job)
    return job


def platform_listing(platform):
    name = platform["platform_name"]
    title = PLATFORM_LISTINGS.get(name, f"AI Trainer / Expert roles at {name} (rolling applications)")
    raw = {
        "external_job_id": f"platform:{slugify(name)}",
        "title": title,
        "location": "Remote",
        "apply_url": platform.get("careers_url"),
        "description": (f"Rolling applications for AI training and expert work at {name}. "
                        "Apply on the official platform; roles open by domain and country. "
                        f"Categories: {', '.join(platform.get('categories') or [])}."),
    }
    return make_job(platform, raw, is_platform_listing=True)


def manual_jobs(platforms):
    """Hand-collected per-job referral listings (data/manual_jobs.json).

    Some platforms (e.g. Mercor expert roles on work.mercor.com) issue a
    unique referral link per job, but only for jobs mentioning a referral
    amount, and those jobs are not in any public ATS feed. Each entry:
    platform_name, external_job_id, title, location, pay_range,
    hourly_pay_estimate, referral_amount, description, apply_url (job
    page), referral_link (owner's unique per-job link). The referral
    link wins as the final apply URL. Entries persist across syncs
    until removed from the file."""
    try:
        entries = json.loads(MANUAL_JOBS_PATH.read_text())
    except Exception:
        return []
    by_name = {p["platform_name"]: p for p in platforms}
    out = []
    for e in entries:
        platform = by_name.get(e.get("platform_name"))
        if not platform or str(platform.get("status", "Active")).strip().lower() != "active":
            continue
        if not e.get("title") or not e.get("referral_link"):
            continue
        raw = {
            "external_job_id": e.get("external_job_id") or f"manual:{slugify(e['title'])}",
            "title": e["title"].strip(),
            "location": e.get("location") or "Remote",
            "apply_url": e.get("apply_url") or platform.get("careers_url"),
            "description": e.get("description", ""),
            "pay_range": e.get("pay_range") or "",
            "hourly_pay_estimate": e.get("hourly_pay_estimate"),
            "referral_amount": e.get("referral_amount") or "",
        }
        job = make_job(platform, raw)
        job["final_apply_url"] = e["referral_link"].strip()
        out.append(job)
    if out:
        print(f"manual_jobs: kept={len(out)}")
    return out


def collect(platforms):
    all_jobs, stats = [], {}
    for platform in platforms:
        if str(platform.get("status", "Active")).strip().lower() != "active":
            stats[platform["platform_name"]] = {"feed": 0, "kept": 0, "skipped": "paused"}
            continue
        name = platform["platform_name"]
        fetcher = FETCHERS.get((platform.get("ats_type") or "none").strip().lower())
        slug = (platform.get("ats_slug") or "").strip()
        kept = []
        if fetcher and slug:
            try:
                raw_jobs = fetcher(slug)
            except Exception as e:
                print(f"! {name}: feed error {type(e).__name__}: {e}", file=sys.stderr)
                stats[name] = {"feed": 0, "kept": 0, "error": str(e)}
                raw_jobs = None
            if raw_jobs is not None:
                for raw in raw_jobs:
                    if raw["title"] and raw.get("apply_url") and relevant(raw["title"]):
                        kept.append(make_job(platform, raw))
                stats[name] = {"feed": len(raw_jobs), "kept": len(kept)}
        else:
            stats[name] = {"feed": 0, "kept": 0}
        # Evergreen platform listing: core inventory, always present when active.
        if name in PLATFORM_LISTINGS or not (fetcher and slug) or not kept:
            kept.append(platform_listing(platform))
            stats[name]["kept"] = len(kept)
        print(f"{name}: feed={stats[name]['feed']} kept={len(kept)}")
        all_jobs.extend(kept)
    all_jobs.extend(manual_jobs(platforms))
    # Dedupe by slug, highest pay first for frontend convenience.
    seen, jobs = set(), []
    for j in all_jobs:
        if j["slug"] not in seen:
            seen.add(j["slug"])
            jobs.append(j)
    jobs.sort(key=lambda j: (j.get("platform_tier") or 3, -(j["hourly_pay_estimate"] or 0), j.get("platform_priority") or 999, j["title"]))
    return jobs, stats


# ---------- Static outputs ----------
def job_page_html(job):
    posted = datetime.now(timezone.utc).date().isoformat()
    valid = (datetime.now(timezone.utc) + timedelta(days=30)).date().isoformat()
    schema = {
        "@context": "https://schema.org",
        "@type": "JobPosting",
        "title": job["title"],
        "description": job["description"] or job["summary"] or job["title"],
        "datePosted": posted,
        "validThrough": valid,
        "employmentType": "CONTRACTOR",
        "hiringOrganization": {"@type": "Organization", "name": job["company"]},
        "jobLocationType": "TELECOMMUTE",
        "applicantLocationRequirements": {"@type": "Country", "name": "Worldwide"},
        "url": f"{SITE_URL}/jobs/{job['slug']}.html",
    }
    if job.get("hourly_pay_estimate"):
        schema["baseSalary"] = {
            "@type": "MonetaryAmount", "currency": "USD",
            "value": {"@type": "QuantitativeValue",
                      "value": job["hourly_pay_estimate"], "unitText": "HOUR"},
        }
    pay = f"~${job['hourly_pay_estimate']:.0f}/hr" if job.get("hourly_pay_estimate") else esc(job.get("pay_range") or "Pay varies by role")
    tips = "".join(f"<li>{esc(t)}</li>" for t in job["prep_tips"])
    copy_helper = ""
    if job["link_mode"] == "general_redirect":
        copy_helper = (f'<p>Tip: copy the exact role title — <strong>{esc(job["title"])}</strong> — '
                       "and search for it on the official careers page.</p>")
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{esc(job['title'])} at {esc(job['company'])} — Remote AI Training Job</title>
<meta name="description" content="{esc(job['summary'] or job['title'])}">
<link rel="canonical" href="{SITE_URL}/jobs/{job['slug']}.html">
<script type="application/ld+json">{json.dumps(schema)}</script>
<style>body{{font-family:system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;line-height:1.6}}
.apply{{display:inline-block;background:#6d28d9;color:#fff;padding:.8rem 1.4rem;border-radius:999px;text-decoration:none;font-weight:600}}
.disclosure{{font-size:.85rem;opacity:.75;border-top:1px solid #ccc;margin-top:2rem;padding-top:1rem}}</style>
</head><body>
<p><a href="/">← All jobs</a></p>
<h1>{esc(job['title'])}</h1>
<p><strong>{esc(job['company'])}</strong> · {esc(job['location'])} · {esc(job['domain_tag'])} · {pay}</p>
<p>{esc(job['summary'])}</p>
<p><a class="apply" href="{esc(job['final_apply_url'])}" rel="sponsored nofollow noopener" target="_blank">Fast-Track Apply →</a></p>
{copy_helper}
<h2>Interview prep tips</h2><ul>{tips}</ul>
<h2>About this role</h2><p>{esc(job['description'][:4000])}</p>
<p class="disclosure">{esc(FTC_DISCLOSURE)}</p>
</body></html>
"""


def write_outputs(platforms, jobs, stats):
    PUBLIC.mkdir(parents=True, exist_ok=True)
    (PUBLIC / "jobs").mkdir(exist_ok=True)
    now = datetime.now(timezone.utc).isoformat()

    (PUBLIC / "jobs.json").write_text(json.dumps(
        {"generated_at": now, "count": len(jobs), "jobs": jobs}, indent=2))

    counts = {}
    for j in jobs:
        counts[j["company"]] = counts.get(j["company"], 0) + 1
    platforms_out = []
    for p in sorted(platforms, key=lambda x: x.get("priority") or 999):
        if str(p.get("status", "Active")).strip().lower() != "active":
            continue
        platforms_out.append({
            "platform_name": p["platform_name"],
            "slug": slugify(p["platform_name"]),
            "careers_url": p.get("careers_url") or "",
            "referral_link": p.get("referral_link") or "",
            "apply_url": go_url(p),
            "go_url": f"/go/{slugify(p['platform_name'])}",
            "pay_range": p.get("pay_range") or "",
            "categories": p.get("categories") or [],
            "status": p.get("status") or "Active",
            "link_mode": p.get("link_mode") or "direct_ats",
            "active_job_count": counts.get(p["platform_name"], 0),
            "priority": p.get("priority") or 999,
            "tier": p.get("tier") or 3,
        })
    (PUBLIC / "platforms.json").write_text(json.dumps(
        {"generated_at": now, "count": len(platforms_out),
         "platforms": platforms_out}, indent=2))

    redirects = ["# /go/<company-slug> -> referral or careers URL (302)"]
    for p in platforms_out:
        if p["apply_url"]:
            redirects.append(f"/go/{p['slug']}  {p['apply_url']}  302")
    (PUBLIC / "_redirects").write_text("\n".join(redirects) + "\n")

    # Regenerate job pages; delete stale ones (dead-link pruning).
    live = {f"{j['slug']}.html" for j in jobs}
    for old in (PUBLIC / "jobs").glob("*.html"):
        if old.name not in live:
            old.unlink()
    for j in jobs:
        (PUBLIC / "jobs" / f"{j['slug']}.html").write_text(job_page_html(j))

    urls = [f"{SITE_URL}/"] + [f"{SITE_URL}/jobs/{j['slug']}.html" for j in jobs]
    sitemap = ['<?xml version="1.0" encoding="UTF-8"?>',
               '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
    sitemap += [f"  <url><loc>{esc(u)}</loc></url>" for u in urls]
    sitemap.append("</urlset>")
    (PUBLIC / "sitemap.xml").write_text("\n".join(sitemap) + "\n")
    return platforms_out


def digest():
    path = PUBLIC / "jobs.json"
    if not path.exists():
        print("No public/jobs.json yet — run a sync first.", file=sys.stderr)
        return 1
    jobs = json.loads(path.read_text()).get("jobs", [])
    jobs.sort(key=lambda j: (-(j.get("hourly_pay_estimate") or 0), j["company"]))
    print("# Top AI Training & RLHF roles this week\n")
    for j in jobs[:10]:
        pay = f" — ~${j['hourly_pay_estimate']:.0f}/hr" if j.get("hourly_pay_estimate") else ""
        print(f"- **{j['title']}** at {j['company']} ({j['domain_tag']}){pay}\n"
              f"  {SITE_URL}/jobs/{j['slug']}.html")
    print(f"\n{FTC_DISCLOSURE}")
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true",
                    help="fetch live feeds and write public/ (no secrets needed)")
    ap.add_argument("--digest", action="store_true",
                    help="print weekly top-10 digest markdown from public/jobs.json")
    args = ap.parse_args()
    if args.digest:
        return digest()
    platforms = json.loads(REFERRALS_PATH.read_text())
    jobs, stats = collect(platforms)
    platforms_out = write_outputs(platforms, jobs, stats)
    errors = [n for n, s in stats.items() if s.get("error")]
    print(f"Gemini enrichment: {_gemini_state['calls']} calls "
          f"(budget {GEMINI_MAX_CALLS} calls / {GEMINI_BUDGET_SECONDS}s), "
          f"stopped={_gemini_state['stopped']}")
    print(f"\nSync complete: {len(jobs)} jobs, {len(platforms_out)} platforms, "
          f"{len(jobs)} SEO pages -> public/")
    if errors:
        print(f"Feed errors (possible ATS slug change): {', '.join(errors)}",
              file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
