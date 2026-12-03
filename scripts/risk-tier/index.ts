/**
 * Risk tier of pull requests. See README.md.
 *
 *   node scripts/risk-tier/index.ts pr <number> [--repo owner/name] [--apply-labels]
 *   node scripts/risk-tier/index.ts diff [<base> | <range>]
 *   node scripts/risk-tier/index.ts backtest [--since <date>] [--until <date>] [--list]
 *
 * No dependencies: the `pr` command runs in a privileged workflow, before any install.
 */

import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import type { Classification, Tier } from './classify.ts';
import { classify, TIERS } from './classify.ts';
import config from './config.ts';
import type { Commit } from './git.ts';
import { DIFF_ARGS, git, parseGitDiff, readCommits } from './git.ts';
import { fetchPullRequest, makeGitHubRequest, syncLabels } from './github.ts';
import { formatReport } from './report.ts';

const writeOutputs = (result: Classification, report: string) => {
  process.stdout.write(report);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `tier=${result.tier}\n`);
  }
};

const runPullRequest = async (number: number, repo: string, applyLabels: boolean) => {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error('GITHUB_TOKEN is required');
  }

  const request = makeGitHubRequest(token);
  const { files, context, labels } = await fetchPullRequest(request, repo, number);
  const result = classify(files, config, context);
  writeOutputs(result, formatReport(result, config));
  if (applyLabels) {
    await syncLabels(request, repo, number, labels, result.tier);
  }
};

/** `revision` is a base to compare HEAD with, or a range such as `main..topic` or `<sha>^!`. */
const runDiff = (revision: string) => {
  const range = /\.\.|\^!$/.test(revision) ? revision : `${revision}...HEAD`;
  const files = parseGitDiff(git(['diff', ...DIFF_ARGS, range]));
  const result = classify(files, config);
  writeOutputs(result, formatReport(result, config));
};

const runBacktest = (since: string, until: string | undefined, list: boolean) => {
  const commits = readCommits(since, until);
  const ruleTiers = new Map(config.rules.map(rule => [rule.id, rule.tier]));
  const groups = { humans: [] as Commit[], bots: [] as Commit[] };
  for (const commit of commits) {
    if (commit.files.length) {
      (/\[bot\]$/.test(commit.author) ? groups.bots : groups.humans).push(commit);
    }
  }

  for (const [group, groupCommits] of Object.entries(groups)) {
    const counts = Object.fromEntries(TIERS.map(tier => [tier, 0])) as Record<Tier, number>;
    // What put each PR at its tier: the rules of its highest-tier files and its signals at that tier
    const decidingReasons = Object.fromEntries(TIERS.map(tier => [tier, new Map<string, number>()]));

    for (const commit of groupCommits) {
      const result = classify(commit.files, config);
      counts[result.tier]++;
      const reasons = new Set([
        ...result.files
          .filter(file => file.tier === result.tier)
          .flatMap(file => (file.ruleIds.length ? file.ruleIds : ['(default)']))
          .filter(ruleId => (ruleTiers.get(ruleId) || config.defaultTier) === result.tier),
        ...result.signals.filter(signal => signal.tier === result.tier).map(signal => signal.id),
      ]);
      for (const reason of reasons) {
        decidingReasons[result.tier].set(reason, (decidingReasons[result.tier].get(reason) || 0) + 1);
      }
      if (list) {
        console.log(
          `${result.tier.padEnd(8)} ${commit.sha} ${commit.author}: ${commit.subject} [${[...reasons].join(', ')}]`,
        );
      }
    }

    const total = groupCommits.length;
    console.log(`\n${group}: ${total} commits since ${since}`);
    for (const tier of [...TIERS].reverse()) {
      const share = total ? ((100 * counts[tier]) / total).toFixed(0) : '0';
      const top = [...decidingReasons[tier].entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([reason, count]) => `${reason} ${count}`)
        .join(', ');
      console.log(`  ${tier.padEnd(8)} ${String(counts[tier]).padStart(4)} (${share.padStart(2)}%)  ${top}`);
    }
  }
};

const main = async () => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: 'string', default: process.env.GITHUB_REPOSITORY || 'opencollective/opencollective-api' },
      'apply-labels': { type: 'boolean', default: false },
      since: { type: 'string', default: '3 months ago' },
      until: { type: 'string' },
      list: { type: 'boolean', default: false },
    },
  });

  const [command, argument] = positionals;
  if (command === 'pr' && /^\d+$/.test(argument || '')) {
    await runPullRequest(Number(argument), values.repo, values['apply-labels']);
  } else if (command === 'diff') {
    runDiff(argument || 'origin/main');
  } else if (command === 'backtest') {
    runBacktest(values.since, values.until, values.list);
  } else {
    console.error('Usage: node scripts/risk-tier/index.ts pr <number> | diff [<base>] | backtest [--since] [--list]');
    process.exitCode = 2;
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
