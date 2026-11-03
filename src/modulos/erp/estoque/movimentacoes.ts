import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import { naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zData, zTexto, zUuid } from '../../../core/http.js';
import { atualizarSaldos, listarProdutos } from './produtos.js';

/*
 * Movimentações manuais de estoque (a origem do saldo: o cadastro não dá saldo inicial). Uma linha por produto;
 * a "Nova movimentação" grava várias de uma vez (ex.: um balanço) com a mesma data/descrição e o mesmo grupoId,
 * e cada produto tem o seu tipo: entrada ou saída de quantidade, ou ajuste do custo médio. Gravar, editar e
 * excluir aplicam ou desfazem o efeito no saldo do produto (ou da linha da grade) na mesma transação; a resposta
 * traz os produtos alterados para a tela atualizar o saldo.
 */

const zTipo = z.enum(['entrada', 'saida', 'ajuste'], { error: 'Tipo de movimento inválido' });

const zItem = z
  .object({
    produtoId: zUuid,
    /** Produto com variação: a linha da grade movimentada */
    gradeId: zUuid.nullish().transform((v) => v ?? null),
    tipo: zTipo,
    quantidade: z.coerce.number({ error: 'Quantidade inválida' }).default(0),
    custoNovo: z.coerce.number({ error: 'Custo inválido' }).min(0, 'Não pode ser negativo').nullish(),
  })
  .superRefine((it, ctx) => {
    if (it.tipo === 'ajuste' && it.custoNovo == null) ctx.addIssue({ code: 'custom', path: ['custoNovo'], message: 'Informe o novo custo médio' });
    if (it.tipo !== 'ajuste' && !(it.quantidade > 0)) ctx.addIssue({ code: 'custom', path: ['quantidade'], message: 'A quantidade precisa ser maior que zero' });
  });

const zCabecalho = z.object({ data: zData, descricao: zTexto(1000) });

export const zMovimentacao = zCabecalho.extend({ itens: z.array(zItem).min(1, 'Adicione ao menos um produto').max(1000) });
/** Edição de uma linha: a data e a descrição, e o produto/tipo/quantidade dela */
export const zEdicao = z.intersection(zCabecalho, zItem);

type Item = z.infer<typeof zItem>;
type Linha = { tipo: Item['tipo']; produtoId: string; gradeId: string | null; quantidade: number; custoAnterior: number | null; custoNovo: number | null };

const COLUNAS = ['m.id', 'm.codigo', 'm.grupoId', 'm.tipo', 'm.data', 'm.descricao', 'm.produtoId', 'm.gradeId', 'm.quantidade', 'm.custoAnterior', 'm.custoNovo', 'm.criadoEm', 'm.atualizadoEm'] as const;

export async function listarMovimentacoes(trx: Trx, ids?: string[]) {
  if (ids && !ids.length) return [];
  const linhas = await trx
    .selectFrom('estoqueMovimentacoes as m')
    .innerJoin('estoqueProdutos as p', 'p.id', 'm.produtoId')
    .leftJoin('usuarios as u', 'u.id', 'm.criadoPor')
    .select([...COLUNAS, 'p.nome as produtoNome', 'p.codigo as produtoCodigo', 'u.nome as usuarioNome'])
    .$if(!!ids, (q) => q.where('m.id', 'in', ids!))
    .orderBy('m.data', 'desc')
    .orderBy('m.codigo', 'desc')
    .execute();
  return linhas.map((m) => ({
    ...m,
    codigo: Number(m.codigo),
    produtoCodigo: Number(m.produtoCodigo),
    quantidade: Number(m.quantidade),
    custoAnterior: m.custoAnterior === null ? null : Number(m.custoAnterior),
    custoNovo: m.custoNovo === null ? null : Number(m.custoNovo),
    usuarioNome: m.usuarioNome ?? '',
  }));
}

/** Custo médio atual do produto (ou da linha da grade), travando a linha até o fim da transação */
async function custoMedioAtual(trx: Trx, produtoId: string, gradeId: string | null) {
  const r = gradeId
    ? await trx.selectFrom('estoqueProdutoGrade').select('custoMedio').where('id', '=', gradeId).where('produtoId', '=', produtoId).forUpdate().executeTakeFirst()
    : await trx.selectFrom('estoqueProdutos').select('custoMedio').where('id', '=', produtoId).forUpdate().executeTakeFirst();
  if (!r) throw naoEncontrado(gradeId ? 'Variação do produto não encontrada' : 'Produto não encontrado');
  return r.custoMedio === null ? 0 : Number(r.custoMedio);
}

/** Aplica (sinal 1) ou desfaz (sinal -1) o efeito da movimentação no saldo / custo médio */
async function aplicar(trx: Trx, m: Linha, sinal: 1 | -1) {
  const alvo = { id: m.produtoId, ...(m.gradeId && { gradeId: m.gradeId }) };
  if (m.tipo === 'ajuste') {
    const custo = sinal === 1 ? m.custoNovo : m.custoAnterior;
    await atualizarSaldos(trx, [{ ...alvo, estoque: 0, custoMedio: custo ?? 0 }]);
  } else {
    await atualizarSaldos(trx, [{ ...alvo, estoque: (m.tipo === 'entrada' ? m.quantidade : -m.quantidade) * sinal }]);
  }
}

