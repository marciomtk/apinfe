import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { conflito, naoEncontrado } from '../../../core/erros.js';
import { zObrigatorio, zPaginacao } from '../../../core/http.js';

/*
 * Cadastros simples do estoque: categorias de produto, marcas e unidades de medida. Em uso por algum produto,
 * o registro não pode ser excluído (só inativado). A unidade fica no produto como o rótulo "Descrição (SIGLA)":
 * ao editar a unidade, os produtos (e as conversões de compra deles) passam a usar o rótulo novo.
 */

export const zCategoria = z.object({ nome: zObrigatorio(60), ativo: z.boolean().default(true) });
export const zMarca = zCategoria;
export const zUnidade = z.object({
  sigla: zObrigatorio(6).transform((v) => v.toUpperCase()),
  descricao: zObrigatorio(40),
  ativo: z.boolean().default(true),
});

export const rotuloUnidade = (u: { sigla: string; descricao: string }) => `${u.descricao} (${u.sigla})`;

const usos = (n: number, oQue: string) =>
  `Não é possível excluir: ${n === 1 ? 'há 1 produto vinculado' : `há ${n} produtos vinculados`} a ${oQue}. Inative se não quiser mais usar.`;

/* ---------- Categorias e marcas (mesmo formato) ---------- */

type TabelaNome = 'estoqueCategorias' | 'estoqueMarcas';
const NOMES: Record<TabelaNome, { campo: 'categoriaId' | 'marcaId'; unico: string; registro: string }> = {
  estoqueCategorias: { campo: 'categoriaId', unico: 'Já existe uma categoria com este nome', registro: 'esta categoria' },
  estoqueMarcas: { campo: 'marcaId', unico: 'Já existe uma marca com este nome', registro: 'esta marca' },
};

export function listarNomes(trx: Trx, tabela: TabelaNome) {
  return trx.selectFrom(tabela).select(['id', 'nome', 'ativo']).orderBy(sql`lower(nome)`).execute();
}

/** Filtro da lista paginada (tela de marcas/categorias) */
export const zFiltroNomes = zPaginacao.extend({
  busca: z.string().trim().max(100).optional(),
  aba: z.enum(['ativo', 'inativo', 'todos']).default('ativo'),
  ordem: z.enum(['nome', 'situacao']).default('nome'),
  direcao: z.enum(['asc', 'desc']).default('asc'),
});

