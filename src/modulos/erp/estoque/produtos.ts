import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zObrigatorio, zTexto, zUuid } from '../../../core/http.js';
import { limparHtml } from '../../../core/ia.js';

/*
 * Produtos da empresa. O cadastro grava tudo do produto, menos o saldo e os custos das compras (custo médio e
 * custo da última compra), que mudam por /produtos/saldos (compras, movimentações e vendas, ainda no front).
 * O código do produto é o sequencial da empresa (gerado pelo banco); cada variação tem o seu.
 *
 * Produto com variação: escolhe até 2 variações da empresa e, de cada uma, as opções que tem. Cada combinação
 * (ex.: AZUL × 38) é um produto filho, vendável e com saldo próprio; o front manda a linha de cada combinação
 * (EAN, valor e o saldo inicial das novas) e a API cria, atualiza ou remove os filhos. Os filhos herdam do
 * pai a unidade, a categoria e os dados fiscais. Um produto já cadastrado pode virar a variação (vínculo).
 */

const zUuidNulo = z.preprocess((v) => (v === '' || v === undefined ? null : v), zUuid.nullable());
const zNumeroNulo = z.preprocess((v) => (v === '' || v === undefined ? null : v), z.coerce.number({ error: 'Valor inválido' }).nullable());
const zValor = z.coerce.number({ error: 'Valor inválido' }).min(0, 'Não pode ser negativo').default(0);

const zFoto = z.object({ arquivoId: zUuid, nome: zTexto(200), descricao: zTexto(200) });
const zConversao = z.object({
  id: z.string().min(1).max(64),
  fornecedorId: z.string().max(64).default(''),
  unidadeCompra: zObrigatorio(60),
  fator: z.coerce.number().positive('O fator precisa ser maior que zero'),
});
const zFicha = z.object({ nos: z.array(z.unknown()).max(500), rendimento: z.coerce.number().positive() }).passthrough();

const zFilho = z.object({
  /** Opções da combinação, na ordem das variações do produto */
  combinacao: z.array(zUuid).min(1).max(2),
  ean: zTexto(14),
  valor: zValor,
  /** Saldo inicial (só na variação nova) */
  estoque: z.coerce.number().default(0),
  /** Produto já cadastrado que passa a ser esta variação */
  vinculoId: zUuidNulo.optional(),
});

export const zProduto = z.object({
  nome: zObrigatorio(120),
  formato: z.enum(['simples', 'variacao', 'kit', 'materia-prima', 'uso-consumo']).default('simples'),
  valor: zValor,
  ativo: z.boolean().default(true),
  ean: zTexto(14),
  unidade: zTexto(60),
  categoriaId: zUuidNulo.default(null),
  marcaId: zUuidNulo.default(null),
  centroId: zUuidNulo.default(null),
  grupoTributarioId: zUuidNulo.default(null),
  custoAtual: zNumeroNulo.default(null),
  metodoPreco: z.enum(['markup', 'margem', 'manual']).nullish().transform((v) => v ?? null),
  markup: zNumeroNulo.default(null),
  margemDesejada: zNumeroNulo.default(null),
  despesasVenda: zNumeroNulo.default(null),
  controlaEstoque: z.boolean().default(true),
  fichaTecnica: zFicha.nullish().transform((v) => v ?? null),
  ncm: zTexto(8),
  cest: zTexto(9),
  cclasstrib: zTexto(6),
  fotos: z.array(zFoto).max(3, 'Máximo de 3 fotos').default([]),
  descricao: zTexto(20000).transform((v) => limparHtml(v)),
  conversaoAtiva: z.boolean().default(false),
  conversoes: z.array(zConversao).max(50).default([]),
  /** Saldo inicial (só no cadastro; depois muda pelas movimentações) */
  estoque: z.coerce.number().default(0),
  variacoes: z.array(z.object({ variacaoId: zUuid, opcoes: z.array(zUuid).min(1, 'Escolha ao menos uma opção') })).max(2, 'Máximo de 2 variações').default([]),
  filhos: z.array(zFilho).max(400, 'Máximo de 400 variações').default([]),
});
export type DadosProduto = z.infer<typeof zProduto>;

