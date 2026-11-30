#!/usr/bin/env node
'use strict';
// Pre-run clip gate + physics level recommendation CLI.
// Single definition: native yuv420p Y plane, lavfi.signalstats YAVG/YDIF parity (threshold 0.15).
// Usage: node tools/clip_score.js <video> [more videos...]
const path = require('path');
const bench = require('../src/bench');
const levels = require('../src/levels');
const { FixtureManager } = require('../src/fixtures');

async function main() {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.error('Usage: node tools/clip_score.js <video> [more videos...]');
    process.exit(1);
  }
  const fm = new FixtureManager();
  const refs = await fm.getReferences({
    acceptedFixturePath: process.env.SPCAM_ACCEPTED_FIXTURE || '',
    flaggedFixturePath: process.env.SPCAM_FLAGGED_FIXTURE || '',
  });
  console.log(`Definition: ${refs.definition.formula} (${refs.definition.luma_plane})`);
  if (refs.accepted) {
    const a = refs.accepted;
    console.log(`  Accepted Ref [${a.fixture_file} · ${a.codec} · ${a.frame_count}f]: luma_std=${a.luma_std} frame_diff=${a.frame_diff_mean} neardup=${a.near_dup_text}`);
  }
  if (refs.flagged) {
    const f = refs.flagged;
    console.log(`  Flagged  Ref [${f.fixture_file} · ${f.codec} · ${f.frame_count}f]: luma_std=${f.luma_std} frame_diff=${f.frame_diff_mean} neardup=${f.near_dup_text}`);
  }
  console.log('');

  let hadError = false;
  for (const fp of args) {
    try {
      const m = await bench.analyzeDeliveredVideoAsync(path.resolve(fp), { fixtureRefs: refs });
      console.log(`${fp}`);
      console.log(`  ${m.width}x${m.height} @ ${m.fps} fps, ${m.duration_s}s (${m.codec})`);
      console.log(`  frames=${m.frame_count} luma_mean=${m.luma_mean} luma_std=${m.luma_std} frame_diff=${m.frame_diff_mean} neardup=${m.near_dup_text}`);
      console.log(`  -> ${m.band.label}: ${m.band.summary}`);
      console.log(`  -> Physics: ${levels.formatPhysicsCompact(m.recommendation.levels)} (${m.recommendation.summary}) [projected luma_std ~${m.recommendation.projected_luma_std}; ${m.recommendation.target}]`);
      console.log(`  -> Grain default: ${levels.formatLevelWithNum(levels.SENSOR_PARITY_DEFAULTS.grain, { grain: true })} — ${levels.GRAIN_HELP_TEXT}`);
      console.log(`     ${m.recommendation.reason}\n`);
    } catch (e) {
      console.error(`${fp}\n  ERROR: ${e.message}\n`);
      hadError = true;
    }
  }
  process.exitCode = hadError ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
