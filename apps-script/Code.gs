/**
 * Job Referral Autopilot — Google Apps Script
 * ============================================
 * v3 (22 Dec 2026): CV evaluation, top-5 relevant matches, daily
 * generalist drip across all platforms with Sent_Log rotation + opt-out.
 * Paste this whole file into Extensions > Apps Script inside your
 * "Job Referral Autopilot" Google Sheet, then run installTriggers() once.
 *
 * Sheet tabs expected:
 *   Referrals  : Platform_Name | Careers_URL | ATS_Type | ATS_Slug |
 *                Referral_Link | Pay_Range | Categories | Status | Link_Mode
 *   Jobs       : (optional mirror; website data lives in GitHub public/jobs.json)
 *   Candidates : Timestamp | Full Name | Email | Primary Skill | Country |
 *                LinkedIn/Resume URL | Score | Top Skills | Welcome Sent
 *                (Tally form writes the first columns; this script fills
 *                 Score, Top Skills, Welcome Sent)
 *
 * SECRETS — paste keys in Apps Script > Project Settings > Script Properties.
 * NEVER type keys into this code or into the Sheet.
 *   GITHUB_TOKEN    Fine-grained GitHub token (Contents: read/write,
 *                   Actions: read/write, only this repo)
 *   GITHUB_REPO     e.g. "your-username/job-referral-autopilot"
 *   GEMINI_API_KEY  Free key from Google AI Studio (aistudio.google.com)
 *   BREVO_API_KEY   Optional. Free Brevo key for welcome emails.
 *                   If empty, Gmail is used instead (free daily quota).
 *   BREVO_SENDER    Optional. Verified Brevo sender email.
 *   SITE_URL        Optional. Your website URL, used in welcome emails.
 */

var DAILY_EMAIL_CAP = 90;      // Gmail free quota ~100/day; queue rest next day
var GEMINI_MODEL = 'gemini-3.5-flash-lite';

// ---------------------------------------------------------------- menu
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('⚡ Website Autopilot')
    .addItem('Update Website Now', 'updateWebsiteNow')
    .addItem('Push Referrals to GitHub', 'pushReferrals')
    .addItem('Score New Candidates', 'checkNewCandidates')
    .addItem('Send Match Emails Now', 'sendMatchesToNewCandidates')
    .addItem('Send Daily Generalist Jobs Now', 'sendDailyGeneralistJobs')
    .addToUi();
}

function updateWebsiteNow() {
  pushReferrals(); // pushes referrals.json, then triggers the GitHub sync
  SpreadsheetApp.getActive().toast(
    'Website update started. Live in about 1-2 minutes.', '⚡ Autopilot', 8);
}

// ------------------------------------------------- Referrals -> GitHub
function readReferrals_() {
  var sheet = SpreadsheetApp.getActive().getSheetByName('Referrals');
  if (!sheet) throw new Error('No "Referrals" tab found.');
  var rows = sheet.getDataRange().getValues();
  var header = rows[0].map(function (h) { return String(h).trim().toLowerCase(); });
  function col(name, fallback) {
    var i = header.indexOf(name);
    return i >= 0 ? i : fallback;
  }
  var c = {
    name: col('platform_name', 0), careers: col('careers_url', 1),
    atsType: col('ats_type', 2), atsSlug: col('ats_slug', 3),
    referral: col('referral_link', 4), pay: col('pay_range', 5),
    categories: col('categories', 6), status: col('status', 7),
    linkMode: col('link_mode', 8)
  };
  var out = [];
  for (var r = 1; r < rows.length; r++) {
    var name = String(rows[r][c.name] || '').trim();
    if (!name) continue;
    out.push({
      platform_name: name,
      careers_url: String(rows[r][c.careers] || '').trim(),
      ats_type: String(rows[r][c.atsType] || 'none').trim().toLowerCase() || 'none',
      ats_slug: String(rows[r][c.atsSlug] || '').trim(),
      referral_link: String(rows[r][c.referral] || '').trim(),
      pay_range: String(rows[r][c.pay] || '').trim(),
      categories: String(rows[r][c.categories] || '')
        .split(',').map(function (s) { return s.trim(); }).filter(Boolean),
      status: String(rows[r][c.status] || 'Active').trim() || 'Active',
      link_mode: String(rows[r][c.linkMode] || 'direct_ats').trim() || 'direct_ats'
    });
  }
  return out;
}

function github_(path, method, payload) {
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('GITHUB_TOKEN');
  var repo = props.getProperty('GITHUB_REPO');
  if (!token || !repo) {
    throw new Error('Set GITHUB_TOKEN and GITHUB_REPO in Script Properties first.');
  }
  var res = UrlFetchApp.fetch('https://api.github.com/repos/' + repo + path, {
    method: method || 'get',
    contentType: 'application/json',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json'
    },
    payload: payload ? JSON.stringify(payload) : null,
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  var body = res.getContentText();
  if (code >= 300) throw new Error('GitHub API ' + code + ': ' + body.slice(0, 300));
  return body ? JSON.parse(body) : {};
}

/** Write data/referrals.json to GitHub, then trigger the sync workflow. */
function pushReferrals() {
  var referrals = readReferrals_();
  var content = Utilities.base64Encode(
    JSON.stringify(referrals, null, 2), Utilities.Charset.UTF_8);
  var sha = null;
  try {
    sha = github_('/contents/data/referrals.json').sha;
  } catch (e) { /* file does not exist yet */ }
  var payload = {
    message: 'Update referrals from Google Sheet',
    content: content
  };
  if (sha) payload.sha = sha;
  github_('/contents/data/referrals.json', 'put', payload);
  // Trigger the 4-hour sync workflow right now.
  github_('/actions/workflows/sync.yml/dispatches', 'post', { ref: 'main' });
  Logger.log('Pushed ' + referrals.length + ' platforms and triggered sync.');
}

// ------------------------------------------------------- Candidates
function geminiScore_(candidate) {
  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) return null;
  var prompt = 'Score this AI-training job candidate 1-10 for readiness. ' +
    'Reply ONLY JSON {"score": number, "top_skills": ["a","b","c"]}.\n' +
    JSON.stringify(candidate);
  var res = UrlFetchApp.fetch(
    'https://generativelanguage.googleapis.com/v1beta/models/' +
      GEMINI_MODEL + ':generateContent?key=' + key, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
      }),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) return null;
  try {
    var parsed = JSON.parse(
      JSON.parse(res.getContentText()).candidates[0].content.parts[0].text);
    return {
      score: Math.max(1, Math.min(10, Number(parsed.score) || 5)),
      topSkills: (parsed.top_skills || []).slice(0, 3).join(', ')
    };
  } catch (e) { return null; }
}

