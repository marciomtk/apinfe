import { Router, type Request } from 'express';
import { z } from 'zod';
import { exigirMaster } from '../../../core/auth/middleware.js';
import { naPlataforma, validar, zUuid } from '../../../core/http.js';
import { env } from '../../../config/env.js';
import { enviarEmail } from '../../../core/email/enviar.js';
import { modeloBoasVindas } from '../../../core/email/modelos.js';
import { alterarSituacao, alterarTenant, criarTenant, excluirTenant, listarTenants, obterTenant, zSituacao, zTenant } from './servico.js';

/**
 * /api/plataforma/tenants — clientes do SaaS.
 * Master: tudo. Operador: consulta, cadastra e suspende.
 */
export const tenantsRotas = Router();

const tipo = (req: Request) => (req.usuario?.escopo === 'plataforma' ? req.usuario.tipo : 'operador');

tenantsRotas.get('/', async (req, res) => {
  res.json(await naPlataforma(req, listarTenants));
});

tenantsRotas.get('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(await naPlataforma(req, (trx) => obterTenant(trx, id)));
});

// 201 { cliente, emailBoasVindas: 'enviado' } | { cliente, emailBoasVindas: 'falhou', senhaInicial }
tenantsRotas.post('/', async (req, res) => {
  const dados = validar(zTenant, req.body);
  const { cliente, senhaInicial } = await naPlataforma(req, (trx) => criarTenant(trx, dados, tipo(req)));
  // Depois de gravar: falha no e-mail não desfaz o cadastro (a tela mostra a senha para repassar o acesso à mão)
  try {
    await enviarEmail({
      para: cliente.admin.email,
      assunto: `Boas-vindas ao Rino ERP — ${cliente.nome}`,
      html: modeloBoasVindas({ nome: cliente.admin.nome, empresa: cliente.nome, usuario: cliente.admin.usuario, senha: senhaInicial, link: `${env.FRONTEND_URL}/login` }),
    });
  } catch (e) {
    console.error('Falha ao enviar o e-mail de boas-vindas:', e);
    res.status(201).json({ cliente, emailBoasVindas: 'falhou', senhaInicial });
    return;
  }
  res.status(201).json({ cliente, emailBoasVindas: 'enviado' });
});

tenantsRotas.put('/:id', exigirMaster, async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const dados = validar(zTenant, req.body);
  res.json(await naPlataforma(req, (trx) => alterarTenant(trx, id, dados)));
});

// PATCH /:id/situacao { situacao } — operador: só 'suspenso'
tenantsRotas.patch('/:id/situacao', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const { situacao } = validar(z.object({ situacao: zSituacao }), req.body);
  res.json(await naPlataforma(req, (trx) => alterarSituacao(trx, id, situacao, tipo(req))));
});

tenantsRotas.delete('/:id', exigirMaster, async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await naPlataforma(req, (trx) => excluirTenant(trx, id));
  res.sendStatus(204);
});
