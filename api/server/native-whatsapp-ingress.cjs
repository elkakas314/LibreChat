'use strict';

const { isIP } = require('node:net');
const { createHash, createHmac } = require('node:crypto');
const ROUTE_PATH = '/api/nostromo/integrations/whatsapp/webhook';
const READBACK_PATH = '/api/nostromo/integrations/whatsapp/readback';
const MESSAGES_PATH = '/api/nostromo/integrations/whatsapp/messages';
const SOURCE_ID = 'nostromo.whatsapp-inbound';
const EVENT_TYPES = ['nostromo.whatsapp.message', 'nostromo.whatsapp.session.status'];
const EVENT_REF = /^nostromo-wa:[a-f0-9]{64}$/;
const CHAT_REF = /^nostromo-wa-chat:[a-f0-9]{64}$/;
const CHAT_ID = /^[A-Za-z0-9._-]{1,128}@(c\.us|lid|g\.us)$/;
const SESSION_NAME = /^[A-Za-z0-9_-]{1,80}$/;
const OWNER_ID = /^[a-f0-9]{24}$/i;
const CONVERSATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const AGENT_ID = 'agent_9ex2a9buul2cwzyo';

function sameScope(a, b) {
  return !!a && !!b && a.ownerRef === b.ownerRef && a.tenantRef === b.tenantRef &&
    a.sessionRef === b.sessionRef;
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

// The queue is shared with other native triggers. Bind each row to the exact
// configured session as well as the owner and tenant, without exposing those IDs.
function scopeCommitment(binding) {
  return createHmac('sha256', binding.referenceKey).update(canonical([
    'nostromo.whatsapp.scope.v1', binding.ownerRef, binding.tenantRef, binding.sessionRef,
  ])).digest('hex');
}

function definedFields(value) {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));
}

function safeWhatsAppEvent(event) {
  if (!event || event.authority !== false || event.schema !== 'nostromo.whatsapp.inbound.v1' ||
      !EVENT_REF.test(event.eventRef ?? '') || !Number.isSafeInteger(event.occurredAtMs) || event.occurredAtMs < 1)
    return null;
  const value = { schema: event.schema, eventRef: event.eventRef, occurredAtMs: event.occurredAtMs,
    kind: event.kind, authority: false };
  if (event.kind === 'SESSION_STATUS' && ['STOPPED', 'STARTING', 'SCAN_QR_CODE', 'WORKING', 'FAILED'].includes(event.status)) {
    value.status = event.status;
    return value;
  }
  if (event.kind === 'INBOUND_MESSAGE' && CHAT_REF.test(event.chatRef ?? '') && typeof event.hasMedia === 'boolean') {
    value.chatRef = event.chatRef;
    value.hasMedia = event.hasMedia;
    return value;
  }
  return null;
}

