import { Router } from 'express';
import { limitarTentativas } from '../../../core/auth/middleware.js';
import { receberWebhookCora } from './servico.js';

/**
 * /api/webhooks/cora/:segredo — avisos da Cora (sem login: a Cora não autentica nem assina).
 * O segredo na URL barra chamadas de quem não conhece o endereço, e a situação gravada sempre vem
 * de uma consulta à Cora, nunca do aviso em si.
 */
export const webhookCoraRotas = Router();

webhookCoraRotas.post('/:segredo', limitarTentativas(600, 60_000, (req) => `webhook-cora:${req.ip}`), async (req, res) => {
  const ok = await receberWebhookCora(
    String(req.params.segredo),
    req.header('webhook-resource-id') ?? undefined,
    req.header('webhook-event-type') ?? undefined,
  );
  if (!ok) {
    res.sendStatus(404);
    return;
  }
  res.json({ success: true });
});
