const {
  createAgentTriggerService,
  AgentTriggerExecutionError,
  createCheckpointDeletionReclaimer,
  createAgentContinuationResolver,
  createAgentEventContinueResolver,
  createSubagentCompletionWakeupResolver,
  SUBAGENT_COMPLETION_SOURCE,
  createBackgroundToolCompletionWakeupResolver,
  BACKGROUND_TOOL_COMPLETION_SOURCE,
  createAgentQueuedTurnLifecycle,
  AGENT_QUEUED_TURN_SOURCE,
  GenerationJobManager,
} = require('@librechat/api');
const methods = require('~/models');

const getGenerationAdmissionEvidence = (userId, clientRequestId, streamId, conversationId) =>
  GenerationJobManager.getGenerationAdmissionEvidence(
    userId,
    clientRequestId,
    streamId,
    conversationId,
  );

const subagentCompletionAdapter = createSubagentCompletionWakeupResolver({
  methods,
  getGenerationJob: (conversationId) => GenerationJobManager.getJob(conversationId),
  getWaitMaxIntervalMs: () => service.getCompletionWaitMaxIntervalMs(),
});
const backgroundToolCompletionAdapter = createBackgroundToolCompletionWakeupResolver({
  methods,
  getGenerationJob: (conversationId) => GenerationJobManager.getJob(conversationId),
  getResultBatchSize: () => service.getBackgroundCompletionResultBatchSize(),
  getWaitMaxIntervalMs: () => service.getCompletionWaitMaxIntervalMs(),
});
const eventActorAdapter = createAgentEventContinueResolver({
  methods,
  getGenerationJob: (conversationId) => GenerationJobManager.getJob(conversationId),
});
let service;
let receiptDiagnosticRuntime;
let whatsAppDispatch;
const configureWhatsAppDispatch = (dispatch) => {
  if (whatsAppDispatch || typeof dispatch !== 'function') throw Error('WHATSAPP_DISPATCH_CONFIGURATION_REJECTED');
  whatsAppDispatch = dispatch;
};
// Configuration is internal bootstrap only; no HTTP setter or fallback.
const configureReceiptDiagnostic = (runtime) => {
  if (receiptDiagnosticRuntime || typeof runtime?.dispatch !== 'function')
    throw Error('RECEIPT_DIAGNOSTIC_CONFIGURATION_REJECTED');
  receiptDiagnosticRuntime = runtime;
};

const queuedTurnLifecycle = createAgentQueuedTurnLifecycle({
  methods,
  getGenerationJob: (conversationId) => GenerationJobManager.getJob(conversationId),
  getGenerationAdmissionEvidence,
  enqueue: (...args) => service.enqueue(...args),
  retireDelivery: (...args) => service.retire(...args),
  getDelivery: (...args) => service.getDelivery(...args),
});

service = createAgentTriggerService({
  methods,
  dispatchWhatsAppNotification: async (envelope, options) => {
    if (!whatsAppDispatch) throw new AgentTriggerExecutionError('WhatsApp lane disabled', {
      mode: 'fire', certainty: 'definite', retryable: false, code: 'WHATSAPP_LANE_DISABLED',
    });
    return whatsAppDispatch(envelope, options);
  },
  reconcileReceiptDiagnostics: (limit, activity) => receiptDiagnosticRuntime?.reconcile(limit, activity) ?? Promise.resolve(0),
  dispatchReceiptDiagnostic: async (envelope, options) => {
    if (!receiptDiagnosticRuntime)
      throw new AgentTriggerExecutionError('Receipt diagnostic lane disabled', {
        mode: 'fire', certainty: 'definite', retryable: false, code: 'RECEIPT_DIAGNOSTIC_DISABLED',
      });
    return receiptDiagnosticRuntime.dispatch(envelope, options);
  },
  reclaimCheckpointDeletions: createCheckpointDeletionReclaimer((userId, tenantId) =>
    GenerationJobManager.getAccountCleanupJobIdsForUser(userId, tenantId),
  ),
  isPrincipalActive: methods.isAgentTriggerPrincipalActive,
  supportsDetachedActionCompletion: () => GenerationJobManager.supportsDetachedAgentEventActions,
  subscribeGenerationSettled: (listener) => GenerationJobManager.onGenerationSettled(listener),
  settleSourceBeforeDeadLetter: queuedTurnLifecycle.settleBeforeDeadLetter,
  prepareContinue: createAgentContinuationResolver({
    eventActor: eventActorAdapter,
    internalSources: new Map([
      [SUBAGENT_COMPLETION_SOURCE, subagentCompletionAdapter],
      [BACKGROUND_TOOL_COMPLETION_SOURCE, backgroundToolCompletionAdapter],
      [AGENT_QUEUED_TURN_SOURCE, queuedTurnLifecycle.prepareContinue],
    ]),
  }),
});

const initializeAgentTriggerService = async (options) => {
  await service.initialize(options);
  await queuedTurnLifecycle.initialize({
    maxIdleIntervalMs: options?.idlePolling?.queuedTurnMaxIntervalMs,
  });
};

const stopAgentTriggerService = async () => {
  await queuedTurnLifecycle.stop();
  await service.stop();
};

const purgeAgentTriggerDeliveriesForUser = async (userId) => {
  await service.purgeUser(userId);
};

module.exports = {
  initializeAgentTriggerService,
  configureReceiptDiagnostic,
  configureWhatsAppDispatch,
  stopAgentTriggerService,
  dispatchAgentTrigger: service.dispatch,
  enqueueAgentTrigger: service.enqueue,
  getAgentTriggerDelivery: service.getDelivery,
  getAgentTriggerDeliveryStatus: service.getDeliveryStatus,
  getAgentTriggerDeadLetters: service.getDeadLetters,
  requeueAgentTrigger: service.requeue,
  retireAgentTrigger: service.retire,
  renewAgentTriggerProducerLease: service.renewProducerLease,
  persistAgentBackgroundToolResult: service.persistBackgroundToolResult,
  expediteCompletionWakeups: service.expediteCompletionWakeups,
  getAgentBackgroundToolResultClaim: service.getBackgroundToolResultClaim,
  releaseAgentBackgroundToolResultClaims: service.releaseBackgroundToolResultClaims,
  drainAgentTriggerDeliveriesForUser: service.drainUser,
  prepareAgentTriggerUserPurge: service.prepareUserPurge,
  cancelAgentTriggerUserPurge: service.cancelUserPurge,
  purgeAgentTriggerDeliveriesForUser,
  scheduleAgentQueuedTurn: queuedTurnLifecycle.schedule,
  cancelAgentQueuedTurn: queuedTurnLifecycle.cancel,
  settleAgentQueuedTurnExecutionAdmission: queuedTurnLifecycle.recordExecutionAdmission,
  verifyAgentQueuedTurnExecutionAdmission: queuedTurnLifecycle.verifyExecutionAdmission,
};
