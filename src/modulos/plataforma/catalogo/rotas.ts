import { Router } from 'express';
import { exigirMaster } from '../../../core/auth/middleware.js';
import { naPlataforma, validar, zUuid } from '../../../core/http.js';
import {
  excluirPlano,
  excluirProduto,
  excluirRecurso,
  listarPlanos,
  listarProdutos,
  listarRecursos,
  salvarPlano,
  salvarProduto,
  salvarRecurso,
  zPlano,
  zProduto,
  zRecurso,
} from './servico.js';

/** /api/plataforma/produtos, /planos e /recursos — leitura para todos do adm; alteração só master */
export const catalogoRotas = Router();

catalogoRotas.get('/produtos', async (req, res) => {
  res.json(await naPlataforma(req, listarProdutos));
});

catalogoRotas.post('/produtos', exigirMaster, async (req, res) => {
  const dados = validar(zProduto, req.body);
  res.status(201).json(await naPlataforma(req, (trx) => salvarProduto(trx, null, dados)));
});

catalogoRotas.put('/produtos/:id', exigirMaster, async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const dados = validar(zProduto, req.body);
  res.json(await naPlataforma(req, (trx) => salvarProduto(trx, id, dados)));
});

catalogoRotas.delete('/produtos/:id', exigirMaster, async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await naPlataforma(req, (trx) => excluirProduto(trx, id));
  res.sendStatus(204);
});

catalogoRotas.get('/planos', async (req, res) => {
  res.json(await naPlataforma(req, listarPlanos));
});

catalogoRotas.post('/planos', exigirMaster, async (req, res) => {
  const dados = validar(zPlano, req.body);
  res.status(201).json(await naPlataforma(req, (trx) => salvarPlano(trx, null, dados)));
});

catalogoRotas.put('/planos/:id', exigirMaster, async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const dados = validar(zPlano, req.body);
  res.json(await naPlataforma(req, (trx) => salvarPlano(trx, id, dados)));
});

catalogoRotas.delete('/planos/:id', exigirMaster, async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await naPlataforma(req, (trx) => excluirPlano(trx, id));
  res.sendStatus(204);
});

catalogoRotas.get('/recursos', async (req, res) => {
  res.json(await naPlataforma(req, listarRecursos));
});

catalogoRotas.post('/recursos', exigirMaster, async (req, res) => {
  const dados = validar(zRecurso, req.body);
  res.status(201).json(await naPlataforma(req, (trx) => salvarRecurso(trx, null, dados)));
});

catalogoRotas.put('/recursos/:id', exigirMaster, async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const dados = validar(zRecurso, req.body);
  res.json(await naPlataforma(req, (trx) => salvarRecurso(trx, id, dados)));
});

catalogoRotas.delete('/recursos/:id', exigirMaster, async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await naPlataforma(req, (trx) => excluirRecurso(trx, id));
  res.sendStatus(204);
});
