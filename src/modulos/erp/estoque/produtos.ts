import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { conflito, ErroApi, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zObrigatorio, zPaginacao, zTexto, zUuid } from '../../../core/http.js';
import { limparHtml } from '../../../core/ia.js';
import { temExtrato } from './extrato.js';

/*
 * Produtos da empresa. O cadastro grava tudo do produto, menos o saldo e os custos das compras (custo médio e
 * custo da última compra), que mudam só pelo que movimenta o estoque, no servidor e com o extrato (0097): compra, OS,
 * venda do PDV e movimentação manual. (/produtos/saldos, do tempo em que o navegador lançava o estoque da compra e da
 * OS, só vale enquanto o banco não tem a 0097.)
 * O código do produto é o sequencial da empresa (gerado pelo banco).
 *
 * Produto com variação: escolhe até 2 variações da empresa e, de cada uma, as opções que tem. Cada combinação
 * (ex.: CAMISA × P) é uma linha da grade do produto, com EAN, preço, custos e saldo próprios. O produto com
 * variação não tem saldo: o estoque vive na grade (o total é a soma) e entra/sai direto na linha da grade.
 * O cadastro não dá saldo inicial (o produto e a linha nova nascem com 0): todo estoque entra por uma movimentação.
 * O front manda a linha de cada combinação (EAN, custo próprio, preço e situação): a
 * precificação do produto é o padrão da grade e a linha pode ter custo próprio ou preço digitado. e a API cria,
 * atualiza ou remove as linhas; a grade não usa a sequência de códigos dos produtos.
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
/** Vínculo com o fornecedor: no fornecedor (CNPJ/CPF), o produto vem com este código e usa esta conversão/variação */
const zVinculoFornecedor = z.object({
  documento: z.string().regex(/^\d{11,14}$/, 'Documento inválido'),
  fornecedorId: z.string().max(64).default(''),
  codigo: zObrigatorio(60),
  conversaoId: z.string().max(64).default(''),
  combinacao: z.array(zUuid).max(2).default([]),
});
const zFicha = z.object({ nos: z.array(z.unknown()).max(500), rendimento: z.coerce.number().positive() }).passthrough();

const zItemGrade = z.object({
  /** Opções da combinação, na ordem das variações do produto */
  combinacao: z.array(zUuid).min(1).max(2),
  ean: zTexto(14),
  /** Custo próprio da linha (null = segue o custo atual do produto) */
  custoAtual: zNumeroNulo.default(null),
  /** Preço de venda da linha (calculado pela precificação do produto ou digitado) */
  valor: zValor,
  /** true: o preço foi digitado na linha e não acompanha a precificação do produto */
  valorManual: z.boolean().default(false),
  ativo: z.boolean().default(true),
  /** Ficha técnica da variação (cada tamanho/sabor com os seus insumos) */
  fichaTecnica: zFicha.nullish().transform((v) => v ?? null),
});

/** Item da composição do kit: produto simples ou uma variação (linha da grade) de produto com variação */
const zItemKit = z.object({
  produtoId: zUuid,
  gradeId: zUuidNulo.default(null),
  quantidade: z.coerce.number({ error: 'Quantidade inválida' }).positive('A quantidade precisa ser maior que zero'),
  valorUnitario: zValor,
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
  /** Estoque mínimo e máximo (null = não informado; só no produto com saldo próprio) */
  estoqueMinimo: zNumeroNulo.default(null).refine((v) => v === null || v >= 0, 'Não pode ser negativo'),
  estoqueMaximo: zNumeroNulo.default(null).refine((v) => v === null || v >= 0, 'Não pode ser negativo'),
  controlaEstoque: z.boolean().default(true),
  fichaTecnica: zFicha.nullish().transform((v) => v ?? null),
  ncm: zTexto(8),
  cest: zTexto(9),
  cclasstrib: zTexto(6),
  fotos: z.array(zFoto).max(3, 'Máximo de 3 fotos').default([]),
  descricao: zTexto(20000).transform((v) => limparHtml(v)),
  conversaoAtiva: z.boolean().default(false),
  conversoes: z.array(zConversao).max(50).default([]),
  /** Sem informar: mantém os vínculos que o produto já tem (o cadastro não mexe neles; a compra salva é que grava) */
  fornecedores: z.array(zVinculoFornecedor).max(300).optional(),
  variacoes: z.array(z.object({ variacaoId: zUuid, opcoes: z.array(zUuid).min(1, 'Escolha ao menos uma opção') })).max(2, 'Máximo de 2 variações').default([]),
  grade: z.array(zItemGrade).max(400, 'Máximo de 400 variações').default([]),
  kit: z.array(zItemKit).max(100, 'Máximo de 100 itens no kit').default([]),
  /** Balança (só produto simples): código (PLU, único na empresa), peso/peça, validade em dias e tara em kg */
  codigoBalanca: z.number({ error: 'Código inválido' }).int('Só números inteiros').min(1, 'O código começa em 1').max(999999, 'Até 6 dígitos').nullish().transform((v) => v ?? null),
  balancaTipo: z.enum(['peso', 'peca']).nullish().transform((v) => v ?? null),
  balancaValidadeDias: z.number({ error: 'Validade inválida' }).int('Só dias inteiros').min(0, 'Não pode ser negativa').max(999, 'Até 999 dias').nullish().transform((v) => v ?? null),
  balancaTara: z.number({ error: 'Tara inválida' }).min(0, 'Não pode ser negativa').max(99999.999, 'Tara muito alta').nullish().transform((v) => (v === null || v === undefined ? null : Math.round(v * 1000) / 1000)),
});
export type DadosProduto = z.infer<typeof zProduto>;