/** Edição parcial (variação aberta sozinha, conversão de unidade criada na compra) */
export const zProdutoParcial = zProduto.pick({ nome: true, valor: true, ean: true, centroId: true, conversaoAtiva: true, conversoes: true }).partial();

export const zSaldos = z
  .array(
    z.object({
      id: zUuid,
      /** Quanto entra (+) ou sai (-) do saldo */
      estoque: z.coerce.number().default(0),
      custoMedio: z.coerce.number().min(0).optional(),
      custoUltimaCompra: z.coerce.number().min(0).optional(),
    }),
  )
  .max(1000);

/* ---------- Leitura ---------- */

const COLUNAS = [
  'id', 'codigo', 'nome', 'formato', 'valor', 'estoque', 'ativo', 'criadoEm', 'ean', 'unidade', 'categoriaId', 'marcaId', 'centroId',
  'custoMedio', 'custoUltimaCompra', 'custoAtual', 'metodoPreco', 'markup', 'margemDesejada', 'despesasVenda', 'controlaEstoque',
  'fichaTecnica', 'ncm', 'cest', 'cclasstrib', 'grupoTributarioId', 'fotos', 'descricao', 'conversaoAtiva', 'conversoes', 'paiId',
  'opcao1Id', 'opcao2Id',
] as const;

type Linha = Record<(typeof COLUNAS)[number], unknown>;
type VariacaoDoProduto = { variacaoId: string; opcoes: string[] };

const NUMERICOS = ['custoMedio', 'custoUltimaCompra', 'custoAtual', 'markup', 'margemDesejada', 'despesasVenda'] as const;

/** Linha → produto do front: sem os campos vazios (null, '', [] e os padrões) */
function paraProduto(l: Linha, variacoes?: VariacaoDoProduto[]) {
  const p: Record<string, unknown> = {
    id: l.id,
    codigo: Number(l.codigo),
    nome: l.nome,
    formato: l.formato,
    valor: Number(l.valor),
    estoque: Number(l.estoque),
    ativo: l.ativo,
    criadoEm: (l.criadoEm as Date).toISOString().slice(0, 10),
  };
  for (const k of NUMERICOS) if (l[k] !== null) p[k] = Number(l[k]);
  for (const k of ['ean', 'unidade', 'categoriaId', 'marcaId', 'centroId', 'metodoPreco', 'ncm', 'cest', 'cclasstrib', 'grupoTributarioId', 'descricao', 'paiId'] as const)
    if (l[k]) p[k] = l[k];
  if (l.controlaEstoque === false) p.controlaEstoque = false;
  if (l.fichaTecnica) p.fichaTecnica = l.fichaTecnica;
  if ((l.fotos as unknown[]).length) p.fotos = l.fotos;
  if (l.conversaoAtiva) p.conversaoAtiva = true;
  if ((l.conversoes as unknown[]).length) p.conversoes = l.conversoes;
  if (l.paiId) p.combinacao = [l.opcao1Id, l.opcao2Id].filter(Boolean);
  if (variacoes?.length) p.variacoes = variacoes;
  return p;
}

