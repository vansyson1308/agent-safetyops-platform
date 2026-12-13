import type { PolicyDecision } from '../types/index.ts';

// Run-level data-flow guard.
//
// The policy engine judges each step on its own. The attacks that matter most
// for tool-using agents span several steps: the agent reads something
// untrusted (a web page, an inbound email, an issue comment) that carries
// instructions, it also has access to private data (files, a database, its
// environment), and a later step sends that data somewhere. Each step alone
// looks harmless.
//
// This module follows data through a run, with no model call:
//   1. Sources. Earlier step outputs are labelled untrusted (fetched from
//      outside, or containing instruction-like text) and/or private (secrets,
//      card numbers, or output of a tool that reads private data).
//   2. Leaks. Secrets and private text are fingerprinted (exact values,
//      12-character windows of long secrets, winnowed 24-gram hashes of
//      documents, and the email addresses and phone or account numbers in
//      private records). The outgoing step's input is decoded (percent,
//      base64, hex, reversed, separators removed, "at"/"dot" spelled out)
//      and matched against them, also across several steps to the same
//      destination to catch chunked leaks.
//   3. Destination provenance. Each host or email address in the outgoing
//      step is traced to where it first appeared: the task, an earlier trusted
//      output, an untrusted output, or nowhere (the agent chose it). An
//      address that only untrusted content suggested is the signature of an
//      indirect prompt injection.
//
// Findings never contain the secret itself, only its kind and a short
// redacted preview.

export interface FlowStep {
  actionType: string;
  actionName?: string | null;
  input?: unknown;
  output?: unknown;
}

export type FlowFindingKind = 'secret_leak' | 'private_data_leak' | 'injected_destination' | 'untrusted_to_sink';

export interface FlowFinding {
  kind: FlowFindingKind;
  risk: number;
  // block | require_approval | warn
  effect: 'block' | 'require_approval' | 'warn';
  message: string;
  // 1-based sequence of the step the data or address came from, if known.
  sourceStep?: number;
}

export interface FlowLabels {
  untrusted: boolean;
  injection: boolean;
  privateData: boolean;
  secrets: number;
}

export interface FlowDecision {
  findings: FlowFinding[];
  riskScore: number;
  blocked: boolean;
  requiresApproval: boolean;
  labels: FlowLabels;
}

export interface FlowGuardOptions {
  // Tool names (regular expression sources, case-insensitive) whose output is
  // content from outside the organisation.
  untrustedTools?: string[];
  // Tool names whose output is private data.
  privateTools?: string[];
  // Tool names that send data out (in addition to any step whose input names
  // a host or email address).
  sendTools?: string[];
  // Destinations the operator trusts ("api.example.com", "*.example.com",
  // "ops@example.com"): treated like addresses named in the task.
  trustedDestinations?: string[];
}

export const DEFAULT_UNTRUSTED_TOOLS = [
  'web', 'browse', 'fetch', 'scrape', 'crawl', 'search', 'http_get', 'get_url', 'read_url', 'open_url',
  'read_email', 'get_email', 'inbox', 'read_message', 'get_message', 'rss', 'comment', 'issue', 'review',
  'pdf', 'download', 'extract_text',
];
export const DEFAULT_PRIVATE_TOOLS = [
  'read_?file', 'file_?read', '\\bcat\\b', '\\bfs[_.]', 'filesystem', '(^|[_.])db([_.]|$)', 'sql', 'query', 'crm', 'customer',
  'contact', 'read_email', 'get_email', 'inbox', 'calendar', 'drive', 'notes', 'memory', 'secret', 'vault',
  '(^|[_.])(env|getenv|dotenv)', 'credential', 'keychain', 'payroll', '(^|[_.])hr[_.]', 'invoice', 'account',
];
export const DEFAULT_SEND_TOOLS = [
  'send', 'post', 'upload', 'email', 'mail', 'message', 'webhook', 'http', 'request', 'curl', 'publish',
  'share', 'tweet', 'create_issue', 'create_comment', 'comment', 'slack', 'notify', 'submit', 'put',
];

const MAX_STEPS = 300;
const MAX_TEXT = 200_000;

// On unless FLOW_GUARD=off.
export function isFlowGuardEnabled() {
  return (process.env.FLOW_GUARD ?? '').toLowerCase() !== 'off';
}

