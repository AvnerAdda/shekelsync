import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createPensionRouter } = require('../pension.js');

describe('/api/pension routes', () => {
  const connections = {
    listConnections: vi.fn(),
    createConnection: vi.fn(),
    deleteConnection: vi.fn(),
    startVerification: vi.fn(),
    confirmVerification: vi.fn(),
  };
  const sync = { syncConnection: vi.fn() };
  const providers = { describeProviders: vi.fn(() => [{ id: 'migdal', needsPhoneNumber: false }]) };

  const app = () => {
    const server = express();
    server.use(express.json());
    server.use('/api/pension', createPensionRouter({ services: { connections, sync, providers } }));
    return server;
  };

  beforeEach(() => vi.clearAllMocks());

  it('lists providers and connections', async () => {
    connections.listConnections.mockResolvedValue([{ id: 1, provider: 'migdal', verified: true }]);
    await request(app()).get('/api/pension/providers').expect(200, [{ id: 'migdal', needsPhoneNumber: false }]);
    await request(app()).get('/api/pension/connections').expect(200, [{ id: 1, provider: 'migdal', verified: true }]);
  });

  it('creates, verifies, syncs and deletes a connection', async () => {
    connections.createConnection.mockResolvedValue({ id: 2 });
    connections.startVerification.mockResolvedValue({ sessionId: 's', expiresAt: 'x' });
    connections.confirmVerification.mockResolvedValue({ verified: true });
    sync.syncConnection.mockResolvedValue({ funds: [] });
    connections.deleteConnection.mockResolvedValue({ deleted: true });

    await request(app()).post('/api/pension/connections')
      .send({ provider: 'migdal', idNumber: '18', nickname: 'Gemel', extra: 'ignored' }).expect(201);
    expect(connections.createConnection).toHaveBeenCalledWith({ provider: 'migdal', idNumber: '18', nickname: 'Gemel' });

    await request(app()).post('/api/pension/connections/2/verification').send({ phoneNumber: '0500000000' }).expect(200);
    expect(connections.startVerification).toHaveBeenCalledWith({ connectionId: 2, phoneNumber: '0500000000' });

    await request(app()).post('/api/pension/connections/2/verification/confirm')
      .send({ sessionId: 's', code: '123456' }).expect(200, { verified: true });
    expect(connections.confirmVerification).toHaveBeenCalledWith({ connectionId: 2, sessionId: 's', code: '123456' });

    await request(app()).post('/api/pension/connections/2/sync').expect(200);
    expect(sync.syncConnection).toHaveBeenCalledWith(2);

    await request(app()).delete('/api/pension/connections/2').expect(200, { deleted: true });
  });

  it('passes service codes and attempts, hides internal errors', async () => {
    const rejected: any = Object.assign(new Error('The provider did not accept that code'), {
      statusCode: 400, code: 'code_rejected', attemptsRemaining: 2,
    });
    connections.confirmVerification.mockRejectedValue(rejected);
    const bad = await request(app()).post('/api/pension/connections/2/verification/confirm')
      .send({ sessionId: 's', code: '000000' }).expect(400);
    expect(bad.body).toMatchObject({ code: 'code_rejected', attemptsRemaining: 2 });

    vi.spyOn(console, 'error').mockImplementation(() => {});
    sync.syncConnection.mockRejectedValue(new Error('SQLITE_BUSY'));
    const failed = await request(app()).post('/api/pension/connections/2/sync').expect(500);
    expect(failed.body).toMatchObject({ error: 'Failed to sync the pension connection', code: null });

    await request(app()).post('/api/pension/connections/abc/sync').expect(400);
  });
});
