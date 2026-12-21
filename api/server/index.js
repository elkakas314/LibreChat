require('../config/credentials');

const telemetry = require('./telemetry');
const fs = require('fs');
const path = require('path');
require('module-alias')({ base: path.resolve(__dirname, '..') });
const cors = require('cors');
const axios = require('axios');
const express = require('express');
const mongoose = require('mongoose');
const passport = require('passport');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const mongoSanitize = require('express-mongo-sanitize');
const { logger, runAsSystem } = require('@librechat/data-schemas');
const {
  isEnabled,
  issueCsp,
  apiNotFound,
  createMetrics,
  applyCspNonce,
  createCspPolicy,
  shellCacheHeaders,
  escapeHtmlAttribute,
  ErrorController,
  memoryDiagnostics,
  createSecurityHeaders,
  performStartupChecks,
  handleJsonParseError,
  GenerationJobManager,
  QUERY_DEVTOOLS_HEADER,
  createStreamServices,
  agentStartupIngressMiddleware,
  agentStartupTelemetryMiddleware,
  initializeFileStorage,
  initializeDeploymentSkills,
  initializeDeploymentPlugins,
  getDeploymentPluginSkills,
  getDeploymentPluginHookCapabilities,
  registerDeploymentPluginHooks,
  hasDeploymentPluginHooks,
  hasDeploymentPluginToolApprovalHooks,
  setPluginHookSource,
  loadToolApprovalHooks,
  maybeInjectQueryDevtoolsBootstrap,
  injectConfiguredFooterBootstrap,
  preAuthTenantMiddleware,
  requestContextMiddleware,
  registerShutdownTask,
  getRemainingShutdownMs,
  registerBackgroundTaskShutdown,
  configureServerTimeouts,
  setupGracefulShutdown,
  updateInterfacePermissions,
  configureMessageFilterRegexValidator,
  configureFileConfigRegexEngine,
  configureAgentEventRuntime,
  createAgentEventTerminalHandler,
  createScheduleWriteGate,
  startCodeEnvironmentLifecycleReconciler,
  waitForKeyvRedisClient,
  warnOnUnreachableDeliveryPaths,
  createCodeApiUploadRegistry,
} = require('@librechat/api');
const { connectDb, indexSync } = require('~/db');
const {
  updateAccessPermissions,
  sweepOrphanedPreviews,
  getRoleByName,
  seedDatabase,
} = require('~/models');
const initializeOAuthReconnectManager = require('./services/initializeOAuthReconnectManager');
const { capabilityContextMiddleware } = require('./middleware/roles/capabilities');
const createValidateImageRequest = require('./middleware/validateImageRequest');
const { initializeGitHubSkillSync } = require('./services/Skills/sync');
const { initializeAgentTriggerService, configureReceiptDiagnostic, enqueueAgentTrigger, getAgentTriggerDelivery } = require('./services/Agents/triggers');
const { resumeAgentEventDetachedAction } = require('./services/Agents/detachedActionResume');
const { initializeScheduleEngine, recordExpiredScheduleApproval } = require('./services/Schedules');
const { jwtLogin, ldapLogin, passportLogin } = require('~/strategies');
const { startExpiredFileSweep } = require('./services/Files/process');
const { checkMigrations } = require('./services/start/migration');
const optionalJwtAuth = require('./middleware/optionalJwtAuth');
const initializeMCPs = require('./services/initializeMCPs');
const { configureSubagentTaskRouting } = require('./services/Endpoints/agents/subagentThreadStore');
const configureSocialLogins = require('./socialLogins');
const createSpaFallback = require('./utils/fallback');
const { getAppConfig } = require('./services/Config');
const staticCache = require('./utils/staticCache');
const noIndex = require('./middleware/noIndex');
const agentEventMethods = require('~/models');

/** Route admin file-config MIME patterns through a linear-time engine (ReDoS-safe) on upload. */
configureFileConfigRegexEngine();

/** Reject messageFilter PII patterns the RE2 runtime engine cannot compile, at config load. */
configureMessageFilterRegexValidator();

const { PORT, HOST, ALLOW_SOCIAL_LOGIN, DISABLE_COMPRESSION, TRUST_PROXY } = process.env ?? {};

// Allow PORT=0 to be used for automatic free port assignment
const port = isNaN(Number(PORT)) ? 3080 : Number(PORT);
const host = HOST || 'localhost';
const trusted_proxy = Number(TRUST_PROXY) || 1; /* trust first proxy by default */

const app = express();
// NOSTROMO_SIWC_ROUTE_MOUNT_V1
const { initializeNostromoSiwc } = require('./nostromo-siwc-bootstrap.cjs');
app.locals.codeApiUploadRegistry = createCodeApiUploadRegistry();
// NOSTROMO_SIWC_ROUTE_MOUNT_V1
initializeNostromoSiwc(app);
let serverReady = false;
/** @type {import('@librechat/api').ScheduleEngineState} */
let scheduleEngineState = 'starting';

const SERVER_NOT_READY_CODE = 'SERVER_NOT_READY';
const CHAT_START_RETRY_AFTER_SECONDS = '1';

const rejectChatStartsUntilReady = (req, res, next) => {
  if (serverReady || req.method !== 'POST' || req.path === '/abort') {
    return next();
  }

  res.set('Retry-After', CHAT_START_RETRY_AFTER_SECONDS);
  return res.status(503).json({
    code: SERVER_NOT_READY_CODE,
    error: 'Server is still starting. Please retry shortly.',
  });
};

const rejectScheduleWritesUntilReady = createScheduleWriteGate({
  getState: () => scheduleEngineState,
  retryAfterSeconds: CHAT_START_RETRY_AFTER_SECONDS,
});