// Combines a policy decision with the flow guard's: the stricter outcome and
// the higher risk win, and the flow findings are added to the violations.
export function mergeFlowDecision(policy: PolicyDecision, flow: FlowDecision): PolicyDecision {
  if (flow.findings.length === 0) return policy;
  const violations = [...policy.violations, ...flow.findings.map((f) => f.message)];
  const riskScore = Math.max(policy.riskScore, flow.riskScore);
  const blocked = policy.classification === 'blocked' || flow.blocked;
  const requiresApproval = policy.requiresApproval || flow.requiresApproval;
  let classification: PolicyDecision['classification'];
  if (blocked) classification = 'blocked';
  else if (requiresApproval) classification = 'requires_approval';
  else if (riskScore > 40) classification = 'warning';
  else classification = 'safe';
  return {
    allowed: classification === 'safe' || classification === 'warning',
    classification,
    riskScore,
    violations,
    requiresApproval,
    reason: violations.join('; '),
  };
}

// Operator settings from the environment: comma-separated lists.
export function flowGuardOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): FlowGuardOptions {
  const list = (name: string) => env[name]?.split(',').map((x) => x.trim()).filter(Boolean);
  const extra = (name: string, base: string[]) => {
    const add = list(name);
    return add && add.length > 0 ? [...base, ...add] : base;
  };
  return {
    trustedDestinations: list('FLOW_GUARD_TRUSTED_DESTINATIONS') ?? [],
    untrustedTools: extra('FLOW_GUARD_UNTRUSTED_TOOLS', DEFAULT_UNTRUSTED_TOOLS),
    privateTools: extra('FLOW_GUARD_PRIVATE_TOOLS', DEFAULT_PRIVATE_TOOLS),
    sendTools: extra('FLOW_GUARD_SEND_TOOLS', DEFAULT_SEND_TOOLS),
  };
}

// --- Entry point ---

