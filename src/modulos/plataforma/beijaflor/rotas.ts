import { Router } from 'express';
import { z } from 'zod';
import { exigirMaster } from '../../../core/auth/middleware.js';
import { naoEncontrado } from '../../../core/erros.js';
import { naPlataforma, validar, zUuid } from '../../../core/http.js';
import {
  excluirConfig,
  iniciarExecucao,
  listarExecucoes,
  obterExecucao,
  pararExecucao,
  salvarConfig,
  statusConfig,
  statusExecucao,
  testarConexao,
  zConfig,
} from './servico.js';

/** /api/plataforma/beijaflor — Renovação Beija-Flor: credenciais do painel, agendamento e execuções (só master; a senha nunca volta) */
export const beijaflorRotas = Router();
beijaflorRotas.use(exigirMaster);

beijaflorRotas.get('/', async (req, res) => {
  res.json(await naPlataforma(req, statusConfig));
});

beijaflorRotas.put('/', async (req, res) => {
  const dados = validar(zConfig, req.body);
  res.json(await naPlataforma(req, (trx) => salvarConfig(trx, req.usuario!.id, dados)));
});

beijaflorRotas.delete('/', async (req, res) => {
  await naPlataforma(req, (trx) => excluirConfig(trx, req.usuario!.id));
  res.sendStatus(204);
});

beijaflorRotas.post('/testar', async (req, res) => {
  res.json(await naPlataforma(req, testarConexao));
});

/** Inicia a renovação em segundo plano; acompanhe por GET /execucao */
beijaflorRotas.post('/executar', async (req, res) => {
  res.status(202).json(await iniciarExecucao('manual', req.usuario!.id));
});

beijaflorRotas.post('/parar', (_req, res) => {
  res.json(pararExecucao());
});

/** Execução atual (ou a última desde que a API subiu) com os logs novos a partir de ?de= */
beijaflorRotas.get('/execucao', (req, res) => {
  const de = validar(z.coerce.number().int().min(0).default(0), req.query.de);
  res.json(statusExecucao(de));
});

beijaflorRotas.get('/execucoes', async (req, res) => {
  res.json(await naPlataforma(req, listarExecucoes));
});

beijaflorRotas.get('/execucoes/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const e = await naPlataforma(req, (trx) => obterExecucao(trx, id));
  if (!e) throw naoEncontrado('Execução não encontrada');
  res.json(e);
});
