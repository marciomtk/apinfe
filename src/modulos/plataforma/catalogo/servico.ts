import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import type { Plano, Produto, Recurso } from '../../../db/esquema.js';
import { conflito, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zObrigatorio, zTexto, zUuid } from '../../../core/http.js';

/* =========================== Produtos =========================== */

export const zProduto = z.object({
  codigo: zTexto(12).transform((v) => v.toUpperCase()),
  nome: zObrigatorio(120),
  descricao: zTexto(1000),
  ativo: z.boolean().default(true),
});

const paraProduto = (p: Produto & { planos?: string | number | null; clientes?: string | number | null }) => ({
  id: p.id,
  codigo: p.codigo,
  nome: p.nome,
  descricao: p.descricao,
  ativo: p.ativo,
  planos: Number(p.planos ?? 0),
  clientes: Number(p.clientes ?? 0),
});

export async function listarProdutos(trx: Trx) {
  const lista = await trx
    .selectFrom('produtos as p')
    .selectAll('p')
    .select((eb) => [
      eb.selectFrom('planos').select(eb.fn.countAll<string>().as('n')).whereRef('planos.produtoId', '=', 'p.id').as('planos'),
      // Clientes não cancelados com contrato do produto
      eb
        .selectFrom('tenants as t')
        .select(eb.fn.countAll<string>().as('n'))
        .where('t.situacao', '<>', 'cancelado')
        .where(({ exists, selectFrom }) => exists(selectFrom('contratos as c').select(sql.lit(1).as('x')).whereRef('c.tenantId', '=', 't.id').whereRef('c.produtoId', '=', 'p.id')))
        .as('clientes'),
    ])
    .orderBy('p.nome')
    .execute();
  return lista.map(paraProduto);
}

export async function salvarProduto(trx: Trx, id: string | null, dados: z.infer<typeof zProduto>) {
  const p = id
    ? await trx.updateTable('produtos').set(dados).where('id', '=', id).returningAll().executeTakeFirst()
    : await trx.insertInto('produtos').values(dados).returningAll().executeTakeFirst();
  if (!p) throw naoEncontrado('Produto não encontrado');
  return paraProduto(p);
}

export async function excluirProduto(trx: Trx, id: string) {
  const plano = await trx.selectFrom('planos').select('id').where('produtoId', '=', id).executeTakeFirst();
  if (plano) throw conflito('Há planos vinculados a este produto. Inative o produto em vez de excluir.');
  const contrato = await trx.selectFrom('contratos').select('id').where('produtoId', '=', id).executeTakeFirst();
  if (contrato) throw conflito('Há clientes com este produto. Inative o produto em vez de excluir.');
  const r = await trx.deleteFrom('produtos').where('id', '=', id).executeTakeFirst();
  if (!r.numDeletedRows) throw naoEncontrado('Produto não encontrado');
}

/* =========================== Planos =========================== */

export const zPlano = z.object({
  produtoId: zUuid,
  nome: zObrigatorio(120),
  descricao: zTexto(2000),
  valor: z.coerce.number({ error: 'Valor inválido' }).positive('Informe um valor maior que zero').max(9_999_999),
  periodicidade: z.enum(['mensal', 'trimestral', 'semestral', 'anual'], { error: 'Periodicidade inválida' }),
  limiteUsuarios: z.coerce.number().int().min(0).default(0),
  destaque: z.boolean().default(false),
  ordem: z.coerce.number().int().min(0).max(9999).default(0),
  ativo: z.boolean().default(true),
  /** Recursos incluídos (do mesmo produto) */
  recursos: z.array(zUuid).max(500).default([]),
});

const paraPlano = (p: Plano & { clientes?: string | number | null }, recursos: string[]) => ({
  id: p.id,
  produtoId: p.produtoId,
  nome: p.nome,
  descricao: p.descricao,
  valor: Number(p.valor),
  periodicidade: p.periodicidade,
  limiteUsuarios: p.limiteUsuarios,
  destaque: p.destaque,
  ordem: p.ordem,
  ativo: p.ativo,
  recursos,
  clientes: Number(p.clientes ?? 0),
});

/** Recursos incluídos por plano: { planoId: [recursoId, …] } (na ordem dos recursos) */
export async function recursosPorPlano(trx: Trx, planoIds: string[]) {
  const mapa = new Map<string, string[]>(planoIds.map((id) => [id, []]));
  if (!planoIds.length) return mapa;
  const linhas = await trx
    .selectFrom('planosRecursos as pr')
    .innerJoin('recursos as r', 'r.id', 'pr.recursoId')
    .select(['pr.planoId', 'pr.recursoId'])
    .where('pr.planoId', 'in', planoIds)
    .orderBy('r.ordem')
    .orderBy('r.nome')
    .execute();
  for (const l of linhas) mapa.get(l.planoId)?.push(l.recursoId);
  return mapa;
}

