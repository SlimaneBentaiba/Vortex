// Memory policy: who may do what, what may never be stored, and how sensitive a memory is.
//
// Honest limits: secret detection and sensitivity classification are HEURISTICS (patterns and
// keywords in English, French and Arabic). They reduce accidents; they are not a guarantee.
// Anything an agent writes that looks sensitive is held for the owner's confirmation.

import { MemoryError } from './errors.js';
import { SENSITIVITIES } from './schema.js';

export const REAUTH_WINDOW_SECONDS = 300;
export const AGENT_CONFIDENCE_CAP = 0.9;

export const sensitivityRank = (level) => SENSITIVITIES.indexOf(level);
export const maxSensitivity = (a, b) => (sensitivityRank(a) >= sensitivityRank(b) ? a : b);

// ---- Actors ----------------------------------------------------------------------------------

/**
 * An actor is built by trusted server code from a VERIFIED token (never from request data):
 *   { userId, kind: 'user' | 'agent', agent?, requestId?, authTime?, allowSensitive? }
 * `authTime` is the token's auth_time claim in seconds (when the user last signed in).
 */
export function normalizeActor(actor) {
  const deny = () => new MemoryError('forbidden');
  if (!actor || typeof actor !== 'object') throw deny();
  if (typeof actor.userId !== 'string' || actor.userId.length === 0 || actor.userId.length > 128) throw deny();
  if (actor.kind !== 'user' && actor.kind !== 'agent') throw deny();
  if (actor.kind === 'agent' && !(typeof actor.agent === 'string' && /^[a-z0-9_-]{1,40}$/.test(actor.agent))) throw deny();
  const requestId = typeof actor.requestId === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(actor.requestId) ? actor.requestId : null;
  return Object.freeze({
    userId: actor.userId,
    kind: actor.kind,
    agent: actor.kind === 'agent' ? actor.agent : null,
    requestId,
    authTime: Number.isFinite(actor.authTime) ? actor.authTime : null,
    allowSensitive: actor.allowSensitive === true,
  });
}

export function requireUser(actor) {
  if (actor.kind !== 'user') throw new MemoryError('forbidden');
  return actor;
}

/** Sensitive operations need a sign-in within the last 5 minutes (token auth_time). */
export function requireFreshAuth(actor, nowDate) {
  const nowSeconds = Math.floor(nowDate.getTime() / 1000);
  const t = actor.authTime;
  if (t === null || t > nowSeconds + 60 || nowSeconds - t > REAUTH_WINDOW_SECONDS) throw new MemoryError('reauth_required');
}

export const actorLabel = (actor) => (actor.kind === 'user' ? 'user' : `agent:${actor.agent}`);

// ---- Visibility ------------------------------------------------------------------------------

export const isExpired = (rec, nowIso) => rec.expiresAt != null && rec.expiresAt <= nowIso;

/**
 * Agents see only: active, unexpired, non-disputed memories; never `restricted`; `sensitive` only
 * if the owner confirmed it AND this call was explicitly granted sensitive access.
 * Pending, archived and superseded memories are never visible to agents.
 */
export function visibleToAgent(rec, actor, nowIso) {
  if (rec.status !== 'active' || isExpired(rec, nowIso) || rec.verification === 'disputed') return false;
  if (rec.sensitivity === 'restricted') return false;
  if (rec.sensitivity === 'sensitive') return actor.allowSensitive && rec.verification === 'confirmed';
  return true;
}

/** The constraints the repository must apply to every list query. They are mandatory. */
export function visibilityFor(actor, nowIso, { status, includeExpired } = {}) {
  if (actor.kind === 'user') {
    return {
      statuses: status ? [status] : ['active', 'pending_confirmation'],
      sensitivities: [...SENSITIVITIES],
      confirmedOnlySensitivities: [],
      excludeDisputed: false,
      includeExpired: includeExpired === true,
      nowIso,
    };
  }
  return {
    statuses: ['active'],
    sensitivities: actor.allowSensitive ? ['normal', 'personal', 'sensitive'] : ['normal', 'personal'],
    confirmedOnlySensitivities: ['sensitive'],
    excludeDisputed: true,
    includeExpired: false,
    nowIso,
  };
}