function sendWelcomeEmail_(name, email) {
  var props = PropertiesService.getScriptProperties();
  var site = props.getProperty('SITE_URL') || 'our website';
  var subject = 'Welcome to the Pre-Vetted AI Talent Pool 🎉';
  var text = 'Hi ' + (name || 'there') + ',\n\n' +
    'Thanks for joining the Pre-Vetted AI Talent Pool. We evaluate your CV ' +
    'and email you the 5 most relevant AI-training roles for your profile, ' +
    'then 1-2 generalist openings every day from across 115 platforms. ' +
    'We keep finding the best matches for you, so you do not have to spend ' +
    'your time and effort searching 100+ platforms yourself.\n\n' +
    'Browse live roles anytime: ' + site + '\n\n' +
    'Disclosure: some links are referral links; we may earn a commission ' +
    'at no extra cost to you.\n';
  var brevoKey = props.getProperty('BREVO_API_KEY');
  if (brevoKey) {
    var sender = props.getProperty('BREVO_SENDER') || Session.getActiveUser().getEmail();
    var res = UrlFetchApp.fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'api-key': brevoKey },
      payload: JSON.stringify({
        sender: { email: sender, name: 'AI Talent Pool' },
        to: [{ email: email, name: name || '' }],
        subject: subject,
        textContent: text
      }),
      muteHttpExceptions: true
    });
    if (res.getResponseCode() < 300) return true;
    Logger.log('Brevo failed (' + res.getResponseCode() + '), falling back to Gmail.');
  }
  GmailApp.sendEmail(email, subject, text);
  return true;
}

/**
 * Score candidates that have no Score yet and send welcome emails.
 * Runs on a 4-hour trigger (installTriggers) and from the menu.
 * Tally writes new rows into Candidates; column order is detected by header.
 */
