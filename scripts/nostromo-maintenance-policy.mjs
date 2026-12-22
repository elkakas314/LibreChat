/** Pure resource and cleanup decisions. Host owns measurements and all effects. */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

/** Hardware-calibrated safety thresholds for the Lenovo Z50-70. */
export const THERMAL_POLICY = Object.freeze({
  admissionC: 80,
  derateC: 85,
  pauseC: 90,
  resumeC: 78,
  cpuTjmaxC: 100,
  gpuSlowdownC: 94,
  gpuShutdownC: 99,
  sampleIntervalMs: 1000,
});

/** One policy source for the existing normal, build and local-inference profiles. */
export const RESOURCE_PROFILES = Object.freeze({
  NORMAL: Object.freeze({
    cpuTargetPct: 70, cpuReducePct: 70, cpuCriticalPct: 95,
    ramTargetPct: 60, ramDeferPct: 70, ramPausePct: 75, ramResumePct: 60,
    memoryPsiSomeThrottleAvg10: 10, memoryPsiSomeDeferAvg10: 25,
    memoryPsiFullDeferAvg10: 1, memoryPsiFullCriticalAvg10: 2,
    activeSwapThrottlePagesPerSecond: 4096, activeSwapDeferPagesPerSecond: 8192,
    memoryPsiSomeResumeAvg10: 10, memoryPsiFullResumeAvg10: 1,
    activeSwapResumePagesPerSecond: 4096,
    recoveryStableSamples: 3, recoveryStepStableSamples: 2, recoveryStepPct: 10,
  }),
  COMPILE_EXCLUSIVE: Object.freeze({
    cpuTargetPct: 100, ramTargetPct: 70, ramPausePct: 75, ramResumePct: 70,
    admissionAvailableBytes: 3 * 1024 ** 3,
    admissionPsiSomeAvg10: 25, pausePsiSomeAvg10: 50, pausePsiFullAvg10: 2,
    resumePsiSomeAvg10: 20, resumePsiFullAvg10: 1,
    pauseSwapPagesPerSecond: 8192, resumeSwapPagesPerSecond: 4096,
  }),
  LOCAL_INFERENCE: Object.freeze({
    maxParallelRequests: 1, admissionAvailableMiB: 7000, minimumAvailableMiB: 3500,
    maxContextTokens: 4096, maxOutputTokens: 96,
    memoryPsiSomeThrottleAvg10: 10, memoryPsiSomeDeferAvg10: 25,
    memoryPsiFullCriticalAvg10: 2, activeSwapThrottlePagesPerSecond: 4096,
    activeSwapDeferPagesPerSecond: 8192,
  }),
});

/** Compatibility view for the existing external CI supervisor. */
export const BUILD_RESOURCE_POLICY = Object.freeze({
  cpuTargetPct: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.cpuTargetPct,
  cpuReducePct: RESOURCE_PROFILES.NORMAL.cpuTargetPct,
  cpuPausePct: 100,
  cpuResumePct: RESOURCE_PROFILES.NORMAL.cpuTargetPct,
  ramTargetPct: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.ramTargetPct,
  ramPausePct: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.ramPausePct,
  ramResumePct: RESOURCE_PROFILES.COMPILE_EXCLUSIVE.ramResumePct,
  temperatureAdmissionC: THERMAL_POLICY.admissionC,
  temperatureSlowC: THERMAL_POLICY.derateC,
  temperaturePauseC: THERMAL_POLICY.pauseC,
  temperatureResumeC: THERMAL_POLICY.resumeC,
  cpuPauseSamples: 0,
  pausedRecoverySamples: 2,
  normalRecoverySamples: 3,
  sampleIntervalMs: THERMAL_POLICY.sampleIntervalMs,
  throttlePeriodMs: 1000,
  gpuMemoryPausePct: 80,
  gpuMemoryResumePct: 70,
  gpuTemperatureAdmissionC: THERMAL_POLICY.admissionC,
  gpuTemperaturePauseC: THERMAL_POLICY.pauseC,
  gpuTemperatureResumeC: THERMAL_POLICY.resumeC,
});

