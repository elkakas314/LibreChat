import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  cgroupHasFrozenState,
  cgroupHasPopulatedState,
  confirmCgroupTransition,
  formatResourcePct,
  compileExclusiveMemoryHighBytes,
  compileExclusiveMemoryMaxBytes,
  compileExclusiveParallelism,
  compileExclusivePauseReason,
  compileExclusiveCgroupPauseReason,
  compileExclusiveSampleAllowsResume,
  compileExclusiveSampleIsAdmissible,
  cpuListForBudget,
  parsePageCluster,
  parseSwapDevices,
  parseSwappiness,
  swapPagesPerSecond,
  resourceRunWindowMs,
  resourceCpuBudgetRatio,
  resourceSampleAllowsResume,
  resourceSampleIsAdmissible,
  resourceSampleRequiresPause,
  validateInheritedResourceScope,
  taskEndedBeforeControlFailure,
  RESOURCE_LIMITS,
} from '../nostromo-resource-runner.mjs';
import {
  THERMAL_POLICY,
  thermalResourceState,
  readLocalThermalSample,
  resourceDecision,
  readLocalResourceAdmission,
} from '../nostromo-maintenance-policy.mjs';

test('one hardware-calibrated thermal policy admits at 80, derates at 85 and pauses before hardware slowdown', () => {
  assert.equal(THERMAL_POLICY.admissionC, 80);
  assert.equal(THERMAL_POLICY.derateC, 85);
  assert.equal(THERMAL_POLICY.pauseC, 90);
  assert.equal(THERMAL_POLICY.resumeC, 78);
  assert.equal(THERMAL_POLICY.cpuTjmaxC, 100);
  assert.equal(THERMAL_POLICY.gpuSlowdownC, 94);
  assert.equal(THERMAL_POLICY.gpuShutdownC, 99);
  assert.equal(thermalResourceState(80), 'READY');
  assert.equal(thermalResourceState(80.1), 'DEFERRED');
  assert.equal(thermalResourceState(84.9), 'DEFERRED');
  assert.equal(thermalResourceState(85), 'DERATE');
  assert.equal(thermalResourceState(87.9), 'DERATE');
  assert.equal(thermalResourceState(88), 'DERATE');
  assert.equal(thermalResourceState(89.9), 'DERATE');
  assert.equal(thermalResourceState(90), 'PAUSE');
  assert.equal(thermalResourceState(null), 'UNKNOWN');
});

test('thermal sampling uses hottest core/package plus NVIDIA and fails closed for a missing required sensor', () => {
  const files = new Map([
    ['/sys/class/hwmon/hwmon2/name', 'coretemp'],
    ['/sys/class/hwmon/hwmon2/temp1_input', '69000'],
    ['/sys/class/hwmon/hwmon2/temp2_input', '68000'],
    ['/sys/class/hwmon/hwmon2/temp3_input', '70000'],
  ]);
  const sample = readLocalThermalSample({
    read: (file) => { if (!files.has(file)) throw Error('missing'); return files.get(file); },
    readdir: (directory) => directory === '/sys/class/hwmon' ? ['hwmon2'] : ['temp1_input', 'temp2_input', 'temp3_input'],
    run: () => ({ status: 0, stdout: '66\n' }),
    requireGpu: true,
  });
  assert.deepEqual(sample, { valid: true, cpuC: 70, gpuC: 66, maxC: 70, gpuKnown: true, source: 'CORETEMP_AND_NVIDIA' });
  const gpuUnknown = readLocalThermalSample({
    read: (file) => { if (!files.has(file)) throw Error('missing'); return files.get(file); },
    readdir: (directory) => directory === '/sys/class/hwmon' ? ['hwmon2'] : ['temp1_input', 'temp2_input', 'temp3_input'],
    run: () => ({ status: 1, stdout: '' }),
    requireGpu: true,
  });
  assert.equal(gpuUnknown.valid, false);
  assert.equal(gpuUnknown.maxC, null);
});

