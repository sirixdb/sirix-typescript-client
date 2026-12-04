import {execFileSync} from 'node:child_process';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';

const config = JSON.parse(readFileSync('stryker.config.json', 'utf8'));

switch (process.argv[2]) {
  case 'plan': {
    const files = execFileSync('git', [
      'diff', '--name-only', '-z', '--diff-filter=AMR',
      process.env.BASE_SHA, process.env.HEAD_SHA, '--', 'src/',
    ], {encoding: 'utf8'}).split('\0')
      .filter(file => file.endsWith('.ts') && !file.endsWith('.d.ts'));
    console.log(`files=${JSON.stringify(files)}`);
    console.log(`matrix=${JSON.stringify({include: files.map((file, shard) => ({file, shard}))})}`);
    break;
  }
  case 'shard-config': {
    // The final job enforces the configured threshold over ALL selected mutants.
    // A small file's individual score must not decide the combined verdict.
    config.mutate = [process.env.MUTATE_FILE];
    config.concurrency = 4;
    config.thresholds.break = null;
    console.log(JSON.stringify(config));
    break;
  }
  case 'aggregate': {
    const files = JSON.parse(process.env.MUTATION_FILES);
    if (process.env.PLAN_RESULT !== 'success' ||
        process.env.SHARDS_RESULT !== (files.length ? 'success' : 'skipped')) {
      throw new Error('Mutation planning and every selected shard must succeed');
    }
    const reports = {};
    for (const [shard, file] of files.entries()) {
      const report = JSON.parse(readFileSync(`reports/shards/mutation-shard-${shard}/mutation.json`, 'utf8'));
      // Stryker emits an empty files object when a source file has no mutants
      // (for example interfaces). The successful shard and its report are still required.
      if (Object.keys(report.files).some(name => name !== file)) {
        throw new Error(`Unexpected source file in mutation shard ${shard}`);
      }
      reports[shard] = report;
    }
    const {aggregateResultsByModule, calculateMutationTestMetrics} = await import('mutation-testing-metrics');
    const report = aggregateResultsByModule(reports);
    report.thresholds = config.thresholds;
    const metrics = calculateMutationTestMetrics(report).systemUnderTestMetrics.metrics;
    const count = Object.values(report.files).reduce((total, file) => total + file.mutants.length, 0);
    if (metrics.pending || metrics.totalMutants !== count) {
      throw new Error('Mutation results contain unfinished or unknown mutant states');
    }
    mkdirSync('reports/mutation', {recursive: true});
    writeFileSync('reports/mutation/mutation.json', JSON.stringify(report));
    writeFileSync('reports/mutation/summary.json', JSON.stringify(metrics, null, 2));
    console.log(`Combined mutation score: ${metrics.mutationScore} (required: ${config.thresholds.break}); ${count} mutants`);
    if (metrics.mutationScore < config.thresholds.break) {
      process.exitCode = 1;
    }
    break;
  }
  default:
    throw new Error('Expected plan, shard-config, or aggregate');
}
