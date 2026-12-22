#!/usr/bin/env node
/**
 * One-shot, owner-scoped runner for builds, tests and installs.
 * It never kills processes, never controls jobs outside its own transient scope,
 * and fails closed when host telemetry or the user systemd controls are absent.
 */
import { accessSync, constants, existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import {
  cpuUsedPct,
  memoryUsedPct,
  readLocalThermalSample,
  RESOURCE_PROFILES,
  THERMAL_POLICY,
  thermalCpuBudgetRatio,
} from './nostromo-maintenance-policy.mjs';

export const RESOURCE_LIMITS = Object.freeze({
  admissionCpuBelowPct: RESOURCE_PROFILES.NORMAL.cpuTargetPct,
  admissionRamBelowPct: RESOURCE_PROFILES.NORMAL.ramTargetPct,
  admissionTempAtOrBelowC: THERMAL_POLICY.admissionC,
  admissionStableSamples: 30,
  slowCpuAbovePct: RESOURCE_PROFILES.NORMAL.cpuReducePct,
  slowAfterSamples: 3,
  pauseRamAtPct: RESOURCE_PROFILES.NORMAL.ramPausePct,
  slowRamAtPct: RESOURCE_PROFILES.NORMAL.ramTargetPct,
  resumeCpuBelowPct: RESOURCE_PROFILES.NORMAL.cpuTargetPct,
  resumeRamBelowPct: RESOURCE_PROFILES.NORMAL.ramResumePct,
  resumeStableSamples: 30,
  sampleWindowMs: 1000,
  memoryHigh: '1G',
});

/** A time-limited, RAM- and temperature-governed profile for one exclusive build/test. */
export const COMPILE_EXCLUSIVE_LIMITS = Object.freeze({
  admissionRamBelowPct: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.ramTargetPct,
  pauseRamAtPct: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.ramPausePct,
  resumeRamBelowPct: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.ramResumePct,
  admissionAvailableBytes: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.admissionAvailableBytes,
  resumeAvailableBytes: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.admissionAvailableBytes,
  admissionTempC: THERMAL_POLICY.admissionC,
  pauseTempC: THERMAL_POLICY.pauseC,
  resumeTempC: THERMAL_POLICY.resumeC,
  admissionPsiSomeAvg10: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.admissionPsiSomeAvg10,
  pausePsiSomeAvg10: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.pausePsiSomeAvg10,
  pausePsiFullAvg10: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.pausePsiFullAvg10,
  resumePsiSomeAvg10: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.resumePsiSomeAvg10,
  resumePsiFullAvg10: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.resumePsiFullAvg10,
  pauseSwapPagesPerSecond: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.pauseSwapPagesPerSecond,
  resumeSwapPagesPerSecond: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.resumeSwapPagesPerSecond,
  stableSamples: 2,
  sampleWindowMs: 1000,
  admissionTimeoutMs: 10 * 60 * 1000,
  pausedTimeoutMs: 15 * 60 * 1000,
  memoryHighMaxBytes: 4 * 1024 ** 3,
  memoryMaxMaxBytes: 6 * 1024 ** 3,
  memoryHighReserveBytes: 2 * 1024 ** 3,
  parallelJobReserveBytes: 2 * 1024 ** 3,
  bytesPerParallelJob: 1536 * 1024 ** 2,
});

const GIB = 1024 ** 3;

export function compileExclusiveSampleIsAdmissible(sample) {
  return finitePct(sample?.ramUsedPct) &&
    Number.isFinite(sample?.availableBytes) &&
    sample.availableBytes >= COMPILE_EXCLUSIVE_LIMITS.admissionAvailableBytes &&
    Number.isFinite(sample?.temperatureC) &&
    sample.temperatureC <= COMPILE_EXCLUSIVE_LIMITS.admissionTempC &&
    Number.isFinite(sample?.memoryPsiSomeAvg10) &&
    Number.isFinite(sample?.memoryPsiFullAvg10) &&
    sample.memoryPsiFullAvg10 < COMPILE_EXCLUSIVE_LIMITS.pausePsiFullAvg10 &&
    Number.isFinite(sample?.swapUsedPct) &&
    Number.isFinite(sample?.swapPagesPerSecond) &&
    sample.ramUsedPct < COMPILE_EXCLUSIVE_LIMITS.admissionRamBelowPct;
}
export function compileExclusivePauseReason(sample) {
  if (!finitePct(sample?.ramUsedPct) ||
      !Number.isFinite(sample?.availableBytes) ||
      !Number.isFinite(sample?.temperatureC) ||
      !Number.isFinite(sample?.memoryPsiSomeAvg10) ||
      !Number.isFinite(sample?.memoryPsiFullAvg10) ||
      !Number.isFinite(sample?.swapUsedPct) ||
      !Number.isFinite(sample?.swapPagesPerSecond)) {
    return 'RESOURCE_READBACK_UNKNOWN';
  }
  if (sample.ramUsedPct >= COMPILE_EXCLUSIVE_LIMITS.pauseRamAtPct ||
      sample.availableBytes < COMPILE_EXCLUSIVE_LIMITS.admissionAvailableBytes) {
    return 'RAM_PRESSURE';
  }
  if (sample.temperatureC >= COMPILE_EXCLUSIVE_LIMITS.pauseTempC) {
    return 'THERMAL_PRESSURE';
  }
  if (Object.hasOwn(sample, 'compileCgroup')) {
    const scopeReason = compileExclusiveCgroupPauseReason(
      sample.compileCgroup,
      sample.previousCompileCgroup,
    );
    if (scopeReason) return scopeReason;
  } else if (sample.memoryPsiFullAvg10 >= COMPILE_EXCLUSIVE_LIMITS.pausePsiFullAvg10) {
    // Admission has no owned cgroup yet; critical host-wide full PSI still defers a new build.
    return 'MEMORY_PSI_PRESSURE';
  }
  return null;
}
export function compileExclusiveSampleAllowsResume(sample) {
  const recovered = finitePct(sample?.ramUsedPct) &&
    sample.ramUsedPct < COMPILE_EXCLUSIVE_LIMITS.resumeRamBelowPct &&
    Number.isFinite(sample?.availableBytes) &&
    sample.availableBytes >= COMPILE_EXCLUSIVE_LIMITS.resumeAvailableBytes &&
    Number.isFinite(sample?.temperatureC) &&
    sample.temperatureC <= COMPILE_EXCLUSIVE_LIMITS.resumeTempC &&
    Number.isFinite(sample?.memoryPsiSomeAvg10) &&
    Number.isFinite(sample?.memoryPsiFullAvg10) &&
    Number.isFinite(sample?.swapUsedPct) &&
    Number.isFinite(sample?.swapPagesPerSecond);
  if (!recovered) return false;
  if (Object.hasOwn(sample, 'compileCgroup')) {
    return compileExclusiveCgroupPauseReason(sample.compileCgroup, sample.previousCompileCgroup) === null;
  }
  return sample.memoryPsiFullAvg10 < COMPILE_EXCLUSIVE_LIMITS.pausePsiFullAvg10;
}
export function compileExclusiveMemoryHighBytes(sample) {
  const totalBytes = sample?.totalBytes;
  const availableBytes = sample?.availableBytes;
  const ramUsedPct = sample?.ramUsedPct;
  if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(availableBytes) || !finitePct(ramUsedPct)) {
    return null;
  }
  const usedBytes = totalBytes * ramUsedPct / 100;
  const hostReserve = totalBytes * 0.70 - usedBytes;
  const rawLimit = Math.min(
    COMPILE_EXCLUSIVE_LIMITS.memoryHighMaxBytes,
    availableBytes * 0.60,
    hostReserve - COMPILE_EXCLUSIVE_LIMITS.memoryHighReserveBytes,
  );
  const roundedLimit = Math.floor(rawLimit / (256 * 1024 ** 2)) * (256 * 1024 ** 2);
  return roundedLimit >= GIB ? roundedLimit : null;
}

/** A hard cgroup ceiling that preserves host RAM and the exclusive profile's <75% target. */
export function compileExclusiveMemoryMaxBytes(sample) {
  const totalBytes = sample?.totalBytes;
  const availableBytes = sample?.availableBytes;
  const ramUsedPct = sample?.ramUsedPct;
  if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(availableBytes) || !finitePct(ramUsedPct)) {
    return null;
  }
  const usedBytes = totalBytes * ramUsedPct / 100;
  const targetHeadroom = totalBytes * 0.75 - usedBytes;
  const hostReserve = availableBytes - COMPILE_EXCLUSIVE_LIMITS.memoryHighReserveBytes;
  const rawLimit = Math.min(
    COMPILE_EXCLUSIVE_LIMITS.memoryMaxMaxBytes,
    targetHeadroom,
    hostReserve,
  );
  const roundedLimit = Math.floor(rawLimit / (256 * 1024 ** 2)) * (256 * 1024 ** 2);
  return roundedLimit >= GIB ? roundedLimit : null;
}

