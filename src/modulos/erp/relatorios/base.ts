import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import { requisicaoInvalida } from '../../../core/erros.js';
import { zData } from '../../../core/http.js';

/*
 * Base dos relatórios calculados na API (Análise financeira, Vendas…): o formato único que a tela genérica, a
 * impressão, a exportação e o agendador usam — colunas, linhas, agrupamentos oferecidos, destaques (cartões acima
 * da tabela) e, nos gráficos, o que desenhar — e os filtros e utilitários comuns.
 */

export type TipoColuna = 'texto' | 'data' | 'mes' | 'moeda' | 'inteiro' | 'quantidade' | 'percentual';
export interface Coluna {
  chave: string;
  titulo: string;
  tipo: TipoColuna;
  /** Soma nos subtotais e no total */
  soma?: boolean;
}
export type Valor = string | number | null;
export type Linha = Record<string, Valor>;
/**
 * Agrupamento da tabela pela coluna `chave` ('' = sem agrupar); `mes` agrupa a coluna de data pelo mês. Agrupada, a
 * coluna da chave sai das linhas (o valor está na linha do grupo), e também as de `ocultar` (o que o grupo já diz,
 * ex.: agrupado por "código · produto", as colunas Código e Produto)
 */
export interface Agrupamento {
  chave: string;
  titulo: string;
  mes?: boolean;
  ocultar?: string[];
}
export interface Destaque {
  rotulo: string;
  valor: number;
  tipo: 'moeda' | 'inteiro' | 'quantidade' | 'percentual';
  /** Cor do valor: entrada (receita), saída (despesa) ou alerta (vencido) */
  tom?: 'entrada' | 'saida' | 'alerta';
  sufixo?: string;
  /** Texto menor abaixo do valor (ex.: "R$ 1.200,00 · 80% do valor") */
  detalhe?: string;
}
/** `linhas`: dados próprios do gráfico, quando a tabela é outra (ex.: tabela por categoria, gráfico por mês) */
export type Grafico =
  /** Ranking em barras horizontais (uma série); `alternativas` = outras colunas que a tela deixa escolher */
  | { tipo: 'barras'; rotulo: string; valor: string; alternativas?: { chave: string; titulo: string }[]; linhas?: Linha[] }
  /**
   * Colunas por período: séries positivas para cima e `negativo` para baixo da linha do zero; com `alternar`, uma
   * série por vez (a tela deixa escolher qual)
   */
  | { tipo: 'colunas'; eixo: string; series: { chave: string; titulo: string; negativo?: boolean }[]; alternar?: boolean; linhas?: Linha[] }
  /** Linhas por período, uma por série */
  | { tipo: 'linhas'; eixo: string; series: { chave: string; titulo: string }[]; linhas?: Linha[] };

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
export const zFiltroRelatorio = z
  .object({
    de: zDataOpcional,
    ate: zDataOpcional,
    /** Data que cai no período (só nos relatórios que deixam escolher) */
    data: z.enum(['competencia', 'vencimento', 'pagamento']).optional(),
    tipo: z.enum(['ambos', 'receita', 'despesa']).optional(),
    situacao: z.enum(['todos', 'realizados', 'previstos']).optional(),
    /** Vendas: só PDV, só OS ou as duas */
    origem: z.enum(['todas', 'pdv', 'os']).optional(),
    /** Curva ABC: pelo valor vendido ou pela quantidade */
    criterio: z.enum(['valor', 'quantidade']).optional(),
    /** Histórico de movimentações do estoque: entradas, saídas ou as duas */
    movimento: z.enum(['todas', 'entradas', 'saidas']).optional(),
  })
  .refine((f) => !f.de || !f.ate || f.de <= f.ate, { message: 'A data inicial é maior que a final', path: ['de'] });
export type FiltroRelatorio = z.infer<typeof zFiltroRelatorio>;

