import { clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs) {
  return twMerge(clsx(inputs));
}

export function formatCurrency(amount, currency = 'KES') {
  return new Intl.NumberFormat('en-KE', {
    style: 'currency',
    currency,
    minimumFractionDigits: 0,
  }).format(amount);
}

export function formatDate(date) {
  return new Intl.DateTimeFormat('en-KE', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(new Date(date));
}

/**
 * Convert common local formats to +254XXXXXXXXX (mirrors the backend's
 * normalizePhone): "0712 345 678", "254712345678", "712345678" → "+254712345678".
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

export function formatPhoneNumber(phone) {
  if (!phone) return '';
  // Format +254712345678 to +254 712 345 678
  return phone.replace(/(\+254)(\d{3})(\d{3})(\d{3})/, '$1 $2 $3 $4');
}

export function truncate(str, length = 100) {
  if (!str || str.length <= length) return str;
  return str.substring(0, length) + '...';
}