export function compileExclusiveParallelism(sample, cpuCount = os.cpus().length) {
  if (!Number.isSafeInteger(sample?.availableBytes) || !Number.isSafeInteger(cpuCount) || cpuCount < 1) {
    return 1;
  }
  const memoryJobs = Math.floor(
    (sample.availableBytes - COMPILE_EXCLUSIVE_LIMITS.parallelJobReserveBytes) /
      COMPILE_EXCLUSIVE_LIMITS.bytesPerParallelJob,
  );
  return Math.max(1, Math.min(cpuCount, memoryJobs));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const finitePct = (value) => Number.isFinite(value) && value >= 0 && value <= 100;
export const formatResourcePct = (value) => finitePct(value) ? `${value.toFixed(1)}%` : 'UNKNOWN';

export function resourceSampleIsAdmissible(sample) {
  return finitePct(sample?.cpuUsedPct) && finitePct(sample?.ramUsedPct) &&
    Number.isFinite(sample?.temperatureC) && sample.temperatureC <= RESOURCE_LIMITS.admissionTempAtOrBelowC &&
    sample.ramUsedPct <= RESOURCE_PROFILES.NORMAL.ramDeferPct &&
    (sample.memoryPsiSomeAvg10 === undefined ||
      (Number.isFinite(sample.memoryPsiSomeAvg10) && sample.memoryPsiSomeAvg10 < RESOURCE_PROFILES.NORMAL.memoryPsiSomeDeferAvg10)) &&
    (sample.memoryPsiFullAvg10 === undefined ||
      (Number.isFinite(sample.memoryPsiFullAvg10) && sample.memoryPsiFullAvg10 <= RESOURCE_PROFILES.NORMAL.memoryPsiFullDeferAvg10)) &&
    (sample.swapPagesPerSecond === undefined ||
      (Number.isFinite(sample.swapPagesPerSecond) && sample.swapPagesPerSecond < RESOURCE_PROFILES.NORMAL.activeSwapDeferPagesPerSecond));
}

export function resourceSampleRequiresPause(sample, cpuHighSamples) {
  if (!finitePct(sample?.cpuUsedPct) || !finitePct(sample?.ramUsedPct) ||
      !Number.isFinite(sample?.temperatureC) ||
      [sample?.memoryPsiSomeAvg10, sample?.memoryPsiFullAvg10, sample?.swapPagesPerSecond]
        .some((value) => value !== undefined && (!Number.isFinite(value) || value < 0))) return true;
  return sample.ramUsedPct >= RESOURCE_LIMITS.pauseRamAtPct ||
    sample.temperatureC >= THERMAL_POLICY.pauseC ||
    (sample.availableBytes !== undefined && (!Number.isFinite(sample.availableBytes) || sample.availableBytes < 1024 ** 3)) ||
    (sample.memoryPsiFullAvg10 !== undefined &&
      sample.memoryPsiFullAvg10 >= RESOURCE_PROFILES.NORMAL.memoryPsiFullCriticalAvg10);
}
export function resourceSampleAllowsResume(sample) {
  return finitePct(sample?.cpuUsedPct) && finitePct(sample?.ramUsedPct) &&
    Number.isFinite(sample?.temperatureC) &&
    [sample?.memoryPsiSomeAvg10, sample?.memoryPsiFullAvg10, sample?.swapPagesPerSecond]
      .every((value) => value === undefined || (Number.isFinite(value) && value >= 0)) &&
    sample.ramUsedPct < RESOURCE_LIMITS.resumeRamBelowPct &&
    sample.temperatureC <= THERMAL_POLICY.resumeC &&
    (sample.memoryPsiFullAvg10 === undefined ||
      sample.memoryPsiFullAvg10 < RESOURCE_PROFILES.NORMAL.memoryPsiFullCriticalAvg10);
}
export function resourceRunWindowMs(sample, cpuHighSamples) {
  return finitePct(sample?.cpuUsedPct) && finitePct(sample?.ramUsedPct) &&
    Number.isFinite(sample?.temperatureC) ? RESOURCE_LIMITS.sampleWindowMs : 0;
}

export function resourceCpuBudgetRatio(sample, cpuHighSamples = 0) {
  if (!finitePct(sample?.cpuUsedPct) || !finitePct(sample?.ramUsedPct) ||
      !Number.isFinite(sample?.temperatureC)) return 0.25;
  const cpuBudget = sample.cpuUsedPct > RESOURCE_PROFILES.NORMAL.cpuTargetPct
    ? Math.max(0.25, 1 - (sample.cpuUsedPct - RESOURCE_PROFILES.NORMAL.cpuTargetPct) * 0.025)
    : 1;
  const ramBudget = sample.ramUsedPct >= RESOURCE_PROFILES.NORMAL.ramTargetPct
    ? Math.max(0.25, 1 - (sample.ramUsedPct - RESOURCE_PROFILES.NORMAL.ramTargetPct) * 0.05)
    : 1;
  const pressureBudget =
    (Number.isFinite(sample.memoryPsiSomeAvg10) &&
      sample.memoryPsiSomeAvg10 >= RESOURCE_PROFILES.NORMAL.memoryPsiSomeDeferAvg10) ||
    (Number.isFinite(sample.swapPagesPerSecond) &&
      sample.swapPagesPerSecond >= RESOURCE_PROFILES.NORMAL.activeSwapDeferPagesPerSecond)
      ? 0.25
      : (Number.isFinite(sample.memoryPsiSomeAvg10) &&
          sample.memoryPsiSomeAvg10 >= RESOURCE_PROFILES.NORMAL.memoryPsiSomeThrottleAvg10) ||
        (Number.isFinite(sample.swapPagesPerSecond) &&
          sample.swapPagesPerSecond >= RESOURCE_PROFILES.NORMAL.activeSwapThrottlePagesPerSecond)
        ? 0.5
        : 1;
  const thermalBudget = sample.temperatureC >= THERMAL_POLICY.derateC
    ? thermalCpuBudgetRatio(sample.temperatureC)
    : 1;
  return Math.max(0.25, Math.min(cpuBudget, ramBudget, pressureBudget, thermalBudget));
}

function cgroup2Path(membership) {
  const match = /^0::(\/[^\n]*)$/m.exec(String(membership ?? ''));
  return match?.[1] ?? null;
}

function cgroupMemoryBytes(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  const bytes = Number(text);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

/** Require OS readback of scope membership, lock ownership and memory budget before inheriting a runner. */
export function validateInheritedResourceScope({
  env = {}, membership, controlGroup, activeState, description,
  lockOwnerVerified = false, uid, memoryHigh, memoryMax,
} = {}) {
  const fail = (reason) => ({ ok: false, reason, unit: null, profile: null });
  if (env.NOSTROMO_RESOURCE_GOVERNED !== '1' || env.NOSTROMO_RESOURCE_LOCKED !== '1') {
    return fail('RESOURCE_SCOPE_MARKER_MISSING');
  }
  const ownerPid = env.NOSTROMO_RESOURCE_LOCK_OWNER_PID;
  const unit = env.NOSTROMO_RESOURCE_RUN_UNIT;
  const profile = env.NOSTROMO_RESOURCE_PROFILE;
  const match = /^nostromo-work-([1-9]\d*)-(\d+)\.scope$/.exec(String(unit ?? ''));
  if (!match || match[1] !== String(ownerPid) || !['normal', 'compile-exclusive'].includes(profile)) {
    return fail('RESOURCE_SCOPE_IDENTITY_INVALID');
  }
  if (!Number.isSafeInteger(uid) || uid < 1 || lockOwnerVerified !== true) {
    return fail('RESOURCE_LOCK_OWNER_UNVERIFIED');
  }
  if (activeState !== 'active' || description !== `NOSTROMO resource runner:${ownerPid}:${profile}`) {
    return fail('RESOURCE_SCOPE_NOT_ACTIVE');
  }
  const currentPath = cgroup2Path(membership);
  const expectedPath = String(controlGroup ?? '').trim();
  if (!currentPath || !expectedPath.startsWith('/') || path.posix.basename(expectedPath) !== unit ||
      !(currentPath === expectedPath || currentPath.startsWith(`${expectedPath}/`)) ||
      !expectedPath.includes(`/user@${uid}.service/app.slice/`)) {
    return fail('RESOURCE_CGROUP_MEMBERSHIP_UNVERIFIED');
  }
  const high = cgroupMemoryBytes(memoryHigh);
  const maxText = String(memoryMax ?? '').trim();
  const max = cgroupMemoryBytes(maxText);
  if (profile === 'normal') {
    if (high !== 1024 ** 3 || (maxText !== 'max' && (max === null || max <= high))) {
      return fail('RESOURCE_MEMORY_BUDGET_UNVERIFIED');
    }
  } else if (high === null || high < GIB || high > COMPILE_EXCLUSIVE_LIMITS.memoryHighMaxBytes ||
      max === null || max <= high || max > COMPILE_EXCLUSIVE_LIMITS.memoryMaxMaxBytes) {
    return fail('RESOURCE_MEMORY_BUDGET_UNVERIFIED');
  }
  return { ok: true, reason: 'INHERITED_RESOURCE_SCOPE_VERIFIED', unit, profile };
}

function parseArgs(argv) {
  const args = [...argv];
  const locked = args[0] === '--locked';
  if (locked) args.shift();
  let profile = 'normal';
  const separator = args.indexOf('--');
  const compileFlag = args.indexOf('--compile-exclusive');
  if (compileFlag >= 0 && (separator < 0 || compileFlag < separator)) {
    args.splice(compileFlag, 1);
    profile = 'compile-exclusive';
  }
  if (args.length === 1 && args[0] === '--snapshot') return { locked, profile, snapshot: true };

  const requiredPaths = [];
  let index = 0;
  while (index < args.length && args[index] !== '--') {
    if (args[index] !== '--require' || !args[index + 1]) {
      throw new Error('Uso: npm run resource:run -- [--compile-exclusive] [--require RUTA] -- COMANDO [ARGUMENTOS...]');
    }
    requiredPaths.push(args[index + 1]);
    index += 2;
  }
  if (args[index] !== '--' || index + 1 >= args.length) {
    throw new Error('Falta el comando después de --.');
  }
  return { locked, profile, requiredPaths, command: args.slice(index + 1) };
}

function procSnapshot() {
  const thermal = readLocalThermalSample({ requireGpu: true });
  return {
    cpu: readFileSync('/proc/stat', 'utf8'),
    mem: readFileSync('/proc/meminfo', 'utf8'),
    temperatureC: thermal.valid ? thermal.maxC : null,
    thermal,
  };
}

function measure(before, after) {
  return {
    cpuUsedPct: cpuUsedPct(before.cpu, after.cpu),
    ramUsedPct: memoryUsedPct(after.mem),
    temperatureC: after.temperatureC,
    thermal: after.thermal,
  };
}

function readAllowedCpu() {
  const status = readFileSync('/proc/self/status', 'utf8');
  const allowed = /^Cpus_allowed_list:\s*(\S+)/m.exec(status)?.[1];
  if (!allowed) return null;
  const firstRange = allowed.split(',')[0];
  const firstCpu = Number(firstRange.split('-')[0]);
  return Number.isSafeInteger(firstCpu) && firstCpu >= 0 ? firstCpu : null;
}

function readAllowedCpuList() {
  const status = readFileSync('/proc/self/status', 'utf8');
  const allowed = /^Cpus_allowed_list:\s*(\S+)/m.exec(status)?.[1];
  return allowed && parseCpuList(allowed).length ? allowed : null;
}

function parseCpuList(value) {
  if (typeof value !== 'string' || value.length > 512 || !/^[0-9,-]+$/.test(value)) return [];
  const cpus = new Set();
  for (const part of value.split(',')) {
    const [startText, endText = startText] = part.split('-');
    const start = Number(startText), end = Number(endText);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end - start > 4096) return [];
    for (let cpu = start; cpu <= end; cpu += 1) cpus.add(cpu);
  }
  return [...cpus].sort((a, b) => a - b);
}

export function cpuListForBudget(cpuList, ratio) {
  const cpus = parseCpuList(cpuList);
  if (!cpus.length || !Number.isFinite(ratio) || ratio <= 0 || ratio > 1) return null;
  const count = Math.max(1, Math.min(cpus.length, Math.ceil(cpus.length * ratio)));
  return cpus.slice(0, count).join(',');
}

function executable(name) {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* continue */ }
  }
  return null;
}

