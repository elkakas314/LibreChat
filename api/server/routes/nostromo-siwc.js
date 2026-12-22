'use strict';

const express = require('express');
const { requireJwtAuth } = require('~/server/middleware');
const { mountSiwcConnectionApi } = require('@librechat/vx/dist/src/llm/siwcConnectionApi.js');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

const router = express.Router();

function requireSameOrigin(req, res, next) {
  try {
    const origin = req.get('origin');
    if (!origin || new URL(origin).origin !== `${req.protocol}://${req.get('host')}`) {
      return res.status(403).json({ error: 'SIWC_CSRF_ORIGIN_REJECTED' });
    }
    return next();
  } catch {
    return res.status(403).json({ error: 'SIWC_CSRF_ORIGIN_REJECTED' });
  }
}

mountSiwcConnectionApi({
  router,
  service: (req) => req.app?.locals?.nostromoSiwcConnectionService ?? null,
  requireAuthenticatedUser: requireJwtAuth,
  verifyCsrf: requireSameOrigin,
});

router.get('/resources/readback', requireJwtAuth, async (req, res) => {
  if (!req.user) return res.status(401).json({ status: 'UNKNOWN', reason: 'AUTH_REQUIRED', authority: false });
  try {
    const policyPath = resolve(__dirname, '../../../scripts/nostromo-maintenance-policy.mjs');
    const policy = await import(pathToFileURL(policyPath).href);
    const sample = await policy.readLocalResourceAdmission();
    const numberOrNull = (value) => Number.isFinite(value) ? value : null;
    return res.status(200).json({
      status: sample.status,
      reason: sample.reason,
      observedAt: new Date().toISOString(),
      cpuUsedPct: numberOrNull(sample.cpuUsedPct),
      cpuBudgetPct: numberOrNull(sample.cpuBudgetPct),
      ramUsedPct: numberOrNull(sample.ramUsedPct),
      availableBytes: numberOrNull(sample.availableBytes),
      tempC: numberOrNull(sample.tempC),
      cpuTempC: numberOrNull(sample.thermal?.cpuC),
      gpuTempC: numberOrNull(sample.thermal?.gpuC),
      memoryPsiSomeAvg10: numberOrNull(sample.memoryPsiSomeAvg10),
      memoryPsiFullAvg10: numberOrNull(sample.memoryPsiFullAvg10),
      swapUsedPct: numberOrNull(sample.swapUsedPct),
      swapPagesPerSecond: numberOrNull(sample.swapPagesPerSecond),
      swappiness: numberOrNull(sample.swappiness),
      authority: false,
    });
  } catch {
    return res.status(503).json({ status: 'UNKNOWN', reason: 'RESOURCE_READBACK_UNAVAILABLE', authority: false });
  }
});

module.exports = router;
