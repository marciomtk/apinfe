import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zData } from '../../../core/http.js';
import { listarLancamentos } from '../financeiro/lancamentos.js';
import { hojeBrasilia, somarDias } from './calendario.js';
import { dataOcorrencia, mesesEntre } from './dre.js';

/*
 * Relatórios → Análise financeira, calculados aqui (a tela, a impressão, a exportação e o agendador usam o mesmo
 * resultado). Cada relatório devolve um formato único: colunas, linhas, agrupamentos que a tela oferece, destaques
 * (cartões acima da tabela) e, nos gráficos, o que desenhar.
 *
 * Regras comuns:
 *  - baixa = pagamento/recebimento de uma parcela; o dinheiro que se move é valor + juros + multa − desconto;
 *  - em aberto = valor da parcela − baixado − perda; vencido = em aberto com vencimento antes de hoje (Brasília);
 *  - lançamento rateado divide os valores entre as categorias/centros na proporção do rateio;
 *  - competência de lançamento recorrente: cada ocorrência no seu mês (como no DRE).
 */

export type TipoColuna = 'texto' | 'data' | 'mes' | 'moeda' | 'inteiro' | 'percentual';
export interface Coluna {
  chave: string;
  titulo: string;
  tipo: TipoColuna;
  /** Soma nos subtotais e no total */
  soma?: boolean;
}
export type Valor = string | number | null;
export type Linha = Record<string, Valor>;
/** Agrupamento da tabela pela coluna `chave` ('' = sem agrupar); `mes` agrupa a coluna de data pelo mês */
export interface Agrupamento {
  chave: string;
  titulo: string;
  mes?: boolean;
}
export interface Destaque {
  rotulo: string;
  valor: number;
  tipo: 'moeda' | 'inteiro';
  /** Cor do valor: entrada (receita), saída (despesa) ou alerta (vencido) */
  tom?: 'entrada' | 'saida' | 'alerta';
  sufixo?: string;
}
export type Grafico =
  /** Ranking em barras horizontais (uma série) */
  | { tipo: 'barras'; rotulo: string; valor: string }
  /** Colunas por período: séries positivas para cima e `negativo` para baixo da linha do zero */
  | { tipo: 'colunas'; eixo: string; series: { chave: string; titulo: string; negativo?: boolean }[] }
  /** Linhas por período, uma por série */
  | { tipo: 'linhas'; eixo: string; series: { chave: string; titulo: string }[] };

export interface Relatorio {
  chave: string;
  titulo: string;
  /** Filtros aplicados (rótulo → valor), para a tela e a impressão */
  info: [string, string][];
  colunas: Coluna[];
  linhas: Linha[];
  /** O primeiro é o padrão */
  agrupamentos: Agrupamento[];
  destaques: Destaque[];
  grafico?: Grafico;
  /** Texto quando não há linhas */
  vazio: string;
}

/* ============================== Filtros ============================== */

const zDataOpcional = z.preprocess((v) => (v === '' ? undefined : v), zData.optional());
export const zFiltroFinanceiro = z
  .object({
    de: zDataOpcional,
    ate: zDataOpcional,
    /** Data que cai no período (só nos relatórios que deixam escolher) */
    data: z.enum(['competencia', 'vencimento', 'pagamento']).optional(),
    tipo: z.enum(['ambos', 'receita', 'despesa']).optional(),
    situacao: z.enum(['todos', 'realizados', 'previstos']).optional(),
  })
  .refine((f) => !f.de || !f.ate || f.de <= f.ate, { message: 'A data inicial é maior que a final', path: ['de'] });
export type FiltroFinanceiro = z.infer<typeof zFiltroFinanceiro>;

type TipoLanc = 'receita' | 'despesa';
type Ctx = { trx: Trx; f: FiltroFinanceiro; hoje: string };

/* ============================== Utilitários ============================== */

const r2 = (v: number) => Math.round(v * 100) / 100;
const num = (v: unknown) => Number(v ?? 0) || 0;
const dataBr = (iso: string) => iso.slice(0, 10).split('-').reverse().join('/');
const diasEntre = (de: string, ate: string) => Math.round((Date.parse(`${ate}T00:00:00Z`) - Date.parse(`${de}T00:00:00Z`)) / 86_400_000);
const comparar = (a: string, b: string) => a.localeCompare(b, 'pt-BR', { numeric: true, sensitivity: 'base' });

const SEM_AGRUPAR: Agrupamento = { chave: '', titulo: 'Sem agrupar' };
const SEM_CATEGORIA = 'Sem categoria';
const SEM_CENTRO = 'Sem centro de custo';
const NAO_INFORMADO = 'Não informado';
const RATEIO = 'Rateio (várias categorias)';

function textoPeriodo(f: FiltroFinanceiro) {
  if (f.de && f.ate) return `${dataBr(f.de)} a ${dataBr(f.ate)}`;
  if (f.de) return `A partir de ${dataBr(f.de)}`;
  if (f.ate) return `Até ${dataBr(f.ate)}`;
  return 'Todo o período';
}

function exigirPeriodo(f: FiltroFinanceiro) {
  if (!f.de || !f.ate) throw requisicaoInvalida('Escolha o período do relatório', { de: 'Campo obrigatório' });
  return { de: f.de, ate: f.ate };
}

/** Divide `valor` pelos pesos; os centavos que sobram vão para a última parte (a soma bate com o valor) */
function dividir(valor: number, pesos: number[]): number[] {
  if (pesos.length <= 1) return [r2(valor)];
  const partes = pesos.map((p) => r2(valor * p));
  partes[partes.length - 1] = r2(partes[partes.length - 1] + r2(valor - partes.reduce((s, v) => s + v, 0)));
  return partes;
}

/** "Descrição (2/3)" quando o lançamento tem mais de uma parcela */
function rotuloParcela(x: { descricao: string; descricaoParcela?: string | null; numero: number; totalParcelas: number }) {
  const base = x.descricaoParcela || x.descricao;
  return x.totalParcelas > 1 ? `${base} (${x.numero}/${x.totalParcelas})` : base;
}

const soma = (linhas: Linha[], chave: string) => r2(linhas.reduce((s, l) => s + num(l[chave]), 0));

/** Ids em lotes (listas muito grandes no IN) */
function lotes<T>(lista: T[], tamanho = 1000): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < lista.length; i += tamanho) out.push(lista.slice(i, i + tamanho));
  return out;
}

/* ============================== Nomes ============================== */

interface Nomes {
  pessoa(id: string | null | undefined): string;
  categoria(id: string | null | undefined): string;
  /** Categoria superior (a própria, se não tiver) */
  grupo(id: string | null | undefined): string;
  centro(id: string | null | undefined): string;
  conta(id: string | null | undefined): string;
  forma(id: string | null | undefined): string;
  /** Contas caixinha: ficam fora do extrato (o giro do PDV se vê na Movimentação do caixa) */
  caixinhas: Set<string>;
  contaPadrao: string | null;
}

async function carregarNomes(trx: Trx, pessoaIds: Iterable<string | null | undefined>): Promise<Nomes> {
  const ids = [...new Set([...pessoaIds].filter((x): x is string => !!x))];
  const [categorias, centros, contas, formas] = await Promise.all([
    trx.selectFrom('categoriasFinanceiras').select(['id', 'nome', 'paiId']).execute(),
    trx.selectFrom('centrosCusto').select(['id', 'nome']).execute(),
    trx.selectFrom('contasFinanceiras').select(['id', 'nome', 'tipo', 'padrao']).execute(),
    trx.selectFrom('formasPagamento').select(['id', 'nome']).execute(),
  ]);
  const pessoas = new Map<string, string>();
  for (const lote of lotes(ids)) for (const p of await trx.selectFrom('pessoas').select(['id', 'nome']).where('id', 'in', lote).execute()) pessoas.set(p.id, p.nome);
  const mapa = <T extends { id: string; nome: string }>(l: T[]) => new Map(l.map((x) => [x.id, x.nome]));
  const nomeCategoria = mapa(categorias);
  const paiDe = new Map(categorias.map((c) => [c.id, c.paiId]));
  const nomeCentro = mapa(centros);
  const nomeConta = mapa(contas);
  const nomeForma = mapa(formas);
  return {
    pessoa: (id) => (id && pessoas.get(id)) || NAO_INFORMADO,
    categoria: (id) => (id && nomeCategoria.get(id)) || SEM_CATEGORIA,
    grupo: (id) => {
      if (!id || !nomeCategoria.has(id)) return SEM_CATEGORIA;
      let raiz = id;
      for (let i = 0; i < 10 && paiDe.get(raiz); i++) raiz = paiDe.get(raiz)!;
      return nomeCategoria.get(raiz) ?? SEM_CATEGORIA;
    },
    centro: (id) => (id && nomeCentro.get(id)) || SEM_CENTRO,
    conta: (id) => (id && nomeConta.get(id)) || NAO_INFORMADO,
    forma: (id) => (id && nomeForma.get(id)) || NAO_INFORMADO,
    caixinhas: new Set(contas.filter((c) => c.tipo === 'caixinha').map((c) => c.id)),
    contaPadrao: contas.find((c) => c.padrao)?.id ?? null,
  };
}

