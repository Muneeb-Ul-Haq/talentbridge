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
function onCandidateSubmit() { checkNewCandidates(); sendMatchesToNewCandidates(); }

// ---------------------------------------------------------- Triggers
/** Run ONCE manually after pasting this script. */
function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (['checkNewCandidates','sendMatchesToNewCandidates'].indexOf(t.getHandlerFunction()) >= 0)
      ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('checkNewCandidates').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('sendMatchesToNewCandidates').timeBased().everyMinutes(5).create();
  SpreadsheetApp.getActive().toast(
    'Autopilot triggers installed: candidates + match emails checked every 5 minutes.',
    '⚡ Autopilot', 8);
}

// ------------------------------------------------- Match & Send (merged 2026-12-22)
var MERCOR_MAIN = 'https://t.mercor.com/p54zH';
var MERCOR_SPARE = 'https://t.mercor.com/evA4eB';
var MERCOR_CAP_30D = 100;   // Mercor links cap at 100 uses per rolling 30 days
var MERCOR_WARN_AT = 90;    // swap to spare + flag at 90

// Top 3 per Tally Primary Skill, for India candidates. [name, pay, india, applyUrl]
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
var MATCH_FALLBACK = MATCH_TABLE['Generalist']; // unknown skill / non-India

function matchesFor_(skill) {
  return MATCH_TABLE[skill] || MATCH_FALLBACK;
}

function mercorLink_() {
  var props = PropertiesService.getScriptProperties();
  var uses = Number(props.getProperty('MERCOR_USES_30D') || 0);
  return uses >= MERCOR_WARN_AT ? MERCOR_SPARE : MERCOR_MAIN;
}

function buildMatchEmail_(name, matches) {
  var first = (name || 'there').split(' ')[0];
  var text = 'Hi ' + first + ',\n\n' +
    'Here are your top 3 matches from TalentBridge, based on your profile:\n\n';
  matches.forEach(function (m, i) {
    var url = m[3] === MERCOR_MAIN ? mercorLink_() : m[3];
    text += (i + 1) + '. ' + m[0] + ' — ' + m[1] + '\n' +
            '   Apply: ' + url + '\n\n';
  });
  text += 'Best regards,\nTalentBridge\n';
  return text;
}

function sendMatchEmail_(name, email, matches) {
  var props = PropertiesService.getScriptProperties();
  var brevoKey = props.getProperty('BREVO_API_KEY');
  var subject = 'Your top 3 AI-training matches — TalentBridge';
  var text = buildMatchEmail_(name, matches);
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
    Logger.log('Brevo match email failed (' + res.getResponseCode() + '), falling back to Gmail.');
  }
  GmailApp.sendEmail(email, subject, text);
  return true;
}

function logMatchRow_(candidate, matches) {
  var ss = SpreadsheetApp.getActive();
  var sheet = ss.getSheetByName('Matches');
  if (!sheet) {
    sheet = ss.insertSheet('Matches');
    sheet.appendRow(['Date', 'Candidate Name', 'Candidate Email', 'Skill', 'Country',
      'Match 1', 'Match 2', 'Match 3', 'Mercor Link Used', 'Mercor Uses (30d)']);
  }
  var props = PropertiesService.getScriptProperties();
  var mercorUsed = matches.some(function (m) { return m[0] === 'Mercor'; });
  var uses30d = Number(props.getProperty('MERCOR_USES_30D') || 0);
  if (mercorUsed) {
    uses30d++;
    props.setProperty('MERCOR_USES_30D', String(uses30d));
    if (uses30d >= MERCOR_WARN_AT) {
      sheet.appendRow(['FLAG — Mercor at ' + uses30d + '/100 in 30 days; spare link now in use. Rotate links.']);
    }
  }
  sheet.appendRow([Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd'),
    candidate.name, candidate.email, candidate.skill, candidate.country,
    matches[0][0], matches[1][0], matches[2][0],
    mercorUsed ? 'yes' : 'no', mercorUsed ? uses30d : '']);
}

/**
 * Main job: send top-3 match emails to scored candidates who have none yet.
 * Safe to run repeatedly — a row with "Match Sent" filled is never re-sent.
 * Run after checkNewCandidates() (same hourly trigger), or via the webhook.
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
  var cName = findCol(['full name', 'name'], 1);
  var cEmail = findCol(['email'], 2);
  var cSkill = findCol(['primary skill', 'skill'], 3);
  var cCountry = findCol(['country'], 4);
  var cScore = findCol(['vetting_score', 'score', 'vetting score'], 11);
  var cMatch = findCol(['match sent', 'matches sent'], 13);
  if (!String(rows[0][cMatch] || '').trim()) {
    sheet.getRange(1, cMatch + 1).setValue('Match Sent');
  }
  var sent = 0;
  for (var r = 1; r < rows.length; r++) {
    var email = String(rows[r][cEmail] || '').trim();
    var scored = String(rows[r][cScore] || '').trim() !== '';
    var alreadySent = String(rows[r][cMatch] || '').trim() !== '';
    if (!email || !scored || alreadySent) continue;
    var candidate = {
      name: String(rows[r][cName] || ''),
      email: email,
      skill: String(rows[r][cSkill] || 'Generalist').trim(),
      country: String(rows[r][cCountry] || '')
    };
    var matches = matchesFor_(candidate.skill);
    try {
      sendMatchEmail_(candidate.name, candidate.email, matches);
      sheet.getRange(r + 1, cMatch + 1).setValue(
        Utilities.formatDate(new Date(), 'UTC', "yyyy-MM-dd'T'HH:mm'Z'"));
      logMatchRow_(candidate, matches);
      sent++;
    } catch (e) { Logger.log('Match email failed for ' + email + ': ' + e); }
  }
  Logger.log('Match emails sent: ' + sent);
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