function safeRun(command, args, timeout = 3000) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: process.env,
  });
}

function parseMeminfoBytes(meminfo, key) {
  const value = Number(new RegExp(`^${key}:\\s+(\\d+)\\s+kB\\s*$`, 'm').exec(meminfo)?.[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value * 1024 : null;
}

function parseVmstatPages(vmstat, key) {
  const value = Number(new RegExp(`^${key}\\s+(\\d+)\\s*$`, 'm').exec(vmstat)?.[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function parseSwappiness(value) {
  const parsed = Number(String(value).trim());
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 200 ? parsed : null;
}

export function parsePageCluster(value) {
  const parsed = Number(String(value).trim());
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 31 ? parsed : null;
}

export function parseSwapDevices(swaps) {
  if (typeof swaps !== 'string') return null;
  const lines = swaps.trim().split(/\r?\n/);
  if (lines.shift()?.trim().split(/\s+/).join(' ') !== 'Filename Type Size Used Priority') return null;
  const devices = [];
  for (const line of lines.filter(Boolean)) {
    const [rawName, type, rawSizeKb, rawUsedKb, rawPriority, ...extra] = line.trim().split(/\s+/);
    const sizeKb = Number(rawSizeKb);
    const usedKb = Number(rawUsedKb);
    const priority = Number(rawPriority);
    const name = path.basename(rawName ?? '');
    if (extra.length || !/^[A-Za-z0-9._-]{1,100}$/.test(name) ||
        !['file', 'partition'].includes(type) ||
        !Number.isSafeInteger(sizeKb) || sizeKb < 0 ||
        !Number.isSafeInteger(usedKb) || usedKb < 0 || usedKb > sizeKb ||
        !Number.isSafeInteger(priority)) {
      return null;
    }
    devices.push({
      name,
      kind: /^zram\d+$/.test(name) ? 'zram' : type,
      sizeBytes: sizeKb * 1024,
      usedBytes: usedKb * 1024,
      priority,
    });
  }
  return devices;
}

function readZramDevices() {
  let names;
  try { names = readdirSync('/sys/block').filter((name) => /^zram\d+$/.test(name)); }
  catch { return null; }
  return names.map((device) => {
    try {
      const values = readFileSync('/sys/block/' + device + '/mm_stat', 'utf8').trim().split(/\s+/).slice(0, 3).map(Number);
      if (values.length !== 3 || !values.every((value) => Number.isSafeInteger(value) && value >= 0)) {
        return { device, originalDataBytes: null, compressedBytes: null, memoryBytes: null, compressionRatio: null };
      }
      return {
        device,
        originalDataBytes: values[0],
        compressedBytes: values[1],
        memoryBytes: values[2],
        compressionRatio: values[1] > 0 ? values[0] / values[1] : null,
      };
    } catch {
      return { device, originalDataBytes: null, compressedBytes: null, memoryBytes: null, compressionRatio: null };
    }
  });
}

function readSwapTelemetry(meminfo, vmstat) {
  const swapTotalBytes = parseMeminfoBytes(meminfo, 'SwapTotal');
  const swapFreeBytes = parseMeminfoBytes(meminfo, 'SwapFree');
  return {
    swapUsedPct: swapTotalBytes === 0
      ? 0
      : Number.isSafeInteger(swapTotalBytes) && Number.isSafeInteger(swapFreeBytes) && swapFreeBytes <= swapTotalBytes
        ? 100 * (swapTotalBytes - swapFreeBytes) / swapTotalBytes
        : null,
    swapInPages: parseVmstatPages(vmstat, 'pswpin'),
    swapOutPages: parseVmstatPages(vmstat, 'pswpout'),
    swappiness: parseSwappiness(readFileSync('/proc/sys/vm/swappiness', 'utf8')),
    pageCluster: parsePageCluster(readFileSync('/proc/sys/vm/page-cluster', 'utf8')),
    swapDevices: parseSwapDevices(readFileSync('/proc/swaps', 'utf8')),
    zramDevices: readZramDevices(),
  };
}

function parsePressureAvg10(pressure, lineName) {
  const line = new RegExp(`^${lineName}\\s+([^\\n]+)$`, 'm').exec(pressure)?.[1];
  const value = line && /(?:^|\s)avg10=(\d+(?:\.\d+)?)(?:\s|$)/.exec(line)?.[1];
  return value === undefined ? null : Number(value);
}

const REQUIRED_CGROUP_MEMORY_EVENTS = Object.freeze(['low', 'high', 'max', 'oom', 'oom_kill']);
const CRITICAL_CGROUP_MEMORY_EVENTS = Object.freeze(['high', 'max', 'oom', 'oom_kill', 'oom_group_kill']);

function parseCgroupMemoryBytes(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  const bytes = Number(text);
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
}

function parseCgroupMemoryEvents(text) {
  const events = {};
  for (const line of String(text ?? '').trim().split(/\r?\n/)) {
    const match = /^(\S+)\s+(\d+)$/.exec(line.trim());
    if (!match) return null;
    const count = Number(match[2]);
    if (!Number.isSafeInteger(count) || count < 0) return null;
    events[match[1]] = count;
  }
  if (!REQUIRED_CGROUP_MEMORY_EVENTS.every((key) => Number.isSafeInteger(events[key]))) return null;
  return events;
}

function validCompileCgroupTelemetry(sample) {
  return sample &&
    Number.isSafeInteger(sample.currentBytes) && sample.currentBytes >= 0 &&
    Number.isSafeInteger(sample.highBytes) && sample.highBytes > 0 &&
    Number.isSafeInteger(sample.maxBytes) && sample.maxBytes > sample.highBytes &&
    sample.currentBytes <= sample.maxBytes &&
    REQUIRED_CGROUP_MEMORY_EVENTS.every((key) => Number.isSafeInteger(sample.events?.[key]) && sample.events[key] >= 0) &&
    Number.isFinite(sample.memoryPsiSomeAvg10) && sample.memoryPsiSomeAvg10 >= 0 &&
    Number.isFinite(sample.memoryPsiFullAvg10) && sample.memoryPsiFullAvg10 >= 0;
}

/** Global PSI is corroborated by the already-owned compile scope before freezing active work. */
export function compileExclusiveCgroupPauseReason(current, previous) {
  if (!validCompileCgroupTelemetry(current) || !validCompileCgroupTelemetry(previous) ||
      current.highBytes !== previous.highBytes || current.maxBytes !== previous.maxBytes) {
    return 'COMPILE_CGROUP_READBACK_UNKNOWN';
  }
  if (current.currentBytes >= current.maxBytes) return 'COMPILE_CGROUP_MEMORY_MAX';
  if (current.currentBytes >= current.highBytes) return 'COMPILE_CGROUP_MEMORY_HIGH';
  for (const key of CRITICAL_CGROUP_MEMORY_EVENTS) {
    if (!(key in current.events) && !(key in previous.events)) continue;
    if (!Number.isSafeInteger(previous.events[key]) || current.events[key] < previous.events[key]) {
      return 'COMPILE_CGROUP_READBACK_UNKNOWN';
    }
    if (current.events[key] > previous.events[key]) {
      return `COMPILE_CGROUP_MEMORY_${key.toUpperCase()}_EVENT`;
    }
  }
  // PSI remains observable, but a percentage alone is not a critical memory event.
  // MemoryHigh/Max, event deltas and the host RAM floor provide the pause boundary.
  return null;
}

function readCompileCgroupTelemetry(cgroup) {
  try {
    const currentBytes = parseCgroupMemoryBytes(readFileSync(path.join(cgroup, 'memory.current'), 'utf8'));
    const highBytes = parseCgroupMemoryBytes(readFileSync(path.join(cgroup, 'memory.high'), 'utf8'));
    const maxBytes = parseCgroupMemoryBytes(readFileSync(path.join(cgroup, 'memory.max'), 'utf8'));
    const events = parseCgroupMemoryEvents(readFileSync(path.join(cgroup, 'memory.events'), 'utf8'));
    const pressure = readFileSync(path.join(cgroup, 'memory.pressure'), 'utf8');
    const memoryPsiSomeAvg10 = parsePressureAvg10(pressure, 'some');
    const memoryPsiFullAvg10 = parsePressureAvg10(pressure, 'full');
    const sample = { currentBytes, highBytes, maxBytes, events, memoryPsiSomeAvg10, memoryPsiFullAvg10 };
    return validCompileCgroupTelemetry(sample) ? sample : null;
  } catch {
    return null;
  }
}

function readCompileTelemetry() {
  const cpuStat = readFileSync('/proc/stat', 'utf8');
  const meminfo = readFileSync('/proc/meminfo', 'utf8');
  const vmstat = readFileSync('/proc/vmstat', 'utf8');
  const pressure = readFileSync('/proc/pressure/memory', 'utf8');
  const thermal = readLocalThermalSample({ requireGpu: true });
  const totalBytes = parseMeminfoBytes(meminfo, 'MemTotal');
  const availableBytes = parseMeminfoBytes(meminfo, 'MemAvailable');
  const swap = readSwapTelemetry(meminfo, vmstat);
  return {
    cpuStat,
    totalBytes,
    availableBytes,
    ramUsedPct: memoryUsedPct(meminfo),
    ...swap,
    memoryPsiSomeAvg10: parsePressureAvg10(pressure, 'some'),
    memoryPsiFullAvg10: parsePressureAvg10(pressure, 'full'),
    temperatureC: thermal.valid ? thermal.maxC : null,
    thermal,
  };
}

export function swapPagesPerSecond(previous, current, elapsedMs) {
  const values = [previous?.swapInPages, previous?.swapOutPages, current?.swapInPages, current?.swapOutPages];
  if (!values.every((value) => Number.isSafeInteger(value) && value >= 0) ||
      !Number.isFinite(elapsedMs) || elapsedMs <= 0) {
    return null;
  }
  const pages = Math.max(0, current.swapInPages - previous.swapInPages) +
    Math.max(0, current.swapOutPages - previous.swapOutPages);
  return pages * 1000 / elapsedMs;
}

function processInventory() {
  const result = safeRun('ps', ['-eo', 'pid=,user=,comm=,rss=,%cpu=,stat=', '--sort=-%cpu'], 3000);
  if (result.status !== 0 || typeof result.stdout !== 'string') return null;
  return result.stdout.trim().split(/\r?\n/).filter(Boolean).slice(0, 8).map((line) => {
    const [pid, user, command, rss, cpu, state] = line.trim().split(/\s+/);
    return {
      pid: /^\d+$/.test(pid ?? '') ? Number(pid) : null,
      user: /^[A-Za-z0-9_.+-]{1,32}$/.test(user ?? '') ? user : 'UNKNOWN',
      command: /^[A-Za-z0-9_.+-]{1,40}$/.test(command ?? '') ? command : 'UNKNOWN',
      rssMiB: Number.isSafeInteger(Number(rss)) ? Math.round(Number(rss) / 1024) : null,
      cpuPct: Number.isFinite(Number(cpu)) ? Number(cpu) : null,
      state: /^[A-Za-z<+]+$/.test(state ?? '') ? state : 'UNKNOWN',
    };
  });
}

function ollamaInventory() {
  if (!executable('ollama')) return [];
  const result = safeRun('ollama', ['ps'], 3000);
  if (result.status !== 0 || typeof result.stdout !== 'string') return null;
  const rows = result.stdout.trim().split(/\r?\n/).slice(1).filter(Boolean);
  return rows.map((row) => {
    const name = row.trim().split(/\s+/)[0] ?? '';
    return /^[A-Za-z0-9._:/-]{1,100}$/.test(name) ? name : 'UNKNOWN_MODEL_NAME';
  });
}

function cgroupPathFor(unit, systemctl) {
  const result = safeRun(systemctl, ['--user', 'show', unit, '-p', 'ControlGroup', '--value']);
  if (result.status !== 0 || !result.stdout?.trim()) return null;
  const relative = result.stdout.trim();
  if (!relative.startsWith('/user.slice/') || relative.includes('..') || path.posix.basename(relative) !== unit) return null;
  return path.join('/sys/fs/cgroup', relative);
}

function processIsInOwnedScope(pid, relative) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1];
    const groups = readFileSync(`/proc/${pid}/cgroup`, 'utf8').split(/\r?\n/);
    return uid !== undefined && Number(uid) === process.getuid() &&
      groups.some((line) => line.startsWith('0::') && line.slice(3) === relative);
  } catch { return false; }
}

function applyUnitCpuAffinity(unit, cpuList, systemctl, taskset) {
  const cgroup = cgroupPathFor(unit, systemctl);
  if (!cgroup || !taskset || !parseCpuList(cpuList).length) return { ok: false, reason: 'SCOPE_OR_CPUSET_UNKNOWN' };
  let pids;
  try {
    pids = readFileSync(path.join(cgroup, 'cgroup.procs'), 'utf8').trim().split(/\s+/).filter(Boolean).map(Number);
  } catch { return { ok: false, reason: 'SCOPE_PROCESS_READBACK_UNKNOWN' }; }
  const relative = cgroup.slice('/sys/fs/cgroup'.length);
  if (!pids.length || pids.length > 256 || pids.some((pid) => !Number.isSafeInteger(pid) || pid < 1 || !processIsInOwnedScope(pid, relative))) {
    return { ok: false, reason: 'SCOPE_PROCESS_OWNERSHIP_UNKNOWN' };
  }
  for (const pid of pids) {
    const changed = safeRun(taskset, ['-a', '-p', '-c', cpuList, String(pid)], 3000);
    if (changed.status !== 0) return { ok: false, reason: 'CPU_AFFINITY_WRITE_FAILED' };
    try {
      const tids = readdirSync(`/proc/${pid}/task`).filter((tid) => /^\d+$/.test(tid));
      if (!tids.length || tids.length > 512 || tids.some((tid) => {
        const status = readFileSync(`/proc/${pid}/task/${tid}/status`, 'utf8');
        const current = /^Cpus_allowed_list:\s*(\S+)/m.exec(status)?.[1];
        return current === undefined || parseCpuList(current).join(',') !== parseCpuList(cpuList).join(',');
      })) return { ok: false, reason: 'CPU_AFFINITY_READBACK_FAILED' };
    } catch { return { ok: false, reason: 'CPU_AFFINITY_READBACK_FAILED' }; }
  }
  return { ok: true, cpuList, processCount: pids.length, method: 'CPU_AFFINITY' };
}

function freezeUnit(unit, action, systemctl) {
  const result = safeRun(systemctl, ['--user', action, unit]);
  return result.status === 0;
}

export function cgroupHasFrozenState(events, expectedFrozen) {
  return typeof events === 'string' &&
    new RegExp(`^frozen\\s+${expectedFrozen ? '1' : '0'}$`, 'm').test(events);
}

export function cgroupHasPopulatedState(events, expectedPopulated) {
  return typeof events === 'string' &&
    new RegExp(`^populated\\s+${expectedPopulated ? '1' : '0'}$`, 'm').test(events);
}

export async function confirmCgroupTransition(expectedFrozen, command, readEvents, delay = sleep) {
  try {
    if (!await command()) return false;
  } catch { return false; }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      if (cgroupHasFrozenState(await readEvents(), expectedFrozen)) return true;
    } catch { return false; }
    if (attempt < 9) await delay(100);
  }
  return false;
}

