// SPDX-License-Identifier: AGPL-3.0-or-later
// The browser backend (GitHub Pages build) must give the same results as the local server for
// the same calls: same fills, same trades, same rule outcome. This replays one scripted practice
// session against both and compares the engine state after every call.
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../server/src/app.js';
import { openDatabase, type Db } from '../../server/src/db.js';
import { LocalBackend } from '../src/local-backend.js';

const TOKEN = 'parity-token-0123456789abcdef';
const NOW = () => new Date('2026-10-23T04:00:00Z');
const SETTINGS = {
  tickSize: 0.25,
  pointValue: 50,
  commissionPerContract: 2,
  slippageTicks: 1,
  startingBalance: 50_000,
  dailyLossLimit: 1_000,
  trailingDrawdown: 2_000,
  trailingDrawdownMode: 'eod' as const,
  profitTarget: 3_000,
  utcOffsetMinutes: 0,
  dayStartMinutes: 0,
  anchorMinutes: 480,
};

let app: FastifyInstance | undefined;
let db: Db | undefined;
const backends: LocalBackend[] = [];
afterEach(async () => {
  await app?.close();
  db?.close();
  app = undefined;
  db = undefined;
  for (const lb of backends.splice(0)) await lb.close();
  // Fresh IndexedDB per test.
  await new Promise<void>((resolve) => {
    const r = indexedDB.deleteDatabase('candledrill');
    r.onsuccess = r.onerror = r.onblocked = () => resolve();
  });
});

type Call = [method: string, url: string, body?: unknown];