/** Edição parcial (conversão de unidade criada na compra) */
export const zProdutoParcial = zProduto.pick({ nome: true, valor: true, ean: true, unidade: true, centroId: true, conversaoAtiva: true, conversoes: true, fornecedores: true }).partial();

/**
 * "Atualizar preço de venda" em lote: o preço novo de cada produto (e da linha da grade, no produto com variação),
 * com o que forma o preço (custo atual, método e percentual), para o markup/margem gravado continuar batendo.
 * Sem um campo, ele não muda.
 */
export const zPrecos = z
  .array(
    z.object({
      id: zUuid,
      /** Linha da grade (produto com variação): o preço é dela */
      gradeId: zUuid.optional(),
      valor: z.coerce.number({ error: 'Valor inválido' }).min(0, 'O preço não pode ser negativo'),
      custoAtual: zNumeroNulo.optional(),
      metodoPreco: z.enum(['markup', 'margem', 'manual']).optional(),
      markup: zNumeroNulo.optional(),
      margemDesejada: zNumeroNulo.optional(),
      /** Linha da grade: true = preço próprio (não acompanha a precificação do produto) */
      valorManual: z.boolean().optional(),
    }),
  )
  .min(1, 'Selecione ao menos um produto')
  .max(5000);

export const zSaldos = z
  .array(
    z.object({
      id: zUuid,
      /** Linha da grade (produto com variação): o saldo e os custos são dela */
      gradeId: zUuid.optional(),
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
  'custoMedio', 'custoUltimaCompra', 'custoAtual', 'metodoPreco', 'markup', 'margemDesejada', 'despesasVenda', 'estoqueMinimo', 'estoqueMaximo', 'controlaEstoque',
  'fichaTecnica', 'ncm', 'cest', 'cclasstrib', 'grupoTributarioId', 'fotos', 'descricao', 'conversaoAtiva', 'conversoes', 'fornecedores', 'kit',
] as const;
/** Colunas da balança (0094): só lidas/gravadas com a migração aplicada */
const COLUNAS_BALANCA = ['codigoBalanca', 'balancaTipo', 'balancaValidadeDias', 'balancaTara'] as const;
let balancaNoBanco = false;
/** A migração 0094 (balança) já foi aplicada? (depois de "sim", não consulta mais) */
export async function temBalanca(trx: Trx) {
  if (balancaNoBanco) return true;
  const { rows } = await sql<{ ok: number }>`select 1 as ok from information_schema.columns where table_name = 'estoque_produtos' and column_name = 'codigo_balanca' limit 1`.execute(trx);
  balancaNoBanco = rows.length > 0;
  return balancaNoBanco;
}
const COLUNAS_GRADE = ['id', 'produtoId', 'opcao1Id', 'opcao2Id', 'ean', 'custoAtual', 'valor', 'valorManual', 'estoque', 'custoMedio', 'custoUltimaCompra', 'ativo', 'fichaTecnica'] as const;

type Linha = Record<(typeof COLUNAS)[number], unknown> & Partial<Record<(typeof COLUNAS_BALANCA)[number], unknown>>;
type LinhaGrade = Record<(typeof COLUNAS_GRADE)[number], unknown>;
type VariacaoDoProduto = { variacaoId: string; opcoes: string[] };

const NUMERICOS = ['custoMedio', 'custoUltimaCompra', 'custoAtual', 'markup', 'margemDesejada', 'despesasVenda', 'estoqueMinimo', 'estoqueMaximo'] as const;

/** Linha da grade → item do front ("CAMISA TAL - P": as opções vêm em combinacao) */
function paraItemGrade(g: LinhaGrade) {
  const i: Record<string, unknown> = {
    id: g.id,
    combinacao: [g.opcao1Id, g.opcao2Id].filter(Boolean),
    valor: Number(g.valor),
    estoque: Number(g.estoque),
    ativo: g.ativo,
  };
  if (g.ean) i.ean = g.ean;
  if (g.custoAtual !== null) i.custoAtual = Number(g.custoAtual);
  if (g.valorManual) i.valorManual = true;
  if (g.custoMedio !== null) i.custoMedio = Number(g.custoMedio);
  if (g.custoUltimaCompra !== null) i.custoUltimaCompra = Number(g.custoUltimaCompra);
  if (g.fichaTecnica) i.fichaTecnica = g.fichaTecnica;
  return i;
}

/** Linha → produto do front: sem os campos vazios (null, '', [] e os padrões) */
function paraProduto(l: Linha, variacoes?: VariacaoDoProduto[], grade?: LinhaGrade[]) {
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
  for (const k of ['ean', 'unidade', 'categoriaId', 'marcaId', 'centroId', 'metodoPreco', 'ncm', 'cest', 'cclasstrib', 'grupoTributarioId', 'descricao'] as const)
    if (l[k]) p[k] = l[k];
  if (l.controlaEstoque === false) p.controlaEstoque = false;
  if (l.fichaTecnica) p.fichaTecnica = l.fichaTecnica;
  if ((l.fotos as unknown[]).length) p.fotos = l.fotos;
  if (l.conversaoAtiva) p.conversaoAtiva = true;
  if ((l.conversoes as unknown[]).length) p.conversoes = l.conversoes;
  if ((l.fornecedores as unknown[]).length) p.fornecedores = l.fornecedores;
  if (l.formato === 'kit') p.kit = l.kit;
  if (l.codigoBalanca !== null && l.codigoBalanca !== undefined) {
    p.codigoBalanca = Number(l.codigoBalanca);
    p.balancaTipo = l.balancaTipo ?? 'peso';
    if (l.balancaValidadeDias !== null) p.balancaValidadeDias = Number(l.balancaValidadeDias);
    if (l.balancaTara !== null) p.balancaTara = Number(l.balancaTara);
  }
  if (l.formato === 'variacao') {
    p.variacoes = variacoes ?? [];
    p.grade = (grade ?? []).map(paraItemGrade);
  }
  return p;
}

/**
 * Variações escolhidas (as opções na ordem do cadastro da variação) e grade (na ordem das opções: 1ª variação,
 * depois a 2ª) de cada produto com variação, numa ÚNICA consulta: com o banco longe da API cada ida e volta pesa.
 */
async function variacoesEGrade(trx: Trx, ids: string[]) {
  const variacoes = new Map<string, VariacaoDoProduto[]>();
  const grade = new Map<string, LinhaGrade[]>();
  if (!ids.length) return { variacoes, grade };
  const { rows } = await sql<{ vars: { produtoId: string; variacaoId: string }[]; opcoes: { produtoId: string; opcaoId: string; variacaoId: string }[]; grade: LinhaGrade[] }>`
    select
      (select coalesce(json_agg(json_build_object('produtoId', produto_id, 'variacaoId', variacao_id) order by posicao), '[]')
         from estoque_produto_variacoes where produto_id = any(${ids}::uuid[])) as vars,
      (select coalesce(json_agg(json_build_object('produtoId', po.produto_id, 'opcaoId', po.opcao_id, 'variacaoId', o.variacao_id) order by o.ordem), '[]')
         from estoque_produto_opcoes po join estoque_variacao_opcoes o on o.id = po.opcao_id where po.produto_id = any(${ids}::uuid[])) as opcoes,
      (select coalesce(json_agg(json_build_object(
                'id', g.id, 'produtoId', g.produto_id, 'opcao1Id', g.opcao1_id, 'opcao2Id', g.opcao2_id, 'ean', g.ean,
                'custoAtual', g.custo_atual, 'valor', g.valor, 'valorManual', g.valor_manual, 'estoque', g.estoque,
                'custoMedio', g.custo_medio, 'custoUltimaCompra', g.custo_ultima_compra, 'ativo', g.ativo, 'fichaTecnica', g.ficha_tecnica
              ) order by o1.ordem, o2.ordem), '[]')
         from estoque_produto_grade g
         join estoque_variacao_opcoes o1 on o1.id = g.opcao1_id
         left join estoque_variacao_opcoes o2 on o2.id = g.opcao2_id
        where g.produto_id = any(${ids}::uuid[])) as grade
  `.execute(trx);
  const r = rows[0];
  const opcoesPor = new Map<string, string[]>();
  for (const o of r.opcoes) {
    const k = `${o.produtoId}:${o.variacaoId}`;
    opcoesPor.set(k, [...(opcoesPor.get(k) ?? []), o.opcaoId]);
  }
  for (const v of r.vars) {
    const lista = variacoes.get(v.produtoId) ?? [];
    lista.push({ variacaoId: v.variacaoId, opcoes: opcoesPor.get(`${v.produtoId}:${v.variacaoId}`) ?? [] });
    variacoes.set(v.produtoId, lista);
  }
  for (const g of r.grade) {
    const lista = grade.get(g.produtoId as string) ?? [];
    lista.push(g);
    grade.set(g.produtoId as string, lista);
  }
  return { variacoes, grade };
}

/** Linhas → produtos do front (com variação: as variações e a grade, numa consulta só) */
async function montarProdutos(trx: Trx, linhas: { id: string; formato: string }[]) {
  const comVariacao = linhas.filter((l) => l.formato === 'variacao').map((l) => l.id);
  const { variacoes, grade } = await variacoesEGrade(trx, comVariacao);
  return linhas.map((l) => paraProduto(l as unknown as Linha, variacoes.get(l.id), grade.get(l.id)));
}

/** Todos os produtos, ou só os dos ids */
export async function listarProdutos(trx: Trx, ids?: string[]) {
  if (ids && !ids.length) return [];
  const balanca = await temBalanca(trx);
  const linhas = await trx
    .selectFrom('estoqueProdutos')
    .select(COLUNAS)
    .$if(balanca, (q) => q.select(COLUNAS_BALANCA))
    .$if(!!ids, (q) => q.where('id', 'in', ids!))
    .orderBy(sql`lower(nome)`)
    .execute();
  return montarProdutos(trx, linhas);
}

/* ---------- Busca da frente de caixa (PDV online: nada de carregar o catálogo inteiro) ---------- */

export const zBuscaPdv = z.object({
  busca: z.string().trim().max(100).default(''),
  limite: z.coerce.number().int().min(1).max(30).default(8),
});

/** "a,b,c" → ids válidos (até 200), para GET /produtos?ids= */
export const zIdsConsulta = z.object({
  ids: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? undefined : v.split(',').map((x) => x.trim()).filter(Boolean)))
    .pipe(z.array(zUuid).max(200).optional()),
});

