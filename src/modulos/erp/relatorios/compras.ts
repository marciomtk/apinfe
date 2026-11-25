import type { Trx } from '../../../db/contexto.js';
import { naoEncontrado } from '../../../core/erros.js';
import { hojeBrasilia } from './calendario.js';
import { mesesEntre } from './dre.js';
import {
  comparar,
  dividir,
  exigirPeriodo,
  NAO_INFORMADO,
  nomesPessoas,
  num,
  r2,
  r3,
  SEM_AGRUPAR,
  soma,
  textoPeriodo,
  type Ctx,
  type FiltroRelatorio,
  type Gerador,
  type Linha,
  type Relatorio,
} from './base.js';

/*
 * Relatórios de Compras, no formato da base (relatorios/base.ts). Entram só as compras (cotações, pedidos e
 * canceladas não), pela data da compra. Valor bruto = quantidade × valor unitário dos itens; desconto da compra;
 * frete e outros = frete, seguro, impostos e outras despesas da compra; valor líquido = o total da compra
 * (bruto − desconto + frete e outros). Por item, desconto e frete e outros são rateados pelo valor do item.
 * Brinde/bonificação entra com o valor da nota (mesmo sem ser cobrado), como na tela da compra.
 */

const FINALIDADE: Record<string, string> = {
  revenda: 'Revenda',
  'materia-prima': 'Matéria-prima',
  'uso-consumo': 'Uso e consumo',
  brinde: 'Brinde/bonificação',
  ativo: 'Ativo imobilizado',
  outros: 'Outros',
};
/** Item sem finalidade segue a natureza da compra; sem natureza, revenda (como na tela da compra) */
const FINALIDADE_DA_NATUREZA: Record<string, string> = { comercializacao: 'revenda', industrializacao: 'materia-prima', 'uso-consumo': 'uso-consumo', ativo: 'ativo', outros: 'outros' };
const SEM_CATEGORIA = 'Sem categoria';

type ItemDados = { produtoId?: string; nome?: string; quantidade?: number; valorUnitario?: number; finalidade?: string };
type DadosCompra = { itens?: ItemDados[]; desconto?: number; descontoTipo?: 'valor' | 'percentual'; categoriaId?: string; natureza?: string };

interface ItemCompra {
  produtoId: string | null;
  nome: string;
  finalidade: string;
  quantidade: number;
  unitario: number;
  bruto: number;
  desconto: number;
  adicionais: number;
  liquido: number;
}
interface Compra {
  rotulo: string;
  data: string;
  nf: string;
  fornecedor: string;
  categoria: string;
  bruto: number;
  desconto: number;
  adicionais: number;
  liquido: number;
  itens: ItemCompra[];
}

/** Compras do período, com os itens e os valores rateados */
async function carregarCompras(trx: Trx, f: { de: string; ate: string }): Promise<Compra[]> {
  const linhas = await trx
    .selectFrom('compras')
    .select(['numero', 'fornecedorId', 'fornecedorNome', 'nf', 'dataCompra', 'total', 'dados'])
    .where('movimento', '=', 'compra')
    .where('dataCompra', '>=', f.de)
    .where('dataCompra', '<=', f.ate)
    .orderBy('dataCompra')
    .orderBy('numero')
    .execute();
  const [pessoas, categorias] = await Promise.all([nomesPessoas(trx, linhas.map((l) => l.fornecedorId)), trx.selectFrom('categoriasFinanceiras').select(['id', 'nome']).execute()]);
  const nomeCategoria = new Map(categorias.map((c) => [c.id, c.nome]));
  return linhas.map((l) => {
    const d = l.dados as DadosCompra;
    const padrao = FINALIDADE_DA_NATUREZA[d.natureza ?? ''] ?? 'revenda';
    const brutos = (d.itens ?? []).map((i) => {
      const quantidade = num(i.quantidade);
      const unitario = num(i.valorUnitario);
      return { produtoId: i.produtoId ?? null, nome: i.nome?.trim() || 'Produto', finalidade: FINALIDADE[i.finalidade || padrao] ?? FINALIDADE.outros, quantidade, unitario, bruto: r2(quantidade * unitario) };
    });
    const bruto = r2(brutos.reduce((s, i) => s + i.bruto, 0));
    const desconto = r2(Math.min(bruto, Math.max(0, d.descontoTipo === 'percentual' ? (bruto * num(d.desconto)) / 100 : num(d.desconto))));
    const liquido = num(l.total);
    // Frete, seguro, impostos e outras despesas: o que o total tem além dos produtos com desconto
    const adicionais = r2(liquido - bruto + desconto);
    const pesos = brutos.map((i) => (bruto > 0 ? i.bruto / bruto : 1 / Math.max(1, brutos.length)));
    const [descontos, extras, liquidos] = [dividir(desconto, pesos), dividir(adicionais, pesos), dividir(liquido, pesos)];
    return {
      rotulo: `nº ${l.numero}`,
      data: String(l.dataCompra),
      nf: l.nf || '',
      fornecedor: (l.fornecedorId && pessoas.get(l.fornecedorId)) || l.fornecedorNome || NAO_INFORMADO,
      categoria: (d.categoriaId && nomeCategoria.get(d.categoriaId)) || SEM_CATEGORIA,
      bruto,
      desconto,
      adicionais,
      liquido,
      itens: brutos.map((i, k) => ({ ...i, desconto: descontos[k] ?? 0, adicionais: extras[k] ?? 0, liquido: liquidos[k] ?? 0 })),
    };
  });
}