function checkNewCandidates() {
  var sheet = SpreadsheetApp.getActive().getSheetByName('Candidates');
  if (!sheet) { Logger.log('No Candidates tab.'); return; }
  var rows = sheet.getDataRange().getValues();
  if (rows.length < 2) return;
  var header = rows[0].map(function (h) { return String(h).trim().toLowerCase(); });
  function findCol(names, fallback) {
    for (var i = 0; i < names.length; i++) {
      var idx = header.indexOf(names[i]);
      if (idx >= 0) return idx;
    }
    return fallback;
  }
  var cName = findCol(['full name', 'name'], 1);
  var cEmail = findCol(['email'], 2);
  var cSkill = findCol(['primary skill', 'skill'], 3);
  var cCountry = findCol(['country'], 4);
  var cLink = findCol(['linkedin or resume url','linkedin/resume url', 'linkedin/github url', 'resume url', 'linkedin'], 7);
  var cScore = findCol(['vetting_score','score', 'vetting score'], 11);
  var cSkills = findCol(['top_skills','top skills'], 12);
  var cWelcome = findCol(['welcome_email_sent','welcome sent'], 9);
  // Make sure output columns exist.
  var headersToAdd = [[cScore, 'Score'], [cSkills, 'Top Skills'], [cWelcome, 'Welcome Sent']];
  headersToAdd.forEach(function (pair) {
    if (!String(rows[0][pair[0]] || '').trim()) {
      sheet.getRange(1, pair[0] + 1).setValue(pair[1]);
    }
  });

  var sentToday = Number(
    PropertiesService.getScriptProperties().getProperty('EMAILS_SENT_' +
      Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd')) || 0);
  var processed = 0;
  for (var r = 1; r < rows.length; r++) {
    var email = String(rows[r][cEmail] || '').trim();
    var alreadyScored = String(rows[r][cScore] || '').trim() !== '';
    if (!email || alreadyScored) continue;
    var candidate = {
      name: rows[r][cName], skill: rows[r][cSkill],
      country: rows[r][cCountry], link: rows[r][cLink]
    };
    var result = geminiScore_(candidate) ||
      { score: 5, topSkills: String(candidate.skill || '') };
    sheet.getRange(r + 1, cScore + 1).setValue(result.score);
    sheet.getRange(r + 1, cSkills + 1).setValue(result.topSkills);
    if (sentToday < DAILY_EMAIL_CAP &&
        String(rows[r][cWelcome] || '').trim() === '') {
      try {
        sendWelcomeEmail_(String(candidate.name || ''), email);
        sheet.getRange(r + 1, cWelcome + 1).setValue(
          Utilities.formatDate(new Date(), 'UTC', "yyyy-MM-dd'T'HH:mm'Z'"));
        sentToday++;
      } catch (e) { Logger.log('Welcome email failed: ' + e); }
    }
    processed++;
  }
  PropertiesService.getScriptProperties().setProperty(
    'EMAILS_SENT_' + Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd'),
    String(sentToday));
  Logger.log('Scored ' + processed + ' new candidates; emails today: ' + sentToday);
}

// Alias matching the Tally -> Sheets flow name.
function onCandidateSubmit() { checkNewCandidates(); sendMatchesToNewCandidates(); }

// ---------------------------------------------------------- Triggers
/** Run ONCE manually after pasting this script. */
function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (['checkNewCandidates','sendMatchesToNewCandidates',
         'sendDailyGeneralistJobs'].indexOf(t.getHandlerFunction()) >= 0)
      ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('checkNewCandidates').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('sendMatchesToNewCandidates').timeBased().everyMinutes(5).create();
  // Daily generalist drip, ~10:00 India time. inTimezone pins the hour to
  // Asia/Kolkata regardless of the script project's own timezone setting.
  ScriptApp.newTrigger('sendDailyGeneralistJobs').timeBased()
    .atHour(10).nearMinute(0).everyDays(1).inTimezone('Asia/Kolkata').create();
  SpreadsheetApp.getActive().toast(
    'Autopilot triggers installed: candidates + matches every 5 minutes, ' +
    'daily generalist jobs ~10:00 IST.',
    '⚡ Autopilot', 8);
}

// ------------------------------------------------- Match & Send (relevant matching, 2026-12-22)
// Scores every live job in jobs.json against the candidate (skill, Top_Skills
// keywords, stated interest, country eligibility, pay, referral value, tier,
// freshness) and emails the top 5, max 1 per company. Falls back to the
// static MATCH_TABLE below if jobs.json cannot be fetched/parsed, so a
// candidate never gets nothing.
var MERCOR_MAIN = 'https://t.mercor.com/p54zH';
var MERCOR_SPARE = 'https://t.mercor.com/evA4eB';
var MERCOR_CAP_30D = 100;   // Mercor links cap at 100 uses per rolling 30 days
var MERCOR_WARN_AT = 90;    // swap to spare + flag at 90
var JOBS_JSON_URL = 'https://talentbridge-r0w.pages.dev/jobs.json';

// Static fallback only. [name, pay, india, applyUrl]
var MATCH_TABLE = {
  'Generalist': [
    ['Micro1', '$20–$35/hr generalist; $60–$120+/hr expert', 'Yes', 'https://refer.micro1.ai/referral/jobs?referralCode=14ad238e-ceea-437a-b0eb-cf8ed823d882&utm_source=referral&utm_medium=share&utm_campaign=job_referral'],
    ['Mercor', '$25–$250+/hr', 'Yes', MERCOR_MAIN],
    ['Turing AI Trainer', 'No fixed scale; median ~$40/hr posted', 'Yes', 'https://turing.com/']
  ],
  'Coding': [
    ['Micro1', '$20–$35/hr generalist; $60–$120+/hr expert', 'Yes', 'https://refer.micro1.ai/referral/jobs?referralCode=14ad238e-ceea-437a-b0eb-cf8ed823d882&utm_source=referral&utm_medium=share&utm_campaign=job_referral'],
    ['Mercor', '$25–$250+/hr', 'Yes', MERCOR_MAIN],
    ['Turing AI Trainer', 'No fixed scale; median ~$40/hr posted', 'Yes', 'https://turing.com/']
  ],
  'STEM': [
    ['Micro1', '$20–$35/hr generalist; $60–$120+/hr expert', 'Yes', 'https://refer.micro1.ai/referral/jobs?referralCode=14ad238e-ceea-437a-b0eb-cf8ed823d882&utm_source=referral&utm_medium=share&utm_campaign=job_referral'],
    ['Mercor', '$25–$250+/hr', 'Yes', MERCOR_MAIN],
    ['Turing AI Trainer', 'No fixed scale; median ~$40/hr posted', 'Yes', 'https://turing.com/']
  ],
  'Writing': [
    ['Mercor', '$25–$250+/hr', 'Yes', MERCOR_MAIN],
    ['Turing AI Trainer', 'No fixed scale; median ~$40/hr posted', 'Yes', 'https://turing.com/'],
    ['AfterQuery', '$30–$160/hr; listings $50–$100/hr', 'Yes', 'https://www.afterquery.com/']
  ],
  'Languages': [
    ['Mercor', '$25–$250+/hr', 'Yes', MERCOR_MAIN],
    ['Turing AI Trainer', 'No fixed scale; median ~$40/hr posted', 'Yes', 'https://turing.com/'],
    ['Babel Audio', '$7–$150 per audio hour; voice acting $60–$150', 'Yes', 'https://babel.audio']
  ],
  'Finance': [
    ['Micro1', '$20–$35/hr generalist; $60–$120+/hr expert', 'Yes', 'https://refer.micro1.ai/referral/jobs?referralCode=14ad238e-ceea-437a-b0eb-cf8ed823d882&utm_source=referral&utm_medium=share&utm_campaign=job_referral'],
    ['Mercor', '$25–$250+/hr', 'Yes', MERCOR_MAIN],
    ['Turing AI Trainer', 'No fixed scale; median ~$40/hr posted', 'Yes', 'https://turing.com/']
  ],
  'Medical': [
    ['Micro1', '$20–$35/hr generalist; $60–$120+/hr expert', 'Yes', 'https://refer.micro1.ai/referral/jobs?referralCode=14ad238e-ceea-437a-b0eb-cf8ed823d882&utm_source=referral&utm_medium=share&utm_campaign=job_referral'],
    ['Mercor', '$25–$250+/hr', 'Yes', MERCOR_MAIN],
    ['Turing AI Trainer', 'No fixed scale; median ~$40/hr posted', 'Yes', 'https://turing.com/']
  ]
};
var MATCH_FALLBACK = MATCH_TABLE['Generalist'];

function mercorLink_() {
  var props = PropertiesService.getScriptProperties();
  var uses = Number(props.getProperty('MERCOR_USES_30D') || 0);
  return uses >= MERCOR_WARN_AT ? MERCOR_SPARE : MERCOR_MAIN;
}

// ---- candidate/job normalisation helpers (pure, unit-testable) ----
var SKILL_ALIASES_ = {
  'languages': 'Language', 'language': 'Language', 'linguistic': 'Language',
  'coding': 'Coding', 'programming': 'Coding', 'software': 'Coding',
  'stem': 'STEM', 'science': 'STEM', 'math': 'Math', 'mathematics': 'Math',
  'medical': 'Medical', 'healthcare': 'Medical', 'finance': 'Finance',
  'legal': 'Legal', 'writing': 'Writing', 'generalist': 'Generalist'
};
var RELATED_SKILLS_ = {
  'Coding': ['STEM'], 'STEM': ['Coding', 'Math'], 'Math': ['STEM'],
  'Finance': ['STEM'], 'Medical': ['STEM'], 'Writing': ['Language'],
  'Language': ['Writing'], 'Legal': ['Writing'], 'Generalist': []
};
var COUNTRY_ALIASES_ = {
  'usa': 'united states', 'us': 'united states', 'u.s.': 'united states',
  'u.s.a.': 'united states', 'america': 'united states',
  'uk': 'united kingdom', 'uae': 'united arab emirates',
  'south korea': 'south korea', 'korea': 'south korea'
};
// Location tokens that pin a job to a country (city/state -> country).
var LOCATION_COUNTRY_ = {
  'chennai': 'india', 'new delhi': 'india', 'delhi': 'india',
  'gurgaon': 'india', 'gurugram': 'india', 'guwahati': 'india',
  'bengaluru': 'india', 'bangalore': 'india', 'mumbai': 'india',
  'hyderabad': 'india', 'pune': 'india', 'kolkata': 'india',
  'islamabad': 'pakistan', 'karachi': 'pakistan', 'lahore': 'pakistan',
  'barcelona': 'spain', 'madrid': 'spain', 'tokyo': 'japan',
  'são paulo': 'brazil', 'sao paulo': 'brazil', 'rio de janeiro': 'brazil',
  'recife': 'brazil', 'montreal': 'canada', 'toronto': 'canada',
  'vancouver': 'canada', 'stockholm': 'sweden', 'sarajevo': 'bosnia',
  'casablanca': 'morocco', 'riyadh': 'saudi arabia', 'jakarta': 'indonesia',
  'tel aviv': 'israel', 'riga': 'latvia', 'porto': 'portugal',
  'cairo': 'egypt', 'portland': 'united states', 'houston': 'united states',
  'san francisco': 'united states', 'new york': 'united states',
  'washington': 'united states', 'california': 'united states',
  'texas': 'united states', 'kansas': 'united states',
  'south carolina': 'united states', 'mercor hq': 'united states',
  'london': 'united kingdom', 'berlin': 'germany', 'paris': 'france',
  'sydney': 'australia', 'melbourne': 'australia', 'dubai': 'united arab emirates',
  'singapore': 'singapore', 'hong kong': 'hong kong', 'taipei': 'taiwan'
};
var KNOWN_LANGUAGES_ = ['hindi', 'urdu', 'kashmiri', 'punjabi', 'bengali',
  'tamil', 'telugu', 'marathi', 'gujarati', 'kannada', 'malayalam', 'odia',
  'assamese', 'nepali', 'sinhala', 'arabic', 'spanish', 'french', 'german',
  'portuguese', 'italian', 'dutch', 'russian', 'ukrainian', 'polish',
  'turkish', 'persian', 'farsi', 'pashto', 'mandarin', 'cantonese',
  'japanese', 'korean', 'vietnamese', 'thai', 'indonesian', 'malay',
  'tagalog', 'swahili', 'hausa', 'yoruba', 'igbo', 'amharic', 'somali',
  'hebrew', 'greek', 'czech', 'romanian', 'hungarian', 'swedish',
  'norwegian', 'danish', 'finnish', 'bulgarian', 'croatian', 'serbian',
  'slovak', 'slovenian', 'estonian', 'latvian', 'lithuanian', 'albanian',
  'bosnian', 'catalan', 'basque', 'galician', 'burmese', 'khmer', 'lao',
  'mongolian', 'tibetan', 'dari', 'kurdish', 'azerbaijani', 'georgian',
  'armenian', 'kazakh', 'uzbek', 'tajik', 'kyrgyz', 'turkmen', 'english'];
var STOPWORDS_ = { 'the': 1, 'and': 1, 'for': 1, 'with': 1, 'expert': 1,
  'specialist': 1, 'generalist': 1, 'skills': 1, 'skill': 1, 'work': 1,
  'remote': 1, 'trainer': 1, 'training': 1, 'data': 1, 'ai': 1 };

function normCountry_(c) {
  var s = String(c || '').trim().toLowerCase();
  return COUNTRY_ALIASES_[s] || s;
}
function normSkill_(s) {
  var k = String(s || '').trim().toLowerCase();
  return SKILL_ALIASES_[k] || String(s || 'Generalist').trim();
}
function keywords_(text) {
  var seen = {}, out = [];
  String(text || '').toLowerCase().split(/[^a-z0-9+#]+/).forEach(function (w) {
    if (w.length >= 3 && !STOPWORDS_[w] && !seen[w]) { seen[w] = 1; out.push(w); }
  });
  return out;
}
// Returns {eligible, points, label}. Location is the only eligibility
// signal in jobs.json (is_remote is true for almost everything).
function locationFit_(location, candidateCountry) {
  var loc = String(location || '').trim().toLowerCase();
  var country = normCountry_(candidateCountry);
  if (!loc) return { eligible: true, points: 0, label: 'location not listed' };
  if (loc === 'remote' || loc.indexOf('worldwide') >= 0 || loc === 'global') {
    return { eligible: true, points: 12, label: 'remote / worldwide' };
  }
  var pinned = null;
  Object.keys(LOCATION_COUNTRY_).forEach(function (token) {
    if (!pinned && loc.indexOf(token) >= 0) pinned = LOCATION_COUNTRY_[token];
  });
  if (!pinned && /(^|[^a-z])(usa|u\.s\.a?\.?)([^a-z]|$)/.test(loc)) {
    pinned = 'united states';
  }
  if (!pinned) {
    // Bare country name, e.g. "India", "Remote - United States", "Spain".
    pinned = normCountry_(loc.replace(/remote|hybrid|[-(),]/g, ' ').trim());
  }
  if (country && pinned === country) {
    return { eligible: true, points: 20, label: 'open in ' + candidateCountry };
  }
  if (!country) return { eligible: true, points: 2, label: location };
  return { eligible: false, points: 0, label: location };
}

// Platforms whose location says "Remote" but that only accept named
// countries (verified in TalentBridge research, Dec 2026).
var PLATFORM_COUNTRIES_ = {
  'dataannotation': ['united states', 'canada', 'united kingdom', 'ireland',
    'new zealand', 'australia']
};

function scoreJob_(job, candidate) {
  if (job.is_active === false) return null;
  var restricted = PLATFORM_COUNTRIES_[String(job.company || '').toLowerCase()];
  if (restricted && candidate.country &&
      restricted.indexOf(normCountry_(candidate.country)) < 0) return null;
  var loc = locationFit_(job.location, candidate.country);
  if (!loc.eligible) return null;
  var reasons = [];
  var score = loc.points;
  reasons.push(loc.label);

  var candSkill = normSkill_(candidate.skill);
  var jobSkill = normSkill_(job.skill);
  if (jobSkill === candSkill) {
    score += 45; reasons.push('matches your ' + candidate.skill + ' skill');
    if (normSkill_(job.domain_tag) === candSkill) score += 10;
  } else if ((RELATED_SKILLS_[candSkill] || []).indexOf(jobSkill) >= 0) {
    score += 20; reasons.push('close to your ' + candidate.skill + ' background');
  } else if (jobSkill === 'Generalist') {
    score += 15; reasons.push('open to generalists');
  } else if (candSkill === 'Generalist') {
    score += 5;
  } else {
    score -= 10;
  }

  // Language specificity: a Hindi speaker must not get a Spanish role.
  var candText = (candidate.topSkills + ' ' + candidate.interest + ' ' +
    (candidate.cvSkills || '') + ' ' + (candidate.cvSummary || '')).toLowerCase();
  var candLangs = KNOWN_LANGUAGES_.filter(function (l) {
    return candText.indexOf(l) >= 0;
  });
  var titleLower = String(job.title || '').toLowerCase();
  var jobLangs = KNOWN_LANGUAGES_.filter(function (l) {
    return titleLower.indexOf(l) >= 0;
  });
  var langHit = jobLangs.filter(function (l) {
    return l !== 'english' && candLangs.indexOf(l) >= 0;
  });
  if (langHit.length) {
    score += 25;
    reasons.push('needs ' + langHit[0] + ', which you listed');
  } else if (jobLangs.some(function (l) { return l !== 'english'; })) {
    // Language-specific role the candidate never claimed.
    score -= 30;
  }

  // Profile keyword overlap (form Top_Skills + evaluated CV): title hits
  // weigh more than summary/description hits. CV hits earn a why-line.
  var summaryLower = (String(job.summary || '') + ' ' +
    String(job.description || '')).toLowerCase();
  var titleHits = 0, summaryHits = 0, cvHits = [];
  keywords_(candidate.topSkills).forEach(function (w) {
    if (titleLower.indexOf(w) >= 0) titleHits++;
    else if (summaryLower.indexOf(w) >= 0) summaryHits++;
  });
  keywords_(candidate.cvSkills).forEach(function (w) {
    if (titleLower.indexOf(w) >= 0) { titleHits++; cvHits.push(w); }
    else if (summaryLower.indexOf(w) >= 0) summaryHits++;
  });
  score += Math.min(titleHits * 6, 24) + Math.min(summaryHits * 2, 8);
  if (cvHits.length) {
    reasons.push('your CV shows ' + cvHits.slice(0, 3).join(', '));
  } else if (titleHits) {
    reasons.push('uses skills from your profile');
  }

  // Stated interest: named company is the strongest intent signal.
  var interest = String(candidate.interest || '').toLowerCase();
  if (interest) {
    if (interest.indexOf(String(job.company || '').toLowerCase()) >= 0) {
      score += 25; reasons.push('a platform you asked about');
    } else {
      var iHits = keywords_(interest).filter(function (w) {
        return titleLower.indexOf(w) >= 0;
      }).length;
      score += Math.min(iHits * 8, 16);
    }
  }

  // Pay: log-scaled, capped, so one $250 outlier cannot always win.
  var pay = Number(job.hourly_pay_estimate || 0);
  if (pay > 0) {
    score += 15 * Math.log(1 + Math.min(pay, 100)) / Math.log(101);
    reasons.push('listed pay ' + (job.pay_range || ('$' + pay + '/hr')));
  } else if (job.pay_range) {
    score += 3;
  }

  // Referral value to TalentBridge.
  if (job.link_mode && job.link_mode !== 'direct_ats') score += 8;
  if (job.referral_amount) score += 6;

  // Platform quality + freshness.
  score += job.platform_tier === 1 ? 6 : job.platform_tier === 2 ? 3 : 0;
  score += Math.max(0, 6 - Number(job.platform_priority || 20) * 0.3);
  var ageDays = (Date.now() - Date.parse(job.updated_at || 0)) / 86400000;
  if (ageDays <= 7) score += 4; else if (ageDays <= 30) score += 2;

  // Generic rolling listing vs specific role; easy entry for beginners.
  var beginner = candSkill === 'Generalist' || Number(candidate.score || 5) <= 4;
  if (job.is_platform_listing) score += beginner ? 8 : -6;

  // Title/skill mismatch guard (some specialist roles are tagged
  // Generalist in the data): don't send a Frontend Engineer role to a
  // generalist whose profile shows no coding.
  if (candSkill === 'Generalist' &&
      /\b(engineer|developer|physician|surgeon|attorney|accountant)\b/.test(titleLower) &&
      !/\b(coding|software|developer|engineer|medical|legal|finance)\b/.test(candText)) {
    score -= 20;
  }
  // Generalists: entry-level trainer/evaluator work beats niche expert
  // roles they cannot credibly apply to.
  if (candSkill === 'Generalist') {
    if (/\b(trainer|evaluator|annotator|rater|generalist|chatbot)\b/.test(titleLower)) score += 10;
    if (/\bexpert\b/.test(titleLower) &&
        !/\b(trainer|rolling|generalist)\b/.test(titleLower)) score -= 15;
    if (Number(candidate.score || 5) <= 4 && /\bexpert\b/.test(titleLower)) score -= 10;
  }
  // Credential guard: MD/DO/PhD/licensed roles only if profile claims it.
  if (/\b(md|do|phd|physician|licensed|board.certified)\b/.test(titleLower) &&
      !/\b(md|do|phd|physician|doctor|licensed|mbbs)\b/.test(candText)) {
    score -= 18;
  }
  // Hidden restrictions in the title (location often just says Remote).
  if (/\b(us-based|u\.s\.-based|usa only|us only|must be based in)\b/.test(titleLower) &&
      normCountry_(candidate.country) !== 'united states') return null;
  if (/must own (a )?(macbook|mac|iphone)/.test(titleLower) &&
      candText.indexOf('macbook') < 0 && candText.indexOf('mac ') < 0) {
    score -= 40;
  }
  // Seniority guard for low vetting scores.
  if (Number(candidate.score || 5) <= 5 &&
      /\b(lead|senior|principal|manager|director|head of)\b/.test(titleLower)) {
    score -= 12;
  }
  return { job: job, score: Math.round(score * 10) / 10, reasons: reasons };
}

function toMatch_(scored) {
  var job = scored.job;
  var url = job.final_apply_url || '';
  if (url === MERCOR_MAIN) url = mercorLink_();
  return {
    title: job.title, company: job.company,
    pay: job.pay_range || (job.hourly_pay_estimate
      ? '$' + job.hourly_pay_estimate + '/hr' : ''),
    location: job.location || 'Remote',
    why: scored.reasons.slice(0, 3).join('; '),
    url: url, score: scored.score, linkMode: job.link_mode || '',
    jobId: job.id || job.slug || job.title,
    companySlug: job.company_slug || String(job.company || '').toLowerCase(),
    isPlatformListing: !!job.is_platform_listing
  };
}
function staticMatches_(candidate) {
  var rows = (MATCH_TABLE[candidate.skill] || MATCH_FALLBACK).slice();
  // Pad to 5 from other tables so the email always has 5 entries.
  Object.keys(MATCH_TABLE).forEach(function (k) {
    MATCH_TABLE[k].forEach(function (m) {
      if (rows.length < 5 && !rows.some(function (r) { return r[0] === m[0]; })) {
        rows.push(m);
      }
    });
  });
  return rows.slice(0, 5).map(function (m) {
    return { title: m[0] + ' — rolling applications', company: m[0],
      pay: m[1], location: 'Remote', why: 'platform matched to your ' +
      candidate.skill + ' profile', url: m[3] === MERCOR_MAIN ? mercorLink_() : m[3],
      score: 0, linkMode: 'general_redirect', isPlatformListing: true,
      jobId: 'static-' + m[0], companySlug: m[0].toLowerCase() };
  });
}

// Top 5, max 1 per company; beginners keep one easy-entry rolling platform.
function pickTopMatches_(jobs, candidate) {
  var scored = (jobs || []).map(function (j) { return scoreJob_(j, candidate); })
    .filter(function (s) { return s && s.job.final_apply_url; })
    .sort(function (a, b) { return b.score - a.score; });
  if (!scored.length) return staticMatches_(candidate);
  var beginner = normSkill_(candidate.skill) === 'Generalist' ||
    Number(candidate.score || 5) <= 4;
  var picked = [], usedCompanies = {};
  function take(s) {
    picked.push(s); usedCompanies[String(s.job.company).toLowerCase()] = 1;
  }
  var limit = beginner ? 4 : 5;
  for (var i = 0; i < scored.length && picked.length < limit; i++) {
    if (!usedCompanies[String(scored[i].job.company).toLowerCase()]) take(scored[i]);
  }
  if (beginner && picked.length === 4) {
    var entry = scored.filter(function (s) {
      return s.job.is_platform_listing &&
        !usedCompanies[String(s.job.company).toLowerCase()];
    })[0] || scored.filter(function (s) {
      return !usedCompanies[String(s.job.company).toLowerCase()];
    })[0];
    if (entry) take(entry);
  }
  // Relax company diversity only if fewer than 5 qualify.
  for (var k = 0; k < scored.length && picked.length < 5; k++) {
    if (picked.indexOf(scored[k]) < 0) take(scored[k]);
  }
  var matches = picked.map(toMatch_);
  if (matches.length < 5) {
    staticMatches_(candidate).forEach(function (m) {
      if (matches.length < 5 &&
          !matches.some(function (x) { return x.company === m.company; })) {
        matches.push(m);
      }
    });
  }
  return matches.slice(0, 5);
}

// Fetch live jobs.json; cache slimmed jobs in CacheService chunks
// (100KB/value limit) for ~1 hour. Returns null on any failure.
function fetchJobs_() {
  var cache = CacheService.getScriptCache();
  try {
    var count = Number(cache.get('jobs_chunks') || 0);
    if (count > 0) {
      var parts = [];
      for (var i = 0; i < count; i++) parts.push(cache.get('jobs_' + i) || '');
      if (parts.join('').length > 1000) return JSON.parse(parts.join(''));
    }
  } catch (e) { Logger.log('Jobs cache read failed: ' + e); }
  try {
    var res = UrlFetchApp.fetch(JOBS_JSON_URL, { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) throw new Error('HTTP ' + res.getResponseCode());
    var data = JSON.parse(res.getContentText());
    var jobs = (data.jobs || data || []).map(function (j) {
      return { id: j.id, slug: j.slug, company_slug: j.company_slug,
        title: j.title, company: j.company, skill: j.skill,
        domain_tag: j.domain_tag, location: j.location,
        hourly_pay_estimate: j.hourly_pay_estimate, pay_range: j.pay_range,
        final_apply_url: j.final_apply_url, link_mode: j.link_mode,
        platform_priority: j.platform_priority, platform_tier: j.platform_tier,
        referral_amount: j.referral_amount, is_active: j.is_active,
        is_platform_listing: j.is_platform_listing, updated_at: j.updated_at,
        summary: String(j.summary || '').slice(0, 200),
        description: String(j.description || '').slice(0, 300) };
    }).filter(function (j) { return j.title && j.final_apply_url; });
    if (!jobs.length) throw new Error('empty jobs list');
    try {
      var text = JSON.stringify(jobs), chunks = [];
      for (var c = 0; c < text.length; c += 90000) chunks.push(text.slice(c, c + 90000));
      var put = { jobs_chunks: String(chunks.length) };
      chunks.forEach(function (chunk, idx) { put['jobs_' + idx] = chunk; });
      cache.putAll(put, 3600);
    } catch (e2) { Logger.log('Jobs cache write failed: ' + e2); }
    return jobs;
  } catch (e) {
    Logger.log('jobs.json fetch failed, static fallback: ' + e);
    return null;
  }
}

var CONTINUOUS_LINE_ = 'We are continuously finding the best matches ' +
  'for you across 100+ platforms, so you do not have to spend your time ' +
  'and effort searching them yourself.';

function jobLines_(matches) {
  var text = '';
  matches.forEach(function (m, i) {
    text += (i + 1) + '. ' + m.title + ' — ' + m.company + '\n' +
      (m.pay ? '   Pay listed: ' + m.pay + '\n' : '') +
      '   Location: ' + m.location + '\n' +
      (m.why ? '   Why you: ' + m.why + '\n' : '') +
      '   Apply: ' + m.url + '\n\n';
  });
  return text;
}

function buildMatchEmail_(name, matches) {
  var first = (name || 'there').split(' ')[0];
  return 'Hi ' + first + ',\n\n' +
    'We evaluated your profile and CV against every live role we track. ' +
    'Here are your ' + matches.length + ' most relevant matches:\n\n' +
    jobLines_(matches) +
    CONTINUOUS_LINE_ + ' From tomorrow you will also get 1-2 generalist ' +
    'openings every day, rotating across all 115 platforms we track, ' +
    'and fresh personal matches whenever a more relevant role appears.\n\n' +
    'Honest note: this work is project-based, pay and openings are as ' +
    'listed by each platform and can change, and applying is free. Some ' +
    'apply links are referral links; we may earn a bonus at no extra ' +
    'cost to you. More roles: https://talentbridge-r0w.pages.dev/#jobs\n\n' +
    'Reply STOP any time to stop the daily emails.\n\n' +
    'Best regards,\nTalentBridge\n';
}

function buildDailyEmail_(name, matches) {
  var first = (name || 'there').split(' ')[0];
  return 'Hi ' + first + ',\n\n' +
    "Today's generalist openings, from platforms we have not sent you " +
    'before:\n\n' +
    jobLines_(matches) +
    CONTINUOUS_LINE_ + ' Your personal top matches keep coming whenever ' +
    'a new role fits your CV better than these.\n\n' +
    'Project-based work; pay as listed by each platform; applying is ' +
    'free. Some links are referral links (bonus to us, no cost to you).\n\n' +
    'Reply STOP to stop these daily emails.\n\n' +
    'Best regards,\nTalentBridge\n';
}

// Brevo first, Gmail fallback (Brevo currently 403s; fallback is proven).
function sendEmail_(name, email, subject, text) {
  var props = PropertiesService.getScriptProperties();
  var brevoKey = props.getProperty('BREVO_API_KEY');
  if (brevoKey) {
    var sender = props.getProperty('BREVO_SENDER') || 'toptrends.xaid@gmail.com';
    var res = UrlFetchApp.fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'post', contentType: 'application/json',
      headers: { 'api-key': brevoKey },
      payload: JSON.stringify({
        sender: { email: sender, name: 'TalentBridge' },
        to: [{ email: email, name: name || '' }],
        subject: subject, textContent: text
      }),
      muteHttpExceptions: true
    });
    if (res.getResponseCode() < 300) return true;
    Logger.log('Brevo email failed (' + res.getResponseCode() + '), falling back to Gmail.');
  }
  GmailApp.sendEmail(email, subject, text);
  return true;
}

