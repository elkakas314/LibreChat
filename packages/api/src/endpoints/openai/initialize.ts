import { ErrorTypes, EModelEndpoint, mapModelToAzureConfig, ReasoningEffort } from 'librechat-data-provider';
import type {
  InitializeResultBase,
  OpenAIConfigOptions,
  ProviderInitializeParams,
  UserKeyValues,
} from '~/types';
import {
  mergeHeaders,
  resolveHeaders,
  isUserProvided,
  checkUserKeyExpiry,
  getAzureCredentials,
} from '~/utils';
import { resolveModelTransportTimeouts } from '~/agents/config';
import { getOpenAIEndpointParameters } from './parameters';
import { resolveEndpointRuntime } from '~/types';
import { validateEndpointURL } from '~/auth';
import { getOpenAIConfig } from './config';

/**
 * Admin-configured base URL for a built-in OpenAI-family endpoint, or `undefined`
 * when the endpoint is served by OpenAI/Azure directly.
 *
 * Read at call time rather than module load so environment changes apply, and
 * shared with callers that must know the endpoint a built-in provider actually
 * talks to before claiming its contract. May be the `user_provided` sentinel,
 * which resolves to a per-user value only after a database read.
 */
export function getBuiltInBaseURL(endpoint?: string | null): string | undefined {
  if (endpoint === EModelEndpoint.openAI) {
    return process.env.OPENAI_REVERSE_PROXY;
  }
  if (endpoint === EModelEndpoint.azureOpenAI) {
    return process.env.AZURE_OPENAI_BASEURL;
  }
  return undefined;
}

/**
 * Initializes OpenAI options for agent usage. This function always returns configuration
 * options and never creates a client instance (equivalent to optionsOnly=true behavior).
 *
 * @param params - Configuration parameters
 * @returns Promise resolving to OpenAI configuration options
 * @throws Error if API key is missing or user key has expired
 */