/**
 * Produtos que dá para vender (ativos: simples, com variação e kit) que batem com o texto: primeiro o código
 * ou o código de barras exato (do produto ou de uma linha da grade, o leitor manda o código inteiro), depois os
 * nomes. Uma consulta só. Kits vêm com os componentes em `componentes` (nome, unidade e saldo para a tela).
 */
export async function buscarProdutosPdv(trx: Trx, f: z.infer<typeof zBuscaPdv>) {
  if (!f.busca) return { itens: [], componentes: [] };
  const like = `%${f.busca.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  // Só números (até 15, cabe no bigint): o código vale sem os zeros à esquerda (000500 = 500, como aparece no PDV)
  const codigo = /^\d{1,15}$/.test(f.busca) ? f.busca.replace(/^0+(?=\d)/, '') : null;
  const exato = sql<boolean>`(ean = ${f.busca} or ${codigo === null ? sql`false` : sql`codigo = ${codigo}::bigint`} or exists (select 1 from estoque_produto_grade g where g.produto_id = estoque_produtos.id and g.ativo and g.ean = ${f.busca}))`;
  const balanca = await temBalanca(trx);
  const linhas = await trx
    .selectFrom('estoqueProdutos')
    .select(COLUNAS)
    .$if(balanca, (q) => q.select(COLUNAS_BALANCA))
    .where('ativo', '=', true)
    .where(sql<string>`formato::text`, 'in', ['simples', 'variacao', 'kit'])
    .where(sql<boolean>`(${exato} or nome ilike ${like})`)
    .orderBy(sql`case when ${exato} then 0 else 1 end`)
    .orderBy(sql`lower(nome)`)
    .limit(f.limite)
    .execute();
  const itens = await montarProdutos(trx, linhas);
  const idsComponentes = [
    ...new Set(
      linhas
        .filter((l) => l.formato === 'kit')
        .flatMap((l) => ((l.kit as { produtoId: string }[] | null) ?? []).map((k) => k.produtoId))
        .filter((id) => !linhas.some((l) => l.id === id)),
    ),
  ];
  return { itens, componentes: await listarProdutos(trx, idsComponentes) };
}

/* ---------- Lista paginada (tela de produtos) ---------- */

const FORMATOS = ['simples', 'variacao', 'kit', 'materia-prima', 'uso-consumo'] as const;
const ORDENAVEIS_PRODUTO = ['nome', 'codigo', 'formato', 'valor', 'estoque', 'situacao'] as const;

export const zFiltroProdutos = zPaginacao.extend({
  /** Nome, código ou EAN (do produto ou de uma linha da grade) */
  busca: z.string().trim().optional(),
  /** Aba: um formato ou todos */
  aba: z.enum(['todos', ...FORMATOS]).default('todos'),
  /** Mais filtros: formatos e situações separados por vírgula ("kit,simples", "ativo") */
  formato: z.string().trim().optional(),
  status: z.string().trim().optional(),
  ordem: z.enum(ORDENAVEIS_PRODUTO).default('nome'),
  direcao: z.enum(['asc', 'desc']).default('asc'),
});
type FiltroProdutos = z.infer<typeof zFiltroProdutos>;

const lista = (v?: string) => v?.split(',').map((x) => x.trim()).filter(Boolean) ?? [];

/** Busca e Mais filtros (a aba fica de fora: define os contadores) */
function filtrarProdutos(trx: Trx, f: FiltroProdutos) {
  let q = trx.selectFrom('estoqueProdutos');
  if (f.busca) {
    const termo = `%${f.busca.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    q = q.where((eb) =>
      eb.or([
        eb('nome', 'ilike', termo),
        eb('ean', '=', f.busca!),
        eb.exists(eb.selectFrom('estoqueProdutoGrade as g').select('g.id').whereRef('g.produtoId', '=', 'estoqueProdutos.id').where('g.ean', '=', f.busca!)),
        ...(/^\d{1,15}$/.test(f.busca!) ? [eb('codigo', '=', f.busca!)] : []),
      ]),
    );
  }
  const formatos = lista(f.formato).filter((x) => (FORMATOS as readonly string[]).includes(x));
  if (formatos.length) q = q.where(sql<string>`formato::text`, 'in', formatos);
  const status = lista(f.status);
  if (status.length === 1) q = q.where('ativo', '=', status[0] === 'ativo');
  return q;
}