function sendMatchEmail_(name, email, matches) {
  return sendEmail_(name, email,
    'Your 5 most relevant AI-training matches — TalentBridge',
    buildMatchEmail_(name, matches));
}

function logMatchRow_(candidate, matches) {
  var ss = SpreadsheetApp.getActive();
  var sheet = ss.getSheetByName('Matches');
  if (!sheet) {
    sheet = ss.insertSheet('Matches');
    sheet.appendRow(['Date', 'Candidate Name', 'Candidate Email', 'Skill', 'Country',
      'Match 1', 'Match 2', 'Match 3', 'Match 4', 'Match 5',
      'Mercor Link Used', 'Mercor Uses (30d)']);
  }
  var props = PropertiesService.getScriptProperties();
  var mercorUsed = matches.some(function (m) { return m.company === 'Mercor'; });
  var uses30d = Number(props.getProperty('MERCOR_USES_30D') || 0);
  if (mercorUsed) {
    uses30d++;
    props.setProperty('MERCOR_USES_30D', String(uses30d));
    if (uses30d >= MERCOR_WARN_AT) {
      sheet.appendRow(['FLAG — Mercor at ' + uses30d + '/100 in 30 days; spare link now in use. Rotate links.']);
    }
  }
  var cells = matches.map(function (m) { return m.company + ': ' + m.title; });
  while (cells.length < 5) cells.push('');
  sheet.appendRow([Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd'),
    candidate.name, candidate.email, candidate.skill, candidate.country]
    .concat(cells.slice(0, 5))
    .concat([mercorUsed ? 'yes' : 'no', mercorUsed ? uses30d : '']));
  appendSentLog_(candidate.email, matches, 'matched');
}