test('shared maintenance decisions regulate CPU and reserve pause for critical RAM or heat', () => {
  const nowMs = 100_000;
  const cpu = resourceDecision({
    nowMs,
    sample: { observedAtMs: nowMs, cpuUsedPct: 96, ramUsedPct: 45, temperatureC: 70 },
  });
  assert.equal(cpu.action, 'CONTINUE');
  assert.equal(cpu.reason, 'CPU_BUDGET_REDUCED');
  assert.equal(cpu.cpuBudgetPct, 35);
  const hot = resourceDecision({
    nowMs,
    sample: { observedAtMs: nowMs, cpuUsedPct: 40, ramUsedPct: 45, temperatureC: 85 },
  });
  assert.equal(hot.action, 'CONTINUE');
  assert.equal(hot.cpuBudgetPct, 75);
  const critical = resourceDecision({
    nowMs,
    sample: { observedAtMs: nowMs, cpuUsedPct: 40, ramUsedPct: 45, temperatureC: 90 },
  });
  assert.equal(critical.action, 'PAUSE_HEAVY_WORK');
  assert.equal(critical.reason, 'THERMAL_PRESSURE');
  const elevatedPsi = resourceDecision({
    nowMs, sample: { observedAtMs: nowMs, cpuUsedPct: 45, ramUsedPct: 45, temperatureC: 70,
      memoryPsiSomeAvg10: 55, memoryPsiFullAvg10: 1.5, swapPagesPerSecond: 9000 },
  });
  assert.equal(elevatedPsi.action, 'CONTINUE');
  assert.equal(elevatedPsi.cpuBudgetPct, 25);
  const pressure = resourceDecision({
    nowMs,
    sample: { observedAtMs: nowMs, cpuUsedPct: 45, ramUsedPct: 45,
      temperatureC: 70, memoryPsiSomeAvg10: 30, memoryPsiFullAvg10: 0.5, swapPagesPerSecond: 100 },
  });
  assert.equal(pressure.action, 'CONTINUE');
  assert.equal(pressure.reason, 'MEMORY_PSI_PRESSURE');
  assert.equal(pressure.cpuBudgetPct, 25);
  const swapping = resourceDecision({
    nowMs,
    sample: { observedAtMs: nowMs, cpuUsedPct: 40, ramUsedPct: 45,
      temperatureC: 70, memoryPsiSomeAvg10: 2, memoryPsiFullAvg10: 0, swapPagesPerSecond: 5000 },
  });
  assert.equal(swapping.action, 'CONTINUE');
  assert.equal(swapping.reason, 'MEMORY_PRESSURE_BUDGET_REDUCED');
  assert.equal(swapping.cpuBudgetPct, 50);
  const psiCritical = resourceDecision({
    nowMs,
    sample: { observedAtMs: nowMs, cpuUsedPct: 40, ramUsedPct: 45,
      temperatureC: 70, memoryPsiSomeAvg10: 5, memoryPsiFullAvg10: 2, swapPagesPerSecond: 0 },
  });
  assert.equal(psiCritical.action, 'PAUSE_HEAVY_WORK');
  assert.equal(psiCritical.reason, 'MEMORY_PSI_CRITICAL');
});