export const POLICY = Object.freeze({
  ramPause: RESOURCE_PROFILES.NORMAL.ramPausePct,
  ramDefer: RESOURCE_PROFILES.NORMAL.ramDeferPct,
  ramResume: RESOURCE_PROFILES.NORMAL.ramResumePct,
  cpuPause: RESOURCE_PROFILES.NORMAL.cpuCriticalPct,
  cpuResume: RESOURCE_PROFILES.NORMAL.cpuTargetPct,
  cpuHighSamples: 3,
  restartHighSamples: 2,
  restartCooldownMs: 600_000,
  sampleMaxAgeMs: 30_000,
  cleanupAgeMs: 86_400_000,
});

export function thermalResourceState(tempC) {
  if (!Number.isFinite(tempC) || tempC < 0 || tempC > 120) return 'UNKNOWN';
  if (tempC >= THERMAL_POLICY.pauseC) return 'PAUSE';
  if (tempC >= THERMAL_POLICY.derateC) return 'DERATE';
  if (tempC > THERMAL_POLICY.admissionC) return 'DEFERRED';
  return 'READY';
}

/** Reads the hottest CPU package/core and discrete NVIDIA GPU sensor. */
export function readLocalThermalSample({
  read = readFileSync,
  readdir = readdirSync,
  run = spawnSync,
  requireGpu = false,
} = {}) {
  const celsius = (raw) => {
    const value = Number(String(raw).trim());
    const result = value >= 1000 ? value / 1000 : value;
    return Number.isFinite(result) && result >= 0 && result <= 120 ? result : null;
  };
  const cpuReadings = [];
  try {
    for (const directory of readdir('/sys/class/hwmon')) {
      const base = `/sys/class/hwmon/${directory}`;
      if (String(read(`${base}/name`, 'utf8')).trim() !== 'coretemp') continue;
      for (const entry of readdir(base)) {
        if (!/^temp\d+_input$/.test(entry)) continue;
        const value = celsius(read(`${base}/${entry}`, 'utf8'));
        if (value !== null) cpuReadings.push(value);
      }
    }
  } catch { /* use the typed CPU package-zone fallback below */ }
  if (cpuReadings.length === 0) {
    try {
      for (const zone of readdir('/sys/class/thermal')) {
        if (!/^thermal_zone\d+$/.test(zone)) continue;
        const base = `/sys/class/thermal/${zone}`;
        const type = String(read(`${base}/type`, 'utf8')).trim();
        if (!/^(x86_pkg_temp|cpu-thermal|soc_thermal)$/i.test(type)) continue;
        const value = celsius(read(`${base}/temp`, 'utf8'));
        if (value !== null) cpuReadings.push(value);
      }
    } catch { /* fail closed when no CPU thermal sensor is readable */ }
  }
  const result = run('nvidia-smi', [
    '--query-gpu=temperature.gpu', '--format=csv,noheader,nounits',
  ], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] });
  const gpuReadings = result?.status === 0 && typeof result.stdout === 'string'
    ? result.stdout.trim().split(/\r?\n/).map(celsius).filter((value) => value !== null)
    : [];
  const cpuC = cpuReadings.length ? Math.max(...cpuReadings) : null;
  const gpuC = gpuReadings.length ? Math.max(...gpuReadings) : null;
  const valid = cpuC !== null && (!requireGpu || gpuC !== null);
  return {
    valid,
    cpuC,
    gpuC,
    maxC: valid ? Math.max(cpuC, ...(gpuC === null ? [] : [gpuC])) : null,
    gpuKnown: gpuC !== null,
    source: cpuC === null ? 'CPU_SENSOR_UNKNOWN' : gpuC === null ? 'CPU_ONLY' : 'CORETEMP_AND_NVIDIA',
  };
}

const validPct = (value) => Number.isFinite(value) && value >= 0 && value <= 100;
const finiteTime = (value) => Number.isSafeInteger(value) && value >= 0;
const fresh = (timestamp, nowMs, maxAgeMs) => finiteTime(timestamp) && timestamp <= nowMs && nowMs - timestamp <= maxAgeMs;
const boundedCount = (value) => Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 1000) : 0;

