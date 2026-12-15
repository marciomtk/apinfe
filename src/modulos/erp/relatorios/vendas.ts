import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { naoEncontrado } from '../../../core/erros.js';
import { hojeBrasilia, somarDias } from './calendario.js';
import { mesesEntre } from './dre.js';
import {
  brl,
  comparar,
  dataBr,
  diasEntre,
  dividir,
  exigirPeriodo,
  lotes,
  mascaraDocumento,
  mascaraTelefone,
  NAO_INFORMADO,
  nomesPessoas,
  num,
  r2,
  r3,
  SEM_AGRUPAR,
  soma,
  textoPeriodo,
  type Ctx,
  type Destaque,
  type FiltroRelatorio,
  type Gerador,
  type Linha,
  type Relatorio,
} from './base.js';
import { carregarParcelas, saldoParcela } from './financeiro.js';
import { custosServicos, custosUnitarios } from '../estoque/custos.js';

/*
 * Relatórios de Vendas (e a Curva ABC do Estoque), no formato da base (relatorios/base.ts).
 *
 * Venda = venda da frente de caixa (PDV), pela data da venda em Brasília (NFC-e cancelada não entra), ou OS concluída
 * com conta a receber, pela data de conclusão (a concluída sem gerar financeiro — garantia, cortesia — não é venda).
 * Valores: bruto = quantidade × preço dos itens; desconto e acréscimo da venda; líquido = o total da venda
 * (bruto − desconto + acréscimo). Por item, desconto e líquido são rateados na proporção do valor bruto do item.
 * Vendedor: no PDV, o da venda; na OS, o responsável de cada item (como nas comissões).
 */

const SEM_VENDEDOR = 'Sem vendedor';
const CONSUMIDOR = 'Consumidor não informado';

type TipoItem = 'produto' | 'servico';
interface ItemVenda {
  tipo: TipoItem;
  /** Produto (com a linha da grade) ou serviço; serviço sem cadastro: pela descrição */
  chave: string;
  produtoId: string | null;
  gradeId: string | null;
  servicoId: string | null;
  nome: string;
  vendedor: string;
  quantidade: number;
  unitario: number;
  bruto: number;
  desconto: number;
  liquido: number;
  /** Custo unitário gravado na venda (0096); só com `comCusto` */
  custo: number | null;
  custoTotal: number;
  /** Sem custo gravado (venda de antes da 0096): o custo de hoje */
  estimado: boolean;
}
interface Venda {
  id: string;
  origem: 'pdv' | 'os';
  numero: number;
  rotulo: string;
  data: string;
  clienteId: string | null;
  cliente: string;
  /** Vendedor da venda (OS: os responsáveis dos itens) */
  vendedor: string;
  bruto: number;
  desconto: number;
  acrescimo: number;
  liquido: number;
  receitaId: string | null;
  itens: ItemVenda[];
}

type ItemPdv = { produtoId?: string; gradeId?: string | null; nome?: string; quantidade?: number; valor?: number; custo?: number };
type DadosPdv = { itens?: ItemPdv[]; desconto?: number; acrescimo?: number; cliente?: string; vendedorId?: string; vendedor?: string };
type ItemOs = {
  produtoId?: string;
  gradeId?: string | null;
  servicoId?: string;
  descricao?: string;
  quantidade?: number;
  valorUnitario?: number;
  responsavelId?: string;
  responsavel?: string;
  custo?: number;
};
/** Custo gravado no item (número), ou null para calcular (venda de antes de gravar o custo) */
const custoGravado = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export type DadosOs = { servicos?: ItemOs[]; produtos?: ItemOs[]; desconto?: number; descontoTipo?: 'valor' | 'percentual'; clienteNome?: string; responsavel?: string };