test('shared admission distinguishes normal, throttled, deferred and critical resource states', async () => {
  const run = async ({ tempC = 70, busy = 30, availableKb = 10_000_000,
    psiSome = 0, psiFull = 0, swapPagesPerSecond = 0 } = {}) => {
    let statReads = 0, pressureReads = 0, clock = 1000;
    const read = async (file) => {
      if (file === '/proc/stat') {
        statReads += 1;
        return statReads % 2 ? 'cpu 0 0 0 100 0 0 0 0\n' : `cpu ${busy} 0 0 ${200 - busy} 0 0 0 0\n`;
      }
      if (file === '/proc/meminfo') return `MemTotal: 16000000 kB\nMemAvailable: ${availableKb} kB\nSwapTotal: 2097148 kB\nSwapFree: 2000000 kB\n`;
      throw Error('unexpected read');
    };
    return readLocalResourceAdmission({
      read,
      delay: async () => { clock += 200; },
      clock: () => clock,
      pressureSample: async () => {
        const pages = Math.round(swapPagesPerSecond * 0.2);
        const later = pressureReads++ > 0;
        return { swapIn: later ? pages : 0, swapOut: 0,
          memoryPsiSomeAvg10: psiSome, memoryPsiFullAvg10: psiFull, swappiness: 10 };
      },
      thermalSample: () => ({ valid: true, cpuC: tempC, gpuC: tempC - 2, maxC: tempC, gpuKnown: true }),
    });
  };
  assert.equal((await run({ tempC: 80 })).status, 'READY');
  assert.equal((await run({ tempC: 70, busy: 91 })).status, 'THROTTLED');
  assert.equal((await run({ tempC: 70, psiSome: 11 })).status, 'THROTTLED');
  assert.equal((await run({ tempC: 70, swapPagesPerSecond: 5000 })).status, 'THROTTLED');
  assert.equal((await run({ tempC: 80.1 })).status, 'DEFERRED_RESOURCE');
  assert.equal((await run({ tempC: 70, psiSome: 26 })).status, 'DEFERRED_RESOURCE');
  assert.equal((await run({ tempC: 70, swapPagesPerSecond: 9000 })).status, 'DEFERRED_RESOURCE');
  assert.equal((await run({ tempC: 85 })).status, 'DEFERRED_RESOURCE');
  assert.equal((await run({ tempC: 90 })).status, 'BLOCKED_CRITICAL');
  assert.equal((await run({ tempC: 70, psiFull: 2 })).status, 'BLOCKED_CRITICAL');
  assert.equal((await run({ tempC: 70, availableKb: 2_000_000 })).status, 'BLOCKED_CRITICAL');
});

test('cgroup transition requires a successful command and matching readback', async () => {
  let reads = 0;
  const noWait = async () => {};
  assert.equal(await confirmCgroupTransition(true, () => false, () => { reads++; return 'frozen 1'; }, noWait), false);
  assert.equal(reads, 0);
  assert.equal(await confirmCgroupTransition(true, () => true, () => { reads++; return reads === 2 ? 'frozen 1' : 'frozen 0'; }, noWait), true);
  assert.equal(reads, 2);
  assert.equal(await confirmCgroupTransition(false, () => true, () => 'frozen 1', noWait), false);
  assert.equal(await confirmCgroupTransition(true, () => true, () => { throw new Error('unavailable'); }, noWait), false);
});

test('unknown resource readbacks are displayed without throwing', () => {
  assert.equal(formatResourcePct(null), 'UNKNOWN');
  assert.equal(formatResourcePct(Number.NaN), 'UNKNOWN');
  assert.equal(formatResourcePct(72.34), '72.3%');
});

test('cgroup state requires an explicit matching frozen readback', () => {
  assert.equal(cgroupHasFrozenState('populated 1\nfrozen 1\n', true), true);
  assert.equal(cgroupHasFrozenState('populated 1\nfrozen 0\n', true), false);
  assert.equal(cgroupHasFrozenState('populated 1\nfrozen 0\n', false), true);
  assert.equal(cgroupHasFrozenState('populated 1\n', false), false);
  assert.equal(cgroupHasFrozenState(null, true), false);
});

test('a job exit racing a freezer transition is distinguishable from lost control', async () => {
  let ended = false;
  let delays = 0;
  const completed = await taskEndedBeforeControlFailure(
    () => ended,
    async () => { delays += 1; ended = true; },
  );
  assert.equal(completed, true);
  assert.equal(delays, 1);
  assert.equal(await taskEndedBeforeControlFailure(() => false, async () => {}), false);
  assert.equal(cgroupHasPopulatedState('populated 0\nfrozen 1\n', false), true);
  assert.equal(cgroupHasPopulatedState('populated 1\nfrozen 1\n', false), false);
});