export async function listarPlanos(trx: Trx) {
  const lista = await trx
    .selectFrom('planos as p')
    .selectAll('p')
    .select((eb) =>
      eb
        .selectFrom('tenants as t')
        .select(eb.fn.countAll<string>().as('n'))
        .where('t.situacao', '<>', 'cancelado')
        .where(({ exists, selectFrom }) => exists(selectFrom('contratos as c').select(sql.lit(1).as('x')).whereRef('c.tenantId', '=', 't.id').whereRef('c.planoId', '=', 'p.id')))
        .as('clientes'),
    )
    .orderBy('p.ordem')
    .orderBy('p.nome')
    .execute();
  const recursos = await recursosPorPlano(trx, lista.map((p) => p.id));
  return lista.map((p) => paraPlano(p, recursos.get(p.id) ?? []));
}

export async function salvarPlano(trx: Trx, id: string | null, { recursos, ...dados }: z.infer<typeof zPlano>) {
  const produto = await trx.selectFrom('produtos').select('id').where('id', '=', dados.produtoId).executeTakeFirst();
  if (!produto) throw naoEncontrado('Produto não encontrado');
  const unicos = [...new Set(recursos)];
  if (unicos.length) {
    const validos = await trx.selectFrom('recursos').select('id').where('id', 'in', unicos).where('produtoId', '=', dados.produtoId).execute();
    if (validos.length !== unicos.length) throw requisicaoInvalida('Há recursos que não são do produto do plano', { recursos: 'Marque só recursos do produto do plano' });
  }
  const p = id
    ? await trx.updateTable('planos').set(dados).where('id', '=', id).returningAll().executeTakeFirst()
    : await trx.insertInto('planos').values(dados).returningAll().executeTakeFirst();
  if (!p) throw naoEncontrado('Plano não encontrado');
  await trx.deleteFrom('planosRecursos').where('planoId', '=', p.id).execute();
  if (unicos.length) await trx.insertInto('planosRecursos').values(unicos.map((recursoId) => ({ planoId: p.id, recursoId }))).execute();
  return paraPlano(p, (await recursosPorPlano(trx, [p.id])).get(p.id) ?? []);
}

export async function excluirPlano(trx: Trx, id: string) {
  const contrato = await trx.selectFrom('contratos').select('id').where('planoId', '=', id).executeTakeFirst();
  if (contrato) throw conflito('Há clientes com este plano. Inative o plano em vez de excluir.');
  const r = await trx.deleteFrom('planos').where('id', '=', id).executeTakeFirst();
  if (!r.numDeletedRows) throw naoEncontrado('Plano não encontrado');
}

/* =========================== Recursos =========================== */

export const zRecurso = z.object({
  produtoId: zUuid,
  nome: zObrigatorio(120),
  descricao: zTexto(500),
  ordem: z.coerce.number().int().min(0).max(9999).default(0),
  ativo: z.boolean().default(true),
});

const paraRecurso = (r: Recurso & { planos?: string | number | null }) => ({
  id: r.id,
  produtoId: r.produtoId,
  nome: r.nome,
  descricao: r.descricao,
  ordem: r.ordem,
  ativo: r.ativo,
  planos: Number(r.planos ?? 0),
});

export async function listarRecursos(trx: Trx) {
  const lista = await trx
    .selectFrom('recursos as r')
    .selectAll('r')
    .select((eb) => eb.selectFrom('planosRecursos as pr').select(eb.fn.countAll<string>().as('n')).whereRef('pr.recursoId', '=', 'r.id').as('planos'))
    .orderBy('r.ordem')
    .orderBy('r.nome')
    .execute();
  return lista.map(paraRecurso);
}

export async function salvarRecurso(trx: Trx, id: string | null, dados: z.infer<typeof zRecurso>) {
  const produto = await trx.selectFrom('produtos').select('id').where('id', '=', dados.produtoId).executeTakeFirst();
  if (!produto) throw naoEncontrado('Produto não encontrado');
  if (id) {
    // Trocar o produto tira o recurso dos planos do produto antigo
    const atual = await trx.selectFrom('recursos').select('produtoId').where('id', '=', id).executeTakeFirst();
    if (atual && atual.produtoId !== dados.produtoId) await trx.deleteFrom('planosRecursos').where('recursoId', '=', id).execute();
  }
  const r = id
    ? await trx.updateTable('recursos').set(dados).where('id', '=', id).returningAll().executeTakeFirst()
    : await trx.insertInto('recursos').values(dados).returningAll().executeTakeFirst();
  if (!r) throw naoEncontrado('Recurso não encontrado');
  const planos = await trx.selectFrom('planosRecursos').select((eb) => eb.fn.countAll<string>().as('n')).where('recursoId', '=', r.id).executeTakeFirst();
  return paraRecurso({ ...r, planos: planos?.n });
}

/** Excluir tira o recurso de todos os planos */
export async function excluirRecurso(trx: Trx, id: string) {
  const r = await trx.deleteFrom('recursos').where('id', '=', id).executeTakeFirst();
  if (!r.numDeletedRows) throw naoEncontrado('Recurso não encontrado');
}