export async function taskEndedBeforeControlFailure(isEnded, delay = sleep) {
  if (typeof isEnded !== 'function') return false;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (isEnded()) return true;
    await delay(50);
  }
  return isEnded();
}

async function setUnitFrozen(unit, expectedFrozen, systemctl) {
  let cgroup = null;
  return confirmCgroupTransition(expectedFrozen, () => {
    if (!freezeUnit(unit, expectedFrozen ? 'freeze' : 'thaw', systemctl)) return false;
    cgroup = cgroupPathFor(unit, systemctl);
    return cgroup !== null;
  }, () => readFileSync(path.join(cgroup, 'cgroup.events'), 'utf8'));
}

function resourceScopeHasEnded(unit, systemctl) {
  const cgroup = cgroupPathFor(unit, systemctl);
  if (cgroup) {
    try { return cgroupHasPopulatedState(readFileSync(path.join(cgroup, 'cgroup.events'), 'utf8'), false); }
    catch { return false; }
  }
  const state = safeRun(systemctl, ['--user', 'show', unit, '-p', 'ActiveState', '--value']);
  return state.status === 0 && state.stdout?.trim() === 'inactive';
}

async function verifyControls({ systemdRun, systemctl, chrt, taskset, nice, ionice, cpu }) {
  const unit = `nostromo-resource-probe-${process.pid}-${Date.now()}.scope`;
  const probe = spawn(systemdRun, [
    '--user', '--scope', `--unit=${unit}`, '-p', 'MemoryHigh=512M', '--',
    chrt, '--idle', '0', taskset, '--cpu-list', String(cpu), nice, '-n', '19',
    ionice, '-c', '3', '/usr/bin/sleep', '3',
  ], { stdio: 'ignore', env: process.env });
  let closed = null;
  let spawnError = null;
  probe.once('error', (error) => { spawnError = error; });
  probe.once('close', (code, signal) => { closed = { code, signal }; });

  try {
    let cgroup = null;
    for (let attempt = 0; attempt < 20 && !cgroup && !closed; attempt += 1) {
      await sleep(100);
      cgroup = cgroupPathFor(unit, systemctl);
    }
    if (spawnError || !cgroup) return false;
    let memoryHigh;
    try { memoryHigh = readFileSync(path.join(cgroup, 'memory.high'), 'utf8').trim(); }
    catch { return false; }
    if (memoryHigh !== String(512 * 1024 * 1024)) return false;

    if (!freezeUnit(unit, 'freeze', systemctl)) return false;
    await sleep(100);
    const events = readFileSync(path.join(cgroup, 'cgroup.events'), 'utf8');
    if (!/^frozen\s+1$/m.test(events)) return false;
    if (!freezeUnit(unit, 'thaw', systemctl)) return false;
    await sleep(100);
    const thawed = readFileSync(path.join(cgroup, 'cgroup.events'), 'utf8');
    if (!/^frozen\s+0$/m.test(thawed)) return false;

    while (!closed && !spawnError) await sleep(100);
    return !spawnError && closed?.code === 0;
  } catch {
    return false;
  } finally {
    // The probe is only a sleeping child. If an earlier check failed, resume it
    // and let it exit naturally; never signal or kill it.
    freezeUnit(unit, 'thaw', systemctl);
  }
}