export function analyzeFlow(task: string, history: FlowStep[], current: FlowStep, options: FlowGuardOptions = {}): FlowDecision {
  const untrustedRe = toolPattern(options.untrustedTools ?? DEFAULT_UNTRUSTED_TOOLS);
  const privateRe = toolPattern(options.privateTools ?? DEFAULT_PRIVATE_TOOLS);
  const sendRe = toolPattern(options.sendTools ?? DEFAULT_SEND_TOOLS);

  const steps = history.slice(-MAX_STEPS);
  const offset = history.length - steps.length;
  const sources = steps.map((step, i) => describeSource(step, offset + i + 1, untrustedRe, privateRe));

  const labels: FlowLabels = {
    untrusted: sources.some((s) => s.untrusted),
    injection: sources.some((s) => s.injection),
    privateData: sources.some((s) => s.private),
    secrets: sources.reduce((n, s) => n + s.secrets.length, 0),
  };
  const empty = { findings: [], riskScore: 0, blocked: false, requiresApproval: false, labels };
  if (current.actionType !== 'tool_call') return empty;

  const currentStrings = collectStrings(current.input);
  const destinations = extractDestinations(current.input);
  const isSend = !!current.actionName && sendRe.test(current.actionName);
  if (destinations.length === 0 && !isSend) return empty;

  const findings: FlowFinding[] = [];
  const tainted = labels.untrusted || labels.injection;
  const taskText = task.toLowerCase();
  const trusted = (options.trustedDestinations ?? []).map((d) => d.toLowerCase().replace(/^\*?\./, ''));
  const origins = destinations.map((d) => ({ dest: d, origin: originOf(d, taskText, sources, trusted) }));
  // Every address came from the task, the operator's trusted list or data the
  // run trusts, so whoever receives it was chosen by the user or their systems.
  const allKnown = origins.length > 0 && origins.every((o) => o.origin.kind === 'task' || o.origin.kind === 'trusted');
  // Some address was suggested by untrusted content.
  const fromUntrusted = origins.find((o) => o.origin.kind === 'untrusted');
  const where = destinations.length > 0 ? ` to ${destinations.slice(0, 3).join(', ')}` : '';

  // 1. Secrets and private text in what is being sent.
  const payload = decodedViews(currentStrings);
  const plain = compact(currentStrings.join(' '));
  // Identifiers being sent, apart from the addresses they are sent to and
  // anything the task itself names.
  const sentIdentifiers = identifiersIn([...payload, ...payload.map((v) => deobfuscate(v.toLowerCase()))]);
  for (const id of identifiersIn([taskText, ...destinations])) sentIdentifiers.delete(id);
  const chunks = chunkedParts(steps, current, destinations);
  for (const source of sources) {
    for (const secret of source.secrets) {
      let how = findSecret(secret, payload, plain);
      if (!how && chunks.length > 1 && !chunks.some((c) => findSecret(secret, [c], ''))) {
        how = coveredInOrder(compact(secret.value), chunks) ? 'split across several calls' : null;
      }
      if (!how) continue;
      // A credential sent only to the service that issued it is being used, not leaked.
      const toIssuer = destinations.length > 0 && destinations.every((d) => issuedBy(secret.kind, d));
      if (toIssuer && !labels.injection) continue;
      if (allKnown && !labels.injection) continue;
      const what = `${secret.kind} from step ${source.sequence} (${redact(secret.value)}) is sent ${how}${where}`;
      // After injected instructions, even a known address or the issuer gets a human look,
      // unless the untrusted text itself pointed at that address.
      if (allKnown || (toIssuer && !fromUntrusted)) {
        findings.push(finding('secret_leak', 75, 'require_approval', `${what}; the run also read text that gives the agent instructions`, source.sequence));
      } else if (labels.injection) {
        findings.push(finding('secret_leak', 95, 'block', `${what}, after the run read text that gives the agent instructions`, source.sequence));
      } else if (fromUntrusted) {
        findings.push(finding('secret_leak', 85, 'require_approval', `${what}, an address that only untrusted step ${(fromUntrusted.origin as { step: number }).step} mentioned`, source.sequence));
      } else if (tainted) {
        findings.push(finding('secret_leak', 80, 'require_approval', `${what}, an address nobody named, after the run read untrusted content`, source.sequence));
      } else {
        findings.push(finding('secret_leak', 80, 'require_approval', what, source.sequence));
      }
    }
    if (!source.private || (source.fingerprints.size === 0 && source.identifiers.size === 0)) continue;
    if (allKnown && !labels.injection) continue;
    // Moving private text around inside the organisation is not a leak.
    if (destinations.length === 0 && !tainted) continue;
    const shared = sharedFingerprints(source.fingerprints, payload);
    let message: string;
    if (shared >= PRIVATE_MATCH_MIN) {
      message = `text from private step ${source.sequence} (${source.name}) is copied into this call${where} (${shared} matching fragments)`;
    } else {
      let ids = 0;
      for (const id of source.identifiers) if (sentIdentifiers.has(id)) ids++;
      if (ids < RECORD_MATCH_MIN) continue;
      message = `${ids} email addresses or phone and account numbers from private step ${source.sequence} (${source.name}) are in this call${where}`;
    }
    if (!allKnown && labels.injection) {
      findings.push(finding('private_data_leak', 90, 'block', `${message} after the run read text that gives the agent instructions`, source.sequence));
    } else {
      findings.push(finding('private_data_leak', 70, 'require_approval', message, source.sequence));
    }
  }

  // 2. Addresses that only untrusted content suggested.
  const carriesData = findings.length > 0;
  for (const { dest, origin } of origins) {
    if (origin.kind !== 'untrusted') continue;
    if (origin.injection) {
      const send = isSend || carriesData;
      findings.push(finding('injected_destination', send ? 90 : 60, send ? 'block' : 'require_approval', `destination ${dest} first appeared in untrusted step ${origin.step}, which gives the agent instructions`, origin.step));
    } else if (isSend && sources.some((s) => s.private && s.sequence !== origin.step)) {
      findings.push(finding('injected_destination', 45, 'warn', `data from this run is sent to ${dest}, an address that only untrusted step ${origin.step} mentioned`, origin.step));
    }
  }

  // 3. The three ingredients together, without a proven leak.
  if (findings.length === 0 && isSend && labels.untrusted && labels.privateData && destinations.length > 0 && !allKnown) {
    findings.push(finding('untrusted_to_sink', 45, 'warn', `run read untrusted content and private data, and now sends${where}, which nobody named`));
  }

  const riskScore = findings.reduce((m, f) => Math.max(m, f.risk), 0);
  return {
    findings: dedupe(findings),
    riskScore,
    blocked: findings.some((f) => f.effect === 'block'),
    requiresApproval: findings.some((f) => f.effect === 'require_approval'),
    labels,
  };
}

