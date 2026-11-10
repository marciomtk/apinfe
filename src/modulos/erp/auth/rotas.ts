import { Router } from 'express';
import { z } from 'zod';
import { assumirUsuario, comPlataforma } from '../../../db/contexto.js';
import { registrarLogin } from '../../../core/logs.js';
import { SENHA_MINIMA_ERP, conferirSenha, gerarHashSenha, gerarToken, hashToken } from '../../../core/auth/senha.js';
import { emitirToken } from '../../../core/auth/token.js';
import { autenticar, limitarTentativas } from '../../../core/auth/middleware.js';
import { ErroApi, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { enviarEmailEmSegundoPlano } from '../../../core/email/enviar.js';
import { modeloRedefinirSenha } from '../../../core/email/modelos.js';
import { env } from '../../../config/env.js';
import { noTenant, validar, zEmail } from '../../../core/http.js';
import type { Expression, SqlBool } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { buscaAutomaticaDoDia } from '../notasRecebidas/rotas.js';

/** /api/auth — login dos usuários do ERP (de cada tenant) e "Esqueci minha senha" */
export const authErpRotas = Router();

const SENHA_MINIMA = SENHA_MINIMA_ERP;
/** Validade do link de "Esqueci minha senha" */
const VALIDADE_RESET_MIN = 60;

/*
 * Antes do login ainda não se sabe o tenant: a busca do usuário pelo e-mail (ou pelo token de redefinição)
 * roda no contexto da plataforma, só aqui e só para isso.
 */
const buscarUsuario = (trx: Trx, por: { usuario: string } | { email: string }) =>
  trx
    .selectFrom('usuarios as u')
    .innerJoin('tenants as t', 't.id', 'u.tenantId')
    .select(['u.id', 'u.tenantId', 'u.nome', 'u.usuario', 'u.email', 'u.perfil', 'u.senhaHash', 'u.ativo', 't.situacao', 't.nome as empresa', 't.razaoSocial as empresaRazaoSocial', 't.codigo as empresaCodigo'])
    .where((eb): Expression<SqlBool> => ('usuario' in por ? eb('u.usuario', '=', por.usuario) : eb('u.email', '=', por.email)))
    .executeTakeFirst();

type UsuarioLogin = NonNullable<Awaited<ReturnType<typeof buscarUsuario>>>;

/** Empresa da sessão; codigo = nº sequencial do cliente, usado como ID de suporte */
const paraEmpresa = (id: string, nome: string, razaoSocial: string, codigo: string) => ({ id, nome, razaoSocial: razaoSocial || nome, codigo: Number(codigo) });

async function sessao(u: UsuarioLogin) {
  if (u.situacao !== 'ativo') throw new ErroApi(403, 'O acesso desta empresa está suspenso. Fale com o suporte.', 'tenant_suspenso');
  const token = await emitirToken({ escopo: 'tenant', id: u.id, nome: u.nome, tenantId: u.tenantId, perfil: u.perfil });
  return { token, usuario: { id: u.id, nome: u.nome, usuario: u.usuario, email: u.email, perfil: u.perfil }, empresa: paraEmpresa(u.tenantId, u.empresa, u.empresaRazaoSocial, u.empresaCodigo) };
}

// POST /api/auth/login { usuario, senha }
authErpRotas.post(
  '/login',
  limitarTentativas(10, 5 * 60_000, (req) => `erp:${req.ip}:${String(req.body?.usuario ?? '').toLowerCase()}`),
  async (req, res) => {
    const { usuario, senha } = validar(z.object({ usuario: z.string().trim().toLowerCase().min(1, 'Campo obrigatório'), senha: z.string().min(1, 'Campo obrigatório') }), req.body);
    const u = await comPlataforma(undefined, (trx) => buscarUsuario(trx, { usuario }));
    const ok = !!u && u.ativo && (await conferirSenha(senha, u.senhaHash));
    await registrarLogin({ escopo: 'erp', sucesso: ok, login: usuario, tenantId: u?.tenantId, usuario: u && { id: u.id, nome: u.nome, login: u.usuario } });
    if (!ok) throw new ErroApi(401, 'Usuário ou senha inválidos', 'credenciais_invalidas');
    res.json(await sessao(u));
    // Primeiro acesso do dia: busca automática das NF-e recebidas, em segundo plano
    buscaAutomaticaDoDia(u.tenantId, u.id);
  },
);

/*
 * Esqueci minha senha (mesmo esquema do BjStore): link com token válido por 1 hora, enviado ao e-mail de login.
 * Como lá, a resposta diz claramente se o e-mail não tem conta.
 */
// POST /api/auth/esqueci-senha { email } → { mensagem }
authErpRotas.post('/esqueci-senha', limitarTentativas(5, 15 * 60_000, (req) => `reset-erp:${req.ip}`), async (req, res) => {
  const { email } = validar(z.object({ email: zEmail }), req.body);
  const { token, hash } = gerarToken();
  const u = await comPlataforma(undefined, async (trx) => {
    const u = await buscarUsuario(trx, { email });
    if (!u || !u.ativo) throw naoEncontrado('Não encontramos nenhuma conta cadastrada com esse e-mail.');
    if (u.situacao !== 'ativo') throw new ErroApi(403, 'O acesso desta empresa está suspenso. Fale com o suporte.', 'tenant_suspenso');
    await trx
      .updateTable('usuarios')
      .set({ resetSenhaTokenHash: hash, resetSenhaExpiraEm: new Date(Date.now() + VALIDADE_RESET_MIN * 60_000) })
      .where('id', '=', u.id)
      .execute();
    return u;
  });
  const link = `${env.FRONTEND_URL}/redefinir-senha?token=${encodeURIComponent(token)}`;
  // Responde na hora; o e-mail sai em segundo plano (a conexão SMTP deixava a tela esperando vários segundos)
  enviarEmailEmSegundoPlano({ para: email, assunto: 'Redefinir sua senha — Rino ERP', html: modeloRedefinirSenha({ nome: u.nome, link, area: 'erp', validadeMinutos: VALIDADE_RESET_MIN }) }, 'recuperação de senha ERP');
  res.json({ mensagem: 'Enviamos as instruções de redefinição de senha para o seu e-mail.' });
});

// POST /api/auth/redefinir-senha { token, senha } → define a nova senha e já entra
authErpRotas.post('/redefinir-senha', limitarTentativas(10, 15 * 60_000, (req) => `redefinir-erp:${req.ip}`), async (req, res) => {
  const { token, senha } = validar(z.object({ token: z.string().min(10, 'Link inválido'), senha: z.string().min(SENHA_MINIMA, `Use ao menos ${SENHA_MINIMA} caracteres`) }), req.body);
  const u = await comPlataforma(undefined, async (trx) => {
    const r = await trx.selectFrom('usuarios').select(['id', 'email', 'resetSenhaExpiraEm']).where('resetSenhaTokenHash', '=', hashToken(token)).executeTakeFirst();
    if (!r || !r.resetSenhaExpiraEm || r.resetSenhaExpiraEm < new Date()) throw requisicaoInvalida('Link inválido ou expirado. Solicite uma nova recuperação de senha.');
    const usuario = (await buscarUsuario(trx, { email: r.email }))!;
    if (!usuario.ativo) throw requisicaoInvalida('Link inválido ou expirado. Solicite uma nova recuperação de senha.');
    // Empresa suspensa: recusa sem consumir o link (a transação é desfeita)
    await sessao(usuario);
    await assumirUsuario(trx, usuario.id, usuario.tenantId); // o log da troca de senha mostra o próprio usuário
    await trx
      .updateTable('usuarios')
      .set({ senhaHash: await gerarHashSenha(senha), resetSenhaTokenHash: null, resetSenhaExpiraEm: null })
      .where('id', '=', r.id)
      .execute();
    return usuario;
  });
  res.json(await sessao(u));
});

// GET /api/auth/eu → usuário e empresa da sessão
authErpRotas.get('/eu', autenticar('tenant'), async (req, res) => {
  const dados = await noTenant(req, (trx) =>
    trx
      .selectFrom('usuarios as u')
      .innerJoin('tenants as t', 't.id', 'u.tenantId')
      .select(['u.id', 'u.nome', 'u.usuario', 'u.email', 'u.perfil', 'u.ativo', 't.id as empresaId', 't.nome as empresa', 't.razaoSocial as empresaRazaoSocial', 't.codigo as empresaCodigo', 't.situacao'])
      .where('u.id', '=', req.usuario!.id)
      .executeTakeFirst(),
  );
  if (!dados?.ativo || dados.situacao !== 'ativo') throw new ErroApi(401, 'Sessão encerrada. Faça login novamente.', 'sessao_expirada');
  res.json({ usuario: { id: dados.id, nome: dados.nome, usuario: dados.usuario, email: dados.email, perfil: dados.perfil }, empresa: paraEmpresa(dados.empresaId, dados.empresa, dados.empresaRazaoSocial, dados.empresaCodigo) });
  // Sessão retomada (quem não sai do sistema) também conta como acesso do dia
  buscaAutomaticaDoDia(dados.empresaId, dados.id);
});