async function waitForAdmission() {
  let previous;
  try { previous = procSnapshot(); }
  catch { throw new Error('RESOURCE_READBACK_UNKNOWN: no se pudo leer /proc'); }
  let stableSamples = 0;
  let lastNotice = 0;
  while (stableSamples < RESOURCE_LIMITS.admissionStableSamples) {
    await sleep(RESOURCE_LIMITS.sampleWindowMs);
    let current;
    try { current = procSnapshot(); }
    catch { throw new Error('RESOURCE_READBACK_UNKNOWN: /proc dejó de estar disponible'); }
    const sample = measure(previous, current);
    previous = current;
    if (!finitePct(sample.cpuUsedPct) || !finitePct(sample.ramUsedPct) || !Number.isFinite(sample.temperatureC)) {
      throw new Error('RESOURCE_READBACK_UNKNOWN: CPU, RAM o temperatura no verificables');
    }
    stableSamples = resourceSampleIsAdmissible(sample) ? stableSamples + 1 : 0;
    if (stableSamples >= RESOURCE_LIMITS.admissionStableSamples) {
      return { sample, stat: current.cpu };
    }
    if (Date.now() - lastNotice >= 15_000) {
      console.error(`[NOSTROMO_RESOURCE] esperando margen de RAM/temperatura; CPU=${sample.cpuUsedPct.toFixed(1)}% RAM=${sample.ramUsedPct.toFixed(1)}%; la CPU se regula gradualmente y la memoria debe quedar en ≤70% durante 30 s.`);
      lastNotice = Date.now();
    }
  }
  throw new Error('RESOURCE_READBACK_UNKNOWN');
}

function compileSampleSummary(sample) {
  const gib = (value) => Number.isFinite(value) ? `${(value / GIB).toFixed(1)} GiB` : 'UNKNOWN';
  const cpuTemp = Number.isFinite(sample.thermal?.cpuC) ? `${sample.thermal.cpuC.toFixed(1)} C` : 'UNKNOWN';
  const gpuTemp = Number.isFinite(sample.thermal?.gpuC) ? `${sample.thermal.gpuC.toFixed(1)} C` : 'UNKNOWN';
  const cgroup = sample.compileCgroup;
  const cgroupSummary = cgroup
    ? ` cgroup-memory=${gib(cgroup.currentBytes)}/${gib(cgroup.highBytes)}/${gib(cgroup.maxBytes)} cgroup-PSI=${cgroup.memoryPsiSomeAvg10.toFixed(2)}/${cgroup.memoryPsiFullAvg10.toFixed(2)}`
    : Object.hasOwn(sample, 'compileCgroup') ? ' cgroup=UNKNOWN' : '';
  return `CPU=${formatResourcePct(sample.cpuUsedPct)} RAM=${formatResourcePct(sample.ramUsedPct)} available=${gib(sample.availableBytes)} swap=${formatResourcePct(sample.swapUsedPct)} swap-active=${Number.isFinite(sample.swapPagesPerSecond) ? `${Math.round(sample.swapPagesPerSecond)} pages/s` : 'UNKNOWN'} temp-max=${Number.isFinite(sample.temperatureC) ? `${sample.temperatureC.toFixed(1)} C` : 'UNKNOWN'} cpu-sensor=${cpuTemp} gpu-sensor=${gpuTemp} PSI-memory=${Number.isFinite(sample.memoryPsiSomeAvg10) ? sample.memoryPsiSomeAvg10.toFixed(2) : 'UNKNOWN'}/${Number.isFinite(sample.memoryPsiFullAvg10) ? sample.memoryPsiFullAvg10.toFixed(2) : 'UNKNOWN'}${cgroupSummary}`;
}

async function waitForCompileAdmission(initialSample) {
  let previous = initialSample;
  previous.swapPagesPerSecond = 0;
  previous.cpuUsedPct = null;
  let stableSamples = 0;
  let lastNotice = 0;
  const deadline = Date.now() + COMPILE_EXCLUSIVE_LIMITS.admissionTimeoutMs;
  while (Date.now() < deadline) {
    await sleep(COMPILE_EXCLUSIVE_LIMITS.sampleWindowMs);
    const observedAt = Date.now();
    let current;
    try { current = readCompileTelemetry(); }
    catch { current = {}; }
    current.swapPagesPerSecond = swapPagesPerSecond(previous, current, observedAt - (previous.observedAt ?? observedAt - 1000));
    current.cpuUsedPct = cpuUsedPct(previous.cpuStat, current.cpuStat);
    current.observedAt = observedAt;
    stableSamples = compileExclusiveSampleIsAdmissible(current) ? stableSamples + 1 : 0;
    if (stableSamples >= COMPILE_EXCLUSIVE_LIMITS.stableSamples) return current;
    if (Date.now() - lastNotice >= 15_000) {
      const reason = compileExclusivePauseReason(current) ?? 'WAITING_FOR_ADMISSION_MARGIN';
      console.error(`[NOSTROMO_RESOURCE] compile-exclusive preflight ${reason}; ${compileSampleSummary(current)}. CPU no bloquea esta admisión.`);
      lastNotice = Date.now();
    }
    previous = current;
  }
  throw new Error('COMPILE_EXCLUSIVE_ADMISSION_TIMEOUT');
}

async function waitForCompileCgroup(unit, systemctl, expectedMemoryHigh, expectedMemoryMax, hasEnded) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const cgroup = cgroupPathFor(unit, systemctl);
    if (cgroup) {
      try {
        const effectiveMemoryHigh = readFileSync(path.join(cgroup, 'memory.high'), 'utf8').trim();
        const effectiveMemoryMax = readFileSync(path.join(cgroup, 'memory.max'), 'utf8').trim();
        return effectiveMemoryHigh === String(expectedMemoryHigh) &&
          effectiveMemoryMax === String(expectedMemoryMax) ? cgroup : null;
      } catch { return null; }
    }
    if (hasEnded()) return true;
    await sleep(100);
  }
  return null;
}

function signalOwnedCompileScope(unit, systemctl, signal = 'SIGINT') {
  const result = safeRun(systemctl, ['--user', 'kill', '-s', signal, unit]);
  return result.status === 0;
}

async function waitForChildClose(isDone, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!isDone() && Date.now() < deadline) await sleep(100);
  return isDone();
}