/** Página da lista: { itens, total, contagens: { todos, simples, variacao, ... } } */
export async function listarProdutosPagina(trx: Trx, f: FiltroProdutos) {
  const base = filtrarProdutos(trx, f);
  const c = await base
    .select((eb) => [eb.fn.countAll<string>().as('todos'), ...FORMATOS.map((fm) => sql<string>`count(*) filter (where formato = ${fm})`.as(fm))])
    // A empresa tem algum produto (sem filtros)? A tela mostra o "Cadastre produtos" quando não
    .select(sql<boolean>`exists (select 1 from estoque_produtos)`.as('existe'))
    .executeTakeFirstOrThrow();
  const { existe, ...cont } = c;
  const contagens = Object.fromEntries(Object.entries(cont).map(([k, v]) => [k, Number(v)])) as Record<'todos' | (typeof FORMATOS)[number], number>;
  const consulta = f.aba === 'todos' ? base : base.where('formato', '=', f.aba);
  const coluna = {
    nome: sql`lower(nome)`,
    codigo: sql`codigo`,
    formato: sql`formato`,
    valor: sql`valor`,
    // Com variação, o estoque é a soma da grade
    estoque: sql`case when formato = 'variacao' then (select coalesce(sum(g.estoque), 0) from estoque_produto_grade g where g.produto_id = estoque_produtos.id) else estoque end`,
    situacao: sql`ativo`,
  }[f.ordem];
  const balanca = await temBalanca(trx);
  const linhas = await consulta
    .select(COLUNAS)
    .$if(balanca, (q) => q.select(COLUNAS_BALANCA))
    .orderBy(f.direcao === 'asc' ? sql`${coluna} asc nulls last` : sql`${coluna} desc nulls last`)
    .orderBy('codigo')
    .limit(f.limite)
    .offset((f.pagina - 1) * f.limite)
    .execute();
  return { itens: await montarProdutos(trx, linhas), total: contagens[f.aba], pagina: f.pagina, limite: f.limite, contagens, existe };
}