const infoCompras = (c: Ctx): [string, string][] => [['Período (data da compra)', textoPeriodo(c.f)]];

/** Gráfico de compras por mês: quantidade, bruto, descontos, frete e outros e líquido de cada mês */
async function comprasPorMes(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const compras = await carregarCompras(c.trx, { de, ate });
  const porMes = new Map(mesesEntre(de, ate).map((m) => [m, { mes: m, compras: 0, bruto: 0, desconto: 0, adicionais: 0, liquido: 0 }]));
  for (const x of compras) {
    const l = porMes.get(x.data.slice(0, 7));
    if (!l) continue;
    l.compras += 1;
    l.bruto = r2(l.bruto + x.bruto);
    l.desconto = r2(l.desconto + x.desconto);
    l.adicionais = r2(l.adicionais + x.adicionais);
    l.liquido = r2(l.liquido + x.liquido);
  }
  const linhas = [...porMes.values()];
  return {
    chave,
    titulo,
    info: infoCompras(c),
    colunas: [
      { chave: 'mes', titulo: 'Mês', tipo: 'mes' },
      { chave: 'compras', titulo: 'Compras', tipo: 'inteiro', soma: true },
      { chave: 'bruto', titulo: 'Valor bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'desconto', titulo: 'Descontos (R$)', tipo: 'moeda', soma: true },
      { chave: 'adicionais', titulo: 'Frete e outros (R$)', tipo: 'moeda', soma: true },
      { chave: 'liquido', titulo: 'Valor líquido (R$)', tipo: 'moeda', soma: true },
    ],
    linhas: compras.length ? linhas : [],
    agrupamentos: [SEM_AGRUPAR],
    destaques: [
      { rotulo: 'Compras', valor: compras.length, tipo: 'inteiro' },
      { rotulo: 'Valor bruto', valor: soma(linhas, 'bruto'), tipo: 'moeda' },
      { rotulo: 'Descontos', valor: soma(linhas, 'desconto'), tipo: 'moeda' },
      { rotulo: 'Frete e outros', valor: soma(linhas, 'adicionais'), tipo: 'moeda' },
      { rotulo: 'Valor líquido', valor: soma(linhas, 'liquido'), tipo: 'moeda', tom: 'saida' },
    ],
    grafico: {
      tipo: 'colunas',
      eixo: 'mes',
      alternar: true,
      series: [
        { chave: 'bruto', titulo: 'Valor bruto' },
        { chave: 'liquido', titulo: 'Valor líquido' },
      ],
    },
    vazio: 'Nenhuma compra no período.',
  };
}

/** Relação detalhada das compras: cada compra com fornecedor, NF, itens e valores */
async function relacaoCompras(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const compras = await carregarCompras(c.trx, { de, ate });
  const linhas: Linha[] = compras.map((x) => ({
    data: x.data,
    compra: x.rotulo,
    nf: x.nf,
    fornecedor: x.fornecedor,
    categoria: x.categoria,
    itens: x.itens.length,
    quantidade: r3(x.itens.reduce((s, i) => s + i.quantidade, 0)),
    bruto: x.bruto,
    desconto: x.desconto,
    adicionais: x.adicionais,
    liquido: x.liquido,
  }));
  return {
    chave,
    titulo,
    info: infoCompras(c),
    colunas: [
      { chave: 'data', titulo: 'Data', tipo: 'data' },
      { chave: 'compra', titulo: 'Compra', tipo: 'texto' },
      { chave: 'nf', titulo: 'NF', tipo: 'texto' },
      { chave: 'fornecedor', titulo: 'Fornecedor', tipo: 'texto' },
      { chave: 'categoria', titulo: 'Categoria financeira', tipo: 'texto' },
      { chave: 'itens', titulo: 'Itens', tipo: 'inteiro', soma: true },
      { chave: 'quantidade', titulo: 'Quantidade', tipo: 'quantidade', soma: true },
      { chave: 'bruto', titulo: 'Valor bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'desconto', titulo: 'Desconto (R$)', tipo: 'moeda', soma: true },
      { chave: 'adicionais', titulo: 'Frete e outros (R$)', tipo: 'moeda', soma: true },
      { chave: 'liquido', titulo: 'Valor líquido (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR, { chave: 'fornecedor', titulo: 'Fornecedor' }, { chave: 'categoria', titulo: 'Categoria financeira' }, { chave: 'data', titulo: 'Mês', mes: true }],
    destaques: [
      { rotulo: 'Compras', valor: linhas.length, tipo: 'inteiro' },
      { rotulo: 'Fornecedores', valor: new Set(linhas.map((l) => l.fornecedor)).size, tipo: 'inteiro' },
      { rotulo: 'Valor bruto', valor: soma(linhas, 'bruto'), tipo: 'moeda' },
      { rotulo: 'Valor líquido', valor: soma(linhas, 'liquido'), tipo: 'moeda', tom: 'saida' },
    ],
    vazio: 'Nenhuma compra no período.',
  };
}

/** Relação detalhada dos produtos comprados: cada item de cada compra, com o desconto e o frete rateados */
async function produtosComprados(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const compras = await carregarCompras(c.trx, { de, ate });
  const linhas: Linha[] = compras.flatMap((x) =>
    x.itens.map((i) => ({
      data: x.data,
      compra: x.rotulo,
      fornecedor: x.fornecedor,
      produto: i.nome,
      finalidade: i.finalidade,
      quantidade: i.quantidade,
      unitario: i.unitario,
      bruto: i.bruto,
      desconto: i.desconto,
      adicionais: i.adicionais,
      liquido: i.liquido,
    })),
  );
  return {
    chave,
    titulo,
    info: infoCompras(c),
    colunas: [
      { chave: 'data', titulo: 'Data', tipo: 'data' },
      { chave: 'compra', titulo: 'Compra', tipo: 'texto' },
      { chave: 'fornecedor', titulo: 'Fornecedor', tipo: 'texto' },
      { chave: 'produto', titulo: 'Produto', tipo: 'texto' },
      { chave: 'finalidade', titulo: 'Finalidade', tipo: 'texto' },
      { chave: 'quantidade', titulo: 'Quantidade', tipo: 'quantidade', soma: true },
      { chave: 'unitario', titulo: 'Valor unitário (R$)', tipo: 'moeda' },
      { chave: 'bruto', titulo: 'Valor bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'desconto', titulo: 'Desconto (R$)', tipo: 'moeda', soma: true },
      { chave: 'adicionais', titulo: 'Frete e outros (R$)', tipo: 'moeda', soma: true },
      { chave: 'liquido', titulo: 'Valor líquido (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR, { chave: 'produto', titulo: 'Produto' }, { chave: 'fornecedor', titulo: 'Fornecedor' }, { chave: 'finalidade', titulo: 'Finalidade' }, { chave: 'data', titulo: 'Mês', mes: true }],
    destaques: [
      { rotulo: 'Quantidade comprada', valor: r3(linhas.reduce((s, l) => s + num(l.quantidade), 0)), tipo: 'quantidade' },
      { rotulo: 'Produtos diferentes', valor: new Set(linhas.map((l) => l.produto)).size, tipo: 'inteiro' },
      { rotulo: 'Valor bruto', valor: soma(linhas, 'bruto'), tipo: 'moeda' },
      { rotulo: 'Descontos', valor: soma(linhas, 'desconto'), tipo: 'moeda' },
      { rotulo: 'Valor líquido', valor: soma(linhas, 'liquido'), tipo: 'moeda', tom: 'saida' },
    ],
    vazio: 'Nenhum produto comprado no período.',
  };
}

/**
 * Compras por categoria financeira e produto: o que foi comprado em cada categoria (a da conta a pagar da compra),
 * produto a produto, e o gráfico com o valor bruto de cada mês
 */
async function porCategoriaProduto(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const compras = await carregarCompras(c.trx, { de, ate });
  const acc = new Map<string, { categoria: string; produto: string; finalidade: string; quantidade: number; bruto: number; liquido: number }>();
  for (const x of compras)
    for (const i of x.itens) {
      const k = `${x.categoria}\u0000${i.produtoId ?? i.nome}\u0000${i.finalidade}`;
      const a = acc.get(k) ?? { categoria: x.categoria, produto: i.nome, finalidade: i.finalidade, quantidade: 0, bruto: 0, liquido: 0 };
      a.quantidade = r3(a.quantidade + i.quantidade);
      a.bruto = r2(a.bruto + i.bruto);
      a.liquido = r2(a.liquido + i.liquido);
      acc.set(k, a);
    }
  const linhas: Linha[] = [...acc.values()].sort((a, b) => comparar(a.categoria, b.categoria) || b.bruto - a.bruto || comparar(a.produto, b.produto));
  const meses = new Map(mesesEntre(de, ate).map((m) => [m, { mes: m, bruto: 0 }]));
  for (const x of compras) {
    const m = meses.get(x.data.slice(0, 7));
    if (m) m.bruto = r2(m.bruto + x.bruto);
  }
  return {
    chave,
    titulo,
    info: infoCompras(c),
    colunas: [
      { chave: 'categoria', titulo: 'Categoria financeira', tipo: 'texto' },
      { chave: 'produto', titulo: 'Produto', tipo: 'texto' },
      { chave: 'finalidade', titulo: 'Finalidade', tipo: 'texto' },
      { chave: 'quantidade', titulo: 'Quantidade', tipo: 'quantidade', soma: true },
      { chave: 'bruto', titulo: 'Valor bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'liquido', titulo: 'Valor líquido (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [{ chave: 'categoria', titulo: 'Categoria financeira' }, { chave: 'finalidade', titulo: 'Finalidade' }, SEM_AGRUPAR],
    destaques: [
      { rotulo: 'Compras', valor: compras.length, tipo: 'inteiro' },
      { rotulo: 'Categorias', valor: new Set(linhas.map((l) => l.categoria)).size, tipo: 'inteiro' },
      { rotulo: 'Valor bruto', valor: soma(linhas, 'bruto'), tipo: 'moeda' },
      { rotulo: 'Valor líquido', valor: soma(linhas, 'liquido'), tipo: 'moeda', tom: 'saida' },
    ],
    grafico: { tipo: 'colunas', eixo: 'mes', series: [{ chave: 'bruto', titulo: 'Valor bruto' }], linhas: [...meses.values()] },
    vazio: 'Nenhuma compra no período.',
  };
}

/* ============================== Catálogo ============================== */

/** Os relatórios de Compras: chave = endereço da tela; título = nome no catálogo */
export const RELATORIOS_COMPRAS: { chave: string; titulo: string; gerar: Gerador }[] = [
  { chave: 'compras-por-categoria-financeira-e-produto', titulo: 'Compras por categoria financeira e produto', gerar: porCategoriaProduto },
  { chave: 'grafico-de-compras-por-mes', titulo: 'Gráfico de compras por mês', gerar: comprasPorMes },
  { chave: 'relacao-detalhada-das-compras', titulo: 'Relação detalhada das compras', gerar: relacaoCompras },
  { chave: 'relacao-detalhada-dos-produtos-comprados', titulo: 'Relação detalhada dos produtos comprados', gerar: produtosComprados },
];

/** Gera o relatório de Compras `chave` com os filtros */
export async function gerarRelatorioCompras(trx: Trx, chave: string, f: FiltroRelatorio, hoje = hojeBrasilia()): Promise<Relatorio> {
  const def = RELATORIOS_COMPRAS.find((r) => r.chave === chave);
  if (!def) throw naoEncontrado('Relatório não encontrado');
  return def.gerar({ trx, f, hoje }, def.chave, def.titulo);
}
