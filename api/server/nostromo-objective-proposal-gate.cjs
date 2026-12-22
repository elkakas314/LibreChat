'use strict';

const PROPOSAL_ONLY_POLICY =
  'NOSTROMO_OBJECTIVE_PROPOSAL_POLICY_V1. Structured objective blocks only propose a supported read; they never authorize it. Wait for the user to confirm in LibreChat before any MCP or terminal work. Never emit nostromo-discovery-v1 or imply metadata reads run automatically. If no supported proposal fits, answer normally or ask for clarification.';

function withNostromoProposalOnlyInstructions(modelSpec) {
  if (
    modelSpec?.name !== 'nostromo-luna' ||
    modelSpec.preset?.endpoint !== 'ChatGPT' ||
    modelSpec.preset?.model !== 'gpt-6-luna' ||
    typeof modelSpec.preset.promptPrefix !== 'string' ||
    modelSpec.preset.promptPrefix.includes('NOSTROMO_OBJECTIVE_PROPOSAL_POLICY_V1') ||
    modelSpec.preset.promptPrefix.length + PROPOSAL_ONLY_POLICY.length + 1 > 8192
  ) {
    return modelSpec;
  }

  return {
    ...modelSpec,
    preset: {
      ...modelSpec.preset,
      promptPrefix: `${modelSpec.preset.promptPrefix}\n${PROPOSAL_ONLY_POLICY}`,
    },
  };
}

/** Only the authenticated native admission middleware may provide a receipt return.
 * A body marker or writable request property is never the admission itself. */
function resolveNostromoPreset(req, endpoint, modelSpec, parsedBody) {
  const exact = Boolean(req.user?.id) && endpoint === 'ChatGPT' &&
    modelSpec?.name === 'nostromo-luna' && modelSpec.preset?.endpoint === 'ChatGPT' &&
    modelSpec.preset?.model === 'gpt-6-luna' &&
    (parsedBody.spec == null || parsedBody.spec === 'nostromo-luna') &&
    (parsedBody.model == null || parsedBody.model === 'gpt-6-luna');
  if (!exact) return {modelSpec, parsedBody};
  const admitted = Object.getOwnPropertyDescriptor(req, '_nostromoVerifiedResultContext');
  const context = admitted?.value;
  const receiptReturn = admitted?.writable === false && admitted?.configurable === false &&
    admitted?.enumerable === false && typeof context === 'string' && context.length > 0 &&
    context.length <= 2048 && /^nostromo-result:[a-f0-9]{64}$/.test(req.body?.clientRequestId ?? '');
  const prompt = modelSpec.preset.promptPrefix;
  if (typeof prompt !== 'string' || prompt.length === 0 || prompt.length > 8192) {
    throw Error('NOSTROMO_LUNA_PRESET_INVALID');
  }
  const chosen = receiptReturn
    ? {...modelSpec, preset: {...modelSpec.preset, promptPrefix:
      'Explica exclusivamente el resultado ya verificado. No emitas propuestas ni llamadas a herramientas. ' + context}}
    : withNostromoProposalOnlyInstructions(modelSpec);
  if (!receiptReturn && !chosen.preset.promptPrefix.includes('NOSTROMO_OBJECTIVE_PROPOSAL_POLICY_V1')) {
    throw Error('NOSTROMO_LUNA_PRESET_POLICY_MISSING');
  }
  return {modelSpec:chosen, parsedBody:{...parsedBody, promptPrefix:undefined}};
}

function createProposalOnlyReadTurnRuntime(readTurnRuntime) {
  if (!readTurnRuntime || typeof readTurnRuntime !== 'object') {
    throw new Error('NOSTROMO_PROPOSAL_RUNTIME_REQUIRED');
  }

  return {
    ...readTurnRuntime,
    async discover(_req, _scope, sourceUserMessageId) {
      return {
        status: 'UNSUPPORTED',
        authority: false,
        ...(typeof sourceUserMessageId === 'string' ? { sourceUserMessageId } : {}),
      };
    },
  };
}

function createObjectiveConfirmationGate(requireJwtAuth) {
  if (typeof requireJwtAuth !== 'function') {
    throw new Error('NOSTROMO_AUTH_MIDDLEWARE_REQUIRED');
  }

  return function objectiveConfirmationGate(req, res, next) {
    // Auto-R0 (2026-12-22): execute-metadata-turn remains behind JWT auth and
    // the endpoint itself enforces metadataAuto + R0 scope + readback/receipt.
    // Other material paths keep their existing confirmation gates.
    return requireJwtAuth(req, res, next);
  };
}

module.exports = {
  PROPOSAL_ONLY_POLICY,
  withNostromoProposalOnlyInstructions,
  resolveNostromoPreset,
  createProposalOnlyReadTurnRuntime,
  createObjectiveConfirmationGate,
};