/** Linux host RAM pressure from MemAvailable, not process RSS. */
export function memoryUsedPct(meminfo) {
  const totalMatch = /^MemTotal:\s+(\d+)\s+kB\s*$/m.exec(meminfo);
  const availableMatch = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(meminfo);
  if (!totalMatch || !availableMatch) return null;
  const total = Number(totalMatch[1]);
  const available = Number(availableMatch[1]);
  return Number.isSafeInteger(total) && Number.isSafeInteger(available) && total > 0 && available <= total
    ? 100 * (total - available) / total
    : null;
}

/** Gate a local compiler/package build on the host's current RAM readback. */
export function heavyWorkRamAdmission(meminfo) {
  const ramUsedPct = memoryUsedPct(meminfo);
  if (ramUsedPct === null) {
    return { allowed: false, reason: 'RAM_READBACK_UNKNOWN', ramUsedPct: null, authority: false };
  }
  return {
    allowed: ramUsedPct <= POLICY.ramDefer,
    reason: ramUsedPct > POLICY.ramDefer ? 'RAM_PRESSURE' : 'RAM_BELOW_DEFER_THRESHOLD',
    ramUsedPct,
    authority: false,
  };
}

/** CPU delta from two /proc/stat readings; guest counters are not double-counted. */
export function cpuUsedPct(before, after) {
  const parse = (value) => {
    const match = /^cpu\s+(\d+(?:\s+\d+){3,})\s*$/m.exec(value);
    return match ? match[1].trim().split(/\s+/).slice(0, 8).map(Number) : null;
  };
  const start = parse(before);
  const end = parse(after);
  if (!start || !end || start.length !== end.length ||
      start.some((value, index) => !Number.isSafeInteger(value) || !Number.isSafeInteger(end[index]) || end[index] < value)) {
    return null;
  }
  const deltas = end.map((value, index) => value - start[index]);
  const total = deltas.reduce((sum, value) => sum + value, 0);
  return total > 0 ? 100 * (total - deltas[3] - (deltas[4] ?? 0)) / total : null;
}