async function runCompileExclusive(command, bins) {
  const fullCpuList = readAllowedCpuList();
  if (!fullCpuList) throw new Error('COMPILE_EXCLUSIVE_CPU_AFFINITY_UNKNOWN');
  const processes = processInventory();
  const ollamaModels = ollamaInventory();
  if (!processes || !ollamaModels) {
    throw new Error('COMPILE_EXCLUSIVE_PREFLIGHT_PROCESS_OR_OLLAMA_UNKNOWN');
  }
  let initialSample;
  try { initialSample = readCompileTelemetry(); }
  catch { throw new Error('COMPILE_EXCLUSIVE_PREFLIGHT_TELEMETRY_UNKNOWN'); }
  initialSample.swapPagesPerSecond = 0;
  initialSample.cpuUsedPct = null;
  initialSample.observedAt = Date.now();
  console.error(`[NOSTROMO_RESOURCE] preflight compile-exclusive ${compileSampleSummary(initialSample)}; top-processes=${JSON.stringify(processes)}; Ollama-loaded=${JSON.stringify(ollamaModels)}.`);
  if (ollamaModels.length > 0) {
    console.error('[NOSTROMO_RESOURCE] hay modelos locales cargados; no se descargan automáticamente para evitar interrumpir una inferencia. Verifica que estén inactivos antes de reintentar.');
    throw new Error('COMPILE_EXCLUSIVE_OLLAMA_MODEL_LOADED');
  }

  const admitted = await waitForCompileAdmission(initialSample);
  const finalProcesses = processInventory();
  const finalOllamaModels = ollamaInventory();
  if (!finalProcesses || !finalOllamaModels) {
    throw new Error('COMPILE_EXCLUSIVE_FINAL_PREFLIGHT_UNKNOWN');
  }
  if (finalOllamaModels.length > 0) {
    console.error('[NOSTROMO_RESOURCE] Ollama cargó un modelo durante el preflight; no se inicia la compilación.');
    throw new Error('COMPILE_EXCLUSIVE_OLLAMA_MODEL_LOADED');
  }
  console.error(`[NOSTROMO_RESOURCE] preflight final verificado; top-processes=${JSON.stringify(finalProcesses)}; Ollama-loaded=${JSON.stringify(finalOllamaModels)}.`);
  const memoryHigh = compileExclusiveMemoryHighBytes(admitted);
  const memoryMax = compileExclusiveMemoryMaxBytes(admitted);
  if (!memoryHigh || !memoryMax || memoryHigh >= memoryMax) {
    throw new Error('COMPILE_EXCLUSIVE_MEMORY_BUDGET_UNKNOWN');
  }
  const jobs = compileExclusiveParallelism(admitted);
  const unit = `nostromo-work-${process.pid}-${Date.now()}.scope`;
  const description = `NOSTROMO resource runner:${process.pid}:compile-exclusive`;
  const env = {
    ...process.env,
    NOSTROMO_RESOURCE_GOVERNED: '1',
    NOSTROMO_RESOURCE_LOCKED: '1',
    NOSTROMO_RESOURCE_PROFILE: 'compile-exclusive',
    NOSTROMO_RESOURCE_RUN_UNIT: unit,
    NOSTROMO_RESOURCE_LOCK_OWNER_PID: String(process.env.NOSTROMO_RESOURCE_LOCK_OWNER_PID ?? process.pid),
    MAKEFLAGS: `-j${jobs}`,
    CMAKE_BUILD_PARALLEL_LEVEL: String(jobs),
    CARGO_BUILD_JOBS: String(jobs),
    OMP_NUM_THREADS: String(jobs),
    npm_config_maxsockets: '1',
    npm_config_jobs: String(jobs),
  };
  const runArgs = [
    '--user', '--scope', `--unit=${unit}`, '-p', `Description=${description}`, '-p', `MemoryHigh=${memoryHigh}`,
    '-p', `MemoryMax=${memoryMax}`, '--', ...command,
  ];
  console.error(`[NOSTROMO_RESOURCE] inicia una operación exclusiva: CPU hasta 100%, hasta ${jobs} trabajos paralelos, MemoryHigh=${memoryHigh} y MemoryMax=${memoryMax} bytes; temperatura ${THERMAL_POLICY.admissionC}/${THERMAL_POLICY.derateC}/${THERMAL_POLICY.pauseC} C; afinidad CPU se reduce desde ${THERMAL_POLICY.derateC} C.`);
  const child = spawn(bins['systemd-run'], runArgs, { stdio: 'inherit', env });
  let done = false;
  let resultCode = 1;
  child.once('error', () => { done = true; resultCode = 1; });
  child.once('close', (code, signal) => {
    done = true;
    resultCode = Number.isInteger(code) ? code : signal ? 128 : 1;
  });

  let cgroup = null;
  let previousCompileCgroup = null;
  let frozen = false;
  let pausedAt = null;
  let resumeSamples = 0;
  let lastStatus = Date.now();
  let activeCpuList = fullCpuList;
  let previous = admitted;
  let previousAt = admitted.observedAt;
  const onSignal = (signal) => {
    if (frozen) {
      freezeUnit(unit, 'thaw', bins.systemctl);
      frozen = false;
    }
    signalOwnedCompileScope(unit, bins.systemctl, signal);
  };
  const onInterrupt = () => onSignal('SIGINT');
  const onTerminate = () => onSignal('SIGTERM');
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onTerminate);
  try {
    cgroup = await waitForCompileCgroup(unit, bins.systemctl, memoryHigh, memoryMax, () => done);
    if (!cgroup && !done) {
      signalOwnedCompileScope(unit, bins.systemctl);
      await waitForChildClose(() => done);
      throw new Error('COMPILE_EXCLUSIVE_CGROUP_READBACK_FAILED');
    }
    if (typeof cgroup === 'string') {
      previousCompileCgroup = readCompileCgroupTelemetry(cgroup);
      if (!previousCompileCgroup) {
        signalOwnedCompileScope(unit, bins.systemctl);
        await waitForChildClose(() => done);
        throw new Error('COMPILE_EXCLUSIVE_CGROUP_TELEMETRY_READBACK_FAILED');
      }
    }
    while (!done) {
      await sleep(COMPILE_EXCLUSIVE_LIMITS.sampleWindowMs);
      if (done) break;
      const observedAt = Date.now();
      let current;
      try { current = readCompileTelemetry(); }
      catch { current = {}; }
      current.swapPagesPerSecond = swapPagesPerSecond(previous, current, observedAt - previousAt);
      current.cpuUsedPct = cpuUsedPct(previous.cpuStat, current.cpuStat);
      current.observedAt = observedAt;
      current.compileCgroup = cgroup === true ? null : readCompileCgroupTelemetry(cgroup);
      current.previousCompileCgroup = previousCompileCgroup;
      const pauseReason = compileExclusivePauseReason(current);
      // systemd removes an exited scope's cgroup before Node necessarily
      // delivers the child's close event. Give that completion event one
      // bounded turn; a still-running child remains fail-closed below.
      if (pauseReason === 'COMPILE_CGROUP_READBACK_UNKNOWN' && !current.compileCgroup &&
          await waitForChildClose(() => done, 250)) break;
      if (pauseReason && !frozen) {
        frozen = await setUnitFrozen(unit, true, bins.systemctl);
        if (!frozen) {
          signalOwnedCompileScope(unit, bins.systemctl);
          throw new Error(`COMPILE_EXCLUSIVE_CONTROL_LOST:${pauseReason}`);
        }
        pausedAt = observedAt;
        resumeSamples = 0;
        console.error(`[NOSTROMO_RESOURCE] pausa compile-exclusive por ${pauseReason}; ${compileSampleSummary(current)}.`);
      }
      if (frozen) {
        if (observedAt - pausedAt >= COMPILE_EXCLUSIVE_LIMITS.pausedTimeoutMs) {
          signalOwnedCompileScope(unit, bins.systemctl);
          await waitForChildClose(() => done);
          throw new Error('COMPILE_EXCLUSIVE_SAFETY_PAUSE_TIMEOUT');
        }
        resumeSamples = compileExclusiveSampleAllowsResume(current) ? resumeSamples + 1 : 0;
        if (resumeSamples >= COMPILE_EXCLUSIVE_LIMITS.stableSamples) {
          const restored = applyUnitCpuAffinity(unit, fullCpuList, bins.systemctl, bins.taskset);
          if (!restored.ok) {
            signalOwnedCompileScope(unit, bins.systemctl);
            await waitForChildClose(() => done);
            throw new Error(`COMPILE_EXCLUSIVE_AFFINITY_RESTORE_FAILED:${restored.reason}`);
          }
          activeCpuList = fullCpuList;
          if (!await setUnitFrozen(unit, false, bins.systemctl)) {
            signalOwnedCompileScope(unit, bins.systemctl);
            await waitForChildClose(() => done);
            throw new Error('COMPILE_EXCLUSIVE_RESUME_READBACK_FAILED');
          }
          frozen = false;
          pausedAt = null;
          resumeSamples = 0;
          console.error(`[NOSTROMO_RESOURCE] recuperación confirmada; se reanuda compile-exclusive. ${compileSampleSummary(current)}.`);
        }
      } else if (Number.isFinite(current.temperatureC)) {
        const ratio = thermalCpuBudgetRatio(current.temperatureC);
        const desiredCpuList = cpuListForBudget(fullCpuList, ratio);
        if (desiredCpuList && desiredCpuList !== activeCpuList) {
          const reduced = applyUnitCpuAffinity(unit, desiredCpuList, bins.systemctl, bins.taskset);
          if (!reduced.ok) {
            frozen = await setUnitFrozen(unit, true, bins.systemctl);
            if (!frozen) {
              signalOwnedCompileScope(unit, bins.systemctl);
              await waitForChildClose(() => done);
              throw new Error(`COMPILE_EXCLUSIVE_AFFINITY_CONTROL_LOST:${reduced.reason}`);
            }
            pausedAt = observedAt;
            resumeSamples = 0;
            console.error(`[NOSTROMO_RESOURCE] pausa de seguridad por pérdida de control de afinidad: ${reduced.reason}.`);
          } else {
            activeCpuList = desiredCpuList;
            console.error(`[NOSTROMO_RESOURCE] regulación térmica compile-exclusive: afinidad CPU=${activeCpuList}; ${compileSampleSummary(current)}.`);
          }
        }
      }
      if (!frozen && Date.now() - lastStatus >= 60_000) {
        console.error(`[NOSTROMO_RESOURCE] compile-exclusive en curso; ${compileSampleSummary(current)}.`);
        lastStatus = Date.now();
      }
      previous = current;
      previousAt = observedAt;
      if (current.compileCgroup) previousCompileCgroup = current.compileCgroup;
    }
  } finally {
    process.removeListener('SIGINT', onInterrupt);
    process.removeListener('SIGTERM', onTerminate);
    if (frozen) {
      freezeUnit(unit, 'thaw', bins.systemctl);
      frozen = false;
    }
    if (!done && cgroup) {
      signalOwnedCompileScope(unit, bins.systemctl);
      await waitForChildClose(() => done);
    }
  }
  console.error(`[NOSTROMO_RESOURCE] fin compile-exclusive unit=${unit} exit=${resultCode}; RAM y temperatura protegidas; perfil normal queda como predeterminado.`);
  return resultCode;
}