export function ownerView(rec) {
  const { userId, ...rest } = rec; // eslint-disable-line no-unused-vars
  return structuredClone(rest);
}

/** What an agent may receive: content plus an honest trust label, nothing internal. */
export function agentView(rec) {
  return {
    id: rec.id,
    type: rec.type,
    key: rec.key,
    title: rec.title,
    content: rec.content,
    data: structuredClone(rec.data),
    tags: [...rec.tags],
    trust: rec.verification, // 'confirmed' (owner approved) or 'unverified' (AI-inferred)
    source: rec.source,
    confidence: rec.confidence,
    sensitivity: rec.sensitivity,
    observedAt: rec.observedAt,
    updatedAt: rec.updatedAt,
    version: rec.version,
  };
}

// ---- Secret detection ------------------------------------------------------------------------

/** NFKC folds look-alike characters; zero-width and bidi controls are removed to defeat trivial evasion. */
export function normalizeForScan(value) {
  return String(value ?? '').normalize('NFKC').replace(/[​-‏‪-‮⁠﻿]/g, '');
}

const TOKEN_PATTERNS = [
  ['api_key', /AIza[0-9A-Za-z_-]{35}/],
  ['api_key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/],
  ['api_key', /\bgsk_[A-Za-z0-9]{20,}/],
  ['api_key', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/],
  ['api_key', /\bgithub_pat_[A-Za-z0-9_]{30,}/],
  ['api_key', /\bAKIA[0-9A-Z]{16}\b/],
  ['api_key', /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
  ['access_token', /\bya29\.[0-9A-Za-z_-]{20,}/],
  ['access_token', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ['access_token', /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i],
  ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

const CREDENTIAL_LABEL =
  /(?:password|passcode|passwd|pwd|mot de passe|mdp|api[ _-]?key|secret[ _-]?key|client[ _-]?secret|access[ _-]?token|refresh[ _-]?token|auth[ _-]?token)\s*(?:is|are|=|:|est|sont)\s*["'`]?([^\s"'`]{6,})/gi;
const CREDENTIAL_LABEL_AR = /(?:كلمة\s*(?:المرور|السر)|رمز\s*(?:المرور|الدخول)|مفتاح\s*(?:الواجهة|API))\s*(?:هي|هو|:|=)\s*["']?(\S{6,})/gu;
const PIN_LABEL = /\b(?:pin(?: code)?|code pin)\s*(?:is|=|:|est)\s*["'`]?\d{4,8}\b/i;
const GOV_ID = /\b(?:ssn|social security(?: number)?|passport(?: number| no\.?)?|national id(?: number)?|carte d['’]identit[eé]|num[ée]ro de passeport)\s*(?:is|=|:|est|#)?\s*#?\s*([A-Z0-9][A-Z0-9-]{5,})/gi;
const GOV_ID_AR = /(?:رقم\s*(?:الهوية|جواز السفر|بطاقة التعريف))\s*(?:هو|:|=)?\s*([A-Z0-9][A-Z0-9-]{5,})/giu;

/** A plain word like "hunter" after "password is" is not a credential; require digits/symbols or length. */
const looksLikeSecretValue = (v) => /[\p{N}\p{P}\p{S}]/u.test(v) || v.length >= 12;

function luhnValid(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function ibanValid(raw) {
  const iban = raw.replace(/\s+/g, '').toUpperCase();
  if (iban.length < 15 || iban.length > 34 || !/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(iban)) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const value = ch >= 'A' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const digit of value) remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
  }
  return remainder === 1;
}

function anyMatch(regex, text, accept) {
  regex.lastIndex = 0;
  let m;
  while ((m = regex.exec(text)) !== null) {
    if (accept(m)) return true;
    if (m.index === regex.lastIndex) regex.lastIndex += 1;
  }
  return false;
}

/** Returns a CATEGORY name (never the matched text) or null. */
export function detectSecret(texts) {
  for (const raw of texts) {
    const text = normalizeForScan(raw);
    if (!text) continue;
    for (const [category, re] of TOKEN_PATTERNS) if (re.test(text)) return category;
    if (anyMatch(CREDENTIAL_LABEL, text, (m) => looksLikeSecretValue(m[1]))) return 'credential';
    if (anyMatch(CREDENTIAL_LABEL_AR, text, (m) => looksLikeSecretValue(m[1]))) return 'credential';
    if (PIN_LABEL.test(text)) return 'credential';
    if (anyMatch(/(?:\d[ -]?){13,19}/g, text, (m) => {
      const digits = m[0].replace(/\D/g, '');
      return digits.length >= 13 && digits.length <= 19 && luhnValid(digits);
    })) return 'payment_card';
    if (anyMatch(/\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{2,4}){3,8}\b/gi, text, (m) => ibanValid(m[0]))) return 'bank_account';
    if (anyMatch(GOV_ID, text, (m) => /\d/.test(m[1]))) return 'government_id';
    if (anyMatch(GOV_ID_AR, text, (m) => /\d/.test(m[1]))) return 'government_id';
  }
  return null;
}

// ---- Sensitivity classification --------------------------------------------------------------

const rule = (category, level, latin, arabic) => ({
  category,
  level,
  regex: new RegExp(`\\b(?:${latin})\\b|${arabic}`, 'iu'),
});

const CATEGORY_RULES = [
  rule('mental_health', 'restricted',
    'depress\\w*|anxiety|panic attacks?|suicid\\w*|self[- ]harm|therap(?:y|ist)|psychiatr\\w*|bipolar|ptsd|eating disorder|d[ée]pression|anxi[ée]t[ée]|th[ée]rapie|psychiatre',
    'اكتئاب|قلق نفسي|انتحار|علاج نفسي|طبيب نفسي'),
  rule('sexual', 'restricted', 'sex(?:ual\\w*)?|porn\\w*|erotic\\w*|virginity', 'جنسي|إباحي'),
  rule('abuse', 'restricted', 'abus(?:e|ed|ive)|assault\\w*|rape\\w*|harass\\w*|domestic violence', 'اعتداء|اغتصاب|تحرش|عنف أسري'),
  rule('health', 'sensitive',
    'diagnos\\w*|medicat\\w*|prescri\\w*|surgery|chronic|diabet\\w*|cancer|allerg\\w*|blood pressure|pregnan\\w*|disabilit\\w*|illness|disease|symptom\\w*|m[ée]dicament|maladie|allergie|grossesse',
    'مرض|تشخيص|دواء|حساسية|حمل|سكري|سرطان|عملية جراحية'),
  rule('finance', 'sensitive',
    'salary|income|debt|loan|mortgage|credit score|bank account|net worth|savings|taxes|salaire|dette|pr[êe]t|revenu|[ée]pargne|imp[ôo]t',
    'راتب|دخل|ديون|قرض|مدخرات|ضريبة'),
  rule('legal', 'sensitive',
    'lawsuit|lawyer|attorney|custody|criminal|arrest\\w*|convict\\w*|immigration|asylum|avocat|tribunal|proc[èe]s|casier',
    'محامي|محكمة|قضية|لجوء'),
  rule('religion', 'sensitive',
    'religio\\w*|muslim|christian|jewish|atheis\\w*|hindu|buddhis\\w*|church|mosque|synagogue|islam|religion',
    'مسلم|مسيحي|يهودي|ملحد|كنيسة|ديني'),
  rule('politics', 'sensitive',
    'political party|voted? for|election|democrat|republican|socialis\\w*|communis\\w*|politi\\w*|parti politique|[ée]lection',
    'حزب سياسي|انتخابات|سياسي'),
  rule('ethnicity', 'sensitive', 'ethnic\\w*|racial|ethnie|origine ethnique', 'عرق|أصل عرقي'),
  rule('location', 'sensitive', 'home address|my address|street address|adresse (?:personnelle|du domicile)', 'عنوان المنزل|عنوان السكن'),
];

export function classifySensitivity(texts) {
  const joined = texts.map(normalizeForScan).join('\n');
  let level = 'normal';
  const categories = [];
  for (const { category, level: ruleLevel, regex } of CATEGORY_RULES) {
    if (regex.test(joined)) {
      categories.push(category);
      level = maxSensitivity(level, ruleLevel);
    }
  }
  return { level, categories };
}