test('standard build and test entry points use the owner-scoped runner', () => {
  const manifests = [
    'package.json',
    'api/package.json',
    'client/package.json',
    'packages/api/package.json',
    'packages/client/package.json',
    'packages/data-provider/package.json',
    'packages/data-schemas/package.json',
    'packages/librechat-vx/package.json',
  ];
  for (const manifest of manifests) {
    const scripts = JSON.parse(readFileSync(manifest, 'utf8')).scripts ?? {};
    for (const [name, command] of Object.entries(scripts)) {
      const governedWork = /^(build|test|b:build|b:test)/i.test(name) ||
        /(^test(?:$|:)|:test(?:$|:)|qa:diagnostics|mcp:verify|verify:source)/i.test(name) ||
        (/install/i.test(name) && /\b(?:npm (?:ci|install)|bun install)\b/i.test(command));
      if (!governedWork) continue;
      assert.match(
        command,
        /nostromo-(?:resource-runner|ram-admission)\.mjs/,
        `${manifest} script ${name} must enter the resource runner`,
      );
      if (/^(build|test|b:build|b:test|frontend|e2e)(?::|$)/i.test(name) &&
          name !== 'test:resource-runner' &&
          (name !== 'test' || manifest === 'packages/librechat-vx/package.json') &&
          !/--watch/i.test(command) &&
          !/(^|:)(watch|dev|codegen|login|report|github)(:|$)/i.test(name)) {
        assert.match(
          command,
          /nostromo-resource-runner\.mjs --compile-exclusive/,
          `${manifest} intensive entry point ${name} must select compile-exclusive`,
        );
      }
    }
  }
});

test('admission requires sustained host headroom thresholds', () => {
  assert.equal(RESOURCE_LIMITS.admissionStableSamples, 30);
  assert.equal(resourceSampleIsAdmissible({ cpuUsedPct: 69.9, ramUsedPct: 59.9, temperatureC: 80 }), true);
  assert.equal(resourceSampleIsAdmissible({ cpuUsedPct: 70, ramUsedPct: 40, temperatureC: 70 }), true);
  assert.equal(resourceSampleIsAdmissible({ cpuUsedPct: 100, ramUsedPct: 40, temperatureC: 70 }), true);
  assert.equal(resourceSampleIsAdmissible({ cpuUsedPct: 40, ramUsedPct: 60, temperatureC: 70 }), true);
  assert.equal(resourceSampleIsAdmissible({ cpuUsedPct: 40, ramUsedPct: 70, temperatureC: 70 }), true);
  assert.equal(resourceSampleIsAdmissible({ cpuUsedPct: 40, ramUsedPct: 70.1, temperatureC: 70 }), false);
  assert.equal(resourceSampleIsAdmissible({ cpuUsedPct: 40, ramUsedPct: 40, temperatureC: 80.1 }), false);
  assert.equal(resourceSampleIsAdmissible({ cpuUsedPct: null, ramUsedPct: 20, temperatureC: 70 }), false);
});