/* ============================== Leitura ============================== */

interface Rateio {
  categoriaId: string;
  centroId: string | null;
  valor: number;
}

/** Rateio dos lançamentos rateados (lançamento → partes) */
async function carregarRateios(trx: Trx, ids: Iterable<string>): Promise<Map<string, Rateio[]>> {
  const out = new Map<string, Rateio[]>();
  for (const lote of lotes([...new Set(ids)]))
    for (const r of await trx.selectFrom('lancamentoRateios').select(['lancamentoId', 'categoriaId', 'centroId', 'valor']).where('lancamentoId', 'in', lote).orderBy('ordem').execute())
      out.set(r.lancamentoId, [...(out.get(r.lancamentoId) ?? []), { categoriaId: r.categoriaId, centroId: r.centroId, valor: num(r.valor) }]);
  return out;
}

type BaseLanc = { lancamentoId: string; rateio: boolean; categoriaId: string | null; centroId: string | null };
type Parte = { categoriaId: string | null; centroId: string | null; peso: number };

/** Categorias/centros do lançamento com o peso de cada um (sem rateio: uma parte com peso 1) */
function partes(l: BaseLanc, rateios: Map<string, Rateio[]>): Parte[] {
  const rs = l.rateio ? rateios.get(l.lancamentoId) : undefined;
  if (!rs?.length) return [{ categoriaId: l.categoriaId, centroId: l.centroId, peso: 1 }];
  const total = rs.reduce((s, r) => s + r.valor, 0);
  return rs.map((r) => ({ categoriaId: r.categoriaId, centroId: r.centroId, peso: total > 0 ? r.valor / total : 1 / rs.length }));
}

interface ParcelaInfo extends BaseLanc {
  tipo: TipoLanc;
  pessoaId: string | null;
  descricao: string;
  descricaoParcela: string | null;
  competencia: string;
  contaId: string | null;
  contaParcelaId: string | null;
  numero: number;
  totalParcelas: number;
  vencimento: string;
  valor: number;
  perda: number;
  baixado: number;
}

/**
 * Parcelas com o total baixado. Filtros: tipo, vencimento no período, só as em aberto vencidas antes de uma data
 * (inadimplentes) ou só as de alguns lançamentos.
 */
async function carregarParcelas(
  trx: Trx,
  f: { tipo?: TipoLanc; de?: string; ate?: string; vencidasEmAbertoAntes?: string; lancamentoIds?: string[] },
): Promise<ParcelaInfo[]> {
  if (f.lancamentoIds && !f.lancamentoIds.length) return [];
  const consultar = async (ids?: string[]) => {
    let q = trx
      .selectFrom('lancamentoParcelas as p')
      .innerJoin('lancamentos as l', 'l.id', 'p.lancamentoId')
      .select([
        'l.id as lancamentoId',
        'l.tipo',
        'l.pessoaId',
        'l.descricao',
        'l.categoriaId',
        'l.centroId',
        'l.rateio',
        'l.competencia',
        'l.contaId',
        'p.contaId as contaParcelaId',
        'p.numero',
        'p.descricao as descricaoParcela',
        'p.vencimento',
        'p.valor',
        'p.perda',
      ])
      .select((eb) =>
        eb
          .selectFrom('parcelaBaixas as b')
          .select((sub) => sub.fn.sum<string>('b.valor').as('s'))
          .whereRef('b.parcelaId', '=', 'p.id')
          .as('baixado'),
      )
      .select((eb) => eb.selectFrom('lancamentoParcelas as p2').select(eb.fn.countAll<string>().as('n')).whereRef('p2.lancamentoId', '=', 'l.id').as('totalParcelas'));
    if (f.tipo) q = q.where('l.tipo', '=', f.tipo);
    if (f.de) q = q.where('p.vencimento', '>=', f.de);
    if (f.ate) q = q.where('p.vencimento', '<=', f.ate);
    if (ids) q = q.where('l.id', 'in', ids);
    if (f.vencidasEmAbertoAntes)
      q = q
        .where('p.vencimento', '<', f.vencidasEmAbertoAntes)
        .where(sql<boolean>`p.valor - p.perda - coalesce((select sum(b2.valor) from parcela_baixas b2 where b2.parcela_id = p.id), 0) > 0.004`);
    return q.orderBy('p.vencimento').orderBy('l.descricao').orderBy('p.numero').execute();
  };
  const linhas = f.lancamentoIds ? (await Promise.all(lotes(f.lancamentoIds).map((l) => consultar(l)))).flat() : await consultar();
  return linhas.map((p) => ({
    lancamentoId: p.lancamentoId,
    tipo: p.tipo,
    pessoaId: p.pessoaId,
    descricao: p.descricao,
    descricaoParcela: p.descricaoParcela,
    categoriaId: p.categoriaId,
    centroId: p.centroId,
    rateio: p.rateio,
    competencia: String(p.competencia),
    contaId: p.contaId,
    contaParcelaId: p.contaParcelaId,
    numero: p.numero,
    totalParcelas: num(p.totalParcelas),
    vencimento: String(p.vencimento),
    valor: num(p.valor),
    perda: num(p.perda),
    baixado: r2(num(p.baixado)),
  }));
}

/** Situação da parcela hoje */
function saldoParcela(p: ParcelaInfo, hoje: string) {
  const aberto = r2(Math.max(0, p.valor - p.baixado - p.perda));
  const vencida = aberto > 0.004 && p.vencimento < hoje;
  const situacao = aberto > 0.004 ? (vencida ? 'Vencido' : 'A vencer') : p.perda > 0.004 ? 'Perda' : p.tipo === 'receita' ? 'Recebido' : 'Pago';
  return { aberto, vencido: vencida ? aberto : 0, aVencer: vencida ? 0 : aberto, situacao };
}

interface BaixaInfo extends BaseLanc {
  tipo: TipoLanc;
  pessoaId: string | null;
  descricao: string;
  descricaoParcela: string | null;
  numero: number;
  totalParcelas: number;
  data: string;
  valor: number;
  juros: number;
  multa: number;
  desconto: number;
  /** valor + juros + multa − desconto */
  total: number;
  contaId: string;
  formaId: string | null;
}

/** Baixas (pagamentos/recebimentos) feitas no período */
async function carregarBaixas(trx: Trx, f: { tipo?: TipoLanc; de: string; ate: string }): Promise<BaixaInfo[]> {
  let q = trx
    .selectFrom('parcelaBaixas as b')
    .innerJoin('lancamentoParcelas as p', 'p.id', 'b.parcelaId')
    .innerJoin('lancamentos as l', 'l.id', 'p.lancamentoId')
    .select([
      'l.id as lancamentoId',
      'l.tipo',
      'l.pessoaId',
      'l.descricao',
      'l.categoriaId',
      'l.centroId',
      'l.rateio',
      'l.formaPagamentoId as formaLancamento',
      'p.numero',
      'p.descricao as descricaoParcela',
      'p.formaPagamentoId as formaParcela',
      'b.data',
      'b.valor',
      'b.juros',
      'b.multa',
      'b.desconto',
      'b.contaId',
      'b.formaPagamentoId',
    ])
    .select((eb) => eb.selectFrom('lancamentoParcelas as p2').select(eb.fn.countAll<string>().as('n')).whereRef('p2.lancamentoId', '=', 'l.id').as('totalParcelas'))
    .where('b.data', '>=', f.de)
    .where('b.data', '<=', f.ate);
  if (f.tipo) q = q.where('l.tipo', '=', f.tipo);
  const linhas = await q.orderBy('b.data').orderBy('b.codigo').execute();
  return linhas.map((b) => {
    const valor = num(b.valor);
    const juros = num(b.juros);
    const multa = num(b.multa);
    const desconto = num(b.desconto);
    return {
      lancamentoId: b.lancamentoId,
      tipo: b.tipo,
      pessoaId: b.pessoaId,
      descricao: b.descricao,
      descricaoParcela: b.descricaoParcela,
      categoriaId: b.categoriaId,
      centroId: b.centroId,
      rateio: b.rateio,
      numero: b.numero,
      totalParcelas: num(b.totalParcelas),
      data: String(b.data),
      valor,
      juros,
      multa,
      desconto,
      total: r2(valor + juros + multa - desconto),
      contaId: b.contaId,
      formaId: b.formaPagamentoId ?? b.formaParcela ?? b.formaLancamento ?? null,
    };
  });
}

