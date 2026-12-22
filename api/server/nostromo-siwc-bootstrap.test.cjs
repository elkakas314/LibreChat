'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const { initializeNostromoNativeInference } = require('./nostromo-siwc-bootstrap.cjs');

test('native Ollama bootstrap reads the host semantic turn callback at request time', async () => {
  const originalLoad = Module._load;
  const routeInputReader = async () => ({ routes: [] });
  let capturedOptions;
  Module._load = function (request, parent, isMain) {
    if (request.endsWith('/nativeOllamaHostRouteInput.js')) {
      return {
        createNativeOllamaHostRouteInputReader(options) {
          capturedOptions = options;
          return routeInputReader;
        },
      };
    }
    if (request.endsWith('/nativeOllamaAgentClientBinding.js')) {
      return {
        createNativeOllamaAgentClientRunBindingResolver({ readRouteInput }) {
          return { resolveAgentClientRunBinding: readRouteInput };
        },
        registerNativeOllamaAgentClientRunBindingResolver(app, resolver) {
          app.locals.nostromoNativeInference = resolver;
          return () => delete app.locals.nostromoNativeInference;
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const app = { locals: {} };
  try {
    const result = initializeNostromoNativeInference(app);
    const semanticTurn = { source: 'AUTHENTICATED_NOSTROMO_SEMANTIC_ROUTER' };
    app.locals.nostromoReadSemanticTurn = async (context) => ({ semanticTurn, context });

    assert.equal(result.state, 'CONFIGURED');
    assert.equal(typeof capturedOptions.readSemanticTurn, 'function');
    assert.deepEqual(
      await capturedOptions.readSemanticTurn({ conversationId: 'conversation-1', messages: { messageId: 'message-1' } }),
      {
        semanticTurn,
        context: { conversationId: 'conversation-1', messages: { messageId: 'message-1' } },
      },
    );
    result.unregister();
  } finally {
    Module._load = originalLoad;
  }
});
