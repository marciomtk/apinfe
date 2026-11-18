import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { conflito, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zObrigatorio, zPaginacao, zTexto, zUuid } from '../../../core/http.js';

/*
 * Variações da empresa (Tamanho, Cor, Tamanho pizza…), cada uma com as opções em ordem (a ordem é a das
 * telas: P, M, G, e não a alfabética). O produto com variação escolhe até 2 variações e, delas, as opções
 * que tem. Tipo pizza (rateiaSabores): cada opção diz quantos sabores cabem e o prefixo diz quais produtos
 * são os sabores. Variação ou opção em uso por algum produto não pode ser excluída.
 */

export const zVariacao = z
  .object({
    descricao: zObrigatorio(60),
    rateiaSabores: z.boolean().default(false),
    prefixo: zTexto(40),
    opcoes: z
      .array(
        z.object({
          id: zUuid.optional(),
          nome: zObrigatorio(40),
          qtdSabores: z.coerce.number({ error: 'Valor inválido' }).int('Informe um número inteiro').min(1, 'Mínimo de 1 sabor').max(8, 'Máximo de 8 sabores').default(1),
        }),
      )
      .min(1, 'Informe ao menos uma opção'),
  })
  .superRefine((d, ctx) => {
    if (d.rateiaSabores && !d.prefixo) ctx.addIssue({ code: 'custom', path: ['prefixo'], message: 'Campo obrigatório' });
    const vistos = new Set<string>();
    d.opcoes.forEach((o, i) => {
      const k = o.nome.toLowerCase();
      if (vistos.has(k)) ctx.addIssue({ code: 'custom', path: ['opcoes', i, 'nome'], message: 'Opção repetida' });
      vistos.add(k);
    });
  });
export type DadosVariacao = z.infer<typeof zVariacao>;

export async function listarVariacoes(trx: Trx) {
  const [variacoes, opcoes] = await Promise.all([
    trx.selectFrom('estoqueVariacoes').select(['id', 'descricao', 'rateiaSabores', 'prefixo']).orderBy(sql`lower(descricao)`).execute(),
    trx.selectFrom('estoqueVariacaoOpcoes').select(['id', 'variacaoId', 'nome', 'ordem', 'qtdSabores']).orderBy('ordem').execute(),
  ]);
  return variacoes.map((v) => ({
    ...v,
    opcoes: opcoes.filter((o) => o.variacaoId === v.id).map(({ id, nome, qtdSabores }) => ({ id, nome, qtdSabores })),
  }));
}

/** Filtro da lista paginada (tela de variações) */
export const zFiltroVariacoes = zPaginacao.extend({
  busca: z.string().trim().max(100).optional(),
  ordem: z.enum(['descricao', 'produtos']).default('descricao'),
  direcao: z.enum(['asc', 'desc']).default('asc'),
});