async function server(): Promise<(c: Call) => Promise<{ status: number; body: unknown }>> {
  db = openDatabase(':memory:');
  app = buildApp({ db, apiToken: TOKEN, now: NOW, databasePath: ':memory:' });
  return async ([method, url, body]) => {
    const res = await app!.inject({
      method: method as 'GET',
      url,
      headers: { 'x-candledrill-token': TOKEN },
      ...(body !== undefined ? { payload: body as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
}
function newBackend(): LocalBackend {
  const lb = new LocalBackend('test', NOW);
  backends.push(lb);
  return lb;
}
function browser(): (c: Call) => Promise<{ status: number; body: unknown }> {
  const lb = newBackend();
  return async ([method, url, body]) => {
    const r = await lb.handle(method, url, body);
    return {
      status: r.status,
      body: r.body === undefined ? undefined : JSON.parse(JSON.stringify(r.body)),
    };
  };
}

async function startPractice(call: ReturnType<typeof browser>) {
  const { dataset } = (
    await call(['POST', '/api/datasets/synthetic', { seed: 7, startDate: '2026-01-05', days: 1 }])
  ).body as { dataset: { id: number; firstTime: number } };
  const { session, state } = (
    await call([
      'POST',
      '/api/sessions',
      {
        datasetId: dataset.id,
        name: 'test',
        startTime: dataset.firstTime + 600,
        settings: SETTINGS,
      },
    ])
  ).body as { session: { id: number }; state: { cursor: number } };
  return { path: `/api/sessions/${session.id}`, cursor: state.cursor };
}

/** Fields that legitimately differ between the two stores. */
function comparable(body: unknown): unknown {
  return JSON.parse(
    JSON.stringify(body, (k, v) =>
      k === 'createdAt' || k === 'updatedAt' || k === 'generator' ? undefined : v,
    ),
  );
}

describe('browser backend parity with the local server', () => {
  it('preserves concurrent steps and drawings across IndexedDB connections', async () => {
    const first = browser();
    const second = browser();
    const { path, cursor } = await startPractice(first);
    const drawings = [{ kind: 'hline', id: 'line', price: 100 }];
    const results = await Promise.all([
      first(['POST', `${path}/step`, { count: 2 }]),
      second(['PUT', `${path}/drawings`, { drawings }]),
      first(['POST', `${path}/step`, { count: 3 }]),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect((await second(['GET', path])).body).toMatchObject({
      state: { cursor: cursor + 5 },
      session: { drawings },
    });
  });

  it.each(['browser', 'server'])(
    'keeps notes only on trades retained by a %s rewind',
    async (mode) => {
      const call = mode === 'browser' ? browser() : await server();
      const { path } = await startPractice(call);
      const trade = async (id: number) => {
        await call(['POST', `${path}/orders`, { side: 'buy', type: 'market', qty: 1 }]);
        await call(['POST', `${path}/step`, {}]);
        await call(['POST', `${path}/flatten`, {}]);
        const result = await call(['POST', `${path}/step`, {}]);
        const entry = { tags: [], note: `Trade ${id}` };
        expect((await call(['PUT', `${path}/journal/${id}`, entry])).status).toBe(200);
        return (result.body as { state: unknown }).state;
      };
      const state = await trade(1);
      await trade(2);
      const restored = await call(['PUT', `${path}/state`, { state }]);
      expect(restored.status).toBe(200);
      const journal = { '1': { tags: [], note: 'Trade 1' } };
      expect((await call(['GET', `${path}/journal`])).body).toHaveProperty('journal', journal);
      expect(restored.body).toHaveProperty('session.journal', journal);
    },
  );

  it('reports the actual drawdown basis in browser HTML exports', async () => {
    const { path } = await startPractice(browser());
    const result = await newBackend().handle('GET', `${path}/export/report.html`, undefined);
    expect(result.download?.text).toContain('<th>lossRuleBasis</th><td>end-of-day</td>');
  });

  it.each(['browser', 'server'])(
    'keeps a breached %s session blind only until its last bar',
    async (mode) => {
      const call = mode === 'browser' ? browser() : await server();
      const { dataset } = (
        await call([
          'POST',
          '/api/datasets/synthetic',
          { seed: 7, startDate: '2026-01-05', days: 1 },
        ])
      ).body as { dataset: { id: number } };
      const settings = {
        ...SETTINGS,
        pointValue: 0.01,
        dailyLossLimit: 1,
        commissionPerContract: 100,
      };
      const { session } = (
        await call([
          'POST',
          '/api/sessions',
          { datasetId: dataset.id, name: 'blind', blind: true, settings },
        ])
      ).body as { session: { id: number } };
      const path = `/api/sessions/${session.id}`;
      const preview = `/api/datasets/${dataset.id}/bars?limit=1`;
      await call(['POST', `${path}/orders`, { side: 'buy', type: 'market', qty: 1 }]);
      const first = await call(['POST', `${path}/step`, { count: 1 }]);
      expect(first.body).toHaveProperty('state.status', 'breached');
      expect((await call(['GET', preview])).status).toBe(423);
      const end = await call(['POST', `${path}/step`, { count: 5000 }]);
      expect(end.body).toHaveProperty('state.status', 'breached');
      expect(end.body).toHaveProperty('session.settings.blind.revealed', true);
      expect((await call(['GET', '/api/sessions'])).body).toHaveProperty(
        'sessions.0.blind',
        'revealed',
      );
      expect((await call(['GET', preview])).status).toBe(200);
    },
  );

  it('replays the same practice session to the same state', async () => {
    const s = await server();
    const b = browser();
    const both = async (c: Call) => {
      const [x, y] = await Promise.all([s(c), b(c)]);
      expect(y.status, `${c[0]} ${c[1]}`).toBe(x.status);
      // Error wording differs (Fastify schema messages); status codes must still match.
      if (x.status < 400) expect(comparable(y.body), `${c[0]} ${c[1]}`).toEqual(comparable(x.body));
      return x.body as Record<string, unknown>;
    };

    const ds = (
      await both(['POST', '/api/datasets/synthetic', { seed: 7, startDate: '2026-01-05', days: 3 }])
    ).dataset as { id: number; firstTime: number };
    await both(['GET', '/api/datasets']);
    const view = await both([
      'POST',
      '/api/sessions',
      { datasetId: ds.id, name: 'parity', startTime: ds.firstTime + 3600, settings: SETTINGS },
    ]);
    const id = (view.session as { id: number }).id;
    await both(['POST', `/api/sessions/${id}/step`, { count: 20 }]);
    await both([
      'POST',
      `/api/sessions/${id}/orders`,
      { side: 'buy', type: 'market', qty: 2, stopLoss: null, takeProfit: null },
    ]);
    await both(['POST', `/api/sessions/${id}/step`, { count: 15 }]);
    const v = await both(['GET', `/api/sessions/${id}`]);
    const close = (v.state as { trading: { lastClose: number } }).trading.lastClose;
    await both([
      'POST',
      `/api/sessions/${id}/orders`,
      { side: 'sell', type: 'limit', qty: 1, price: close + 2 },
    ]);
    await both([
      'POST',
      `/api/sessions/${id}/orders`,
      { side: 'sell', type: 'stop', qty: 1, price: close - 3 },
    ]);
    await both(['POST', `/api/sessions/${id}/step`, { count: 120 }]);
    await both([
      'POST',
      `/api/sessions/${id}/orders`,
      { side: 'sell', type: 'market', qty: 1, stopLoss: close + 8, takeProfit: close - 8 },
    ]);
    await both(['POST', `/api/sessions/${id}/step`, { count: 400 }]);
    await both(['POST', `/api/sessions/${id}/flatten`, {}]);
    await both(['POST', `/api/sessions/${id}/jump`, { time: ds.firstTime + 86_400 * 2 }]);
    await both(['GET', `/api/sessions/${id}/journal`]);
    await both([
      'PUT',
      `/api/sessions/${id}/drawings`,
      { drawings: [{ kind: 'hline', id: 'h1', price: close }] },
    ]);
    await both([
      'PUT',
      `/api/sessions/${id}/drawings`,
      {
        drawings: [
          {
            kind: 'fib',
            id: 'f1',
            t1: ds.firstTime,
            p1: close + 5,
            t2: ds.firstTime + 600,
            p2: close - 5,
          },
          {
            kind: 'channel',
            id: 'c1',
            t1: ds.firstTime,
            p1: close,
            t2: ds.firstTime + 600,
            p2: close + 2,
            w: 3,
          },
        ],
      },
    ]);
    // A channel without its width is rejected by both.
    await both([
      'PUT',
      `/api/sessions/${id}/drawings`,
      {
        drawings: [
          {
            kind: 'channel',
            id: 'c2',
            t1: ds.firstTime,
            p1: close,
            t2: ds.firstTime + 600,
            p2: close,
          },
        ],
      },
    ]);
    await both(['GET', '/api/sessions']);
    // Errors match too.
    await both([
      'POST',
      `/api/sessions/${id}/orders`,
      { side: 'buy', type: 'limit', qty: 1, price: 0.0001 },
    ]);
    await both(['GET', '/api/sessions/999']);
  });

  it('rewinds to an earlier state and re-steps to the same result', async () => {
    const b = browser();
    const ds = (
      (await b(['POST', '/api/datasets/synthetic', { seed: 3, startDate: '2026-01-05', days: 2 }]))
        .body as {
        dataset: { id: number; firstTime: number };
      }
    ).dataset;
    const v = (
      await b([
        'POST',
        '/api/sessions',
        { datasetId: ds.id, name: 'r', startTime: ds.firstTime + 600, settings: SETTINGS },
      ])
    ).body as {
      session: { id: number };
    };
    const id = v.session.id;
    await b(['POST', `/api/sessions/${id}/orders`, { side: 'buy', type: 'market', qty: 1 }]);
    const snap = (
      (await b(['POST', `/api/sessions/${id}/step`, { count: 5 }])).body as { state: unknown }
    ).state;
    const after = (
      (await b(['POST', `/api/sessions/${id}/step`, { count: 50 }])).body as { state: unknown }
    ).state;
    const back = await b(['PUT', `/api/sessions/${id}/state`, { state: snap }]);
    expect(back.status).toBe(200);
    expect((back.body as { state: unknown }).state).toEqual(snap);
    const again = (
      (await b(['POST', `/api/sessions/${id}/step`, { count: 50 }])).body as { state: unknown }
    ).state;
    expect(again).toEqual(after);
    // A forged state with an invented fill is refused.
    const forged = JSON.parse(JSON.stringify(snap));
    forged.trading.realizedPnl += 1_000_000;
    forged.trading.fills.push({ ...forged.trading.fills[0], id: 999, price: 1 });
    expect((await b(['PUT', `/api/sessions/${id}/state`, { state: forged }])).status).toBe(400);
  });

  it('backs up and restores everything as one JSON file', async () => {
    const b = browser();
    const lb = newBackend();
    const ds = (
      (
        await lb.handle('POST', '/api/datasets/synthetic', {
          seed: 5,
          startDate: '2026-01-05',
          days: 1,
        })
      ).body as {
        dataset: { id: number; firstTime: number };
      }
    ).dataset;
    await lb.handle('POST', '/api/sessions', {
      datasetId: ds.id,
      name: 'keep',
      startTime: ds.firstTime + 600,
      settings: SETTINGS,
    });
    const backup = await lb.handle('GET', '/api/backup', undefined);
    expect(backup.download?.filename).toMatch(/^candledrill-backup-.*\.json$/);
    await lb.handle('DELETE', `/api/datasets/${ds.id}`, undefined);
    expect(
      ((await b(['GET', '/api/sessions'])).body as { sessions: unknown[] }).sessions,
    ).toHaveLength(0);
    const r = await lb.handle(
      'POST',
      '/api/restore',
      new TextEncoder().encode(backup.download!.text).buffer,
    );
    expect(r.body).toEqual({ datasets: 1, sessions: 1, previousCopy: null });
    const list = (await b(['GET', '/api/sessions'])).body as { sessions: { name: string }[] };
    expect(list.sessions.map((x) => x.name)).toEqual(['keep']);
  });

  it("backup carries each session's rule profile to the restored session id", async () => {
    let store: Record<string, unknown> = {};
    const lb = new LocalBackend('test', NOW, { read: () => store, write: (m) => (store = m) });
    backends.push(lb);
    const ds = (
      (
        await lb.handle('POST', '/api/datasets/synthetic', {
          seed: 6,
          startDate: '2026-01-05',
          days: 1,
        })
      ).body as { dataset: { id: number; firstTime: number } }
    ).dataset;
    const mk = async (name: string) =>
      (
        (
          await lb.handle('POST', '/api/sessions', {
            datasetId: ds.id,
            name,
            startTime: ds.firstTime + 600,
            settings: SETTINGS,
          })
        ).body as { session: { id: number } }
      ).session.id;
    await mk('a');
    const b = await mk('b');
    store = { [String(b)]: { name: 'rules for b' } };
    const backup = await lb.handle('GET', '/api/backup', undefined);
    await lb.handle('DELETE', `/api/datasets/${ds.id}`, undefined);
    store = {};
    await lb.handle('POST', '/api/restore', backup.download!.text);
    const list = (await lb.handle('GET', '/api/sessions', undefined)).body as {
      sessions: { id: number; name: string }[];
    };
    const newB = list.sessions.find((x) => x.name === 'b')!.id;
    expect(store).toEqual({ [String(newB)]: { name: 'rules for b' } });
  });

  it('rejects malformed backup (datasets: [null]) and dangling datasetId with 400 without wiping', async () => {
    let profiles: Record<string, unknown> = {};
    const lb = new LocalBackend('test', NOW, {
      read: () => profiles,
      write: (m) => (profiles = m),
    });
    backends.push(lb);
    const ds = (
      (
        await lb.handle('POST', '/api/datasets/synthetic', {
          seed: 11,
          startDate: '2026-01-05',
          days: 1,
        })
      ).body as { dataset: { id: number; firstTime: number } }
    ).dataset;
    const created = (
      await lb.handle('POST', '/api/sessions', {
        datasetId: ds.id,
        name: 'existing',
        startTime: ds.firstTime + 600,
        settings: SETTINGS,
      })
    ).body as { session: { id: number } };
    profiles = { [String(created.session.id)]: { name: 'keep-me' } };
    const goodBackup = JSON.parse(
      (await lb.handle('GET', '/api/backup', undefined)).download!.text,
    );

    // 1. Malformed dataset entry (datasets: [null]) returns 400 without wiping.
    const badDataset = await lb.handle(
      'POST',
      '/api/restore',
      JSON.stringify({ ...goodBackup, datasets: [null] }),
    );
    expect(badDataset.status).toBe(400);

    // 2. Dangling session datasetId returns 400 without wiping.
    const dangling = JSON.parse(JSON.stringify(goodBackup));
    dangling.sessions[0].datasetId = 999_999;
    const badSession = await lb.handle('POST', '/api/restore', JSON.stringify(dangling));
    expect(badSession.status).toBe(400);

    // Existing datasets, sessions, and profiles remain untouched.
    const datasetsAfter = (await lb.handle('GET', '/api/datasets', undefined)).body as {
      datasets: { id: number }[];
    };
    const sessionsAfter = (await lb.handle('GET', '/api/sessions', undefined)).body as {
      sessions: { name: string }[];
    };
    expect(datasetsAfter.datasets).toHaveLength(1);
    expect(sessionsAfter.sessions.map((x) => x.name)).toEqual(['existing']);
    expect(profiles).toEqual({ [String(created.session.id)]: { name: 'keep-me' } });
  });

  it('rolls back snapshot if a write throws during restore', async () => {
    let profiles: Record<string, unknown> = {};
    const lb = new LocalBackend('test', NOW, {
      read: () => profiles,
      write: (m) => (profiles = m),
    });
    backends.push(lb);
    const ds = (
      (
        await lb.handle('POST', '/api/datasets/synthetic', {
          seed: 12,
          startDate: '2026-01-05',
          days: 1,
        })
      ).body as { dataset: { id: number; firstTime: number } }
    ).dataset;
    const created = (
      await lb.handle('POST', '/api/sessions', {
        datasetId: ds.id,
        name: 'original',
        startTime: ds.firstTime + 600,
        settings: SETTINGS,
      })
    ).body as { session: { id: number } };
    profiles = { [String(created.session.id)]: { name: 'original-profile' } };
    const goodBackup = (await lb.handle('GET', '/api/backup', undefined)).download!.text;

    const store = (lb as unknown as { store: { put: (...args: unknown[]) => Promise<number> } })
      .store;
    vi.spyOn(store, 'put').mockRejectedValueOnce(new Error('disk full'));
    const res = await lb.handle('POST', '/api/restore', goodBackup);
    expect(res.status).toBe(500);

    const datasetsAfter = (await lb.handle('GET', '/api/datasets', undefined)).body as {
      datasets: { id: number }[];
    };
    const sessionsAfter = (await lb.handle('GET', '/api/sessions', undefined)).body as {
      sessions: { id: number; name: string }[];
    };
    expect(datasetsAfter.datasets.map((d) => d.id)).toEqual([ds.id]);
    expect(sessionsAfter.sessions.map((s) => s.name)).toEqual(['original']);
    expect(profiles).toEqual({ [String(created.session.id)]: { name: 'original-profile' } });
  });

  it('keeps blind sessions hidden: no dataset bars, no rewind, no session file', async () => {
    const b = browser();
    const ds = (
      (await b(['POST', '/api/datasets/synthetic', { seed: 9, startDate: '2026-01-05', days: 5 }]))
        .body as {
        dataset: { id: number };
      }
    ).dataset;
    const v = (
      await b([
        'POST',
        '/api/sessions',
        { datasetId: ds.id, name: 'blind', blind: true, settings: SETTINGS },
      ])
    ).body as {
      session: { id: number; settings: { symbol: string; blind: unknown } };
      state: unknown;
    };
    expect(v.session.settings.symbol).toBe('BLIND');
    expect(v.session.settings.blind).toEqual({ revealed: false });
    expect((await b(['GET', `/api/datasets/${ds.id}/bars?limit=10`])).status).toBe(423);
    expect(
      (await b(['PUT', `/api/sessions/${v.session.id}/state`, { state: v.state }])).status,
    ).toBe(423);
    expect((await b(['GET', `/api/sessions/${v.session.id}/export/session.json`])).status).toBe(
      423,
    );
    await b(['POST', `/api/sessions/${v.session.id}/reveal`, {}]);
    expect((await b(['GET', `/api/datasets/${ds.id}/bars?limit=10`])).status).toBe(200);
  });
});