const dataBrasilia = (d: Date) => new Date(d.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
const rotuloPdv = (n: number) => `PDV nº ${String(n).padStart(6, '0')}`;
const rotuloOs = (n: number) => `OS nº ${n}`;
const TIPO_ITEM: Record<TipoItem, string> = { produto: 'Produto', servico: 'Serviço' };
const ORIGEM: Record<string, string> = { todas: 'PDV e ordens de serviço', pdv: 'Frente de caixa (PDV)', os: 'Ordens de serviço' };

/** Bruto, desconto e líquido da OS (desconto em valor ou %; nunca maior que o bruto) */
export function totaisOs(d: DadosOs) {
  const bruto = r2([...(d.servicos ?? []), ...(d.produtos ?? [])].reduce((s, i) => s + num(i.quantidade) * num(i.valorUnitario), 0));
  const desconto = r2(Math.min(bruto, Math.max(0, d.descontoTipo === 'percentual' ? (bruto * num(d.desconto)) / 100 : num(d.desconto))));
  return { bruto, desconto, liquido: r2(bruto - desconto) };
}

/** Rateia o desconto e o líquido da venda entre os itens, pelo valor bruto de cada um */
function ratear(itens: Omit<ItemVenda, 'desconto' | 'liquido' | 'custoTotal' | 'estimado'>[], bruto: number, desconto: number, liquido: number): ItemVenda[] {
  if (!itens.length) return [];
  const pesos = itens.map((i) => (bruto > 0 ? i.bruto / bruto : 1 / itens.length));
  const descontos = dividir(desconto, pesos);
  const liquidos = dividir(liquido, pesos);
  return itens.map((i, k) => ({ ...i, desconto: descontos[k], liquido: liquidos[k], custoTotal: i.custo === null ? 0 : r2(i.custo * i.quantidade), estimado: false }));
}

/**
 * Vendas do período (PDV e/ou OS concluídas com conta a receber), com os itens. `comCusto`: o custo de cada item —
 * o gravado na venda; sem ele (venda de antes de gravar o custo), o de hoje, marcado como estimado.
 */
export async function carregarVendas(trx: Trx, f: { de: string; ate: string; origem?: FiltroRelatorio['origem']; comCusto?: boolean }): Promise<Venda[]> {
  const comPdv = f.origem !== 'os';
  const comOs = f.origem !== 'pdv';
  const [vendasPdv, ordens, usuarios] = await Promise.all([
    comPdv
      ? trx
          .selectFrom('vendasPdv')
          .select(['id', 'numero', 'clienteId', 'total', 'receitaId', 'criadoEm', 'dados'])
          .where('criadoEm', '>=', new Date(`${f.de}T00:00:00-03:00`))
          .where('criadoEm', '<', new Date(`${somarDias(f.ate, 1)}T00:00:00-03:00`))
          .where('nfce', '<>', 'cancelada')
          .execute()
      : Promise.resolve([]),
    comOs
      ? trx
          .selectFrom('ordensServico')
          .select(['id', 'numero', 'clienteId', 'dataConclusao', 'receitaId', 'dados'])
          .where('situacao', '=', 'concluida')
          .where('dataConclusao', '>=', f.de)
          .where('dataConclusao', '<=', f.ate)
          .where('receitaId', 'is not', null)
          .execute()
      : Promise.resolve([]),
    trx.selectFrom('usuarios').select(['id', 'nome']).execute(),
  ]);
  const nomeUsuario = new Map(usuarios.map((u) => [u.id, u.nome]));
  const pessoas = await nomesPessoas(trx, [...vendasPdv.map((v) => v.clienteId), ...ordens.map((o) => o.clienteId)]);
  const vendas: Venda[] = [];

  for (const v of vendasPdv) {
    const d = v.dados as DadosPdv;
    const vendedor = (d.vendedorId && nomeUsuario.get(d.vendedorId)) || d.vendedor?.trim() || SEM_VENDEDOR;
    const brutos = (d.itens ?? []).map((i) => {
      const quantidade = num(i.quantidade);
      const unitario = num(i.valor);
      return {
        tipo: 'produto' as const,
        chave: `${i.produtoId ?? ''}|${i.gradeId ?? ''}`,
        produtoId: i.produtoId ?? null,
        gradeId: i.gradeId ?? null,
        servicoId: null,
        nome: i.nome?.trim() || 'Produto',
        vendedor,
        quantidade,
        unitario,
        bruto: r2(quantidade * unitario),
        custo: custoGravado(i.custo),
      };
    });
    const bruto = r2(brutos.reduce((s, i) => s + i.bruto, 0));
    const desconto = num(d.desconto);
    const liquido = num(v.total);
    vendas.push({
      id: v.id,
      origem: 'pdv',
      numero: v.numero,
      rotulo: rotuloPdv(v.numero),
      data: dataBrasilia(v.criadoEm),
      clienteId: v.clienteId,
      cliente: (v.clienteId && pessoas.get(v.clienteId)) || d.cliente?.trim() || CONSUMIDOR,
      vendedor,
      bruto,
      desconto,
      acrescimo: num(d.acrescimo),
      liquido,
      receitaId: v.receitaId,
      itens: ratear(brutos, bruto, desconto, liquido),
    });
  }

  for (const o of ordens) {
    const d = o.dados as DadosOs;
    const vendedorDe = (i: ItemOs) => (i.responsavelId && nomeUsuario.get(i.responsavelId)) || i.responsavel?.trim() || d.responsavel?.trim() || SEM_VENDEDOR;
    const item = (i: ItemOs, tipo: TipoItem) => {
      const quantidade = num(i.quantidade);
      const unitario = num(i.valorUnitario);
      const nome = i.descricao?.trim() || TIPO_ITEM[tipo];
      return {
        tipo,
        chave: tipo === 'servico' ? i.servicoId || `desc:${nome.toLowerCase()}` : `${i.produtoId ?? ''}|${i.gradeId ?? ''}`,
        produtoId: tipo === 'produto' ? (i.produtoId ?? null) : null,
        gradeId: tipo === 'produto' ? (i.gradeId ?? null) : null,
        servicoId: tipo === 'servico' ? (i.servicoId ?? null) : null,
        nome,
        vendedor: vendedorDe(i),
        quantidade,
        unitario,
        bruto: r2(quantidade * unitario),
        custo: custoGravado(i.custo),
      };
    };
    const brutos = [...(d.servicos ?? []).map((i) => item(i, 'servico')), ...(d.produtos ?? []).map((i) => item(i, 'produto'))];
    const { bruto, desconto, liquido } = totaisOs(d);
    vendas.push({
      id: o.id,
      origem: 'os',
      numero: o.numero,
      rotulo: rotuloOs(o.numero),
      data: String(o.dataConclusao),
      clienteId: o.clienteId,
      cliente: (o.clienteId && pessoas.get(o.clienteId)) || d.clienteNome?.trim() || NAO_INFORMADO,
      vendedor: [...new Set(brutos.map((i) => i.vendedor))].join(', ') || SEM_VENDEDOR,
      bruto,
      desconto,
      acrescimo: 0,
      liquido,
      receitaId: o.receitaId,
      itens: ratear(brutos, bruto, desconto, liquido),
    });
  }
  if (f.comCusto) await completarCustos(trx, vendas);
  return vendas.sort((a, b) => a.data.localeCompare(b.data) || a.origem.localeCompare(b.origem) || a.numero - b.numero);
}

/** Itens sem custo gravado (vendas de antes de gravar o custo): o custo de hoje, marcado como estimado */
async function completarCustos(trx: Trx, vendas: Venda[]) {
  const pendentes = vendas.flatMap((v) => v.itens.filter((i) => i.custo === null));
  if (!pendentes.length) return;
  const produtos = pendentes.filter((i) => i.tipo === 'produto' && i.produtoId);
  const custos = await custosUnitarios(
    trx,
    produtos.map((i) => ({ produtoId: i.produtoId!, gradeId: i.gradeId, quantidade: i.quantidade })),
  );
  produtos.forEach((i, k) => (i.custo = custos[k] ?? 0));
  const cadastro = await custosServicos(trx, pendentes.filter((i) => i.tipo === 'servico' && i.servicoId).map((i) => i.servicoId!));
  for (const i of pendentes) {
    if (i.custo === null) i.custo = i.servicoId ? (cadastro.get(i.servicoId) ?? 0) : 0;
    i.custoTotal = r2(i.custo * i.quantidade);
    i.estimado = true;
  }
}

/** Cliente padrão do PDV ("CONSUMIDOR NÃO INFORMADO"): fora dos rankings de clientes */
export async function clientePadrao(trx: Trx) {
  return (await trx.selectFrom('configuracaoPdv').select('clientePadraoId').executeTakeFirst())?.clientePadraoId ?? null;
}

const infoVendas = (c: Ctx, data = 'data da venda'): [string, string][] => [
  [`Período (${data})`, textoPeriodo(c.f)],
  ['Vendas', ORIGEM[c.f.origem ?? 'todas']],
];

function destaquesVendas(vendas: Venda[]): Destaque[] {
  const liquido = r2(vendas.reduce((s, v) => s + v.liquido, 0));
  return [
    { rotulo: 'Vendas', valor: vendas.length, tipo: 'inteiro' },
    { rotulo: 'Valor bruto', valor: r2(vendas.reduce((s, v) => s + v.bruto, 0)), tipo: 'moeda' },
    { rotulo: 'Descontos', valor: r2(vendas.reduce((s, v) => s + v.desconto, 0)), tipo: 'moeda' },
    { rotulo: 'Valor líquido', valor: liquido, tipo: 'moeda', tom: 'entrada' },
    { rotulo: 'Ticket médio', valor: vendas.length ? r2(liquido / vendas.length) : 0, tipo: 'moeda' },
  ];
}

/** Itens de todas as vendas, com os dados da venda ao lado */
const itensDe = (vendas: Venda[], tipo?: TipoItem) => vendas.flatMap((v) => v.itens.filter((i) => !tipo || i.tipo === tipo).map((i) => ({ v, i })));

/* ============================== Relatórios ============================== */

/** Total de vendas por mês: quantidade, bruto, descontos, acréscimos, líquido e ticket médio de cada mês */
async function totalPorMes(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const vendas = await carregarVendas(c.trx, { de, ate, origem: c.f.origem });
  const porMes = new Map(mesesEntre(de, ate).map((m) => [m, { mes: m, vendas: 0, bruto: 0, desconto: 0, acrescimo: 0, liquido: 0, ticket: 0 }]));
  for (const v of vendas) {
    const l = porMes.get(v.data.slice(0, 7));
    if (!l) continue;
    l.vendas += 1;
    l.bruto = r2(l.bruto + v.bruto);
    l.desconto = r2(l.desconto + v.desconto);
    l.acrescimo = r2(l.acrescimo + v.acrescimo);
    l.liquido = r2(l.liquido + v.liquido);
  }
  for (const l of porMes.values()) l.ticket = l.vendas ? r2(l.liquido / l.vendas) : 0;
  return {
    chave,
    titulo,
    info: infoVendas(c),
    colunas: [
      { chave: 'mes', titulo: 'Mês', tipo: 'mes' },
      { chave: 'vendas', titulo: 'Vendas', tipo: 'inteiro', soma: true },
      { chave: 'bruto', titulo: 'Valor bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'desconto', titulo: 'Descontos (R$)', tipo: 'moeda', soma: true },
      { chave: 'acrescimo', titulo: 'Acréscimos (R$)', tipo: 'moeda', soma: true },
      { chave: 'liquido', titulo: 'Valor líquido (R$)', tipo: 'moeda', soma: true },
      { chave: 'ticket', titulo: 'Ticket médio (R$)', tipo: 'moeda' },
    ],
    linhas: vendas.length ? [...porMes.values()] : [],
    agrupamentos: [SEM_AGRUPAR],
    destaques: destaquesVendas(vendas),
    grafico: {
      tipo: 'colunas',
      eixo: 'mes',
      alternar: true,
      series: [
        { chave: 'liquido', titulo: 'Valor líquido' },
        { chave: 'bruto', titulo: 'Valor bruto' },
        { chave: 'desconto', titulo: 'Descontos' },
        { chave: 'vendas', titulo: 'Quantidade de vendas' },
        { chave: 'ticket', titulo: 'Ticket médio' },
      ],
    },
    vazio: 'Nenhuma venda no período.',
  };
}

/** Relação detalhada das vendas: cada venda com cliente, vendedor e valores */
async function relacaoVendas(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const vendas = await carregarVendas(c.trx, { de, ate, origem: c.f.origem });
  return {
    chave,
    titulo,
    info: infoVendas(c),
    colunas: [
      { chave: 'data', titulo: 'Data', tipo: 'data' },
      { chave: 'venda', titulo: 'Venda', tipo: 'texto' },
      { chave: 'origem', titulo: 'Origem', tipo: 'texto' },
      { chave: 'cliente', titulo: 'Cliente', tipo: 'texto' },
      { chave: 'vendedor', titulo: 'Vendedor', tipo: 'texto' },
      { chave: 'bruto', titulo: 'Valor bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'desconto', titulo: 'Desconto (R$)', tipo: 'moeda', soma: true },
      { chave: 'acrescimo', titulo: 'Acréscimo (R$)', tipo: 'moeda', soma: true },
      { chave: 'liquido', titulo: 'Valor líquido (R$)', tipo: 'moeda', soma: true },
    ],
    linhas: vendas.map((v) => ({
      data: v.data,
      venda: v.rotulo,
      origem: v.origem === 'pdv' ? 'PDV' : 'OS',
      cliente: v.cliente,
      vendedor: v.vendedor,
      bruto: v.bruto,
      desconto: v.desconto,
      acrescimo: v.acrescimo,
      liquido: v.liquido,
    })),
    agrupamentos: [
      SEM_AGRUPAR,
      { chave: 'cliente', titulo: 'Cliente' },
      { chave: 'vendedor', titulo: 'Vendedor' },
      { chave: 'origem', titulo: 'Origem' },
      { chave: 'data', titulo: 'Mês', mes: true },
    ],
    destaques: destaquesVendas(vendas),
    vazio: 'Nenhuma venda no período.',
  };
}

/** Relação detalhada de produtos vendidos: cada produto de cada venda (PDV e OS) */
async function produtosVendidos(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const itens = itensDe(await carregarVendas(c.trx, { de, ate, origem: c.f.origem }), 'produto');
  const linhas: Linha[] = itens.map(({ v, i }) => ({
    data: v.data,
    venda: v.rotulo,
    cliente: v.cliente,
    produto: i.nome,
    quantidade: i.quantidade,
    unitario: i.unitario,
    bruto: i.bruto,
    desconto: i.desconto,
    liquido: i.liquido,
  }));
  return {
    chave,
    titulo,
    info: infoVendas(c),
    colunas: [
      { chave: 'data', titulo: 'Data', tipo: 'data' },
      { chave: 'venda', titulo: 'Venda', tipo: 'texto' },
      { chave: 'cliente', titulo: 'Cliente', tipo: 'texto' },
      { chave: 'produto', titulo: 'Produto', tipo: 'texto' },
      { chave: 'quantidade', titulo: 'Quantidade', tipo: 'quantidade', soma: true },
      { chave: 'unitario', titulo: 'Valor unitário (R$)', tipo: 'moeda' },
      { chave: 'bruto', titulo: 'Valor bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'desconto', titulo: 'Desconto (R$)', tipo: 'moeda', soma: true },
      { chave: 'liquido', titulo: 'Valor líquido (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR, { chave: 'produto', titulo: 'Produto' }, { chave: 'cliente', titulo: 'Cliente' }, { chave: 'venda', titulo: 'Venda' }, { chave: 'data', titulo: 'Mês', mes: true }],
    destaques: [
      { rotulo: 'Quantidade vendida', valor: r3(itens.reduce((s, x) => s + x.i.quantidade, 0)), tipo: 'quantidade' },
      { rotulo: 'Produtos diferentes', valor: new Set(itens.map((x) => x.i.chave)).size, tipo: 'inteiro' },
      { rotulo: 'Valor bruto', valor: soma(linhas, 'bruto'), tipo: 'moeda' },
      { rotulo: 'Descontos', valor: soma(linhas, 'desconto'), tipo: 'moeda' },
      { rotulo: 'Valor líquido', valor: soma(linhas, 'liquido'), tipo: 'moeda', tom: 'entrada' },
    ],
    vazio: 'Nenhum produto vendido no período.',
  };
}

/** Relação detalhada de serviços prestados: cada serviço das OS concluídas com conta a receber */
async function servicosPrestados(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const itens = itensDe(await carregarVendas(c.trx, { de, ate, origem: 'os' }), 'servico');
  const linhas: Linha[] = itens.map(({ v, i }) => ({
    data: v.data,
    os: v.rotulo,
    cliente: v.cliente,
    servico: i.nome,
    responsavel: i.vendedor,
    quantidade: i.quantidade,
    unitario: i.unitario,
    bruto: i.bruto,
    desconto: i.desconto,
    liquido: i.liquido,
  }));
  return {
    chave,
    titulo,
    info: [['Período (conclusão da OS)', textoPeriodo(c.f)]],
    colunas: [
      { chave: 'data', titulo: 'Conclusão', tipo: 'data' },
      { chave: 'os', titulo: 'OS', tipo: 'texto' },
      { chave: 'cliente', titulo: 'Cliente', tipo: 'texto' },
      { chave: 'servico', titulo: 'Serviço', tipo: 'texto' },
      { chave: 'responsavel', titulo: 'Responsável', tipo: 'texto' },
      { chave: 'quantidade', titulo: 'Quantidade', tipo: 'quantidade', soma: true },
      { chave: 'unitario', titulo: 'Valor unitário (R$)', tipo: 'moeda' },
      { chave: 'bruto', titulo: 'Valor bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'desconto', titulo: 'Desconto (R$)', tipo: 'moeda', soma: true },
      { chave: 'liquido', titulo: 'Valor líquido (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR, { chave: 'servico', titulo: 'Serviço' }, { chave: 'cliente', titulo: 'Cliente' }, { chave: 'responsavel', titulo: 'Responsável' }, { chave: 'data', titulo: 'Mês', mes: true }],
    destaques: [
      { rotulo: 'Serviços prestados', valor: linhas.length, tipo: 'inteiro' },
      { rotulo: 'Valor bruto', valor: soma(linhas, 'bruto'), tipo: 'moeda' },
      { rotulo: 'Descontos', valor: soma(linhas, 'desconto'), tipo: 'moeda' },
      { rotulo: 'Valor líquido', valor: soma(linhas, 'liquido'), tipo: 'moeda', tom: 'entrada' },
    ],
    vazio: 'Nenhum serviço prestado no período (OS concluídas com conta a receber).',
  };
}

/** Soma os itens por (grupo, tipo, item): quantidade e valores */
function somarItens(itens: { v: Venda; i: ItemVenda }[], grupo: (x: { v: Venda; i: ItemVenda }) => string) {
  const acc = new Map<string, { grupo: string; item: string; tipo: TipoItem; quantidade: number; bruto: number; desconto: number; liquido: number }>();
  for (const x of itens) {
    const g = grupo(x);
    const k = `${g}\u0000${x.i.tipo}\u0000${x.i.chave}`;
    const a = acc.get(k) ?? { grupo: g, item: x.i.nome, tipo: x.i.tipo, quantidade: 0, bruto: 0, desconto: 0, liquido: 0 };
    a.quantidade = r3(a.quantidade + x.i.quantidade);
    a.bruto = r2(a.bruto + x.i.bruto);
    a.desconto = r2(a.desconto + x.i.desconto);
    a.liquido = r2(a.liquido + x.i.liquido);
    acc.set(k, a);
  }
  return [...acc.values()].sort((a, b) => comparar(a.grupo, b.grupo) || b.liquido - a.liquido || comparar(a.item, b.item));
}

/** Análise das vendas por cliente: o que cada cliente mais comprou (produtos e serviços) */
async function vendasPorCliente(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const somados = somarItens(itensDe(await carregarVendas(c.trx, { de, ate, origem: c.f.origem })), (x) => x.v.cliente);
  const linhas: Linha[] = somados.map((a) => ({ cliente: a.grupo, item: a.item, tipo: TIPO_ITEM[a.tipo], quantidade: a.quantidade, bruto: a.bruto, liquido: a.liquido }));
  return {
    chave,
    titulo,
    info: infoVendas(c),
    colunas: [
      { chave: 'cliente', titulo: 'Cliente', tipo: 'texto' },
      { chave: 'item', titulo: 'Produto ou serviço', tipo: 'texto' },
      { chave: 'tipo', titulo: 'Tipo', tipo: 'texto' },
      { chave: 'quantidade', titulo: 'Quantidade', tipo: 'quantidade', soma: true },
      { chave: 'bruto', titulo: 'Valor bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'liquido', titulo: 'Valor líquido (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [{ chave: 'cliente', titulo: 'Cliente' }, { chave: 'tipo', titulo: 'Tipo' }, SEM_AGRUPAR],
    destaques: [
      { rotulo: 'Clientes', valor: new Set(linhas.map((l) => l.cliente)).size, tipo: 'inteiro' },
      { rotulo: 'Valor bruto', valor: soma(linhas, 'bruto'), tipo: 'moeda' },
      { rotulo: 'Valor líquido', valor: soma(linhas, 'liquido'), tipo: 'moeda', tom: 'entrada' },
    ],
    vazio: 'Nenhuma venda no período.',
  };
}

/** Análise das vendas por vendedor: o que cada vendedor vendeu, com o valor unitário médio */
async function vendasPorVendedor(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const somados = somarItens(itensDe(await carregarVendas(c.trx, { de, ate, origem: c.f.origem })), (x) => x.i.vendedor);
  const linhas: Linha[] = somados.map((a) => ({
    vendedor: a.grupo,
    item: a.item,
    tipo: TIPO_ITEM[a.tipo],
    quantidade: a.quantidade,
    medio: a.quantidade ? r2(a.bruto / a.quantidade) : 0,
    bruto: a.bruto,
    desconto: a.desconto,
    liquido: a.liquido,
  }));
  return {
    chave,
    titulo,
    info: infoVendas(c),
    colunas: [
      { chave: 'vendedor', titulo: 'Vendedor', tipo: 'texto' },
      { chave: 'item', titulo: 'Produto ou serviço', tipo: 'texto' },
      { chave: 'tipo', titulo: 'Tipo', tipo: 'texto' },
      { chave: 'quantidade', titulo: 'Quantidade', tipo: 'quantidade', soma: true },
      { chave: 'medio', titulo: 'Valor unitário médio (R$)', tipo: 'moeda' },
      { chave: 'bruto', titulo: 'Valor bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'desconto', titulo: 'Desconto (R$)', tipo: 'moeda', soma: true },
      { chave: 'liquido', titulo: 'Valor líquido (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [{ chave: 'vendedor', titulo: 'Vendedor' }, { chave: 'tipo', titulo: 'Tipo' }, SEM_AGRUPAR],
    destaques: [
      { rotulo: 'Vendedores', valor: new Set(linhas.map((l) => l.vendedor)).size, tipo: 'inteiro' },
      { rotulo: 'Valor bruto', valor: soma(linhas, 'bruto'), tipo: 'moeda' },
      { rotulo: 'Descontos', valor: soma(linhas, 'desconto'), tipo: 'moeda' },
      { rotulo: 'Valor líquido', valor: soma(linhas, 'liquido'), tipo: 'moeda', tom: 'entrada' },
    ],
    vazio: 'Nenhuma venda no período.',
  };
}

/** Gráfico de maiores clientes: vendas, valores (produtos × serviços) e ticket médio de cada cliente */
async function maioresClientes(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const [vendas, padrao] = await Promise.all([carregarVendas(c.trx, { de, ate, origem: c.f.origem }), clientePadrao(c.trx)]);
  type Acc = { cliente: string; vendas: number; produtos: number; servicos: number; bruto: number; desconto: number; liquido: number };
  const acc = new Map<string, Acc>();
  for (const v of vendas) {
    if (!v.clienteId || v.clienteId === padrao) continue;
    const a = acc.get(v.clienteId) ?? { cliente: v.cliente, vendas: 0, produtos: 0, servicos: 0, bruto: 0, desconto: 0, liquido: 0 };
    a.vendas += 1;
    a.bruto = r2(a.bruto + v.bruto);
    a.desconto = r2(a.desconto + v.desconto);
    a.liquido = r2(a.liquido + v.liquido);
    for (const i of v.itens) {
      if (i.tipo === 'produto') a.produtos = r2(a.produtos + i.liquido);
      else a.servicos = r2(a.servicos + i.liquido);
    }
    acc.set(v.clienteId, a);
  }
  const linhas: Linha[] = [...acc.values()]
    .map((a) => ({ ...a, ticket: a.vendas ? r2(a.liquido / a.vendas) : 0 }))
    .sort((a, b) => b.liquido - a.liquido || comparar(a.cliente, b.cliente));
  const liquido = soma(linhas, 'liquido');
  const qtd = linhas.reduce((s, l) => s + num(l.vendas), 0);
  return {
    chave,
    titulo,
    info: [...infoVendas(c), ['Clientes', 'Identificados na venda (sem o consumidor padrão do PDV)']],
    colunas: [
      { chave: 'cliente', titulo: 'Cliente', tipo: 'texto' },
      { chave: 'vendas', titulo: 'Vendas', tipo: 'inteiro', soma: true },
      { chave: 'produtos', titulo: 'Produtos (R$)', tipo: 'moeda', soma: true },
      { chave: 'servicos', titulo: 'Serviços (R$)', tipo: 'moeda', soma: true },
      { chave: 'bruto', titulo: 'Valor bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'desconto', titulo: 'Desconto (R$)', tipo: 'moeda', soma: true },
      { chave: 'liquido', titulo: 'Valor líquido (R$)', tipo: 'moeda', soma: true },
      { chave: 'ticket', titulo: 'Ticket médio (R$)', tipo: 'moeda' },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR],
    destaques: [
      { rotulo: 'Clientes', valor: linhas.length, tipo: 'inteiro' },
      { rotulo: 'Valor líquido', valor: liquido, tipo: 'moeda', tom: 'entrada' },
      { rotulo: 'Ticket médio', valor: qtd ? r2(liquido / qtd) : 0, tipo: 'moeda' },
    ],
    grafico: {
      tipo: 'barras',
      rotulo: 'cliente',
      valor: 'liquido',
      alternativas: [
        { chave: 'liquido', titulo: 'Valor líquido' },
        { chave: 'bruto', titulo: 'Valor bruto' },
        { chave: 'vendas', titulo: 'Vendas' },
        { chave: 'ticket', titulo: 'Ticket médio' },
      ],
    },
    vazio: 'Nenhuma venda para cliente identificado no período.',
  };
}

function faixaSemComprar(dias: number | null) {
  if (dias === null) return 'Nunca comprou';
  if (dias <= 30) return 'Até 30 dias';
  if (dias <= 90) return '31 a 90 dias';
  if (dias <= 180) return '91 a 180 dias';
  return 'Mais de 180 dias';
}

/** Clientes sem vendas há mais tempo: a última compra de cada cliente ativo (todas as vendas, sem período) */
async function clientesSemVendas(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const [clientes, padrao, pdv, ordens] = await Promise.all([
    c.trx.selectFrom('pessoas').select(['id', 'nome', 'telefone', 'telefoneCelular', 'whatsapp']).where('cliente', '=', true).where('ativo', '=', true).execute(),
    clientePadrao(c.trx),
    sql<{ clienteId: string; ultima: Date; vendas: string; total: string }>`
      select cliente_id as "clienteId", max(criado_em) as "ultima", count(*) as "vendas", sum(total) as "total"
      from vendas_pdv where cliente_id is not null and nfce <> 'cancelada' group by cliente_id`.execute(c.trx),
    c.trx
      .selectFrom('ordensServico')
      .select(['clienteId', 'dataConclusao', 'dados'])
      .where('situacao', '=', 'concluida')
      .where('receitaId', 'is not', null)
      .where('clienteId', 'is not', null)
      .execute(),
  ]);
  const compras = new Map<string, { ultima: string; vendas: number; total: number }>();
  const somar = (id: string, data: string, vendas: number, total: number) => {
    const a = compras.get(id) ?? { ultima: '', vendas: 0, total: 0 };
    if (data > a.ultima) a.ultima = data;
    a.vendas += vendas;
    a.total = r2(a.total + total);
    compras.set(id, a);
  };
  for (const r of pdv.rows) somar(r.clienteId, dataBrasilia(new Date(r.ultima)), num(r.vendas), num(r.total));
  for (const o of ordens) somar(o.clienteId!, String(o.dataConclusao), 1, totaisOs(o.dados as DadosOs).liquido);
  const linhas: Linha[] = clientes
    .filter((p) => p.id !== padrao)
    .map((p) => {
      const a = compras.get(p.id);
      const dias = a ? diasEntre(a.ultima, c.hoje) : null;
      return {
        cliente: p.nome,
        telefone: mascaraTelefone(p.whatsapp || p.telefoneCelular || p.telefone || ''),
        ultima: a?.ultima ?? null,
        dias,
        faixa: faixaSemComprar(dias),
        vendas: a?.vendas ?? 0,
        total: a?.total ?? 0,
      };
    })
    // Há mais tempo primeiro; quem nunca comprou no fim (por nome)
    .sort((a, b) => (a.ultima && b.ultima ? a.ultima.localeCompare(b.ultima) : a.ultima ? -1 : b.ultima ? 1 : 0) || comparar(a.cliente, b.cliente));
  return {
    chave,
    titulo,
    info: [
      ['Posição em', dataBr(c.hoje)],
      ['Clientes', 'Ativos (sem o consumidor padrão do PDV)'],
    ],
    colunas: [
      { chave: 'cliente', titulo: 'Cliente', tipo: 'texto' },
      { chave: 'telefone', titulo: 'Telefone', tipo: 'texto' },
      { chave: 'ultima', titulo: 'Última venda', tipo: 'data' },
      { chave: 'dias', titulo: 'Dias sem comprar', tipo: 'inteiro' },
      { chave: 'faixa', titulo: 'Faixa', tipo: 'texto' },
      { chave: 'vendas', titulo: 'Vendas', tipo: 'inteiro', soma: true },
      { chave: 'total', titulo: 'Total comprado (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR, { chave: 'faixa', titulo: 'Faixa sem comprar' }],
    destaques: [
      { rotulo: 'Clientes ativos', valor: linhas.length, tipo: 'inteiro' },
      { rotulo: 'Sem comprar há mais de 90 dias', valor: linhas.filter((l) => num(l.dias) > 90).length, tipo: 'inteiro', tom: 'alerta' },
      { rotulo: 'Nunca compraram', valor: linhas.filter((l) => l.dias === null).length, tipo: 'inteiro' },
    ],
    vazio: 'Nenhum cliente ativo cadastrado.',
  };
}

/** Relação de clientes: o cadastro, com os dados básicos */
async function relacaoClientes(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const clientes = await c.trx
    .selectFrom('pessoas')
    .select(['codigo', 'nome', 'tipoPessoa', 'documento', 'telefone', 'telefoneCelular', 'whatsapp', 'emails', 'cidade', 'uf', 'ativo'])
    .where('cliente', '=', true)
    .orderBy('nome')
    .execute();
  const TIPO: Record<string, string> = { fisica: 'Física', juridica: 'Jurídica', estrangeira: 'Estrangeira' };
  const linhas: Linha[] = clientes.map((p) => ({
    codigo: num(p.codigo),
    cliente: p.nome,
    tipo: TIPO[p.tipoPessoa] ?? p.tipoPessoa,
    documento: p.documento ? mascaraDocumento(p.documento) : '',
    telefone: mascaraTelefone(p.whatsapp || p.telefoneCelular || p.telefone || ''),
    email: (p.emails ?? [])[0] ?? '',
    cidade: p.cidade ? `${p.cidade}${p.uf ? `/${p.uf.toUpperCase()}` : ''}` : '',
    situacao: p.ativo ? 'Ativo' : 'Inativo',
  }));
  const ativos = linhas.filter((l) => l.situacao === 'Ativo').length;
  return {
    chave,
    titulo,
    info: [['Clientes', 'Todos os cadastrados (ativos e inativos)']],
    colunas: [
      { chave: 'codigo', titulo: 'Código', tipo: 'inteiro' },
      { chave: 'cliente', titulo: 'Nome', tipo: 'texto' },
      { chave: 'tipo', titulo: 'Pessoa', tipo: 'texto' },
      { chave: 'documento', titulo: 'CPF/CNPJ', tipo: 'texto' },
      { chave: 'telefone', titulo: 'Telefone', tipo: 'texto' },
      { chave: 'email', titulo: 'E-mail', tipo: 'texto' },
      { chave: 'cidade', titulo: 'Cidade', tipo: 'texto' },
      { chave: 'situacao', titulo: 'Situação', tipo: 'texto' },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR, { chave: 'situacao', titulo: 'Situação' }, { chave: 'cidade', titulo: 'Cidade' }, { chave: 'tipo', titulo: 'Pessoa' }],
    destaques: [
      { rotulo: 'Clientes', valor: linhas.length, tipo: 'inteiro' },
      { rotulo: 'Ativos', valor: ativos, tipo: 'inteiro' },
      { rotulo: 'Inativos', valor: linhas.length - ativos, tipo: 'inteiro' },
    ],
    vazio: 'Nenhum cliente cadastrado.',
  };
}

/** Situação dos orçamentos (de serviço): em aberto, vencidos, aprovados, recusados e convertidos em OS */
async function situacaoOrcamentos(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const orcamentos = await c.trx
    .selectFrom('orcamentosServico as o')
    .leftJoin('ordensServico as s', 's.id', 'o.osId')
    .select(['o.numero', 'o.situacao', 'o.clienteId', 'o.data', 'o.validade', 'o.dados', 's.numero as osNumero'])
    .where('o.data', '>=', de)
    .where('o.data', '<=', ate)
    .orderBy('o.data')
    .orderBy('o.numero')
    .execute();
  const pessoas = await nomesPessoas(c.trx, orcamentos.map((o) => o.clienteId));
  const linhas: Linha[] = orcamentos.map((o) => {
    const d = o.dados as DadosOs;
    const t = totaisOs(d);
    const vencido = o.situacao === 'aberto' && !!o.validade && String(o.validade) < c.hoje;
    const situacao = vencido ? 'Vencido' : { aberto: 'Em aberto', aprovado: 'Aprovado', recusado: 'Recusado', convertido: 'Convertido em OS' }[o.situacao];
    return {
      orcamento: `nº ${o.numero}`,
      data: String(o.data),
      validade: o.validade ? String(o.validade) : null,
      cliente: (o.clienteId && pessoas.get(o.clienteId)) || d.clienteNome?.trim() || NAO_INFORMADO,
      situacao,
      os: o.osNumero ? `OS nº ${o.osNumero}` : '',
      bruto: t.bruto,
      desconto: t.desconto,
      liquido: t.liquido,
    };
  });
  const de_ = (...s: string[]) => linhas.filter((l) => s.includes(String(l.situacao)));
  const fechados = de_('Aprovado', 'Convertido em OS');
  return {
    chave,
    titulo,
    info: [
      ['Período (data do orçamento)', textoPeriodo(c.f)],
      ['Posição em', dataBr(c.hoje)],
    ],
    colunas: [
      { chave: 'orcamento', titulo: 'Orçamento', tipo: 'texto' },
      { chave: 'data', titulo: 'Data', tipo: 'data' },
      { chave: 'validade', titulo: 'Validade', tipo: 'data' },
      { chave: 'cliente', titulo: 'Cliente', tipo: 'texto' },
      { chave: 'situacao', titulo: 'Situação', tipo: 'texto' },
      { chave: 'os', titulo: 'OS gerada', tipo: 'texto' },
      { chave: 'bruto', titulo: 'Valor bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'desconto', titulo: 'Desconto (R$)', tipo: 'moeda', soma: true },
      { chave: 'liquido', titulo: 'Valor líquido (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [{ chave: 'situacao', titulo: 'Situação' }, { chave: 'cliente', titulo: 'Cliente' }, { chave: 'data', titulo: 'Mês', mes: true }, SEM_AGRUPAR],
    destaques: [
      { rotulo: 'Orçamentos', valor: linhas.length, tipo: 'inteiro' },
      { rotulo: 'Em aberto', valor: soma(de_('Em aberto', 'Vencido'), 'liquido'), tipo: 'moeda', detalhe: `${de_('Em aberto', 'Vencido').length} orçamento(s), ${de_('Vencido').length} vencido(s)` },
      { rotulo: 'Aprovados e convertidos', valor: soma(fechados, 'liquido'), tipo: 'moeda', tom: 'entrada', detalhe: `${fechados.length} orçamento(s)` },
      { rotulo: 'Conversão', valor: linhas.length ? r2((fechados.length / linhas.length) * 100) : 0, tipo: 'percentual', detalhe: 'aprovados ou convertidos em OS' },
    ],
    vazio: 'Nenhum orçamento no período.',
  };
}

/**
 * Situação financeira por cliente e serviço: serviços das OS concluídas no período e quanto da conta a receber da
 * OS já foi recebido, vai vencer ou venceu (dividido entre os itens pelo valor de cada um)
 */
async function situacaoClienteServico(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const vendas = await carregarVendas(c.trx, { de, ate, origem: 'os' });
  const parcelas = await carregarParcelas(c.trx, { lancamentoIds: [...new Set(vendas.map((v) => v.receitaId).filter((x): x is string => !!x))] });
  type Sit = { valor: number; recebido: number; aVencer: number; vencido: number };
  const situacao = new Map<string, Sit>();
  for (const p of parcelas) {
    const s = saldoParcela(p, c.hoje);
    const a = situacao.get(p.lancamentoId) ?? { valor: 0, recebido: 0, aVencer: 0, vencido: 0 };
    a.valor += p.valor;
    a.recebido += p.baixado;
    a.aVencer += s.aVencer;
    a.vencido += s.vencido;
    situacao.set(p.lancamentoId, a);
  }
  type Acc = { cliente: string; servico: string; quantidade: number; valor: number; recebido: number; aVencer: number; vencido: number };
  const acc = new Map<string, Acc>();
  for (const v of vendas) {
    const s = v.receitaId ? situacao.get(v.receitaId) : undefined;
    for (const i of v.itens) {
      if (i.tipo !== 'servico') continue;
      const parte = v.liquido > 0 ? i.liquido / v.liquido : 0;
      const k = `${v.cliente}\u0000${i.chave}`;
      const a = acc.get(k) ?? { cliente: v.cliente, servico: i.nome, quantidade: 0, valor: 0, recebido: 0, aVencer: 0, vencido: 0 };
      a.quantidade = r3(a.quantidade + i.quantidade);
      a.valor += i.liquido;
      if (s) {
        a.recebido += s.recebido * parte;
        a.aVencer += s.aVencer * parte;
        a.vencido += s.vencido * parte;
      }
      acc.set(k, a);
    }
  }
  const linhas: Linha[] = [...acc.values()]
    .map((a) => ({ cliente: a.cliente, servico: a.servico, quantidade: a.quantidade, valor: r2(a.valor), recebido: r2(a.recebido), aVencer: r2(a.aVencer), vencido: r2(a.vencido) }))
    .sort((a, b) => comparar(a.cliente, b.cliente) || b.valor - a.valor || comparar(a.servico, b.servico));
  return {
    chave,
    titulo,
    info: [
      ['Período (conclusão da OS)', textoPeriodo(c.f)],
      ['Posição em', dataBr(c.hoje)],
    ],
    colunas: [
      { chave: 'cliente', titulo: 'Cliente', tipo: 'texto' },
      { chave: 'servico', titulo: 'Serviço', tipo: 'texto' },
      { chave: 'quantidade', titulo: 'Quantidade', tipo: 'quantidade', soma: true },
      { chave: 'valor', titulo: 'Valor (R$)', tipo: 'moeda', soma: true },
      { chave: 'recebido', titulo: 'Recebido (R$)', tipo: 'moeda', soma: true },
      { chave: 'aVencer', titulo: 'A vencer (R$)', tipo: 'moeda', soma: true },
      { chave: 'vencido', titulo: 'Vencido (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [{ chave: 'cliente', titulo: 'Cliente' }, { chave: 'servico', titulo: 'Serviço' }, SEM_AGRUPAR],
    destaques: [
      { rotulo: 'Serviços', valor: soma(linhas, 'valor'), tipo: 'moeda' },
      { rotulo: 'Recebido', valor: soma(linhas, 'recebido'), tipo: 'moeda', tom: 'entrada' },
      { rotulo: 'A vencer', valor: soma(linhas, 'aVencer'), tipo: 'moeda' },
      { rotulo: 'Vencido', valor: soma(linhas, 'vencido'), tipo: 'moeda', tom: 'alerta' },
    ],
    vazio: 'Nenhum serviço em OS concluída com conta a receber no período.',
  };
}

/**
 * Curva ABC dos produtos vendidos (PDV e OS): do que mais vendeu ao que menos vendeu, pelo valor ou pela quantidade.
 * Classe A até 80% do total acumulado, B até 95% e C o resto (o produto que passa do limite fica na classe de cima).
 */
async function curvaAbc(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const porQuantidade = c.f.criterio === 'quantidade';
  const itens = itensDe(await carregarVendas(c.trx, { de, ate, origem: c.f.origem }), 'produto');
  const acc = new Map<string, { produtoId: string | null; produto: string; quantidade: number; valor: number }>();
  for (const { i } of itens) {
    const a = acc.get(i.chave) ?? { produtoId: i.produtoId, produto: i.nome, quantidade: 0, valor: 0 };
    a.quantidade = r3(a.quantidade + i.quantidade);
    a.valor = r2(a.valor + i.liquido);
    acc.set(i.chave, a);
  }
  // Código do produto (cadastro)
  const ids = [...new Set([...acc.values()].map((a) => a.produtoId).filter((x): x is string => !!x))];
  const codigos = new Map<string, string>();
  for (const lote of lotes(ids)) for (const p of await c.trx.selectFrom('estoqueProdutos').select(['id', 'codigo']).where('id', 'in', lote).execute()) codigos.set(p.id, String(p.codigo));
  const medida = (a: { quantidade: number; valor: number }) => (porQuantidade ? a.quantidade : a.valor);
  const lista = [...acc.values()].filter((a) => medida(a) > 0).sort((a, b) => medida(b) - medida(a) || comparar(a.produto, b.produto));
  const total = lista.reduce((s, a) => s + medida(a), 0);
  let acumulado = 0;
  const linhas: Linha[] = lista.map((a, k) => {
    const antes = total ? (acumulado / total) * 100 : 0;
    acumulado += medida(a);
    const classe = antes < 80 ? 'A' : antes < 95 ? 'B' : 'C';
    return {
      posicao: k + 1,
      classe,
      codigo: a.produtoId ? (codigos.get(a.produtoId) ?? '') : '',
      produto: a.produto,
      quantidade: a.quantidade,
      valor: a.valor,
      percentual: total ? r2((medida(a) / total) * 100) : 0,
      acumulado: total ? r2((acumulado / total) * 100) : 0,
    };
  });
  const daClasse = (x: string) => linhas.filter((l) => l.classe === x);
  const resumo = (x: string): Destaque => {
    const ls = daClasse(x);
    const parte = r2(ls.reduce((s, l) => s + num(l.percentual), 0));
    return {
      rotulo: `Classe ${x}`,
      valor: ls.length,
      tipo: 'inteiro',
      sufixo: ls.length === 1 ? ' produto' : ' produtos',
      detalhe: porQuantidade
        ? `${r3(ls.reduce((s, l) => s + num(l.quantidade), 0)).toLocaleString('pt-BR')} vendidos · ${brl(parte)}% da quantidade`
        : `R$ ${brl(soma(ls, 'valor'))} · ${brl(parte)}% do valor`,
    };
  };
  return {
    chave,
    titulo,
    info: [
      ['Período (data da venda)', textoPeriodo(c.f)],
      ['Critério', porQuantidade ? 'Quantidade vendida' : 'Valor vendido (líquido)'],
      ['Vendas', ORIGEM[c.f.origem ?? 'todas']],
    ],
    colunas: [
      { chave: 'posicao', titulo: 'Posição', tipo: 'inteiro' },
      { chave: 'classe', titulo: 'Classe', tipo: 'texto' },
      { chave: 'codigo', titulo: 'Código', tipo: 'texto' },
      { chave: 'produto', titulo: 'Produto', tipo: 'texto' },
      { chave: 'quantidade', titulo: 'Quantidade', tipo: 'quantidade', soma: true },
      { chave: 'valor', titulo: 'Valor vendido (R$)', tipo: 'moeda', soma: true },
      { chave: 'percentual', titulo: porQuantidade ? '% da quantidade' : '% do valor', tipo: 'percentual', soma: true },
      { chave: 'acumulado', titulo: '% acumulado', tipo: 'percentual' },
    ],
    linhas,
    agrupamentos: [{ chave: 'classe', titulo: 'Classe' }, SEM_AGRUPAR],
    destaques: linhas.length ? [resumo('A'), resumo('B'), resumo('C'), { rotulo: 'Produtos vendidos', valor: linhas.length, tipo: 'inteiro' }] : [],
    grafico: { tipo: 'barras', rotulo: 'produto', valor: porQuantidade ? 'quantidade' : 'valor' },
    vazio: 'Nenhum produto vendido no período.',
  };
}

/* ============================== Custo, margem e lucro ============================== */

const margem = (lucro: number, liquido: number) => (liquido ? r2((lucro / liquido) * 100) : 0);

/** Aviso nos destaques quando há item de venda antiga (sem custo gravado: usado o de hoje) */
function avisoEstimado(itens: ItemVenda[]) {
  const n = itens.filter((i) => i.estimado).length;
  return n ? `${n.toLocaleString('pt-BR')} ${n === 1 ? 'item vendido' : 'itens vendidos'} antes de gravar o custo (usado o custo de hoje)` : undefined;
}

/** Análise do custo da mercadoria vendida (CMV): custo, preço médio e lucro de cada produto vendido */
async function cmv(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const itens = itensDe(await carregarVendas(c.trx, { de, ate, origem: c.f.origem, comCusto: true }), 'produto').map((x) => x.i);
  // Categoria do produto (cadastro), para agrupar
  const ids = [...new Set(itens.map((i) => i.produtoId).filter((x): x is string => !!x))];
  const categoriaDe = new Map<string, string>();
  for (const lote of lotes(ids))
    for (const p of await c.trx.selectFrom('estoqueProdutos as p').leftJoin('estoqueCategorias as cat', 'cat.id', 'p.categoriaId').select(['p.id', 'cat.nome']).where('p.id', 'in', lote).execute())
      categoriaDe.set(p.id, p.nome ?? 'Sem categoria');
  const acc = new Map<string, { produto: string; categoria: string; quantidade: number; custoTotal: number; bruto: number; liquido: number }>();
  for (const i of itens) {
    const a = acc.get(i.chave) ?? { produto: i.nome, categoria: (i.produtoId && categoriaDe.get(i.produtoId)) || 'Sem categoria', quantidade: 0, custoTotal: 0, bruto: 0, liquido: 0 };
    a.quantidade = r3(a.quantidade + i.quantidade);
    a.custoTotal = r2(a.custoTotal + i.custoTotal);
    a.bruto = r2(a.bruto + i.bruto);
    a.liquido = r2(a.liquido + i.liquido);
    acc.set(i.chave, a);
  }
  const linhas: Linha[] = [...acc.values()]
    .map((a) => {
      const lucro = r2(a.liquido - a.custoTotal);
      return {
        produto: a.produto,
        categoria: a.categoria,
        quantidade: a.quantidade,
        custoMedio: a.quantidade ? r2(a.custoTotal / a.quantidade) : 0,
        custoTotal: a.custoTotal,
        unitarioMedio: a.quantidade ? r2(a.liquido / a.quantidade) : 0,
        bruto: a.bruto,
        liquido: a.liquido,
        lucro,
        margem: margem(lucro, a.liquido),
      };
    })
    .sort((a, b) => b.custoTotal - a.custoTotal || comparar(a.produto, b.produto));
  const custo = soma(linhas, 'custoTotal');
  const liquido = soma(linhas, 'liquido');
  const lucro = r2(liquido - custo);
  return {
    chave,
    titulo,
    info: infoVendas(c),
    colunas: [
      { chave: 'produto', titulo: 'Produto', tipo: 'texto' },
      { chave: 'quantidade', titulo: 'Quantidade', tipo: 'quantidade', soma: true },
      { chave: 'custoMedio', titulo: 'Custo médio (R$)', tipo: 'moeda' },
      { chave: 'custoTotal', titulo: 'Custo total (R$)', tipo: 'moeda', soma: true },
      { chave: 'unitarioMedio', titulo: 'Valor unitário médio (R$)', tipo: 'moeda' },
      { chave: 'bruto', titulo: 'Valor bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'liquido', titulo: 'Valor líquido (R$)', tipo: 'moeda', soma: true },
      { chave: 'lucro', titulo: 'Lucro bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'margem', titulo: 'Margem (%)', tipo: 'percentual' },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR, { chave: 'categoria', titulo: 'Categoria' }],
    destaques: [
      { rotulo: 'Custo da mercadoria vendida', valor: custo, tipo: 'moeda', tom: 'saida', detalhe: avisoEstimado(itens) },
      { rotulo: 'Valor líquido', valor: liquido, tipo: 'moeda', tom: 'entrada' },
      { rotulo: 'Lucro bruto', valor: lucro, tipo: 'moeda', tom: lucro < 0 ? 'alerta' : undefined },
      { rotulo: 'Margem', valor: margem(lucro, liquido), tipo: 'percentual' },
    ],
    vazio: 'Nenhum produto vendido no período.',
  };
}

/**
 * Lucro bruto e margem por mês (gráfico) e Situação de custo, margem e lucro por mês (tabela): o líquido das vendas,
 * o custo dos itens (produtos e serviços), o lucro bruto (líquido − custo) e a margem (lucro ÷ líquido)
 */
async function lucroPorMes(c: Ctx, chave: string, titulo: string, comGrafico: boolean): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const vendas = await carregarVendas(c.trx, { de, ate, origem: c.f.origem, comCusto: true });
  const porMes = new Map(mesesEntre(de, ate).map((m) => [m, { mes: m, vendas: 0, itens: 0, custo: 0, bruto: 0, liquido: 0, lucro: 0, margem: 0 }]));
  for (const v of vendas) {
    const l = porMes.get(v.data.slice(0, 7));
    if (!l) continue;
    l.vendas += 1;
    l.itens = r3(l.itens + v.itens.reduce((s, i) => s + i.quantidade, 0));
    l.custo = r2(l.custo + v.itens.reduce((s, i) => s + i.custoTotal, 0));
    l.bruto = r2(l.bruto + v.bruto);
    l.liquido = r2(l.liquido + v.liquido);
  }
  for (const l of porMes.values()) {
    l.lucro = r2(l.liquido - l.custo);
    l.margem = margem(l.lucro, l.liquido);
  }
  const linhas = [...porMes.values()];
  const custo = soma(linhas, 'custo');
  const liquido = soma(linhas, 'liquido');
  const lucro = r2(liquido - custo);
  const todosItens = vendas.flatMap((v) => v.itens);
  return {
    chave,
    titulo,
    info: infoVendas(c),
    colunas: [
      { chave: 'mes', titulo: 'Mês', tipo: 'mes' },
      ...(comGrafico
        ? []
        : [
            { chave: 'vendas', titulo: 'Vendas', tipo: 'inteiro' as const, soma: true },
            { chave: 'itens', titulo: 'Itens', tipo: 'quantidade' as const, soma: true },
          ]),
      { chave: 'custo', titulo: 'Custo (R$)', tipo: 'moeda', soma: true },
      ...(comGrafico ? [] : [{ chave: 'bruto', titulo: 'Valor bruto (R$)', tipo: 'moeda' as const, soma: true }]),
      { chave: 'liquido', titulo: 'Valor líquido (R$)', tipo: 'moeda', soma: true },
      { chave: 'lucro', titulo: 'Lucro bruto (R$)', tipo: 'moeda', soma: true },
      { chave: 'margem', titulo: 'Margem (%)', tipo: 'percentual' },
    ],
    linhas: vendas.length ? linhas : [],
    agrupamentos: [SEM_AGRUPAR],
    destaques: [
      { rotulo: 'Valor líquido', valor: liquido, tipo: 'moeda', tom: 'entrada' },
      { rotulo: 'Custo', valor: custo, tipo: 'moeda', tom: 'saida', detalhe: avisoEstimado(todosItens) },
      { rotulo: 'Lucro bruto', valor: lucro, tipo: 'moeda', tom: lucro < 0 ? 'alerta' : undefined },
      { rotulo: 'Margem', valor: margem(lucro, liquido), tipo: 'percentual' },
    ],
    ...(comGrafico
      ? {
          grafico: {
            tipo: 'colunas' as const,
            eixo: 'mes',
            alternar: true,
            series: [
              { chave: 'lucro', titulo: 'Lucro bruto' },
              { chave: 'margem', titulo: 'Margem (%)' },
              { chave: 'liquido', titulo: 'Valor líquido' },
              { chave: 'custo', titulo: 'Custo' },
            ],
          },
        }
      : {}),
    vazio: 'Nenhuma venda no período.',
  };
}

/* ============================== Catálogo ============================== */

/** Os relatórios de Vendas (e a Curva ABC): chave = endereço da tela; título = nome no catálogo */
export const RELATORIOS_VENDAS: { chave: string; titulo: string; gerar: Gerador }[] = [
  { chave: 'analise-das-vendas-por-cliente', titulo: 'Análise das vendas por cliente', gerar: vendasPorCliente },
  { chave: 'analise-das-vendas-por-vendedor', titulo: 'Análise das vendas por vendedor', gerar: vendasPorVendedor },
  { chave: 'clientes-sem-vendas-ha-mais-tempo', titulo: 'Clientes sem vendas há mais tempo', gerar: clientesSemVendas },
  { chave: 'grafico-de-maiores-clientes', titulo: 'Gráfico de maiores clientes (total x ticket médio por venda x valor)', gerar: maioresClientes },
  { chave: 'relacao-de-clientes', titulo: 'Relação de clientes', gerar: relacaoClientes },
  { chave: 'relacao-detalhada-das-vendas', titulo: 'Relação detalhada das vendas', gerar: relacaoVendas },
  { chave: 'relacao-detalhada-de-produtos-vendidos', titulo: 'Relação detalhada de produtos vendidos', gerar: produtosVendidos },
  { chave: 'relacao-detalhada-de-servicos-prestados', titulo: 'Relação detalhada de serviços prestados', gerar: servicosPrestados },
  { chave: 'situacao-dos-orcamentos', titulo: 'Situação dos orçamentos', gerar: situacaoOrcamentos },
  { chave: 'situacao-financeira-por-cliente-e-servico', titulo: 'Situação financeira por cliente e serviço', gerar: situacaoClienteServico },
  { chave: 'total-de-vendas-por-mes', titulo: 'Total de vendas por mês', gerar: totalPorMes },
  { chave: 'curva-abc', titulo: 'Curva ABC', gerar: curvaAbc },
  { chave: 'analise-do-custo-da-mercadoria-vendida-cmv', titulo: 'Análise do custo da mercadoria vendida (CMV)', gerar: cmv },
  { chave: 'grafico-de-lucro-bruto-e-margem-por-mes', titulo: 'Gráfico de lucro bruto e margem por mês', gerar: (c, k, t) => lucroPorMes(c, k, t, true) },
  { chave: 'situacao-de-custo-margem-e-lucro-por-mes', titulo: 'Situação de custo, margem e lucro por mês', gerar: (c, k, t) => lucroPorMes(c, k, t, false) },
];

/** Gera o relatório de Vendas `chave` com os filtros (hoje = data de Brasília) */
export async function gerarRelatorioVendas(trx: Trx, chave: string, f: FiltroRelatorio, hoje = hojeBrasilia()): Promise<Relatorio> {
  const def = RELATORIOS_VENDAS.find((r) => r.chave === chave);
  if (!def) throw naoEncontrado('Relatório não encontrado');
  return def.gerar({ trx, f, hoje }, def.chave, def.titulo);
}
