import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zData, zUuid } from '../../../core/http.js';

/*
 * Extrato de estoque (migração 0097). A compra e a OS mexem no estoque aqui, no servidor, na mesma transação que
 * grava o documento: estoque_aplicar() compara o que o documento mexe agora (compra_efeitos / os_efeitos, no banco)
 * com o que ele já tinha lançado e aplica só a diferença, deixando no extrato o efeito atual dele. A venda do PDV e a
 * movimentação manual entram no extrato por gatilho. A soma do extrato de cada produto é o saldo dele.
 *
 * Banco ainda sem a 0097 (API nova antes da migração): nada muda aqui e o navegador continua lançando o estoque da
 * compra e da OS por /produtos/saldos, como antes.
 */

let temFuncao = false;
/** A migração 0097 já foi aplicada? (depois de "sim", não consulta mais) */
export async function temExtrato(trx: Trx) {
  if (temFuncao) return true;
  const r = await sql<{ ok: boolean }>`select exists (select 1 from pg_proc where proname = 'estoque_aplicar') as ok`.execute(trx);
  temFuncao = !!r.rows[0]?.ok;
  return temFuncao;
}

/** Saldo e custos como ficaram (a tela atualiza o produto sem outra consulta) */
export type SaldoGravado = { id: string; gradeId: string | null; estoque: number; custoMedio: number | null; custoUltimaCompra: number | null };

const numeroOuNulo = (v: unknown) => (v === null || v === undefined ? null : Number(v));
function paraSaldos(v: unknown): SaldoGravado[] {
  return (Array.isArray(v) ? v : []).map((s: Record<string, unknown>) => ({
    id: String(s.id),
    gradeId: (s.gradeId as string | null) ?? null,
    estoque: Number(s.estoque),
    custoMedio: numeroOuNulo(s.custoMedio),
    custoUltimaCompra: numeroOuNulo(s.custoUltimaCompra),
  }));
}

/** Momento do documento: a data + hora "HH:MM" dele (sem hora, o começo do dia), no horário de Brasília */
const momentoDe = (data: string, hora: unknown) => `${data}T${typeof hora === 'string' && /^\d{2}:\d{2}$/.test(hora) ? hora : '00:00'}:00-03:00`;
const texto = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/**
 * Compra gravada: lança (ou acerta) o estoque e o extrato dela. `aplicarNoSaldo` = false só registra o extrato (a
 * compra importada do navegador já tinha o estoque lançado). Devolve os saldos novos.
 */
export async function lancarCompra(trx: Trx, id: string, numero: number, compra: Record<string, unknown>, aplicarNoSaldo = true) {
  const data = texto(compra.dataRecebimento) || texto(compra.dataCompra);
  const info = {
    data,
    momento: momentoDe(data, compra.horaRecebimento),
    documento: String(numero),
    descricao: [texto(compra.fornecedorNome), texto(compra.nf) ? `NF ${texto(compra.nf)}` : ''].filter(Boolean).join(' · '),
    custoMedio: true,
    aplicar: aplicarNoSaldo,
  };
  const r = await sql<{ saldos: unknown }>`
    select estoque_aplicar('compra', ${id}::uuid, compra_efeitos(${JSON.stringify(compra)}::jsonb), ${JSON.stringify(info)}::jsonb) as saldos`.execute(trx);
  return paraSaldos(r.rows[0]?.saldos);
}

/** OS gravada: baixa (ou acerta) o estoque e o extrato dela (cancelada devolve tudo). Devolve os saldos novos. */
export async function lancarOs(trx: Trx, id: string, numero: number, os: Record<string, unknown>, aplicarNoSaldo = true) {
  const data = texto(os.dataInicio);
  const info = { data, momento: momentoDe(data, os.horaInicio), documento: String(numero), descricao: texto(os.clienteNome), aplicar: aplicarNoSaldo };
  const r = await sql<{ saldos: unknown }>`
    select estoque_aplicar('ordem_servico', ${id}::uuid, os_efeitos(${JSON.stringify(os)}::jsonb), ${JSON.stringify(info)}::jsonb) as saldos`.execute(trx);
  return paraSaldos(r.rows[0]?.saldos);
}

/** Compra ou OS excluída: devolve ao estoque o que ela tinha lançado e tira as linhas dela do extrato */
export async function desfazerDocumento(trx: Trx, origem: 'compra' | 'ordem_servico', id: string) {
  const r = await sql<{ saldos: unknown }>`select estoque_aplicar(${origem}, ${id}::uuid, '[]'::jsonb, '{}'::jsonb) as saldos`.execute(trx);
  return paraSaldos(r.rows[0]?.saldos);
}

/* ---------- Extrato de um produto ("Histórico de movimentações" da Situação de estoque) ---------- */

export const zFiltroExtrato = z
  .object({
    produtoId: zUuid,
    /** Linha da grade; produto com variação sem ela: todas as linhas juntas */
    gradeId: zUuid.optional(),
    de: z.preprocess((v) => (v === '' ? undefined : v), zData.optional()),
    ate: z.preprocess((v) => (v === '' ? undefined : v), zData.optional()),
    tipo: z.enum(['todos', 'entrada', 'saida']).default('todos'),
    pagina: z.coerce.number().int().min(1).default(1),
    /** Até 5.000 (a exportação leva o período inteiro) */
    limite: z.coerce.number().int().min(1).max(5000).default(10),
  })
  .refine((f) => !f.de || !f.ate || f.de <= f.ate, { message: 'A data inicial é maior que a final', path: ['de'] });