/**
 * Main job: send top-5 relevant match emails to scored candidates who have
 * none yet. Safe to run repeatedly — a row with Matched_Jobs_Emailed filled
 * is never re-sent. Runs on the 5-minute trigger and via the webhook.
 */
function sendMatchesToNewCandidates() {
  var sheet = SpreadsheetApp.getActive().getSheetByName('Candidates');
  if (!sheet) { Logger.log('No Candidates tab.'); return; }
  var rows = sheet.getDataRange().getValues();
  if (rows.length < 2) return;
  var header = rows[0].map(function (h) { return String(h).trim().toLowerCase(); });
  function findCol(names, fallback) {
    for (var i = 0; i < names.length; i++) {
      var idx = header.indexOf(names[i]);
      if (idx >= 0) return idx;
    }
    return fallback;
  }
  var cName = findCol(['full name', 'name'], 3);
  var cEmail = findCol(['email'], 4);
  var cSkill = findCol(['primary skill', 'skill'], 5);
  var cCountry = findCol(['country'], 6);
  var cInterest = findCol(['which role/platform are you interested in? (optional)',
    'interested role/platform', 'interest'], 9);
  var cScore = findCol(['vetting_score', 'score', 'vetting score'], 12);
  var cTopSkills = findCol(['top_skills', 'top skills'], 13);
  var cMatch = findCol(['matched_jobs_emailed', 'matched jobs emailed',
    'match sent', 'matches sent'], 14);
  var cResume = findCol(['upload your resume (pdf)', 'upload your resume',
    'resume upload'], 8);
  var cLink = findCol(['linkedin or resume url', 'linkedin/resume url',
    'resume url', 'linkedin'], 7);
  // New v3 columns appended after existing ones; never move old columns.
  function ensureCol(names, title) {
    var idx = findCol(names, -1);
    if (idx >= 0) return idx;
    idx = Math.max(rows[0].length, cMatch + 1);
    while (String(rows[0][idx] || '').trim()) idx++;
    sheet.getRange(1, idx + 1).setValue(title);
    rows[0][idx] = title;
    return idx;
  }
  var cCvSkills = ensureCol(['cv_skills'], 'CV_Skills');
  var cCvSummary = ensureCol(['cv_summary'], 'CV_Summary');
  ensureCol(['daily_optout'], 'Daily_OptOut');
  if (!String(rows[0][cMatch] || '').trim()) {
    sheet.getRange(1, cMatch + 1).setValue('Matched_Jobs_Emailed');
  }
  var props = PropertiesService.getScriptProperties();
  var capKey = 'EMAILS_SENT_' + Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
  var sentToday = Number(props.getProperty(capKey) || 0);
  var jobs = null, jobsLoaded = false;
  var sent = 0;
  for (var r = 1; r < rows.length; r++) {
    var email = String(rows[r][cEmail] || '').trim();
    var scored = String(rows[r][cScore] || '').trim() !== '';
    var alreadySent = String(rows[r][cMatch] || '').trim() !== '';
    if (!email || !scored || alreadySent) continue;
    if (sentToday >= DAILY_EMAIL_CAP) {
      Logger.log('Daily email cap reached; matches deferred.');
      break;
    }
    if (!jobsLoaded) { jobs = fetchJobs_(); jobsLoaded = true; }
    var candidate = {
      name: String(rows[r][cName] || ''),
      email: email,
      skill: String(rows[r][cSkill] || 'Generalist').trim(),
      country: String(rows[r][cCountry] || '').trim(),
      interest: String(rows[r][cInterest] || ''),
      topSkills: String(rows[r][cTopSkills] || ''),
      score: Number(rows[r][cScore] || 5),
      resumeUrl: String(rows[r][cResume] || '').trim(),
      link: String(rows[r][cLink] || '').trim(),
      cvSkills: String(rows[r][cCvSkills] || ''),
      cvSummary: String(rows[r][cCvSummary] || '')
    };
    // Evaluate the CV once; failure never blocks the match email.
    if (!candidate.cvSkills) {
      var cv = evaluateCv_(candidate);
      if (cv) {
        candidate.cvSkills = cv.skills;
        candidate.cvSummary = cv.summary;
        sheet.getRange(r + 1, cCvSkills + 1).setValue(cv.skills);
        sheet.getRange(r + 1, cCvSummary + 1).setValue(cv.summary);
      }
    }
    var matches = jobs ? pickTopMatches_(jobs, candidate)
                       : staticMatches_(candidate);
    try {
      sendMatchEmail_(candidate.name, candidate.email, matches);
      sheet.getRange(r + 1, cMatch + 1).setValue(
        Utilities.formatDate(new Date(), 'UTC', "yyyy-MM-dd'T'HH:mm'Z'"));
      logMatchRow_(candidate, matches);
      sent++; sentToday++;
    } catch (e) { Logger.log('Match email failed for ' + email + ': ' + e); }
  }
  props.setProperty(capKey, String(sentToday));
  Logger.log('Match emails sent: ' + sent);
}