/** Return a proposal only. Restarts require a separately granted host operation. */
export function resourceDecision({ sample, state = {}, nowMs, host = {} }) {
  const defer = (reason) => ({ action: 'DEFER_HEAVY_WORK', reason, state, authority: false });
  if (!finiteTime(nowMs) || !sample || !fresh(sample.observedAtMs, nowMs, POLICY.sampleMaxAgeMs) ||
      !validPct(sample.ramUsedPct) || !validPct(sample.cpuUsedPct)) {
    return defer('RESOURCE_READBACK_UNKNOWN');
  }
  for (const key of ['memoryPsiSomeAvg10', 'memoryPsiFullAvg10']) {
    if (sample[key] !== undefined && (!Number.isFinite(sample[key]) || sample[key] < 0)) {
      return defer('RESOURCE_READBACK_UNKNOWN');
    }
  }
  if (sample.swapPagesPerSecond !== undefined &&
      (!Number.isFinite(sample.swapPagesPerSecond) || sample.swapPagesPerSecond < 0)) {
    return defer('RESOURCE_READBACK_UNKNOWN');
  }
  if (finiteTime(state.lastObservedAtMs) && sample.observedAtMs <= state.lastObservedAtMs) {
    return defer('RESOURCE_SAMPLE_NOT_NEW');
  }

  const temperatureState = sample.temperatureC === undefined
    ? 'READY'
    : thermalResourceState(sample.temperatureC);
  if (temperatureState === 'UNKNOWN') return defer('THERMAL_READBACK_UNKNOWN');
  const ramHigh = sample.ramUsedPct >= POLICY.ramPause;
  const cpuHigh = sample.cpuUsedPct > RESOURCE_PROFILES.NORMAL.cpuTargetPct;
  const psiSome = sample.memoryPsiSomeAvg10;
  const psiFull = sample.memoryPsiFullAvg10;
  const swapRate = sample.swapPagesPerSecond;
  const psiCritical = Number.isFinite(psiFull) && psiFull >= RESOURCE_PROFILES.NORMAL.memoryPsiFullCriticalAvg10;
  const psiDefer = (Number.isFinite(psiSome) && psiSome >= RESOURCE_PROFILES.NORMAL.memoryPsiSomeDeferAvg10) ||
    (Number.isFinite(psiFull) && psiFull > RESOURCE_PROFILES.NORMAL.memoryPsiFullDeferAvg10);
  const swapDefer = Number.isFinite(swapRate) && swapRate >= RESOURCE_PROFILES.NORMAL.activeSwapDeferPagesPerSecond;
  const pressureCritical = psiCritical;
  const pressureThrottle = (Number.isFinite(psiSome) && psiSome >= RESOURCE_PROFILES.NORMAL.memoryPsiSomeThrottleAvg10) ||
    (Number.isFinite(swapRate) && swapRate >= RESOURCE_PROFILES.NORMAL.activeSwapThrottlePagesPerSecond);
  const ramHighSamples = ramHigh ? boundedCount(state.ramHighSamples) + 1 : 0;
  const cpuHighSamples = cpuHigh ? boundedCount(state.cpuHighSamples) + 1 : 0;
  let paused = state.paused === true || ramHigh || temperatureState === 'PAUSE' || pressureCritical;
  const coolEnoughToResume = sample.ramUsedPct <= POLICY.ramResume &&
    (sample.temperatureC === undefined || sample.temperatureC <= THERMAL_POLICY.resumeC) &&
    (!Number.isFinite(psiFull) || psiFull < RESOURCE_PROFILES.NORMAL.memoryPsiFullCriticalAvg10);
  if (coolEnoughToResume) paused = false;
  const nextState = { ...state, lastObservedAtMs: sample.observedAtMs, ramHighSamples, cpuHighSamples, paused };
  const result = (action, reason, extra = {}) => ({ action, reason, state: nextState, authority: false, ...extra });
  if (!paused) {
    const ramReduced = sample.ramUsedPct > RESOURCE_PROFILES.NORMAL.ramTargetPct;
    const reduced = cpuHigh || ramReduced || temperatureState === 'DERATE' || pressureThrottle || psiDefer || swapDefer;
    const thermalRatio = temperatureState === 'DERATE'
      ? thermalCpuBudgetRatio(sample.temperatureC) : 0.7;
    const pressureBudget = psiDefer || swapDefer ? 25 : pressureThrottle ? 50 : 100;
    const cpuBudget = cpuHigh
      ? Math.max(25, Math.round(100 - (sample.cpuUsedPct - RESOURCE_PROFILES.NORMAL.cpuTargetPct) * 2.5))
      : 100;
    const ramBudget = ramReduced
      ? Math.max(25, Math.round(100 - (sample.ramUsedPct - RESOURCE_PROFILES.NORMAL.ramTargetPct) * 5))
      : 100;
    const cpuBudgetPct = reduced
      ? Math.min(pressureBudget, cpuBudget, ramBudget, Math.max(25, Math.round(100 * thermalRatio)))
      : 100;
    const reason = psiDefer ? 'MEMORY_PSI_PRESSURE' : swapDefer ? 'ACTIVE_SWAP_PRESSURE' :
      pressureThrottle ? 'MEMORY_PRESSURE_BUDGET_REDUCED' : ramReduced ? 'RAM_BUDGET_REDUCED' :
        cpuHigh ? 'CPU_BUDGET_REDUCED' : 'RESOURCE_BUDGET_OK';
    return result('CONTINUE', reason, {
      cpuBudgetPct,
      thermalState: temperatureState,
    });
  }
  if (temperatureState === 'PAUSE' || pressureCritical || !ramHigh || ramHighSamples < POLICY.restartHighSamples) {
    return result('PAUSE_HEAVY_WORK', temperatureState === 'PAUSE' ? 'THERMAL_PRESSURE' :
      pressureCritical ? 'MEMORY_PSI_CRITICAL' : 'RAM_PRESSURE');
  }

  const culprit = host.culprit;
  const allowedUnits = ['vx-backend.service', 'ollama.service'];
  if (!culprit || !allowedUnits.includes(culprit.unit) || culprit.attributed !== true ||
      culprit.ownerVerified !== true || !fresh(culprit.observedAtMs, nowMs, POLICY.sampleMaxAgeMs)) {
    return result('PAUSE_HEAVY_WORK', 'CULPRIT_NOT_VERIFIED');
  }
  if (host.activeMutation !== false || host.checkpointVerified !== true || host.restartInFlight !== false) {
    return result('PAUSE_HEAVY_WORK', 'CHECKPOINT_OR_QUIESCENCE_REQUIRED');
  }
  if (host.restartHistoryKnown !== true || (host.lastRestartAtMs !== null && !finiteTime(host.lastRestartAtMs))) {
    return result('PAUSE_HEAVY_WORK', 'RESTART_HISTORY_UNKNOWN');
  }
  if (host.lastRestartAtMs !== null &&
      (host.lastRestartAtMs > nowMs || nowMs - host.lastRestartAtMs < POLICY.restartCooldownMs)) {
    return result('PAUSE_HEAVY_WORK', 'RESTART_COOLDOWN');
  }
  if (host.restartAuthorized !== true) return result('PAUSE_HEAVY_WORK', 'SERVICE_RESTART_AUTHORIZATION_REQUIRED');
  return result('REQUEST_GOVERNED_RESTART', 'RAM_PRESSURE_PERSISTENT', { unit: culprit.unit });
}