test('ordinary regulation continues continuously and reduces affinity instead of pausing on CPU', () => {
  const normal = { cpuUsedPct: 40, ramUsedPct: 40, temperatureC: 70 };
  assert.equal(resourceRunWindowMs(normal, 0), 1000);
  assert.equal(resourceRunWindowMs({ ...normal, cpuUsedPct: 80 }, 3), 1000);
  assert.equal(resourceCpuBudgetRatio({ ...normal, cpuUsedPct: 71 }, 1), 0.975);
  assert.equal(resourceCpuBudgetRatio({ ...normal, cpuUsedPct: 90 }, 3), 0.5);
  assert.equal(resourceCpuBudgetRatio({ ...normal, cpuUsedPct: 100 }, 0), 0.25);
  assert.equal(resourceCpuBudgetRatio({ ...normal, memoryPsiSomeAvg10: 11 }, 0), 0.5);
  assert.equal(resourceCpuBudgetRatio({ ...normal, memoryPsiSomeAvg10: 30 }, 0), 0.25);
  assert.equal(resourceCpuBudgetRatio({ ...normal, swapPagesPerSecond: 5000 }, 0), 0.5);
  assert.equal(resourceCpuBudgetRatio({ ...normal, swapPagesPerSecond: 9000 }, 0), 0.25);
  assert.equal(resourceCpuBudgetRatio({ ...normal, temperatureC: 85 }, 0), 0.75);
  assert.equal(resourceCpuBudgetRatio({ ...normal, temperatureC: 87 }, 0), 0.55);
  assert.equal(resourceSampleRequiresPause({ ...normal, cpuUsedPct: 96 }, 10), false);
  assert.equal(resourceSampleRequiresPause({ ...normal, cpuUsedPct: 100 }, 10), false);
  assert.equal(resourceSampleRequiresPause({ ...normal, ramUsedPct: 75 }, 0), true);
  assert.equal(resourceSampleRequiresPause({ ...normal, temperatureC: 88 }, 0), false);
  assert.equal(resourceSampleRequiresPause({ ...normal, temperatureC: 90 }, 0), true);
  assert.equal(resourceSampleRequiresPause({ ...normal, memoryPsiFullAvg10: 2 }, 0), true);
  const noncriticalPressure = { ...normal, memoryPsiSomeAvg10: 55, memoryPsiFullAvg10: 1.5, swapPagesPerSecond: 9000 };
  assert.equal(resourceSampleRequiresPause(noncriticalPressure, 0), false);
  assert.equal(resourceSampleAllowsResume({ ...noncriticalPressure, ramUsedPct: 54, temperatureC: 78 }), true);
  assert.equal(resourceSampleRequiresPause({ cpuUsedPct: null, ramUsedPct: 20, temperatureC: 70 }, 0), true);
  assert.equal(cpuListForBudget('0-3', 0.75), '0,1,2');
  assert.equal(cpuListForBudget('0-3', 0.5), '0,1');
  assert.equal(cpuListForBudget('0-3', 0.25), '0');
});

test('nested runner requires live lock and systemd cgroup readback; environment hints alone are insufficient', () => {
  const env = {
    NOSTROMO_RESOURCE_GOVERNED: '1',
    NOSTROMO_RESOURCE_LOCKED: '1',
    NOSTROMO_RESOURCE_PROFILE: 'compile-exclusive',
    NOSTROMO_RESOURCE_LOCK_OWNER_PID: '42',
    NOSTROMO_RESOURCE_RUN_UNIT: 'nostromo-work-42-1234.scope',
  };
  const scope = {
    membership: '0::/user.slice/user-1000.slice/user@1000.service/app.slice/nostromo-work-42-1234.scope\n',
    controlGroup: '/user.slice/user-1000.slice/user@1000.service/app.slice/nostromo-work-42-1234.scope',
    activeState: 'active',
    description: 'NOSTROMO resource runner:42:compile-exclusive',
    lockOwnerVerified: true,
    uid: 1000,
    memoryHigh: String(3 * 1024 ** 3),
    memoryMax: String(5 * 1024 ** 3),
  };
  assert.deepEqual(validateInheritedResourceScope({ env, ...scope }), {
    ok: true,
    reason: 'INHERITED_RESOURCE_SCOPE_VERIFIED',
    unit: env.NOSTROMO_RESOURCE_RUN_UNIT,
    profile: 'compile-exclusive',
  });
  assert.equal(validateInheritedResourceScope({ env }).ok, false);
  assert.equal(validateInheritedResourceScope({
    env,
    ...scope,
    membership: '0::/user.slice/user-1000.slice/user@1000.service/app.slice/unrelated.scope\n',
  }).ok, false);
  assert.equal(validateInheritedResourceScope({ env, ...scope, lockOwnerVerified: false }).ok, false);
  assert.equal(validateInheritedResourceScope({
    env: { ...env, NOSTROMO_RESOURCE_PROFILE: 'normal' },
    ...scope,
  }).ok, false);
});