function createWhatsAppQueueEventStore({ binding, targetAgentId, whatsappNotification,
  buildAgentEventDelivery, createAgentTriggerEnvelope, getAgentTriggerIdempotencyKey,
  enqueueAgentTrigger, getAgentTriggerDelivery, now = Date.now }) {
  if (!binding?.enabled || typeof binding.ownerRef !== 'string' ||
      !(binding.tenantRef === null || typeof binding.tenantRef === 'string') ||
      typeof binding.sessionRef !== 'string' || !SESSION_NAME.test(binding.sessionName ?? '') ||
      !Buffer.isBuffer(binding.hmacKey) || !Buffer.isBuffer(binding.referenceKey) ||
      typeof targetAgentId !== 'string' || !/^agent_[A-Za-z0-9_-]{1,120}$/.test(targetAgentId) ||
      typeof whatsappNotification !== 'function' || typeof buildAgentEventDelivery !== 'function' ||
      typeof createAgentTriggerEnvelope !== 'function' || typeof getAgentTriggerIdempotencyKey !== 'function' ||
      typeof enqueueAgentTrigger !== 'function' || typeof getAgentTriggerDelivery !== 'function')
    throw Error('WHATSAPP_QUEUE_BINDING_INVALID');

  function makeEnvelope(event) {
    const safeEvent = safeWhatsAppEvent(event);
    if (!safeEvent || !sameScope(event, binding)) return null;
    const notification = whatsappNotification(event);
    const delivery = notification && buildAgentEventDelivery(notification);
    if (!delivery || !EVENT_TYPES.includes(delivery.event?.type)) return null;
    const envelope = createAgentTriggerEnvelope({
      mode: 'fire', requestId: event.eventRef, deliveryId: delivery.idempotencyKey, receivedAt: now(),
      principal: { id: binding.ownerRef, ...(binding.tenantRef === null ? {} : { tenantId: binding.tenantRef }) },
      event: {
        id: event.eventRef, type: delivery.event.type, occurredAt: event.occurredAtMs,
        source: { id: SOURCE_ID, type: 'internal' },
        payload: { ...definedFields(delivery.event.payload), nostromoWhatsApp: safeEvent,
          scopeCommitment: scopeCommitment(binding) },
      },
      target: { agentId: targetAgentId },
      input: delivery.input,
    });
    return { envelope, delivery, deliveryKey: getAgentTriggerIdempotencyKey(envelope) };
  }

  function candidateEnvelope(scope, eventRef, type) {
    const candidate = {
      ...binding, ...scope, schema: 'nostromo.whatsapp.inbound.v1', eventRef,
      occurredAtMs: 1, authority: false,
      ...(type === 'nostromo.whatsapp.message'
        ? { kind: 'INBOUND_MESSAGE', chatRef: `nostromo-wa-chat:${'0'.repeat(64)}`, hasMedia: false }
        : { kind: 'SESSION_STATUS', status: 'WORKING' }),
    };
    const built = makeEnvelope(candidate);
    return built;
  }

  function decode(record, expectedKey, scope, eventRef, type) {
    const envelope = record?.envelope;
    const event = envelope?.event;
    const row = event?.payload?.nostromoWhatsApp;
    if (record?.deliveryKey !== expectedKey || envelope?.mode !== 'fire' ||
        envelope?.principal?.userId !== binding.ownerRef ||
        (envelope.principal.tenantId ?? null) !== binding.tenantRef ||
        envelope.target?.agentId !== targetAgentId || event?.source?.id !== SOURCE_ID ||
        event?.source?.type !== 'internal' || event.id !== eventRef || event.type !== type ||
        envelope.requestId !== eventRef || envelope.deliveryId !== `LIBRECHAT_INTERNAL:${eventRef}` ||
        event?.payload?.scopeCommitment !== scopeCommitment(binding) ||
        !row || row.eventRef !== eventRef || row.schema !== 'nostromo.whatsapp.inbound.v1' || row.authority !== false)
      return null;
    const decoded = { ...row, ownerRef: scope.ownerRef, tenantRef: scope.tenantRef,
      sessionRef: scope.sessionRef };
    const safeEvent = safeWhatsAppEvent(decoded);
    if (!safeEvent || (safeEvent.kind === 'INBOUND_MESSAGE') !== (type === EVENT_TYPES[0]) ||
        event.occurredAt !== safeEvent.occurredAtMs) return null;
    const notification = whatsappNotification(decoded);
    const delivery = notification && buildAgentEventDelivery(notification);
    const expectedPayload = delivery && { ...definedFields(delivery.event.payload), nostromoWhatsApp: safeEvent,
      scopeCommitment: scopeCommitment(binding) };
    if (!delivery || delivery.event.type !== event.type ||
        canonical(expectedPayload) !== canonical(event.payload) || envelope.input !== delivery.input)
      return null;
    return decoded;
  }

  return {
    async commitOnce(event) {
      const built = makeEnvelope(event);
      if (!built) throw Error('WHATSAPP_EVENT_SCOPE_OR_SHAPE_REJECTED');
      const queued = await enqueueAgentTrigger(built.envelope,
        built.delivery.orderingKey ? { orderingKey: built.delivery.orderingKey } : {});
      if (!queued || queued.deliveryKey !== built.deliveryKey || typeof queued.replayed !== 'boolean')
        throw Error('WHATSAPP_TRIGGER_ENQUEUE_UNVERIFIED');
      return queued.replayed ? 'EXISTS' : 'INSERTED';
    },
    async read(scope, eventRef) {
      if (!sameScope(scope, binding) || !EVENT_REF.test(eventRef ?? '')) return null;
      const matches = [];
      for (const type of EVENT_TYPES) {
        const built = candidateEnvelope(scope, eventRef, type);
        if (!built) return null;
        const record = await getAgentTriggerDelivery(built.deliveryKey);
        if (!record) continue;
        const decoded = decode(record, built.deliveryKey, scope, eventRef, type);
        if (!decoded) return null;
        matches.push(decoded);
      }
      return matches.length === 1 ? matches[0] : null;
    },
  };
}