/** Variações escolhidas de cada produto com variação (as opções na ordem do cadastro da variação) */
async function variacoesDosProdutos(trx: Trx, ids?: string[]) {
  if (ids && !ids.length) return new Map<string, VariacaoDoProduto[]>();
  const [vars, opcoes] = await Promise.all([
    trx
      .selectFrom('estoqueProdutoVariacoes')
      .select(['produtoId', 'variacaoId'])
      .$if(!!ids, (q) => q.where('produtoId', 'in', ids!))
      .orderBy('posicao')
      .execute(),
    trx
      .selectFrom('estoqueProdutoOpcoes as po')
      .innerJoin('estoqueVariacaoOpcoes as o', 'o.id', 'po.opcaoId')
      .select(['po.produtoId', 'po.opcaoId', 'o.variacaoId'])
      .$if(!!ids, (q) => q.where('po.produtoId', 'in', ids!))
      .orderBy('o.ordem')
      .execute(),
  ]);
  const mapa = new Map<string, VariacaoDoProduto[]>();
  for (const v of vars) {
    const lista = mapa.get(v.produtoId) ?? [];
    lista.push({ variacaoId: v.variacaoId, opcoes: opcoes.filter((o) => o.produtoId === v.produtoId && o.variacaoId === v.variacaoId).map((o) => o.opcaoId) });
    mapa.set(v.produtoId, lista);
  }
  return mapa;
}

/** Todos os produtos, ou só os dos ids (e os filhos deles, com `familia`) */
export async function listarProdutos(trx: Trx, filtro?: { ids?: string[]; familia?: string[] }) {
  if (filtro && !(filtro.ids ?? filtro.familia)?.length) return [];
  const linhas = await trx
    .selectFrom('estoqueProdutos')
    .select(COLUNAS)
    .$if(!!filtro?.ids, (q) => q.where('id', 'in', filtro!.ids!))
    .$if(!!filtro?.familia, (q) => q.where((eb) => eb.or([eb('id', 'in', filtro!.familia!), eb('paiId', 'in', filtro!.familia!)])))
    .orderBy(sql`lower(nome)`)
    .execute();
  const pais = linhas.filter((l) => l.formato === 'variacao').map((l) => l.id);
  const variacoes = await variacoesDosProdutos(trx, filtro ? pais : undefined);
  return linhas.map((l) => paraProduto(l as Linha, variacoes.get(l.id)));
}

/* ---------- Cadastro ---------- */

const dadosDoProduto = (d: DadosProduto) => ({
  nome: d.nome,
  formato: d.formato,
  valor: d.valor,
  ativo: d.ativo,
  ean: d.ean,
  unidade: d.unidade,
  categoriaId: d.categoriaId,
  marcaId: d.marcaId,
  centroId: d.centroId,
  grupoTributarioId: d.grupoTributarioId,
  custoAtual: d.custoAtual,
  metodoPreco: d.metodoPreco,
  markup: d.markup,
  margemDesejada: d.margemDesejada,
  despesasVenda: d.despesasVenda,
  controlaEstoque: d.controlaEstoque,
  fichaTecnica: d.fichaTecnica ? JSON.stringify(d.fichaTecnica) : null,
  ncm: d.ncm,
  cest: d.cest,
  cclasstrib: d.cclasstrib,
  fotos: JSON.stringify(d.fotos),
  descricao: d.descricao,
  conversaoAtiva: d.conversaoAtiva,
  conversoes: JSON.stringify(d.conversoes),
});

/** Cria ou atualiza o produto (e, com variação, os filhos); devolve o produto e os filhos */
export async function salvarProduto(trx: Trx, id: string | null, d: DadosProduto) {
  const atual = id ? await trx.selectFrom('estoqueProdutos').select(['id', 'paiId']).where('id', '=', id).executeTakeFirst() : undefined;
  if (id && !atual) throw naoEncontrado('Produto não encontrado');
  // A variação (filho) continua sendo variação: não vira outro formato nem tem variações próprias
  const ehFilho = !!atual?.paiId;
  if (ehFilho) d = { ...d, formato: 'simples', variacoes: [], filhos: [] };
  if (d.formato !== 'variacao') d = { ...d, variacoes: [], filhos: [] };

  const filhosAtuais = id ? await trx.selectFrom('estoqueProdutos').select(['id', 'opcao1Id', 'opcao2Id']).where('paiId', '=', id).execute() : [];
  const dados = dadosDoProduto(d);
  const p = id
    ? await trx.updateTable('estoqueProdutos').set(dados).where('id', '=', id).returning(['id', 'centroId']).executeTakeFirstOrThrow()
    : await trx
        .insertInto('estoqueProdutos')
        .values({ ...dados, estoque: d.formato === 'variacao' || d.formato === 'kit' ? 0 : d.estoque })
        .returning(['id', 'centroId'])
        .executeTakeFirstOrThrow();

  if (!ehFilho) await salvarFilhos(trx, p.id, d, filhosAtuais);
  return listarProdutos(trx, { familia: [p.id] });
}

