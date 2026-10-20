import { Router } from 'express';
import { z } from 'zod';
import { assumirUsuario, comPlataforma } from '../../../db/contexto.js';
import { registrarLogin } from '../../../core/logs.js';
import { conferirSenha, gerarHashSenha, gerarToken, hashToken } from '../../../core/auth/senha.js';
import { emitirToken } from '../../../core/auth/token.js';
import { autenticar, limitarTentativas } from '../../../core/auth/middleware.js';
import { ErroApi, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { naPlataforma, validar, zEmail } from '../../../core/http.js';
import { enviarEmailEmSegundoPlano } from '../../../core/email/enviar.js';
import { modeloRedefinirSenha } from '../../../core/email/modelos.js';
import { env } from '../../../config/env.js';
import { paraUsuarioPlataforma, SENHA_MINIMA_ADM } from '../usuarios/servico.js';

/** Validade do link de "Esqueci minha senha" */
const VALIDADE_RESET_MIN = 60;

export const authPlataformaRotas = Router();

const zLogin = z.object({ usuario: z.string().trim().toLowerCase().min(1, 'Campo obrigatório'), senha: z.string().min(1, 'Campo obrigatório') });

// POST /api/plataforma/auth/login { usuario, senha } → { token, usuario }
authPlataformaRotas.post(
  '/login',
  limitarTentativas(10, 5 * 60_000, (req) => `plataforma:${req.ip}:${String(req.body?.usuario ?? '').toLowerCase()}`),
  async (req, res) => {
    const { usuario, senha } = validar(zLogin, req.body);
    const u = await comPlataforma(undefined, (trx) => trx.selectFrom('usuariosPlataforma').selectAll().where('usuario', '=', usuario).executeTakeFirst());
    const ok = !!u && u.ativo && (await conferirSenha(senha, u.senhaHash));
    await registrarLogin({ escopo: 'plataforma', sucesso: ok, login: usuario, usuario: u && { id: u.id, nome: u.nome, login: u.usuario } });
    // Mesma mensagem para usuário inexistente e senha errada (não revela quais usuários existem)
    if (!ok) throw new ErroApi(401, 'Usuário ou senha inválidos', 'credenciais_invalidas');
    const token = await emitirToken({ escopo: 'plataforma', id: u.id, nome: u.nome, tipo: u.tipo });
    res.json({ token, usuario: paraUsuarioPlataforma(u) });
  },
);

/*
 * Esqueci minha senha (mesmo esquema do BjStore): o e-mail recebe um link com token válido por 1 hora;
 * no banco fica só o hash do token. Como lá, a resposta diz claramente se o e-mail não tem conta.
 */
// POST /api/plataforma/auth/esqueci-senha { email } → { mensagem }
authPlataformaRotas.post(
  '/esqueci-senha',
  limitarTentativas(5, 15 * 60_000, (req) => `reset-plataforma:${req.ip}`),
  async (req, res) => {
    const { email } = validar(z.object({ email: zEmail }), req.body);
    const { token, hash } = gerarToken();
    const u = await comPlataforma(undefined, async (trx) => {
      const u = await trx.selectFrom('usuariosPlataforma').selectAll().where('email', '=', email).executeTakeFirst();
      if (!u || !u.ativo) throw naoEncontrado('Não encontramos nenhum usuário do adm com esse e-mail.');
      await trx
        .updateTable('usuariosPlataforma')
        .set({ resetSenhaTokenHash: hash, resetSenhaExpiraEm: new Date(Date.now() + VALIDADE_RESET_MIN * 60_000) })
        .where('id', '=', u.id)
        .execute();
      return u;
    });
    const link = `${env.FRONTEND_URL}/adm/redefinir-senha?token=${encodeURIComponent(token)}`;
    // Responde na hora; o e-mail sai em segundo plano (a conexão SMTP deixava a tela esperando vários segundos)
    enviarEmailEmSegundoPlano({ para: email, assunto: 'Redefinir sua senha — Rino ERP (adm)', html: modeloRedefinirSenha({ nome: u.nome, link, area: 'adm', validadeMinutos: VALIDADE_RESET_MIN }) }, 'recuperação de senha adm');
    res.json({ mensagem: 'Enviamos as instruções de redefinição de senha para o seu e-mail.' });
  },
);

// POST /api/plataforma/auth/redefinir-senha { token, senha } → { token, usuario } (já entra)
authPlataformaRotas.post('/redefinir-senha', limitarTentativas(10, 15 * 60_000, (req) => `redefinir-plataforma:${req.ip}`), async (req, res) => {
  const { token, senha } = validar(
    z.object({ token: z.string().min(10, 'Link inválido'), senha: z.string().min(SENHA_MINIMA_ADM, `Use ao menos ${SENHA_MINIMA_ADM} caracteres`) }),
    req.body,
  );
  const u = await comPlataforma(undefined, async (trx) => {
    const u = await trx.selectFrom('usuariosPlataforma').selectAll().where('resetSenhaTokenHash', '=', hashToken(token)).executeTakeFirst();
    if (!u || !u.ativo || !u.resetSenhaExpiraEm || u.resetSenhaExpiraEm < new Date()) throw requisicaoInvalida('Link inválido ou expirado. Solicite uma nova recuperação de senha.');
    await assumirUsuario(trx, u.id); // o log da troca de senha mostra o próprio usuário
    return trx
      .updateTable('usuariosPlataforma')
      .set({ senhaHash: await gerarHashSenha(senha), resetSenhaTokenHash: null, resetSenhaExpiraEm: null })
      .where('id', '=', u.id)
      .returningAll()
      .executeTakeFirstOrThrow();
  });
  const sessao = await emitirToken({ escopo: 'plataforma', id: u.id, nome: u.nome, tipo: u.tipo });
  res.json({ token: sessao, usuario: paraUsuarioPlataforma(u) });
});

// GET /api/plataforma/auth/eu → usuário logado (atualizado; 401 se foi inativado)
authPlataformaRotas.get('/eu', autenticar('plataforma'), async (req, res) => {
  const u = await naPlataforma(req, (trx) => trx.selectFrom('usuariosPlataforma').selectAll().where('id', '=', req.usuario!.id).executeTakeFirst());
  if (!u?.ativo) throw new ErroApi(401, 'Usuário inativo. Faça login novamente.', 'sessao_expirada');
  res.json(paraUsuarioPlataforma(u));
});