function normalizePeer(address) {
  if (typeof address !== 'string') return '';
  const normalized = address.toLowerCase();
  return normalized.startsWith('::ffff:') ? normalized.slice('::ffff:'.length) : normalized;
}

function isPrivatePeer(address) {
  const peer = normalizePeer(address);
  if (isIP(peer) === 4) {
    const [a, b] = peer.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (isIP(peer) === 6) {
    return peer === '::1' || peer.startsWith('fc') || peer.startsWith('fd') ||
      /^fe[89ab]/.test(peer);
  }
  return false;
}

function responseCode(result) {
  if (result?.status === 'ACCEPTED' || result?.status === 'DUPLICATE' || result?.status === 'IGNORED') return 202;
  if (['HMAC_INVALID', 'BINDING_DISABLED_OR_INVALID'].includes(result?.reason)) return 401;
  if (['PERSISTENCE_UNAVAILABLE', 'PERSISTENCE_UNVERIFIED', 'PERSISTENCE_READBACK_MISMATCH',
    'PERSISTENCE_SCOPE_MISMATCH'].includes(result?.reason)) return 503;
  return 400;
}

/** Read the existing native queue, scoped to the authenticated owner and the
 * configured session. Never return message bodies, provider IDs or credentials. */
function registerWhatsAppReadback({ app, requireJwtAuth, binding, targetAgentId, deliveryModel, canReadMessages = false }) {
  if (!app || typeof app.get !== 'function' || typeof requireJwtAuth !== 'function' ||
      (binding && (!deliveryModel || typeof deliveryModel.find !== 'function')))
    throw Error('WHATSAPP_READBACK_CONFIGURATION_INVALID');
  app.get(READBACK_PATH, requireJwtAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.user?.id) return res.status(401).json({ status: 'UNKNOWN', authority: false });
    if (!binding) return res.status(200).json({ status: 'UNCONFIGURED', events: [],
      observedAt: new Date().toISOString(), authority: false });
    if (req.user.id !== binding.ownerRef ||
        (req.user.tenantId ?? null) !== binding.tenantRef)
      return res.status(403).json({ status: 'UNKNOWN', authority: false });
    try {
      const rows = await deliveryModel.find({ user: binding.ownerRef, tenantId: binding.tenantRef,
        'envelope.event.source.id': SOURCE_ID, 'envelope.event.source.type': 'internal',
        'envelope.target.agentId': targetAgentId,
        'envelope.event.payload.scopeCommitment': scopeCommitment(binding),
      }).select('deliveryKey status envelope.event createdAt').sort({ createdAt: -1, _id: -1 }).limit(32).lean();
      const events = [];
      for (const row of rows) {
        const event = row?.envelope?.event;
        const safe = safeWhatsAppEvent({ ...event?.payload?.nostromoWhatsApp,
          ownerRef: binding.ownerRef, tenantRef: binding.tenantRef, sessionRef: binding.sessionRef });
        if (!safe || event.id !== safe.eventRef || !EVENT_TYPES.includes(event.type) ||
            (safe.kind === 'INBOUND_MESSAGE') !== (event.type === EVENT_TYPES[0]) ||
            !/^trigger_[a-f0-9]{64}$/.test(row.deliveryKey ?? '')) continue;
        events.push({ eventRef: safe.eventRef, kind: safe.kind, occurredAtMs: safe.occurredAtMs,
          ...(safe.kind === 'SESSION_STATUS' ? { status: safe.status } : { hasMedia: safe.hasMedia }),
          ...(safe.kind === 'INBOUND_MESSAGE' ? { chatRef: safe.chatRef } : {}),
          deliveryRef: row.deliveryKey, deliveryStatus: ['staging','capability_staging','batched','pending',
            'capability_pending','leased','capability_leased','succeeded','capability_dead','dead'].includes(row.status)
            ? row.status : 'unknown' });
      }
      return res.status(200).json({ status: 'READ_OK', events, observedAt: new Date().toISOString(),
        canReadMessages: canReadMessages === true, authority: false });
    } catch {
      return res.status(503).json({ status: 'UNKNOWN', authority: false });
    }
  });
  return READBACK_PATH;
}

