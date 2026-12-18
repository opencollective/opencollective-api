/** Markdown summary of a classification, for the job summary and the console. */

import type { Classification, RiskConfig, Tier } from './classify.ts';
import { tierRank } from './classify.ts';

/** A code span that is safe in a table cell, whatever the file name contains. */
const tableCode = (text: string): string => {
  // GitHub reads `\|` in a table cell as a pipe, even inside a code span, and drops that
  // backslash only. Backslashes of the name stay as they are: escaping them would double them.
  const escaped = text.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|');
  // The delimiter must be longer than any run of backticks inside the span
  const longestRun = Math.max(0, ...(escaped.match(/`+/g) || []).map(run => run.length));
  const fence = '`'.repeat(longestRun + 1);
  return longestRun ? `${fence} ${escaped} ${fence}` : `${fence}${escaped}${fence}`;
};

export const formatReport = (result: Classification, riskConfig: RiskConfig): string => {
  const rulesById = new Map(riskConfig.rules.map(rule => [rule.id, rule]));
  const filesByRule = new Map<string, string[]>();
  for (const file of result.files) {
    for (const ruleId of file.ruleIds.length ? file.ruleIds : ['(default)']) {
      filesByRule.set(ruleId, [...(filesByRule.get(ruleId) || []), file.filename]);
    }
  }

  const ruleTier = (ruleId: string): Tier => rulesById.get(ruleId)?.tier || riskConfig.defaultTier;
  const ruleIds = [...filesByRule.keys()].sort((a, b) => tierRank(ruleTier(b)) - tierRank(ruleTier(a)));
  const listFiles = (files: string[]) => {
    const listed = files.slice(0, 10).map(tableCode).join(', ');
    return files.length > 10 ? `${listed} and ${files.length - 10} more` : listed;
  };

  const lines = [`## Risk tier: ${result.tier}`, ''];
  if (result.signals.length) {
    lines.push('| Signal | Tier | Reason |', '| --- | --- | --- |');
    for (const signal of result.signals) {
      lines.push(`| \`${signal.id}\` | ${signal.tier} | ${signal.reason} |`);
    }
    lines.push('');
  }

  lines.push('| Rule | Tier | Reason | Files |', '| --- | --- | --- | --- |');
  for (const ruleId of ruleIds) {
    const rule = rulesById.get(ruleId);
    const reason = rule?.reason || 'No rule matched';
    lines.push(`| \`${ruleId}\` | ${ruleTier(ruleId)} | ${reason} | ${listFiles(filesByRule.get(ruleId))} |`);
  }

  return `${lines.join('\n')}\n`;
};
