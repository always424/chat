// Client-side proactive safety utilities (never sends raw text to external APIs)

const PII_PATTERNS = [
  {
    name: 'email',
    regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
    message: 'It looks like you are about to share an email address.',
  },
  {
    name: 'phone',
    regex: /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}\b/,
    message: 'It looks like you are about to share a phone number.',
  },
  {
    name: 'card',
    regex: /\b(?:\d[ -]*?){13,16}\b/,
    message: 'This looks like a payment or ID number. Please do not share it.',
  },
  {
    name: 'handle',
    regex: /(?:^|\s)@[a-zA-Z0-9_.]{3,24}\b/,
    message: 'Sharing a social handle (@username) may reveal your real identity.',
  },
];

// Mild-to-strong harassment/scam keywords for optional Safe Mode blur
const SAFE_MODE_TERMS = [
  /\b(kill yourself|kys)\b/i,
  /\b(send nudes|onlyfans|crypto giveaway|double your btc|free nitro)\b/i,
  /\b(bit\.ly|tinyurl\.com|grabify|iplogger)\b/i,
  /\b(fuck|fucking|shit|bitch|asshole|cunt|slur|whore)\b/i,
];

export function detectPII(text) {
  if (!text) return null;
  for (const rule of PII_PATTERNS) {
    if (rule.regex.test(text)) {
      return { type: rule.name, message: rule.message };
    }
  }
  return null;
}

export function shouldBlurSafeMode(text) {
  if (!text) return false;
  return SAFE_MODE_TERMS.some((re) => re.test(text));
}

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Safely renders text with clickable https links and inline ||spoiler|| spans.
 */
export function formatMessageHtml(rawText) {
  const escaped = escapeHtml(rawText);
  // Linkify only safe http/https URLs
  const withLinks = escaped.replace(
    /\b(https?:\/\/[^\s<>"']{3,220})/gi,
    (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${url}</a>`
  );
  // Inline spoiler syntax ||hidden||
  return withLinks.replace(
    /\|\|([^|]{1,400})\|\|/g,
    '<span class="spoiler-wrap" data-spoiler-inline="1"><span class="spoiler-content">$1</span><span class="spoiler-overlay">Tap to reveal</span></span>'
  );
}