/** O que cada gerador recebe: a transação (com o RLS da empresa), os filtros e a data de hoje (Brasília) */
export type Ctx = { trx: Trx; f: FiltroRelatorio; hoje: string };
export type Gerador = (c: Ctx, chave: string, titulo: string) => Promise<Relatorio>;

/* ============================== Utilitários ============================== */

export const r2 = (v: number) => Math.round(v * 100) / 100;
export const r3 = (v: number) => Math.round(v * 1000) / 1000;
export const num = (v: unknown) => Number(v ?? 0) || 0;
export const dataBr = (iso: string) => iso.slice(0, 10).split('-').reverse().join('/');
export const diasEntre = (de: string, ate: string) => Math.round((Date.parse(`${ate}T00:00:00Z`) - Date.parse(`${de}T00:00:00Z`)) / 86_400_000);
export const comparar = (a: string, b: string) => a.localeCompare(b, 'pt-BR', { numeric: true, sensitivity: 'base' });
export const brl = (n: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const SEM_AGRUPAR: Agrupamento = { chave: '', titulo: 'Sem agrupar' };

/**
 * Colunas que a tabela agrupada mostra: a do agrupamento sai (o valor está na linha do grupo), e as de `ocultar`.
 * Pelo mês de uma data, a coluna fica (os dias são diferentes). A mesma regra da tela (data/relatoriosApi.ts).
 */
export function colunasVisiveis(colunas: Coluna[], a: Agrupamento | undefined) {
  if (!a?.chave) return colunas;
  const fora = new Set([...(a.mes ? [] : [a.chave]), ...(a.ocultar ?? [])]);
  return colunas.filter((c) => !fora.has(c.chave));
}
export const NAO_INFORMADO = 'Não informado';

export function textoPeriodo(f: FiltroRelatorio) {
  if (f.de && f.ate) return `${dataBr(f.de)} a ${dataBr(f.ate)}`;
  if (f.de) return `A partir de ${dataBr(f.de)}`;
  if (f.ate) return `Até ${dataBr(f.ate)}`;
  return 'Todo o período';
}

export function exigirPeriodo(f: FiltroRelatorio) {
  if (!f.de || !f.ate) throw requisicaoInvalida('Escolha o período do relatório', { de: 'Campo obrigatório' });
  return { de: f.de, ate: f.ate };
}

/** Divide `valor` pelos pesos; os centavos que sobram vão para a última parte (a soma bate com o valor) */
export function dividir(valor: number, pesos: number[]): number[] {
  if (pesos.length <= 1) return [r2(valor)];
  const partes = pesos.map((p) => r2(valor * p));
  partes[partes.length - 1] = r2(partes[partes.length - 1] + r2(valor - partes.reduce((s, v) => s + v, 0)));
  return partes;
}

export const soma = (linhas: Linha[], chave: string) => r2(linhas.reduce((s, l) => s + num(l[chave]), 0));

/** Ids em lotes (listas muito grandes no IN) */
export function lotes<T>(lista: T[], tamanho = 1000): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < lista.length; i += tamanho) out.push(lista.slice(i, i + tamanho));
  return out;
}

/** CPF/CNPJ com máscara (só dígitos na base) */
export const mascaraDocumento = (d: string) =>
  d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : d.length === 11 ? d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : d;

/** Telefone com máscara: (71) 99999-9999 / (71) 3333-4444 */
export function mascaraTelefone(t: string) {
  const d = t.replace(/\D/g, '');
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return t;
}

/** Nomes de pessoas pelos ids (em lotes) */
export async function nomesPessoas(trx: Trx, ids: Iterable<string | null | undefined>) {
  const unicos = [...new Set([...ids].filter((x): x is string => !!x))];
  const out = new Map<string, string>();
  for (const lote of lotes(unicos)) for (const p of await trx.selectFrom('pessoas').select(['id', 'nome']).where('id', 'in', lote).execute()) out.set(p.id, p.nome);
  return out;
}