async function runCommand(command, env = process.env) {
  return await new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), { stdio: 'inherit', env });
    child.once('error', () => resolve(1));
    child.once('close', (code, signal) => resolve(Number.isInteger(code) ? code : signal ? 128 : 1));
  });
}

async function runGoverned(command, profile = 'normal') {
  const requiredBins = profile === 'compile-exclusive'
    ? ['flock', 'systemd-run', 'systemctl', 'taskset', 'ps', 'ollama']
    : ['flock', 'systemd-run', 'systemctl', 'chrt', 'taskset', 'nice', 'ionice'];
  const bins = Object.fromEntries(requiredBins
    .map((name) => [name, executable(name)]));
  const missing = Object.entries(bins).filter(([, value]) => !value).map(([name]) => name);
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (missing.length || !runtimeDir || !path.isAbsolute(runtimeDir) || !existsSync(runtimeDir)) {
    throw new Error(`RESOURCE_CONTROL_UNAVAILABLE: faltan controles de usuario (${missing.join(', ') || 'XDG_RUNTIME_DIR'}).`);
  }
  if (profile === 'compile-exclusive') return runCompileExclusive(command, bins);
  const cpu = readAllowedCpu();
  const cpuList = readAllowedCpuList();
  if (cpu === null || !cpuList) throw new Error('RESOURCE_CONTROL_UNAVAILABLE: no se pudo fijar afinidad CPU.');

  console.error('[NOSTROMO_RESOURCE] sin iniciar trabajo; midiendo hasta 30 s de margen estable.');
  const admitted = await waitForAdmission();
  if (!await verifyControls({
    systemdRun: bins['systemd-run'],
    systemctl: bins.systemctl,
    chrt: bins.chrt,
    taskset: bins.taskset,
    nice: bins.nice,
    ionice: bins.ionice,
    cpu,
  })) {
    throw new Error('RESOURCE_CONTROL_UNAVAILABLE: MemoryHigh/freeze no pasaron lectura de vuelta.');
  }

  const unit = `nostromo-work-${process.pid}-${Date.now()}.scope`;
  const env = {
    ...process.env,
    NOSTROMO_RESOURCE_GOVERNED: '1',
    NOSTROMO_RESOURCE_LOCKED: '1',
    NOSTROMO_RESOURCE_PROFILE: 'normal',
    NOSTROMO_RESOURCE_RUN_UNIT: unit,
    NOSTROMO_RESOURCE_LOCK_OWNER_PID: String(process.env.NOSTROMO_RESOURCE_LOCK_OWNER_PID ?? process.pid),
    MAKEFLAGS: '-j1',
    CMAKE_BUILD_PARALLEL_LEVEL: '1',
    CARGO_BUILD_JOBS: '1',
    OMP_NUM_THREADS: '1',
    npm_config_maxsockets: '1',
    npm_config_jobs: '1',
  };
  const runArgs = [
    '--user', '--scope', `--unit=${unit}`, '-p', `Description=NOSTROMO resource runner:${process.env.NOSTROMO_RESOURCE_LOCK_OWNER_PID}:normal`,
    '-p', `MemoryHigh=${RESOURCE_LIMITS.memoryHigh}`, '--',
    bins.chrt, '--idle', '0', bins.taskset, '--cpu-list', cpuList, bins.nice, '-n', '19',
    bins.ionice, '-c', '3', ...command,
  ];
  const child = spawn(bins['systemd-run'], runArgs, { stdio: 'inherit', env });
  let done = false;
  let resultCode = 1;
  child.once('error', () => { done = true; resultCode = 1; });
  child.once('close', (code, signal) => {
    done = true;
    resultCode = Number.isInteger(code) ? code : signal ? 128 : 1;
  });

  let previousStat = admitted.stat;
  let sample = admitted.sample;
  let slowSamples = 0;
  let resumeSamples = 0;
  let paused = false;
  let frozen = false;
  let lastMode = '';
  let activeCpuList = cpuList;
  let peakCpu = sample.cpuUsedPct;
  let peakRam = sample.ramUsedPct;
  let peakTemp = sample.temperatureC;
  const taskHasExited = () => done || child.exitCode !== null || child.signalCode !== null;
  const taskOrScopeHasEnded = async () => {
    if (await taskEndedBeforeControlFailure(taskHasExited)) return true;
    return resourceScopeHasEnded(unit, bins.systemctl);
  };
  const readTaskExitCode = () => {
    if (Number.isInteger(child.exitCode)) resultCode = child.exitCode;
    else if (child.signalCode) resultCode = 128;
  };

  while (!done) {
    slowSamples = sample.cpuUsedPct > RESOURCE_LIMITS.slowCpuAbovePct ? slowSamples + 1 : 0;
    if (finitePct(sample.cpuUsedPct)) peakCpu = Math.max(peakCpu, sample.cpuUsedPct);
    if (finitePct(sample.ramUsedPct)) peakRam = Math.max(peakRam, sample.ramUsedPct);
    if (Number.isFinite(sample.temperatureC)) peakTemp = Math.max(peakTemp, sample.temperatureC);

    if (!paused && resourceSampleRequiresPause(sample, slowSamples)) {
      paused = true;
      resumeSamples = 0;
      console.error(`[NOSTROMO_RESOURCE] pausa de seguridad por RAM/temperatura o pérdida de telemetría; CPU=${formatResourcePct(sample.cpuUsedPct)} RAM=${formatResourcePct(sample.ramUsedPct)} temp=${formatResourcePct(sample.temperatureC)}.`);
    }
    if (paused) {
      resumeSamples = resourceSampleAllowsResume(sample) ? resumeSamples + 1 : 0;
      if (resumeSamples >= RESOURCE_LIMITS.resumeStableSamples) {
        const restored = applyUnitCpuAffinity(unit, cpuList, bins.systemctl, bins.taskset);
        if (!restored.ok) {
          console.error(`[NOSTROMO_RESOURCE] no se pudo restaurar afinidad CPU: ${restored.reason}.`);
          if (await taskOrScopeHasEnded()) {
            frozen = false;
            readTaskExitCode();
            break;
          }
          resumeSamples = 0;
        } else if (await setUnitFrozen(unit, false, bins.systemctl)) {
          frozen = false;
          paused = false;
          activeCpuList = cpuList;
          slowSamples = 0;
          resumeSamples = 0;
          console.error('[NOSTROMO_RESOURCE] recursos recuperados; afinidad completa restaurada y tarea reanudada.');
        } else {
          if (await taskOrScopeHasEnded()) {
            frozen = false;
            readTaskExitCode();
            break;
          }
          resumeSamples = 0;
          console.error('[NOSTROMO_RESOURCE] RESOURCE_CONTROL_LOST: reanudación no confirmada.');
        }
      }
    }

    if (paused) {
      if (!frozen) frozen = await setUnitFrozen(unit, true, bins.systemctl);
      if (!frozen && await taskOrScopeHasEnded()) {
        readTaskExitCode();
        break;
      }
      const mode = frozen ? 'PAUSED_SAFETY' : 'PAUSE_CONTROL_LOST';
      if (lastMode !== mode) console.error(frozen
        ? '[NOSTROMO_RESOURCE] congelación de la unidad propia confirmada por cgroup.events.'
        : '[NOSTROMO_RESOURCE] RESOURCE_CONTROL_LOST: no se pudo confirmar la pausa de seguridad.');
      lastMode = mode;
      await sleep(RESOURCE_LIMITS.sampleWindowMs);
    } else {
      const ratio = resourceCpuBudgetRatio(sample, slowSamples);
      const desiredCpuList = cpuListForBudget(cpuList, ratio);
      if (desiredCpuList && desiredCpuList !== activeCpuList) {
        const controlled = applyUnitCpuAffinity(unit, desiredCpuList, bins.systemctl, bins.taskset);
        if (!controlled.ok) {
          paused = true;
          resumeSamples = 0;
          frozen = await setUnitFrozen(unit, true, bins.systemctl);
          console.error(`[NOSTROMO_RESOURCE] control de afinidad perdido (${controlled.reason}); se activa pausa de seguridad.`);
          lastMode = 'PAUSE_CONTROL_LOST';
        } else {
          activeCpuList = desiredCpuList;
          const mode = `CPU_AFFINITY_${activeCpuList}`;
          if (lastMode !== mode) {
            console.error(`[NOSTROMO_RESOURCE] regulación continua: afinidad CPU=${activeCpuList}/${cpuList}, nice 19, SCHED_IDLE, MemoryHigh=${RESOURCE_LIMITS.memoryHigh}, temp=${formatResourcePct(sample.temperatureC)}.`);
            lastMode = mode;
          }
        }
      }
      if (!paused && lastMode === '') {
        console.error(`[NOSTROMO_RESOURCE] ejecución continua a baja prioridad con afinidad CPU=${cpuList}; temperatura máxima de admisión=${THERMAL_POLICY.admissionC} C.`);
        lastMode = `CPU_AFFINITY_${cpuList}`;
      }
      await sleep(RESOURCE_LIMITS.sampleWindowMs);
    }

    if (done) break;
    try {
      const current = procSnapshot();
      const measured = measure({ cpu: previousStat, mem: '' }, current);
      previousStat = current.cpu;
      sample = measured;
    } catch {
      sample = { cpuUsedPct: null, ramUsedPct: null, temperatureC: null };
    }
  }

  if (frozen) freezeUnit(unit, 'thaw', bins.systemctl);
  console.error(`[NOSTROMO_RESOURCE] fin unit=${unit} exit=${resultCode} cpu_max=${peakCpu.toFixed(1)}% ram_max=${peakRam.toFixed(1)}% temp_max=${peakTemp.toFixed(1)} C; perfil NORMAL restaurado.`);
  return resultCode;
}

