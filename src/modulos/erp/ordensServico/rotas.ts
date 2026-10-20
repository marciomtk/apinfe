import { Router } from 'express';
import { noTenant, validar, zUuid } from '../../../core/http.js';
import { excluirOrdem, importarOrdens, listarOrdens, salvarOrdem, zImportar, zOrdemServico } from './servico.js';

/** /api/ordens-servico — ordens de serviço da empresa */
export const ordensServicoRotas = Router();

// GET /api/ordens-servico → todas as OS (mais recentes primeiro)
ordensServicoRotas.get('/', async (req, res) => {
  res.json(await noTenant(req, listarOrdens));
});

// PUT /api/ordens-servico/:id → cria (a API gera o número) ou altera a OS
ordensServicoRotas.put('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zOrdemServico, { ...req.body, id });
  res.json(await noTenant(req, (trx) => salvarOrdem(trx, id, d)));
});

// DELETE /api/ordens-servico/:id → exclui (recusa se houver pagamento recebido)
ordensServicoRotas.delete('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, (trx) => excluirOrdem(trx, id));
  res.status(204).end();
});

// POST /api/ordens-servico/importar { ordens } → traz as OS que estavam só no navegador (mantém id e número)
ordensServicoRotas.post('/importar', async (req, res) => {
  const { ordens } = validar(zImportar, req.body);
  res.json(await noTenant(req, (trx) => importarOrdens(trx, ordens)));
});
