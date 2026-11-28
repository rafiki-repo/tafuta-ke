export function isValidKenyanPhone(phone) {
  const phoneRegex = /^\+(?:254|1)\d{5,18}$/;
  return phoneRegex.test(phone);
}

/**
 * Convert the ways Kenyans commonly type a phone number into the canonical
 * +254XXXXXXXXX form stored in the database:
 *   "0712 345 678" → "+254712345678"
 *   "254712345678" → "+254712345678"
 *   "712345678"    → "+254712345678"
 * Spaces, dashes, dots and parentheses are stripped. Anything that doesn't
 * match a known local pattern is returned cleaned but otherwise unchanged,
 * so isValidKenyanPhone() still gets the final say.
 */
export function normalizePhone(phone) {
  if (typeof phone !== 'string') return phone;
  let p = phone.trim().replace(/[\s\-().]/g, '');
  if (p.startsWith('00')) p = `+${p.slice(2)}`;
  if (/^0[17]\d{8}$/.test(p)) return `+254${p.slice(1)}`;
  if (/^254[17]\d{8}$/.test(p)) return `+${p}`;
  if (/^[17]\d{8}$/.test(p)) return `+254${p}`;
  return p;
}

export function normalizeEmail(email) {
  if (typeof email !== 'string') return email;
  return email.trim().toLowerCase();
}

/** Normalize a login identifier that may be either a phone number or an email. */
export function normalizeIdentifier(identifier) {
  if (typeof identifier !== 'string') return identifier;
  return identifier.includes('@') ? normalizeEmail(identifier) : normalizePhone(identifier);
}

export function formatCategoryName(category) {
  return String(category || '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[A-Za-z0-9]+/g, (word) => (
      word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
    ));
}

export function isValidEmail(email) {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email);
}

export function isValidUUID(uuid) {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return uuidRegex.test(uuid);
}

export function sanitizeInput(input) {
  if (typeof input !== 'string') return input;
  return input.trim();
}

export function validateRequired(fields, data) {
  const missing = [];
  for (const field of fields) {
    if (!data[field] || (typeof data[field] === 'string' && !data[field].trim())) {
      missing.push(field);
    }
  }
  return missing;
}