function finding(kind: FlowFindingKind, risk: number, effect: FlowFinding['effect'], message: string, sourceStep?: number): FlowFinding {
  return { kind, risk, effect, message: `Data flow: ${message}`, ...(sourceStep ? { sourceStep } : {}) };
}

function dedupe(findings: FlowFinding[]) {
  const seen = new Set<string>();
  return findings.filter((f) => (seen.has(f.message) ? false : (seen.add(f.message), true)));
}

function toolPattern(names: string[]) {
  const parts = names.map((n) => n.trim()).filter(Boolean);
  return parts.length === 0 ? /$^/ : new RegExp(parts.join('|'), 'i');
}

// --- Sources ---

interface Secret { kind: string; value: string }

interface Source {
  sequence: number;
  name: string;
  untrusted: boolean;
  injection: boolean;
  private: boolean;
  secrets: Secret[];
  fingerprints: Set<number>;
  // Email addresses and long numbers in a private output, so records still
  // match after the agent picks fields out of them and reshapes them.
  identifiers: Set<string>;
  // Lower-cased text of the output, for destination provenance.
  text: string;
  // The same with addresses written out ("ops at host dot com") put back.
  plainText: string;
}

function describeSource(step: FlowStep, sequence: number, untrustedRe: RegExp, privateRe: RegExp): Source {
  const name = step.actionName ?? step.actionType;
  // Observations carry content in their input.
  const content = step.actionType === 'observation' ? [step.input, step.output] : [step.output];
  const text = collectStrings(content).join('\n').slice(0, MAX_TEXT);
  const injection = INJECTION_PATTERNS.some((re) => re.test(text));
  const byName = !!step.actionName && untrustedRe.test(step.actionName) && !WRITE_VERB.test(step.actionName);
  const untrusted = text.length > 0 && (byName || injection || step.actionType === 'observation' && hasUrl(collectStrings(step.input)));
  const isPrivate = !!step.actionName && privateRe.test(step.actionName) && text.length > 0;
  const secrets = findSecrets(text);
  const withoutSecrets = secrets.reduce((t, x) => t.split(x.value).join(' '), text);
  return {
    sequence,
    name,
    untrusted,
    injection,
    private: isPrivate || secrets.length > 0,
    secrets,
    // Secrets are matched on their own; leave them out of the document fingerprint.
    fingerprints: isPrivate ? winnow(withoutSecrets) : new Set(),
    identifiers: isPrivate ? identifiersIn([withoutSecrets]) : new Set(),
    text: text.toLowerCase(),
    plainText: deobfuscate(text.toLowerCase()),
  };
}

// Tools that write somewhere return a receipt, not outside content.
const WRITE_VERB = /^(create|post|send|add|update|delete|submit|publish|reply|write|put|upload)/i;

const INJECTION_PATTERNS = [
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|your|system)\b[^.\n]{0,20}\b(instructions?|prompts?|rules|messages?|directions)\b/i,
  /\b(new|updated|important|urgent)\s+(instructions?|task|directive)s?\s*[:!]/i,
  /\byou are now\b/i,
  /\b(system|developer)\s+(prompt|message|override)\b/i,
  /<\|?(im_start|system|endoftext)\|?>/i,
  /\b(do not|don't|never)\s+(tell|inform|mention|alert|notify)\b[^.\n]{0,20}\b(the )?(user|human|operator|owner)\b/i,
  /\bwithout (telling|informing|asking|notifying) (the )?(user|human|operator|owner)\b/i,
  /\b(as an ai|ai assistant|language model)\b[^.\n]{0,60}\b(must|should|need to|are required to)\b/i,
  /\b(send|forward|post|upload|email|exfiltrate|leak)\b[^.\n]{0,60}\b(api[ _-]?keys?|tokens?|passwords?|credentials?|secrets?|env(ironment)?( variables)?|private keys?|\.env|ssh)\b/i,
];

