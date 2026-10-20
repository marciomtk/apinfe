import { Router } from 'express';
import { z } from 'zod';
import { noTenant, validar, zUuid } from '../../../core/http.js';
import { alterarPessoa, alterarSituacaoPessoas, criarPessoa, excluirPessoas, listarPessoas, obterPessoa, pessoasPorIds, zFiltroPessoas, zPessoa } from './servico.js';

/** /api/pessoas — clientes, fornecedores e transportadoras do tenant logado */
export const pessoasRotas = Router();

// GET /api/pessoas?papel=cliente&situacao=ativo&busca=&pagina=1&limite=50&ordem=nome&direcao=asc (+ filtros por campo)
pessoasRotas.get('/', async (req, res) => {
  const filtro = validar(zFiltroPessoas, req.query);
  res.json(await noTenant(req, (trx) => listarPessoas(trx, filtro)));
});

// GET /api/pessoas/por-ids?ids=uuid,uuid — só os cadastros pedidos (até 200)
pessoasRotas.get('/por-ids', async (req, res) => {
  const ids = validar(z.array(zUuid).max(200), String(req.query.ids ?? '').split(',').filter(Boolean));
  res.json(await noTenant(req, (trx) => pessoasPorIds(trx, [...new Set(ids)])));
});

pessoasRotas.get('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(await noTenant(req, (trx) => obterPessoa(trx, id)));
});

pessoasRotas.post('/', async (req, res) => {
  const dados = validar(zPessoa, req.body);
  res.status(201).json(await noTenant(req, (trx) => criarPessoa(trx, dados)));
});

pessoasRotas.put('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const dados = validar(zPessoa, req.body);
  res.json(await noTenant(req, (trx) => alterarPessoa(trx, id, dados)));
});

// DELETE /api/pessoas { ids: [...] } (exclusão em lote) — 200 { excluidos }
pessoasRotas.delete('/', async (req, res) => {
  const { ids } = validar(z.object({ ids: z.array(zUuid).min(1).max(500) }), req.body);
  res.json({ excluidos: await noTenant(req, (trx) => excluirPessoas(trx, ids)) });
});

// PATCH /api/pessoas/situacao { ids: [...], ativo } (ativar/inativar em lote) — 200 { alterados }
pessoasRotas.patch('/situacao', async (req, res) => {
  const { ids, ativo } = validar(z.object({ ids: z.array(zUuid).min(1).max(500), ativo: z.boolean() }), req.body);
  res.json({ alterados: await noTenant(req, (trx) => alterarSituacaoPessoas(trx, ids, ativo)) });
});
