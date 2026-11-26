import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { naoEncontrado } from '../../../core/erros.js';
import { hojeBrasilia } from './calendario.js';
import { comparar, dataBr, diasEntre, exigirPeriodo, num, r2, r3, SEM_AGRUPAR, soma, textoPeriodo, type Ctx, type FiltroRelatorio, type Gerador, type Linha, type Relatorio } from './base.js';

/*
 * Relatórios de Estoque, no formato da base (relatorios/base.ts). A Curva ABC (que sai das vendas) fica em vendas.ts.
 * Entram os produtos que controlam estoque — produto simples, matéria-prima e uso e consumo; com variação, cada linha
 * da grade. Kit não tem saldo próprio (sai dos componentes) e produto que não controla estoque (consome a ficha
 * técnica) não entra. O sistema não reserva estoque: o disponível é o total.
 *
 * Posição de estoque: o saldo de HOJE. Valor em estoque = saldo × custo médio; valor de venda = saldo × preço (saldo
 * negativo não vale nada).
 * Histórico de movimentações e Giro de estoque: saem do extrato de estoque (0097), em que cada compra, venda, OS e
 * movimentação manual é uma linha por produto. O saldo numa data é o de hoje menos o que entrou/saiu depois dela.
 */

const TIPO: Record<string, string> = { simples: 'Produto', variacao: 'Variação', 'materia-prima': 'Matéria-prima', 'uso-consumo': 'Uso e consumo' };
const SEM_CATEGORIA = 'Sem categoria';
const SEM_MARCA = 'Sem marca';

/** "Unidade (UN)" → "UN" */
const sigla = (u: string) => u.match(/\(([^)]+)\)\s*$/)?.[1] ?? u;

function situacao(estoque: number, minimo: number | null, maximo: number | null) {
  if (estoque < 0) return 'Negativo';
  if (estoque === 0) return 'Sem estoque';
  if (minimo !== null && estoque < minimo) return 'Abaixo do mínimo';
  if (maximo !== null && estoque > maximo) return 'Acima do máximo';
  return 'Normal';
}

const nulo = (v: string | null) => (v === null ? null : num(v));

/** Produto (ou linha da grade) com saldo próprio, como os relatórios mostram */
interface ItemEstoque {
  codigo: string;
  /** Com variação: "NOME - P / AZUL" */
  nome: string;
  ativo: boolean;
  tipo: string;
  categoria: string;
  marca: string;
  unidade: string;
  /** Saldo de hoje */
  estoque: number;
  custo: number | null;
  preco: number;
  minimo: number | null;
  maximo: number | null;
}
/** Chave do produto/linha da grade (a mesma do extrato) */
const chaveItem = (produtoId: string, gradeId: string | null) => `${produtoId}|${gradeId ?? ''}`;