async function obter(trx: Trx, id: string) {
  const [p] = await listarProdutos(trx, [id]);
  if (!p) throw naoEncontrado('Produto não encontrado');
  return p;
}

/* ---------- Cadastro ---------- */

export const dadosDoProduto = (d: DadosProduto) => ({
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
  // Kit, produto com variação e produto sem controle de estoque não têm saldo próprio: sem mínimo/máximo
  estoqueMinimo: d.formato === 'kit' || d.formato === 'variacao' || !d.controlaEstoque ? null : d.estoqueMinimo,
  estoqueMaximo: d.formato === 'kit' || d.formato === 'variacao' || !d.controlaEstoque ? null : d.estoqueMaximo,
  controlaEstoque: d.controlaEstoque,
  fichaTecnica: d.fichaTecnica ? JSON.stringify(d.fichaTecnica) : null,
  ncm: d.ncm,
  cest: d.cest,
  cclasstrib: d.cclasstrib,
  fotos: JSON.stringify(d.fotos),
  descricao: d.descricao,
  conversaoAtiva: d.conversaoAtiva,
  conversoes: JSON.stringify(d.conversoes),
  ...(d.fornecedores && { fornecedores: JSON.stringify(d.fornecedores) }),
  kit: JSON.stringify(d.kit),
});

/**
 * Balança: só produto simples. Sem código, o produto não vai para a balança (os demais campos ficam vazios).
 * O código é único na empresa (o índice também garante). Sem a migração 0094, nada é gravado.
 */
async function dadosBalanca(trx: Trx, id: string | null, d: DadosProduto) {
  if (!(await temBalanca(trx))) return {};
  const codigo = d.formato === 'simples' ? d.codigoBalanca : null;
  if (codigo !== null) {
    const outro = await trx
      .selectFrom('estoqueProdutos')
      .select(['nome', 'codigo'])
      .where('codigoBalanca', '=', codigo)
      .$if(!!id, (q) => q.where('id', '<>', id!))
      .executeTakeFirst();
    if (outro) throw conflito(`O código de balança ${codigo} já é do produto ${outro.codigo} - ${outro.nome}`, { codigoBalanca: 'Código já usado em outro produto' });
  }
  return {
    codigoBalanca: codigo,
    balancaTipo: codigo === null ? null : (d.balancaTipo ?? 'peso'),
    balancaValidadeDias: codigo === null ? null : d.balancaValidadeDias,
    balancaTara: codigo === null ? null : d.balancaTara,
  };
}

/**
 * Produto de uma etiqueta de balança: pelo código de balança ('codigo-balanca') ou pelo código do produto ('codigo'),
 * conforme a configuração da etiqueta. Só produto simples e ativo (o que vai para a balança); null se não achar.
 */
export const zEtiquetaProduto = z.object({ campo: z.enum(['codigo-balanca', 'codigo']), codigo: z.coerce.number().int().min(1).max(99_999_999) });
export async function produtoDaEtiqueta(trx: Trx, f: z.infer<typeof zEtiquetaProduto>) {
  if (f.campo === 'codigo-balanca' && !(await temBalanca(trx))) return null;
  const linha = await trx
    .selectFrom('estoqueProdutos')
    .select('id')
    .where('ativo', '=', true)
    .where(sql<string>`formato::text`, '=', 'simples')
    .$if(f.campo === 'codigo-balanca', (q) => q.where('codigoBalanca', '=', f.codigo))
    .$if(f.campo === 'codigo', (q) => q.where('codigo', '=', String(f.codigo)))
    .executeTakeFirst();
  return linha ? obter(trx, linha.id) : null;
}