async function linha(trx: Trx, it: Item): Promise<Linha> {
  const ajuste = it.tipo === 'ajuste';
  return {
    tipo: it.tipo,
    produtoId: it.produtoId,
    gradeId: it.gradeId,
    quantidade: ajuste ? 0 : it.quantidade,
    custoAnterior: ajuste ? await custoMedioAtual(trx, it.produtoId, it.gradeId) : null,
    custoNovo: ajuste ? (it.custoNovo ?? 0) : null,
  };
}

const resposta = async (trx: Trx, ids: string[], produtos: string[]) => ({
  movimentacoes: await listarMovimentacoes(trx, ids),
  produtos: await listarProdutos(trx, [...new Set(produtos)]),
});

/** "Concluir" da Nova movimentação: uma linha por produto, todas no mesmo grupo */
export async function registrarMovimentacao(trx: Trx, d: z.infer<typeof zMovimentacao>) {
  const repetido = d.itens.find((it, i) => d.itens.findIndex((o) => o.produtoId === it.produtoId && o.gradeId === it.gradeId) !== i);
  if (repetido) throw requisicaoInvalida('O mesmo produto aparece mais de uma vez na movimentação');
  const grupoId = randomUUID();
  const ids: string[] = [];
  for (const it of d.itens) {
    const l = await linha(trx, it);
    if (!l.gradeId) {
      const p = await trx.selectFrom('estoqueProdutos').select('formato').where('id', '=', l.produtoId).executeTakeFirst();
      if (p && (p.formato === 'kit' || p.formato === 'variacao')) throw requisicaoInvalida(p.formato === 'kit' ? 'O kit não tem estoque próprio: movimente os produtos que o compõem' : 'O estoque do produto com variação fica em cada variação: informe a variação');
    }
    const { id } = await trx.insertInto('estoqueMovimentacoes').values({ grupoId, data: d.data, descricao: d.descricao, ...l }).returning('id').executeTakeFirstOrThrow();
    await aplicar(trx, l, 1);
    ids.push(id);
  }
  return resposta(trx, ids, d.itens.map((i) => i.produtoId));
}

async function buscar(trx: Trx, id: string) {
  const m = await trx
    .selectFrom('estoqueMovimentacoes')
    .select(['tipo', 'produtoId', 'gradeId', 'quantidade', 'custoAnterior', 'custoNovo'])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  if (!m) throw naoEncontrado('Movimentação não encontrada');
  return {
    ...m,
    quantidade: Number(m.quantidade),
    custoAnterior: m.custoAnterior === null ? null : Number(m.custoAnterior),
    custoNovo: m.custoNovo === null ? null : Number(m.custoNovo),
  };
}

/** "Editar": desfaz o efeito antigo e aplica o novo */
export async function editarMovimentacao(trx: Trx, id: string, d: z.infer<typeof zEdicao>) {
  const antiga = await buscar(trx, id);
  if ((antiga.tipo === 'ajuste') !== (d.tipo === 'ajuste')) throw requisicaoInvalida('Ajuste de custo médio não vira entrada/saída (nem o contrário): exclua e lance de novo');
  await aplicar(trx, antiga, -1);
  const nova = await linha(trx, d);
  await trx.updateTable('estoqueMovimentacoes').set({ data: d.data, descricao: d.descricao, ...nova }).where('id', '=', id).execute();
  await aplicar(trx, nova, 1);
  return resposta(trx, [id], [antiga.produtoId, nova.produtoId]);
}

/** "Excluir": remove e devolve o saldo / custo médio */
export async function excluirMovimentacao(trx: Trx, id: string) {
  const m = await buscar(trx, id);
  await aplicar(trx, m, -1);
  await trx.deleteFrom('estoqueMovimentacoes').where('id', '=', id).execute();
  return resposta(trx, [], [m.produtoId]);
}

/* ---------- Importação das que estavam só no navegador ---------- */

export const zImportar = z.object({
  movimentacoes: z
    .array(
      z.object({
        id: zUuid,
        grupoId: zUuid,
        tipo: zTipo,
        data: zData,
        descricao: zTexto(1000),
        produtoId: zUuid,
        quantidade: z.coerce.number().default(0),
        custoAnterior: z.coerce.number().nullish(),
        custoNovo: z.coerce.number().nullish(),
      }),
    )
    .max(20000),
});

/**
 * Traz o registro das movimentações feitas quando elas ficavam só no navegador (mantém o id). O saldo não muda:
 * o efeito delas já foi gravado no produto na época. Já importadas e de produto que não existe mais ficam de fora.
 */
export async function importarMovimentacoes(trx: Trx, movs: z.infer<typeof zImportar>['movimentacoes']) {
  let importadas = 0;
  for (const m of movs) {
    if (await trx.selectFrom('estoqueMovimentacoes').select('id').where('id', '=', m.id).executeTakeFirst()) continue;
    if (!(await trx.selectFrom('estoqueProdutos').select('id').where('id', '=', m.produtoId).executeTakeFirst())) continue;
    const ajuste = m.tipo === 'ajuste';
    await trx
      .insertInto('estoqueMovimentacoes')
      .values({
        id: m.id,
        grupoId: m.grupoId,
        tipo: m.tipo,
        data: m.data,
        descricao: m.descricao,
        produtoId: m.produtoId,
        quantidade: ajuste ? 0 : Math.abs(m.quantidade),
        custoAnterior: ajuste ? (m.custoAnterior ?? 0) : null,
        custoNovo: ajuste ? (m.custoNovo ?? 0) : null,
      })
      .execute();
    importadas++;
  }
  return { importadas };
}
