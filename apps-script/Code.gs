/**
 * Job Referral Autopilot — Google Apps Script
 * ============================================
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

var DAILY_EMAIL_CAP = 50;      // safety cap, well under Brevo 300/day + Gmail quota
var GEMINI_MODEL = 'gemini-3.5-flash-lite';

// ---------------------------------------------------------------- menu
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('⚡ Website Autopilot')
    .addItem('Update Website Now', 'updateWebsiteNow')
    .addItem('Push Referrals to GitHub', 'pushReferrals')
    .addItem('Score New Candidates', 'checkNewCandidates')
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
    'Thanks for joining the Pre-Vetted AI Talent Pool. We review profiles ' +
    'and email you when a high-paying AI training / RLHF role matches your ' +
    'skill — with a fast-track referral link to apply.\n\n' +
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
function onCandidateSubmit() { checkNewCandidates(); }

// ---------------------------------------------------------- Triggers
/** Run ONCE manually after pasting this script. */
function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'checkNewCandidates') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('checkNewCandidates')
    .timeBased().everyHours(1).create();
  SpreadsheetApp.getActive().toast(
    'Autopilot trigger installed: candidates checked every hour.',
    '⚡ Autopilot', 8);
}
