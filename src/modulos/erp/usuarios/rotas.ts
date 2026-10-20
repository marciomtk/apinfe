import { Router, type Request } from 'express';
import { exigirAdministrador } from '../../../core/auth/middleware.js';
import { gerarToken } from '../../../core/auth/senha.js';
import { enviarEmail } from '../../../core/email/enviar.js';
import { modeloBoasVindas, modeloRedefinirSenha } from '../../../core/email/modelos.js';
import { conflito, ErroApi, naoAutenticado } from '../../../core/erros.js';
import { noTenant, validar, zUuid } from '../../../core/http.js';
import { comPlataforma } from '../../../db/contexto.js';
import { env } from '../../../config/env.js';
import {
  alterarUsuario,
  criarUsuario,
  excluirPerfil,
  excluirUsuario,
  gravarTokenRedefinicao,
  listarPerfis,
  listarUsuarios,
  salvarPerfil,
  usuarioParaRedefinir,
  zAlterarUsuario,
  zNovoUsuario,
  zPerfil,
} from './servico.js';

/**
 * /api/usuarios — usuários da empresa e perfis de acesso (só administrador).
 * O administrador nunca define a senha de outro usuário: a inicial vai por e-mail e a troca é pelo link.
 */
export const usuariosRotas = Router();
usuariosRotas.use(exigirAdministrador);

/** Validade do link de redefinição (a mesma do "Esqueci minha senha") */
const VALIDADE_RESET_MIN = 60;

/** Usuário logado (escopo do ERP) */
const eu = (req: Request) => {
  const u = req.usuario;
  if (u?.escopo !== 'tenant') throw naoAutenticado();
  return u;
};

/**
 * Login e e-mail são únicos no sistema todo, mas o RLS da empresa só enxerga os próprios usuários:
 * a conferência roda no contexto da plataforma, antes da transação da empresa (só "existe?").
 */
async function conferirLoginEmail(usuario: string, email: string, ignorar?: string) {
  const outros = await comPlataforma(undefined, (trx) =>
    trx
      .selectFrom('usuarios')
      .select(['usuario', 'email'])
      .where((eb) => eb.or([eb('usuario', '=', usuario), eb('email', '=', email)]))
      .$if(!!ignorar, (q) => q.where('id', '<>', ignorar!))
      .execute(),
  );
  const campos: Record<string, string> = {};
  if (outros.some((o) => o.usuario === usuario)) campos.usuario = 'Este usuário já está em uso';
  if (outros.some((o) => o.email === email)) campos.email = 'Este e-mail já é usado por outro usuário';
  if (Object.keys(campos).length) throw conflito(Object.values(campos)[0], campos);
}

/* ---------- Perfis ---------- */

usuariosRotas.get('/perfis', async (req, res) => {
  res.json(await noTenant(req, listarPerfis));
});

usuariosRotas.post('/perfis', async (req, res) => {
  const d = validar(zPerfil, req.body);
  res.status(201).json(await noTenant(req, (trx) => salvarPerfil(trx, null, d)));
});

usuariosRotas.put('/perfis/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zPerfil, req.body);
  res.json(await noTenant(req, (trx) => salvarPerfil(trx, id, d)));
});

usuariosRotas.delete('/perfis/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, (trx) => excluirPerfil(trx, id));
  res.sendStatus(204);
});

/* ---------- Usuários ---------- */

usuariosRotas.get('/', async (req, res) => {
  const u = eu(req);
  res.json(await noTenant(req, (trx) => listarUsuarios(trx, u.id)));
});

// 201 { usuario, emailBoasVindas: 'enviado' } | { usuario, emailBoasVindas: 'falhou', senhaInicial }
usuariosRotas.post('/', async (req, res) => {
  const u = eu(req);
  const d = validar(zNovoUsuario, req.body);
  await conferirLoginEmail(d.usuario, d.email);
  const { usuario, senhaInicial, empresa } = await noTenant(req, async (trx) => {
    const r = await criarUsuario(trx, u.id, d);
    const t = await trx.selectFrom('tenants').select('nome').where('id', '=', u.tenantId).executeTakeFirstOrThrow();
    return { ...r, empresa: t.nome };
  });
  // Depois de gravar: falha no e-mail não desfaz o cadastro (a tela mostra a senha para repassar)
  try {
    await enviarEmail({
      para: usuario.email,
      assunto: `Seu acesso ao Rino ERP — ${empresa}`,
      html: modeloBoasVindas({ nome: usuario.nome, empresa, usuario: usuario.usuario, senha: senhaInicial, link: `${env.FRONTEND_URL}/login` }),
    });
  } catch (e) {
    console.error('Falha ao enviar o e-mail de boas-vindas do usuário:', e);
    res.status(201).json({ usuario, emailBoasVindas: 'falhou', senhaInicial });
    return;
  }
  res.status(201).json({ usuario, emailBoasVindas: 'enviado' });
});

usuariosRotas.put('/:id', async (req, res) => {
  const u = eu(req);
  const id = validar(zUuid, req.params.id);
  const d = validar(zAlterarUsuario, req.body);
  await conferirLoginEmail(d.usuario, d.email, id);
  res.json(await noTenant(req, (trx) => alterarUsuario(trx, id, u.id, d)));
});

usuariosRotas.delete('/:id', async (req, res) => {
  const u = eu(req);
  const id = validar(zUuid, req.params.id);
  await noTenant(req, (trx) => excluirUsuario(trx, id, u.id));
  res.sendStatus(204);
});

/** Envia ao e-mail do usuário o link para ele mesmo definir uma nova senha */
usuariosRotas.post('/:id/redefinir-senha', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const { token, hash } = gerarToken();
  const alvo = await noTenant(req, async (trx) => {
    const a = await usuarioParaRedefinir(trx, id);
    await gravarTokenRedefinicao(trx, id, hash, VALIDADE_RESET_MIN);
    return a;
  });
  try {
    await enviarEmail({
      para: alvo.email,
      assunto: 'Redefinir sua senha — Rino ERP',
      html: modeloRedefinirSenha({ nome: alvo.nome, link: `${env.FRONTEND_URL}/redefinir-senha?token=${encodeURIComponent(token)}`, area: 'erp', validadeMinutos: VALIDADE_RESET_MIN }),
    });
  } catch (e) {
    console.error('Falha ao enviar o link de redefinição de senha:', e);
    throw new ErroApi(502, 'Não foi possível enviar o e-mail agora. Tente novamente em instantes.', 'email_indisponivel');
  }
  res.json({ mensagem: `Enviamos para ${alvo.email} o link para definir uma nova senha.` });
});