async function snapshot() {
  const before = procSnapshot();
  const beforeSwap = readSwapTelemetry(before.mem, readFileSync('/proc/vmstat', 'utf8'));
  const beforeAt = Date.now();
  await sleep(RESOURCE_LIMITS.sampleWindowMs);
  const after = procSnapshot();
  const afterAt = Date.now();
  const swap = readSwapTelemetry(after.mem, readFileSync('/proc/vmstat', 'utf8'));
  return {
    schema: 'nostromo.resource-runner.snapshot.v1',
    observedAt: new Date().toISOString(),
    cpuUsedPct: cpuUsedPct(before.cpu, after.cpu),
    ramUsedPct: memoryUsedPct(after.mem),
    temperatureC: after.temperatureC,
    thermal: after.thermal,
    thermalPolicy: THERMAL_POLICY,
    logicalCpus: os.cpus().length,
    ...swap,
    swapPagesPerSecond: swapPagesPerSecond(beforeSwap, swap, afterAt - beforeAt),
    authority: false,
  };
}

function resourceRunnerLockPath() {
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  return runtimeDir && path.isAbsolute(runtimeDir) && existsSync(runtimeDir)
    ? path.join(runtimeDir, 'nostromo-resource-runner.lock')
    : null;
}

/** Prove the locked wrapper process still owns this lock through /proc, not a CLI/env hint. */
function resourceLockOwnerStatus(lockPath, pid) {
  if (!lockPath || !Number.isSafeInteger(pid) || pid < 1) return 'LOCK_IDENTITY_UNKNOWN';
  let args;
  let descriptors;
  try {
    args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    descriptors = readdirSync(`/proc/${pid}/fd`);
  } catch { return 'PROC_LOCK_READBACK_FAILED'; }
  if (!args.includes(fileURLToPath(import.meta.url))) return 'RUNNER_PROCESS_UNVERIFIED';
  if (!args.includes('--locked')) return 'LOCK_ARGUMENT_UNVERIFIED';
  const expectedPath = path.resolve(lockPath);
  let matchingDescriptor = false;
  for (const descriptor of descriptors) {
    try {
      const descriptorPath = readlinkSync(`/proc/${pid}/fd/${descriptor}`);
      if (path.resolve(descriptorPath) !== expectedPath) continue;
      matchingDescriptor = true;
      const info = readFileSync(`/proc/${pid}/fdinfo/${descriptor}`, 'utf8');
      if (/^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\b/m.test(info)) return 'OWNED';
    } catch { /* a short-lived descriptor can disappear while /proc is enumerated */ }
  }
  return matchingDescriptor ? 'LOCK_RECORD_UNVERIFIED' : 'LOCK_DESCRIPTOR_UNVERIFIED';
}

function resourceLockIsHeldByOwner(lockPath, pid) {
  return resourceLockOwnerStatus(lockPath, pid) === 'OWNED';
}

function systemdUnitProperty(unit, property, systemctl) {
  const result = safeRun(systemctl, ['--user', 'show', unit, '-p', property, '--value']);
  return result.status === 0 && typeof result.stdout === 'string' ? result.stdout.trim() : null;
}

function currentProcessIsInNostromoScope() {
  try {
    const currentPath = cgroup2Path(readFileSync('/proc/self/cgroup', 'utf8'));
    return currentPath?.split('/').some((entry) => /^nostromo-work-\d+-\d+\.scope$/.test(entry)) === true;
  } catch { return false; }
}

function readInheritedResourceScope(requestedProfile) {
  const env = process.env;
  if (env.NOSTROMO_RESOURCE_GOVERNED !== '1' && !env.NOSTROMO_RESOURCE_RUN_UNIT) {
    return { state: 'NONE' };
  }
  const unit = env.NOSTROMO_RESOURCE_RUN_UNIT;
  const ownerPid = Number(env.NOSTROMO_RESOURCE_LOCK_OWNER_PID);
  const unitMatch = /^nostromo-work-([1-9]\d*)-(\d+)\.scope$/.exec(String(unit ?? ''));
  const runtimeLock = resourceRunnerLockPath();
  const systemctl = executable('systemctl');
  if (!unitMatch || unitMatch[1] !== String(ownerPid) || !runtimeLock || !systemctl) {
    return { state: 'INVALID', reason: 'RESOURCE_SCOPE_IDENTITY_INVALID' };
  }
  const controlGroup = systemdUnitProperty(unit, 'ControlGroup', systemctl);
  const activeState = systemdUnitProperty(unit, 'ActiveState', systemctl);
  const description = systemdUnitProperty(unit, 'Description', systemctl);
  const scopeCgroup = cgroupPathFor(unit, systemctl);
  if (!controlGroup || !scopeCgroup) return { state: 'INVALID', reason: 'RESOURCE_SCOPE_READBACK_UNKNOWN' };
  let memoryHigh;
  let memoryMax;
  let membership;
  try {
    membership = readFileSync('/proc/self/cgroup', 'utf8');
    memoryHigh = readFileSync(path.join(scopeCgroup, 'memory.high'), 'utf8').trim();
    memoryMax = readFileSync(path.join(scopeCgroup, 'memory.max'), 'utf8').trim();
  } catch { return { state: 'INVALID', reason: 'RESOURCE_SCOPE_READBACK_UNKNOWN' }; }
  const validation = validateInheritedResourceScope({
    env,
    membership,
    controlGroup,
    activeState,
    description,
    lockOwnerVerified: resourceLockIsHeldByOwner(runtimeLock, ownerPid),
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    memoryHigh,
    memoryMax,
  });
  if (!validation.ok) return { state: 'INVALID', reason: validation.reason };
  if (validation.profile === 'normal' && requestedProfile === 'compile-exclusive') {
    return { state: 'INVALID', reason: 'NESTED_RESOURCE_PROFILE_ESCALATION' };
  }
  return { state: 'VERIFIED', ...validation };
}

function startLocked(argv) {
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (!runtimeDir || !path.isAbsolute(runtimeDir) || !existsSync(runtimeDir)) {
    throw new Error('RESOURCE_LOCK_UNAVAILABLE: XDG_RUNTIME_DIR no está disponible.');
  }
  const flock = executable('flock');
  if (!flock) throw new Error('RESOURCE_LOCK_UNAVAILABLE: flock no está instalado.');
  const lockPath = path.join(runtimeDir, 'nostromo-resource-runner.lock');
  const env = { ...process.env };
  delete env.NOSTROMO_RESOURCE_GOVERNED;
  delete env.NOSTROMO_RESOURCE_PROFILE;
  delete env.NOSTROMO_RESOURCE_RUN_UNIT;
  delete env.NOSTROMO_RESOURCE_LOCK_OWNER_PID;
  env.NOSTROMO_RESOURCE_LOCKED = '1';
  const result = spawnSync(flock, [
    '--exclusive', '--wait', '86400', lockPath, process.execPath,
    fileURLToPath(import.meta.url), '--locked', ...argv,
  ], {
    stdio: 'inherit',
    env,
  });
  if (result.error) throw new Error('RESOURCE_LOCK_UNAVAILABLE: no se pudo adquirir el lock del runner.');
  return Number.isInteger(result.status) ? result.status : 1;
}

export async function runCli(argv = process.argv.slice(2)) {
  try {
    const parsed = parseArgs(argv);
    if (parsed.snapshot) {
      process.stdout.write(`${JSON.stringify(await snapshot())}\n`);
      return 0;
    }
    for (const requiredPath of parsed.requiredPaths) {
      if (!existsSync(path.resolve(process.cwd(), requiredPath))) {
        throw new Error(`SOURCE_OR_INSTALL_TARGET_MISSING: ${requiredPath}; no se modificó ningún artefacto.`);
      }
    }
    const inherited = readInheritedResourceScope(parsed.profile);
    if (inherited.state === 'VERIFIED') {
      console.error(`[NOSTROMO_RESOURCE] scope heredado ${inherited.unit} verificado por cgroup, lock y límites efectivos; se reutiliza el presupuesto ${inherited.profile} sin adquirir otro flock.`);
      return await runCommand(parsed.command, process.env);
    }
    if (currentProcessIsInNostromoScope()) {
      throw new Error(`RESOURCE_PARENT_SCOPE_UNVERIFIED:${inherited.reason ?? 'RESOURCE_SCOPE_MARKER_MISSING'}`);
    }
    if (!parsed.locked) return startLocked(argv);
    const lockPath = resourceRunnerLockPath();
    if (process.env.NOSTROMO_RESOURCE_LOCKED !== '1') {
      throw new Error('RESOURCE_LOCK_OWNER_UNVERIFIED:LOCK_MARKER_MISSING');
    }
    if (!resourceLockIsHeldByOwner(lockPath, process.pid)) {
      throw new Error(`RESOURCE_LOCK_OWNER_UNVERIFIED:${resourceLockOwnerStatus(lockPath, process.pid)}`);
    }
    process.env.NOSTROMO_RESOURCE_LOCK_OWNER_PID = String(process.pid);
    return await runGoverned(parsed.command, parsed.profile);
  } catch (error) {
    console.error(`[NOSTROMO_RESOURCE] ${error instanceof Error ? error.message : 'ERROR'}`);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runCli();
}