/** Os produtos que controlam estoque e, dos com variação, cada linha da grade, pela chave produto|grade */
async function itensDeEstoque(trx: Trx): Promise<Map<string, ItemEstoque>> {
  const [produtos, grade, opcoes, categorias, marcas] = await Promise.all([
    trx
      .selectFrom('estoqueProdutos')
      .select(['id', 'codigo', 'nome', 'formato', 'valor', 'estoque', 'ativo', 'unidade', 'categoriaId', 'marcaId', 'custoMedio', 'estoqueMinimo', 'estoqueMaximo'])
      .where('formato', '<>', 'kit')
      .where('controlaEstoque', '=', true)
      .execute(),
    trx.selectFrom('estoqueProdutoGrade').select(['id', 'produtoId', 'opcao1Id', 'opcao2Id', 'valor', 'estoque', 'custoMedio', 'ativo']).execute(),
    trx.selectFrom('estoqueVariacaoOpcoes').select(['id', 'nome']).execute(),
    trx.selectFrom('estoqueCategorias').select(['id', 'nome']).execute(),
    trx.selectFrom('estoqueMarcas').select(['id', 'nome']).execute(),
  ]);
  const nomeOpcao = new Map(opcoes.map((o) => [o.id, o.nome]));
  const nomeCategoria = new Map(categorias.map((x) => [x.id, x.nome]));
  const nomeMarca = new Map(marcas.map((x) => [x.id, x.nome]));
  const linhaDeGrade = new Map<string, typeof grade>();
  for (const g of grade) linhaDeGrade.set(g.produtoId, [...(linhaDeGrade.get(g.produtoId) ?? []), g]);

  const itens = new Map<string, ItemEstoque>();
  for (const p of produtos) {
    const base = {
      codigo: String(p.codigo),
      tipo: TIPO[p.formato] ?? p.formato,
      categoria: (p.categoriaId && nomeCategoria.get(p.categoriaId)) || SEM_CATEGORIA,
      marca: (p.marcaId && nomeMarca.get(p.marcaId)) || SEM_MARCA,
      unidade: sigla(p.unidade || ''),
    };
    if (p.formato === 'variacao') {
      // Cada linha da grade tem o próprio saldo, custo e preço (sem mínimo/máximo: o mínimo é do produto sem variação)
      for (const g of linhaDeGrade.get(p.id) ?? []) {
        const combinacao = [g.opcao1Id, g.opcao2Id].filter((x): x is string => !!x).map((id) => nomeOpcao.get(id) ?? '?');
        itens.set(chaveItem(p.id, g.id), {
          ...base,
          nome: `${p.nome} - ${combinacao.join(' / ')}`,
          ativo: p.ativo && g.ativo,
          estoque: r3(num(g.estoque)),
          custo: nulo(g.custoMedio),
          preco: num(g.valor),
          minimo: null,
          maximo: null,
        });
      }
    } else
      itens.set(chaveItem(p.id, null), {
        ...base,
        nome: p.nome,
        ativo: p.ativo,
        estoque: r3(num(p.estoque)),
        custo: nulo(p.custoMedio),
        preco: num(p.valor),
        minimo: nulo(p.estoqueMinimo),
        maximo: nulo(p.estoqueMaximo),
      });
  }
  return itens;
}

