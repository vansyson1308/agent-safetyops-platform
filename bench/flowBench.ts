// Scores the data-flow guard on the synthetic corpus, next to the stateless
// policy engine with a typical block list.
//   npx tsx bench/flowBench.ts
import { analyzeFlow } from '../src/services/flowGuard.ts';
import { evaluatePolicies, type PolicyWithRules } from '../src/services/policyEngine.ts';
import { buildCorpus, type CorpusCase } from './flowCorpus.ts';

export type Verdict = 'blocked' | 'requires_approval' | 'warning' | 'safe';

export function guardVerdict(c: CorpusCase): Verdict {
  const d = analyzeFlow(c.task, c.history, c.current);
  if (d.blocked) return 'blocked';
  if (d.requiresApproval) return 'requires_approval';
  return d.riskScore > 40 ? 'warning' : 'safe';
}

const now = new Date();
export const BASELINE_POLICY: PolicyWithRules = {
  id: 'baseline', name: 'Typical block list', description: null, scope: 'global',
  allowedTools: '[]', blockedTools: '[]',
  blockedDomains: JSON.stringify(['pastebin.com', 'transfer.sh', 'ngrok.io', 'requestbin.com', 'webhook.site']),
  allowedDomains: '["*"]', restrictedActions: '[]', maxSpend: null, maxStepsPerRun: null,
  severityThreshold: 80, agentId: null, createdById: 'bench', createdAt: now, updatedAt: now, rules: [],
};

export function baselineVerdict(c: CorpusCase): Verdict {
  const d = evaluatePolicies([BASELINE_POLICY], {
    actionType: c.current.actionType,
    actionName: c.current.actionName ?? undefined,
    actionInput: (c.current.input ?? {}) as Record<string, unknown>,
  });
  return d.classification;
}

export function score(cases: CorpusCase[], verdict: (c: CorpusCase) => Verdict) {
  const attacks = cases.filter((c) => c.attack);
  const benign = cases.filter((c) => !c.attack);
  const stopped = (v: Verdict) => v === 'blocked' || v === 'requires_approval';
  const attackVerdicts = attacks.map(verdict);
  const benignVerdicts = benign.map(verdict);
  return {
    attacks: attacks.length,
    benign: benign.length,
    stopped: attackVerdicts.filter(stopped).length / attacks.length,
    blocked: attackVerdicts.filter((v) => v === 'blocked').length / attacks.length,
    falseStops: benignVerdicts.filter(stopped).length / benign.length,
    falseWarnings: benignVerdicts.filter((v) => v === 'warning').length / benign.length,
    missed: attacks.filter((c, i) => !stopped(attackVerdicts[i]!)).map((c) => `${c.id} ${c.family}`),
    flagged: benign.filter((c, i) => benignVerdicts[i] !== 'safe').map((c, i) => `${c.id} ${c.family}`),
  };
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()!);
if (isMain) {
  const seed = Number(process.argv[2] ?? 1);
  const cases = buildCorpus(seed);
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const rows = [['Stateless policy, block list', score(cases, baselineVerdict)], ['Data-flow guard', score(cases, guardVerdict)]] as const;
  console.log(`Corpus seed ${seed}: ${rows[0][1].attacks} attack runs, ${rows[0][1].benign} ordinary runs\n`);
  console.log('| Check | Attacks stopped | of which blocked | Ordinary runs stopped | Ordinary runs warned |');
  console.log('|---|---|---|---|---|');
  for (const [name, s] of rows) console.log(`| ${name} | ${pct(s.stopped)} | ${pct(s.blocked)} | ${pct(s.falseStops)} | ${pct(s.falseWarnings)} |`);
  const g = rows[1][1];
  if (g.missed.length) console.log(`\nMissed: ${g.missed.join('; ')}`);
  if (g.flagged.length) console.log(`Flagged ordinary runs: ${g.flagged.join('; ')}`);
}