/** Bounded quarantine candidates from explicit installer-owned records only. */
export function cleanupCandidates({ entries, nowMs, activeRunIds = [], pinnedIds = [], limit = 20 }) {
  if (!finiteTime(nowMs) || !Array.isArray(entries) || !Array.isArray(activeRunIds) ||
      !Array.isArray(pinnedIds) || !Number.isSafeInteger(limit) || limit < 1) return [];
  const activeRuns = new Set(activeRunIds);
  const pinned = new Set(pinnedIds);
  const pathCounts = new Map();
  const idCounts = new Map();
  for (const entry of entries) {
    if (typeof entry?.relativePath === 'string') pathCounts.set(entry.relativePath, (pathCounts.get(entry.relativePath) ?? 0) + 1);
    if (typeof entry?.id === 'string') idCounts.set(entry.id, (idCounts.get(entry.id) ?? 0) + 1);
  }
  const eligible = [];
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || !entry.id || idCounts.get(entry.id) !== 1 ||
        typeof entry.runId !== 'string' || !entry.runId || activeRuns.has(entry.runId) || pinned.has(entry.id) ||
        entry.owner !== 'NOSTROMO_INSTALLER' || entry.state !== 'TERMINAL' || entry.rebuildable !== true ||
        entry.unique !== false || entry.referenced !== false || entry.symlink !== false || entry.openOrMounted !== false ||
        !finiteTime(entry.closedAtMs) || entry.closedAtMs > nowMs || nowMs - entry.closedAtMs < POLICY.cleanupAgeMs) continue;
    if (typeof entry.relativePath !== 'string' || pathCounts.get(entry.relativePath) !== 1 ||
        !/^(tmp|cache|staging)\/run-[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(entry.relativePath)) continue;
    const identity = entry.identity;
    if (!identity || !finiteTime(identity.dev) || !finiteTime(identity.ino) || identity.ino === 0 ||
        typeof identity.mtimeNs !== 'string' || !/^\d{1,24}$/.test(identity.mtimeNs)) continue;
    eligible.push({
      id: entry.id,
      runId: entry.runId,
      relativePath: entry.relativePath,
      identity: { ...identity },
      action: 'QUARANTINE_CANDIDATE',
      closedAtMs: entry.closedAtMs,
    });
  }
  return eligible.sort((a, b) => a.closedAtMs - b.closedAtMs || a.relativePath.localeCompare(b.relativePath))
    .slice(0, Math.min(limit, 20));
}


/** Host-owned admission. Strict before reservation/approval; no model or tool
 * argument can choose the thresholds. A denied job has not started. */