/** Próximo código de balança da empresa: o maior já usado + 1 (1 se nenhum produto tem) */
export async function proximoCodigoBalanca(trx: Trx) {
  if (!(await temBalanca(trx))) throw conflito('A balança ainda não está disponível: falta aplicar a migração 0094 no banco.');
  const r = await trx.selectFrom('estoqueProdutos').select((eb) => eb.fn.max('codigoBalanca').as('maior')).executeTakeFirst();
  const proximo = Number(r?.maior ?? 0) + 1;
  if (proximo > 999999) throw conflito('Os códigos de balança chegaram ao limite (999999). Reaproveite um código livre.');
  return { codigo: proximo };
}

/**
 * Composição do kit: ao menos um item; cada um é um produto simples ou uma variação (linha da grade) de um
 * produto com variação. Kit dentro de kit, matéria-prima e uso e consumo não entram; o kit não se contém.
 */
async function conferirKit(trx: Trx, id: string | null, kit: DadosProduto['kit']) {
  if (!kit.length) throw requisicaoInvalida('Adicione ao menos um produto à composição do kit', { kit: 'Adicione ao menos um produto' });
  const ids = [...new Set(kit.map((i) => i.produtoId))];
  const produtos = await trx.selectFrom('estoqueProdutos').select(['id', 'nome', 'formato']).where('id', 'in', ids).execute();
  const gradeIds = kit.map((i) => i.gradeId).filter((g): g is string => !!g);
  const grade = gradeIds.length ? await trx.selectFrom('estoqueProdutoGrade').select(['id', 'produtoId']).where('id', 'in', gradeIds).execute() : [];
  for (const [n, i] of kit.entries()) {
    const p = produtos.find((x) => x.id === i.produtoId);
    const campo = { [`kit.${n}.produtoId`]: 'Produto inválido' };
    if (!p || i.produtoId === id) throw requisicaoInvalida('Produto da composição não encontrado', campo);
    if (p.formato === 'simples' && i.gradeId) throw requisicaoInvalida(`"${p.nome}" não tem variações`, campo);
    if (p.formato === 'variacao' && !grade.some((g) => g.id === i.gradeId && g.produtoId === p.id))
      throw requisicaoInvalida(`Escolha a variação de "${p.nome}" no kit`, campo);
    if (p.formato !== 'simples' && p.formato !== 'variacao') throw requisicaoInvalida(`"${p.nome}" não pode compor um kit: só produtos simples e com variação`, campo);
  }
}

/** Cria ou atualiza o produto (e, com variação, a grade); devolve o produto como ficou */
export async function salvarProduto(trx: Trx, id: string | null, d: DadosProduto) {
  if (d.estoqueMinimo !== null && d.estoqueMaximo !== null && d.estoqueMaximo > 0 && d.estoqueMinimo > d.estoqueMaximo)
    throw requisicaoInvalida('O estoque mínimo não pode ser maior que o máximo', { estoqueMinimo: 'Maior que o estoque máximo' });
  if (d.formato !== 'variacao') d = { ...d, variacoes: [], grade: [] };
  if (d.formato === 'kit') await conferirKit(trx, id, d.kit);
  else d = { ...d, kit: [] };
  const dados = { ...dadosDoProduto(d), ...(await dadosBalanca(trx, id, d)) };
  const p = id
    ? await trx.updateTable('estoqueProdutos').set(dados).where('id', '=', id).returning('id').executeTakeFirst()
    : await trx
        .insertInto('estoqueProdutos')
        .values({ ...dados, estoque: 0 })
        .returning('id')
        .executeTakeFirstOrThrow();
  if (!p) throw naoEncontrado('Produto não encontrado');
  await salvarGrade(trx, p.id, d);
  return obter(trx, p.id);
}