export async function initializeOpenAI(
  params: ProviderInitializeParams,
): Promise<InitializeResultBase> {
  const { endpoint, model_parameters, db } = params;
  const { appConfig, user, requestBody } = resolveEndpointRuntime(params);
  const openAIConfig = appConfig?.endpoints?.[EModelEndpoint.openAI];
  const allConfig = appConfig?.endpoints?.all;
  const { PROXY, OPENAI_API_KEY, AZURE_API_KEY } = process.env;

  const { key: expiresAt } = requestBody;
  const modelName = model_parameters?.model as string | undefined;
  const hasSiwcMarker = model_parameters?.siwcOAuthTransport === true;
  const siwcOAuthTransport =
    hasSiwcMarker && model_parameters?.apiKey === 'siwc-managed-no-secret';
  let siwcFetch: typeof fetch | undefined;
  if (hasSiwcMarker) {
    const req = 'req' in params ? params.req : undefined;
    const siwcService = req?.app?.locals?.nostromoSiwcConnectionService as
      | { createConversationFetch?: (userId: string, model: string) => typeof fetch }
      | undefined;
    if (
      !siwcOAuthTransport ||
      endpoint !== EModelEndpoint.openAI ||
      modelName !== 'gpt-6-luna' ||
      typeof user?.id !== 'string' ||
      typeof siwcService?.createConversationFetch !== 'function'
    ) {
      throw new Error('SIWC_CONVERSATION_ROUTE_UNAVAILABLE');
    }
    siwcFetch = siwcService.createConversationFetch(user.id, modelName);
  }

  const credentials = {
    [EModelEndpoint.openAI]: OPENAI_API_KEY,
    [EModelEndpoint.azureOpenAI]: AZURE_API_KEY,
  };

  const configuredBaseURL = getBuiltInBaseURL(endpoint);

  const userProvidesKey = isUserProvided(credentials[endpoint as keyof typeof credentials]);
  const userProvidesURL = isUserProvided(configuredBaseURL);
  const isAzureOpenAI = endpoint === EModelEndpoint.azureOpenAI;
  const azureConfig = isAzureOpenAI && appConfig?.endpoints?.[EModelEndpoint.azureOpenAI];
  const mappedAzureConfig = azureConfig
    ? mapModelToAzureConfig({
        modelName: modelName || '',
        modelGroupMap: azureConfig.modelGroupMap,
        groupMap: azureConfig.groupMap,
      })
    : null;
  const needsUserKey = !siwcOAuthTransport && userProvidesKey && !mappedAzureConfig;
  const needsUserURL = !siwcOAuthTransport && userProvidesURL && !mappedAzureConfig?.baseURL;

  let userValues: UserKeyValues | null = null;
  if (expiresAt && (needsUserKey || needsUserURL)) {
    checkUserKeyExpiry(expiresAt, endpoint);
  }
  if (needsUserKey || needsUserURL) {
    userValues = await db.getUserKeyValues({ userId: user?.id ?? '', name: endpoint });
  }

  let apiKey = siwcOAuthTransport
    ? 'siwc-managed-no-secret'
    : userProvidesKey
      ? userValues?.apiKey
      : credentials[endpoint as keyof typeof credentials];
  const baseURL = siwcOAuthTransport
    ? undefined
    : userProvidesURL
      ? userValues?.baseURL
      : configuredBaseURL;

  const clientOptions: OpenAIConfigOptions = siwcOAuthTransport
    ? {
        reverseProxyUrl: undefined,
        headers: undefined,
        transportTimeouts: resolveModelTransportTimeouts(appConfig?.endpoints?.agents),
        streaming: true,
      }
    : {
        proxy: PROXY ?? undefined,
        reverseProxyUrl: baseURL || undefined,
        baseURLIsUserProvided: userProvidesURL,
        allowedAddresses: appConfig?.endpoints?.allowedAddresses,
        transportTimeouts: resolveModelTransportTimeouts(appConfig?.endpoints?.agents),
        streaming: true,
        ...getOpenAIEndpointParameters(appConfig, endpoint, modelName),
      };

  /**
   * Custom headers are forwarded only when the destination URL is admin-trusted.
   * When the user supplies the base URL, withhold them — they may carry
   * `${SECRET}` gateway values or user/OpenID token placeholders resolved later
   * by `resolveConfigHeaders`, which must not reach a user-controlled endpoint.
   */
  const trustedURL = !userProvidesURL;
  const globalHeaders = trustedURL ? allConfig?.headers : undefined;
  const openAIHeaders = trustedURL
    ? mergeHeaders(allConfig?.headers, openAIConfig?.headers)
    : undefined;

  let isServerless = false;

  if (isAzureOpenAI && azureConfig && mappedAzureConfig) {
    const { azureOptions, baseURL: configBaseURL, headers = {}, serverless } = mappedAzureConfig;
    isServerless = serverless === true;

    clientOptions.reverseProxyUrl = configBaseURL ?? clientOptions.reverseProxyUrl;
    if (configBaseURL) {
      clientOptions.baseURLIsUserProvided = false;
    }
    clientOptions.headers = resolveHeaders({
      headers: { ...headers, ...(clientOptions.headers ?? {}) },
      user,
    });
    /** `endpoints.all` headers apply globally, but stay unresolved here — they are
     *  resolved once at request time by `resolveConfigHeaders`. Resolving them now
     *  (in addition) would re-expand already-substituted user values, violating the
     *  env-before-user invariant. Azure-managed headers stay authoritative. */
    if (globalHeaders) {
      clientOptions.headers = mergeHeaders(globalHeaders, clientOptions.headers);
    }

    apiKey = azureOptions.azureOpenAIApiKey;
    clientOptions.azure = !isServerless ? azureOptions : undefined;

    if (isServerless) {
      clientOptions.defaultQuery = azureOptions.azureOpenAIApiVersion
        ? { 'api-version': azureOptions.azureOpenAIApiVersion }
        : undefined;

      if (!clientOptions.headers) {
        clientOptions.headers = {};
      }
      clientOptions.headers['api-key'] = apiKey;
    }
  } else if (isAzureOpenAI) {
    clientOptions.azure =
      userProvidesKey && userValues?.apiKey ? JSON.parse(userValues.apiKey) : getAzureCredentials();
    apiKey = clientOptions.azure ? clientOptions.azure.azureOpenAIApiKey : undefined;
    /** Env-var Azure path has no per-model headers; still honor global `all` headers. */
    if (globalHeaders) {
      clientOptions.headers = { ...globalHeaders };
    }
  } else {
    /**
     * Attach admin-configured custom headers for the built-in OpenAI endpoint
     * (endpoint over global `all`). Kept unresolved here so request-body
     * placeholders resolve at request time via `resolveConfigHeaders`.
     */
    if (openAIHeaders && !siwcOAuthTransport) {
      clientOptions.headers = openAIHeaders;
    }
  }

  if (clientOptions.baseURLIsUserProvided && clientOptions.reverseProxyUrl) {
    await validateEndpointURL(
      clientOptions.reverseProxyUrl,
      endpoint,
      appConfig?.endpoints?.allowedAddresses,
    );
  }

  if (userProvidesKey && !apiKey) {
    throw new Error(
      JSON.stringify({
        type: ErrorTypes.NO_USER_KEY,
      }),
    );
  }

  if (!apiKey) {
    throw new Error(`${endpoint} API Key not provided.`);
  }

  const modelOptions = siwcOAuthTransport
    ? {
        model: modelName,
        useResponsesApi: true,
        reasoning_effort: ReasoningEffort.high,
        zdrEnabled: true,
        user: undefined,
      }
    : {
        ...(model_parameters ?? {}),
        model: modelName,
        user: user?.id,
      };

  const finalClientOptions: OpenAIConfigOptions = {
    ...clientOptions,
    modelOptions,
  };

  const options: InitializeResultBase = getOpenAIConfig(apiKey, finalClientOptions, endpoint);
  if (siwcFetch) {
    options.configOptions = { ...options.configOptions, fetch: siwcFetch };
  }
  if (clientOptions.azure) {
    options.azureOptions = { ...clientOptions.azure };
  }

  /** Set useLegacyContent for Azure serverless deployments */
  if (isServerless) {
    (options as InitializeResultBase).useLegacyContent = true;
  }

  let streamRate: number | undefined;

  if (isAzureOpenAI && azureConfig) {
    streamRate = azureConfig.streamRate;
  } else if (!isAzureOpenAI && openAIConfig) {
    streamRate = openAIConfig.streamRate;
  }

  if (allConfig?.streamRate != null) {
    streamRate = allConfig.streamRate;
  }

  if (streamRate != null) {
    options.llmConfig._lc_stream_delay = streamRate;
  }

  return options;
}