// Chat identifiers are resolved only against the host allowlist. The browser
// supplies an opaque reference, never a provider URL, identity or credential.
function registerWhatsAppMessages({ app, requireJwtAuth, binding, read }) {
  if (!app || typeof app.get !== 'function' || typeof requireJwtAuth !== 'function' || typeof read !== 'function' ||
      !binding || !Array.isArray(binding.allowedChats)) throw Error('WHATSAPP_READ_CONFIGURATION_INVALID');
  app.get(MESSAGES_PATH, requireJwtAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const owner = { userId: binding.ownerRef, tenantId: binding.tenantRef, sessionRef: binding.sessionRef };
    if (!req.user?.id || req.user.id !== owner.userId || (req.user.tenantId ?? null) !== owner.tenantId)
      return res.status(403).json({ status: 'UNAVAILABLE', authority: false });
    const { chatRef, offset, limit, query } = req.query ?? {};
    if (typeof chatRef !== 'string' || !CHAT_REF.test(chatRef) ||
        (offset !== undefined && (typeof offset !== 'string' || !/^[0-9]{1,5}$/.test(offset))) ||
        (limit !== undefined && (typeof limit !== 'string' || !/^[0-9]{1,2}$/.test(limit))) ||
        (query !== undefined && (typeof query !== 'string' || query.length > 100)))
      return res.status(400).json({ status: 'UNAVAILABLE', authority: false });
    const matches = binding.allowedChats.filter(chat =>
      'nostromo-wa-chat:' + createHmac('sha256', binding.referenceKey).update(JSON.stringify([
        'chat', binding.ownerRef, binding.tenantRef, binding.sessionRef, chat,
      ])).digest('hex') === chatRef);
    if (matches.length !== 1) return res.status(403).json({ status: 'UNAVAILABLE', authority: false });
    try {
      const result = await read(owner, { chatId: matches[0],
        ...(offset === undefined ? {} : { offset: Number(offset) }),
        ...(limit === undefined ? {} : { limit: Number(limit) }), ...(query === undefined ? {} : { query }) });
      if (result.status !== 'READ_OK') return res.status(503).json({ status: 'UNAVAILABLE', authority: false });
      return res.status(200).json({ status: 'READ_OK', chatRef, messages: result.messages,
        nextOffset: result.nextOffset, remoteReadReceipt: false, authority: false });
    } catch { return res.status(503).json({ status: 'UNAVAILABLE', authority: false }); }
  });
  return MESSAGES_PATH;
}

function mountDisabledWhatsAppReadback(app) {
  const { requireJwtAuth } = require('./middleware');
  return registerWhatsAppReadback({ app, requireJwtAuth, binding: null });
}

function registerWhatsAppWebhook({ app, rawParser, enabled, binding, store,
  acceptWhatsAppWebhook, trustedPeers = ['127.0.0.1', '::1'], now = Date.now }) {
  if (enabled !== true) return null;
  if (!app || typeof app.post !== 'function' || typeof rawParser !== 'function' ||
      typeof acceptWhatsAppWebhook !== 'function' || !store || !Array.isArray(trustedPeers) ||
      trustedPeers.some(peer => typeof peer !== 'string' || !isPrivatePeer(peer)))
    throw Error('WHATSAPP_WEBHOOK_CONFIGURATION_INVALID');
  const peers = new Set(trustedPeers.map(normalizePeer));
  app.post(ROUTE_PATH, rawParser, async (req, res) => {
    if (!peers.has(normalizePeer(req.socket?.remoteAddress)))
      return res.status(403).json({ status: 'REJECTED', authority: false });
    if (!Buffer.isBuffer(req.body)) return res.status(415).json({ status: 'REJECTED', authority: false });
    // Node may join repeated headers; reject ambiguity before verifying HMAC.
    if (Array.isArray(req.rawHeaders)) {
      const names = req.rawHeaders.filter((_, i) => i % 2 === 0).map(x => x.toLowerCase());
      if (['x-webhook-hmac', 'x-webhook-hmac-algorithm'].some(name => names.filter(x => x === name).length !== 1))
        return res.status(401).json({ status: 'REJECTED', authority: false });
    }
    try {
      const result = await acceptWhatsAppWebhook({
        binding, raw: req.body, signature: req.get('x-webhook-hmac'),
        algorithm: req.get('x-webhook-hmac-algorithm'), nowMs: now(), store,
      });
      const status = responseCode(result);
      const body = { status: result?.status ?? 'REJECTED', authority: false };
      if (EVENT_REF.test(result?.eventRef ?? '')) body.eventRef = result.eventRef;
      return res.status(status).json(body);
    } catch {
      return res.status(503).json({ status: 'REJECTED', authority: false });
    }
  });
  return { path: ROUTE_PATH, peerPolicy: 'EXACT_SOCKET_ADDRESS', authority: false };
}

