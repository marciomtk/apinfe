import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { gerarHashSenha, gerarSenhaInicial } from '../../../core/auth/senha.js';
import { conflito, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zEmail, zObrigatorio, zUsuarioLogin, zUuid } from '../../../core/http.js';

/*
 * Usuários da empresa (ERP) e perfis de acesso. Tudo roda no contexto do tenant (RLS): a empresa só
 * enxerga e altera os próprios usuários. A senha nunca é definida por outro usuário: o novo usuário recebe
 * uma senha inicial por e-mail e, depois, só ele troca (ou pede o link de redefinição).
 */

/* =========================== Perfis de acesso =========================== */

/** Ids das permissões (ex.: 'fin.pagar'); o catálogo com os textos fica no front (data/usuarios.ts) */
const zPermissao = z.string().regex(/^[a-z][a-z0-9-]*\.[a-z0-9-]+$/, 'Permissão inválida');

export const zPerfil = z.object({
  nome: zObrigatorio(60),
  permissoes: z.array(zPermissao).max(500).default([]),
});

/**
 * Na primeira vez, cria só o perfil Administrador (os demais a empresa cria quando precisar) e vincula a ele
 * os administradores que ainda não têm perfil (empresas criadas antes dos perfis, ou pelo adm).
 */
export async function garantirPerfisPadrao(trx: Trx) {
  const existe = await trx.selectFrom('perfisAcesso').select('id').executeTakeFirst();
  if (!existe) await trx.insertInto('perfisAcesso').values({ nome: 'Administrador', administrador: true, permissoes: [] }).execute();
  const admin = await trx.selectFrom('perfisAcesso').select('id').where('administrador', '=', true).orderBy('codigo').executeTakeFirst();
  if (admin)
    await trx
      .updateTable('usuarios')
      .set({ perfilAcessoId: admin.id })
      .where('perfil', '=', 'administrador')
      .where('perfilAcessoId', 'is', null)
      .execute();
}

export async function listarPerfis(trx: Trx) {
  await garantirPerfisPadrao(trx);
  const lista = await trx
    .selectFrom('perfisAcesso as p')
    .select(['p.id', 'p.nome', 'p.administrador', 'p.permissoes'])
    .select((eb) => eb.selectFrom('usuarios as u').select(eb.fn.countAll<string>().as('n')).whereRef('u.perfilAcessoId', '=', 'p.id').as('usuarios'))
    .orderBy('p.administrador', 'desc')
    .orderBy('p.nome')
    .execute();
  return lista.map((p) => ({ ...p, usuarios: Number(p.usuarios ?? 0) }));
}

async function perfil(trx: Trx, id: string) {
  const p = await trx.selectFrom('perfisAcesso').select(['id', 'nome', 'administrador']).where('id', '=', id).executeTakeFirst();
  if (!p) throw naoEncontrado('Perfil de acesso não encontrado');
  return p;
}

export async function salvarPerfil(trx: Trx, id: string | null, d: z.infer<typeof zPerfil>) {
  const permissoes = [...new Set(d.permissoes)];
  if (id) {
    const atual = await perfil(trx, id);
    if (atual.administrador) throw requisicaoInvalida('O perfil Administrador tem todas as permissões e não pode ser alterado');
    await trx.updateTable('perfisAcesso').set({ nome: d.nome, permissoes }).where('id', '=', id).execute();
  } else {
    const r = await trx.insertInto('perfisAcesso').values({ nome: d.nome, permissoes }).returning('id').executeTakeFirstOrThrow();
    id = r.id;
  }
  return (await listarPerfis(trx)).find((p) => p.id === id)!;
}

export async function excluirPerfil(trx: Trx, id: string) {
  const atual = await perfil(trx, id);
  if (atual.administrador) throw requisicaoInvalida('O perfil Administrador não pode ser excluído');
  const usado = await trx.selectFrom('usuarios').select('id').where('perfilAcessoId', '=', id).executeTakeFirst();
  if (usado) throw conflito('Há usuários com este perfil. Troque o perfil deles antes de excluir.');
  await trx.deleteFrom('perfisAcesso').where('id', '=', id).execute();
}

/* =========================== Usuários =========================== */

const zPercentual = z.coerce
  .number({ error: 'Percentual inválido' })
  .min(0, 'Use de 0 a 100%')
  .max(100, 'Use de 0 a 100%')
  .transform((v) => Math.round(v * 100) / 100)
  .default(0);

