import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import type { UsuarioPlataforma } from '../../../db/esquema.js';
import { gerarHashSenha, gerarSenhaInicial } from '../../../core/auth/senha.js';
import { conflito, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zEmail, zObrigatorio, zUsuarioLogin } from '../../../core/http.js';

export const SENHA_MINIMA_ADM = 6;
const SENHA_MINIMA = SENHA_MINIMA_ADM;

const zBase = {
  nome: zObrigatorio(120),
  usuario: zUsuarioLogin,
  /** Para onde vai o link de "Esqueci minha senha" */
  email: zEmail,
  tipo: z.enum(['master', 'operador'], { error: 'Tipo inválido' }),
  ativo: z.boolean().default(true),
};
/** No cadastro a senha inicial é gerada pela API e enviada no e-mail de boas-vindas */
export const zNovoUsuarioPlataforma = z.object(zBase);
/** Na edição a senha é opcional (vazio/ausente = mantém) */
export const zAlterarUsuarioPlataforma = z.object({ ...zBase, senha: z.string().min(SENHA_MINIMA, `Use ao menos ${SENHA_MINIMA} caracteres`).optional().or(z.literal('').transform(() => undefined)) });

/** Formato público (nunca devolve o hash da senha) */
export const paraUsuarioPlataforma = (u: UsuarioPlataforma) => ({ id: u.id, nome: u.nome, usuario: u.usuario, email: u.email ?? '', tipo: u.tipo, ativo: u.ativo });

export async function listarUsuariosPlataforma(trx: Trx) {
  const lista = await trx.selectFrom('usuariosPlataforma').selectAll().orderBy('nome').execute();
  return lista.map(paraUsuarioPlataforma);
}

async function existeOutroMasterAtivo(trx: Trx, semId: string) {
  const r = await trx.selectFrom('usuariosPlataforma').select('id').where('tipo', '=', 'master').where('ativo', '=', true).where('id', '<>', semId).executeTakeFirst();
  return !!r;
}

/** Usuário (login) e e-mail não repetem entre os usuários do adm (o índice único do banco garante também) */
async function conferirUnicos(trx: Trx, dados: { usuario: string; email: string }, semId?: string) {
  const outros = await trx
    .selectFrom('usuariosPlataforma')
    .select(['usuario', 'email'])
    .where((eb) => eb.or([eb('usuario', '=', dados.usuario), eb('email', '=', dados.email)]))
    .$if(!!semId, (q) => q.where('id', '<>', semId!))
    .execute();
  const campos: Record<string, string> = {};
  if (outros.some((o) => o.usuario === dados.usuario)) campos.usuario = 'Este usuário já está em uso';
  if (outros.some((o) => o.email === dados.email)) campos.email = 'Este e-mail já é usado por outro usuário do adm';
  if (Object.keys(campos).length) throw conflito(Object.values(campos)[0], campos);
}

/** Cria o usuário com uma senha inicial gerada aqui; a rota a envia no e-mail de boas-vindas */
export async function criarUsuarioPlataforma(trx: Trx, dados: z.infer<typeof zNovoUsuarioPlataforma>) {
  await conferirUnicos(trx, dados);
  const senhaInicial = gerarSenhaInicial();
  const u = await trx.insertInto('usuariosPlataforma').values({ ...dados, senhaHash: await gerarHashSenha(senhaInicial) }).returningAll().executeTakeFirstOrThrow();
  return { usuario: paraUsuarioPlataforma(u), senhaInicial };
}

export async function alterarUsuarioPlataforma(trx: Trx, id: string, logadoId: string, dados: z.infer<typeof zAlterarUsuarioPlataforma>) {
  const atual = await trx.selectFrom('usuariosPlataforma').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  if (!atual) throw naoEncontrado('Usuário não encontrado');
  if (id === logadoId && (dados.tipo !== atual.tipo || !dados.ativo)) throw requisicaoInvalida('Você não pode alterar o tipo nem inativar o seu próprio usuário');
  const deixaDeSerMaster = atual.tipo === 'master' && atual.ativo && (dados.tipo !== 'master' || !dados.ativo);
  if (deixaDeSerMaster && !(await existeOutroMasterAtivo(trx, id))) throw conflito('É preciso manter ao menos um usuário master ativo');
  await conferirUnicos(trx, dados, id);

  const { senha, ...resto } = dados;
  const u = await trx
    .updateTable('usuariosPlataforma')
    .set({ ...resto, ...(senha && { senhaHash: await gerarHashSenha(senha) }) })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
  return paraUsuarioPlataforma(u);
}

export async function excluirUsuarioPlataforma(trx: Trx, id: string, logadoId: string) {
  if (id === logadoId) throw requisicaoInvalida('Você não pode excluir o seu próprio usuário');
  const atual = await trx.selectFrom('usuariosPlataforma').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  if (!atual) throw naoEncontrado('Usuário não encontrado');
  if (atual.tipo === 'master' && atual.ativo && !(await existeOutroMasterAtivo(trx, id))) throw conflito('É preciso manter ao menos um usuário master ativo');
  await trx.deleteFrom('usuariosPlataforma').where('id', '=', id).execute();
}