function parseHexKey(value) {
  if (typeof value !== 'string' || value.length < 64 || value.length % 2 !== 0 || !/^[a-f0-9]+$/i.test(value))
    return null;
  return Buffer.from(value, 'hex');
}

// WAHA uses the configured key string as UTF-8 for HMAC. The environment
// contains that exact hex string; decoding it changes the signing key.
function parseWahaSigningKey(value) {
  return parseHexKey(value) ? Buffer.from(value, 'utf8') : null;
}

function mountConfiguredWhatsAppWebhook({ app, express, env, acceptWhatsAppWebhook,
  whatsappNotification, buildAgentEventDelivery, createAgentTriggerEnvelope,
  getAgentTriggerIdempotencyKey, enqueueAgentTrigger, getAgentTriggerDelivery, createWhatsAppReadPort, now = Date.now }) {
  if (env?.NOSTROMO_WHATSAPP_ENABLED !== '1') return null;
  let allowedChats;
  let trustedPeers;
  try {
    allowedChats = JSON.parse(env.NOSTROMO_WHATSAPP_ALLOWED_CHATS_JSON ?? '[]');
    trustedPeers = JSON.parse(env.NOSTROMO_WHATSAPP_TRUSTED_PEERS_JSON ?? '["127.0.0.1","::1"]');
  } catch { throw Error('WHATSAPP_CONFIGURATION_REJECTED'); }
  const binding = {
    enabled: true,
    ownerRef: env.NOSTROMO_WHATSAPP_OWNER_USER_ID,
    tenantRef: env.NOSTROMO_WHATSAPP_TENANT_ID || null,
    sessionRef: env.NOSTROMO_WHATSAPP_SESSION_REF,
    sessionName: env.NOSTROMO_WHATSAPP_SESSION_NAME,
    hmacKey: parseWahaSigningKey(env.NOSTROMO_WHATSAPP_HMAC_KEY_HEX),
    referenceKey: parseHexKey(env.NOSTROMO_WHATSAPP_REFERENCE_KEY_HEX),
    allowedChats,
  };
  const decodedSigningKey = parseHexKey(env.NOSTROMO_WHATSAPP_HMAC_KEY_HEX);
  if (!OWNER_ID.test(binding.ownerRef ?? '') || !CONVERSATION_ID.test(env.NOSTROMO_WHATSAPP_CONVERSATION_ID ?? '') ||
      !binding.sessionRef || !SESSION_NAME.test(binding.sessionName ?? '') ||
      !binding.hmacKey || !binding.referenceKey || !decodedSigningKey ||
      decodedSigningKey.equals(binding.referenceKey) || binding.hmacKey.equals(binding.referenceKey) ||
      !Array.isArray(allowedChats) || allowedChats.length > 256 || !allowedChats.every(x => CHAT_ID.test(x)) ||
      !Array.isArray(trustedPeers) || trustedPeers.length < 1 || trustedPeers.length > 16 ||
      !trustedPeers.every(x => typeof x === 'string' && x.length <= 64 && !x.includes('/')))
    throw Error('WHATSAPP_CONFIGURATION_REJECTED');
  const store = createWhatsAppQueueEventStore({ binding, targetAgentId: AGENT_ID,
    whatsappNotification, buildAgentEventDelivery, createAgentTriggerEnvelope,
    getAgentTriggerIdempotencyKey, enqueueAgentTrigger, getAgentTriggerDelivery, now });
  // Resolve the native model only when the feature is explicitly enabled.
  const mongoose = require('mongoose');
  const { requireJwtAuth } = require('./middleware');
  const { configureWhatsAppDispatch } = require('./services/Agents/triggers');
  const { AgentTriggerExecutionError } = require('@librechat/api');
  const { tenantStorage } = require('@librechat/data-schemas');
  const { saveMessage, appendConvoMessageReference } = require('~/models');
  if (env.NOSTROMO_WHATSAPP_READ_ENABLED === '1') {
    createWhatsAppReadPort ??= require('@librechat/vx/dist/src/adapters/whatsappRead.js').createWhatsAppReadPort;
    if (typeof createWhatsAppReadPort !== 'function' || !env.NOSTROMO_WHATSAPP_API_ORIGIN ||
        !env.NOSTROMO_WHATSAPP_API_KEY || env.NOSTROMO_WHATSAPP_STORE_ENABLED !== '1')
      throw Error('WHATSAPP_READ_CONFIGURATION_REJECTED');
    const read = createWhatsAppReadPort(async owner => sameScope({
      ownerRef: owner.userId, tenantRef: owner.tenantId, sessionRef: owner.sessionRef,
    }, binding) ? { ...owner, sessionName: binding.sessionName, origin: env.NOSTROMO_WHATSAPP_API_ORIGIN,
      apiKey: env.NOSTROMO_WHATSAPP_API_KEY, allowedChats: binding.allowedChats,
      expiresAtMs: Number.MAX_SAFE_INTEGER, storeEnabled: true } : null);
    registerWhatsAppMessages({ app, requireJwtAuth, binding, read });
  }
  configureWhatsAppDispatch(createWhatsAppNotificationDispatch({ binding, store,
    conversationId: env.NOSTROMO_WHATSAPP_CONVERSATION_ID, getAgentTriggerDelivery,
    getAgentTriggerIdempotencyKey, AgentTriggerExecutionError,
    deliverNotification: createNativeWhatsAppNotificationWriter({
      database: () => mongoose.connection.db, tenantStorage, saveMessage, appendConvoMessageReference,
    }),
  }));
  registerWhatsAppReadback({ app, requireJwtAuth, binding, targetAgentId: AGENT_ID,
    canReadMessages: env.NOSTROMO_WHATSAPP_READ_ENABLED === '1',
    deliveryModel: mongoose.models.AgentTriggerDelivery });
  return registerWhatsAppWebhook({ app, rawParser: express.raw({ type: 'application/json', limit: '64kb' }),
    enabled: true, binding, store, acceptWhatsAppWebhook, trustedPeers, now });
}