/** Variações escolhidas e a grade: cria as combinações novas, atualiza as que ficaram e remove as que saíram */
async function salvarGrade(trx: Trx, produtoId: string, d: DadosProduto) {
  const chave = (ids: (string | null)[]) => ids.filter(Boolean).join('|');

  // Opções escolhidas, conferidas no cadastro de cada variação e na ordem dele
  const variacaoIds = d.variacoes.map((v) => v.variacaoId);
  if (d.formato === 'variacao' && !variacaoIds.length) throw requisicaoInvalida('Escolha ao menos uma variação', { variacoes: 'Escolha ao menos uma variação' });
  if (new Set(variacaoIds).size !== variacaoIds.length) throw requisicaoInvalida('A mesma variação foi escolhida duas vezes', { variacoes: 'Variação repetida' });
  const opcoesCadastro = variacaoIds.length
    ? await trx.selectFrom('estoqueVariacaoOpcoes').select(['id', 'variacaoId', 'ordem']).where('variacaoId', 'in', variacaoIds).orderBy('ordem').execute()
    : [];
  const escolhidas = d.variacoes.map((v, i) => {
    const doCadastro = opcoesCadastro.filter((o) => o.variacaoId === v.variacaoId);
    if (!doCadastro.length) throw requisicaoInvalida('Variação não encontrada', { [`variacoes.${i}.variacaoId`]: 'Variação não encontrada' });
    const opcoes = doCadastro.filter((o) => v.opcoes.includes(o.id));
    if (opcoes.length !== new Set(v.opcoes).size) throw requisicaoInvalida('Opção que não é desta variação', { [`variacoes.${i}.opcoes`]: 'Opção inválida' });
    return opcoes.map((o) => o.id);
  });
  const combinacoes = escolhidas.reduce<string[][]>((acc, opcoes) => acc.flatMap((c) => opcoes.map((o) => [...c, o])), escolhidas.length ? [[]] : []);
  const itensPorChave = new Map(d.grade.map((g) => [chave(g.combinacao), g]));
  if (combinacoes.some((c) => !itensPorChave.has(chave(c)))) throw requisicaoInvalida('As variações do produto mudaram. Confira a grade e salve de novo.');

  await trx.deleteFrom('estoqueProdutoOpcoes').where('produtoId', '=', produtoId).execute();
  await trx.deleteFrom('estoqueProdutoVariacoes').where('produtoId', '=', produtoId).execute();
  for (const [i, opcoes] of escolhidas.entries()) {
    await trx.insertInto('estoqueProdutoVariacoes').values({ produtoId, posicao: i + 1, variacaoId: variacaoIds[i] }).execute();
    await trx.insertInto('estoqueProdutoOpcoes').values(opcoes.map((opcaoId) => ({ produtoId, opcaoId }))).execute();
  }

  // Combinações que saíram deixam de existir; as que ficaram mantêm o saldo
  const atuais = await trx.selectFrom('estoqueProdutoGrade').select(['id', 'opcao1Id', 'opcao2Id']).where('produtoId', '=', produtoId).execute();
  const validas = new Set(combinacoes.map(chave));
  const sairam = atuais.filter((g) => !validas.has(chave([g.opcao1Id, g.opcao2Id]))).map((g) => g.id);
  // Variação que compõe um kit não pode sair da grade (o kit ficaria com um item que não existe)
  for (const g of sairam) {
    const kit = await trx.selectFrom('estoqueProdutos').select('nome').where(sql<boolean>`kit::text like ${`%${g}%`}`).executeTakeFirst();
    if (kit) throw conflito(`Uma das variações que saíram está na composição do kit "${kit.nome}". Tire-a do kit antes.`);
  }
  if (sairam.length) await trx.deleteFrom('estoqueProdutoGrade').where('id', 'in', sairam).execute();
  const existentes = new Map(atuais.filter((g) => !sairam.includes(g.id)).map((g) => [chave([g.opcao1Id, g.opcao2Id]), g.id]));

  for (const c of combinacoes) {
    const item = itensPorChave.get(chave(c))!;
    const comuns = {
      ean: item.ean,
      custoAtual: item.custoAtual,
      valor: item.valor,
      valorManual: item.valorManual,
      ativo: item.ativo,
      fichaTecnica: item.fichaTecnica ? JSON.stringify(item.fichaTecnica) : null,
    };
    const existente = existentes.get(chave(c));
    if (existente) await trx.updateTable('estoqueProdutoGrade').set(comuns).where('id', '=', existente).execute();
    else await trx.insertInto('estoqueProdutoGrade').values({ ...comuns, produtoId, opcao1Id: c[0], opcao2Id: c[1] ?? null, estoque: 0 }).execute();
  }
}

export async function atualizarParcial(trx: Trx, id: string, d: z.infer<typeof zProdutoParcial>) {
  const { conversoes, fornecedores, ...resto } = d;
  const r = await trx
    .updateTable('estoqueProdutos')
    .set({ ...resto, ...(conversoes && { conversoes: JSON.stringify(conversoes) }), ...(fornecedores && { fornecedores: JSON.stringify(fornecedores) }) })
    .where('id', '=', id)
    .executeTakeFirst();
  if (!r.numUpdatedRows) throw naoEncontrado('Produto não encontrado');
  return obter(trx, id);
}

/** Preços em lote (Atualizar preço de venda): tudo numa transação; devolve os produtos como ficaram */
export async function atualizarPrecos(trx: Trx, itens: z.infer<typeof zPrecos>) {
  for (const it of itens) {
    const { id, gradeId, valorManual, ...campos } = it;
    if (gradeId) {
      const r = await trx
        .updateTable('estoqueProdutoGrade')
        .set({ valor: campos.valor, ...(campos.custoAtual !== undefined && { custoAtual: campos.custoAtual }), ...(valorManual !== undefined && { valorManual }) })
        .where('id', '=', gradeId)
        .where('produtoId', '=', id)
        .executeTakeFirst();
      if (!r.numUpdatedRows) throw naoEncontrado('Variação do produto não encontrada');
      continue;
    }
    const p = await trx.selectFrom('estoqueProdutos').select('formato').where('id', '=', id).executeTakeFirst();
    if (!p) throw naoEncontrado('Produto não encontrado');
    // O preço do kit é a soma dos itens (ou o digitado no kit): fica de fora
    if (p.formato === 'kit') throw requisicaoInvalida('O preço do kit vem da composição: ajuste no cadastro do kit');
    const definidos = Object.fromEntries(Object.entries(campos).filter(([, v]) => v !== undefined));
    await trx.updateTable('estoqueProdutos').set(definidos).where('id', '=', id).execute();
  }
  return listarProdutos(trx, [...new Set(itens.map((i) => i.id))]);
}

/**
 * Saldo (+/-) e custos das compras, no produto ou na linha da grade; devolve os produtos como ficaram. Era como o
 * navegador lançava o estoque da compra e da OS: com o extrato (0097), quem lança é o servidor, e a rota recusa (uma
 * tela aberta antes da atualização lançaria de novo o que o servidor já lançou).
 */
