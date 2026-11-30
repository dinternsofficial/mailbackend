import dns from 'node:dns/promises';
import { generateSecureToken } from '../utils/crypto.js';
import { SmtpProvider } from '../models/SmtpProvider.js';

let customDnsResolver = null;

export function setCustomDnsResolver(fn) {
  customDnsResolver = fn;
}

async function resolveTxtRecords(hostname) {
  if (customDnsResolver) {
    return customDnsResolver(hostname);
  }
  try {
    const rows = await dns.resolveTxt(hostname);
    return rows.map((chunks) => chunks.join(''));
  } catch {
    return [];
  }
}

export async function buildExpectedDnsRecords(domainName, userId, verificationToken = null) {
  const token = verificationToken || `velomail-verify=${generateSecureToken(16)}`;

  // Check if user or platform has a configured provider with SPF include / DKIM info
  const provider = await SmtpProvider.findOne({
    isActive: true,
    $or: [{ ownerId: userId }, { scope: 'platform' }],
  }).sort({ scope: -1, priority: 1 });

  const spfInclude = provider?.recommendedSpfInclude
    ? `include:${provider.recommendedSpfInclude}`
    : 'mx';
  const dkimSelector = provider?.dkimSelector || 'velomail';
  const dkimKey = provider?.dkimPublicKey || '<CONFIGURE_DKIM_PUBLIC_KEY_FROM_PROVIDER>';

  return {
    verificationToken: token,
    dkimSelector,
    dnsRecords: {
      txt: {
        host: `_velomail.${domainName}`,
        value: token,
        verified: false,
      },
      spf: {
        host: domainName,
        value: `v=spf1 ${spfInclude} ~all`,
        verified: false,
      },
      dkim: {
        host: `${dkimSelector}._domainkey.${domainName}`,
        value: `v=DKIM1; k=rsa; p=${dkimKey}`,
        verified: false,
      },
      dmarc: {
        host: `_dmarc.${domainName}`,
        value: `v=DMARC1; p=quarantine; rua=mailto:dmarc@${domainName}`,
        verified: false,
      },
    },
    providerAlignmentNote: provider
      ? `Records aligned with active provider "${provider.name}" (${provider.type}). Note: domain DNS verification does not bypass SMTP provider sender restrictions.`
      : 'Configure an active SMTP provider to align SPF/DKIM records. Domain ownership verification alone does not override SMTP provider sender restrictions.',
  };
}

export async function verifyDomainDns(domainDoc) {
  const domain = domainDoc.domain;
  const txtHost = domainDoc.dnsRecords?.txt?.host || `_velomail.${domain}`;
  const dkimHost = domainDoc.dnsRecords?.dkim?.host || `${domainDoc.dkimSelector || 'velomail'}._domainkey.${domain}`;
  const dmarcHost = `_dmarc.${domain}`;

  const [txtHostRecords, rootTxtRecords, dkimRecords, dmarcRecords] = await Promise.all([
    resolveTxtRecords(txtHost),
    resolveTxtRecords(domain),
    resolveTxtRecords(dkimHost),
    resolveTxtRecords(dmarcHost),
  ]);

  const txtVerified =
    txtHostRecords.some((r) => r.includes(domainDoc.verificationToken)) ||
    rootTxtRecords.some((r) => r.includes(domainDoc.verificationToken));

  const spfVerified = rootTxtRecords.some((r) => r.toLowerCase().startsWith('v=spf1'));
  const dkimVerified = dkimRecords.some((r) => r.toLowerCase().includes('v=dkim1'));
  const dmarcVerified = dmarcRecords.some((r) => r.toLowerCase().startsWith('v=dmarc1'));

  domainDoc.dnsRecords.txt.verified = txtVerified;
  domainDoc.dnsRecords.spf.verified = spfVerified;
  domainDoc.dnsRecords.dkim.verified = dkimVerified;
  domainDoc.dnsRecords.dmarc.verified = dmarcVerified;
  domainDoc.lastCheckedAt = new Date();

  // Ownership + SPF required for verified status; DKIM & DMARC tracked and recommended
  if (txtVerified && spfVerified) {
    domainDoc.status = 'verified';
    domainDoc.verifiedAt = domainDoc.verifiedAt || new Date();
    domainDoc.lastError = '';
  } else {
    domainDoc.status = 'pending';
    const missing = [];
    if (!txtVerified) missing.push(`TXT (${txtHost})`);
    if (!spfVerified) missing.push(`SPF (${domain})`);
    domainDoc.lastError = `Missing or unpropagated required DNS records: ${missing.join(', ')}`;
  }

  await domainDoc.save();
  return domainDoc;
}