const zValorMeta = z.coerce
  .number({ error: 'Valor inválido' })
  .min(0, 'Valor inválido')
  .max(9_999_999_999, 'Valor muito alto')
  .transform((v) => Math.round(v * 100) / 100)
  .default(0);

/** Meta ativa precisa de valor maior que zero */
const conferirMetas = (d: { metaServicosAtiva: boolean; metaServicosValor: number; metaProdutosAtiva: boolean; metaProdutosValor: number }, ctx: z.RefinementCtx) => {
  if (d.metaServicosAtiva && d.metaServicosValor <= 0) ctx.addIssue({ code: 'custom', path: ['metaServicosValor'], message: 'Informe o valor da meta' });
  if (d.metaProdutosAtiva && d.metaProdutosValor <= 0) ctx.addIssue({ code: 'custom', path: ['metaProdutosValor'], message: 'Informe o valor da meta' });
};

const zBaseUsuario = z.object({
  nome: zObrigatorio(120),
  usuario: zUsuarioLogin,
  email: zEmail,
  perfilAcessoId: zUuid,
  notificacoes: z.boolean().default(true),
  /** % de comissão sobre produtos vendidos e sobre serviços executados (itens da OS) */
  comissaoProdutos: zPercentual,
  comissaoServicos: zPercentual,
  /** Meta mensal: atingido o valor no mês, a comissão daquele tipo passa a ser o % da meta */
  metaServicosAtiva: z.boolean().default(false),
  metaServicosValor: zValorMeta,
  metaServicosComissao: zPercentual,
  metaProdutosAtiva: z.boolean().default(false),
  metaProdutosValor: zValorMeta,
  metaProdutosComissao: zPercentual,
});

export const zNovoUsuario = zBaseUsuario.superRefine(conferirMetas);
export const zAlterarUsuario = zBaseUsuario.extend({ ativo: z.boolean().default(true) }).superRefine(conferirMetas);

/** Colunas de comissão e meta, como gravadas a partir do formulário */
const camposComissao = (d: z.infer<typeof zBaseUsuario>) => ({
  comissaoProdutos: d.comissaoProdutos,
  comissaoServicos: d.comissaoServicos,
  metaServicosAtiva: d.metaServicosAtiva,
  metaServicosValor: d.metaServicosValor,
  metaServicosComissao: d.metaServicosComissao,
  metaProdutosAtiva: d.metaProdutosAtiva,
  metaProdutosValor: d.metaProdutosValor,
  metaProdutosComissao: d.metaProdutosComissao,
});

export async function listarUsuarios(trx: Trx, meuId: string) {
  await garantirPerfisPadrao(trx);
  const lista = await trx
    .selectFrom('usuarios as u')
    .leftJoin('perfisAcesso as p', 'p.id', 'u.perfilAcessoId')
    .select(['u.id', 'u.codigo', 'u.nome', 'u.usuario', 'u.email', 'u.ativo', 'u.notificacoes', 'u.perfilAcessoId', 'p.nome as perfilNome', 'p.administrador', 'u.criadoEm', 'u.comissaoProdutos', 'u.comissaoServicos', 'u.metaServicosAtiva', 'u.metaServicosValor', 'u.metaServicosComissao', 'u.metaProdutosAtiva', 'u.metaProdutosValor', 'u.metaProdutosComissao'])
    .orderBy('u.nome')
    .execute();
  return lista.map((u) => ({ ...u, codigo: Number(u.codigo), administrador: !!u.administrador, perfilNome: u.perfilNome ?? '', voce: u.id === meuId, comissaoProdutos: Number(u.comissaoProdutos),
    comissaoServicos: Number(u.comissaoServicos),
    metaServicosValor: Number(u.metaServicosValor),
    metaServicosComissao: Number(u.metaServicosComissao),
    metaProdutosValor: Number(u.metaProdutosValor),
    metaProdutosComissao: Number(u.metaProdutosComissao),
  }));
}

/** Limite de usuários ativos do plano do contrato vigente (0 = ilimitado) */
async function limiteDoPlano(trx: Trx) {
  const c = await trx
    .selectFrom('contratos as c')
    .innerJoin('planos as p', 'p.id', 'c.planoId')
    .select(['p.limiteUsuarios', 'p.nome'])
    .orderBy('c.dataInicio', 'desc')
    .executeTakeFirst();
  return { limite: c?.limiteUsuarios ?? 0, plano: c?.nome ?? '' };
}