/** Variações escolhidas, filhos de cada combinação e remoção dos filhos que saíram */
async function salvarFilhos(trx: Trx, paiId: string, d: DadosProduto, filhosAtuais: { id: string; opcao1Id: string | null; opcao2Id: string | null }[]) {
  const chave = (ids: (string | null)[]) => ids.filter(Boolean).join('|');

  // Opções escolhidas, conferidas no cadastro de cada variação e na ordem dele
  const variacaoIds = d.variacoes.map((v) => v.variacaoId);
  if (d.formato === 'variacao' && !variacaoIds.length) throw requisicaoInvalida('Escolha ao menos uma variação', { variacoes: 'Escolha ao menos uma variação' });
  if (new Set(variacaoIds).size !== variacaoIds.length) throw requisicaoInvalida('A mesma variação foi escolhida duas vezes', { variacoes: 'Variação repetida' });
  const opcoesCadastro = variacaoIds.length
    ? await trx.selectFrom('estoqueVariacaoOpcoes').select(['id', 'variacaoId', 'nome', 'ordem']).where('variacaoId', 'in', variacaoIds).orderBy('ordem').execute()
    : [];
  const escolhidas = d.variacoes.map((v, i) => {
    const doCadastro = opcoesCadastro.filter((o) => o.variacaoId === v.variacaoId);
    if (!doCadastro.length) throw requisicaoInvalida('Variação não encontrada', { [`variacoes.${i}.variacaoId`]: 'Variação não encontrada' });
    const opcoes = doCadastro.filter((o) => v.opcoes.includes(o.id));
    if (opcoes.length !== new Set(v.opcoes).size) throw requisicaoInvalida('Opção que não é desta variação', { [`variacoes.${i}.opcoes`]: 'Opção inválida' });
    return opcoes;
  });
  const combinacoes = escolhidas.reduce<(typeof opcoesCadastro)[]>((acc, opcoes) => acc.flatMap((c) => opcoes.map((o) => [...c, o])), escolhidas.length ? [[]] : []);
  const filhosPorChave = new Map(d.filhos.map((f) => [chave(f.combinacao), f]));
  const faltando = combinacoes.find((c) => !filhosPorChave.has(chave(c.map((o) => o.id))));
  if (faltando) throw requisicaoInvalida('As variações do produto mudaram. Confira a tabela de variações e salve de novo.');

  // Filhos que saíram da combinação deixam de existir
  const validas = new Set(combinacoes.map((c) => chave(c.map((o) => o.id))));
  const sairam = filhosAtuais.filter((f) => !validas.has(chave([f.opcao1Id, f.opcao2Id]))).map((f) => f.id);
  if (sairam.length) await trx.deleteFrom('estoqueProdutos').where('id', 'in', sairam).execute();

  await trx.deleteFrom('estoqueProdutoOpcoes').where('produtoId', '=', paiId).execute();
  await trx.deleteFrom('estoqueProdutoVariacoes').where('produtoId', '=', paiId).execute();
  for (const [i, opcoes] of escolhidas.entries()) {
    await trx.insertInto('estoqueProdutoVariacoes').values({ produtoId: paiId, posicao: i + 1, variacaoId: variacaoIds[i] }).execute();
    await trx.insertInto('estoqueProdutoOpcoes').values(opcoes.map((o) => ({ produtoId: paiId, opcaoId: o.id }))).execute();
  }
  if (!combinacoes.length) return;

  // O que os filhos herdam do pai
  const herdados = {
    formato: 'simples' as const,
    unidade: d.unidade,
    categoriaId: d.categoriaId,
    marcaId: d.marcaId,
    ncm: d.ncm,
    cest: d.cest,
    cclasstrib: d.cclasstrib,
    grupoTributarioId: d.grupoTributarioId,
  };
  const existentes = new Map(filhosAtuais.filter((f) => !sairam.includes(f.id)).map((f) => [chave([f.opcao1Id, f.opcao2Id]), f.id]));

  for (const c of combinacoes) {
    const k = chave(c.map((o) => o.id));
    const f = filhosPorChave.get(k)!;
    const opcoes = { opcao1Id: c[0].id, opcao2Id: c[1]?.id ?? null };
    const comuns = { ...herdados, ...opcoes, ean: f.ean, valor: f.valor, paiId };
    const existente = existentes.get(k);
    if (existente) {
      await trx.updateTable('estoqueProdutos').set(comuns).where('id', '=', existente).execute();
    } else if (f.vinculoId) {
      const v = await trx.selectFrom('estoqueProdutos').select(['id', 'paiId', 'formato']).where('id', '=', f.vinculoId).executeTakeFirst();
      if (!v || v.id === paiId || v.paiId || v.formato === 'variacao' || v.formato === 'kit')
        throw requisicaoInvalida('O produto vinculado não pode ser uma variação deste produto');
      await trx.updateTable('estoqueProdutos').set(comuns).where('id', '=', v.id).execute();
    } else {
      await trx
        .insertInto('estoqueProdutos')
        .values({ ...comuns, nome: `${d.nome} ${c.map((o) => o.nome).join('-')}`, estoque: f.estoque, centroId: d.centroId, ativo: true })
        .execute();
    }
  }
}

