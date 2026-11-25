import type { Trx } from '../../../db/contexto.js';
import { listarLancamentos } from '../financeiro/lancamentos.js';
import { somarDias } from './calendario.js';

/*
 * DRE no servidor (envio agendado): mesmo cálculo da tela de DRE do front (src/data/dre.ts e
 * src/pages/relatorios/DreRelatorio.tsx). Ao mudar a regra lá, mude aqui também.
 */

export interface LinhaDre {
  codigo: string;
  nome: string;
  subgrupos?: LinhaDre[];
  total?: boolean;
}

export const ESTRUTURA_DRE: LinhaDre[] = [
  { codigo: '01', nome: '01 Receitas Operacionais', subgrupos: [{ codigo: '01.1', nome: '01.1 Receita de Vendas de Produtos e Serviços' }, { codigo: '01.2', nome: '01.2 Receita de Fretes e Entregas' }] },
  { codigo: '01T', nome: '01T Receita Bruta de Vendas', total: true },
  {
    codigo: '02',
    nome: '02 Deduções da Receita Bruta',
    subgrupos: [
      { codigo: '02.1', nome: '02.1 Impostos Sobre Vendas' },
      { codigo: '02.2', nome: '02.2 Comissões Sobre Vendas' },
      { codigo: '02.3', nome: '02.3 Descontos Incondicionais' },
      { codigo: '02.4', nome: '02.4 Devoluções de Vendas' },
    ],
  },
  { codigo: '02T', nome: '02T Receita Líquida de Vendas', total: true },
  {
    codigo: '03',
    nome: '03 Custos Operacionais',
    subgrupos: [
      { codigo: '03.1', nome: '03.1 Custo dos Produtos Vendidos' },
      { codigo: '03.2', nome: '03.2 Custo das Vendas de Produtos' },
      { codigo: '03.3', nome: '03.3 Custo dos Serviços Prestados' },
    ],
  },
  { codigo: '03T', nome: '03T Lucro Bruto', total: true },
  {
    codigo: '04',
    nome: '04 Despesas Operacionais',
    subgrupos: [
      { codigo: '04.1', nome: '04.1 Despesas Comerciais' },
      { codigo: '04.2', nome: '04.2 Despesas Administrativas' },
      { codigo: '04.3', nome: '04.3 Despesas Operacionais' },
    ],
  },
  { codigo: '04T', nome: '04T Lucro / Prejuízo Operacional', total: true },
  { codigo: '05', nome: '05 Receitas e Despesas Financeiras', subgrupos: [{ codigo: '05.1', nome: '05.1 Receitas e Rendimentos Financeiros' }, { codigo: '05.2', nome: '05.2 Despesas Financeiras' }] },
  {
    codigo: '06',
    nome: '06 Outras Receitas e Despesas Não Operacionais',
    subgrupos: [{ codigo: '06.1', nome: '06.1 Outras Receitas Não Operacionais' }, { codigo: '06.2', nome: '06.2 Outras Despesas Não Operacionais' }],
  },
  { codigo: '06T', nome: '06T Lucro / Prejuízo Líquido', total: true },
  { codigo: '07', nome: '07 Despesas com Investimentos e Empréstimos', subgrupos: [{ codigo: '07.1', nome: '07.1 Investimentos em Imobilizado' }, { codigo: '07.2', nome: '07.2 Empréstimos e Dívidas' }] },
  { codigo: '07T', nome: '07T Lucro / Prejuízo Final', total: true },
];

const POR_GRUPO: Record<string, string> = {
  '3.01': '01.1',
  '3.02': '05.1',
  '3.03': '06.1',
  '4.01': '02.1',
  '4.02': '04.1',
  '4.03': '04.2',
  '4.04': '04.2',
  '4.05': '04.2',
  '4.06': '04.1',
  '4.07': '04.2',
  '4.08': '04.2',
  '4.09': '04.2',
  '4.10': '05.2',
  '4.11': '06.2',
  '5.01': '07.1',
  '5.02': '07.2',
  '5.03': '07.2',
};
const POR_NOME: Record<string, string> = {
  'receita:Fretes recebidos': '01.2',
  'receita:Descontos financeiros obtidos': '05.1',
  'receita:Juros recebidos': '05.1',
  'receita:Multas recebidas': '05.1',
  'receita:Empréstimos de Bancos': '07.2',
  'receita:Empréstimos de Instituições': '07.2',
  'receita:Empréstimos de Sócios': '07.2',
  'despesa:Comissões de Vendedores': '02.2',
  'despesa:Descontos incondicionais concedidos': '02.3',
  'despesa:Materiais Aplicados na Prestação de Serviços': '03.3',
};