async function conferirLimite(trx: Trx, ignorar?: string) {
  const { limite, plano } = await limiteDoPlano(trx);
  if (!limite) return;
  const ativos = await trx
    .selectFrom('usuarios')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('ativo', '=', true)
    .$if(!!ignorar, (q) => q.where('id', '<>', ignorar!))
    .executeTakeFirst();
  if (Number(ativos?.n ?? 0) >= limite)
    throw conflito(`O plano ${plano} permite até ${limite} usuário(s) ativo(s). Inative um usuário ou fale com a revenda para mudar de plano.`);
}

/** Depois de qualquer alteração, a empresa precisa continuar com ao menos um administrador ativo */
async function conferirAdministradores(trx: Trx) {
  const r = await trx
    .selectFrom('usuarios')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('ativo', '=', true)
    .where('perfil', '=', 'administrador')
    .executeTakeFirst();
  if (!Number(r?.n ?? 0)) throw requisicaoInvalida('A empresa precisa de ao menos um administrador ativo');
}

export async function criarUsuario(trx: Trx, meuId: string, d: z.infer<typeof zNovoUsuario>) {
  const p = await perfil(trx, d.perfilAcessoId);
  await conferirLimite(trx);
  const senhaInicial = gerarSenhaInicial();
  const r = await trx
    .insertInto('usuarios')
    .values({
      nome: d.nome,
      usuario: d.usuario,
      email: d.email,
      perfilAcessoId: p.id,
      perfil: p.administrador ? 'administrador' : 'usuario',
      notificacoes: d.notificacoes,
      ...camposComissao(d),
      senhaHash: await gerarHashSenha(senhaInicial),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const usuario = (await listarUsuarios(trx, meuId)).find((u) => u.id === r.id)!;
  return { usuario, senhaInicial };
}

export async function alterarUsuario(trx: Trx, id: string, meuId: string, d: z.infer<typeof zAlterarUsuario>) {
  const atual = await trx.selectFrom('usuarios').select(['id', 'ativo']).where('id', '=', id).executeTakeFirst();
  if (!atual) throw naoEncontrado('Usuário não encontrado');
  if (id === meuId && !d.ativo) throw requisicaoInvalida('Você não pode inativar o seu próprio usuário');
  const p = await perfil(trx, d.perfilAcessoId);
  if (!atual.ativo && d.ativo) await conferirLimite(trx, id);
  await trx
    .updateTable('usuarios')
    .set({
      nome: d.nome,
      usuario: d.usuario,
      email: d.email,
      perfilAcessoId: p.id,
      perfil: p.administrador ? 'administrador' : 'usuario',
      notificacoes: d.notificacoes,
      ...camposComissao(d),
      ativo: d.ativo,
    })
    .where('id', '=', id)
    .execute();
  await conferirAdministradores(trx);
  return (await listarUsuarios(trx, meuId)).find((u) => u.id === id)!;
}

export async function excluirUsuario(trx: Trx, id: string, meuId: string) {
  if (id === meuId) throw requisicaoInvalida('Você não pode excluir o seu próprio usuário');
  const r = await trx.deleteFrom('usuarios').where('id', '=', id).executeTakeFirst();
  if (!r.numDeletedRows) throw naoEncontrado('Usuário não encontrado');
  await conferirAdministradores(trx);
}

/** Dados para o e-mail de redefinição (o link é gerado pela rota) */
export async function usuarioParaRedefinir(trx: Trx, id: string) {
  const u = await trx.selectFrom('usuarios').select(['id', 'nome', 'email', 'ativo']).where('id', '=', id).executeTakeFirst();
  if (!u) throw naoEncontrado('Usuário não encontrado');
  if (!u.ativo) throw requisicaoInvalida('Ative o usuário antes de enviar o link de redefinição de senha');
  return u;
}

export async function gravarTokenRedefinicao(trx: Trx, id: string, hash: string, validadeMinutos: number) {
  await trx
    .updateTable('usuarios')
    .set({ resetSenhaTokenHash: hash, resetSenhaExpiraEm: sql<Date>`now() + make_interval(mins => ${validadeMinutos})` })
    .where('id', '=', id)
    .execute();
}