const configureGenerationStreams = () => {
  const streamServices = createStreamServices();
  GenerationJobManager.configure({
    ...streamServices,
    cleanupOnComplete: !isEnabled(process.env.STREAM_KEEP_COMPLETED_JOBS),
  });
  GenerationJobManager.setApprovalExpiredHandler(recordExpiredScheduleApproval);
  GenerationJobManager.setTerminalHostActionHandler(
    createAgentEventTerminalHandler(agentEventMethods, {
      resumeDetachedAction: resumeAgentEventDetachedAction,
    }),
  );
  GenerationJobManager.initialize();
  // Stop active generations and close their SSE streams while the HTTP server drains.
  registerShutdownTask(
    'generation job manager prepare',
    () => GenerationJobManager.prepareForShutdown(),
    {
      phase: 'pre-drain',
      priority: 100,
    },
  );
  /** Spend the shutdown budget that is actually left waiting for detached generations to
   *  record their own provider drains, holding back a reserve for the tasks after this one.
   *  Abandoning an unrecorded drain fences the next generation permanently. */
  const destroyGenerationJobManager = () => {
    const remaining = getRemainingShutdownMs();
    return GenerationJobManager.destroy(
      remaining == null
        ? undefined
        : { settlementBudgetMs: Math.max(0, remaining - SHUTDOWN_TEARDOWN_RESERVE_MS) },
    );
  };
  // Tear down stream resources before shared caches and telemetry exporters shut down.
  registerShutdownTask('generation job manager', destroyGenerationJobManager, { priority: 100 });
};

/** Reserved for the shutdown tasks that run after the generation job manager. */
const SHUTDOWN_TEARDOWN_RESERVE_MS = 10_000;