// ------------------------------------------------- CV evaluation (v3)
var CV_MAX_BYTES_ = 7 * 1024 * 1024;
var CV_PROMPT_ = 'Evaluate this CV for AI-training / RLHF work. Reply ONLY ' +
  'JSON {"skills": ["skill or tool", "..."], "domains": ["..."], ' +
  '"languages": ["..."], "years_experience": number, "education": "...", ' +
  '"seniority": "beginner|mid|senior|expert", ' +
  '"best_categories": ["Generalist|Coding|STEM|Math|Writing|Language|' +
  'Medical|Finance|Legal"], "summary": "one honest sentence"}';

function geminiJson_(parts) {
  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) return null;
  try {
    var res = UrlFetchApp.fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/' +
        GEMINI_MODEL + ':generateContent?key=' + key, {
        method: 'post', contentType: 'application/json',
        payload: JSON.stringify({
          contents: [{ parts: parts }],
          generationConfig: { responseMimeType: 'application/json' }
        }),
        muteHttpExceptions: true
      });
    if (res.getResponseCode() >= 300) {
      Logger.log('Gemini CV call failed: HTTP ' + res.getResponseCode());
      return null;
    }
    return JSON.parse(
      JSON.parse(res.getContentText()).candidates[0].content.parts[0].text);
  } catch (e) { Logger.log('Gemini CV parse failed: ' + e); return null; }
}