type Categoria = { id: string; tipo: 'receita' | 'despesa'; nome: string; paiId: string | null };

function linhaDaCategoria(cat: Categoria | undefined, todas: Categoria[]): string {
  if (!cat) return '06.2';
  const excecao = POR_NOME[`${cat.tipo}:${cat.nome}`];
  if (excecao) return excecao;
  let raiz = cat;
  while (raiz.paiId) {
    const pai = todas.find((c) => c.id === raiz.paiId);
    if (!pai) break;
    raiz = pai;
  }
  const codigo = raiz.nome.match(/^(\d\.\d\d)\s/)?.[1];
  return (codigo && POR_GRUPO[codigo]) || (cat.tipo === 'receita' ? '06.1' : '06.2');
}

export interface FatoDre {
  linha: string;
  /** Agrupa as linhas de categoria (duas categorias com o mesmo nome não se misturam) */
  categoriaId: string;
  categoria: string;
  categoriaSuperior: string;
  centro: string;
  mes: string;
  valor: number;
}

const SEM_CENTRO = 'Sem centro de custo';
const EM_BRANCO = '(em branco)';
const PERDAS_CLIENTES = 'Perdas com clientes';

/** Soma meses mantendo o dia (sem esse dia no mês, o último) */
function somarMeses(iso: string, n: number) {
  const [a, m, d] = iso.split('-').map(Number);
  const alvo = new Date(Date.UTC(a, m - 1 + n, 1));
  const ultimo = new Date(Date.UTC(alvo.getUTCFullYear(), alvo.getUTCMonth() + 1, 0)).getUTCDate();
  alvo.setUTCDate(Math.min(d, ultimo));
  return alvo.toISOString().slice(0, 10);
}
/** Competência da ocorrência `i` (0 = a primeira) de um lançamento recorrente */
export function dataOcorrencia(base: string, r: { cada: number; frequencia: 'dia' | 'semana' | 'mes' | 'ano' }, i: number) {
  const passo = i * r.cada;
  if (r.frequencia === 'dia') return somarDias(base, passo);
  if (r.frequencia === 'semana') return somarDias(base, passo * 7);
  return somarMeses(base, r.frequencia === 'ano' ? passo * 12 : passo);
}

/** Meses (aaaa-mm) entre duas datas, inclusive */
export function mesesEntre(ini: string, fim: string): string[] {
  const out: string[] = [];
  let [a, m] = ini.split('-').map(Number);
  const [af, mf] = fim.split('-').map(Number);
  while (a < af || (a === af && m <= mf)) {
    out.push(`${a}-${String(m).padStart(2, '0')}`);
    if (++m > 12) {
      m = 1;
      a++;
    }
  }
  return out;
}

/** Fatos do DRE no período (por competência): cada lançamento, linha de rateio e perda de recebimento */
export async function fatosDre(trx: Trx, de: string, ate: string): Promise<FatoDre[]> {
  const [lancs, categorias, centros] = await Promise.all([
    listarLancamentos(trx, { de, ate, campo: 'competencia' }),
    trx.selectFrom('categoriasFinanceiras').select(['id', 'tipo', 'nome', 'paiId']).execute(),
    trx.selectFrom('centrosCusto').select(['id', 'nome']).execute(),
  ]);
  const nomeCentro = (id: string | null | undefined) => centros.find((c) => c.id === id)?.nome ?? SEM_CENTRO;
  const fatos: FatoDre[] = [];
  for (const d of lancs) {
    const recorrencia = d.recorrencia as { cada: number; frequencia: 'dia' | 'semana' | 'mes' | 'ano' } | undefined;
    const ocorrencias =
      d.repetir && recorrencia
        ? d.parcelas.map((p) => ({ competencia: dataOcorrencia(d.competencia, recorrencia, p.numero - 1), valor: p.valor, perda: p.perda }))
        : [{ competencia: d.competencia, valor: d.valor, perda: d.parcelas.reduce((t, p) => t + p.perda, 0) }];
    for (const o of ocorrencias) {
      if (o.competencia < de || o.competencia > ate) continue;
      const proporcao = d.valor ? o.valor / d.valor : 1;
      const partes =
        d.rateio && d.rateios.length
          ? d.rateios.map((r) => ({ categoriaId: r.categoriaId, centroId: r.centroId, valor: r.valor * proporcao }))
          : [{ categoriaId: d.categoriaId, centroId: d.centroId, valor: o.valor }];
      const mes = o.competencia.slice(0, 7);
      for (const p of partes) {
        const cat = categorias.find((c) => c.id === p.categoriaId);
        const pai = cat?.paiId ? categorias.find((c) => c.id === cat.paiId) : undefined;
        fatos.push({
          linha: linhaDaCategoria(cat, categorias),
          categoriaId: cat?.id ?? EM_BRANCO,
          categoria: cat?.nome ?? EM_BRANCO,
          categoriaSuperior: pai?.nome ?? EM_BRANCO,
          centro: nomeCentro(p.centroId),
          mes,
          valor: d.tipo === 'receita' ? Math.abs(p.valor) : -Math.abs(p.valor),
        });
        // Recebimento marcado como perda: a perda entra como despesa comercial "Perdas com clientes"
        if (d.tipo === 'receita' && o.perda > 0.001)
          fatos.push({ linha: '04.1', categoriaId: PERDAS_CLIENTES, categoria: PERDAS_CLIENTES, categoriaSuperior: PERDAS_CLIENTES, centro: nomeCentro(p.centroId), mes, valor: -Math.abs(o.perda * (o.valor ? p.valor / o.valor : 1)) });
      }
    }
  }
  return fatos;
}