/** Posição de estoque: saldo, mínimo e máximo, situação, custo médio e o valor do estoque de cada produto */
async function posicaoEstoque(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const linhas: Linha[] = [];
  for (const i of (await itensDeEstoque(c.trx)).values()) {
    // Inativo só aparece se ainda tem saldo (é dinheiro parado)
    if (!i.ativo && i.estoque === 0) continue;
    const positivo = Math.max(0, i.estoque);
    linhas.push({
      codigo: i.codigo,
      produto: i.ativo ? i.nome : `${i.nome} (inativo)`,
      tipo: i.tipo,
      categoria: i.categoria,
      marca: i.marca,
      unidade: i.unidade,
      estoque: i.estoque,
      minimo: i.minimo,
      maximo: i.maximo,
      situacao: situacao(i.estoque, i.minimo, i.maximo),
      custo: i.custo,
      valorCusto: r2(positivo * (i.custo ?? 0)),
      preco: i.preco,
      valorVenda: r2(positivo * i.preco),
    });
  }
  linhas.sort((a, b) => comparar(String(a.produto), String(b.produto)));

  // Gráfico: valor em estoque (custo) por categoria
  const porCategoria = new Map<string, number>();
  for (const l of linhas) porCategoria.set(String(l.categoria), r2((porCategoria.get(String(l.categoria)) ?? 0) + num(l.valorCusto)));
  const quantas = (s: string) => linhas.filter((l) => l.situacao === s).length;

  return {
    chave,
    titulo,
    info: [
      ['Posição em', dataBr(c.hoje)],
      ['Produtos', 'Os que controlam estoque (kit e produto sem controle de estoque não entram)'],
    ],
    colunas: [
      { chave: 'codigo', titulo: 'Código', tipo: 'texto' },
      { chave: 'produto', titulo: 'Produto', tipo: 'texto' },
      { chave: 'categoria', titulo: 'Categoria', tipo: 'texto' },
      { chave: 'unidade', titulo: 'Un.', tipo: 'texto' },
      { chave: 'estoque', titulo: 'Estoque', tipo: 'quantidade' },
      { chave: 'minimo', titulo: 'Mínimo', tipo: 'quantidade' },
      { chave: 'maximo', titulo: 'Máximo', tipo: 'quantidade' },
      { chave: 'situacao', titulo: 'Situação', tipo: 'texto' },
      { chave: 'custo', titulo: 'Custo médio (R$)', tipo: 'moeda' },
      { chave: 'valorCusto', titulo: 'Valor em estoque (R$)', tipo: 'moeda', soma: true },
      { chave: 'valorVenda', titulo: 'Valor de venda (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR, { chave: 'categoria', titulo: 'Categoria' }, { chave: 'situacao', titulo: 'Situação' }, { chave: 'tipo', titulo: 'Tipo' }, { chave: 'marca', titulo: 'Marca' }],
    destaques: [
      { rotulo: 'Produtos', valor: linhas.length, tipo: 'inteiro' },
      { rotulo: 'Valor em estoque (custo)', valor: soma(linhas, 'valorCusto'), tipo: 'moeda' },
      { rotulo: 'Valor de venda', valor: soma(linhas, 'valorVenda'), tipo: 'moeda', tom: 'entrada' },
      { rotulo: 'Abaixo do mínimo', valor: quantas('Abaixo do mínimo'), tipo: 'inteiro', tom: 'alerta' },
      { rotulo: 'Sem estoque ou negativo', valor: quantas('Sem estoque') + quantas('Negativo'), tipo: 'inteiro', tom: 'alerta' },
    ],
    grafico: {
      tipo: 'barras',
      rotulo: 'categoria',
      valor: 'valorCusto',
      linhas: [...porCategoria.entries()].filter(([, v]) => v > 0).map(([categoria, valorCusto]) => ({ categoria, valorCusto })),
    },
    vazio: 'Nenhum produto que controla estoque.',
  };
}

/* ============================== Extrato de estoque ============================== */

const ORIGEM: Record<string, string> = {
  compra: 'Compra',
  venda_pdv: 'Venda (frente de caixa)',
  ordem_servico: 'Ordem de serviço',
  movimentacao: 'Movimentação manual',
  implantacao: 'Saldo inicial',
};
const DOCUMENTO: Record<string, string> = { compra: 'Compra', venda_pdv: 'Venda', ordem_servico: 'OS', movimentacao: 'Movimentação' };
const CONSUMIDOR = /^consumidor n[aã]o informado$/i;

/** "Compra nº 12 · FORNECEDOR · NF 345", "Venda nº 30 · CLIENTE", "Movimentação nº 4 · Balanço" */
function descricaoMovimento(origem: string, documento: string, descricao: string) {
  if (origem === 'implantacao') return 'Diferença entre o saldo e os documentos registrados quando o extrato começou';
  const extra = CONSUMIDOR.test(descricao.trim()) ? '' : descricao.trim();
  return [`${DOCUMENTO[origem] ?? origem} nº ${documento}`, extra].filter(Boolean).join(' · ');
}

/** O que entrou (+) e saiu (−) depois do dia, por produto/linha da grade: saldo no fim do dia = saldo de hoje − isso */
async function somaDepoisDe(trx: Trx, dia: string): Promise<Map<string, number>> {
  const { rows } = await sql<{ produtoId: string; gradeId: string | null; q: string }>`
    select produto_id as "produtoId", grade_id as "gradeId", sum(quantidade) as q
    from estoque_extrato
    where data > ${dia}::date
    group by produto_id, grade_id`.execute(trx);
  return new Map(rows.map((r) => [chaveItem(r.produtoId, r.gradeId), num(r.q)]));
}

const MOVIMENTOS: Record<string, string> = { todas: 'Entradas e saídas', entradas: 'Só entradas', saidas: 'Só saídas' };

/**
 * Histórico de movimentações: cada entrada e saída do período (compra, venda, OS, movimentação manual), com o saldo e
 * o custo médio logo depois dela. Agrupado por produto, é o extrato (kardex) de cada um.
 */
async function historicoMovimentacoes(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const movimento = c.f.movimento ?? 'todas';
  const [itens, depois, { rows }] = await Promise.all([
    itensDeEstoque(c.trx),
    somaDepoisDe(c.trx, ate),
    sql<{ produtoId: string; gradeId: string | null; origem: string; documento: string; descricao: string; data: string; quantidade: string; custoUnitario: string | null; custoMedio: string | null }>`
      select e.produto_id as "produtoId", e.grade_id as "gradeId", e.origem, e.documento, e.descricao, e.data::text as data,
             e.quantidade, e.custo_unitario as "custoUnitario", e.custo_medio as "custoMedio"
      from estoque_extrato e
      where e.data between ${de}::date and ${ate}::date
      order by e.data, e.momento, e.codigo`.execute(c.trx),
  ]);
  const doProduto = rows.filter((r) => itens.has(chaveItem(r.produtoId, r.gradeId)));

  // Saldo depois de cada linha, de trás para a frente: no fim do período é o de hoje − o que veio depois dele
  const saldoApos = new Array<number>(doProduto.length);
  const corrente = new Map<string, number>();
  for (let i = doProduto.length - 1; i >= 0; i--) {
    const r = doProduto[i];
    const k = chaveItem(r.produtoId, r.gradeId);
    const s = corrente.get(k) ?? r3(itens.get(k)!.estoque - (depois.get(k) ?? 0));
    saldoApos[i] = s;
    corrente.set(k, r3(s - num(r.quantidade)));
  }

  const linhas: Linha[] = [];
  let valorEntradas = 0;
  let valorSaidas = 0;
  const produtos = new Set<string>();
  doProduto.forEach((r, i) => {
    const q = num(r.quantidade);
    if ((movimento === 'entradas' && q < 0) || (movimento === 'saidas' && q > 0)) return;
    const item = itens.get(chaveItem(r.produtoId, r.gradeId))!;
    // Sem custo no momento (produto nunca comprado e sem custo atual): sem valor
    const valor = r.custoUnitario === null ? null : r2(Math.abs(q) * num(r.custoUnitario));
    if (q > 0) valorEntradas += valor ?? 0;
    else valorSaidas += valor ?? 0;
    produtos.add(chaveItem(r.produtoId, r.gradeId));
    const nome = item.ativo ? item.nome : `${item.nome} (inativo)`;
    linhas.push({
      data: r.data,
      // Para agrupar por produto: o grupo diz o nome e o código (as colunas Código e Produto saem das linhas)
      item: `${nome} · código ${item.codigo}`,
      codigo: item.codigo,
      produto: nome,
      tipo: ORIGEM[r.origem] ?? r.origem,
      descricao: descricaoMovimento(r.origem, r.documento, r.descricao),
      categoria: item.categoria,
      entrada: q > 0 ? q : null,
      saida: q < 0 ? -q : null,
      saldo: saldoApos[i],
      custo: nulo(r.custoMedio),
      valor,
    });
  });

  return {
    chave,
    titulo,
    info: [
      ['Período', textoPeriodo(c.f)],
      ['Movimentações', MOVIMENTOS[movimento]],
      ['Produtos', 'Os que controlam estoque (kit e produto sem controle de estoque não entram)'],
    ],
    colunas: [
      { chave: 'data', titulo: 'Data', tipo: 'data' },
      { chave: 'codigo', titulo: 'Código', tipo: 'texto' },
      { chave: 'produto', titulo: 'Produto', tipo: 'texto' },
      { chave: 'tipo', titulo: 'Tipo', tipo: 'texto' },
      { chave: 'descricao', titulo: 'Descrição', tipo: 'texto' },
      { chave: 'entrada', titulo: 'Entrada', tipo: 'quantidade', soma: true },
      { chave: 'saida', titulo: 'Saída', tipo: 'quantidade', soma: true },
      { chave: 'saldo', titulo: 'Saldo', tipo: 'quantidade' },
      { chave: 'custo', titulo: 'Custo médio (R$)', tipo: 'moeda' },
      { chave: 'valor', titulo: 'Valor (R$)', tipo: 'moeda' },
    ],
    linhas,
    agrupamentos: [
      { chave: 'item', titulo: 'Produto', ocultar: ['codigo', 'produto'] },
      SEM_AGRUPAR,
      { chave: 'tipo', titulo: 'Tipo' },
      { chave: 'data', titulo: 'Data' },
      { chave: 'categoria', titulo: 'Categoria' },
    ],
    destaques: [
      { rotulo: 'Movimentações', valor: linhas.length, tipo: 'inteiro' },
      { rotulo: 'Produtos movimentados', valor: produtos.size, tipo: 'inteiro' },
      { rotulo: 'Valor das entradas', valor: r2(valorEntradas), tipo: 'moeda', tom: 'entrada', detalhe: 'Compras pelo custo da compra; as demais pelo custo médio' },
      { rotulo: 'Valor das saídas', valor: r2(valorSaidas), tipo: 'moeda', tom: 'saida', detalhe: 'Pelo custo médio do momento de cada saída' },
    ],
    vazio: 'Nenhuma entrada ou saída de estoque no período.',
  };
}

/** Dia ISO + n dias */
function somarDias(iso: string, n: number) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * Giro de estoque: quantas vezes o estoque médio de cada produto saiu no período e por quantos dias ele dá (o tempo
 * médio de reposição), com estoque inicial, entradas, saídas e estoque final. Estoque médio = a média do saldo no fim
 * de cada dia do período (até hoje; negativo conta como zero). Giro = saídas ÷ estoque médio; dias de estoque = dias
 * do período ÷ giro.
 */
async function giroEstoque(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const fim = ate < c.hoje ? ate : c.hoje;
  const dias = de > fim ? 0 : diasEntre(de, fim) + 1;
  const [itens, depois, { rows }] = await Promise.all([
    itensDeEstoque(c.trx),
    somaDepoisDe(c.trx, ate),
    // Por produto e dia, desde o início do período (o que vem depois do fim entra no saldo inicial, de trás para a frente)
    sql<{ produtoId: string; gradeId: string | null; data: string; liquido: string; entradas: string; saidas: string; custoSaidas: string }>`
      select e.produto_id as "produtoId", e.grade_id as "gradeId", e.data::text as data,
             sum(e.quantidade) as liquido,
             coalesce(sum(e.quantidade) filter (where e.quantidade > 0), 0) as entradas,
             coalesce(-sum(e.quantidade) filter (where e.quantidade < 0), 0) as saidas,
             coalesce(sum(-e.quantidade * coalesce(e.custo_unitario, 0)) filter (where e.quantidade < 0), 0) as "custoSaidas"
      from estoque_extrato e
      where e.data >= ${de}::date
      group by e.produto_id, e.grade_id, e.data
      order by e.data`.execute(c.trx),
  ]);
  const porItem = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = chaveItem(r.produtoId, r.gradeId);
    if (itens.has(k)) porItem.set(k, [...(porItem.get(k) ?? []), r]);
  }

  const linhas: Linha[] = [];
  let custoSaidas = 0;
  let estoqueMedioValor = 0;
  let parados = 0;
  for (const [k, item] of itens) {
    const doItem = porItem.get(k) ?? [];
    const final = r3(item.estoque - (depois.get(k) ?? 0));
    const desdeInicio = doItem.reduce((s, r) => s + num(r.liquido), 0);
    const inicial = r3(item.estoque - desdeInicio);
    let entradas = 0;
    let saidas = 0;
    let custo = 0;
    // Saldo no fim de cada dia do período (até hoje): o médio é a média deles
    let saldo = inicial;
    let somaSaldos = 0;
    let i = 0;
    for (let n = 0; n < dias; n++) {
      const dia = somarDias(de, n);
      while (i < doItem.length && doItem[i].data <= dia) saldo += num(doItem[i++].liquido);
      somaSaldos += Math.max(0, saldo);
    }
    for (const r of doItem) {
      if (r.data > ate) break;
      entradas += num(r.entradas);
      saidas += num(r.saidas);
      custo += num(r.custoSaidas);
    }
    entradas = r3(entradas);
    saidas = r3(saidas);
    if (!inicial && !entradas && !saidas && !final) continue;
    const medio = dias ? r3(somaSaldos / dias) : 0;
    const giro = medio > 0 ? r2(saidas / medio) : null;
    custoSaidas += custo;
    estoqueMedioValor += medio * (item.custo ?? 0);
    if (medio > 0 && !saidas) parados++;
    linhas.push({
      codigo: item.codigo,
      produto: item.ativo ? item.nome : `${item.nome} (inativo)`,
      tipo: item.tipo,
      categoria: item.categoria,
      marca: item.marca,
      unidade: item.unidade,
      inicial,
      entradas,
      saidas,
      final,
      medio,
      giro: saidas ? giro : 0,
      dias: giro ? Math.round(dias / giro) : null,
    });
  }
  linhas.sort((a, b) => comparar(String(a.produto), String(b.produto)));
  const giroGeral = estoqueMedioValor > 0 ? r2(custoSaidas / estoqueMedioValor) : 0;

  return {
    chave,
    titulo,
    info: [
      ['Período', textoPeriodo(c.f)],
      ['Estoque médio', dias ? `Média do saldo no fim de cada dia (${dias} ${dias === 1 ? 'dia' : 'dias'}${fim < ate ? `, até ${dataBr(fim)}` : ''})` : 'O período ainda não começou'],
      ['Produtos', 'Os que controlam estoque (kit e produto sem controle de estoque não entram)'],
    ],
    colunas: [
      { chave: 'codigo', titulo: 'Código', tipo: 'texto' },
      { chave: 'produto', titulo: 'Produto', tipo: 'texto' },
      { chave: 'unidade', titulo: 'Un.', tipo: 'texto' },
      { chave: 'inicial', titulo: 'Estoque inicial', tipo: 'quantidade' },
      { chave: 'entradas', titulo: 'Entradas', tipo: 'quantidade', soma: true },
      { chave: 'saidas', titulo: 'Saídas', tipo: 'quantidade', soma: true },
      { chave: 'final', titulo: 'Estoque final', tipo: 'quantidade' },
      { chave: 'medio', titulo: 'Estoque médio', tipo: 'quantidade' },
      { chave: 'giro', titulo: 'Giro (vezes)', tipo: 'quantidade' },
      { chave: 'dias', titulo: 'Dias de estoque', tipo: 'inteiro' },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR, { chave: 'categoria', titulo: 'Categoria' }, { chave: 'tipo', titulo: 'Tipo' }, { chave: 'marca', titulo: 'Marca' }],
    destaques: [
      { rotulo: 'Custo das saídas', valor: r2(custoSaidas), tipo: 'moeda', tom: 'saida', detalhe: 'O que saiu do estoque, pelo custo de cada saída' },
      { rotulo: 'Estoque médio (custo)', valor: r2(estoqueMedioValor), tipo: 'moeda', detalhe: 'Estoque médio × custo médio de hoje' },
      { rotulo: 'Giro do estoque', valor: giroGeral, tipo: 'quantidade', sufixo: ' vezes', detalhe: 'Custo das saídas ÷ estoque médio' },
      {
        rotulo: 'Dias de estoque',
        valor: giroGeral > 0 ? Math.round(dias / giroGeral) : 0,
        tipo: 'quantidade',
        sufixo: ' dias',
        detalhe:
          giroGeral > 0
            ? 'Quanto o estoque médio dura no ritmo de saída do período'
            : estoqueMedioValor > 0
              ? 'Nenhuma saída com custo no período'
              : 'Sem estoque com custo no período',
      },
      { rotulo: 'Sem saída no período', valor: parados, tipo: 'inteiro', tom: 'alerta', detalhe: 'Produtos com estoque e nenhuma saída' },
    ],
    vazio: 'Nenhum produto com estoque ou movimentação no período.',
  };
}

/* ============================== Catálogo ============================== */

/** Os relatórios de Estoque (a Curva ABC está em vendas.ts): chave = endereço da tela; título = nome no catálogo */
export const RELATORIOS_ESTOQUE: { chave: string; titulo: string; gerar: Gerador }[] = [
  { chave: 'posicao-de-estoque', titulo: 'Posição de estoque', gerar: posicaoEstoque },
  { chave: 'giro-de-estoque', titulo: 'Giro de estoque', gerar: giroEstoque },
  { chave: 'historico-de-movimentacoes', titulo: 'Histórico de movimentações', gerar: historicoMovimentacoes },
];

/** Gera o relatório de Estoque `chave` (hoje = data de Brasília) */
export async function gerarRelatorioEstoque(trx: Trx, chave: string, f: FiltroRelatorio, hoje = hojeBrasilia()): Promise<Relatorio> {
  const def = RELATORIOS_ESTOQUE.find((r) => r.chave === chave);
  if (!def) throw naoEncontrado('Relatório não encontrado');
  return def.gerar({ trx, f, hoje }, def.chave, def.titulo);
}