interface Ocorrencia extends BaseLanc {
  tipo: TipoLanc;
  pessoaId: string | null;
  descricao: string;
  codigo: number;
  competencia: string;
  valor: number;
  rateios: Rateio[];
}

/** Lançamentos pela competência no período (recorrente: cada ocorrência no seu mês, como no DRE) */
async function carregarOcorrencias(trx: Trx, f: { tipo?: TipoLanc; de: string; ate: string }): Promise<Ocorrencia[]> {
  const lancs = await listarLancamentos(trx, { tipo: f.tipo, de: f.de, ate: f.ate, campo: 'competencia' });
  const out: Ocorrencia[] = [];
  for (const d of lancs) {
    const recorrencia = d.recorrencia as { cada: number; frequencia: 'dia' | 'semana' | 'mes' | 'ano' } | undefined;
    const ocorrencias =
      d.repetir && recorrencia
        ? d.parcelas.map((p) => ({ competencia: dataOcorrencia(d.competencia, recorrencia, p.numero - 1), valor: p.valor }))
        : [{ competencia: d.competencia, valor: d.valor }];
    for (const o of ocorrencias) {
      if (o.competencia < f.de || o.competencia > f.ate) continue;
      out.push({
        lancamentoId: d.id,
        tipo: d.tipo,
        pessoaId: d.fornecedorId || null,
        descricao: d.descricao,
        codigo: d.codigo,
        competencia: o.competencia,
        valor: o.valor,
        rateio: d.rateio,
        categoriaId: d.categoriaId || null,
        centroId: d.centroId || null,
        rateios: d.rateios.map((r) => ({ categoriaId: r.categoriaId, centroId: r.centroId || null, valor: r.valor })),
      });
    }
  }
  return out.sort((a, b) => a.competencia.localeCompare(b.competencia) || comparar(a.descricao, b.descricao));
}

/** Fatos (tipo, categoria, centro, data, valor) na data escolhida: competência, vencimento ou pagamento */
async function carregarFatos(trx: Trx, base: 'competencia' | 'vencimento' | 'pagamento', f: { tipo?: TipoLanc; de: string; ate: string }) {
  type Fato = { tipo: TipoLanc; categoriaId: string | null; centroId: string | null; data: string; valor: number };
  const fatos: Fato[] = [];
  const abrir = (l: BaseLanc & { tipo: TipoLanc }, data: string, valor: number, rateios: Map<string, Rateio[]>) => {
    const ps = partes(l, rateios);
    const valores = dividir(valor, ps.map((p) => p.peso));
    ps.forEach((p, i) => fatos.push({ tipo: l.tipo, categoriaId: p.categoriaId, centroId: p.centroId, data, valor: valores[i] }));
  };
  if (base === 'competencia') {
    const ocs = await carregarOcorrencias(trx, f);
    const rateios = new Map(ocs.filter((o) => o.rateio).map((o) => [o.lancamentoId, o.rateios]));
    for (const o of ocs) abrir(o, o.competencia, o.valor, rateios);
  } else if (base === 'vencimento') {
    const ps = await carregarParcelas(trx, f);
    const rateios = await carregarRateios(trx, ps.filter((p) => p.rateio).map((p) => p.lancamentoId));
    for (const p of ps) abrir(p, p.vencimento, p.valor, rateios);
  } else {
    const bs = await carregarBaixas(trx, f);
    const rateios = await carregarRateios(trx, bs.filter((b) => b.rateio).map((b) => b.lancamentoId));
    for (const b of bs) abrir(b, b.data, b.total, rateios);
  }
  return fatos;
}

const ROTULO_DATA = { competencia: 'competência', vencimento: 'vencimento', pagamento: 'pagamento ou recebimento' } as const;

/* ============================== Relatórios ============================== */

/** Análise de pagamentos / recebimentos: cada baixa do período, dividida pelo rateio */
async function analiseBaixas(c: Ctx, chave: string, titulo: string, tipo: TipoLanc): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const baixas = await carregarBaixas(c.trx, { tipo, de, ate });
  const [nomes, rateios] = await Promise.all([carregarNomes(c.trx, baixas.map((b) => b.pessoaId)), carregarRateios(c.trx, baixas.filter((b) => b.rateio).map((b) => b.lancamentoId))]);
  const receber = tipo === 'receita';
  const linhas: Linha[] = [];
  for (const b of baixas) {
    const ps = partes(b, rateios);
    const pesos = ps.map((p) => p.peso);
    const [valores, encargos, descontos, totais] = [dividir(b.valor, pesos), dividir(b.juros + b.multa, pesos), dividir(b.desconto, pesos), dividir(b.total, pesos)];
    ps.forEach((p, i) =>
      linhas.push({
        data: b.data,
        pessoa: nomes.pessoa(b.pessoaId),
        descricao: rotuloParcela(b),
        categoria: nomes.categoria(p.categoriaId),
        centro: nomes.centro(p.centroId),
        conta: nomes.conta(b.contaId),
        valor: valores[i],
        encargos: encargos[i],
        desconto: descontos[i],
        total: totais[i],
      }),
    );
  }
  return {
    chave,
    titulo,
    info: [[`Período (data do ${receber ? 'recebimento' : 'pagamento'})`, textoPeriodo(c.f)]],
    colunas: [
      { chave: 'data', titulo: receber ? 'Recebido em' : 'Pago em', tipo: 'data' },
      { chave: 'pessoa', titulo: receber ? 'Cliente' : 'Fornecedor', tipo: 'texto' },
      { chave: 'descricao', titulo: 'Descrição', tipo: 'texto' },
      { chave: 'categoria', titulo: 'Categoria', tipo: 'texto' },
      { chave: 'centro', titulo: 'Centro de custo', tipo: 'texto' },
      { chave: 'conta', titulo: receber ? 'Conta de destino' : 'Conta de origem', tipo: 'texto' },
      { chave: 'valor', titulo: 'Valor (R$)', tipo: 'moeda', soma: true },
      { chave: 'encargos', titulo: 'Juros e multa (R$)', tipo: 'moeda', soma: true },
      { chave: 'desconto', titulo: 'Desconto (R$)', tipo: 'moeda', soma: true },
      { chave: 'total', titulo: receber ? 'Total recebido (R$)' : 'Total pago (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [
      SEM_AGRUPAR,
      { chave: 'categoria', titulo: 'Categoria' },
      { chave: 'pessoa', titulo: receber ? 'Cliente' : 'Fornecedor' },
      { chave: 'centro', titulo: 'Centro de custo' },
      { chave: 'conta', titulo: 'Conta' },
      { chave: 'data', titulo: 'Mês', mes: true },
    ],
    destaques: [
      { rotulo: receber ? 'Total recebido' : 'Total pago', valor: soma(linhas, 'total'), tipo: 'moeda', tom: receber ? 'entrada' : 'saida' },
      { rotulo: receber ? 'Juros e multa recebidos' : 'Juros e multa pagos', valor: soma(linhas, 'encargos'), tipo: 'moeda' },
      { rotulo: receber ? 'Descontos concedidos' : 'Descontos obtidos', valor: soma(linhas, 'desconto'), tipo: 'moeda' },
      { rotulo: receber ? 'Recebimentos' : 'Pagamentos', valor: baixas.length, tipo: 'inteiro' },
    ],
    vazio: receber ? 'Nenhum recebimento no período.' : 'Nenhum pagamento no período.',
  };
}

function faixaAtraso(dias: number) {
  if (dias <= 30) return '1 a 30 dias';
  if (dias <= 60) return '31 a 60 dias';
  if (dias <= 90) return '61 a 90 dias';
  return 'Mais de 90 dias';
}