const escapar = (s: string) => `%${s.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

/** Uma página das variações (busca pela descrição ou por uma opção), com as opções e quantos produtos usam cada uma */
export async function paginarVariacoes(trx: Trx, f: z.infer<typeof zFiltroVariacoes>) {
  const produtos = sql<string>`(select count(distinct pv.produto_id) from estoque_produto_variacoes pv where pv.variacao_id = estoque_variacoes.id)`;
  let base = trx.selectFrom('estoqueVariacoes');
  if (f.busca) {
    const termo = escapar(f.busca);
    base = base.where((eb) =>
      eb.or([eb('descricao', 'ilike', termo), eb.exists(eb.selectFrom('estoqueVariacaoOpcoes as o').select('o.id').whereRef('o.variacaoId', '=', 'estoqueVariacoes.id').where('o.nome', 'ilike', termo))]),
    );
  }
  const { total } = await base.select((eb) => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
  const { existe } = await trx.selectNoFrom(sql<boolean>`exists (select 1 from estoque_variacoes)`.as('existe')).executeTakeFirstOrThrow();
  const coluna = f.ordem === 'produtos' ? produtos : sql`lower(descricao)`;
  const variacoes = await base
    .select(['id', 'descricao', 'rateiaSabores', 'prefixo'])
    .select(produtos.as('produtos'))
    .orderBy(f.direcao === 'asc' ? sql`${coluna} asc` : sql`${coluna} desc`)
    .orderBy(sql`lower(descricao)`)
    .limit(f.limite)
    .offset((f.pagina - 1) * f.limite)
    .execute();
  const opcoes = variacoes.length
    ? await trx.selectFrom('estoqueVariacaoOpcoes').select(['id', 'variacaoId', 'nome', 'qtdSabores']).where('variacaoId', 'in', variacoes.map((v) => v.id)).orderBy('ordem').execute()
    : [];
  return {
    itens: variacoes.map((v) => ({
      ...v,
      produtos: Number(v.produtos ?? 0),
      opcoes: opcoes.filter((o) => o.variacaoId === v.id).map(({ id, nome, qtdSabores }) => ({ id, nome, qtdSabores })),
    })),
    total: Number(total),
    pagina: f.pagina,
    limite: f.limite,
    existe,
  };
}

async function obter(trx: Trx, id: string) {
  const v = (await listarVariacoes(trx)).find((x) => x.id === id);
  if (!v) throw naoEncontrado('Variação não encontrada');
  return v;
}

/** Produtos que usam a opção (escolhida no produto ou numa linha da grade) */
async function usosDaOpcao(trx: Trx, opcaoId: string) {
  const { n } = await trx
    .selectFrom('estoqueProdutos')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where((eb) =>
      eb.or([
        eb('id', 'in', eb.selectFrom('estoqueProdutoOpcoes').select('produtoId').where('opcaoId', '=', opcaoId)),
        eb('id', 'in', eb.selectFrom('estoqueProdutoGrade').select('produtoId').where((g) => g.or([g('opcao1Id', '=', opcaoId), g('opcao2Id', '=', opcaoId)]))),
      ]),
    )
    .executeTakeFirstOrThrow();
  return Number(n);
}

const produtos = (n: number) => (n === 1 ? '1 produto' : `${n} produtos`);

export async function salvarVariacao(trx: Trx, id: string | null, d: DadosVariacao) {
  const repetida = await trx
    .selectFrom('estoqueVariacoes')
    .select('id')
    .where(sql`lower(descricao)`, '=', d.descricao.toLowerCase())
    .$if(!!id, (q) => q.where('id', '<>', id!))
    .executeTakeFirst();
  if (repetida) throw conflito('Já existe uma variação com esta descrição', { descricao: 'Já existe uma variação com esta descrição' });

  const dados = { descricao: d.descricao, rateiaSabores: d.rateiaSabores, prefixo: d.rateiaSabores ? d.prefixo : '' };
  const v = id
    ? await trx.updateTable('estoqueVariacoes').set(dados).where('id', '=', id).returning('id').executeTakeFirst()
    : await trx.insertInto('estoqueVariacoes').values(dados).returning('id').executeTakeFirstOrThrow();
  if (!v) throw naoEncontrado('Variação não encontrada');

  // Opções que saíram da lista: só se nenhum produto usa
  const atuais = await trx.selectFrom('estoqueVariacaoOpcoes').select(['id', 'nome']).where('variacaoId', '=', v.id).execute();
  const ficam = new Set(d.opcoes.map((o) => o.id).filter(Boolean));
  for (const o of atuais.filter((a) => !ficam.has(a.id))) {
    const n = await usosDaOpcao(trx, o.id);
    if (n) throw conflito(`A opção "${o.nome}" está em uso em ${produtos(n)} e não pode ser excluída.`);
    await trx.deleteFrom('estoqueVariacaoOpcoes').where('id', '=', o.id).execute();
  }
  // Nomes trocando de lugar (ex.: "M" e "G" renomeadas entre si) passam por um nome provisório para não bater no índice único
  const existentes = d.opcoes.filter((o) => o.id && atuais.some((a) => a.id === o.id));
  for (const o of existentes) await trx.updateTable('estoqueVariacaoOpcoes').set({ nome: `~${o.id}` }).where('id', '=', o.id!).execute();
  for (const [ordem, o] of d.opcoes.entries()) {
    const qtdSabores = d.rateiaSabores ? o.qtdSabores : 1;
    if (o.id && atuais.some((a) => a.id === o.id)) await trx.updateTable('estoqueVariacaoOpcoes').set({ nome: o.nome, ordem, qtdSabores }).where('id', '=', o.id).execute();
    else if (o.id) throw requisicaoInvalida('Opção de outra variação', { [`opcoes.${ordem}.nome`]: 'Opção inválida' });
    else await trx.insertInto('estoqueVariacaoOpcoes').values({ variacaoId: v.id, nome: o.nome, ordem, qtdSabores }).execute();
  }
  return obter(trx, v.id);
}

export async function excluirVariacao(trx: Trx, id: string) {
  const { n } = await trx.selectFrom('estoqueProdutoVariacoes').select((eb) => eb.fn.countAll<string>().as('n')).where('variacaoId', '=', id).executeTakeFirstOrThrow();
  if (Number(n)) throw conflito(`Esta variação está em uso em ${produtos(Number(n))} e não pode ser excluída.`);
  await trx.deleteFrom('estoqueVariacaoOpcoes').where('variacaoId', '=', id).execute();
  const r = await trx.deleteFrom('estoqueVariacoes').where('id', '=', id).executeTakeFirst();
  if (!r.numDeletedRows) throw naoEncontrado('Variação não encontrada');
}