/** Persist an informational message in the native conversation, with a stable
 * message ID so a lost acknowledgement can be retried without duplication. */
function createNativeWhatsAppNotificationWriter({ database, tenantStorage, saveMessage, appendConvoMessageReference }) {
  return async (binding, conversationId, event, deliveryKey) => {
    const tenantId = binding.tenantRef ?? null;
    const scope = { user: binding.ownerRef, tenantId: tenantId === null ? { $exists: false } : tenantId };
    const hex = createHash('sha256').update(JSON.stringify([
      'nostromo.whatsapp.notification.v1', binding.ownerRef, tenantId, conversationId, deliveryKey,
    ])).digest('hex').slice(0, 32).split('');
    hex[12] = '5';
    hex[16] = ((parseInt(hex[16], 16) & 3) | 8).toString(16);
    const raw = hex.join('');
    const messageId = [raw.slice(0, 8), raw.slice(8, 12), raw.slice(12, 16), raw.slice(16, 20), raw.slice(20)].join('-');
    const text = event.kind === 'INBOUND_MESSAGE' ? 'Nuevo mensaje en un chat autorizado de WhatsApp'
      : 'WhatsApp: ' + event.status;
    return tenantStorage.run({ userId: binding.ownerRef, ...(tenantId === null ? {} : { tenantId }) }, async () => {
      const db = database();
      if (!db) return false;
      const conversations = db.collection('conversations');
      const messages = db.collection('messages');
      const convoFilter = { ...scope, conversationId, subagentThread: null,
        $or: [{ expiredAt: null }, { expiredAt: { $gt: new Date() } }] };
      if (!await conversations.findOne(convoFilter, { projection: { _id: 1 }, maxTimeMS: 1500 })) return false;
      const messageFilter = { ...scope, conversationId, messageId };
      const matches = row => row && row.sender === 'NOSTROMO' && row.text === text && row.isCreatedByUser === false;
      let row = await messages.findOne(messageFilter, { maxTimeMS: 1500 });
      if (row && !matches(row)) return false;
      if (!row) {
        const tail = await messages.findOne({ ...scope, conversationId, messageId: { $ne: messageId } }, {
          projection: { messageId: 1 }, sort: { createdAt: -1, _id: -1 }, maxTimeMS: 1500,
        });
        const parentMessageId = CONVERSATION_ID.test(tail?.messageId ?? '') ? tail.messageId
          : '00000000-0000-0000-0000-000000000000';
        const saved = await saveMessage({ userId: binding.ownerRef }, {
          conversationId, messageId, parentMessageId, sender: 'NOSTROMO', text,
          isCreatedByUser: false, isUserSubmitted: false, error: false, unfinished: false,
        }, { context: 'nostromo.whatsapp.notification' });
        if (!saved) return false;
        row = await messages.findOne(messageFilter, { maxTimeMS: 1500 });
      }
      if (!matches(row) || !row._id) return false;
      if (!await appendConvoMessageReference(binding.ownerRef, conversationId, String(row._id))) return false;
      const linked = await conversations.findOne({ ...convoFilter, messages: row._id }, {
        projection: { _id: 1 }, maxTimeMS: 1500,
      });
      return !!linked && matches(await messages.findOne(messageFilter, { maxTimeMS: 1500 }));
    });
  };
}

