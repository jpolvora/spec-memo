#!/usr/bin/env node
'use strict';

// Pure read-only CLI helper for sdw-yolo confirmation prompt rendering.
// Uses no filesystem writes and zero external dependencies.

const MAX_SUMMARY_LENGTH = 140;

const SKIPPED_STEPS = [
  { id: 'sdw-spec', detail: 'specification authoring and validation' },
  { id: 'sdw-run', detail: '8-step orchestrator pipeline, DAG decomposition, and conformance scoring' },
  { id: 'sdw-code-review', detail: 'automated working-tree review loop' },
  { id: 'sdw-ship-pr', detail: 'pre-PR gates, publishing, and PR convergence' }
];

function stripInvocationPrefix(prompt) {
  return String(prompt || '').replace(/^\s*(?:[/@]|@(?:skills\/|\.agents\/skills\/))?sdw-yolo(?:\/SKILL\.md|\/)?(?:[:;,.!?]*(?:\s+|$))/i, '').trim();
}

function summarizePrompt(rawPrompt) {
  const collapsed = stripInvocationPrefix(rawPrompt).replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const chars = Array.from(collapsed);
  if (chars.length <= MAX_SUMMARY_LENGTH) return collapsed;
  return `${chars.slice(0, MAX_SUMMARY_LENGTH - 3).join('').trimEnd()}...`;
}

function buildPlan({ prompt, steps = [], recommendations = [] }) {
  const requestSummary = summarizePrompt(prompt);
  if (!requestSummary) {
    throw new Error('plan requires a non-empty prompt after stripping any leading sdw-yolo invocation prefix.');
  }
  const normalizedSteps = steps.map((s) => String(s).replace(/\s+/g, ' ').trim()).filter(Boolean);
  const normalizedRecommendations = recommendations.map((r) => String(r).replace(/\s+/g, ' ').trim()).filter(Boolean);
  return {
    skill: 'sdw-yolo',
    requestSummary,
    steps: normalizedSteps.length > 0 ? normalizedSteps : ['Execute the confirmed request directly.'],
    recommendations: normalizedRecommendations,
    skippedSteps: SKIPPED_STEPS.map((entry) => entry.id),
    responsibilityNotice: 'By confirming, you assume responsibility for testing, review, commits, security checks, and shipping. Unowned working-tree edits remain protected and secrets must not be exposed.',
    confirmationQuestion: 'Confirm: Do you want to proceed and execute this plan? (yes/no)'
  };
}

function renderPlanMarkdown(plan) {
  const lines = [
    `Request: ${plan.requestSummary}`,
    '',
    'Plan steps:',
    ...plan.steps.map((step) => `- ${step}`)
  ];

  if (plan.recommendations.length > 0) {
    lines.push(
      '',
      'Recommendations (optional, not enforced):',
      ...plan.recommendations.map((rec) => `- ${rec}`)
    );
  }

  lines.push(
    '',
    'Skipped SDW workflow:',
    ...SKIPPED_STEPS.map((entry) => `- ${entry.id}: ${entry.detail}`),
    '',
    `Responsibility notice: ${plan.responsibilityNotice}`,
    '',
    plan.confirmationQuestion
  );

  return `${lines.join('\n')}\n`;
}

function printUsage() {
  console.log([
    'Usage:',
    '  node skills/sdw-yolo/scripts/sdw_yolo.cjs plan "<prompt>" [--step "<text>"]... [--recommend "<text>"]... [--json]',
    '',
    'Options:',
    '  --step <text>        Add a bulleted execution plan step (repeatable)',
    '  --recommend <text>   Add an optional non-enforced recommendation (repeatable)',
    '  --json               Emit plan output as JSON',
    '  --help, -h           Show this help message'
  ].join('\n'));
}

function parsePlanArgs(argv) {
  const steps = [];
  const recommendations = [];
  const positionals = [];
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--step' || arg === '--recommend') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--') || !String(next).trim()) {
        throw new Error(`flag ${arg} requires a non-empty value.`);
      }
      if (arg === '--step') steps.push(next);
      else recommendations.push(next);
      i += 1;
    } else if (arg.startsWith('--step=')) {
      const val = arg.slice('--step='.length);
      if (!val.trim()) throw new Error('flag --step requires a non-empty value.');
      steps.push(val);
    } else if (arg.startsWith('--recommend=')) {
      const val = arg.slice('--recommend='.length);
      if (!val.trim()) throw new Error('flag --recommend requires a non-empty value.');
      recommendations.push(val);
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown flag "${arg}". Supported flags: --step, --recommend, --json.`);
    } else {
      positionals.push(arg);
    }
  }

  return {
    prompt: positionals.join(' '),
    steps,
    recommendations,
    json
  };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    if (argv.length === 0) {
      console.error('Error: missing subcommand. Expected: plan "<prompt>".');
      process.exit(1);
    }
    printUsage();
    process.exit(0);
  }

  const subcommand = argv[0];
  if (subcommand !== 'plan') {
    console.error(`Error: unknown subcommand "${subcommand}". Expected: plan "<prompt>".`);
    process.exit(1);
  }

  try {
    const parsed = parsePlanArgs(argv.slice(1));
    const plan = buildPlan(parsed);
    const markdown = renderPlanMarkdown(plan);
    if (parsed.json) {
      const payload = {
        skill: plan.skill,
        requestSummary: plan.requestSummary,
        steps: plan.steps,
        recommendations: plan.recommendations,
        skippedSteps: plan.skippedSteps,
        confirmationPrompt: markdown,
        confirmed: false,
        writesPerformed: false
      };
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(markdown);
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  SKIPPED_STEPS,
  stripInvocationPrefix,
  summarizePrompt,
  buildPlan,
  renderPlanMarkdown
};
