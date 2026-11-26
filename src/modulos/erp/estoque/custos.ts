import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';

/*
 * Custo do item vendido (CMV, lucro bruto e margem). No banco (0096): custo_unitario_item / itens_com_custo — o
 * consumo de estoque do item (kit → componentes; sem controle de estoque → insumos da ficha técnica) × o custo médio
 * (sem custo médio, o custo atual). A venda do PDV grava o custo por gatilho; a OS, aqui, ao concluir.
 * Banco ainda sem a 0096 (API nova antes da migração): o custo médio/atual do próprio produto ou linha da grade.
 */

let temFuncao = false;
async function temCustoItens(trx: Trx) {
  if (temFuncao) return true;
  const r = await sql<{ ok: boolean }>`select exists (select 1 from pg_proc where proname = 'itens_com_custo') as ok`.execute(trx);
  temFuncao = !!r.rows[0]?.ok;
  return temFuncao;
}

export type ItemCusto = { produtoId: string; gradeId?: string | null; quantidade: number };

const num = (v: unknown) => Number(v ?? 0) || 0;

function emLotes<T>(lista: T[], tamanho: number) {
  const out: T[][] = [];
  for (let i = 0; i < lista.length; i += tamanho) out.push(lista.slice(i, i + tamanho));
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Custo unitário de hoje de cada item (na mesma ordem). Id que não é de produto (dado antigo ou digitado) dá custo 0
 * em vez de derrubar quem chamou (a conversão para uuid no banco abortaria a transação inteira).
 */
export async function custosUnitarios(trx: Trx, todos: ItemCusto[]): Promise<number[]> {
  const validos = todos.map((i, k) => ({ i: { ...i, gradeId: i.gradeId && UUID.test(i.gradeId) ? i.gradeId : null }, k })).filter(({ i }) => UUID.test(i.produtoId));
  const custos = await custosValidos(
    trx,
    validos.map(({ i }) => i),
  );
  const out = todos.map(() => 0);
  validos.forEach(({ k }, n) => (out[k] = custos[n] ?? 0));
  return out;
}

async function custosValidos(trx: Trx, itens: ItemCusto[]): Promise<number[]> {
  if (!itens.length) return [];
  if (await temCustoItens(trx)) {
    const out: number[] = [];
    for (const lote of emLotes(itens, 500)) {
      const entrada = JSON.stringify(lote.map((i) => ({ produtoId: i.produtoId, gradeId: i.gradeId ?? null, quantidade: i.quantidade > 0 ? i.quantidade : 1 })));
      const r = await sql<{ custos: { custo: number | string }[] }>`select itens_com_custo(${entrada}::jsonb) as custos`.execute(trx);
      out.push(...(r.rows[0]?.custos ?? []).map((x) => num(x.custo)));
    }
    return out;
  }
  // Sem a 0096: o custo do próprio produto / linha da grade
  const ids = [...new Set(itens.map((i) => i.produtoId))];
  const gradeIds = [...new Set(itens.map((i) => i.gradeId).filter((x): x is string => !!x))];
  const produtos = new Map<string, { custoMedio: string | null; custoAtual: string | null }>();
  for (const lote of emLotes(ids, 1000)) for (const p of await trx.selectFrom('estoqueProdutos').select(['id', 'custoMedio', 'custoAtual']).where('id', 'in', lote).execute()) produtos.set(p.id, p);
  const grades = new Map<string, { custoMedio: string | null; custoAtual: string | null }>();
  for (const lote of emLotes(gradeIds, 1000)) for (const g of await trx.selectFrom('estoqueProdutoGrade').select(['id', 'custoMedio', 'custoAtual']).where('id', 'in', lote).execute()) grades.set(g.id, g);
  return itens.map((i) => {
    const g = i.gradeId ? grades.get(i.gradeId) : undefined;
    const p = produtos.get(i.produtoId);
    return num(g?.custoMedio ?? g?.custoAtual ?? p?.custoMedio ?? p?.custoAtual ?? 0);
  });
}

/** Custo de cada serviço do cadastro (Serviços) */
export async function custosServicos(trx: Trx, ids: Iterable<string>): Promise<Map<string, number>> {
  const unicos = [...new Set([...ids].filter((id) => !!id && UUID.test(id)))];
  const out = new Map<string, number>();
  for (const lote of emLotes(unicos, 1000)) for (const s of await trx.selectFrom('servicos').select(['id', 'custo']).where('id', 'in', lote).execute()) out.set(s.id, num(s.custo));
  return out;
}

type ItemOs = { id?: string; produtoId?: string; gradeId?: string | null; servicoId?: string; quantidade?: number; custo?: number; [k: string]: unknown };
type ItensOs = { servicos?: ItemOs[]; produtos?: ItemOs[] };

/**
 * Custo unitário dos itens da OS concluída (produtos: custo de hoje do consumo; serviços: o custo do cadastro), como
 * a comissão: o item que já tinha custo (mesmo item, mesmo produto/serviço) mantém o da conclusão; OS que não está
 * concluída fica sem custo (ao concluir de novo, vale o de então). O que o front mandar nesse campo é ignorado.
 */
export async function aplicarCustosOs<T extends Record<string, unknown>>(trx: Trx, os: T, concluida: boolean, gravada?: Record<string, unknown>): Promise<T> {
  const d = os as ItensOs;
  const limpar = (l?: ItemOs[]) => l?.map(({ custo: _c, ...i }) => i);
  if (!concluida) return { ...os, servicos: limpar(d.servicos), produtos: limpar(d.produtos) };
  const antes = gravada as ItensOs | undefined;
  const mesmo = (a: ItemOs, i: ItemOs) => a.id === i.id && (a.produtoId ?? '') === (i.produtoId ?? '') && (a.gradeId ?? '') === (i.gradeId ?? '') && (a.servicoId ?? '') === (i.servicoId ?? '');
  const jaTinha = (lista: ItemOs[] | undefined, i: ItemOs) => {
    const a = lista?.find((x) => mesmo(x, i));
    return a && typeof a.custo === 'number' ? a.custo : undefined;
  };

  const produtos = (d.produtos ?? []).map(({ custo: _c, ...i }) => i as ItemOs);
  const pendentes = produtos.map((i, k) => ({ i, k })).filter(({ i }) => i.produtoId && jaTinha(antes?.produtos, i) === undefined);
  const custos = await custosUnitarios(
    trx,
    pendentes.map(({ i }) => ({ produtoId: i.produtoId!, gradeId: i.gradeId, quantidade: num(i.quantidade) })),
  );
  const custoProduto = new Map(pendentes.map(({ k }, n) => [k, custos[n]]));

  const servicos = (d.servicos ?? []).map(({ custo: _c, ...i }) => i as ItemOs);
  const cadastro = await custosServicos(
    trx,
    servicos.filter((i) => i.servicoId && jaTinha(antes?.servicos, i) === undefined).map((i) => i.servicoId!),
  );

  return {
    ...os,
    produtos: d.produtos ? produtos.map((i, k) => (i.produtoId ? { ...i, custo: jaTinha(antes?.produtos, i) ?? custoProduto.get(k) ?? 0 } : i)) : d.produtos,
    servicos: d.servicos ? servicos.map((i) => ({ ...i, custo: jaTinha(antes?.servicos, i) ?? (i.servicoId ? (cadastro.get(i.servicoId) ?? 0) : 0) })) : d.servicos,
  };
}
