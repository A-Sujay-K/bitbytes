import { Router } from 'express';
import { getStatus } from '../agentAdapter.js';
import { db } from '../db.js';

const router = Router();

router.get('/health', async (req, res) => {
  const status = await getStatus();
  res.json({
    ok: true,
    middleware: 'online',
    agent: status.agent.state,
    bridge: status.bridge.state,
    time: new Date().toISOString(),
  });
});

router.get('/stats', async (req, res) => {
  try {
    const row = await db.get('SELECT COUNT(*) AS count FROM readers');
    res.json({ ok: true, readersCount: row?.count ?? 0 });
  } catch {
    res.json({ ok: false, readersCount: null });
  }
});

export default router;
