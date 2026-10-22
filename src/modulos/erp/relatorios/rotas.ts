import { Router, type Request } from 'express';
import { z } from 'zod';
import { naoAutenticado } from '../../../core/erros.js';
import { noTenant, validar, zUuid } from '../../../core/http.js';
import { hojeBrasilia, PERIODOS, proximoEnvio, resumoRecorrencia } from './calendario.js';
import {
  alternarAtivo,
  enviarAgora,
  enviosDoAgendamento,
  excluirAgendamento,
  listarAgendamentos,
  relatoriosDoUsuario,
  salvarAgendamento,
  type UsuarioAgendador,
  zAgendamento,
} from './agendamentos.js';

/** /api/relatorios — agendador de relatórios (envio por e-mail em PDF) */
export const relatoriosRotas = Router();

const usuario = (req: Request): UsuarioAgendador => {
  const u = req.usuario;
  if (!u || u.escopo !== 'tenant') throw naoAutenticado();
  return { id: u.id, perfil: u.perfil };
};

// GET /api/relatorios/agendaveis → relatórios que o usuário pode agendar (com os tipos de período) e os períodos
relatoriosRotas.get('/agendaveis', (req, res) => {
  res.json({ relatorios: relatoriosDoUsuario(usuario(req)), periodos: PERIODOS.map(([chave, nome]) => ({ chave, nome })) });
});

// POST /api/relatorios/agendamentos/previa { recorrencia, horario } → resumo em texto e o próximo envio (prévia do formulário)
relatoriosRotas.post('/agendamentos/previa', (req, res) => {
  const { recorrencia, horario } = validar(zAgendamento.pick({ recorrencia: true, horario: true }), req.body);
  usuario(req);
  res.json({ resumo: resumoRecorrencia(recorrencia), proximoEnvio: proximoEnvio(recorrencia, horario, hojeBrasilia()) });
});

// GET /api/relatorios/agendamentos → os agendamentos do usuário (administrador: todos)
relatoriosRotas.get('/agendamentos', async (req, res) => {
  res.json(await noTenant(req, (trx) => listarAgendamentos(trx, usuario(req))));
});

// POST /api/relatorios/agendamentos → cria (já calcula o próximo envio)
relatoriosRotas.post('/agendamentos', async (req, res) => {
  const d = validar(zAgendamento, req.body);
  res.status(201).json(await noTenant(req, (trx) => salvarAgendamento(trx, null, d, usuario(req))));
});

// PUT /api/relatorios/agendamentos/:id → altera
relatoriosRotas.put('/agendamentos/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zAgendamento, req.body);
  res.json(await noTenant(req, (trx) => salvarAgendamento(trx, id, d, usuario(req))));
});

// POST /api/relatorios/agendamentos/:id/ativo { ativo } → pausa ou reativa
relatoriosRotas.post('/agendamentos/:id/ativo', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const { ativo } = validar(z.object({ ativo: z.boolean() }), req.body);
  res.json(await noTenant(req, (trx) => alternarAtivo(trx, id, ativo, usuario(req))));
});

// POST /api/relatorios/agendamentos/:id/enviar → "Enviar agora" (devolve o envio: enviado ou erro)
relatoriosRotas.post('/agendamentos/:id/enviar', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(await noTenant(req, (trx) => enviarAgora(trx, id, usuario(req))));
});

// GET /api/relatorios/agendamentos/:id/envios → histórico dos últimos envios
relatoriosRotas.get('/agendamentos/:id/envios', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(await noTenant(req, (trx) => enviosDoAgendamento(trx, id, usuario(req))));
});

// DELETE /api/relatorios/agendamentos/:id
relatoriosRotas.delete('/agendamentos/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, (trx) => excluirAgendamento(trx, id, usuario(req)));
  res.status(204).end();
});