/** Deliver only a persisted notification to the configured owned conversation.
 * No generic agent, provider or outbound WhatsApp transport is invoked. */
function createWhatsAppNotificationDispatch({ binding, store, conversationId, getAgentTriggerDelivery,
  getAgentTriggerIdempotencyKey, AgentTriggerExecutionError, deliverNotification }) {
  const fail = code => { throw new AgentTriggerExecutionError(code, {
    mode: 'fire', certainty: 'definite', retryable: false, code,
  }); };
  return async (envelope, options = {}) => {
    if (!CONVERSATION_ID.test(conversationId ?? '') || options.signal?.aborted || envelope?.mode !== 'fire' ||
        envelope.principal?.userId !== binding.ownerRef || (envelope.principal.tenantId ?? null) !== binding.tenantRef ||
        envelope.target?.agentId !== AGENT_ID || envelope.event?.source?.id !== SOURCE_ID ||
        envelope.event.source.type !== 'internal' || !EVENT_TYPES.includes(envelope.event.type) ||
        !EVENT_REF.test(envelope.event.id ?? '') || envelope.requestId !== envelope.event.id)
      fail('WHATSAPP_NOTIFICATION_SCOPE_REJECTED');
    const key = getAgentTriggerIdempotencyKey(envelope);
    if (!/^trigger_[a-f0-9]{64}$/.test(key)) fail('WHATSAPP_NOTIFICATION_KEY_REJECTED');
    const saved = await getAgentTriggerDelivery(key);
    if (!saved?.envelope || saved.deliveryKey !== key || canonical(JSON.parse(JSON.stringify(saved.envelope))) !==
        canonical(JSON.parse(JSON.stringify(envelope)))) fail('WHATSAPP_NOTIFICATION_READBACK_REJECTED');
    const event = await store.read(binding, envelope.event.id);
    if (!event || options.signal?.aborted)
      fail('WHATSAPP_NOTIFICATION_OWNER_UNVERIFIED');
    let delivered = false;
    try { delivered = await deliverNotification(binding, conversationId, event, key); } catch { /* retry the same stable ID */ }
    if (!delivered) throw new AgentTriggerExecutionError('WHATSAPP_NOTIFICATION_UNVERIFIED', {
      mode: 'fire', certainty: 'ambiguous', retryable: true, code: 'WHATSAPP_NOTIFICATION_UNVERIFIED',
    });
    return { mode: 'fire', status: 'settled', conversationId };
  };
}

module.exports = { ROUTE_PATH, READBACK_PATH, MESSAGES_PATH, parseWahaSigningKey, createWhatsAppQueueEventStore, registerWhatsAppWebhook, registerWhatsAppReadback, registerWhatsAppMessages, mountDisabledWhatsAppReadback,
  mountConfiguredWhatsAppWebhook, createWhatsAppNotificationDispatch, createNativeWhatsAppNotificationWriter };