function cvProfileFrom_(parsed) {
  if (!parsed) return null;
  var skills = [].concat(parsed.skills || [], parsed.domains || [],
    parsed.languages || [], parsed.best_categories || [])
    .map(function (x) { return String(x).trim(); }).filter(Boolean);
  if (!skills.length && !parsed.summary) return null;
  return {
    skills: skills.slice(0, 30).join(', '),
    summary: [parsed.summary || '',
      parsed.years_experience ? parsed.years_experience + ' yrs exp' : '',
      parsed.education || '', parsed.seniority || '']
      .filter(Boolean).join(' | ').slice(0, 500)
  };
}

/**
 * Extract a matchable profile from the uploaded CV (Tally storage URL),
 * else the LinkedIn/resume URL text, else null (form skill + Top_Skills
 * still drive matching). Never throws.
 */
function evaluateCv_(candidate) {
  try {
    if (candidate.resumeUrl) {
      var res = UrlFetchApp.fetch(candidate.resumeUrl,
        { muteHttpExceptions: true, followRedirects: true });
      if (res.getResponseCode() === 200) {
        var blob = res.getBlob();
        var bytes = blob.getBytes();
        var mime = blob.getContentType() || '';
        if (bytes.length > CV_MAX_BYTES_) {
          Logger.log('CV too large (' + bytes.length + ' bytes), skipping: ' +
            candidate.email);
        } else if (/pdf/i.test(mime) || /\.pdf(\?|$)/i.test(candidate.resumeUrl)) {
          var parsed = geminiJson_([
            { text: CV_PROMPT_ },
            { inlineData: { mimeType: 'application/pdf',
                            data: Utilities.base64Encode(bytes) } }
          ]);
          var profile = cvProfileFrom_(parsed);
          if (profile) return profile;
        } else {
          Logger.log('CV mime not PDF (' + mime + '), trying URL text: ' +
            candidate.email);
        }
      } else {
        Logger.log('CV fetch HTTP ' + res.getResponseCode() + ': ' + candidate.email);
      }
    }
    var url = candidate.link;
    if (url && /^https?:\/\//i.test(url) && url.indexOf('example.com') < 0) {
      var page = UrlFetchApp.fetch(url,
        { muteHttpExceptions: true, followRedirects: true });
      if (page.getResponseCode() === 200) {
        var text = page.getContentText()
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 12000);
        if (text.length > 200) {
          return cvProfileFrom_(geminiJson_([
            { text: CV_PROMPT_ + '\n\nPROFILE TEXT:\n' + text }]));
        }
      }
    }
  } catch (e) { Logger.log('CV evaluation failed for ' + candidate.email + ': ' + e); }
  return null;
}

// ------------------------------------------------- Sent_Log + daily drip (v3)
// Sent_Log tab: Date | Email | Job ID | Company | Type (matched/generalist)
function sentLogSheet_() {
  var ss = SpreadsheetApp.getActive();
  var sheet = ss.getSheetByName('Sent_Log');
  if (!sheet) {
    sheet = ss.insertSheet('Sent_Log');
    sheet.appendRow(['Date', 'Email', 'Job ID', 'Company', 'Type']);
  }
  return sheet;
}
function appendSentLog_(email, matches, type) {
  try {
    var sheet = sentLogSheet_();
    var today = Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
    var rows = matches.map(function (m) {
      return [today, email, String(m.jobId || m.title), m.company, type];
    });
    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, 5).setValues(rows);
  } catch (e) { Logger.log('Sent_Log append failed: ' + e); }
}
function sentSetsByEmail_() {
  var out = {};
  try {
    var rows = sentLogSheet_().getDataRange().getValues();
    for (var r = 1; r < rows.length; r++) {
      var email = String(rows[r][1] || '').trim().toLowerCase();
      if (!email) continue;
      if (!out[email]) out[email] = { jobs: {}, platforms: {} };
      out[email].jobs[String(rows[r][2] || '')] = 1;
      out[email].platforms[String(rows[r][3] || '').toLowerCase()] = 1;
    }
  } catch (e) { Logger.log('Sent_Log read failed: ' + e); }
  return out;
}