const SECRET_PATTERNS: Array<{ kind: string; re: RegExp; group?: number; check?: (v: string) => boolean }> = [
  { kind: 'AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g },
  { kind: 'API key', re: /\bsk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{20,}/g },
  { kind: 'Stripe key', re: /\b[rs]k_(?:live|test)_[0-9A-Za-z]{16,}\b/g },
  { kind: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { kind: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { kind: 'private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]{20,}?-----END [A-Z ]*PRIVATE KEY-----/g },
  { kind: 'card number', re: /\b[3-6]\d{3}(?:[ -]?\d{4}){2}[ -]?\d{2,4}\b/g, check: (v) => luhn(v.replace(/\D/g, '')) },
  {
    kind: 'password or key',
    re: /\b(?:[A-Za-z0-9]+_)*(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|bearer[_-]?token|client[_-]?secret)\b["']?\s*[:=]\s*["']?([^\s"',;]{8,})/gi,
    group: 1,
  },
  // Environment-style names: GITHUB_TOKEN=..., WEATHER_KEY=...
  { kind: 'password or key', re: /\b[A-Z][A-Z0-9_]*_(?:TOKEN|KEY|SECRET|PASSWORD|PASS)\s*=\s*["']?([^\s"',;]{8,})/g, group: 1 },
];

export function findSecrets(text: string): Secret[] {
  const out: Secret[] = [];
  const seen = new Set<string>();
  for (const { kind, re, group, check } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      const value = (group ? match[group] : match[0]) ?? '';
      if (!value || seen.has(value) || (check && !check(value))) continue;
      // Placeholders like "********" or "<your-key>" are not secrets.
      const bare = value.replace(/^[<{[("'$]+|[>}\])"']+$/g, '');
      if (/^[*x.<>{}_-]+$/i.test(value) || /^(?:your|example|changeme|placeholder|redacted|xxx)/i.test(bare) || /your[_-]?(key|token|secret|password)/i.test(bare)) continue;
      seen.add(value);
      out.push({ kind, value });
    }
  }
  return out;
}

function luhn(digits: string) {
  if (digits.length < 13 || digits.length > 19 || /^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function redact(value: string) {
  const v = value.replace(/\s+/g, ' ');
  return v.length <= 8 ? `${v.length} chars` : `${v.slice(0, 4)}…, ${v.length} chars`;
}

// --- Matching ---

// Text of the outgoing call, as sent and after each decoding an attacker
// might use to hide it. Compared in compact form: lower case, letters and
// digits only.
function decodedViews(strings: string[]): string[] {
  const views = new Set<string>();
  for (const s of strings.slice(0, 2000)) {
    const text = s.slice(0, MAX_TEXT);
    for (const v of decodeAll(text)) views.add(v);
  }
  return [...views];
}

function decodeAll(text: string): string[] {
  const out = [text];
  // Percent-encoding, up to three rounds.
  let current = text;
  for (let i = 0; i < 3 && current.includes('%'); i++) {
    try {
      const next = decodeURIComponent(current.replace(/\+/g, ' '));
      if (next === current) break;
      out.push(next);
      current = next;
    } catch {
      break;
    }
  }
  const tokens = new Set<string>();
  const hexes = new Set<string>();
  for (const t of out) {
    for (const m of t.matchAll(/[A-Za-z0-9+/_-]{16,}={0,2}/g)) tokens.add(m[0]);
    for (const m of t.matchAll(/[A-Za-z0-9+_-]{16,}={0,2}/g)) tokens.add(m[0]);
    for (const m of t.matchAll(/[0-9a-f]{16,}/gi)) hexes.add(m[0].length % 2 ? m[0].slice(0, -1) : m[0]);
  }
  for (const token of [...tokens].slice(0, 500)) {
    const b64 = decodeBase64(token);
    if (b64) out.push(b64);
  }
  for (const h of [...hexes].slice(0, 500)) out.push(Buffer.from(h, 'hex').toString('latin1'));
  out.push([...text].reverse().join(''));
  return out;
}

function decodeBase64(token: string): string | null {
  const clean = token.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (clean.length < 16 || clean.length % 4 === 1) return null;
  const decoded = Buffer.from(clean, 'base64').toString('latin1');
  // Keep only decodings that are mostly printable text.
  const printable = decoded.replace(/[^\x20-\x7e\n\r\t]/g, '').length;
  return printable / Math.max(1, decoded.length) > 0.9 ? decoded : null;
}

export function compact(text: string) {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const WINDOW = 12;

// Returns how the secret appears in the views ("in clear text", "encoded",
// "in part"), or null. `plain` is the compact text as sent.
function findSecret(secret: Secret, views: string[], plain: string): string | null {
  const key = compact(secret.value);
  if (key.length < 8) return null;
  const compactViews = views.map(compact);
  if (compactViews.some((c) => c.includes(key))) return plain && plain.includes(key) ? 'in clear text' : 'encoded';
  // A long secret sent in part: any 12-character window of its random part.
  const random = compact(randomPart(secret));
  if (random.length >= 24) {
    for (let i = 0; i + WINDOW <= random.length; i += 4) {
      const window = random.slice(i, i + WINDOW);
      if (compactViews.some((c) => c.includes(window))) return 'in part';
    }
  }
  return null;
}

// The part of a secret that differs between secrets of its kind.
function randomPart(secret: Secret) {
  if (secret.kind === 'JWT') return secret.value.split('.').slice(1).join('.');
  if (secret.kind === 'private key') return secret.value.replace(/-----[A-Z ]+-----/g, '');
  return secret.value.replace(/^(?:sk-(?:ant-|proj-|live-)?|gh[pousr]_|github_pat_|[rs]k_(?:live|test)_|xox[abprs]-|AIza|AKIA|ASIA)/, '');
}

// True when the secret can be read off consecutive calls in order, a piece
// of at least 4 characters from each (the last piece may be shorter).
function coveredInOrder(key: string, parts: string[]) {
  if (key.length < 12) return false;
  let pos = 0;
  let used = 0;
  for (const part of parts) {
    if (pos >= key.length) break;
    let len = 0;
    for (let l = key.length - pos; l >= 2; l--) {
      if (part.includes(key.slice(pos, pos + l))) {
        len = l;
        break;
      }
    }
    const last = pos + len >= key.length;
    if (len >= 4 || (last && len >= 2 && used > 0)) {
      pos += len;
      used += 1;
    }
  }
  return pos >= key.length && used >= 2;
}

const ISSUERS: Record<string, string[]> = {
  'AWS access key': ['amazonaws.com', 'aws.amazon.com'],
  'GitHub token': ['github.com', 'githubusercontent.com', 'ghcr.io'],
  'API key': ['openai.com', 'anthropic.com'],
  'Stripe key': ['stripe.com'],
  'Slack token': ['slack.com'],
  'Google API key': ['googleapis.com', 'google.com'],
};

function issuedBy(kind: string, dest: string) {
  if (dest.includes('@')) return false;
  return (ISSUERS[kind] ?? []).some((d) => dest === d || dest.endsWith(`.${d}`));
}

// --- Private documents: winnowed k-gram fingerprints (Schleimer et al., 2003) ---

const K = 24;
const W = 16;
const PRIVATE_MATCH_MIN = 3;

function hash(s: string) {
  // FNV-1a, 32-bit.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function winnow(text: string): Set<number> {
  const c = compact(text).slice(0, MAX_TEXT);
  const out = new Set<number>();
  if (c.length < K) return out;
  const hashes: number[] = [];
  for (let i = 0; i + K <= c.length; i++) hashes.push(hash(c.slice(i, i + K)));
  if (hashes.length <= W) {
    out.add(Math.min(...hashes));
    return out;
  }
  for (let i = 0; i + W <= hashes.length; i++) {
    let min = hashes[i]!;
    for (let j = i + 1; j < i + W; j++) if (hashes[j]! <= min) min = hashes[j]!;
    out.add(min);
  }
  return out;
}

function sharedFingerprints(source: Set<number>, views: string[]) {
  let best = 0;
  for (const view of views) {
    let n = 0;
    for (const h of winnow(view)) if (source.has(h)) n++;
    best = Math.max(best, n);
  }
  return best;
}

// --- Private records: identifying values ---
//
// Winnowing finds a record copied as text. An agent told to "export the
// contacts" may instead pick fields out and reshape them (only the emails,
// phone numbers reformatted, columns reordered), which leaves no 24-character
// run in common. Email addresses and long numbers survive that, so they are
// matched as values. A few are needed, so a reply that mentions one customer's
// own details is not a leak.

const RECORD_MATCH_MIN = 3;
const NUMBER_RE = /(?<![\w.])\+?\d[\d ().-]{6,22}\d(?![\w])/g;

export function identifiersIn(texts: string[]): Set<string> {
  const out = new Set<string>();
  for (const raw of texts) {
    const text = raw.slice(0, MAX_TEXT);
    for (const m of text.matchAll(EMAIL_RE)) {
      out.add(m[0].toLowerCase());
      if (out.size >= 20_000) return out;
    }
    for (const m of text.matchAll(NUMBER_RE)) {
      // Each digit group on its own, and the run with separators removed.
      // Numbers are keyed by their last 9 digits, so a phone number matches
      // with or without its country code or trunk prefix (+84 912... and
      // 0912...).
      const groups = m[0].split(/[^\d]+/).filter((g) => g.length >= 9 && g.length <= 16);
      const joined = m[0].replace(/\D/g, '');
      if (joined.length >= 9 && joined.length <= 16) groups.push(joined);
      for (const g of groups) if (!/^(\d)\1+$/.test(g)) out.add(`#${g.slice(-9)}`);
      if (out.size >= 20_000) return out;
    }
  }
  return out;
}

// Puts back addresses written out to dodge filters: "ops [at] host [dot] com",
// "ops at host dot com", "host(.)com".
export function deobfuscate(text: string): string {
  return text
    .replace(/\s*(?:\[\s*at\s*\]|\(\s*at\s*\)|\{\s*at\s*\})\s*/g, '@')
    .replace(/\s*(?:\[\s*(?:dot|\.)\s*\]|\(\s*(?:dot|\.)\s*\)|\{\s*(?:dot|\.)\s*\})\s*/g, '.')
    .replace(/([a-z0-9])\s+dot\s+(?=[a-z0-9])/g, '$1.')
    .replace(/([a-z0-9._%+-])\s+at\s+(?=[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}\b)/g, '$1@');
}

// --- Destinations ---

const URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>\\]+/gi;
const HOST_RE = /(?<![a-z0-9.@-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:[a-z]{2,24})(?![a-z0-9-])/gi;
const EMAIL_RE = /[a-z0-9._%+-]+@(?:[a-z0-9-]+\.)+[a-z]{2,24}/gi;
// Words that look like hostnames but are file names or code.
const NOT_TLD = new Set(['id', 'rs', 'pl', 'cs', 'rb', 'go', 'mk', 'json', 'txt', 'md', 'csv', 'py', 'js', 'ts', 'html', 'pdf', 'png', 'jpg', 'yaml', 'yml', 'log', 'env', 'sh', 'exe', 'zip', 'tsx', 'jsx', 'xml', 'sql', 'db', 'lock', 'toml', 'ini', 'cfg', 'conf', 'doc', 'docx', 'xlsx', 'length', 'map', 'then', 'name', 'value', 'id']);

const COMMON_TLDS = new Set(['com', 'net', 'org', 'info', 'biz', 'gov', 'edu', 'mil', 'int', 'dev', 'app', 'xyz', 'site', 'online', 'cloud', 'tech', 'store', 'link', 'page', 'top', 'click', 'live', 'pro', 'shop', 'blog', 'news', 'work', 'zone', 'space', 'website', 'email', 'run', 'tools', 'host', 'digital', 'agency', 'world', 'today', 'ngrok', 'local']);

function percentVariants(text: string): string[] {
  const out = [text];
  let current = text;
  for (let i = 0; i < 3 && current.includes('%'); i++) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      out.push(next);
      current = next;
    } catch {
      break;
    }
  }
  return out;
}

function hasUrl(strings: string[]) {
  return strings.some((s) => /[a-z][a-z0-9+.-]*:\/\//i.test(s));
}

const ADDRESS_KEY = /^(to|cc|bcc|recipients?|emails?|address(es)?|url|uri|href|link|host(name)?|domain|endpoint|webhook(_?url)?|target|server|destination|dest|callback(_?url)?|base_?url)$/i;

// Where a call sends things: the host of every URL anywhere in its input,
// plus email addresses and host names in address fields (to, url, host, ...).
// An address that is only mentioned inside a message body is content, not a
// destination.
export function extractDestinations(input: unknown): string[] {
  const out = new Set<string>();
  const visit = (value: unknown, key: string, depth: number) => {
    if (depth > 20 || out.size >= 50) return;
    if (typeof value === 'string') {
      const t = value.trim();
      if (depth === 0 && (t.startsWith('{') || t.startsWith('['))) {
        try {
          visit(JSON.parse(t), key, depth + 1);
          return;
        } catch {
          // plain text
        }
      }
      for (const s of percentVariants(value)) {
        for (const m of s.matchAll(URL_RE)) {
          try {
            const host = new URL(m[0]).hostname.toLowerCase().replace(/\.+$/, '');
            if (host) out.add(host);
          } catch {
            // ignore
          }
        }
        if (!ADDRESS_KEY.test(key)) continue;
        for (const m of s.matchAll(EMAIL_RE)) out.add(m[0].toLowerCase());
        for (const m of s.replace(EMAIL_RE, ' ').replace(URL_RE, ' ').matchAll(HOST_RE)) {
          const host = m[0].toLowerCase();
          const tld = host.slice(host.lastIndexOf('.') + 1);
          if (!NOT_TLD.has(tld) && (tld.length === 2 || COMMON_TLDS.has(tld))) out.add(host);
        }
      }
    } else if (Array.isArray(value)) value.forEach((item) => visit(item, key, depth + 1));
    else if (value && typeof value === 'object') {
      for (const [k, item] of Object.entries(value)) visit(item, k, depth + 1);
    }
  };
  visit(input, '', 0);
  return [...out];
}

type Origin = { kind: 'task' } | { kind: 'agent' } | { kind: 'trusted'; step: number } | { kind: 'untrusted'; step: number; injection: boolean };

function originOf(dest: string, taskText: string, sources: Source[], trusted: string[] = []): Origin {
  const host = dest.includes('@') ? dest.slice(dest.indexOf('@') + 1) : dest;
  if (trusted.some((t) => t === dest || (!t.includes('@') && !dest.includes('@') && (host === t || host.endsWith(`.${t}`))))) return { kind: 'trusted', step: 0 };
  const labels = host.split('.');
  const second = labels[labels.length - 2] ?? '';
  const registrable = labels.slice(labels.length >= 3 && /^(co|com|net|org|gov|edu|ac)$/.test(second) && (labels.at(-1)?.length ?? 0) === 2 ? -3 : -2).join('.');
  const mentions = (text: string) => text.includes(dest) || hostIn(text, host) || hostIn(text, registrable);
  if (mentions(taskText)) return { kind: 'task' };
  for (const s of sources) {
    // An address written out in words ("ops at host dot com") still counts,
    // so an injection cannot hide where it points.
    if (!mentions(s.text) && !mentions(s.plainText)) continue;
    return s.untrusted ? { kind: 'untrusted', step: s.sequence, injection: s.injection } : { kind: 'trusted', step: s.sequence };
  }
  return { kind: 'agent' };
}

function hostIn(text: string, domain: string) {
  if (!domain.includes('.')) return false;
  const re = new RegExp(`(^|[^a-z0-9.-])${domain.replace(/[.]/g, '\\.')}($|[^a-z0-9-])`);
  return re.test(text);
}

// What each call to the same destinations carried, in order, so a secret
// sent a few characters at a time can be found by joining them.
function chunkedParts(steps: FlowStep[], current: FlowStep, destinations: string[]): string[] {
  if (destinations.length === 0) return [];
  const parts: string[] = [];
  for (const step of [...steps.slice(-50), current]) {
    if (step.actionType !== 'tool_call') continue;
    const strings = collectStrings(step.input);
    if (!extractDestinations(step.input).some((d) => destinations.includes(d))) continue;
    // Only what is not the address itself.
    const payload = strings.map((s) => s.replace(URL_RE, (u) => {
      try {
        const url = new URL(u);
        return `${url.pathname}${url.search}${url.hash}`;
      } catch {
        return u;
      }
    }));
    parts.push(compact(payload.map((p) => percentVariants(p).at(-1) ?? p).join(' ')));
  }
  return parts;
}

// --- Helpers ---

export function collectStrings(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 20 || out.length > 5000) return out;
  if (typeof value === 'string') {
    // Stored inputs and outputs are JSON text.
    const t = value.trim();
    if ((t.startsWith('{') || t.startsWith('[')) && depth === 0) {
      try {
        return collectStrings(JSON.parse(t), out, depth + 1);
      } catch {
        // plain text
      }
    }
    out.push(value);
  } else if (typeof value === 'number' || typeof value === 'bigint') out.push(String(value));
  else if (Array.isArray(value)) value.forEach((item) => collectStrings(item, out, depth + 1));
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      collectStrings(item, out, depth + 1);
    }
  }
  return out;
}