test('resuming owned work requires stable low CPU and RAM thresholds', () => {
  assert.equal(RESOURCE_LIMITS.resumeStableSamples, 30);
  assert.equal(resourceSampleAllowsResume({ cpuUsedPct: 96, ramUsedPct: 54.9, temperatureC: 78 }), true);
  assert.equal(resourceSampleAllowsResume({ cpuUsedPct: 70, ramUsedPct: 40, temperatureC: 70 }), true);
  assert.equal(resourceSampleAllowsResume({ cpuUsedPct: 40, ramUsedPct: 60, temperatureC: 70 }), false);
  assert.equal(resourceSampleAllowsResume({ cpuUsedPct: null, ramUsedPct: 20, temperatureC: 70 }), false);
});

test('compile-exclusive admission permits CPU saturation while protecting RAM and temperature', () => {
  const safe = {
    cpuUsedPct: 100,
    ramUsedPct: 40,
    totalBytes: 16 * 1024 ** 3,
    availableBytes: 9 * 1024 ** 3,
    swapUsedPct: 90,
    swapPagesPerSecond: 9000,
    temperatureC: 65,
    memoryPsiSomeAvg10: 55,
    memoryPsiFullAvg10: 1.5,
  };
  assert.equal(compileExclusiveSampleIsAdmissible(safe), true);
  assert.equal(compileExclusiveSampleIsAdmissible({ ...safe, temperatureC: 80 }), true);
  assert.equal(compileExclusiveSampleIsAdmissible({ ...safe, temperatureC: 80.1 }), false);
  assert.equal(compileExclusivePauseReason(safe), null);
  assert.equal(compileExclusiveSampleAllowsResume(safe), true);
  assert.equal(compileExclusiveParallelism(safe, 8), 4);
  assert.equal(compileExclusiveMemoryHighBytes(safe), 2.75 * 1024 ** 3);
  assert.equal(compileExclusiveMemoryMaxBytes(safe), 5.5 * 1024 ** 3);
  assert.ok(compileExclusiveMemoryHighBytes(safe) < compileExclusiveMemoryMaxBytes(safe));
  assert.equal(compileExclusiveMemoryMaxBytes({ ...safe, ramUsedPct: 65 }), 1.5 * 1024 ** 3);
  assert.equal(compileExclusiveMemoryMaxBytes({ ...safe, ramUsedPct: 75 }), null);
  assert.equal(compileExclusiveMemoryMaxBytes({ ...safe, availableBytes: 2 * 1024 ** 3 }), null);
});

test('compile-exclusive pauses only for critical RAM, thermal or full-PSI hazards', () => {
  const safe = {
    cpuUsedPct: 100,
    ramUsedPct: 40,
    availableBytes: 9 * 1024 ** 3,
    swapUsedPct: 90,
    swapPagesPerSecond: 9000,
    temperatureC: 65,
    memoryPsiSomeAvg10: 55,
    memoryPsiFullAvg10: 1.5,
  };
  assert.equal(compileExclusivePauseReason(safe), null);
  assert.equal(compileExclusivePauseReason({ ...safe, ramUsedPct: 75 }), 'RAM_PRESSURE');
  assert.equal(compileExclusivePauseReason({ ...safe, temperatureC: 88 }), null);
  assert.equal(compileExclusivePauseReason({ ...safe, temperatureC: 90 }), 'THERMAL_PRESSURE');
  assert.equal(compileExclusivePauseReason({ ...safe, swapPagesPerSecond: 9000 }), null);
  assert.equal(compileExclusivePauseReason({ ...safe, memoryPsiFullAvg10: 3 }), 'MEMORY_PSI_PRESSURE');
  assert.equal(compileExclusivePauseReason({ ...safe, temperatureC: null }), 'RESOURCE_READBACK_UNKNOWN');
  assert.equal(compileExclusiveSampleAllowsResume({ ...safe, temperatureC: 79 }), false);
  assert.equal(compileExclusiveSampleAllowsResume({ ...safe, swapPagesPerSecond: 9000 }), true);
  assert.equal(compileExclusiveSampleAllowsResume({ ...safe, memoryPsiFullAvg10: 2 }), false);
});

