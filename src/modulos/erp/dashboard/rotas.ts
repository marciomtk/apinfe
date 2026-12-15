import { Router } from 'express';
import { noTenant, validar } from '../../../core/http.js';
import { gerarPainel, zFiltroPainel } from './painel.js';

/** /api/dashboard — números da tela Início (dashboard) */
export const dashboardRotas = Router();

// GET /api/dashboard?de&ate → faturamento, recebido e pago (contra o período anterior), saldo em contas, gráficos
// de 6 e 12 meses, rankings do período, últimas vendas e contas a receber/a pagar (vencidas, hoje e 7 dias)
dashboardRotas.get('/', async (req, res) => {
  const f = validar(zFiltroPainel, req.query);
  res.json(await noTenant(req, (trx) => gerarPainel(trx, f)));
});