type LinhaExtrato = {
  id: string;
  data: string;
  momento: string;
  origem: string;
  origemId: string | null;
  documento: string;
  descricao: string;
  quantidade: number;
  custoUnitario: number | null;
  custoMedio: number | null;
  saldo: number;
};

/**
 * Movimentações do produto no período (página), em ordem cronológica, cada uma com o saldo logo depois dela, e o
 * resumo: saldo no início do período, entradas, saídas e o saldo no fim. Contagens por aba (todos, entrada, saída).
 * O saldo de cada linha sai do saldo de hoje: hoje − o que entrou/saiu depois dela.
 */
export async function extratoDoProduto(trx: Trx, f: z.infer<typeof zFiltroExtrato>) {
  if (!(await temExtrato(trx))) throw requisicaoInvalida('O extrato de estoque ainda não está disponível: falta aplicar a migração 0097 no banco.');
  const p = await trx.selectFrom('estoqueProdutos').select(['id', 'estoque', 'formato']).where('id', '=', f.produtoId).executeTakeFirst();
  if (!p) throw naoEncontrado('Produto não encontrado');
  let atual = Number(p.estoque);
  if (f.gradeId) {
    const g = await trx.selectFrom('estoqueProdutoGrade').select('estoque').where('id', '=', f.gradeId).where('produtoId', '=', f.produtoId).executeTakeFirst();
    if (!g) throw naoEncontrado('Variação do produto não encontrada');
    atual = Number(g.estoque);
  } else if (p.formato === 'variacao') {
    const s = await trx.selectFrom('estoqueProdutoGrade').select((eb) => eb.fn.sum<string>('estoque').as('soma')).where('produtoId', '=', f.produtoId).executeTakeFirst();
    atual = Number(s?.soma ?? 0);
  }
  const de = f.de ?? null;
  const ate = f.ate ?? null;
  const sinal = f.tipo === 'entrada' ? sql`and quantidade > 0` : f.tipo === 'saida' ? sql`and quantidade < 0` : sql``;
  const { rows } = await sql<{
    total: string;
    antes: string;
    todos: string;
    entradasN: string;
    saidasN: string;
    entradas: string;
    saidas: string;
    itens: (Omit<LinhaExtrato, 'saldo'> & { acumulado: number })[];
  }>`
    with x as (
      select e.id, e.origem, e.origem_id, e.documento, e.descricao, e.data, e.momento, e.codigo, e.quantidade, e.custo_unitario, e.custo_medio,
             sum(e.quantidade) over (order by e.data, e.momento, e.codigo rows between unbounded preceding and current row) as acumulado
      from estoque_extrato e
      where e.produto_id = ${f.produtoId}::uuid ${f.gradeId ? sql`and e.grade_id = ${f.gradeId}::uuid` : sql``}
    ),
    periodo as (
      select * from x where (${de}::date is null or data >= ${de}::date) and (${ate}::date is null or data <= ${ate}::date)
    )
    select
      (select coalesce(sum(quantidade), 0) from x) as total,
      (select coalesce(sum(quantidade), 0) from x where ${de}::date is not null and data < ${de}::date) as antes,
      (select count(*) from periodo) as todos,
      (select count(*) from periodo where quantidade > 0) as "entradasN",
      (select count(*) from periodo where quantidade < 0) as "saidasN",
      (select coalesce(sum(quantidade), 0) from periodo where quantidade > 0) as entradas,
      (select coalesce(sum(quantidade), 0) from periodo where quantidade < 0) as saidas,
      (select coalesce(jsonb_agg(jsonb_build_object(
                'id', pg.id, 'data', pg.data, 'momento', pg.momento, 'origem', pg.origem, 'origemId', pg.origem_id, 'documento', pg.documento,
                'descricao', pg.descricao, 'quantidade', pg.quantidade, 'custoUnitario', pg.custo_unitario, 'custoMedio', pg.custo_medio,
                'acumulado', pg.acumulado) order by pg.data, pg.momento, pg.codigo), '[]'::jsonb)
         from (select * from periodo where true ${sinal} order by data, momento, codigo limit ${f.limite} offset ${(f.pagina - 1) * f.limite}) pg) as itens
  `.execute(trx);
  const r = rows[0];
  // O que o extrato não explica (não deveria haver): vale como saldo antes da primeira linha
  const base = atual - Number(r.total);
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  const saldoInicial = r3(base + Number(r.antes));
  const entradas = r3(Number(r.entradas));
  const saidas = r3(-Number(r.saidas));
  const contagens = { todos: Number(r.todos), entrada: Number(r.entradasN), saida: Number(r.saidasN) };
  return {
    itens: r.itens.map(({ acumulado, ...l }) => ({
      ...l,
      quantidade: Number(l.quantidade),
      custoUnitario: numeroOuNulo(l.custoUnitario),
      custoMedio: numeroOuNulo(l.custoMedio),
      saldo: r3(base + Number(acumulado)),
    })),
    total: f.tipo === 'todos' ? contagens.todos : contagens[f.tipo],
    pagina: f.pagina,
    limite: f.limite,
    contagens,
    resumo: { saldoInicial, entradas, saidas, saldoFinal: r3(saldoInicial + entradas - saidas), saldoAtual: r3(atual) },
  };
}