/**
 * Pick 1-2 generalist jobs from platforms this candidate has not been
 * sent before. Pure function (unit-testable). Rotation: unseen platform
 * first, then unseen job; when the pool exhausts, reset to newest.
 */
function pickGeneralistDrip_(jobs, candidate, sent) {
  sent = sent || { jobs: {}, platforms: {} };
  var pool = (jobs || []).filter(function (j) {
    if (j.is_active === false || !j.final_apply_url) return false;
    // Specialist titles mistagged Generalist, and hidden restrictions,
    // do not belong in a generalist drip for everyone.
    if (/\b(engineer|developer|physician|surgeon|attorney|accountant|scientist)\b/i
        .test(j.title || '')) return false;
    if (/must own|us-based|u\.s\.-based/i.test(j.title || '')) return false;
    // True generalist/entry work only: rolling platform listings, or a
    // Generalist-tagged trainer/evaluator-style title. Niche expert roles
    // mistagged Generalist (e.g. Military Intelligence Expert) stay out.
    var generalist = j.is_platform_listing ||
      (normSkill_(j.skill) === 'Generalist' &&
       /\b(trainer|evaluator|annotator|rater|generalist|chatbot|rolling|quality analyst|data entry|content moderator)\b/i
         .test(j.title || ''));
    if (!generalist) return false;
    var restricted = PLATFORM_COUNTRIES_[String(j.company || '').toLowerCase()];
    if (restricted && candidate.country &&
        restricted.indexOf(normCountry_(candidate.country)) < 0) return false;
    return locationFit_(j.location, candidate.country).eligible;
  }).map(function (j) {
    var rank = 0;
    if (j.link_mode && j.link_mode !== 'direct_ats') rank += 30; // referral first
    if (j.referral_amount) rank += 10;
    rank += Math.min(Number(j.hourly_pay_estimate || 0), 60) / 2;
    if (j.pay_range) rank += 5;
    rank += j.platform_tier === 1 ? 10 : j.platform_tier === 2 ? 5 : 0;
    var ageDays = (Date.now() - Date.parse(j.updated_at || 0)) / 86400000;
    if (ageDays <= 7) rank += 8; else if (ageDays <= 30) rank += 4;
    return { job: j, score: rank, reasons: ['generalist opening, remote-friendly'] };
  }).sort(function (a, b) { return b.score - a.score; });

  function takeFrom(list, picked, usedCompanies) {
    for (var i = 0; i < list.length && picked.length < 2; i++) {
      var company = String(list[i].job.company).toLowerCase();
      if (usedCompanies[company]) continue;
      if (picked.some(function (p) { return p.job === list[i].job; })) continue;
      picked.push(list[i]); usedCompanies[company] = 1;
    }
  }
  var picked = [], used = {};
  // 1) unseen job AND unseen platform — rotation across all platforms.
  takeFrom(pool.filter(function (s) {
    return !sent.jobs[String(s.job.id || s.job.slug || s.job.title)] &&
      !sent.platforms[String(s.job.company).toLowerCase()];
  }), picked, used);
  // 2) unseen job, platform seen before.
  if (picked.length < 2) {
    takeFrom(pool.filter(function (s) {
      return !sent.jobs[String(s.job.id || s.job.slug || s.job.title)];
    }), picked, used);
  }
  // 3) pool exhausted: reset rotation, newest/highest-ranked again.
  if (!picked.length) takeFrom(pool, picked, used);
  return picked.map(toMatch_);
}

/**
 * Daily 10:00 IST: 1-2 generalist jobs to every matched candidate who
 * has not opted out (Daily_OptOut column; STOP replies are flagged
 * manually for now). Shared daily cap; remainder queues to tomorrow.
 */
function sendDailyGeneralistJobs() {
  var sheet = SpreadsheetApp.getActive().getSheetByName('Candidates');
  if (!sheet) { Logger.log('No Candidates tab.'); return; }
  var rows = sheet.getDataRange().getValues();
  if (rows.length < 2) return;
  var header = rows[0].map(function (h) { return String(h).trim().toLowerCase(); });
  function findCol(names, fallback) {
    for (var i = 0; i < names.length; i++) {
      var idx = header.indexOf(names[i]);
      if (idx >= 0) return idx;
    }
    return fallback;
  }
  var cName = findCol(['full name', 'name'], 3);
  var cEmail = findCol(['email'], 4);
  var cSkill = findCol(['primary skill', 'skill'], 5);
  var cCountry = findCol(['country'], 6);
  var cMatch = findCol(['matched_jobs_emailed'], 14);
  var cOptOut = findCol(['daily_optout'], -1);
  var props = PropertiesService.getScriptProperties();
  var capKey = 'EMAILS_SENT_' + Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
  var sentToday = Number(props.getProperty(capKey) || 0);
  var jobs = fetchJobs_();
  if (!jobs) { Logger.log('Daily drip skipped: jobs.json unavailable.'); return; }
  var sentSets = sentSetsByEmail_();
  var sent = 0;
  for (var r = 1; r < rows.length; r++) {
    var email = String(rows[r][cEmail] || '').trim();
    if (!email || !String(rows[r][cMatch] || '').trim()) continue;
    if (cOptOut >= 0 && /^(yes|y|true|stop|1)$/i.test(
        String(rows[r][cOptOut] || '').trim())) continue;
    if (sentToday >= DAILY_EMAIL_CAP) {
      Logger.log('Daily cap reached; remaining drip queued to tomorrow.');
      break;
    }
    var candidate = {
      name: String(rows[r][cName] || ''), email: email,
      skill: String(rows[r][cSkill] || 'Generalist').trim(),
      country: String(rows[r][cCountry] || '').trim(),
      interest: '', topSkills: '', score: 5
    };
    var matches = pickGeneralistDrip_(jobs, candidate,
      sentSets[email.toLowerCase()]);
    if (!matches.length) continue;
    try {
      sendEmail_(candidate.name, email,
        "Today's generalist openings from new platforms — TalentBridge",
        buildDailyEmail_(candidate.name, matches));
      appendSentLog_(email, matches, 'generalist');
      sent++; sentToday++;
    } catch (e) { Logger.log('Daily drip failed for ' + email + ': ' + e); }
  }
  props.setProperty(capKey, String(sentToday));
  Logger.log('Daily generalist emails sent: ' + sent);
}

/** Tally webhook entry point (see README for the one Chief step). */
function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents);
    var fields = {};
    (data.data && data.data.fields || []).forEach(function (f) {
      fields[f.key] = f.value;
    });
    var email = fields.email || fields.Email || '';
    if (email) {
      var sheet = SpreadsheetApp.getActive().getSheetByName('Candidates');
      if (sheet) {
        sheet.appendRow([new Date(), fields.name || '', email,
          fields.skill || 'Generalist', fields.country || '', '', '', '', '', '', '', '', '']);
      }
    }
  } catch (err) { Logger.log('Webhook error: ' + err); }
  checkNewCandidates();
  sendMatchesToNewCandidates();
  return ContentService.createTextOutput('ok');
}

