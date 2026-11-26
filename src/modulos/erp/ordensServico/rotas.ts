import { Router } from 'express';
import { noTenant, validar, zUuid } from '../../../core/http.js';
import { exigirAdministrador } from '../../../core/auth/middleware.js';
import { excluirOrdem, importarOrdens, listarOrdens, salvarOrdem, zImportar, zOrdemServico } from './servico.js';
import { listarResponsaveis, relatorioComissoes, zFiltroComissoes } from './comissoes.js';

/** /api/ordens-servico — ordens de serviço da empresa */
export const ordensServicoRotas = Router();

// GET /api/ordens-servico → todas as OS (mais recentes primeiro)
ordensServicoRotas.get('/', async (req, res) => {
  res.json(await noTenant(req, listarOrdens));
});

// GET /api/ordens-servico/responsaveis?busca= → usuários ativos que podem ser responsáveis pelos itens
ordensServicoRotas.get('/responsaveis', async (req, res) => {
  const busca = typeof req.query.busca === 'string' ? req.query.busca.slice(0, 100) : '';
  res.json(await noTenant(req, (trx) => listarResponsaveis(trx, busca)));
});

// GET /api/ordens-servico/comissoes?de=&ate=&usuarioId= → comissões das OS concluídas no período (só administrador)
ordensServicoRotas.get('/comissoes', exigirAdministrador, async (req, res) => {
  const f = validar(zFiltroComissoes, req.query);
  res.json(await noTenant(req, (trx) => relatorioComissoes(trx, f)));
});

// PUT /api/ordens-servico/:id → cria (a API gera o número) ou altera a OS
ordensServicoRotas.put('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zOrdemServico, { ...req.body, id });
  res.json(await noTenant(req, (trx) => salvarOrdem(trx, id, d)));
});

// DELETE /api/ordens-servico/:id → exclui (recusa se houver pagamento recebido) e devolve o estoque: { saldos }
ordensServicoRotas.delete('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(await noTenant(req, (trx) => excluirOrdem(trx, id)));
});

// POST /api/ordens-servico/importar { ordens } → traz as OS que estavam só no navegador (mantém id e número)
ordensServicoRotas.post('/importar', async (req, res) => {
  const { ordens } = validar(zImportar, req.body);
  res.json(await noTenant(req, (trx) => importarOrdens(trx, ordens)));
});