test('active compile keeps running on PSI alone and pauses only on owned memory hazards', () => {
  const cgroup = {
    currentBytes: 1536 * 1024 ** 2,
    highBytes: 2560 * 1024 ** 2,
    maxBytes: 5376 * 1024 ** 2,
    events: { low: 0, high: 0, max: 0, oom: 0, oom_kill: 0 },
    memoryPsiSomeAvg10: 0.23,
    memoryPsiFullAvg10: 4.04,
  };
  const sample = {
    cpuUsedPct: 100,
    ramUsedPct: 50,
    availableBytes: 8 * 1024 ** 3,
    swapUsedPct: 100,
    swapPagesPerSecond: 0,
    temperatureC: 73,
    memoryPsiSomeAvg10: 3.73,
    memoryPsiFullAvg10: 3.1,
    compileCgroup: cgroup,
    previousCompileCgroup: cgroup,
  };
  assert.equal(compileExclusivePauseReason(sample), null);
  assert.equal(compileExclusiveSampleAllowsResume(sample), true);
  assert.equal(compileExclusivePauseReason({ ...sample, availableBytes: 2 * 1024 ** 3 }), 'RAM_PRESSURE');
  assert.equal(compileExclusiveCgroupPauseReason({ ...cgroup, currentBytes: cgroup.highBytes }, cgroup), 'COMPILE_CGROUP_MEMORY_HIGH');
  assert.equal(compileExclusiveCgroupPauseReason({
    ...cgroup,
    events: { ...cgroup.events, high: 1 },
  }, cgroup), 'COMPILE_CGROUP_MEMORY_HIGH_EVENT');
  assert.equal(compileExclusiveCgroupPauseReason({
    ...cgroup,
    memoryPsiSomeAvg10: 45,
    memoryPsiFullAvg10: 8,
  }, cgroup), null);
  assert.equal(compileExclusivePauseReason({ ...sample, compileCgroup: null }), 'COMPILE_CGROUP_READBACK_UNKNOWN');
  assert.equal(compileExclusiveSampleAllowsResume({ ...sample, compileCgroup: null }), false);
});

test('swap activity readback uses kernel page counters and elapsed time', () => {
  assert.equal(swapPagesPerSecond(
    { swapInPages: 100, swapOutPages: 250 },
    { swapInPages: 110, swapOutPages: 270 },
    1000,
  ), 30);
  assert.equal(swapPagesPerSecond(
    { swapInPages: 100, swapOutPages: 250 },
    { swapInPages: 90, swapOutPages: 250 },
    1000,
  ), 0);
  assert.equal(swapPagesPerSecond({}, {}, 0), null);
});

test('swap readback reports policy and separates zram from disk devices', () => {
  assert.equal(parseSwappiness('10\n'), 10);
  assert.equal(parseSwappiness('201'), null);
  assert.equal(parseSwappiness('-1'), null);
  assert.equal(parsePageCluster('3\n'), 3);
  assert.equal(parsePageCluster('32'), null);
  assert.deepEqual(parseSwapDevices([
    'Filename Type Size Used Priority',
    '/swapfile file 2097148 1886468 -2',
    '/dev/zram0 partition 4194304 1024 100',
  ].join('\n')), [
    { name: 'swapfile', kind: 'file', sizeBytes: 2097148 * 1024, usedBytes: 1886468 * 1024, priority: -2 },
    { name: 'zram0', kind: 'zram', sizeBytes: 4194304 * 1024, usedBytes: 1024 * 1024, priority: 100 },
  ]);
  assert.deepEqual(parseSwapDevices('Filename Type Size Used Priority\n'), []);
  assert.equal(parseSwapDevices('bad header\n'), null);
});