/**
 * Fatos da visão de caixa (o DRE pela data do pagamento/recebimento): cada baixa do período, com juros, multa e
 * desconto (o dinheiro que se moveu), na categoria do lançamento (rateio dividido na proporção). Perda e
 * transferência não entram (não são dinheiro do resultado). Mesmo cálculo da tela (front: DreRelatorio, regime caixa).
 */
export async function fatosDreCaixa(trx: Trx, de: string, ate: string): Promise<FatoDre[]> {
  const [lancs, categorias, centros] = await Promise.all([
    listarLancamentos(trx, { de, ate, campo: 'movimento' }),
    trx.selectFrom('categoriasFinanceiras').select(['id', 'tipo', 'nome', 'paiId']).execute(),
    trx.selectFrom('centrosCusto').select(['id', 'nome']).execute(),
  ]);
  const nomeCentro = (id: string | null | undefined) => centros.find((c) => c.id === id)?.nome ?? SEM_CENTRO;
  const fatos: FatoDre[] = [];
  for (const d of lancs)
    for (const p of d.parcelas)
      for (const b of p.baixas) {
        if (b.data < de || b.data > ate) continue;
        const total = b.valor + b.juros + b.multa - b.desconto;
        const partes =
          d.rateio && d.rateios.length
            ? d.rateios.map((r) => ({ categoriaId: r.categoriaId, centroId: r.centroId, valor: d.valor ? (total * r.valor) / d.valor : total / d.rateios.length }))
            : [{ categoriaId: d.categoriaId, centroId: d.centroId, valor: total }];
        for (const parte of partes) {
          const cat = categorias.find((c) => c.id === parte.categoriaId);
          const pai = cat?.paiId ? categorias.find((c) => c.id === cat.paiId) : undefined;
          fatos.push({
            linha: linhaDaCategoria(cat, categorias),
            categoriaId: cat?.id ?? EM_BRANCO,
            categoria: cat?.nome ?? EM_BRANCO,
            categoriaSuperior: pai?.nome ?? EM_BRANCO,
            centro: nomeCentro(parte.centroId),
            mes: b.data.slice(0, 7),
            valor: d.tipo === 'receita' ? Math.abs(parte.valor) : -Math.abs(parte.valor),
          });
        }
      }
  return fatos;
}

/** Soma de uma linha (subgrupo "04.2", grupo "04" ou totalizador "04T") nos fatos que passam no filtro */
export function somaDre(fatos: FatoDre[], codigo: string, pred: (f: FatoDre) => boolean = () => true): number {
  const linha = ESTRUTURA_DRE.find((l) => l.codigo === codigo);
  if (linha?.total) {
    let acc = 0;
    for (const l of ESTRUTURA_DRE) {
      if (l.codigo === codigo) break;
      if (!l.total) acc += somaDre(fatos, l.codigo, pred);
    }
    return acc;
  }
  const dentro = codigo.length === 2 ? (f: FatoDre) => f.linha.startsWith(`${codigo}.`) : (f: FatoDre) => f.linha === codigo;
  return fatos.filter((f) => dentro(f) && pred(f)).reduce((s, f) => s + f.valor, 0);
}

/** Mês anterior do calendário ("2026-10" → "2026-09") */
export const mesAnterior = (m: string) => {
  const [a, mm] = m.split('-').map(Number);
  return mm === 1 ? `${a - 1}-12` : `${a}-${String(mm - 1).padStart(2, '0')}`;
};

export const MESES_CURTOS = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
export const rotuloMes = (m: string) => `${MESES_CURTOS[Number(m.slice(5, 7)) - 1]}/${m.slice(0, 4)}`;
export { SEM_CENTRO };
