import { EmailTemplate } from '../models/EmailTemplate.js';
import { PREDEFINED_TEMPLATES } from './predefinedTemplates.js';
import { sanitizeTemplateHtml } from '../utils/security.js';

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function extractTemplateVariables(...parts) {
  const found = new Set();
  const regex = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
  for (const part of parts) {
    if (!part) continue;
    let m;
    while ((m = regex.exec(String(part))) !== null) {
      found.add(m[1]);
    }
  }
  return Array.from(found);
}

export function renderTemplateString(templateStr, variables = {}, { escapeForHtml = false } = {}) {
  if (!templateStr) return '';
  return String(templateStr).replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key) => {
    const val = variables[key] ?? '';
    return escapeForHtml ? escapeHtml(val) : String(val);
  });
}

export function renderEmailTemplate(template, variables = {}) {
  const subject = renderTemplateString(template.subject, variables, { escapeForHtml: false });
  const rawHtml = renderTemplateString(template.html, variables, { escapeForHtml: true });
  const html = sanitizeTemplateHtml(rawHtml);
  const text = renderTemplateString(template.text, variables, { escapeForHtml: false });
  return { subject, html, text };
}

export async function ensurePredefinedTemplatesForUser(userId) {
  const existingCount = await EmailTemplate.countDocuments({ userId });
  if (existingCount > 0) return;

  const docs = PREDEFINED_TEMPLATES.map((tpl) => ({
    userId,
    name: tpl.name,
    slug: tpl.slug,
    category: tpl.category,
    subject: tpl.subject,
    html: tpl.html,
    text: tpl.text,
    variables: tpl.variables,
    isPredefined: true,
    currentVersion: 1,
    versions: [
      {
        version: 1,
        subject: tpl.subject,
        html: tpl.html,
        text: tpl.text,
        savedAt: new Date(),
      },
    ],
  }));

  await EmailTemplate.insertMany(docs, { ordered: false }).catch(() => {});
}
