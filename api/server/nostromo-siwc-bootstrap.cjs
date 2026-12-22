'use strict';

const { lstatSync, readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

async function readCanonicalResourceAdmission() {
  const policyPath = resolve(__dirname, '../../scripts/nostromo-maintenance-policy.mjs');
  const policy = await import(pathToFileURL(policyPath).href);
  if (typeof policy.readLocalResourceAdmission !== 'function') {
    throw new Error('NOSTROMO_CANONICAL_RESOURCE_ADMISSION_UNAVAILABLE');
  }
  return policy.readLocalResourceAdmission();
}

function protectedFile(path, expectedBytes) {
  if (typeof path !== 'string' || !path || !require('node:path').isAbsolute(path)) {
    throw new Error('SIWC_HOST_FILE_PATH_REQUIRED');
  }
  let stat;
  try { stat = lstatSync(path); } catch { throw new Error('SIWC_HOST_FILE_UNAVAILABLE'); }
  const uid = process.getuid?.();
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 ||
      (uid !== undefined && stat.uid !== uid) || stat.size !== expectedBytes) {
    throw new Error('SIWC_HOST_FILE_UNSAFE');
  }
  try { return readFileSync(path); } catch { throw new Error('SIWC_HOST_FILE_UNAVAILABLE'); }
}

function initializeNostromoNativeInference(app) {
  if (!app || typeof app.locals !== 'object' || app.locals === null) {
    return { state: 'UNAVAILABLE' };
  }
  let routeInputReader = app.locals.nostromoReadNativeInferenceRouteInput;
  let ownsRouteInputReader = false;
  if (routeInputReader === undefined) {
    try {
      const { createNativeOllamaHostRouteInputReader } = require(
        '@librechat/vx/dist/src/llm/nativeOllamaHostRouteInput.js',
      );
      routeInputReader = createNativeOllamaHostRouteInputReader({
        readResourceAdmission: readCanonicalResourceAdmission,
        readSemanticTurn: async (context) => {
          const semanticTurnReader = app.locals?.nostromoReadSemanticTurn;
          if (typeof semanticTurnReader !== 'function') return null;
          return semanticTurnReader(context);
        },
      });
    } catch {
      return { state: 'UNAVAILABLE' };
    }
    app.locals.nostromoReadNativeInferenceRouteInput = routeInputReader;
    ownsRouteInputReader = true;
  }
  if (typeof routeInputReader !== 'function') return { state: 'UNAVAILABLE' };
  const {
    createNativeOllamaAgentClientRunBindingResolver,
    registerNativeOllamaAgentClientRunBindingResolver,
  } = require('@librechat/vx/dist/src/llm/nativeOllamaAgentClientBinding.js');
  const resolver = createNativeOllamaAgentClientRunBindingResolver({
    readRouteInput: (context) => routeInputReader(context),
  });
  let unregister;
  try {
    unregister = registerNativeOllamaAgentClientRunBindingResolver(app, resolver);
  } catch (error) {
    if (ownsRouteInputReader && app.locals.nostromoReadNativeInferenceRouteInput === routeInputReader) {
      delete app.locals.nostromoReadNativeInferenceRouteInput;
    }
    throw error;
  }
  return {
    state: 'CONFIGURED',
    unregister: () => {
      unregister();
      if (ownsRouteInputReader && app.locals.nostromoReadNativeInferenceRouteInput === routeInputReader) {
        delete app.locals.nostromoReadNativeInferenceRouteInput;
      }
    },
  };
}

function initializeNostromoSiwc(app, env = process.env) {
  if (env.NOSTROMO_SIWC_ENABLED !== '1') {
    const nativeInference = initializeNostromoNativeInference(app);
    return nativeInference.state === 'CONFIGURED'
      ? { state: 'NATIVE_INFERENCE_CONFIGURED_SIWC_DISABLED', unregister: nativeInference.unregister }
      : { state: 'DISABLED' };
  }
  const hostIdFile = env.NOSTROMO_SIWC_HOST_ID_FILE;
  const masterKeyFile = env.NOSTROMO_SIWC_MASTER_KEY_FILE;
  const vaultRoot = env.NOSTROMO_SIWC_VAULT_DIR;
  if (!hostIdFile || !masterKeyFile || !vaultRoot) throw new Error('SIWC_HOST_CONFIGURATION_REQUIRED');

  const hostBytes = protectedFile(hostIdFile, 45);
  const hostId = hostBytes.toString('utf8');
  if (!/^urn:uuid:[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(hostId)) {
    throw new Error('SIWC_HOST_ID_INVALID');
  }
  const masterKey = protectedFile(masterKeyFile, 32);
  const vaultPath = resolve(vaultRoot);
  let vaultStat;
  try { vaultStat = lstatSync(vaultPath); } catch { throw new Error('SIWC_VAULT_DIRECTORY_UNAVAILABLE'); }
  const uid = process.getuid?.();
  if (!vaultStat.isDirectory() || vaultStat.isSymbolicLink() || (vaultStat.mode & 0o077) !== 0 ||
      (uid !== undefined && vaultStat.uid !== uid)) {
    masterKey.fill(0);
    throw new Error('SIWC_VAULT_DIRECTORY_UNSAFE');
  }

  try {
    const { SiwcProtectedFileVault } = require('@librechat/vx/dist/src/llm/siwcProtectedVault.js');
    const { SiwcConnectionService } = require('@librechat/vx/dist/src/llm/siwcConnectionService.js');
    const vault = new SiwcProtectedFileVault(vaultPath, masterKey);
    const service = new SiwcConnectionService({
      hostId,
      actualAppName: 'LibreChat VX NOSTROMO',
      vault,
      // SIWC uses shared Work quota; default deny, explicit host opt-in only.
      allowChatGptPlanInference: env.NOSTROMO_SIWC_ALLOW_WORK_QUOTA === '1',
    });
    const readInput = async (context) => {
      const routeInputReader = app.locals?.nostromoReadNativeInferenceRouteInput;
      if (typeof routeInputReader !== 'function') throw new Error('SIWC_ROUTE_READBACK_SOURCE_UNAVAILABLE');
      return routeInputReader(context);
    };
    const nativeInference = initializeNostromoNativeInference(app);
    let unregisterSiwc;
    try {
      unregisterSiwc = service.registerLibreChat(app, service.createNativeInferenceRouteResolver(readInput));
    } catch (error) {
      nativeInference.unregister?.();
      throw error;
    }
    return {
      state: 'CONFIGURED',
      unregister: () => {
        unregisterSiwc();
        nativeInference.unregister?.();
      },
    };
  } finally {
    masterKey.fill(0);
  }
}

module.exports = { initializeNostromoNativeInference, initializeNostromoSiwc, protectedFile };
