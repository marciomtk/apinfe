import { Router } from 'express';
import { z } from 'zod';
import { SENHA_MINIMA_ERP, conferirSenha, gerarHashSenha } from '../../../core/auth/senha.js';
import { limitarTentativas } from '../../../core/auth/middleware.js';
import { conflito, naoAutenticado, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { noTenant, validar, zEmail, zObrigatorio } from '../../../core/http.js';
import { comPlataforma, type Trx } from '../../../db/contexto.js';
import { pngQuadrado } from '../../../core/imagens.js';

/**
 * /api/minha-conta — "Meu acesso e senha": o usuário logado consulta e altera o PRÓPRIO cadastro.
 * Trocar e-mail ou senha pede a senha atual. Senha errada responde 400 (não 401, que encerraria a sessão no front).
 */
export const minhaContaRotas = Router();

const dados = (trx: Trx, id: string) =>
  trx.selectFrom('usuarios').select(['id', 'nome', 'usuario', 'email', 'celular', 'perfil', 'senhaHash']).where('id', '=', id).executeTakeFirst();

const paraConta = (u: NonNullable<Awaited<ReturnType<typeof dados>>>) => ({
  id: u.id,
  nome: u.nome,
  usuario: u.usuario,
  email: u.email,
  celular: u.celular,
  perfil: u.perfil,
});

async function eu(trx: Trx, id: string) {
  const u = await dados(trx, id);
  if (!u) throw naoEncontrado('Usuário não encontrado');
  return u;
}

/** Confere a senha atual antes de trocar e-mail ou senha */
async function exigirSenhaAtual(trx: Trx, id: string, senhaAtual: string) {
  const u = await eu(trx, id);
  if (!(await conferirSenha(senhaAtual, u.senhaHash))) throw requisicaoInvalida('Senha atual incorreta', { senhaAtual: 'Senha atual incorreta' });
}

// Conferência de senha: limita tentativas por usuário
const limiteSenha = limitarTentativas(10, 15 * 60_000, (req) => `minha-conta:${req.usuario?.id}`);

// GET /api/minha-conta → { id, nome, usuario, email, celular, perfil }
minhaContaRotas.get('/', async (req, res) => {
  res.json(await noTenant(req, async (trx) => paraConta(await eu(trx, req.usuario!.id))));
});

// PUT /api/minha-conta/nome { nome }
minhaContaRotas.put('/nome', async (req, res) => {
  const { nome } = validar(z.object({ nome: zObrigatorio(120) }), req.body);
  res.json(
    await noTenant(req, async (trx) => {
      await trx.updateTable('usuarios').set({ nome }).where('id', '=', req.usuario!.id).execute();
      return paraConta(await eu(trx, req.usuario!.id));
    }),
  );
});

// PUT /api/minha-conta/celular { celular } — vazio remove
minhaContaRotas.put('/celular', async (req, res) => {
  const { celular } = validar(
    z.object({
      celular: z
        .string()
        .trim()
        .refine((v) => !v || v.replace(/\D/g, '').length === 11, 'Informe o celular com DDD: (xx) xxxxx-xxxx'),
    }),
    req.body,
  );
  res.json(
    await noTenant(req, async (trx) => {
      await trx.updateTable('usuarios').set({ celular }).where('id', '=', req.usuario!.id).execute();
      return paraConta(await eu(trx, req.usuario!.id));
    }),
  );
});

// PUT /api/minha-conta/email { email, senhaAtual }
minhaContaRotas.put('/email', limiteSenha, async (req, res) => {
  const { email, senhaAtual } = validar(z.object({ email: zEmail, senhaAtual: z.string().min(1, 'Informe sua senha atual') }), req.body);
  /*
   * O e-mail é único no sistema todo, mas o RLS do tenant só enxerga os usuários da própria empresa:
   * a conferência roda antes, no contexto da plataforma (só um "existe?"; nada de outra empresa volta ao usuário).
   */
  const outro = await comPlataforma(undefined, (trx) =>
    trx.selectFrom('usuarios').select('id').where('email', '=', email).where('id', '<>', req.usuario!.id).executeTakeFirst(),
  );
  res.json(
    await noTenant(req, async (trx) => {
      await exigirSenhaAtual(trx, req.usuario!.id, senhaAtual);
      if (outro) throw conflito('Este e-mail já é usado por outro usuário', { email: 'Este e-mail já é usado por outro usuário' });
      await trx.updateTable('usuarios').set({ email }).where('id', '=', req.usuario!.id).execute();
      return paraConta(await eu(trx, req.usuario!.id));
    }),
  );
});

// PUT /api/minha-conta/senha { senhaAtual, novaSenha } → 204
minhaContaRotas.put('/senha', limiteSenha, async (req, res) => {
  const { senhaAtual, novaSenha } = validar(
    z.object({
      senhaAtual: z.string().min(1, 'Informe sua senha atual'),
      novaSenha: z.string().min(SENHA_MINIMA_ERP, `Use ao menos ${SENHA_MINIMA_ERP} caracteres`).max(200),
    }),
    req.body,
  );
  await noTenant(req, async (trx) => {
    await exigirSenhaAtual(trx, req.usuario!.id, senhaAtual);
    if (senhaAtual === novaSenha) throw requisicaoInvalida('A nova senha deve ser diferente da atual', { novaSenha: 'A nova senha deve ser diferente da atual' });
    await trx.updateTable('usuarios').set({ senhaHash: await gerarHashSenha(novaSenha) }).where('id', '=', req.usuario!.id).execute();
  });
  res.sendStatus(204);
});

/* ---------- Avatar (foto de perfil) ---------- */

// GET /api/minha-conta/avatar → { imagem: data URL | null }
minhaContaRotas.get('/avatar', async (req, res) => {
  const a = await noTenant(req, (trx) => trx.selectFrom('usuariosAvatar').select('imagem').where('usuarioId', '=', req.usuario!.id).executeTakeFirst());
  res.setHeader('Cache-Control', 'private, no-cache');
  res.json({ imagem: a ? `data:image/png;base64,${a.imagem.toString('base64')}` : null });
});

// PUT /api/minha-conta/avatar { imagem: 'data:image/png;base64,…' } → PNG quadrado de 64 a 256 px, até 100 KB
minhaContaRotas.put('/avatar', async (req, res) => {
  const { imagem } = validar(z.object({ imagem: z.string({ error: 'Envie a imagem' }).max(200_000, 'Imagem grande demais') }), req.body);
  const bytes = pngQuadrado(imagem, { ladoMin: 64, ladoMax: 256, bytesMax: 100 * 1024 });
  const u = req.usuario!;
  if (u.escopo !== 'tenant') throw naoAutenticado();
  await noTenant(req, (trx) =>
    trx
      .insertInto('usuariosAvatar')
      .values({ usuarioId: u.id, empresaId: u.tenantId, imagem: bytes })
      .onConflict((oc) => oc.column('usuarioId').doUpdateSet({ imagem: bytes, atualizadoEm: new Date() }))
      .execute(),
  );
  res.sendStatus(204);
});

minhaContaRotas.delete('/avatar', async (req, res) => {
  await noTenant(req, (trx) => trx.deleteFrom('usuariosAvatar').where('usuarioId', '=', req.usuario!.id).execute());
  res.sendStatus(204);
});
