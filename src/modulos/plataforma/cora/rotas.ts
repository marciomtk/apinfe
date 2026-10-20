import { Router } from 'express';
import { exigirMaster } from '../../../core/auth/middleware.js';
import { naPlataforma, validar, zUuid } from '../../../core/http.js';
import type { Trx } from '../../../db/contexto.js';
import {
  ativarWebhook,
  atualizarCobrancasDoCliente,
  credenciaisCora,
  desativarWebhook,
  emitirCobranca,
  excluirCora,
  listarCobrancas,
  salvarCora,
  simularPagamentoStage,
  situacaoAtual,
  statusCora,
  testarCora,
  zCora,
  zNovaCobranca,
} from './servico.js';

/** /api/plataforma/cora — credenciais da Integração Direta da Cora (só master; a chave privada nunca volta) */
export const coraRotas = Router();
coraRotas.use(exigirMaster);

coraRotas.get('/', async (req, res) => {
  res.json(await naPlataforma(req, statusCora));
});

coraRotas.put('/', async (req, res) => {
  const dados = validar(zCora, req.body);
  res.json(await naPlataforma(req, (trx) => salvarCora(trx, req.usuario!.id, dados)));
});

coraRotas.delete('/', async (req, res) => {
  await naPlataforma(req, (trx) => excluirCora(trx, req.usuario!.id));
  res.sendStatus(204);
});

coraRotas.post('/testar', async (req, res) => {
  const cred = await naPlataforma(req, credenciaisCora);
  res.json(await testarCora(cred));
});

/** Cadastra (ou recadastra, com segredo novo) o webhook de boletos na Cora */
coraRotas.post('/webhook', async (req, res) => {
  res.json(await ativarWebhook(req.usuario!.id));
});

coraRotas.delete('/webhook', async (req, res) => {
  res.json(await desativarWebhook(req.usuario!.id));
});

/**
 * /api/plataforma/tenants/:id/cobrancas — boletos de um cliente.
 * Operador também emite (cadastra clientes); só não mexe nas credenciais.
 */
export const cobrancasRotas = Router({ mergeParams: true });

/** Situação da integração para o formulário de cliente (sem dados sensíveis) */
cobrancasRotas.get('/disponivel', async (req, res) => {
  const s = await naPlataforma(req, statusCora);
  res.json({ disponivel: s.configurado, ambiente: s.configurado ? s.ambiente : null });
});

cobrancasRotas.get('/:tenantId/cobrancas', async (req, res) => {
  const tenantId = validar(zUuid, req.params.tenantId);
  res.json(await naPlataforma(req, (trx) => listarCobrancas(trx, tenantId)));
});

/** Consulta na Cora os boletos em aberto/atrasados do cliente e devolve a lista atualizada */
cobrancasRotas.post('/:tenantId/cobrancas/atualizar', async (req, res) => {
  const tenantId = validar(zUuid, req.params.tenantId);
  res.json(await atualizarCobrancasDoCliente((fn) => naPlataforma(req, fn), tenantId));
});

/** Situação atual de um boleto (a janela do Pix chama enquanto aguarda o pagamento) */
cobrancasRotas.get('/:tenantId/cobrancas/:cobrancaId/situacao', async (req, res) => {
  const tenantId = validar(zUuid, req.params.tenantId);
  const cobrancaId = validar(zUuid, req.params.cobrancaId);
  const daCobranca = (trx: Trx) => trx.selectFrom('cobrancas').where('id', '=', cobrancaId).where('tenantId', '=', tenantId);
  res.json(
    await situacaoAtual(
      () => naPlataforma(req, (trx) => daCobranca(trx).select(['gatewayId', 'ambiente', 'situacao']).executeTakeFirst()),
      () => naPlataforma(req, (trx) => daCobranca(trx).select(['situacao', 'valorPago', 'pagoEm']).executeTakeFirst()),
    ),
  );
});

/** Teste (só stage): simula o pagamento do boleto na Cora; devolve a lista atualizada */
cobrancasRotas.post('/:tenantId/cobrancas/:cobrancaId/simular-pagamento', async (req, res) => {
  const tenantId = validar(zUuid, req.params.tenantId);
  const cobrancaId = validar(zUuid, req.params.cobrancaId);
  const { liquidado } = await simularPagamentoStage(() =>
    naPlataforma(req, (trx) =>
      trx.selectFrom('cobrancas').select(['gatewayId', 'ambiente', 'situacao']).where('id', '=', cobrancaId).where('tenantId', '=', tenantId).executeTakeFirst(),
    ),
  );
  res.json({ liquidado, cobrancas: await naPlataforma(req, (trx) => listarCobrancas(trx, tenantId)) });
});

cobrancasRotas.post('/:tenantId/cobrancas', async (req, res) => {
  const tenantId = validar(zUuid, req.params.tenantId);
  const dados = validar(zNovaCobranca, req.body);
  res.status(201).json(await emitirCobranca((fn) => naPlataforma(req, fn), tenantId, dados));
});
