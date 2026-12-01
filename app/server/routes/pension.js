const express = require('express');
const { sanitizeError, sanitizeErrorForLogging } = require('../../lib/server/error-sanitizer.js');
const { validateCredentialId } = require('../../lib/server/input-validator.js');

function createPensionRouter({ services = {} } = {}) {
  const connections = services.connections || require('../services/pension/connections.js');
  const sync = services.sync || require('../services/pension/sync.js');
  const providers = services.providers || require('../services/pension/providers/index.js');
  const router = express.Router();

  const sendError = (req, res, error, defaultMessage) => {
    const statusCode = error?.statusCode || 500;
    const exposeMessage = statusCode < 500 || statusCode === 502;
    if (!exposeMessage) {
      console.error('[Pension] error:', sanitizeErrorForLogging(error, { path: req.path, method: req.method }));
    }
    const sanitized = sanitizeError(error, { statusCode, defaultMessage, includeStack: false, exposeMessage });
    res.status(statusCode).json({
      ...sanitized,
      code: exposeMessage ? error?.code || null : null,
      ...(Number.isInteger(error?.attemptsRemaining) ? { attemptsRemaining: error.attemptsRemaining } : {}),
    });
  };

  const withConnectionId = (handler, defaultMessage) => async (req, res) => {
    const validation = validateCredentialId(req.params.id);
    if (!validation.valid) {
      return res.status(400).json({ error: validation.error });
    }
    try {
      res.json(await handler(validation.value, req.body || {}));
    } catch (error) {
      sendError(req, res, error, defaultMessage);
    }
  };

  router.get('/providers', (req, res) => {
    res.json(providers.describeProviders());
  });

  router.get('/connections', async (req, res) => {
    try {
      res.json(await connections.listConnections());
    } catch (error) {
      sendError(req, res, error, 'Failed to load pension connections');
    }
  });

  router.post('/connections', async (req, res) => {
    try {
      const body = req.body || {};
      const created = await connections.createConnection({
        provider: body.provider,
        idNumber: body.idNumber,
        nickname: body.nickname,
      });
      res.status(201).json(created);
    } catch (error) {
      sendError(req, res, error, 'Failed to add the pension connection');
    }
  });

  router.delete('/connections/:id', withConnectionId(
    (connectionId) => connections.deleteConnection(connectionId),
    'Failed to remove the pension connection',
  ));

  // Step 1: the provider texts a code. Nothing is stored yet.
  router.post('/connections/:id/verification', withConnectionId(
    (connectionId, body) => connections.startVerification({ connectionId, phoneNumber: body.phoneNumber }),
    'Failed to send the verification code',
  ));

  // Step 2: exchange the code for the long-term token (stored encrypted, never returned).
  router.post('/connections/:id/verification/confirm', withConnectionId(
    (connectionId, body) => connections.confirmVerification({ connectionId, sessionId: body.sessionId, code: body.code }),
    'Failed to verify the code',
  ));

  router.post('/connections/:id/sync', withConnectionId(
    (connectionId) => sync.syncConnection(connectionId),
    'Failed to sync the pension connection',
  ));

  return router;
}

module.exports = { createPensionRouter };