export async function atualizarSaldos(trx: Trx, itens: z.infer<typeof zSaldos>) {
  if (await temExtrato(trx))
    throw new ErroApi(410, 'O estoque da compra e da OS agora é lançado pelo servidor, junto com o documento. Atualize a página (F5) para continuar.', 'rota_antiga');
  // Sempre na mesma ordem (produto, linha da grade): duas transações com os mesmos produtos não se travam em ciclo
  const ordenados = [...itens].sort((a, b) => a.id.localeCompare(b.id) || (a.gradeId ?? '').localeCompare(b.gradeId ?? ''));
  for (const it of ordenados) {
    const custos = {
      ...(it.custoMedio !== undefined && { custoMedio: it.custoMedio }),
      ...(it.custoUltimaCompra !== undefined && { custoUltimaCompra: it.custoUltimaCompra }),
    };
    if (it.gradeId) {
      const r = await trx
        .updateTable('estoqueProdutoGrade')
        .set((eb) => ({ estoque: sql`round(${eb.ref('estoque')} + ${it.estoque}, 3)`, ...custos }))
        .where('id', '=', it.gradeId)
        .where('produtoId', '=', it.id)
        .executeTakeFirst();
      if (!r.numUpdatedRows) throw naoEncontrado('Variação do produto não encontrada');
      continue;
    }
    // O produto com variação não tem saldo próprio: a entrada e a saída vão na grade
    const p = await trx.selectFrom('estoqueProdutos').select('formato').where('id', '=', it.id).executeTakeFirst();
    if (!p) throw naoEncontrado('Produto não encontrado');
    if (p.formato === 'variacao') throw requisicaoInvalida('O estoque do produto com variação fica em cada variação: informe a variação');
    await trx
      .updateTable('estoqueProdutos')
      .set((eb) => ({ estoque: sql`round(${eb.ref('estoque')} + ${it.estoque}, 3)`, ...custos }))
      .where('id', '=', it.id)
      .execute();
  }
  return listarProdutos(trx, [...new Set(itens.map((i) => i.id))]);
}

export async function definirAtivo(trx: Trx, ids: string[], ativo: boolean) {
  await trx.updateTable('estoqueProdutos').set({ ativo }).where('id', 'in', ids).execute();
}

/**
 * Exclui os produtos (a grade vai junto); devolve os ids removidos. Em uso como insumo na ficha técnica de outro
 * produto, num kit, num item de ordem de serviço ou de compra, ou com histórico no estoque (extrato: vendas, compras,
 * OS e movimentações), o produto não pode ser excluído: inative.
 */
export async function excluirProdutos(trx: Trx, ids: string[]) {
  const extrato = await temExtrato(trx);
  for (const id of ids) {
    const padrao = `%${id}%`;
    // Ficha do produto ou de uma variação dele (linha da grade)
    const ficha =
      (await trx.selectFrom('estoqueProdutos').select('nome').where('id', 'not in', ids).where(sql<boolean>`ficha_tecnica::text like ${padrao}`).executeTakeFirst()) ??
      (await trx
        .selectFrom('estoqueProdutoGrade as g')
        .innerJoin('estoqueProdutos as p', 'p.id', 'g.produtoId')
        .select('p.nome')
        .where('g.produtoId', 'not in', ids)
        .where(sql<boolean>`g.ficha_tecnica::text like ${padrao}`)
        .executeTakeFirst());
    const kit = await trx.selectFrom('estoqueProdutos').select('nome').where('id', 'not in', ids).where(sql<boolean>`kit::text like ${padrao}`).executeTakeFirst();
    const os = await trx.selectFrom('ordensServico').select('numero').where(sql<boolean>`dados::text like ${padrao}`).executeTakeFirst();
    const compra = await trx.selectFrom('compras').select('numero').where(sql<boolean>`dados::text like ${padrao}`).executeTakeFirst();
    const mov =
      (await trx.selectFrom('estoqueMovimentacoes').select('id').where('produtoId', '=', id).executeTakeFirst()) ??
      (extrato ? await trx.selectFrom('estoqueExtrato').select('id').where('produtoId', '=', id).executeTakeFirst() : undefined);
    if (!ficha && !kit && !os && !compra && !mov) continue;
    const { nome } = await trx.selectFrom('estoqueProdutos').select('nome').where('id', '=', id).executeTakeFirstOrThrow();
    throw conflito(
      ficha
        ? `Não é possível excluir "${nome}": é insumo da ficha técnica de "${ficha.nome}". Inative se não quiser mais usar.`
        : kit
          ? `Não é possível excluir "${nome}": está na composição do kit "${kit.nome}". Inative se não quiser mais usar.`
          : os
            ? `Não é possível excluir "${nome}": está na ordem de serviço nº ${os.numero}. Inative se não quiser mais usar.`
            : compra
              ? `Não é possível excluir "${nome}": está na compra nº ${compra.numero}. Inative se não quiser mais usar.`
              : `Não é possível excluir "${nome}": tem movimentações de estoque (vendas, compras ou movimentações). Inative se não quiser mais usar.`,
    );
  }
  const removidos = await trx.deleteFrom('estoqueProdutos').where('id', 'in', ids).returning('id').execute();
  if (!removidos.length) throw naoEncontrado('Produto não encontrado');
  return removidos.map((r) => r.id);
}