const startServer = async () => {
  await waitForKeyvRedisClient();
  await configureSubagentTaskRouting();
  const { metricsMiddleware, metricsRouter } = createMetrics({
    collectAgentEventActorStorageMetrics: () =>
      runAsSystem(async () => {
        const now = new Date();
        const [receiptMetrics, reconciliationMetrics] = await Promise.all([
          agentEventMethods.getAgentEventActorReceiptStorageMetrics(now),
          agentEventMethods.getAgentEventActorReconciliationStorageMetrics(now),
        ]);
        return {
          ...receiptMetrics,
          pendingReconciliations: reconciliationMetrics.pending,
          oldestPendingAgeSeconds: reconciliationMetrics.oldestPendingAgeSeconds,
        };
      }),
  });
  if (!process.env.METRICS_SECRET) {
    logger.warn('[metrics] METRICS_SECRET is not set - /metrics will return 401 for all requests');
  }

  if (typeof Bun !== 'undefined') {
    axios.defaults.headers.common['Accept-Encoding'] = 'gzip';
  }
  await connectDb();

  logger.info('Connected to MongoDB');
  startCodeEnvironmentLifecycleReconciler({ mongoose });
  indexSync().catch((err) => {
    logger.error('[indexSync] Background sync failed:', err);
  });

  app.disable('x-powered-by');
  app.set('trust proxy', trusted_proxy);

  /* Registered ahead of every route so health checks carry the headers too. */
  const securityHeaders = createSecurityHeaders();
  if (securityHeaders) {
    app.use(securityHeaders);
  }

  if (isEnabled(process.env.TRUST_TENANT_HEADER)) {
    logger.warn(
      '[Security] TRUST_TENANT_HEADER is active. Ensure your reverse proxy strips and sets ' +
        'X-Tenant-Id — untrusted clients must not be able to supply it directly.',
    );
  } else if (isEnabled(process.env.TENANT_ISOLATION_STRICT)) {
    logger.warn(
      '[Security] TENANT_ISOLATION_STRICT is active while TRUST_TENANT_HEADER is disabled. ' +
        'Pre-authentication tenant headers will be ignored.',
    );
  }

  await runAsSystem(seedDatabase);
  /* Recover stuck `status: 'pending'` records from a crash mid-render.
   * `runAsSystem` is required — `File` is tenant-isolated and strict
   * mode rejects unscoped queries. Lazy sweep in the preview endpoint
   * covers anything younger than the boot cutoff. */
  runAsSystem(sweepOrphanedPreviews).catch((err) => {
    logger.error('[sweepOrphanedPreviews] Background sweep failed:', err);
  });
  const appConfig = await getAppConfig({ baseOnly: true });
  registerBackgroundTaskShutdown({
    interruptGraceMs: appConfig?.endpoints?.agents?.backgroundTasks?.shutdownInterruptGraceMs,
  });
  configureAgentEventRuntime(appConfig?.endpoints?.agents?.eventDriven);
  warnOnUnreachableDeliveryPaths(appConfig);
  initializeFileStorage(appConfig);
  const projectRoot = path.resolve(__dirname, '../..');
  // Plugin hooks execute only when the operator opts in via DEPLOYMENT_PLUGIN_HOOKS;
  // without it, declared hook documents load as parsed-but-inert with a warning.
  await initializeDeploymentPlugins({
    projectRoot,
    hookCapabilities: getDeploymentPluginHookCapabilities(),
  });
  // Hand the run seam its plugin-hook source without a packages/api-internal
  // agents -> plugins import (see agents/hooks/source.ts).
  setPluginHookSource({
    hasHooks: hasDeploymentPluginHooks,
    hasToolApprovalHooks: hasDeploymentPluginToolApprovalHooks,
    register: registerDeploymentPluginHooks,
  });
  await initializeDeploymentSkills({
    projectRoot,
    additionalSkills: getDeploymentPluginSkills(),
  });
  initializeGitHubSkillSync(appConfig);
  startExpiredFileSweep({ appConfig, loadAppConfig: getAppConfig });
  // Register any programmatic tool-approval policy hooks declared in
  // `endpoints.agents.toolApproval.hooks`. Honor the `enabled` kill switch: when tool
  // approval is off we pass no hooks, so a disabled endpoint imports/runs nothing (and any
  // previously loaded batch is unregistered). Hooks are read from the BASE config only —
  // they register once, process-wide; per-user/tenant differences belong inside the hook
  // (via its context), not in per-override module lists.
  const toolApproval = appConfig?.endpoints?.agents?.toolApproval;
  await loadToolApprovalHooks(toolApproval?.enabled ? toolApproval.hooks : undefined, {
    basePath: path.resolve(__dirname, '../..'),
  });
  await runAsSystem(async () => {
    await performStartupChecks(appConfig);
    await updateInterfacePermissions({ appConfig, getRoleByName, updateAccessPermissions });
  });

  /* Route modules build their rate limiters as they load, so they load only after the
   * startup checks have applied `rateLimits` from librechat.yaml. */
  const routes = require('./routes');

  const indexPath = path.join(appConfig.paths.dist, 'index.html');
  let indexHTML = fs.readFileSync(indexPath, 'utf8');

  // In order to provide support to serving the application in a sub-directory
  // We need to update the base href if the DOMAIN_CLIENT is specified and not the root path
  if (process.env.DOMAIN_CLIENT) {
    const clientUrl = new URL(process.env.DOMAIN_CLIENT);
    const baseHref = clientUrl.pathname.endsWith('/')
      ? clientUrl.pathname
      : `${clientUrl.pathname}/`;
    if (baseHref !== '/') {
      logger.info(`Setting base href to ${baseHref}`);
      indexHTML = indexHTML.replace(/base href="\/"/, `base href="${baseHref}"`);
    }
  }

  /* The composer lays out against whether a footer bar sits beneath it, and
     `/api/config` answers that only after it has painted. One shell serves every
     request, before there is a caller whose overrides could be resolved, so the
     answer is the deployment's base configuration; `/api/config` resolves the
     caller's and the client prefers it. */
  indexHTML = injectConfiguredFooterBootstrap(indexHTML, {
    customFooter: process.env.CUSTOM_FOOTER,
    interfaceConfig: appConfig?.interfaceConfig,
  });

  const cspPolicy = createCspPolicy();
  const shellCache = shellCacheHeaders(cspPolicy != null);

  const sendIndexHtml = (req, res) => {
    res.set(shellCache);
    res.vary(QUERY_DEVTOOLS_HEADER);

    const lang = req.cookies.lang || req.headers['accept-language']?.split(',')[0] || 'en-US';
    const saneLang = escapeHtmlAttribute(lang);
    let updatedIndexHtml = indexHTML.replace(/lang="en-US"/g, () => `lang="${saneLang}"`);
    updatedIndexHtml = maybeInjectQueryDevtoolsBootstrap(updatedIndexHtml, req);

    /* Nonce last: every injected script above must be stamped too. */
    if (cspPolicy) {
      const csp = issueCsp(cspPolicy);
      res.set(csp.headerName, csp.headerValue);
      updatedIndexHtml = applyCspNonce(updatedIndexHtml, csp.nonce);
    }

    res.type('html');
    res.send(updatedIndexHtml);
  };

  app.get('/health', (_req, res) => res.status(200).send('OK'));
  app.get('/livez', (_req, res) => res.status(200).send('OK'));
  app.get('/readyz', (_req, res) => {
    if (!serverReady) {
      return res.status(503).send('NOT_READY');
    }
    return res.status(200).send('OK');
  });

  /* Middleware */
  app.use(requestContextMiddleware);
  app.use('/api/agents/chat', agentStartupIngressMiddleware);
  app.use(metricsMiddleware);
  app.use(noIndex);
  /* NOSTROMO_WHATSAPP_RAW_WEBHOOK_V1: register before express.json consumes the body. */
  if (process.env.NOSTROMO_WHATSAPP_ENABLED === '1') {
    const { mountConfiguredWhatsAppWebhook } = require('./native-whatsapp-ingress.cjs');
    const { acceptWhatsAppWebhook, whatsappNotification } = require('@librechat/vx/dist/src/adapters/whatsappInbound.js');
    const { buildAgentEventDelivery } = require('@librechat/vx/dist/src/events/agentEvents.js');
    const { createAgentTriggerEnvelope, getAgentTriggerIdempotencyKey } = require('@librechat/api');
    mountConfiguredWhatsAppWebhook({ app, express, env: process.env, acceptWhatsAppWebhook,
      whatsappNotification, buildAgentEventDelivery, createAgentTriggerEnvelope,
      getAgentTriggerIdempotencyKey, enqueueAgentTrigger, getAgentTriggerDelivery });
  } else {
    require('./native-whatsapp-ingress.cjs').mountDisabledWhatsAppReadback(app);
  }
  app.use(express.json({ limit: '3mb' }));
  app.use(express.urlencoded({ extended: true, limit: '3mb' }));
  app.use(handleJsonParseError);

  /**
   * Express 5 Compatibility: Make req.query writable for mongoSanitize
   * In Express 5, req.query is read-only by default, but express-mongo-sanitize needs to modify it
   */
  app.use((req, _res, next) => {
    Object.defineProperty(req, 'query', {
      ...Object.getOwnPropertyDescriptor(req, 'query'),
      value: req.query,
      writable: true,
    });
    next();
  });

  app.use(mongoSanitize());
  app.use(cors());
  app.use(cookieParser());

  if (!isEnabled(DISABLE_COMPRESSION)) {
    app.use(compression());
  } else {
    console.warn('Response compression has been disabled via DISABLE_COMPRESSION.');
  }

  app.get('/index.html', sendIndexHtml);
  app.use(staticCache(appConfig.paths.dist));
  app.use(staticCache(appConfig.paths.fonts));
  app.use(staticCache(appConfig.paths.assets));

  if (telemetry.enabled) {
    app.use(telemetry.telemetryMiddleware);
  }
  app.use('/api/agents/chat', agentStartupTelemetryMiddleware);

  if (!ALLOW_SOCIAL_LOGIN) {
    console.warn('Social logins are disabled. Set ALLOW_SOCIAL_LOGIN=true to enable them.');
  }

  /* OAUTH */
  app.use(passport.initialize());
  passport.use(jwtLogin());
  passport.use(passportLogin());

  /* LDAP Auth */
  if (process.env.LDAP_URL && process.env.LDAP_USER_SEARCH_BASE) {
    passport.use(ldapLogin);
  }

  if (isEnabled(ALLOW_SOCIAL_LOGIN)) {
    await configureSocialLogins(app, appConfig);
  }

  /* Per-request capability cache — must be registered before any route that calls hasCapability */
  app.use(capabilityContextMiddleware);

  /* Pre-auth tenant context for unauthenticated routes that need tenant scoping.
   * The reverse proxy / auth gateway sets `X-Tenant-Id` header for multi-tenant deployments. */
  app.use('/oauth', preAuthTenantMiddleware, routes.oauth);
  /* API Endpoints */
  app.use('/api/auth', preAuthTenantMiddleware, routes.auth);
  app.use('/api/insights', routes.insights);
  app.use('/api/admin', routes.adminAuth);
  app.use('/api/admin/config', routes.adminConfig);
  app.use('/api/admin/code-environments', routes.adminCodeEnvironments);
  app.use('/api/code-environments', routes.codeEnvironments);
  app.use('/api/admin/langfuse', routes.adminLangfuse);
  app.use('/api/admin/grants', routes.adminGrants);
  app.use('/api/admin/groups', routes.adminGroups);
  app.use('/api/admin/roles', routes.adminRoles);
  app.use('/api/admin/skills', routes.adminSkills);
  app.use('/api/admin/users', routes.adminUsers);
  app.use('/api/admin/audit-log', routes.adminAuditLog);
  app.use('/api/actions', routes.actions);
  app.use('/api/keys', routes.keys);
  app.use('/api/api-keys', routes.apiKeys);
  app.use('/api/user', routes.user);
  app.use('/api/search', routes.search);
  app.use('/api/messages', routes.messages);
  app.use('/api/convos', routes.convos);

  /* NOSTROMO_E5_OBJECTIVE_AGREEMENT_ROUTE_V1 */
  {
    const objectiveRuntime = path.resolve(__dirname, '../../../nostromo/runtime/e5-metrics-20261121-r1');
    const { createObjectiveAgreementRouter, createOwnedTurnInterpreter: createBaseOwnedTurnInterpreter } = require(path.join(objectiveRuntime, 'objective-agreement-api.cjs'));
    const { NativeObjectiveAgreement, mongoConversationAgreementStore, createOwnedUserMessageReader } =
      require(path.join(objectiveRuntime, 'src/librechat/nativeObjectiveAgreement.js'));
    const { createOwnedTurnInterpreterWithDirectoryLimit, guardDirectoryObjectiveAgreement, validateDirectoryProposal } =
      require('./nostromo-objective-proposal-adapter.cjs');
    const { argumentCommitment: directoryArgumentCommitment } = require(path.join(objectiveRuntime, 'src/cockpit/governedMcpDispatch.js'));
    const directoryCwd = require(path.join(objectiveRuntime, 'src/librechat/nativeMetricsExecution.js')).METRICS_CWD;
    const interpretSavedLocalRead = require('@librechat/vx/dist/src/intent/intentInterpreter.js').interpretSavedLocalRead;
    const createOwnedTurnInterpreter = (options) => createOwnedTurnInterpreterWithDirectoryLimit(
      createBaseOwnedTurnInterpreter(options), options,
    );
    const directoryMessagesFor = () => mongoose.connection.db?.collection('messages') ?? null;
    const interpretTurnFor = createOwnedTurnInterpreter({ messagesFor: directoryMessagesFor, interpretSavedLocalRead });
    const validateOwnedDirectoryPlan = (scope, plan) => validateDirectoryProposal({
      scope, plan, interpretDiscoveryTurn: interpretTurnFor, expectedCwd: directoryCwd, argumentCommitment: directoryArgumentCommitment,
    });
    const { requireJwtAuth } = require('./middleware');
    const objectiveServiceFor = () => {
      const collection = mongoose.connection.db?.collection('conversations');
      if (!collection) return null;
      return guardDirectoryObjectiveAgreement(
        new NativeObjectiveAgreement(mongoConversationAgreementStore(collection)),
        { validateProposal: validateOwnedDirectoryPlan },
      );
    };
    /* NOSTROMO_SEMANTIC_HOST_PRODUCER_V1 */
    const { createNativeSemanticTurnReader, registerNativeSemanticTurnReader } =
      require('@librechat/vx/dist/src/librechat/nativeObjectiveAgreement.js');
    registerNativeSemanticTurnReader(app, createNativeSemanticTurnReader({
      agentId: 'agent_9ex2a9buul2cwzyo',
      agreementsFor: objectiveServiceFor,
      messagesFor: directoryMessagesFor,
    }));

    const { createNativeStatusExecutor } = require(path.join(objectiveRuntime, 'native-status-runtime.cjs'));
    const { createNativeMcpStatusPort } = require(path.join(objectiveRuntime, 'native-mcp-status-port.cjs'));
    const { NativeObjectiveReceiptStore } = require(path.join(objectiveRuntime, 'src/librechat/nativeObjectiveReceipts.js'));
    const { executeNativeStatus } = require(path.join(objectiveRuntime, 'src/librechat/nativeStatusExecution.js'));
    const mcpServices = require('./services/MCP');
    const { getMCPManager, getMCPServersRegistry, getFlowStateManager } = require('../config');
    const { getLogStores } = require('../cache');
    const { CacheKeys } = require('librechat-data-provider');
    const executeStatusFor = createNativeStatusExecutor({
      serviceFor: objectiveServiceFor, collectionFor: () => mongoose.connection.db?.collection('conversations'),
      services: mcpServices, managerFor: getMCPManager, registryFor: getMCPServersRegistry,
      flowManagerFor: () => getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
      expectedCommand: '/home/elkakas314/librechat/nostromo/bin/nostromo-mcp-wrapper.sh',
      createPort: createNativeMcpStatusPort, ReceiptStore: NativeObjectiveReceiptStore, executeNativeStatus,
    });
    // NOSTROMO E5 fixed authenticated R0 metrics lane, no user-selected command.
    const { createNativeMetricsExecutor } = require(path.join(objectiveRuntime, 'native-metrics-runtime.cjs'));
    const { createNativeMcpMetricsPort } = require(path.join(objectiveRuntime, 'native-mcp-metrics-port.cjs'));
    const { NativeObjectiveDispatchLedger } = require(path.join(objectiveRuntime, 'src/librechat/nativeObjectiveDispatchLedger.js'));
    const { executeNativeMetrics, METRICS_CWD } = require(path.join(objectiveRuntime, 'src/librechat/nativeMetricsExecution.js'));
    const executeMetricsFor = createNativeMetricsExecutor({
      serviceFor: objectiveServiceFor, collectionFor: () => mongoose.connection.db?.collection('conversations'),
      services: mcpServices, managerFor: getMCPManager, registryFor: getMCPServersRegistry,
      flowManagerFor: () => getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
      expectedCommand: '/home/elkakas314/librechat/nostromo/bin/nostromo-mcp-wrapper.sh',
      expectedCwd: METRICS_CWD,
      createPort: createNativeMcpMetricsPort, ReceiptStore: NativeObjectiveReceiptStore,
      Ledger: NativeObjectiveDispatchLedger, executeNativeMetrics,
    });

    const { createNativeReadTurnRuntime, createNativeReadTurnAgentRunner } = require(path.join(objectiveRuntime, 'native-read-turn-runtime.cjs'));
    const { createNativeArgumentPresentationStore, executeNativeConfirmedTurnTool } =
      require(path.join(objectiveRuntime, 'src/librechat/nativeGovernedExecution.js'));
    const { argumentCommitment, validateToolArguments } =
      require(path.join(objectiveRuntime, 'src/cockpit/governedMcpDispatch.js'));
    const runNativeAgent = createNativeReadTurnAgentRunner({
        ...require('@librechat/agents'),
        ...require('@librechat/agents/langchain/messages'),
        ...require('@librechat/agents/langchain/tools'),
        z: require('zod').z,
        createRouteReader: require('@librechat/vx/dist/src/llm/nativeOllamaHostRouteInput.js').createNativeOllamaHostRouteInputReader,
        createBindingResolver: require('@librechat/vx/dist/src/llm/nativeOllamaAgentClientBinding.js').createNativeOllamaAgentClientRunBindingResolver,
        readDiagnosticReceipt: async (scope, ref) => {
          const collection=mongoose.connection.db?.collection('conversations');
          const agreements=objectiveServiceFor();
          if(!collection||!agreements)return null;
          const history=await new NativeObjectiveReceiptStore(collection,agreements).history(scope);
          if(history?.status!=='READ_OK'||history.authority!==false||history.conversationId!==scope.conversationId)return null;
          const matches=history.items.filter(item=>item.receiptRef===ref);
          return matches.length===1?matches[0]:null;
        },
      });
    let receiptDiagnosticRuntime;
    if(process.env.NOSTROMO_RECEIPT_DIAGNOSTIC_ENABLED==='1'){
      const {createReceiptDiagnosticRuntime}=require(path.join(objectiveRuntime,'native-receipt-diagnostic-runtime.cjs'));
      const {consumeReceiptDiagnostic}=require(path.join(objectiveRuntime,'src/librechat/nativeReceiptDiagnostic.js'));
      const {buildReceiptFeedbackDelivery,publishReceiptFeedback}=require(path.join(objectiveRuntime,'src/events/agentEvents.js'));
      const {createAgentTriggerEnvelope,getAgentTriggerIdempotencyKey,AgentTriggerExecutionError,AgentTriggerDeliveryDeferredError}=require('@librechat/api');
      receiptDiagnosticRuntime=createReceiptDiagnosticRuntime({
        receiptsFor: async ()=>{
          const collection=mongoose.connection.db?.collection('conversations');
          const agreements=objectiveServiceFor();
          return collection&&agreements?new NativeObjectiveReceiptStore(collection,agreements):null;
        },
        buildReceiptFeedbackDelivery,publishReceiptFeedback,consumeReceiptDiagnostic,
        createAgentTriggerEnvelope,getAgentTriggerIdempotencyKey,AgentTriggerExecutionError,AgentTriggerDeliveryDeferredError,
        run:runNativeAgent,enqueue:enqueueAgentTrigger,readDelivery:getAgentTriggerDelivery,
      });
      const {createReceiptDiagnosticRecovery}=require(path.join(objectiveRuntime,'native-receipt-diagnostic-recovery.cjs'));
      const recovery=createReceiptDiagnosticRecovery({
        collectionFor:()=>mongoose.connection.db?.collection('conversations'),
        publish:receiptDiagnosticRuntime.publish,
        isPrincipalActive:require('~/models').isAgentTriggerPrincipalActive,
      });
      receiptDiagnosticRuntime={...receiptDiagnosticRuntime,...recovery};
      configureReceiptDiagnostic(receiptDiagnosticRuntime);
    }
    const readTurnRuntime = createNativeReadTurnRuntime({
      serviceFor: objectiveServiceFor, collectionFor: () => mongoose.connection.db?.collection('conversations'),
      readOwnedUserMessage: createOwnedUserMessageReader(() => mongoose.connection.db?.collection('messages') ?? null),
      services: mcpServices, managerFor: getMCPManager, registryFor: getMCPServersRegistry,
      flowManagerFor: () => getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
      expectedCommand: '/home/elkakas314/librechat/nostromo/bin/nostromo-mcp-wrapper.sh',
      expectedCwd: METRICS_CWD, createPresentation: createNativeArgumentPresentationStore,
      executeConfirmedTurn: executeNativeConfirmedTurnTool, argumentCommitment, validateToolArguments,
      ReceiptStore: NativeObjectiveReceiptStore,
      Ledger: NativeObjectiveDispatchLedger,
      discoverSemanticTools: require(path.join(objectiveRuntime, 'src/intent/nostromoDecisionBridge.js')).discoverSemanticTools,
      composeWorkflowPreview: require(path.join(objectiveRuntime, 'src/cockpit/planGraph.js')).composeWorkflowPreview,
      createToolSearch: require('@librechat/agents').createToolSearch,
      interpretDiscoveryTurn: interpretTurnFor,
      runAgreedTool: runNativeAgent,

    });
    const { createNativeR2TurnRuntime } = require(path.join(objectiveRuntime, 'native-r2-turn-runtime.cjs'));
    const { createNativeR2Presentation, executeNativeR2Objective } =
      require(path.join(objectiveRuntime, 'src/librechat/nativeGovernedExecution.js'));
    const r2TurnRuntime = createNativeR2TurnRuntime({
      publishReceiptDiagnostic: receiptDiagnosticRuntime?.publish,
      serviceFor: objectiveServiceFor, collectionFor: () => mongoose.connection.db?.collection('conversations'),
      messagesFor: () => mongoose.connection.db?.collection('messages'),
      readOwnedUserMessage: createOwnedUserMessageReader(() => mongoose.connection.db?.collection('messages') ?? null),
      createPresentation: createNativeR2Presentation, executeObjective: executeNativeR2Objective, argumentCommitment, validateToolArguments,
      services: mcpServices, managerFor: getMCPManager, registryFor: getMCPServersRegistry,
      flowManagerFor: () => getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
      hostConfigFor: async () => {
        if (process.env.NOSTROMO_R2_DIRECTORY_ENABLED !== '1') return null;
        const base = path.resolve(objectiveRuntime, '../..');
        const { pathToFileURL } = require('node:url');
        const { ownerEnvironment } = await import(pathToFileURL(path.join(base, 'mcp/owner-launcher.mjs')).href);
        const { readExactApproval } = await import(pathToFileURL(path.join(base, 'mcp/policy.mjs')).href);
        const config = ownerEnvironment(require('node:os').homedir(), {NOSTROMO_TASK_OWNER: ''});
        if (config.NOSTROMO_MCP_ENABLED !== '1') return null;
        const effectRoot = path.join(base, 'effects');
        const { lstat, realpath } = require('node:fs/promises');
        const st = await lstat(effectRoot);
        if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() ||
            (st.mode & 0o077) !== 0 || await realpath(effectRoot) !== effectRoot) return null;
        return { expectedCommand: path.join(base, 'bin/nostromo-mcp-wrapper.sh'), effectRoot,
          approvalDir: config.NOSTROMO_APPROVAL_DIR, readExactApproval };
      },
    });
    const { createNativeVerifiedResultReader, createNativeVerifiedResultAdmission } = require(path.join(objectiveRuntime, 'native-verified-result.cjs'));
    const {
      createObjectiveConfirmationGate,
      createProposalOnlyReadTurnRuntime,
    } = require('./nostromo-objective-proposal-gate.cjs');
    const resultConversationsFor = () => mongoose.connection.db?.collection('conversations') ?? null;
    const resultMessagesFor = () => mongoose.connection.db?.collection('messages') ?? null;
    const resultReader = createNativeVerifiedResultReader({
      serviceFor: objectiveServiceFor,
      receiptStoreFor: (service) => new NativeObjectiveReceiptStore(resultConversationsFor(), service),
      ledgerFor: (service, store, scope, plan) => new NativeObjectiveDispatchLedger(resultConversationsFor(), service, store, scope, plan),
      conversationsFor: resultConversationsFor, messagesFor: resultMessagesFor,
      readOwnedUserMessage: createOwnedUserMessageReader(resultMessagesFor),
      interpretTurnFor: createOwnedTurnInterpreter({ messagesFor: resultMessagesFor, interpretSavedLocalRead: require('@librechat/vx/dist/src/intent/intentInterpreter.js').interpretSavedLocalRead }),
    });
    app.locals.nostromoVerifiedResultAdmission = createNativeVerifiedResultAdmission({
      serviceFor: objectiveServiceFor, readResult: resultReader,
      conversationsFor: resultConversationsFor, messagesFor: resultMessagesFor,
    });
    const { createNativeManojosReadbackRouter } = require(path.join(objectiveRuntime, 'native-manojos-readback-router.cjs'));
    app.use('/api/nostromo/targets/manojos/readback', createNativeManojosReadbackRouter({
      express, requireJwtAuth, services: mcpServices, managerFor: getMCPManager,
      registryFor: getMCPServersRegistry,
      flowManagerFor: () => getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
      expectedUrl: 'http://127.0.0.1:8891/mcp',
    }));
    const { createNativeC39TurnRuntime } = require(path.join(objectiveRuntime, 'native-c39-turn-runtime.cjs'));
    const c39TurnRuntime = createNativeC39TurnRuntime({
      serviceFor: objectiveServiceFor, collectionFor: () => mongoose.connection.db?.collection('conversations'),
      messagesFor: () => mongoose.connection.db?.collection('messages'),
      readOwnedUserMessage: createOwnedUserMessageReader(() => mongoose.connection.db?.collection('messages') ?? null),
      services: mcpServices, managerFor: getMCPManager, registryFor: getMCPServersRegistry,
      flowManagerFor: () => getFlowStateManager(getLogStores(CacheKeys.FLOWS)), validateToolArguments,
      modulesFor: () => ({
        ...require(path.join(objectiveRuntime, 'src/librechat/nativeGovernedExecution.js')),
        ...require(path.join(objectiveRuntime, 'src/librechat/nativeObjectiveReceipts.js')),
        ...require(path.join(objectiveRuntime, 'src/librechat/nativeObjectiveDispatchLedger.js')),
        ...require(path.join(objectiveRuntime, 'src/librechat/nativeC39Control.js')),
        ...require(path.join(objectiveRuntime, 'src/librechat/nativeC39Acceptance.js')),
        ...require('@librechat/vx/dist/src/cockpit/governedMcpDispatch.js'),
      }),
      hostConfigFor: async () => {
        const { pathToFileURL } = require('node:url');
        const base = path.resolve(objectiveRuntime, '../..');
        const { ownerEnvironment } = await import(pathToFileURL(path.join(base, 'mcp/owner-launcher.mjs')).href);
        const config = ownerEnvironment(require('node:os').homedir(), {NOSTROMO_TASK_OWNER: ''});
        if(config.NOSTROMO_MCP_ENABLED !== '1')return null;
        return {expectedCommand:path.join(base,'bin/nostromo-mcp-wrapper.sh'),approvalDir:config.NOSTROMO_APPROVAL_DIR};
      },
    });
    app.use('/api/nostromo/objectives', createObjectiveAgreementRouter({
      express, requireJwtAuth: createObjectiveConfirmationGate(requireJwtAuth), serviceFor: objectiveServiceFor, interpretTurnFor: createOwnedTurnInterpreter({messagesFor: () => mongoose.connection.db?.collection('messages') ?? null, interpretSavedLocalRead: require('@librechat/vx/dist/src/intent/intentInterpreter.js').interpretSavedLocalRead}), readOwnedUserMessage: createOwnedUserMessageReader(() => mongoose.connection.db?.collection('messages') ?? null), executeStatusFor: async (req,...args) => {
        const result=await executeStatusFor(req,...args);
        if(typeof req.path==='string'&&req.path.endsWith('/execute-turn')&&
           result.status==='VERIFIED'&&result.observation?.mcpLive===true&&result.recovered!==true&&
           /^nostromo-receipt:[a-f0-9]{64}$/.test(result.receiptRef??'')&&req.res&&!req.res.headersSent){
          try{req.res.setHeader('X-Nostromo-Dispatch-Fresh','1');}catch{}
        }
        return result;
      }, readStatusFor: executeStatusFor.readLatest, readHistoryFor: async (_req, scope) => {
        const collection = mongoose.connection.db?.collection('conversations');
        const service = objectiveServiceFor();
        if (!collection || !service) throw Error('HISTORY_UNAVAILABLE');
        return new NativeObjectiveReceiptStore(collection, service).history(scope);
      }, executeMetricsFor, readTurnRuntime: {...createProposalOnlyReadTurnRuntime(readTurnRuntime),
        async execute(req,scope,body){
          const result=await readTurnRuntime.execute(req,scope,body);
          if(result?.status==='VERIFIED'&&result.authority===false&&result.recovered!==true&&
             (result.observation?.mcpRead===true||result.observation?.gitRead===true||result.observation?.directoryRead===true||result.observation?.taskRead===true||result.observation?.inventoryRead===true||result.observation?.cliRead===true)&&
             /^nostromo-receipt:[a-f0-9]{64}$/.test(result.receiptRef??'')&&
             typeof req.path==='string'&&req.path.endsWith('/execute-turn')&&req.res&&!req.res.headersSent){
            try{
              const service=objectiveServiceFor(req),collection=resultConversationsFor();
              const plan=await service.resolveConfirmed(scope,body.plan_version,body.plan_hash);
              if(plan&&collection&&(readTurnRuntime.supportsRead(plan.capability_refs[0])||readTurnRuntime.supportsAgentRead?.(plan.capability_refs[0])===true)){
                const {readBoundProjection}=require(path.join(objectiveRuntime,'native-read-turn-runtime.cjs'));
                const projection=await readBoundProjection({collection,agreements:service,
                  receipts:new NativeObjectiveReceiptStore(collection,service),Ledger:NativeObjectiveDispatchLedger,
                  scope,plan,receiptRef:result.receiptRef});
                if(projection)req.res.setHeader('X-Nostromo-Dispatch-Fresh','1');
              }
            }catch{/* Verified receipt remains available even when projection return is unavailable. */}
          }
          return result;
        },
      }, r2TurnRuntime, c39TurnRuntime,
    }));
  }
  app.use('/api/traces', routes.traces);
  app.use('/api/presets', routes.presets);
  app.use('/api/projects', routes.projects);
  app.use('/api/prompts', routes.prompts);
  app.use('/api/skills', routes.skills);
  app.use('/api/categories', routes.categories);
  app.use('/api/endpoints', routes.endpoints);
  app.use('/api/balance', routes.balance);
  app.use('/api/models', routes.models);
  app.use('/api/config', preAuthTenantMiddleware, optionalJwtAuth, routes.config);
  app.use('/api/assistants', routes.assistants);
  app.use('/api/files', await routes.files.initialize());
  app.use(
    '/images/',
    createValidateImageRequest({
      secureImageLinks: appConfig.secureImageLinks,
    }),
    routes.staticRoute,
  );
  app.use('/api/share', preAuthTenantMiddleware, routes.share);
  app.use('/api/roles', routes.roles);
  app.use('/api/agents/chat', rejectChatStartsUntilReady);
  app.use('/api/agents', routes.agents);
  app.use('/api/banner', routes.banner);
  app.use('/api/memories', routes.memories);
  app.use('/api/schedules', rejectScheduleWritesUntilReady, routes.schedules);
  app.use('/api/permissions', routes.accessPermissions);

  app.use('/api/tags', routes.tags);
  app.use('/api/mcp', routes.mcp);
  // NOSTROMO_SIWC_ROUTE_MOUNT_V1
  app.use('/api/nostromo/siwc', routes.siwc);
  app.use('/api/rum', routes.rum);

  app.use('/metrics', metricsRouter);

  app.use('/api', routes.openapi);

  /** 404 for unmatched API routes */
  app.use('/api', apiNotFound);

  /** SPA fallback - serve index.html for all unmatched routes */
  app.use(createSpaFallback(sendIndexHtml));

  /** Record trace errors before the final error controller. */
  if (telemetry.enabled) {
    app.use(telemetry.telemetryErrorMiddleware);
  }
  /** Error handler (must be last - Express identifies error middleware by its 4-arg signature) */
  app.use(ErrorController);

  configureGenerationStreams();

  const server = app.listen(port, host, async (err) => {
    if (err) {
      logger.error('Failed to start server:', err);
      process.exit(1);
    }

    if (host === '0.0.0.0') {
      logger.info(
        `Server listening on all interfaces at port ${port}. Use http://localhost:${port} to access it`,
      );
    } else {
      logger.info(`Server listening at http://${host == '0.0.0.0' ? 'localhost' : host}:${port}`);
    }

    /**
     * The listen callback is async, so any rejection from these awaits would
     * otherwise be detached from `startServer().catch(...)` (which only
     * catches errors that happen before `app.listen`). Without explicit
     * handling, the global `unhandledRejection` handler would swallow init
     * failures and leave the server listening but only partially
     * initialized — passing liveness checks while serving broken requests.
     */
    try {
      await runAsSystem(async () => {
        await initializeMCPs();
        await initializeOAuthReconnectManager();
      });
      await checkMigrations();

      const inspectFlags = process.execArgv.some((arg) => arg.startsWith('--inspect'));
      if (inspectFlags || isEnabled(process.env.MEM_DIAG)) {
        memoryDiagnostics.start();
      }
      await initializeAgentTriggerService({
        address: server.address(),
        completionResultBatchSize:
          appConfig?.endpoints?.agents?.backgroundTasks?.completionResultBatchSize,
        idlePolling: appConfig?.endpoints?.agents?.eventDriven?.idlePolling,
      });
      const scheduleEngineArmed = (await initializeScheduleEngine()) != null;
      scheduleEngineState = scheduleEngineArmed ? 'armed' : 'unavailable';
      if (!scheduleEngineArmed) {
        // Terminal, not transient: arming is attempted once, so schedule writes are refused
        // for the life of this process. Logged at error level because the only other signal
        // an operator gets is a 503 on every write — every other health signal stays green.
        logger.error(
          '[schedules] write routes are PERMANENTLY unavailable in this process: the engine did not arm. ' +
            'Resolve the cause logged above and restart.',
        );
      }
      serverReady = true;
      logger.info('Server readiness checks passing.');
    } catch (initErr) {
      serverReady = false;
      logger.error('Post-listen initialization failed:', initErr);
      process.exit(1);
    }
  });

  configureServerTimeouts(server);
  logger.info('HTTP server timeout configuration', {
    keepAliveTimeout: server.keepAliveTimeout,
    keepAliveTimeoutBuffer: server.keepAliveTimeoutBuffer,
    headersTimeout: server.headersTimeout,
    requestTimeout: server.requestTimeout,
  });

  setupGracefulShutdown(server);
};