/** Análise de inadimplentes: parcelas a receber vencidas (até ontem) com saldo em aberto */
async function inadimplentes(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const parcelas = await carregarParcelas(c.trx, { tipo: 'receita', de: c.f.de, ate: c.f.ate, vencidasEmAbertoAntes: c.hoje });
  const nomes = await carregarNomes(c.trx, parcelas.map((p) => p.pessoaId));
  const linhas: Linha[] = parcelas
    .map((p) => {
      const dias = diasEntre(p.vencimento, c.hoje);
      return {
        pessoa: nomes.pessoa(p.pessoaId),
        descricao: rotuloParcela(p),
        vencimento: p.vencimento,
        dias,
        faixa: faixaAtraso(dias),
        valor: p.valor,
        recebido: p.baixado,
        aberto: saldoParcela(p, c.hoje).aberto,
      };
    })
    .sort((a, b) => comparar(a.pessoa, b.pessoa) || a.vencimento.localeCompare(b.vencimento));
  return {
    chave,
    titulo,
    info: [
      ['Posição em', dataBr(c.hoje)],
      ['Vencimento', textoPeriodo(c.f)],
    ],
    colunas: [
      { chave: 'pessoa', titulo: 'Cliente', tipo: 'texto' },
      { chave: 'descricao', titulo: 'Descrição', tipo: 'texto' },
      { chave: 'vencimento', titulo: 'Vencimento', tipo: 'data' },
      { chave: 'dias', titulo: 'Dias em atraso', tipo: 'inteiro' },
      { chave: 'faixa', titulo: 'Faixa de atraso', tipo: 'texto' },
      { chave: 'valor', titulo: 'Valor da parcela (R$)', tipo: 'moeda', soma: true },
      { chave: 'recebido', titulo: 'Recebido (R$)', tipo: 'moeda', soma: true },
      { chave: 'aberto', titulo: 'Em aberto (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [{ chave: 'pessoa', titulo: 'Cliente' }, { chave: 'faixa', titulo: 'Faixa de atraso' }, SEM_AGRUPAR],
    destaques: [
      { rotulo: 'Total vencido', valor: soma(linhas, 'aberto'), tipo: 'moeda', tom: 'alerta' },
      { rotulo: 'Clientes', valor: new Set(linhas.map((l) => l.pessoa)).size, tipo: 'inteiro' },
      { rotulo: 'Parcelas vencidas', valor: linhas.length, tipo: 'inteiro' },
      { rotulo: 'Maior atraso', valor: linhas.reduce((m, l) => Math.max(m, num(l.dias)), 0), tipo: 'inteiro', sufixo: ' dias' },
    ],
    vazio: 'Nenhum cliente com parcela vencida em aberto.',
  };
}

/** Análise por categorias / por centros de custo: parcelas que vencem no período, com a situação de cada valor */
async function analiseAgrupada(c: Ctx, chave: string, titulo: string, porCentro: boolean): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const tipo = c.f.tipo && c.f.tipo !== 'ambos' ? c.f.tipo : undefined;
  const parcelas = await carregarParcelas(c.trx, { tipo, de, ate });
  const [nomes, rateios] = await Promise.all([carregarNomes(c.trx, []), carregarRateios(c.trx, parcelas.filter((p) => p.rateio).map((p) => p.lancamentoId))]);
  type Acc = { tipo: TipoLanc; categoriaId: string | null; centroId: string | null; aVencer: number; vencido: number; baixado: number; perda: number; total: number };
  const acc = new Map<string, Acc>();
  for (const p of parcelas) {
    const s = saldoParcela(p, c.hoje);
    const ps = partes(p, rateios);
    const pesos = ps.map((x) => x.peso);
    const [aVencer, vencido, baixado, perda, total] = [dividir(s.aVencer, pesos), dividir(s.vencido, pesos), dividir(p.baixado, pesos), dividir(p.perda, pesos), dividir(p.valor, pesos)];
    ps.forEach((x, i) => {
      const k = `${p.tipo}|${x.categoriaId ?? ''}|${x.centroId ?? ''}`;
      const a = acc.get(k) ?? { tipo: p.tipo, categoriaId: x.categoriaId, centroId: x.centroId, aVencer: 0, vencido: 0, baixado: 0, perda: 0, total: 0 };
      a.aVencer = r2(a.aVencer + aVencer[i]);
      a.vencido = r2(a.vencido + vencido[i]);
      a.baixado = r2(a.baixado + baixado[i]);
      a.perda = r2(a.perda + perda[i]);
      a.total = r2(a.total + total[i]);
      acc.set(k, a);
    });
  }
  const linhas: Linha[] = [...acc.values()]
    .map((a) => ({
      tipo: a.tipo === 'receita' ? 'Receitas' : 'Despesas',
      categoria: nomes.categoria(a.categoriaId),
      grupo: nomes.grupo(a.categoriaId),
      centro: nomes.centro(a.centroId),
      aVencer: a.aVencer,
      vencido: a.vencido,
      baixado: a.baixado,
      perda: a.perda,
      total: a.total,
    }))
    .sort((a, b) =>
      porCentro
        ? comparar(a.centro, b.centro) || comparar(a.tipo, b.tipo) || comparar(a.categoria, b.categoria)
        : comparar(a.tipo, b.tipo) || comparar(a.categoria, b.categoria) || comparar(a.centro, b.centro),
    );
  const deTipo = (t: string, k: string) => soma(linhas.filter((l) => l.tipo === t), k);
  const colTipo: Coluna = { chave: 'tipo', titulo: 'Tipo', tipo: 'texto' };
  const colCategoria: Coluna = { chave: 'categoria', titulo: 'Categoria', tipo: 'texto' };
  const colCentro: Coluna = { chave: 'centro', titulo: 'Centro de custo', tipo: 'texto' };
  return {
    chave,
    titulo,
    info: [
      ['Período (vencimento)', textoPeriodo(c.f)],
      ['Lançamentos', tipo === 'receita' ? 'Receitas' : tipo === 'despesa' ? 'Despesas' : 'Receitas e despesas'],
    ],
    colunas: [
      ...(porCentro ? [colCentro, colTipo, colCategoria] : [colTipo, colCategoria, colCentro]),
      { chave: 'aVencer', titulo: 'A vencer (R$)', tipo: 'moeda', soma: true },
      { chave: 'vencido', titulo: 'Vencido (R$)', tipo: 'moeda', soma: true },
      { chave: 'baixado', titulo: 'Baixado (R$)', tipo: 'moeda', soma: true },
      { chave: 'perda', titulo: 'Perda (R$)', tipo: 'moeda', soma: true },
      { chave: 'total', titulo: 'Total (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: porCentro
      ? [{ chave: 'centro', titulo: 'Centro de custo' }, { chave: 'tipo', titulo: 'Tipo' }, SEM_AGRUPAR]
      : [{ chave: 'tipo', titulo: 'Tipo' }, { chave: 'grupo', titulo: 'Categoria superior' }, SEM_AGRUPAR],
    destaques: [
      ...(tipo !== 'despesa'
        ? [
            { rotulo: 'A receber (em aberto)', valor: r2(deTipo('Receitas', 'aVencer') + deTipo('Receitas', 'vencido')), tipo: 'moeda' as const, tom: 'entrada' as const },
            { rotulo: 'Vencido a receber', valor: deTipo('Receitas', 'vencido'), tipo: 'moeda' as const, tom: 'alerta' as const },
          ]
        : []),
      ...(tipo !== 'receita'
        ? [
            { rotulo: 'A pagar (em aberto)', valor: r2(deTipo('Despesas', 'aVencer') + deTipo('Despesas', 'vencido')), tipo: 'moeda' as const, tom: 'saida' as const },
            { rotulo: 'Vencido a pagar', valor: deTipo('Despesas', 'vencido'), tipo: 'moeda' as const, tom: 'alerta' as const },
          ]
        : []),
    ],
    vazio: 'Nenhum lançamento com vencimento no período.',
  };
}

/** Gráfico de despesas/receitas por categoria: quanto cada categoria pesa no total do período */
async function graficoPorCategoria(c: Ctx, chave: string, titulo: string, tipo: TipoLanc): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const base = c.f.data ?? 'competencia';
  const [fatos, nomes] = await Promise.all([carregarFatos(c.trx, base, { tipo, de, ate }), carregarNomes(c.trx, [])]);
  const porCategoria = new Map<string, number>();
  for (const f of fatos) porCategoria.set(f.categoriaId ?? '', r2((porCategoria.get(f.categoriaId ?? '') ?? 0) + f.valor));
  const total = r2([...porCategoria.values()].reduce((s, v) => s + v, 0));
  const linhas: Linha[] = [...porCategoria.entries()]
    .filter(([, v]) => Math.abs(v) > 0.004)
    .map(([id, valor]) => ({ categoria: nomes.categoria(id || null), grupo: nomes.grupo(id || null), valor, percentual: total ? r2((valor / total) * 100) : 0 }))
    .sort((a, b) => b.valor - a.valor || comparar(a.categoria, b.categoria));
  const receita = tipo === 'receita';
  return {
    chave,
    titulo,
    info: [[`Período (${ROTULO_DATA[base]})`, textoPeriodo(c.f)]],
    colunas: [
      { chave: 'categoria', titulo: 'Categoria', tipo: 'texto' },
      { chave: 'grupo', titulo: 'Categoria superior', tipo: 'texto' },
      { chave: 'valor', titulo: 'Valor (R$)', tipo: 'moeda', soma: true },
      { chave: 'percentual', titulo: '% do total', tipo: 'percentual', soma: true },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR, { chave: 'grupo', titulo: 'Categoria superior' }],
    destaques: [
      { rotulo: receita ? 'Total de receitas' : 'Total de despesas', valor: total, tipo: 'moeda', tom: receita ? 'entrada' : 'saida' },
      { rotulo: 'Categorias', valor: linhas.length, tipo: 'inteiro' },
    ],
    grafico: { tipo: 'barras', rotulo: 'categoria', valor: 'valor' },
    vazio: receita ? 'Nenhuma receita no período.' : 'Nenhuma despesa no período.',
  };
}

/** Gráfico de receitas e despesas por vencimento: por dia (até 62 dias) ou por mês */
async function graficoPorVencimento(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const parcelas = await carregarParcelas(c.trx, { de, ate });
  const porDia = diasEntre(de, ate) <= 62;
  const chaves: string[] = [];
  if (porDia) for (let d = de; d <= ate; d = somarDias(d, 1)) chaves.push(d);
  else chaves.push(...mesesEntre(de, ate));
  const linhas = new Map(chaves.map((k) => [k, { periodo: k, receitas: 0, despesas: 0, saldo: 0 }]));
  for (const p of parcelas) {
    const l = linhas.get(porDia ? p.vencimento : p.vencimento.slice(0, 7));
    if (!l) continue;
    if (p.tipo === 'receita') l.receitas = r2(l.receitas + p.valor);
    else l.despesas = r2(l.despesas + p.valor);
    l.saldo = r2(l.receitas - l.despesas);
  }
  const lista: Linha[] = [...linhas.values()];
  return {
    chave,
    titulo,
    info: [['Período (vencimento)', textoPeriodo(c.f)]],
    colunas: [
      { chave: 'periodo', titulo: porDia ? 'Vencimento' : 'Mês de vencimento', tipo: porDia ? 'data' : 'mes' },
      { chave: 'receitas', titulo: 'Receitas (R$)', tipo: 'moeda', soma: true },
      { chave: 'despesas', titulo: 'Despesas (R$)', tipo: 'moeda', soma: true },
      { chave: 'saldo', titulo: 'Saldo (R$)', tipo: 'moeda', soma: true },
    ],
    // Sem parcela nenhuma no período: a tela mostra o vazio, não um gráfico zerado
    linhas: parcelas.length ? lista : [],
    agrupamentos: [SEM_AGRUPAR],
    destaques: [
      { rotulo: 'Receitas', valor: soma(lista, 'receitas'), tipo: 'moeda', tom: 'entrada' },
      { rotulo: 'Despesas', valor: soma(lista, 'despesas'), tipo: 'moeda', tom: 'saida' },
      { rotulo: 'Saldo', valor: soma(lista, 'saldo'), tipo: 'moeda' },
    ],
    grafico: {
      tipo: 'colunas',
      eixo: 'periodo',
      series: [
        { chave: 'receitas', titulo: 'Receitas' },
        { chave: 'despesas', titulo: 'Despesas', negativo: true },
      ],
    },
    vazio: 'Nenhuma conta a receber ou a pagar vence no período.',
  };
}

/** Até 8 linhas no gráfico: os 7 centros de maior movimento e o resto em "Outros centros" */
const MAX_SERIES = 8;

/** Gráfico de saldo mensal por centro de custo: receitas − despesas de cada centro, mês a mês */
async function graficoSaldoCentros(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const base = c.f.data ?? 'competencia';
  const [fatos, nomes] = await Promise.all([carregarFatos(c.trx, base, { de, ate }), carregarNomes(c.trx, [])]);
  const meses = mesesEntre(de, ate);
  const movimento = new Map<string, number>();
  for (const f of fatos) movimento.set(f.centroId ?? '', (movimento.get(f.centroId ?? '') ?? 0) + Math.abs(f.valor));
  const ordem = [...movimento.entries()].sort((a, b) => b[1] - a[1] || comparar(nomes.centro(a[0] || null), nomes.centro(b[0] || null))).map(([id]) => id);
  const principais = ordem.length > MAX_SERIES ? ordem.slice(0, MAX_SERIES - 1) : ordem;
  const temOutros = ordem.length > principais.length;
  const serie = (id: string) => (principais.includes(id) ? `c${principais.indexOf(id)}` : 'outros');
  const series = [...principais.map((id, i) => ({ chave: `c${i}`, titulo: nomes.centro(id || null) })), ...(temOutros ? [{ chave: 'outros', titulo: 'Outros centros' }] : [])];
  const linhas = new Map<string, Linha>(meses.map((m) => [m, { mes: m, ...Object.fromEntries(series.map((s) => [s.chave, 0])), total: 0 }]));
  for (const f of fatos) {
    const l = linhas.get(f.data.slice(0, 7));
    if (!l) continue;
    const v = f.tipo === 'receita' ? f.valor : -f.valor;
    const k = serie(f.centroId ?? '');
    l[k] = r2(num(l[k]) + v);
    l.total = r2(num(l.total) + v);
  }
  const lista = [...linhas.values()];
  return {
    chave,
    titulo,
    info: [[`Período (${ROTULO_DATA[base]})`, textoPeriodo(c.f)]],
    colunas: [
      { chave: 'mes', titulo: 'Mês', tipo: 'mes' },
      ...series.map((s) => ({ chave: s.chave, titulo: `${s.titulo} (R$)`, tipo: 'moeda' as const, soma: true })),
      { chave: 'total', titulo: 'Total (R$)', tipo: 'moeda', soma: true },
    ],
    linhas: fatos.length ? lista : [],
    agrupamentos: [SEM_AGRUPAR],
    destaques: [
      { rotulo: 'Resultado do período', valor: soma(lista, 'total'), tipo: 'moeda' },
      { rotulo: 'Centros de custo', valor: ordem.length, tipo: 'inteiro' },
    ],
    grafico: { tipo: 'linhas', eixo: 'mes', series },
    vazio: 'Nenhum lançamento no período.',
  };
}

/** Posição de contas por cliente/fornecedor: totais de cada pessoa (soma no banco: aguenta todo o período) */
async function posicaoPorPessoa(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const tipo: TipoLanc = c.f.tipo === 'despesa' ? 'despesa' : 'receita';
  const receber = tipo === 'receita';
  const aberto = sql`greatest(p.valor - p.perda - coalesce(bx.s, 0), 0)`;
  const { rows } = await sql<{ pessoaId: string | null; parcelas: string; total: string; baixado: string; perda: string; vencido: string; aVencer: string }>`
    select l.pessoa_id as "pessoaId",
      count(*) as "parcelas",
      sum(p.valor) as "total",
      sum(coalesce(bx.s, 0)) as "baixado",
      sum(p.perda) as "perda",
      sum(case when p.vencimento < ${c.hoje}::date then ${aberto} else 0 end) as "vencido",
      sum(case when p.vencimento >= ${c.hoje}::date then ${aberto} else 0 end) as "aVencer"
    from lancamento_parcelas p
    join lancamentos l on l.id = p.lancamento_id
    left join (select parcela_id, sum(valor) as s from parcela_baixas group by parcela_id) bx on bx.parcela_id = p.id
    where l.tipo = ${tipo}
      ${c.f.de ? sql`and p.vencimento >= ${c.f.de}::date` : sql``}
      ${c.f.ate ? sql`and p.vencimento <= ${c.f.ate}::date` : sql``}
    group by l.pessoa_id`.execute(c.trx);
  const nomes = await carregarNomes(c.trx, rows.map((r) => r.pessoaId));
  const linhas: Linha[] = rows
    .map((r) => ({
      pessoa: nomes.pessoa(r.pessoaId),
      parcelas: num(r.parcelas),
      aVencer: r2(num(r.aVencer)),
      vencido: r2(num(r.vencido)),
      baixado: r2(num(r.baixado)),
      ...(receber ? { perda: r2(num(r.perda)) } : {}),
      total: r2(num(r.total)),
    }))
    .sort((a, b) => comparar(a.pessoa, b.pessoa));
  return {
    chave,
    titulo,
    info: [
      ['Contas', receber ? 'A receber (clientes)' : 'A pagar (fornecedores)'],
      ['Vencimento', textoPeriodo(c.f)],
      ['Posição em', dataBr(c.hoje)],
    ],
    colunas: [
      { chave: 'pessoa', titulo: receber ? 'Cliente' : 'Fornecedor', tipo: 'texto' },
      { chave: 'parcelas', titulo: 'Parcelas', tipo: 'inteiro', soma: true },
      { chave: 'aVencer', titulo: 'A vencer (R$)', tipo: 'moeda', soma: true },
      { chave: 'vencido', titulo: 'Vencido (R$)', tipo: 'moeda', soma: true },
      { chave: 'baixado', titulo: receber ? 'Recebido (R$)' : 'Pago (R$)', tipo: 'moeda', soma: true },
      ...(receber ? [{ chave: 'perda', titulo: 'Perda (R$)', tipo: 'moeda' as const, soma: true }] : []),
      { chave: 'total', titulo: 'Total (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR],
    destaques: [
      { rotulo: 'A vencer', valor: soma(linhas, 'aVencer'), tipo: 'moeda', tom: receber ? 'entrada' : 'saida' },
      { rotulo: 'Vencido', valor: soma(linhas, 'vencido'), tipo: 'moeda', tom: 'alerta' },
      { rotulo: receber ? 'Recebido' : 'Pago', valor: soma(linhas, 'baixado'), tipo: 'moeda' },
      { rotulo: receber ? 'Clientes' : 'Fornecedores', valor: linhas.length, tipo: 'inteiro' },
    ],
    vazio: receber ? 'Nenhuma conta a receber no período.' : 'Nenhuma conta a pagar no período.',
  };
}

/** Relação de contas a receber/pagar: cada parcela que vence no período, com a situação */
async function relacaoContas(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const tipo = c.f.tipo && c.f.tipo !== 'ambos' ? c.f.tipo : undefined;
  const parcelas = await carregarParcelas(c.trx, { tipo, de, ate });
  const nomes = await carregarNomes(c.trx, parcelas.map((p) => p.pessoaId));
  const linhas: Linha[] = parcelas.map((p) => {
    const s = saldoParcela(p, c.hoje);
    return {
      vencimento: p.vencimento,
      tipo: p.tipo === 'receita' ? 'A receber' : 'A pagar',
      pessoa: nomes.pessoa(p.pessoaId),
      descricao: rotuloParcela(p),
      categoria: p.rateio ? RATEIO : nomes.categoria(p.categoriaId),
      valor: p.valor,
      baixado: p.baixado,
      perda: p.perda,
      aberto: s.aberto,
      situacao: s.situacao,
    };
  });
  const de_ = (t: string, k: string, pred: (l: Linha) => boolean = () => true) => soma(linhas.filter((l) => l.tipo === t && pred(l)), k);
  const vencida = (l: Linha) => l.situacao === 'Vencido';
  const destaques: Destaque[] = [];
  if (tipo !== 'despesa')
    destaques.push(
      { rotulo: 'A receber (em aberto)', valor: de_('A receber', 'aberto'), tipo: 'moeda', tom: 'entrada' },
      { rotulo: 'Vencido a receber', valor: de_('A receber', 'aberto', vencida), tipo: 'moeda', tom: 'alerta' },
    );
  if (tipo !== 'receita')
    destaques.push(
      { rotulo: 'A pagar (em aberto)', valor: de_('A pagar', 'aberto'), tipo: 'moeda', tom: 'saida' },
      { rotulo: 'Vencido a pagar', valor: de_('A pagar', 'aberto', vencida), tipo: 'moeda', tom: 'alerta' },
    );
  return {
    chave,
    titulo,
    info: [
      ['Período (vencimento)', textoPeriodo(c.f)],
      ['Contas', tipo === 'receita' ? 'A receber' : tipo === 'despesa' ? 'A pagar' : 'A receber e a pagar'],
      ['Posição em', dataBr(c.hoje)],
    ],
    colunas: [
      { chave: 'vencimento', titulo: 'Vencimento', tipo: 'data' },
      { chave: 'tipo', titulo: 'Tipo', tipo: 'texto' },
      { chave: 'pessoa', titulo: 'Cliente/Fornecedor', tipo: 'texto' },
      { chave: 'descricao', titulo: 'Descrição', tipo: 'texto' },
      { chave: 'categoria', titulo: 'Categoria', tipo: 'texto' },
      { chave: 'valor', titulo: 'Valor (R$)', tipo: 'moeda', soma: true },
      { chave: 'baixado', titulo: 'Baixado (R$)', tipo: 'moeda', soma: true },
      { chave: 'perda', titulo: 'Perda (R$)', tipo: 'moeda', soma: true },
      { chave: 'aberto', titulo: 'Em aberto (R$)', tipo: 'moeda', soma: true },
      { chave: 'situacao', titulo: 'Situação', tipo: 'texto' },
    ],
    linhas,
    agrupamentos: [
      SEM_AGRUPAR,
      { chave: 'situacao', titulo: 'Situação' },
      { chave: 'tipo', titulo: 'Tipo' },
      { chave: 'pessoa', titulo: 'Cliente/Fornecedor' },
      { chave: 'categoria', titulo: 'Categoria' },
      { chave: 'vencimento', titulo: 'Mês', mes: true },
    ],
    destaques,
    vazio: 'Nenhuma conta vence no período.',
  };
}

/**
 * Relação de lançamentos no caixa: o que entrou e saiu das contas no período (baixas e transferências) e o que
 * está previsto (o saldo em aberto das parcelas, no vencimento). Como no extrato, sem as contas caixinha.
 */
async function lancamentosNoCaixa(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const situacao = c.f.situacao ?? 'todos';
  const realizados = situacao !== 'previstos';
  const previstos = situacao !== 'realizados';
  const [baixas, parcelas, transferencias] = await Promise.all([
    realizados ? carregarBaixas(c.trx, { de, ate }) : Promise.resolve([]),
    previstos ? carregarParcelas(c.trx, { de, ate }) : Promise.resolve([]),
    realizados
      ? c.trx.selectFrom('transferencias').select(['data', 'contaOrigemId', 'contaDestinoId', 'valor', 'descricao']).where('data', '>=', de).where('data', '<=', ate).orderBy('data').execute()
      : Promise.resolve([]),
  ]);
  const nomes = await carregarNomes(c.trx, [...baixas.map((b) => b.pessoaId), ...parcelas.map((p) => p.pessoaId)]);
  const linhas: (Linha & { data: string })[] = [];
  const mov = (l: Omit<Linha, 'entrada' | 'saida'> & { data: string }, valor: number) => linhas.push({ ...l, entrada: valor > 0 ? r2(valor) : 0, saida: valor < 0 ? r2(-valor) : 0 });
  for (const b of baixas) {
    if (nomes.caixinhas.has(b.contaId)) continue;
    mov(
      { data: b.data, descricao: rotuloParcela(b), pessoa: nomes.pessoa(b.pessoaId), categoria: b.rateio ? RATEIO : nomes.categoria(b.categoriaId), conta: nomes.conta(b.contaId), situacao: 'Realizado' },
      b.tipo === 'receita' ? b.total : -b.total,
    );
  }
  for (const p of parcelas) {
    const s = saldoParcela(p, c.hoje);
    const conta = p.contaParcelaId || p.contaId || nomes.contaPadrao;
    if (s.aberto <= 0.004 || (conta && nomes.caixinhas.has(conta))) continue;
    mov(
      {
        data: p.vencimento,
        descricao: rotuloParcela(p),
        pessoa: nomes.pessoa(p.pessoaId),
        categoria: p.rateio ? RATEIO : nomes.categoria(p.categoriaId),
        conta: nomes.conta(conta),
        situacao: s.vencido ? 'Atrasado' : 'Previsto',
      },
      p.tipo === 'receita' ? s.aberto : -s.aberto,
    );
  }
  for (const t of transferencias) {
    const valor = num(t.valor);
    const base = { data: String(t.data), pessoa: '', categoria: 'Transferência', situacao: 'Realizado' };
    if (!nomes.caixinhas.has(t.contaOrigemId)) mov({ ...base, descricao: `${t.descricao} - para ${nomes.conta(t.contaDestinoId)}`, conta: nomes.conta(t.contaOrigemId) }, -valor);
    if (!nomes.caixinhas.has(t.contaDestinoId)) mov({ ...base, descricao: `${t.descricao} - de ${nomes.conta(t.contaOrigemId)}`, conta: nomes.conta(t.contaDestinoId) }, valor);
  }
  linhas.sort((a, b) => a.data.localeCompare(b.data) || comparar(String(a.situacao), String(b.situacao)) || comparar(String(a.descricao), String(b.descricao)));
  const entradas = soma(linhas, 'entrada');
  const saidas = soma(linhas, 'saida');
  return {
    chave,
    titulo,
    info: [
      ['Período', textoPeriodo(c.f)],
      ['Lançamentos', situacao === 'realizados' ? 'Realizados' : situacao === 'previstos' ? 'Previstos' : 'Realizados e previstos'],
    ],
    colunas: [
      { chave: 'data', titulo: 'Data', tipo: 'data' },
      { chave: 'descricao', titulo: 'Descrição', tipo: 'texto' },
      { chave: 'pessoa', titulo: 'Cliente/Fornecedor', tipo: 'texto' },
      { chave: 'categoria', titulo: 'Categoria', tipo: 'texto' },
      { chave: 'conta', titulo: 'Conta', tipo: 'texto' },
      { chave: 'situacao', titulo: 'Situação', tipo: 'texto' },
      { chave: 'entrada', titulo: 'Entrada (R$)', tipo: 'moeda', soma: true },
      { chave: 'saida', titulo: 'Saída (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR, { chave: 'conta', titulo: 'Conta' }, { chave: 'situacao', titulo: 'Situação' }, { chave: 'categoria', titulo: 'Categoria' }, { chave: 'data', titulo: 'Dia' }],
    destaques: [
      { rotulo: 'Entradas', valor: entradas, tipo: 'moeda', tom: 'entrada' },
      { rotulo: 'Saídas', valor: saidas, tipo: 'moeda', tom: 'saida' },
      { rotulo: 'Saldo do período', valor: r2(entradas - saidas), tipo: 'moeda' },
    ],
    vazio: 'Nenhum lançamento no período.',
  };
}

/** Relação de lançamentos por categorias e centros de custo: cada lançamento (competência) com o rateio */
async function lancamentosPorCategoriaCentro(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const tipo = c.f.tipo && c.f.tipo !== 'ambos' ? c.f.tipo : undefined;
  const ocs = await carregarOcorrencias(c.trx, { tipo, de, ate });
  const nomes = await carregarNomes(c.trx, ocs.map((o) => o.pessoaId));
  const rateios = new Map(ocs.filter((o) => o.rateio).map((o) => [o.lancamentoId, o.rateios]));
  // Receitas e despesas juntas: despesa negativa (o total é o resultado)
  const sinal = (t: TipoLanc) => (!tipo && t === 'despesa' ? -1 : 1);
  const linhas: Linha[] = [];
  for (const o of ocs) {
    const ps = partes(o, rateios);
    const valores = dividir(o.valor, ps.map((p) => p.peso));
    ps.forEach((p, i) =>
      linhas.push({
        competencia: o.competencia,
        lancamento: `${o.descricao} (nº ${o.codigo})`,
        tipo: o.tipo === 'receita' ? 'Receita' : 'Despesa',
        pessoa: nomes.pessoa(o.pessoaId),
        categoria: nomes.categoria(p.categoriaId),
        centro: nomes.centro(p.centroId),
        valor: r2(valores[i] * sinal(o.tipo)),
      }),
    );
  }
  return {
    chave,
    titulo,
    info: [
      ['Período (competência)', textoPeriodo(c.f)],
      ['Lançamentos', tipo === 'receita' ? 'Receitas' : tipo === 'despesa' ? 'Despesas' : 'Receitas e despesas (despesas com sinal negativo)'],
    ],
    colunas: [
      { chave: 'competencia', titulo: 'Competência', tipo: 'data' },
      { chave: 'lancamento', titulo: 'Lançamento', tipo: 'texto' },
      { chave: 'tipo', titulo: 'Tipo', tipo: 'texto' },
      { chave: 'pessoa', titulo: 'Cliente/Fornecedor', tipo: 'texto' },
      { chave: 'categoria', titulo: 'Categoria', tipo: 'texto' },
      { chave: 'centro', titulo: 'Centro de custo', tipo: 'texto' },
      { chave: 'valor', titulo: 'Valor (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [
      { chave: 'categoria', titulo: 'Categoria' },
      { chave: 'centro', titulo: 'Centro de custo' },
      { chave: 'lancamento', titulo: 'Lançamento' },
      { chave: 'tipo', titulo: 'Tipo' },
      SEM_AGRUPAR,
    ],
    destaques: [
      ...(tipo !== 'despesa' ? [{ rotulo: 'Receitas', valor: soma(linhas.filter((l) => l.tipo === 'Receita'), 'valor'), tipo: 'moeda' as const, tom: 'entrada' as const }] : []),
      ...(tipo !== 'receita' ? [{ rotulo: 'Despesas', valor: Math.abs(soma(linhas.filter((l) => l.tipo === 'Despesa'), 'valor')), tipo: 'moeda' as const, tom: 'saida' as const }] : []),
      { rotulo: 'Lançamentos', valor: new Set(ocs.map((o) => `${o.lancamentoId}|${o.competencia}`)).size, tipo: 'inteiro' },
    ],
    vazio: 'Nenhum lançamento com competência no período.',
  };
}

/** Relação detalhada de recebimentos e pagamentos: cada baixa com juros, multa e desconto */
async function recebimentosPagamentos(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const tipo = c.f.tipo && c.f.tipo !== 'ambos' ? c.f.tipo : undefined;
  const baixas = await carregarBaixas(c.trx, { tipo, de, ate });
  const nomes = await carregarNomes(c.trx, baixas.map((b) => b.pessoaId));
  // Os dois juntos: pagamento negativo (o total é o saldo)
  const linhas: Linha[] = baixas.map((b) => {
    const s = !tipo && b.tipo === 'despesa' ? -1 : 1;
    return {
      data: b.data,
      tipo: b.tipo === 'receita' ? 'Recebimento' : 'Pagamento',
      pessoa: nomes.pessoa(b.pessoaId),
      descricao: rotuloParcela(b),
      conta: nomes.conta(b.contaId),
      forma: nomes.forma(b.formaId),
      valor: r2(b.valor * s),
      juros: r2(b.juros * s),
      multa: r2(b.multa * s),
      desconto: r2(b.desconto * s),
      total: r2(b.total * s),
    };
  });
  const recebido = soma(linhas.filter((l) => l.tipo === 'Recebimento'), 'total');
  const pago = Math.abs(soma(linhas.filter((l) => l.tipo === 'Pagamento'), 'total'));
  return {
    chave,
    titulo,
    info: [
      ['Período (data do pagamento ou recebimento)', textoPeriodo(c.f)],
      ['Lançamentos', tipo === 'receita' ? 'Recebimentos' : tipo === 'despesa' ? 'Pagamentos' : 'Recebimentos e pagamentos (pagamentos com sinal negativo)'],
    ],
    colunas: [
      { chave: 'data', titulo: 'Data', tipo: 'data' },
      { chave: 'tipo', titulo: 'Tipo', tipo: 'texto' },
      { chave: 'pessoa', titulo: 'Cliente/Fornecedor', tipo: 'texto' },
      { chave: 'descricao', titulo: 'Descrição', tipo: 'texto' },
      { chave: 'conta', titulo: 'Conta', tipo: 'texto' },
      { chave: 'forma', titulo: 'Forma de pagamento', tipo: 'texto' },
      { chave: 'valor', titulo: 'Valor (R$)', tipo: 'moeda', soma: true },
      { chave: 'juros', titulo: 'Juros (R$)', tipo: 'moeda', soma: true },
      { chave: 'multa', titulo: 'Multa (R$)', tipo: 'moeda', soma: true },
      { chave: 'desconto', titulo: 'Desconto (R$)', tipo: 'moeda', soma: true },
      { chave: 'total', titulo: 'Total (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [
      SEM_AGRUPAR,
      { chave: 'tipo', titulo: 'Tipo' },
      { chave: 'conta', titulo: 'Conta' },
      { chave: 'forma', titulo: 'Forma de pagamento' },
      { chave: 'pessoa', titulo: 'Cliente/Fornecedor' },
      { chave: 'data', titulo: 'Mês', mes: true },
    ],
    destaques: [
      ...(tipo !== 'despesa' ? [{ rotulo: 'Recebido', valor: recebido, tipo: 'moeda' as const, tom: 'entrada' as const }] : []),
      ...(tipo !== 'receita' ? [{ rotulo: 'Pago', valor: pago, tipo: 'moeda' as const, tom: 'saida' as const }] : []),
      ...(!tipo ? [{ rotulo: 'Saldo', valor: r2(recebido - pago), tipo: 'moeda' as const }] : []),
      { rotulo: 'Juros e multa', valor: r2(Math.abs(soma(linhas, 'juros')) + Math.abs(soma(linhas, 'multa'))), tipo: 'moeda' },
      { rotulo: 'Descontos', valor: Math.abs(soma(linhas, 'desconto')), tipo: 'moeda' },
    ],
    vazio: 'Nenhum pagamento ou recebimento no período.',
  };
}

type ItemOs = { quantidade?: number; valorUnitario?: number; responsavelId?: string; responsavel?: string };
type DadosOs = { servicos?: ItemOs[]; produtos?: ItemOs[]; desconto?: number; descontoTipo?: 'valor' | 'percentual'; responsavel?: string };

/**
 * Situação financeira por vendedores: vendas do período (PDV pela data da venda; OS concluídas pela data de
 * conclusão) e a situação da conta a receber de cada uma, dividida entre os vendedores. PDV: o vendedor da venda.
 * OS: o responsável de cada item, na proporção do valor do item (como nas comissões).
 */
async function situacaoPorVendedor(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const { de, ate } = exigirPeriodo(c.f);
  const inicio = new Date(`${de}T00:00:00-03:00`);
  const fim = new Date(`${somarDias(ate, 1)}T00:00:00-03:00`);
  const [vendas, ordens, usuarios] = await Promise.all([
    c.trx.selectFrom('vendasPdv').select(['id', 'total', 'receitaId', 'dados']).where('criadoEm', '>=', inicio).where('criadoEm', '<', fim).execute(),
    c.trx
      .selectFrom('ordensServico')
      .select(['id', 'receitaId', 'dados'])
      .where('situacao', '=', 'concluida')
      .where('dataConclusao', '>=', de)
      .where('dataConclusao', '<=', ate)
      .where('receitaId', 'is not', null)
      .execute(),
    c.trx.selectFrom('usuarios').select(['id', 'nome']).execute(),
  ]);
  const nomeUsuario = new Map(usuarios.map((u) => [u.id, u.nome]));
  const SEM_VENDEDOR = 'Sem vendedor';

  // Cada venda: total, conta a receber e a parte de cada vendedor (somam 1)
  type Venda = { total: number; receitaId: string | null; partes: Map<string, number> };
  const lista: Venda[] = [];
  for (const v of vendas) {
    const d = v.dados as { vendedorId?: string; vendedor?: string };
    const nome = (d.vendedorId && nomeUsuario.get(d.vendedorId)) || d.vendedor?.trim() || SEM_VENDEDOR;
    lista.push({ total: num(v.total), receitaId: v.receitaId, partes: new Map([[nome, 1]]) });
  }
  const valorItem = (i: ItemOs) => (Number(i.quantidade) || 0) * (Number(i.valorUnitario) || 0);
  for (const o of ordens) {
    const d = o.dados as DadosOs;
    const itens = [...(d.servicos ?? []), ...(d.produtos ?? [])];
    const bruto = itens.reduce((s, i) => s + valorItem(i), 0);
    const desconto = d.descontoTipo === 'percentual' ? (bruto * (Number(d.desconto) || 0)) / 100 : Number(d.desconto) || 0;
    const partesOs = new Map<string, number>();
    for (const i of itens) {
      const nome = (i.responsavelId && nomeUsuario.get(i.responsavelId)) || i.responsavel?.trim() || d.responsavel?.trim() || SEM_VENDEDOR;
      partesOs.set(nome, (partesOs.get(nome) ?? 0) + (bruto > 0 ? valorItem(i) / bruto : 1 / Math.max(1, itens.length)));
    }
    if (!partesOs.size) partesOs.set(d.responsavel?.trim() || SEM_VENDEDOR, 1);
    lista.push({ total: r2(Math.max(0, bruto - desconto)), receitaId: o.receitaId, partes: partesOs });
  }

  // Situação de cada conta a receber (pelas parcelas)
  const receitas = [...new Set(lista.map((v) => v.receitaId).filter((x): x is string => !!x))];
  const parcelas = await carregarParcelas(c.trx, { lancamentoIds: receitas });
  type Situacao = { valor: number; recebido: number; aVencer: number; vencido: number; perda: number };
  const situacao = new Map<string, Situacao>();
  for (const p of parcelas) {
    const s = saldoParcela(p, c.hoje);
    const a = situacao.get(p.lancamentoId) ?? { valor: 0, recebido: 0, aVencer: 0, vencido: 0, perda: 0 };
    a.valor += p.valor;
    a.recebido += p.baixado;
    a.aVencer += s.aVencer;
    a.vencido += s.vencido;
    a.perda += p.perda;
    situacao.set(p.lancamentoId, a);
  }

  type Acc = { vendas: number; vendido: number; recebido: number; aVencer: number; vencido: number; perda: number };
  const porVendedor = new Map<string, Acc>();
  for (const v of lista) {
    const s = v.receitaId ? situacao.get(v.receitaId) : undefined;
    for (const [nome, peso] of v.partes) {
      const a = porVendedor.get(nome) ?? { vendas: 0, vendido: 0, recebido: 0, aVencer: 0, vencido: 0, perda: 0 };
      a.vendas += 1;
      a.vendido += v.total * peso;
      if (s) {
        a.recebido += s.recebido * peso;
        a.aVencer += s.aVencer * peso;
        a.vencido += s.vencido * peso;
        a.perda += s.perda * peso;
      }
      porVendedor.set(nome, a);
    }
  }
  const linhas: Linha[] = [...porVendedor.entries()]
    .map(([vendedor, a]) => ({ vendedor, vendas: a.vendas, vendido: r2(a.vendido), recebido: r2(a.recebido), aVencer: r2(a.aVencer), vencido: r2(a.vencido), perda: r2(a.perda) }))
    .sort((a, b) => b.vendido - a.vendido || comparar(a.vendedor, b.vendedor));
  return {
    chave,
    titulo,
    info: [
      ['Período (data da venda / conclusão da OS)', textoPeriodo(c.f)],
      ['Posição em', dataBr(c.hoje)],
    ],
    colunas: [
      { chave: 'vendedor', titulo: 'Vendedor', tipo: 'texto' },
      { chave: 'vendas', titulo: 'Vendas', tipo: 'inteiro' },
      { chave: 'vendido', titulo: 'Total vendido (R$)', tipo: 'moeda', soma: true },
      { chave: 'recebido', titulo: 'Recebido (R$)', tipo: 'moeda', soma: true },
      { chave: 'aVencer', titulo: 'A vencer (R$)', tipo: 'moeda', soma: true },
      { chave: 'vencido', titulo: 'Vencido (R$)', tipo: 'moeda', soma: true },
      { chave: 'perda', titulo: 'Perda (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR],
    destaques: [
      { rotulo: 'Total vendido', valor: soma(linhas, 'vendido'), tipo: 'moeda', tom: 'entrada' },
      { rotulo: 'Recebido', valor: soma(linhas, 'recebido'), tipo: 'moeda' },
      { rotulo: 'A vencer', valor: soma(linhas, 'aVencer'), tipo: 'moeda' },
      { rotulo: 'Vencido', valor: soma(linhas, 'vencido'), tipo: 'moeda', tom: 'alerta' },
    ],
    vazio: 'Nenhuma venda no período (PDV ou OS concluída com conta a receber).',
  };
}

/* ============================== Catálogo ============================== */

type Gerador = (c: Ctx, chave: string, titulo: string) => Promise<Relatorio>;

/** Os relatórios da Análise financeira (chave = endereço da tela; título = nome no catálogo) */
export const RELATORIOS_FINANCEIROS: { chave: string; titulo: string; gerar: Gerador }[] = [
  { chave: 'analise-de-pagamentos', titulo: 'Análise de pagamentos', gerar: (c, k, t) => analiseBaixas(c, k, t, 'despesa') },
  { chave: 'analise-de-recebimentos', titulo: 'Análise de recebimentos', gerar: (c, k, t) => analiseBaixas(c, k, t, 'receita') },
  { chave: 'analise-de-inadimplentes', titulo: 'Análise de inadimplentes', gerar: inadimplentes },
  { chave: 'analise-por-categorias', titulo: 'Análise por categorias', gerar: (c, k, t) => analiseAgrupada(c, k, t, false) },
  { chave: 'analise-por-centros-de-custo', titulo: 'Análise por centros de custo', gerar: (c, k, t) => analiseAgrupada(c, k, t, true) },
  { chave: 'grafico-de-despesas-por-categoria', titulo: 'Gráfico de despesas por categoria', gerar: (c, k, t) => graficoPorCategoria(c, k, t, 'despesa') },
  { chave: 'grafico-de-receitas-e-despesas-por-vencimento', titulo: 'Gráfico de receitas e despesas por vencimento', gerar: graficoPorVencimento },
  { chave: 'grafico-de-receitas-por-categoria', titulo: 'Gráfico de receitas por categoria', gerar: (c, k, t) => graficoPorCategoria(c, k, t, 'receita') },
  { chave: 'grafico-de-saldo-mensal-por-centro-de-custo', titulo: 'Gráfico de saldo mensal por centro de custo', gerar: graficoSaldoCentros },
  { chave: 'posicao-de-contas-por-cliente-fornecedor', titulo: 'Posição de contas por cliente/fornecedor', gerar: posicaoPorPessoa },
  { chave: 'relacao-de-contas-a-receber-pagar', titulo: 'Relação de contas a receber/pagar', gerar: relacaoContas },
  { chave: 'relacao-de-lancamentos-no-caixa', titulo: 'Relação de lançamentos no caixa', gerar: lancamentosNoCaixa },
  { chave: 'relacao-de-lancamentos-por-categorias-e-centros-de-custo', titulo: 'Relação de lançamentos por categorias e centros de custo', gerar: lancamentosPorCategoriaCentro },
  { chave: 'relacao-detalhada-de-recebimentos-e-pagamentos', titulo: 'Relação detalhada de recebimentos e pagamentos', gerar: recebimentosPagamentos },
  { chave: 'situacao-financeira-por-vendedores', titulo: 'Situação financeira por vendedores', gerar: situacaoPorVendedor },
];

/** Gera o relatório `chave` com os filtros (hoje = data de Brasília, para vencido/a vencer) */
export async function gerarRelatorioFinanceiro(trx: Trx, chave: string, f: FiltroFinanceiro, hoje = hojeBrasilia()): Promise<Relatorio> {
  const def = RELATORIOS_FINANCEIROS.find((r) => r.chave === chave);
  if (!def) throw naoEncontrado('Relatório não encontrado');
  return def.gerar({ trx, f, hoje }, def.chave, def.titulo);
}
