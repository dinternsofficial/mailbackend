import dns from 'node:dns/promises';
import net from 'node:net';
import sanitizeHtml from 'sanitize-html';

export function sanitizeEmailHeader(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\0]+/g, ' ').trim();
}

export function extractEmailAddress(input) {
  if (!input || typeof input !== 'string') return '';
  const cleaned = sanitizeEmailHeader(input);
  const match = cleaned.match(/<([^>]+)>/);
  const addr = (match ? match[1] : cleaned).trim().toLowerCase();
  return addr;
}

export function extractDomain(emailAddress) {
  const addr = extractEmailAddress(emailAddress);
  const parts = addr.split('@');
  return parts.length === 2 ? parts[1].toLowerCase() : '';
}

export function sanitizeTemplateHtml(html) {
  if (!html || typeof html !== 'string') return '';
  return sanitizeHtml(html, {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat([
      'img',
      'h1',
      'h2',
      'span',
      'div',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
      'center',
      'hr',
      'br',
    ]),
    allowedAttributes: {
      '*': ['style', 'class', 'id', 'align', 'valign', 'width', 'height', 'bgcolor', 'border', 'cellpadding', 'cellspacing'],
      a: ['href', 'name', 'target', 'rel'],
      img: ['src', 'alt', 'width', 'height', 'style'],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    disallowedTagsMode: 'discard',
    allowVulnerableTags: false,
  });
}

export function sanitizeMongoInput(value) {
  if (Array.isArray(value)) {
    return value.map(sanitizeMongoInput);
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
      if (k.startsWith('$') || k.includes('.')) continue;
      clean[k] = sanitizeMongoInput(v);
    }
    return clean;
  }
  return value;
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function inCidr4(ip, base, maskBits) {
  const ipInt = ipv4ToInt(ip);
  const baseInt = ipv4ToInt(base);
  const mask = maskBits === 0 ? 0 : (~0 << (32 - maskBits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

export function isPrivateOrReservedIp(ip) {
  if (!ip) return true;
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  if (net.isIPv4(ip)) {
    const blockedCidrs = [
      ['0.0.0.0', 8],
      ['10.0.0.0', 8],
      ['100.64.0.0', 10],
      ['127.0.0.0', 8],
      ['169.254.0.0', 16],
      ['172.16.0.0', 12],
      ['192.0.0.0', 24],
      ['192.0.2.0', 24],
      ['192.168.0.0', 16],
      ['198.18.0.0', 15],
      ['198.51.100.0', 24],
      ['203.0.113.0', 24],
      ['224.0.0.0', 4],
      ['240.0.0.0', 4],
    ];
    return blockedCidrs.some(([base, mask]) => inCidr4(ip, base, mask));
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA fc00::/7
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true; // link-local
    if (lower.startsWith('ff')) return true; // multicast
    return false;
  }
  return true;
}

export async function validateWebhookUrlSSRF(rawUrl, { skipDnsLookup = false } = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid webhook URL');
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Webhook URL must use http or https protocol');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Webhook URL must not contain credentials');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.arpa')
  ) {
    throw new Error('Webhook URL cannot target localhost or internal hostnames');
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error('Webhook URL cannot target private or reserved IP addresses');
    }
    return { url: parsed.toString(), hostname, resolvedIp: hostname };
  }

  if (skipDnsLookup) {
    return { url: parsed.toString(), hostname, resolvedIp: null };
  }

  let records;
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch {
    throw new Error(`Unable to resolve webhook hostname: ${hostname}`);
  }

  if (!records || records.length === 0) {
    throw new Error(`No DNS records found for webhook hostname: ${hostname}`);
  }

  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error('Webhook hostname resolves to a private or reserved IP address');
    }
  }

  return { url: parsed.toString(), hostname, resolvedIp: records[0].address };
}
