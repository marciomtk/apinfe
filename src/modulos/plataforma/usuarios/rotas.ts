import { Router } from 'express';
import { exigirMaster } from '../../../core/auth/middleware.js';
import { naPlataforma, validar, zUuid } from '../../../core/http.js';
import { env } from '../../../config/env.js';
import { enviarEmail } from '../../../core/email/enviar.js';
import { modeloBoasVindasAdm } from '../../../core/email/modelos.js';
import {
  alterarUsuarioPlataforma,
  criarUsuarioPlataforma,
  excluirUsuarioPlataforma,
  listarUsuariosPlataforma,
  zAlterarUsuarioPlataforma,
  zNovoUsuarioPlataforma,
} from './servico.js';

/** /api/plataforma/usuarios — só master */
export const usuariosPlataformaRotas = Router();
usuariosPlataformaRotas.use(exigirMaster);

usuariosPlataformaRotas.get('/', async (req, res) => {
  res.json(await naPlataforma(req, listarUsuariosPlataforma));
});

// 201 { usuario, emailBoasVindas: 'enviado' } | { usuario, emailBoasVindas: 'falhou', senhaInicial }
usuariosPlataformaRotas.post('/', async (req, res) => {
  const dados = validar(zNovoUsuarioPlataforma, req.body);
  const { usuario, senhaInicial } = await naPlataforma(req, (trx) => criarUsuarioPlataforma(trx, dados));
  // Depois de gravar: falha no e-mail não desfaz o cadastro (a tela mostra a senha para repassar à mão)
  try {
    await enviarEmail({
      para: usuario.email,
      assunto: 'Boas-vindas à área administrativa do Rino ERP',
      html: modeloBoasVindasAdm({ nome: usuario.nome, usuario: usuario.usuario, senha: senhaInicial, link: `${env.FRONTEND_URL}/adm/login` }),
    });
  } catch (e) {
    console.error('Falha ao enviar o e-mail de boas-vindas do usuário do adm:', e);
    res.status(201).json({ usuario, emailBoasVindas: 'falhou', senhaInicial });
    return;
  }
  res.status(201).json({ usuario, emailBoasVindas: 'enviado' });
});

usuariosPlataformaRotas.put('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const dados = validar(zAlterarUsuarioPlataforma, req.body);
  res.json(await naPlataforma(req, (trx) => alterarUsuarioPlataforma(trx, id, req.usuario!.id, dados)));
});

usuariosPlataformaRotas.delete('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await naPlataforma(req, (trx) => excluirUsuarioPlataforma(trx, id, req.usuario!.id));
  res.sendStatus(204);
});