export async function atualizarParcial(trx: Trx, id: string, d: z.infer<typeof zProdutoParcial>) {
  const { conversoes, ...resto } = d;
  const r = await trx
    .updateTable('estoqueProdutos')
    .set({ ...resto, ...(conversoes && { conversoes: JSON.stringify(conversoes) }) })
    .where('id', '=', id)
    .executeTakeFirst();
  if (!r.numUpdatedRows) throw naoEncontrado('Produto não encontrado');
  return (await listarProdutos(trx, { ids: [id] }))[0];
}

/** Saldo (+/-) e custos das compras; devolve os produtos como ficaram */
export async function atualizarSaldos(trx: Trx, itens: z.infer<typeof zSaldos>) {
  for (const it of itens) {
    await trx
      .updateTable('estoqueProdutos')
      .set((eb) => ({
        estoque: sql`round(${eb.ref('estoque')} + ${it.estoque}, 3)`,
        ...(it.custoMedio !== undefined && { custoMedio: it.custoMedio }),
        ...(it.custoUltimaCompra !== undefined && { custoUltimaCompra: it.custoUltimaCompra }),
      }))
      .where('id', '=', it.id)
      .execute();
  }
  return listarProdutos(trx, { ids: [...new Set(itens.map((i) => i.id))] });
}

export async function definirAtivo(trx: Trx, ids: string[], ativo: boolean) {
  await trx.updateTable('estoqueProdutos').set({ ativo }).where('id', 'in', ids).execute();
}

/** Exclui os produtos (e as variações dos produtos com variação); devolve todos os ids removidos */
export async function excluirProdutos(trx: Trx, ids: string[]) {
  const removidos = await trx
    .selectFrom('estoqueProdutos')
    .select('id')
    .where((eb) => eb.or([eb('id', 'in', ids), eb('paiId', 'in', ids)]))
    .execute();
  if (!removidos.length) throw naoEncontrado('Produto não encontrado');
  await trx.deleteFrom('estoqueProdutos').where('id', 'in', ids).execute();
  return removidos.map((r) => r.id);
}
