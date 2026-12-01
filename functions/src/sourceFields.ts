const emailPattern = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const globalEmailPattern = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
// Never span newlines or accept a prefix of a longer digit sequence.
const phonePattern = /(?<!\d)(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)|\d)[\d .()-]{6,}\d(?!\d)/g;

const PROHIBITED_EMAIL_DOMAIN_REGEX = /(?:^|\.)(?:gov|gov\.[a-z]{2}|nic\.in|mil)$/i;
const PROHIBITED_EMAIL_LOCAL_REGEX = /^(?:help|helpline|support|noreply|no-reply|donotreply|do-not-reply|grievance|complaints|customercare|enquiry|enquiries|verification|uidai)$/i;
const PROHIBITED_ID_LINE_REGEX = /\b(?:aadhaar|aadhar|uidai|uid|vid|pan\b|passport|roll\s*no|hall\s*ticket|registration|enrol(?:lment)?|certificate\s*(?:id|no)|helpline|toll[\s-]*free|customer\s*care|grievance|govt|government)\b/i;
const GUARDIAN_OR_ADDRESS_NOISE_REGEX = /\b(?:s\/o|d\/o|w\/o|c\/o|father'?s?\s*name|mother'?s?\s*name|husband'?s?\s*name|aadhaar|aadhar|vid\b|pan\b)\b/i;

const AADHAAR_REGEX = /(?<!\d)\d{4}[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g;
const VID_REGEX = /(?<!\d)\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g;
const PAN_REGEX = /\b[A-Z]{5}[0-9]{4}[A-Z]\b/g;

export function isProhibitedSupportEmail(email: string): boolean {
  const clean = email.trim().toLowerCase();
  if (!clean || !clean.includes('@')) return false;
  const [local, domain] = clean.split('@');
  if (!local || !domain) return true;
  if (PROHIBITED_EMAIL_DOMAIN_REGEX.test(domain)) return true;
  if (PROHIBITED_EMAIL_LOCAL_REGEX.test(local)) return true;
  if (domain.includes('uidai')) return true;
  return false;
}

export function isProhibitedIdAsPhone(candidate: string, sourceLine?: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return true;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return true;

  // Classic 12-digit Aadhaar (grouped 4-4-4 or contiguous 12 digits without leading '+')
  if (digits.length === 12 && !trimmed.startsWith('+')) {
    if (/^\d{4}[ .-]\d{4}[ .-]\d{4}$/.test(trimmed) || /^\d{12}$/.test(trimmed)) {
      return true;
    }
  }

  // Indian toll-free helplines (1800 / 1860)
  if (/^(?:\+?91[ .-]?)?18[06]0/.test(trimmed) || /^1947$/.test(digits)) {
    return true;
  }

  if (sourceLine && PROHIBITED_ID_LINE_REGEX.test(sourceLine) && !/\b(?:phone|mobile|tel|contact\s*no)\b/i.test(sourceLine)) {
    return true;
  }

  return false;
}

export function isCorruptedLocation(location: string): boolean {
  const clean = location.trim();
  if (!clean) return false;
  if (clean.length > 80) return true;
  if (GUARDIAN_OR_ADDRESS_NOISE_REGEX.test(clean)) return true;
  if (PAN_REGEX.test(clean)) {
    PAN_REGEX.lastIndex = 0;
    return true;
  }
  PAN_REGEX.lastIndex = 0;
  if (AADHAAR_REGEX.test(clean)) {
    AADHAAR_REGEX.lastIndex = 0;
    return true;
  }
  AADHAAR_REGEX.lastIndex = 0;
  if (/={2,}|\|{2,}|[~^_{}<>\\]|https?:\/\/|www\./i.test(clean)) return true;
  if (/^(?:n\/a|na|none|null|undefined|unknown|not\s+available)$/i.test(clean)) return true;

  const letters = (clean.match(/[A-Za-z]/g) || []).length;
  if (letters < 2) return true;
  const nonSpace = clean.replace(/\s+/g, '');
  const noiseChars = (nonSpace.match(/[^A-Za-z,.'()-]/g) || []).length;
  if (nonSpace.length > 0 && noiseChars / nonSpace.length > 0.35) return true;

  return false;
}

export function redactSensitiveIdentifiers(text: string): string {
  if (!text) return text;
  return text
    .replace(VID_REGEX, '[REDACTED_ID]')
    .replace(AADHAAR_REGEX, '[REDACTED_ID]')
    .replace(PAN_REGEX, '[REDACTED_ID]');
}

function findPhone(text: string, sourceLine?: string): string {
  for (const match of text.matchAll(phonePattern)) {
    const candidate = match[0].trim();
    if (!isProhibitedIdAsPhone(candidate, sourceLine)) {
      return candidate;
    }
  }
  return '';
}

function pickSafeEmail(text: string): string {
  for (const match of text.matchAll(globalEmailPattern)) {
    const candidate = match[0].trim();
    if (!isProhibitedSupportEmail(candidate)) {
      return candidate;
    }
  }
  return '';
}

export function sanitizePersonalFields(personal: Record<string, string>): Record<string, string> {
  const rawEmail = String(personal.email || '').trim();
  const matchedEmail = rawEmail.match(emailPattern)?.[0] || '';
  const safeEmail = matchedEmail && !isProhibitedSupportEmail(matchedEmail) ? matchedEmail : '';

  const rawPhone = String(personal.phone || '').trim();
  const safePhone = findPhone(rawPhone);

  const rawLocation = String(personal.location || '')
    .replace(emailPattern, '')
    .replace(phonePattern, '')
    .replace(/^[\s|•·,;:/-]+|[\s|•·,;:/-]+$/g, '')
    .trim();
  const safeLocation = isCorruptedLocation(rawLocation) ? '' : rawLocation;

  return {
    ...personal,
    email: safeEmail,
    phone: safePhone,
    location: safeLocation,
  };
}

export function sourceContacts(
  personal: Record<string, string>, source: string, isResume: boolean
): Record<string, string> {
  const emailInput = String(personal.email || '');
  const phoneInput = String(personal.phone || '');
  const locationInput = String(personal.location || '');
  const lines = source ? source.split(/\r?\n/) : [];
  const header = isResume ? lines.slice(0, 24) : [];
  const emailLines = header.filter(line => emailPattern.test(line));
  const email = emailInput.match(emailPattern)?.[0] || '';

  let backedEmail = '';
  if (email && !isProhibitedSupportEmail(email)) {
    if (!source || source.toLowerCase().includes(email.toLowerCase())) {
      backedEmail = email;
    } else if (isResume) {
      const headerSafe = emailLines.map(pickSafeEmail).find(Boolean);
      backedEmail = headerSafe || pickSafeEmail(source);
    }
  } else if (isResume && source && emailInput.trim()) {
    const headerSafe = emailLines.map(pickSafeEmail).find(Boolean);
    backedEmail = headerSafe || pickSafeEmail(source);
  }

  const relevantLines = header.filter(
    line =>
      !PROHIBITED_ID_LINE_REGEX.test(line) &&
      (emailLines.includes(line) || /\b(phone|tel|mobile|contact)\b/i.test(line) || /^\s*\+\d/.test(line))
  );
  const phoneFromHeader = relevantLines.map(line => findPhone(line.replace(emailPattern, ''), line)).find(Boolean);
  const proposedPhone = findPhone(phoneInput) || (isResume ? findPhone(emailInput.replace(emailPattern, '')) : '');
  const digits = (value: string) => value.replace(/\D/g, '');
  const matchingSourceLine = source && proposedPhone
    ? lines.find(line =>
        [...line.matchAll(phonePattern)].some(match => digits(match[0]) === digits(proposedPhone)))
    : undefined;
  const supportedPhone = !source || (Boolean(matchingSourceLine) && !isProhibitedIdAsPhone(proposedPhone, matchingSourceLine));
  const phone = phoneFromHeader || (supportedPhone ? proposedPhone : '');

  const location = locationInput.replace(emailPattern, '').replace(phonePattern, '')
    .replace(/^[\s|•·,;:/-]+|[\s|•·,;:/-]+$/g, '').trim();
  const verifiedLocation = !isCorruptedLocation(location) && (!source || flatten(source).includes(flatten(location)));
  return { ...personal, email: backedEmail, phone, location: verifiedLocation ? location : '' };
}

export function flatten(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}