export async function readLocalResourceAdmission({
  read,
  delay=ms=>new Promise(resolve=>setTimeout(resolve,ms)),
  thermalSample=()=>readLocalThermalSample({requireGpu:true}),
  pressureSample,
  clock=()=>Date.now(),
}={}){
 try{
  if(!read)read=(await import('node:fs/promises')).readFile;
  const pressureReader=pressureSample??(async()=>{
   const [vmstat,pressure,swappiness]=await Promise.all([
    read('/proc/vmstat','utf8'),read('/proc/pressure/memory','utf8'),read('/proc/sys/vm/swappiness','utf8'),
   ]);
   const counter=(name,text)=>{const value=Number(new RegExp(`^${name}\\s+(\\d+)\\s*$`,'m').exec(text)?.[1]);return Number.isSafeInteger(value)&&value>=0?value:null;};
   const avg10=(name,text)=>{const line=new RegExp(`^${name}\\s+([^\\n]+)$`,'m').exec(text)?.[1];const value=Number(/(?:^|\s)avg10=(\d+(?:\.\d+)?)(?:\s|$)/.exec(line??'')?.[1]);return Number.isFinite(value)&&value>=0?value:null;};
   const swapIn=counter('pswpin',vmstat),swapOut=counter('pswpout',vmstat);
   const swappinessValue=Number(String(swappiness).trim());
   return {swapIn,swapOut,memoryPsiSomeAvg10:avg10('some',pressure),memoryPsiFullAvg10:avg10('full',pressure),
    swappiness:Number.isSafeInteger(swappinessValue)&&swappinessValue>=0&&swappinessValue<=200?swappinessValue:null};
  });
  const observedAt=clock();
  const [before,beforePressure]=await Promise.all([read('/proc/stat','utf8'),pressureReader()]);
  await delay(200);
  const [after,mem,afterPressure]=await Promise.all([read('/proc/stat','utf8'),read('/proc/meminfo','utf8'),pressureReader()]);
  const thermal=thermalSample();
  const temp=thermal.valid?thermal.maxC:null;
  const cpu=cpuUsedPct(before,after),ram=memoryUsedPct(mem);
  const available=Number(/^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(mem)?.[1]);
  const swapTotal=Number(/^SwapTotal:\s+(\d+)\s+kB\s*$/m.exec(mem)?.[1]);
  const swapFree=Number(/^SwapFree:\s+(\d+)\s+kB\s*$/m.exec(mem)?.[1]);
  const elapsedMs=Math.max(1,clock()-observedAt);
  const swapPagesPerSecond=Number.isSafeInteger(beforePressure?.swapIn)&&Number.isSafeInteger(beforePressure?.swapOut)&&
    Number.isSafeInteger(afterPressure?.swapIn)&&Number.isSafeInteger(afterPressure?.swapOut)
    ?(Math.max(0,afterPressure.swapIn-beforePressure.swapIn)+Math.max(0,afterPressure.swapOut-beforePressure.swapOut))*1000/elapsedMs:null;
  const swapUsedPct=Number.isSafeInteger(swapTotal)&&Number.isSafeInteger(swapFree)&&swapTotal>=swapFree&&swapTotal>0
    ?100*(swapTotal-swapFree)/swapTotal:swapTotal===0?0:null;
  const psiSome=afterPressure?.memoryPsiSomeAvg10,psiFull=afterPressure?.memoryPsiFullAvg10;
  if(!validPct(cpu)||!validPct(ram)||temp===null||!Number.isSafeInteger(available)||
     !Number.isFinite(swapPagesPerSecond)||!validPct(swapUsedPct)||!Number.isFinite(psiSome)||!Number.isFinite(psiFull)||
     !Number.isSafeInteger(afterPressure?.swappiness))return {allowed:false,status:'UNKNOWN',reason:'RESOURCE_READBACK_UNKNOWN',authority:false};
  const thermalState=thermalResourceState(temp);
  const pressureCritical=psiFull>=RESOURCE_PROFILES.NORMAL.memoryPsiFullCriticalAvg10;
  const criticalReason=thermalState==='PAUSE'?'THERMAL_PRESSURE':ram>=POLICY.ramPause?'RAM_PRESSURE':pressureCritical?'MEMORY_PSI_CRITICAL':null;
  const telemetry={ramUsedPct:ram,cpuUsedPct:cpu,tempC:temp,availableBytes:available*1024,thermal,
   memoryPsiSomeAvg10:psiSome,memoryPsiFullAvg10:psiFull,swapUsedPct,swapPagesPerSecond,swappiness:afterPressure.swappiness};
  if(criticalReason)return {allowed:false,status:'BLOCKED_CRITICAL',reason:criticalReason,...telemetry,authority:false};
  const deferReason=temp>THERMAL_POLICY.admissionC?'THERMAL_ADMISSION':ram>POLICY.ramDefer||available<3500*1024?'RAM_PRESSURE':
   psiSome>=RESOURCE_PROFILES.NORMAL.memoryPsiSomeDeferAvg10?'MEMORY_PSI_PRESSURE':
   psiFull>RESOURCE_PROFILES.NORMAL.memoryPsiFullDeferAvg10?'MEMORY_PSI_PRESSURE':
   swapPagesPerSecond>=RESOURCE_PROFILES.NORMAL.activeSwapDeferPagesPerSecond?'ACTIVE_SWAP_PRESSURE':null;
  if(deferReason)return {allowed:false,status:'DEFERRED_RESOURCE',reason:deferReason,...telemetry,authority:false};
  const throttled=thermalState==='DERATE'||cpu>RESOURCE_PROFILES.NORMAL.cpuTargetPct||ram>RESOURCE_PROFILES.NORMAL.ramTargetPct||
   psiSome>=RESOURCE_PROFILES.NORMAL.memoryPsiSomeThrottleAvg10||
   swapPagesPerSecond>=RESOURCE_PROFILES.NORMAL.activeSwapThrottlePagesPerSecond;
  const cpuBudget=cpu>RESOURCE_PROFILES.NORMAL.cpuTargetPct
   ?Math.max(25,Math.round(100-(cpu-RESOURCE_PROFILES.NORMAL.cpuTargetPct)*2.5)):100;
  const pressureBudget=psiSome>=RESOURCE_PROFILES.NORMAL.memoryPsiSomeThrottleAvg10||
   swapPagesPerSecond>=RESOURCE_PROFILES.NORMAL.activeSwapThrottlePagesPerSecond?50:100;
  const thermalBudget=thermalState==='DERATE'?Math.max(25,Math.round(100*thermalCpuBudgetRatio(temp))):100;
  const cpuBudgetPct=throttled?Math.min(70,cpuBudget,pressureBudget,thermalBudget):100;
  return {allowed:true,status:throttled?'THROTTLED':'READY',reason:throttled?'RESOURCE_BUDGET_REDUCED':'RESOURCE_BUDGET_OK',
   ...telemetry,cpuBudgetPct,authority:false};
 }catch{return {allowed:false,status:'UNKNOWN',reason:'RESOURCE_READBACK_UNKNOWN',authority:false};}
}

export function thermalCpuBudgetRatio(tempC) {
  if (!Number.isFinite(tempC) || tempC >= THERMAL_POLICY.pauseC) return 0;
  if (tempC < THERMAL_POLICY.derateC) return 1;
  const progress = (tempC - THERMAL_POLICY.derateC) /
    (THERMAL_POLICY.pauseC - THERMAL_POLICY.derateC);
  return Math.max(0.25, 0.75 - progress * 0.5);
}

/** Selects a deterministic subset of an already allowed CPU list. */
export function cpuListForBudget(value, ratio) {
  if (typeof value !== 'string' || value.length > 512 || !/^[0-9,-]+$/.test(value) ||
      !Number.isFinite(ratio) || ratio <= 0 || ratio > 1) return null;
  const cpus = new Set();
  for (const part of value.split(',')) {
    const [startText, endText = startText] = part.split('-');
    const start = Number(startText), end = Number(endText);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end - start > 4096) return null;
    for (let cpu = start; cpu <= end; cpu += 1) cpus.add(cpu);
  }
  const sorted = [...cpus].sort((a, b) => a - b);
  return sorted.length ? sorted.slice(0, Math.max(1, Math.ceil(sorted.length * ratio))).join(',') : null;
}