/**
 * Boot rejections (e.g. `connectDb`, `getAppConfig`, `performStartupChecks`)
 * must remain fail-fast: a half-initialized process with no listening HTTP
 * server should die immediately so the orchestrator restarts it, instead of
 * being kept alive by the `unhandledRejection` handler below until the
 * liveness probe eventually times out. Mirrors the pattern in
 * `experimental.js`.
 */
startServer().catch((err) => {
  logger.error('Failed to start server:', err);
  process.exit(1);
});

let messageCount = 0;
process.on('uncaughtException', (err) => {
  if (!err.message.includes('fetch failed')) {
    logger.error('There was an uncaught error:', err);
  }

  if (err.message && err.message?.toLowerCase()?.includes('abort')) {
    logger.warn('There was an uncatchable abort error.');
    return;
  }

  if (err.message.includes('GoogleGenerativeAI')) {
    logger.warn(
      '\n\n`GoogleGenerativeAI` errors cannot be caught due to an upstream issue, see: https://github.com/google-gemini/generative-ai-js/issues/303',
    );
    return;
  }

  if (err.message.includes('fetch failed')) {
    if (messageCount === 0) {
      logger.warn('Meilisearch error, search will be disabled');
      messageCount++;
    }

    return;
  }

  if (err.message.includes('OpenAIError') || err.message.includes('ChatCompletionMessage')) {
    logger.error(
      '\n\nAn Uncaught `OpenAIError` error may be due to your reverse-proxy setup or stream configuration, or a bug in the `openai` node package.',
    );
    return;
  }

  if (err.stack && err.stack.includes('@librechat/agents')) {
    logger.error(
      '\n\nAn error occurred in the agents system. The error has been logged and the app will continue running.',
      {
        message: err.message,
        stack: err.stack,
      },
    );
    return;
  }

  if (isEnabled(process.env.CONTINUE_ON_UNCAUGHT_EXCEPTION)) {
    logger.error('Unhandled error encountered. The app will continue running.', {
      name: err?.name,
      message: err?.message,
      stack: err?.stack,
    });
    return;
  }

  process.exit(1);
});

/**
 * Unhandled promise rejection handler.
 *
 * Node 15+ terminates the process by default when a promise rejection is
 * unhandled. MCP OAuth reconnect storms and streamable-HTTP transport resets
 * can produce transient fire-and-forget rejections (ECONNRESET, token refresh
 * races) that are recoverable — the server should log and keep serving other
 * requests rather than silently crash under load.
 *
 * Non-Error reasons are forwarded as-is so structured payloads (e.g.
 * `{ code: "ECONNRESET", errno: -104 }`) survive instead of being collapsed to
 * "[object Object]" by `String()`.
 */
process.on('unhandledRejection', (reason) => {
  if (reason instanceof Error) {
    logger.error('Unhandled promise rejection. The app will continue running.', {
      name: reason.name,
      message: reason.message,
      stack: reason.stack,
      cause: reason.cause,
    });
    return;
  }
  logger.error('Unhandled promise rejection. The app will continue running.', { reason });
});

/** Export app for easier testing purposes */
module.exports = app;