const escapar = (s: string) => `%${s.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

/** Uma página da lista, com as contagens das abas e quantos produtos usam cada registro (a exclusão já avisa) */
export async function paginarNomes(trx: Trx, tabela: TabelaNome, f: z.infer<typeof zFiltroNomes>) {
  const { campo } = NOMES[tabela];
  const base = f.busca ? trx.selectFrom(tabela).where('nome', 'ilike', escapar(f.busca)) : trx.selectFrom(tabela);
  const c = await base
    .select((eb) => [eb.fn.countAll<string>().as('todos'), sql<string>`count(*) filter (where ativo)`.as('ativo'), sql<string>`count(*) filter (where not ativo)`.as('inativo')])
    .select(sql<boolean>`exists (select 1 from ${sql.table(tabela === 'estoqueMarcas' ? 'estoque_marcas' : 'estoque_categorias')})`.as('existe'))
    .executeTakeFirstOrThrow();
  const contagens = { todos: Number(c.todos), ativo: Number(c.ativo), inativo: Number(c.inativo) };
  const consulta = f.aba === 'todos' ? base : base.where('ativo', '=', f.aba === 'ativo');
  const coluna = f.ordem === 'situacao' ? sql`not ativo` : sql`lower(nome)`;
  const itens = await consulta
    .select(['id', 'nome', 'ativo'])
    .select((eb) =>
      eb
        .selectFrom('estoqueProdutos as p')
        .select((e2) => e2.fn.countAll<string>().as('n'))
        .whereRef(`p.${campo}`, '=', `${tabela}.id`)
        .as('produtos'),
    )
    .orderBy(f.direcao === 'asc' ? sql`${coluna} asc` : sql`${coluna} desc`)
    .orderBy(sql`lower(nome)`)
    .limit(f.limite)
    .offset((f.pagina - 1) * f.limite)
    .execute();
  return { itens: itens.map((i) => ({ ...i, produtos: Number(i.produtos ?? 0) })), total: contagens[f.aba], pagina: f.pagina, limite: f.limite, contagens, existe: c.existe };
}

export async function salvarNome(trx: Trx, tabela: TabelaNome, id: string | null, d: z.infer<typeof zCategoria>) {
  const repetido = await trx
    .selectFrom(tabela)
    .select('id')
    .where(sql`lower(nome)`, '=', d.nome.toLowerCase())
    .$if(!!id, (q) => q.where('id', '<>', id!))
    .executeTakeFirst();
  if (repetido) throw conflito(NOMES[tabela].unico, { nome: NOMES[tabela].unico });
  const r = id
    ? await trx.updateTable(tabela).set(d).where('id', '=', id).returning(['id', 'nome', 'ativo']).executeTakeFirst()
    : await trx.insertInto(tabela).values(d).returning(['id', 'nome', 'ativo']).executeTakeFirstOrThrow();
  if (!r) throw naoEncontrado();
  return r;
}

export async function excluirNome(trx: Trx, tabela: TabelaNome, id: string) {
  const { campo, registro } = NOMES[tabela];
  const { n } = await trx.selectFrom('estoqueProdutos').select((eb) => eb.fn.countAll<string>().as('n')).where(campo, '=', id).executeTakeFirstOrThrow();
  if (Number(n)) throw conflito(usos(Number(n), registro));
  const r = await trx.deleteFrom(tabela).where('id', '=', id).executeTakeFirst();
  if (!r.numDeletedRows) throw naoEncontrado();
}

/* ---------- Unidades de medida ---------- */

export function listarUnidades(trx: Trx) {
  return trx.selectFrom('estoqueUnidades').select(['id', 'sigla', 'descricao', 'ativo']).orderBy(sql`lower(descricao)`).execute();
}

export const zFiltroUnidades = zPaginacao.extend({
  busca: z.string().trim().max(100).optional(),
  aba: z.enum(['ativo', 'inativo', 'todos']).default('ativo'),
  ordem: z.enum(['sigla', 'descricao', 'situacao']).default('sigla'),
  direcao: z.enum(['asc', 'desc']).default('asc'),
});

/** Uma página das unidades, com as contagens das abas e quantos produtos usam cada uma (na venda ou na compra) */
export async function paginarUnidades(trx: Trx, f: z.infer<typeof zFiltroUnidades>) {
  const base = f.busca ? trx.selectFrom('estoqueUnidades').where((eb) => eb.or([eb('sigla', 'ilike', escapar(f.busca!)), eb('descricao', 'ilike', escapar(f.busca!))])) : trx.selectFrom('estoqueUnidades');
  const c = await base
    .select((eb) => [eb.fn.countAll<string>().as('todos'), sql<string>`count(*) filter (where ativo)`.as('ativo'), sql<string>`count(*) filter (where not ativo)`.as('inativo')])
    .select(sql<boolean>`exists (select 1 from estoque_unidades)`.as('existe'))
    .executeTakeFirstOrThrow();
  const contagens = { todos: Number(c.todos), ativo: Number(c.ativo), inativo: Number(c.inativo) };
  const consulta = f.aba === 'todos' ? base : base.where('ativo', '=', f.aba === 'ativo');
  const coluna = { sigla: sql`lower(sigla)`, descricao: sql`lower(descricao)`, situacao: sql`not ativo` }[f.ordem];
  const itens = await consulta
    .select(['id', 'sigla', 'descricao', 'ativo'])
    .select(
      sql<string>`(select count(*) from estoque_produtos p
        where p.unidade = estoque_unidades.descricao || ' (' || estoque_unidades.sigla || ')'
           or p.conversoes @> jsonb_build_array(jsonb_build_object('unidadeCompra', estoque_unidades.descricao || ' (' || estoque_unidades.sigla || ')')))`.as('produtos'),
    )
    .orderBy(f.direcao === 'asc' ? sql`${coluna} asc` : sql`${coluna} desc`)
    .orderBy(sql`lower(sigla)`)
    .limit(f.limite)
    .offset((f.pagina - 1) * f.limite)
    .execute();
  return { itens: itens.map((i) => ({ ...i, produtos: Number(i.produtos ?? 0) })), total: contagens[f.aba], pagina: f.pagina, limite: f.limite, contagens, existe: c.existe };
}

/** Produtos que usam o rótulo na venda ou numa conversão de compra */
async function produtosComUnidade(trx: Trx, rotulo: string) {
  const { n } = await trx
    .selectFrom('estoqueProdutos')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where((eb) => eb.or([eb('unidade', '=', rotulo), eb(sql`conversoes`, '@>', sql`jsonb_build_array(jsonb_build_object('unidadeCompra', ${rotulo}::text))`)]))
    .executeTakeFirstOrThrow();
  return Number(n);
}

export async function salvarUnidade(trx: Trx, id: string | null, d: z.infer<typeof zUnidade>) {
  const repetida = await trx
    .selectFrom('estoqueUnidades')
    .select('id')
    .where(sql`lower(sigla)`, '=', d.sigla.toLowerCase())
    .$if(!!id, (q) => q.where('id', '<>', id!))
    .executeTakeFirst();
  if (repetida) throw conflito('Já existe uma unidade com esta sigla', { sigla: 'Já existe uma unidade com esta sigla' });
  const antes = id ? await trx.selectFrom('estoqueUnidades').select(['sigla', 'descricao']).where('id', '=', id).executeTakeFirst() : undefined;
  if (id && !antes) throw naoEncontrado();
  const r = id
    ? await trx.updateTable('estoqueUnidades').set(d).where('id', '=', id).returning(['id', 'sigla', 'descricao', 'ativo']).executeTakeFirstOrThrow()
    : await trx.insertInto('estoqueUnidades').values(d).returning(['id', 'sigla', 'descricao', 'ativo']).executeTakeFirstOrThrow();
  // Renomeada: os produtos passam a usar o rótulo novo (na venda e nas conversões de compra)
  const [antigo, novo] = antes ? [rotuloUnidade(antes), rotuloUnidade(r)] : ['', ''];
  if (antigo !== novo) {
    await trx.updateTable('estoqueProdutos').set({ unidade: novo }).where('unidade', '=', antigo).execute();
    await sql`
      update estoque_produtos
      set conversoes = (
        select jsonb_agg(case when e->>'unidadeCompra' = ${antigo} then jsonb_set(e, '{unidadeCompra}', to_jsonb(${novo}::text)) else e end)
        from jsonb_array_elements(conversoes) e
      )
      where conversoes @> jsonb_build_array(jsonb_build_object('unidadeCompra', ${antigo}::text))`.execute(trx);
  }
  return r;
}

export async function excluirUnidade(trx: Trx, id: string) {
  const u = await trx.selectFrom('estoqueUnidades').select(['sigla', 'descricao']).where('id', '=', id).executeTakeFirst();
  if (!u) throw naoEncontrado();
  const n = await produtosComUnidade(trx, rotuloUnidade(u));
  if (n) throw conflito(usos(n, 'esta unidade de medida'));
  await trx.deleteFrom('estoqueUnidades').where('id', '=', id).execute();
}

/* ---------- Conversões de unidade (da empresa; o produto guarda só as que já usou) ---------- */

export const zConversaoEmpresa = z.object({
  unidadeCompra: zObrigatorio(60),
  fator: z.coerce.number().positive('O fator precisa ser maior que zero').max(99_999_999),
  unidadeVenda: zObrigatorio(60),
});

const paraConversao = (r: { id: string; unidadeCompra: string; fator: string; unidadeVenda: string }) => ({ ...r, fator: Number(r.fator) });

export async function listarConversoes(trx: Trx) {
  const l = await trx.selectFrom('estoqueConversoes').select(['id', 'unidadeCompra', 'fator', 'unidadeVenda']).orderBy(sql`lower(unidade_compra)`).orderBy('fator').execute();
  return l.map(paraConversao);
}

/** Cadastra; se já existe a mesma (unidades e fator), devolve a existente */
export async function criarConversao(trx: Trx, d: z.infer<typeof zConversaoEmpresa>) {
  const existente = await trx
    .selectFrom('estoqueConversoes')
    .select(['id', 'unidadeCompra', 'fator', 'unidadeVenda'])
    .where(sql`lower(unidade_compra)`, '=', d.unidadeCompra.toLowerCase())
    .where(sql`lower(unidade_venda)`, '=', d.unidadeVenda.toLowerCase())
    .where('fator', '=', String(d.fator))
    .executeTakeFirst();
  if (existente) return paraConversao(existente);
  return paraConversao(await trx.insertInto('estoqueConversoes').values(d).returning(['id', 'unidadeCompra', 'fator', 'unidadeVenda']).executeTakeFirstOrThrow());
}
